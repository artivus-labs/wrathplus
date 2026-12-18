// Hybrid party runner for WrathBench light-client squad seats (runs alongside WrathPlus 3D clients
// when `--hybrid` is enabled on `eval party`). Uses Claude Agent SDK with `claudeEnv()` so Claude
// Code subscription login works without being overridden by WrathBench's `.env` API key placeholders.

import { query, type Options, type SDKMessage } from "@anthropic-ai/claude-agent-sdk";
import { join, resolve } from "node:path";
import type { PartyMemberSpec } from "../../../console/server/evals-deadmines.ts";
import { claudeAuth, claudeEnv } from "../env.ts";
import {
  EVAL_PORTAL_DEFAULTS,
  resolveModuleSecret,
  seatSpecsFromParty,
  type LightSeatSpec,
} from "./light-squad-mcp.ts";

export type LightSquadQueryFn = (params: { prompt: string; options?: Options }) => AsyncIterable<SDKMessage>;

export const LIGHT_SQUAD_ALLOWED_TOOLS: readonly string[] = [
  "mcp__wrathbench__login_squad",
  "mcp__wrathbench__squad_status",
  "mcp__wrathbench__enter_instance_all",
  "mcp__wrathbench__rally_to",
  "mcp__wrathbench__run_squad_code",
  "mcp__wrathbench__logout_squad",
];

export interface RunLightSquadOptions {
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
  readonly log?: (line: string) => void;
  readonly queryFn?: LightSquadQueryFn;
  readonly mcpEntry?: string;
}

export interface LightSquadResult {
  readonly status: "completed" | "stopped" | "error";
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
    "Execute right away:",
    `1. Call \`login_squad\` to log in all ${opts.lightSeats.length} characters in parallel.`,
    `2. Call \`enter_instance_all\` to announce in /raid chat and walk all ${opts.lightSeats.length} characters into ${instanceLabel}.`,
    `3. Call \`squad_status\` to verify everyone is inside and read recent raid chat from ${leadTank}.`,
    `4. Call \`rally_to\` with \`{ player: "${leadTank}" }\` so all ${opts.lightSeats.length} characters stack around ${leadTank} in 3D view.`,
    `5. Use \`run_squad_code\` to buff the group, coordinate in /raid chat, assist ${leadTank} on enemies (DPS from damage dealers, heals from your healers, off-tanking from your tanks), and push through the instance together.`,
    "   - Reminder: `client.state.nearby` is a Map, NOT a function. Always use `unitsOf(client)` or `client.state.units()` to inspect nearby players/enemies, `client.state.group()` for roster, and `client.state.chat` for chat.",
    `6. Stay active and keep supporting the raid for up to ~${minutes} minutes until the run completes or stops, then call \`logout_squad\` cleanly.`,
  ].join("\n");
}

export async function runLightSquad(opts: RunLightSquadOptions): Promise<LightSquadResult> {
  const log = opts.log ?? ((line) => console.log(line));
  const seats = seatSpecsFromParty(opts.lightMembers);
  if (seats.length === 0) {
    return { status: "completed", turns: 0, costUsd: 0 };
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

  const abortController = new AbortController();
  const onAbort = () => {
    if (!abortController.signal.aborted) abortController.abort(opts.signal.reason ?? "party-stopped");
  };
  if (opts.signal.aborted) {
    return { status: "stopped", turns: 0, costUsd: 0 };
  }
  opts.signal.addEventListener("abort", onAbort, { once: true });

  let turns = 0;
  let costUsd: number | null = null;
  let errorMsg: string | undefined;

  log(`[light-squad] launching ${seats.length} WrathBench light-client seat(s) (model=${opts.model}, auth=${claudeAuth()})`);

  try {
    const stream = runQuery({
      prompt,
      options: {
        model: opts.model,
        cwd: wrathbenchDir,
        env: claudeEnv(),
        abortController,
        permissionMode: "bypassPermissions",
        allowDangerouslySkipPermissions: true,
        allowedTools: [...LIGHT_SQUAD_ALLOWED_TOOLS],
        tools: [],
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
            ],
            env: {
              ...Object.fromEntries(
                Object.entries(process.env).filter((entry): entry is [string, string] => typeof entry[1] === "string"),
              ),
              WRATHBENCH_MODULE_URL: moduleUrl,
              WRATHBENCH_MODULE_SECRET: moduleSecret,
            },
          },
        },
      },
    });

    for await (const msg of stream) {
      if (opts.signal.aborted) break;
      const rec = msg as Record<string, unknown>;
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
        if (typeof rec.total_cost_usd === "number") costUsd = rec.total_cost_usd;
        if (rec.is_error === true) {
          errorMsg = typeof rec.result === "string" ? rec.result : "light squad driver error";
        }
      }
    }

    if (opts.signal.aborted) {
      return { status: "stopped", turns, costUsd };
    }
    if (errorMsg) {
      log(`[light-squad] error: ${errorMsg}`);
      return { status: "error", turns, costUsd, error: errorMsg };
    }
    log(`[light-squad] finished (${turns} turn(s)${costUsd !== null ? `, $${costUsd.toFixed(2)}` : ""})`);
    return { status: "completed", turns, costUsd };
  } catch (err) {
    if (opts.signal.aborted) {
      return { status: "stopped", turns, costUsd };
    }
    const detail = err instanceof Error ? err.message : String(err);
    log(`[light-squad] failed: ${detail}`);
    return { status: "error", turns, costUsd, error: detail };
  } finally {
    opts.signal.removeEventListener("abort", onAbort);
    if (!abortController.signal.aborted) abortController.abort("light-squad-done");
  }
}
