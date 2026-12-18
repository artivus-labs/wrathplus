// Hybrid party runner for WrathBench light-client squad seats (runs alongside WrathPlus 3D clients
// when `--hybrid` is enabled on `eval party`).
//
// Security & budget invariants:
// - Uses `permissionMode: "dontAsk"` + explicit tool allowlist (no permission bypass, no arbitrary JS).
// - Passes a strict allowlisted env to the light-squad MCP child (never inherits unrelated host env).
// - Enforces shared `--max-cost-usd` via a disjoint `BudgetLease` + SDK `maxBudgetUsd`.
// - Provides a $0 stub path for `--driver stub` so stub runs never invoke paid inference.

import { query, type Options, type SDKMessage } from "@anthropic-ai/claude-agent-sdk";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import type { PartyMemberSpec } from "../../../console/server/evals-deadmines.ts";
import { claudeAuth, claudeEnv } from "../env.ts";
import {
  EVAL_PORTAL_DEFAULTS,
  LIGHT_SQUAD_FATAL_PREFIX,
  LIGHT_SQUAD_TOOLS,
  resolveModuleSecret,
  seatSpecsFromParty,
  type LightSeatSpec,
  type SquadHealthEvent,
} from "./light-squad-mcp.ts";
import type { BudgetAllocator, BudgetLease } from "./types.ts";

export type LightSquadQueryFn = (params: { prompt: string; options?: Options }) => AsyncIterable<SDKMessage>;

export const SUPPORTED_HYBRID_DRIVERS = ["claude", "stub"] as const;
export type HybridDriverId = (typeof SUPPORTED_HYBRID_DRIVERS)[number];

export function isSupportedHybridDriver(driver: string): driver is HybridDriverId {
  return (SUPPORTED_HYBRID_DRIVERS as readonly string[]).includes(driver);
}

export const LIGHT_SQUAD_ALLOWED_TOOLS: readonly string[] = LIGHT_SQUAD_TOOLS.map(
  (t) => `mcp__wrathbench__${t.name}`,
);

/** Build a strictly allowlisted environment for the light-squad MCP child process. */
export function buildLightSquadMcpEnv(
  moduleUrl: string,
  moduleSecret: string,
  hostEnv: Record<string, string | undefined> = process.env,
): Record<string, string> {
  const env: Record<string, string> = {
    WRATHBENCH_MODULE_URL: moduleUrl,
    WRATHBENCH_MODULE_SECRET: moduleSecret,
  };
  for (const key of ["PATH", "HOME", "TMPDIR", "USER", "LANG", "LC_ALL"] as const) {
    const val = hostEnv[key];
    if (typeof val === "string" && val.length > 0) {
      env[key] = val;
    }
  }
  return env;
}

export interface RunLightSquadOptions {
  readonly driver: string;
  readonly evalId: string;
  readonly evalName: string;
  readonly lightMembers: readonly PartyMemberSpec[];
  readonly wrathplusMembers: readonly PartyMemberSpec[];
  readonly wrathbenchDir: string;
  readonly moduleUrl?: string;
  readonly moduleSecret?: string;
  readonly model: string;
  readonly maxDurationMs: number;
  readonly signal: AbortSignal;
  readonly budget?: BudgetAllocator;
  readonly onCost?: (costUsd: number) => void;
  readonly log?: (line: string) => void;
  readonly queryFn?: LightSquadQueryFn;
  readonly mcpEntry?: string;
  /** Optional health status file path override (testing). */
  readonly healthFile?: string;
  /** Polling interval for the MCP health file in ms (default 250). */
  readonly healthPollMs?: number;
}

export interface LightSquadResult {
  readonly status: "completed" | "stopped" | "error";
  readonly endReason?: "completed" | "stopped" | "max-cost" | "error";
  readonly turns: number;
  readonly costUsd: number | null;
  readonly error?: string;
}

export function buildLightSquadPrompt(opts: {
  evalId: string;
  evalName: string;
  lightSeats: readonly LightSeatSpec[];
  wrathplusMembers: readonly PartyMemberSpec[];
  maxDurationMs: number;
}): string {
  const tanks = opts.lightSeats.filter((s) => s.role.includes("(tank)")).map((s) => `${s.character} (${s.role})`);
  const healers = opts.lightSeats.filter((s) => s.role.includes("(healer)")).map((s) => `${s.character} (${s.role})`);
  const damage = opts.lightSeats.filter((s) => s.role.includes("(damage)")).map((s) => `${s.character} (${s.role})`);
  const wpList = opts.wrathplusMembers.map((m) => `${m.character} (${m.spec} ${m.className}, ${m.role})`).join(", ");
  const leadTank = opts.wrathplusMembers.find((m) => m.role === "tank")?.character ?? opts.wrathplusMembers[0]?.character ?? "the raid leader";
  const minutes = Math.max(1, Math.round(opts.maxDurationMs / 60_000));
  const portal = EVAL_PORTAL_DEFAULTS[opts.evalId];
  const instanceLabel = portal?.label ?? opts.evalName;

  const rosterLines: string[] = [];
  if (tanks.length > 0) rosterLines.push(`- Tanks (${tanks.length}): ${tanks.join(", ")}`);
  if (healers.length > 0) rosterLines.push(`- Healers (${healers.length}): ${healers.join(", ")}`);
  if (damage.length > 0) rosterLines.push(`- Damage (${damage.length}): ${damage.join(", ")}`);

  return [
    `You control ${opts.lightSeats.length} raid/party members for ${opts.evalName} (${opts.evalId}) via the \`wrathbench\` MCP tools (AzerothCore mod-agent light clients):`,
    ...rosterLines,
    "",
    `Separate WrathPlus 3D client agents are playing ${wpList} in the same group.`,
    "",
    "Execute right away using only the structured squad tools:",
    `1. Call \`login_squad\` to log in all ${opts.lightSeats.length} characters in parallel.`,
    `2. Call \`enter_instance_all\` to announce in /raid chat and walk all ${opts.lightSeats.length} characters into ${instanceLabel}.`,
    `3. Call \`squad_status\` to verify everyone is inside and read recent raid chat from ${leadTank}.`,
    `4. Call \`rally_to\` with \`{ player: "${leadTank}" }\` so all ${opts.lightSeats.length} characters stack around ${leadTank} in 3D view.`,
    "5. Call `inspect_spells` for one representative per role/class, then use `cast_squad` to buff the raid, `raid_chat` to coordinate, and `attack_squad` + repeated `combat_round` (15-25s loops) to fight enemies and heal wounded allies alongside the 3D agents.",
    "6. Use `repop_squad` if any seats die, and re-rally with `rally_to` as the raid advances.",
    `7. Stay active and keep supporting the raid for up to ~${minutes} minutes until the harness stops the run (do NOT call \`logout_squad\` early while the raid is still active — the harness logs out all seats automatically on exit).`,
  ].join("\n");
}

/** Zero-cost stub light-squad runner for `--driver stub --hybrid`. */
async function runStubLightSquad(opts: RunLightSquadOptions): Promise<LightSquadResult> {
  const log = opts.log ?? ((line) => console.log(line));
  log(`[light-squad] stub mode active for ${opts.lightMembers.length} seat(s) ($0, no LLM calls)`);
  if (!opts.signal.aborted) {
    await new Promise<void>((resolveWait) => {
      opts.signal.addEventListener("abort", () => resolveWait(), { once: true });
    });
  }
  return { status: "stopped", endReason: "stopped", turns: 0, costUsd: 0 };
}

export async function runLightSquad(opts: RunLightSquadOptions): Promise<LightSquadResult> {
  const log = opts.log ?? ((line) => console.log(line));
  const seats = seatSpecsFromParty(opts.lightMembers);
  if (seats.length === 0) {
    return { status: "completed", endReason: "completed", turns: 0, costUsd: 0 };
  }

  if (!isSupportedHybridDriver(opts.driver)) {
    throw new Error(
      `--hybrid does not support --driver "${opts.driver}" (supported hybrid drivers: ${SUPPORTED_HYBRID_DRIVERS.join(", ")})`,
    );
  }

  if (opts.driver === "stub") {
    return runStubLightSquad(opts);
  }

  const wrathbenchDir = resolve(opts.wrathbenchDir);
  const envFile = join(wrathbenchDir, ".env");
  const moduleUrl = opts.moduleUrl ?? process.env.WRATHBENCH_MODULE_URL ?? "http://127.0.0.1:8086";
  const moduleSecret = opts.moduleSecret ?? resolveModuleSecret(process.env, envFile);
  const mcpEntry = opts.mcpEntry ?? join(import.meta.dir, "light-squad-mcp.ts");
  const excludeCsv = opts.wrathplusMembers.map((m) => m.character).join(",");
  const runQuery: LightSquadQueryFn = opts.queryFn ?? ((p) => query(p));

  const prompt = buildLightSquadPrompt({
    evalId: opts.evalId,
    evalName: opts.evalName,
    lightSeats: seats,
    wrathplusMembers: opts.wrathplusMembers,
    maxDurationMs: opts.maxDurationMs,
  });

  if (opts.signal.aborted) {
    return { status: "stopped", endReason: "stopped", turns: 0, costUsd: 0 };
  }

  let lease: BudgetLease | null = null;
  if (opts.budget) {
    lease = opts.budget.acquire();
    if (!lease) {
      log("[light-squad] cost budget exhausted before launch");
      return { status: "stopped", endReason: "max-cost", turns: 0, costUsd: 0 };
    }
  }

  const abortController = new AbortController();
  const onAbort = () => {
    if (!abortController.signal.aborted) abortController.abort(opts.signal.reason ?? "party-stopped");
  };
  opts.signal.addEventListener("abort", onAbort, { once: true });

  let ownHealthDir: string | null = null;
  let healthFile = opts.healthFile;
  if (!healthFile) {
    ownHealthDir = mkdtempSync(join(tmpdir(), "wp-light-health-"));
    healthFile = join(ownHealthDir, "health.json");
  }
  const healthPollMs = Math.max(10, opts.healthPollMs ?? 250);

  let turns = 0;
  let costUsd: number | null = null;
  let errorMsg: string | undefined;
  let fatalHealthError: string | undefined;
  let hitMaxBudget = false;
  let startedQuery = false;

  const triggerTerminalHealthLoss = (reason: string) => {
    if (fatalHealthError || opts.signal.aborted) return;
    fatalHealthError = reason;
    log(`[light-squad] terminal health loss: ${reason} — aborting coordinator`);
    if (!abortController.signal.aborted) abortController.abort("light-squad-health-lost");
  };

  const pollHealthFile = () => {
    if (!healthFile || fatalHealthError || opts.signal.aborted) return;
    if (!existsSync(healthFile)) return;
    try {
      const parsed = JSON.parse(readFileSync(healthFile, "utf8")) as Partial<SquadHealthEvent>;
      if (parsed.state === "lost") {
        triggerTerminalHealthLoss(parsed.reason || "light squad lost all seats");
      }
    } catch {
      // Ignore partial/transient read.
    }
  };

  const healthTimer = setInterval(pollHealthFile, healthPollMs);
  healthTimer.unref?.();

  log(
    `[light-squad] launching ${seats.length} WrathBench light-client seat(s) (model=${opts.model}, auth=${claudeAuth()}${lease ? `, budget=$${lease.limitUsd.toFixed(2)}` : ""})`,
  );

  try {
    startedQuery = true;
    const stream = runQuery({
      prompt,
      options: {
        model: opts.model,
        cwd: wrathbenchDir,
        env: claudeEnv(),
        abortController,
        permissionMode: "dontAsk",
        settingSources: [],
        allowedTools: [...LIGHT_SQUAD_ALLOWED_TOOLS],
        tools: [],
        ...(lease ? { maxBudgetUsd: lease.limitUsd } : {}),
        stderr: (data: string) => {
          for (const rawLine of data.split(/\r?\n/)) {
            const line = rawLine.trim();
            if (!line) continue;
            const idx = line.indexOf(LIGHT_SQUAD_FATAL_PREFIX);
            if (idx !== -1) {
              const payload = line.slice(idx + LIGHT_SQUAD_FATAL_PREFIX.length);
              try {
                const ev = JSON.parse(payload) as Partial<SquadHealthEvent>;
                triggerTerminalHealthLoss(ev.reason || "light squad lost all seats");
              } catch {
                triggerTerminalHealthLoss("light squad lost all seats");
              }
            }
          }
        },
        mcpServers: {
          wrathbench: {
            command: process.execPath,
            args: [
              "run",
              mcpEntry,
              "--eval",
              opts.evalId,
              "--exclude",
              excludeCsv,
              "--wrathbench-dir",
              wrathbenchDir,
              "--module-url",
              moduleUrl,
              "--health-file",
              healthFile,
            ],
            env: buildLightSquadMcpEnv(moduleUrl, moduleSecret),
          },
        },
      },
    });

    const iter = stream[Symbol.asyncIterator]();
    const nextOrAbort = (): Promise<IteratorResult<SDKMessage> | null> => {
      if (abortController.signal.aborted) return Promise.resolve(null);
      return new Promise<IteratorResult<SDKMessage> | null>((resolveNext, rejectNext) => {
        const onStop = () => resolveNext(null);
        abortController.signal.addEventListener("abort", onStop, { once: true });
        iter.next().then(
          (res) => {
            abortController.signal.removeEventListener("abort", onStop);
            resolveNext(res);
          },
          (err) => {
            abortController.signal.removeEventListener("abort", onStop);
            rejectNext(err);
          },
        );
      });
    };

    while (!abortController.signal.aborted) {
      const step = await nextOrAbort();
      if (!step || step.done) break;
      const rec = step.value as Record<string, unknown>;
      if (rec.type === "assistant") {
        turns += 1;
        const message = rec.message as { content?: Array<Record<string, unknown>> } | undefined;
        for (const block of message?.content ?? []) {
          if (block.type === "tool_use" && typeof block.name === "string") {
            log(`[light-squad] turn ${turns} -> ${block.name}`);
          } else if (block.type === "text" && typeof block.text === "string") {
            const first = block.text.trim().replace(/\s+/g, " ").slice(0, 180);
            if (first) log(`[light-squad] ${first}`);
          }
        }
      } else if (rec.type === "result") {
        if (typeof rec.total_cost_usd === "number" && Number.isFinite(rec.total_cost_usd)) {
          costUsd = rec.total_cost_usd;
          opts.onCost?.(costUsd);
        }
        if (rec.subtype === "error_max_budget_usd") {
          hitMaxBudget = true;
        } else if (rec.is_error === true) {
          errorMsg = typeof rec.result === "string" ? rec.result : "light squad driver error";
        }
      }
    }
    void iter.return?.().catch(() => {});

    pollHealthFile();
    if (fatalHealthError && !opts.signal.aborted) {
      return { status: "error", endReason: "error", turns, costUsd, error: fatalHealthError };
    }
    if (hitMaxBudget) {
      log(`[light-squad] cost budget reached (${turns} turn(s)${costUsd !== null ? `, $${costUsd.toFixed(2)}` : ""})`);
      return { status: "stopped", endReason: "max-cost", turns, costUsd };
    }
    if (opts.signal.aborted) {
      return { status: "stopped", endReason: "stopped", turns, costUsd };
    }
    if (errorMsg) {
      log(`[light-squad] error: ${errorMsg}`);
      return { status: "error", endReason: "error", turns, costUsd, error: errorMsg };
    }
    log(`[light-squad] finished (${turns} turn(s)${costUsd !== null ? `, $${costUsd.toFixed(2)}` : ""})`);
    return { status: "completed", endReason: "completed", turns, costUsd };
  } catch (err) {
    if (fatalHealthError && !opts.signal.aborted) {
      return { status: "error", endReason: "error", turns, costUsd, error: fatalHealthError };
    }
    if (opts.signal.aborted) {
      return { status: "stopped", endReason: "stopped", turns, costUsd };
    }
    const detail = err instanceof Error ? err.message : String(err);
    log(`[light-squad] failed: ${detail}`);
    return { status: "error", endReason: "error", turns, costUsd, error: detail };
  } finally {
    clearInterval(healthTimer);
    opts.signal.removeEventListener("abort", onAbort);
    if (!abortController.signal.aborted) abortController.abort("light-squad-done");
    if (ownHealthDir) {
      try {
        rmSync(ownHealthDir, { recursive: true, force: true });
      } catch {
        // Best-effort cleanup.
      }
    }
    if (lease) {
      // Conservative release: if aborted mid-query before SDK reported spend, charge the lease
      // slice against the pool so concurrent members cannot overspend an unmeasured balance.
      const billed = costUsd !== null ? costUsd : startedQuery ? lease.limitUsd : 0;
      lease.release(billed);
    }
  }
}
