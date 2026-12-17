// Multi-agent party eval orchestrator (`bun run agent eval party`):
// optionally stages a fresh party via WrathBench's `stage-party.ts`, spawns WrathPlus clients
// (mixing headed Plus-graphics POVs and headless teammates), waits for every member in-world,
// runs all drivers concurrently with shared boss-kill / victory sync, and cleans up on exit.

import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import {
  buildDeadminesPrompt,
  DEADMINES_EVAL_ID,
  DEADMINES_MEMBERS,
  evalsDir,
  getEval,
  type EvalScore,
  type PartyMemberSpec,
} from "../../../console/server/evals.ts";
import { abortableSleep, abortCodeFromEndReason, createBudgetAllocator } from "./drivers/shared.ts";
import { EVAL_DRIVERS, runEval, type RunEvalOptions } from "./runner.ts";
import type { EvalDriver, EvalRunnerSummary } from "./types.ts";

export interface RunPartyEvalOptions {
  home: string;
  evalId?: string;
  driver: string;
  model: string;
  effort?: "low" | "medium" | "high" | "max";
  server: string;
  realm: string;
  /** Path to the `wrathplus` binary. */
  binary: string;
  /** Path to the 3.3.5a client `Data` directory (`WOW_DATA`). */
  dataDir: string;
  /** Path to local AzerothCore `mmaps` directory (`WOW_NAV_MMAPS`). */
  mmapsDir?: string;
  /** Starting loopback port for client control ports (`basePort + i`). */
  basePort?: number;
  /** Member names (e.g. `["tank", "healer"]`) to run windowed instead of `WOW_HEADLESS=1`. */
  headedMembers?: readonly string[];
  /** Enable `[experience] profile = "plus"` in launched clients' `config.toml` (headless and headed). */
  plus?: boolean;
  /** Optional subset of members to launch (defaults to all 5 Deadmines members). */
  memberFilter?: readonly string[];
  /** Run WrathBench's `infra/fixtures/stage-party.ts` via Docker before launching clients. */
  stage?: boolean;
  /** Path to the WrathBench repository checkout (for `--stage`). */
  wrathbenchDir?: string;
  /** Docker network for WrathBench's stack when staging (default `wrathbench_wrathbench`). */
  wrathbenchNetwork?: string;
  contract?: string | null;
  autoplay?: boolean;
  allowExisting?: boolean;
  maxDurationMs?: number;
  idleMs?: number;
  maxTurns?: number;
  /** Optional combined USD cost cap across all party members; aborts the party once reached. */
  maxCostUsd?: number;
  /** Password lookup per account (defaults to account name, matching WrathBench bootstrap). */
  passwordFor?: (account: string) => string;
  /** Optional external cancellation signal (e.g. parent orchestrator or tests). */
  signal?: AbortSignal;
  /** Readiness timeout per client in ms (default 45_000). */
  readinessTimeoutMs?: number;
  /** Optional client spawner override (testing). */
  spawnClient?: (
    spec: PartyMemberSpec,
    port: number,
    partyClientsRoot: string,
    options: RunPartyEvalOptions,
    headed: boolean,
    contract: string | null,
  ) => SpawnedClient;
  /** Optional driver registry override (testing). */
  drivers?: Readonly<Record<string, EvalDriver>>;
  /** Optional member eval runner override (testing). */
  runMemberEval?: (opts: RunEvalOptions) => Promise<EvalRunnerSummary>;
  log?: (line: string) => void;
}

export interface PartyEvalSummary {
  partyId: string;
  evalId: string;
  driver: string;
  model: string;
  startedAt: string;
  endedAt: string;
  passed: boolean;
  killedBossEntries: number[];
  totalCostUsd: number;
  members: Array<{
    member: string;
    role: string;
    character: string;
    account: string;
    runId: string;
    status: string;
    score: number;
    passed: boolean;
    deaths: number;
    turns: number;
    toolCalls: number;
    costUsd: number | null;
  }>;
}

export interface SpawnedClientProc {
  readonly exitCode: number | null;
  readonly exited: Promise<number>;
  kill(signal?: number | NodeJS.Signals): void;
}

export interface SpawnedClient {
  spec: PartyMemberSpec;
  port: number;
  url: string;
  homeDir: string;
  tokenFile: string;
  token: string;
  headed: boolean;
  proc: SpawnedClientProc;
}

function makePartyId(evalId: string, driver: string, model: string): string {
  const stamp = new Date().toISOString().replace(/[:.]/g, "").replace("T", "-").slice(0, 17);
  const rand = randomBytes(3).toString("hex");
  const slug = `${driver}-${model}`.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 24);
  const evalSlug = evalId.split("@")[0]!.replace(/[^a-z0-9-]+/gi, "-");
  return `${evalSlug}-party-${slug}-${stamp}-${rand}`;
}

export function selectPartyMembers(
  all: readonly PartyMemberSpec[],
  filter?: readonly string[],
): PartyMemberSpec[] {
  if (!filter || filter.length === 0) return [...all];
  const wanted = new Set(filter.map((s) => s.trim().toLowerCase()).filter(Boolean));
  const selected = all.filter((m) => wanted.has(m.member.toLowerCase()) || wanted.has(m.character.toLowerCase()));
  if (selected.length === 0) {
    throw new Error(`no party members matched --members=${filter.join(",")} (available: ${all.map((m) => m.member).join(", ")})`);
  }
  return selected;
}

/** Invoke WrathBench's `stage-party.ts` inside `oven/bun:1.4.4` on the local WrathBench Docker network. */
export async function stageDeadminesParty(
  wrathbenchDir: string,
  network: string,
  members: readonly PartyMemberSpec[],
  partyId: string,
  log: (line: string) => void,
): Promise<void> {
  const envFile = join(wrathbenchDir, ".env");
  if (!existsSync(envFile)) {
    throw new Error(`WrathBench .env not found at ${envFile} (required for --stage)`);
  }
  const req = {
    party: partyId,
    campaign: "wrathplus-eval",
    version: 1,
    scenario: "moonbrook-mine",
    level: 20,
    members: members.map((m) => ({
      member: m.member,
      role: m.role,
      race: m.race,
      class: m.class,
      character: m.character,
      account: m.account,
      runId: `${partyId}-${m.member}`,
    })),
  };
  log(`[party] staging ${members.length} Deadmines members via ${wrathbenchDir}/infra/fixtures/stage-party.ts ...`);
  const proc = Bun.spawn(
    [
      "docker",
      "run",
      "--rm",
      "-i",
      "--network",
      network,
      "--env-file",
      envFile,
      "-e",
      "WRATHBENCH_DB_HOST=db",
      "-e",
      "WRATHBENCH_DB_PORT=3306",
      "-e",
      "WRATHBENCH_MODULE_URL=http://worldserver:8086",
      "-e",
      "WRATHBENCH_SOAP_URL=http://worldserver:7878/",
      "-v",
      `${resolve(wrathbenchDir)}:/wrathbench`,
      "-w",
      "/wrathbench",
      "oven/bun:1.4.4",
      "bun",
      "run",
      "infra/fixtures/stage-party.ts",
      "--request",
      "-",
    ],
    {
      stdin: new Response(JSON.stringify(req)),
      stdout: "pipe",
      stderr: "pipe",
    },
  );
  const [stdout, stderr, code] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  for (const line of stdout.split("\n")) {
    const trimmed = line.trim();
    if (trimmed && !trimmed.startsWith("{")) log(`[stage] ${trimmed}`);
  }
  if (code !== 0) {
    const errLine = stderr.trim().split("\n").pop() || `exit ${code}`;
    throw new Error(`party staging failed: ${errLine}`);
  }
  const last = stdout.trim().split("\n").pop() ?? "";
  try {
    const parsed = JSON.parse(last) as { ok?: boolean; detail?: string };
    if (!parsed.ok) throw new Error(parsed.detail ?? "stage-party returned ok=false");
    log(`[party] staged: ${parsed.detail ?? "ok"}`);
  } catch (err) {
    throw new Error(`unexpected stage-party output: ${err instanceof Error ? err.message : String(err)}`);
  }
}

async function waitForClientInWorld(
  client: SpawnedClient,
  contract: string | null,
  timeoutMs = 45_000,
  signal?: AbortSignal,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (signal?.aborted) {
      throw new Error(`cancelled waiting for ${client.spec.character} (${String(signal.reason ?? "aborted")})`);
    }
    if (client.proc.exitCode !== null) {
      throw new Error(`client for ${client.spec.character} exited early with code ${client.proc.exitCode}`);
    }
    try {
      const reqSig = signal ? AbortSignal.any([signal, AbortSignal.timeout(3_000)]) : AbortSignal.timeout(3_000);
      const res = await fetch(`${client.url}/status`, {
        headers: {
          Authorization: `Bearer ${client.token}`,
          ...(contract ? { "X-Agent-Contract": contract } : {}),
        },
        signal: reqSig,
      });
      if (res.ok) {
        const body = (await res.json()) as { in_world?: boolean; player?: { name?: string } | null };
        if (body.in_world && body.player) return;
      }
    } catch {
      if (signal?.aborted) {
        throw new Error(`cancelled waiting for ${client.spec.character} (${String(signal.reason ?? "aborted")})`);
      }
      // Starting up.
    }
    await abortableSleep(500, signal);
  }
  throw new Error(`timed out waiting for ${client.spec.character} (${client.url}) to enter world`);
}

/** Prepare a member client's isolated `WRATHPLUS_HOME` directory (token file + optional Plus profile). */
export function prepareMemberClientHome(
  homeDir: string,
  options: { plus?: boolean },
): { token: string; tokenFile: string } {
  mkdirSync(homeDir, { recursive: true, mode: 0o700 });
  const token = randomBytes(24).toString("hex");
  const tokenFile = join(homeDir, "token");
  writeFileSync(tokenFile, token, { mode: 0o600 });

  if (options.plus) {
    writeFileSync(join(homeDir, "config.toml"), '[experience]\nprofile = "plus"\n', { mode: 0o600 });
  }
  return { token, tokenFile };
}

function spawnMemberClient(
  spec: PartyMemberSpec,
  port: number,
  partyClientsRoot: string,
  options: RunPartyEvalOptions,
  headed: boolean,
  contract: string | null,
): SpawnedClient {
  const homeDir = join(partyClientsRoot, spec.member);
  const { token, tokenFile } = prepareMemberClientHome(homeDir, { plus: options.plus });

  const password = options.passwordFor ? options.passwordFor(spec.account) : spec.account;
  const pwEnvKey = `WP_PARTY_PW_${spec.member.toUpperCase()}`;
  const args = [
    options.binary,
    "--server",
    options.server,
    "--account",
    spec.account,
    "--password-env",
    pwEnvKey,
    "--realm",
    options.realm,
    "--character",
    spec.character,
    "--enter-world",
    "--agent-port",
    String(port),
    ...(contract ? ["--agent-contract", contract] : []),
  ];

  const env: Record<string, string | undefined> = {
    ...process.env,
    WOW_DATA: options.dataDir,
    WOW_CLIENT_PROFILE: "wrath",
    WOW_LOCALE: "enUS",
    WRATHPLUS_HOME: homeDir,
    WOW_AGENT_TOKEN: token,
    [pwEnvKey]: password,
    ...(options.mmapsDir ? { WOW_NAV_MMAPS: options.mmapsDir } : {}),
  };
  if (headed) {
    delete env.WOW_HEADLESS;
  } else {
    env.WOW_HEADLESS = "1";
  }

  const logPath = join(homeDir, "client.log");
  const proc = Bun.spawn(args, {
    env,
    stdout: Bun.file(logPath),
    stderr: Bun.file(logPath),
  });

  return {
    spec,
    port,
    url: `http://127.0.0.1:${port}`,
    homeDir,
    tokenFile,
    token,
    headed,
    proc,
  };
}

/** Run a coordinated multi-agent party eval (default: 5-man `deadmines@1`). */
export async function runPartyEval(options: RunPartyEvalOptions): Promise<PartyEvalSummary> {
  const evalId = options.evalId ?? DEADMINES_EVAL_ID;
  const evalDef = getEval(evalId);
  if (!evalDef || !evalDef.dungeon) {
    throw new Error(`eval "${evalId}" is not a dungeon/party eval (expected ${DEADMINES_EVAL_ID})`);
  }
  const drivers = options.drivers ?? EVAL_DRIVERS;
  const driver = drivers[options.driver];
  if (!driver) {
    throw new Error(`unknown driver "${options.driver}" (available: ${Object.keys(drivers).join(", ")})`);
  }
  if (options.maxCostUsd !== undefined) {
    if (!(Number.isFinite(options.maxCostUsd) && options.maxCostUsd > 0)) {
      throw new Error("--max-cost-usd must be > 0");
    }
    if (!driver.supportsCostBudget) {
      const supported = Object.values(drivers)
        .filter((d) => d.supportsCostBudget)
        .map((d) => d.id);
      throw new Error(
        `--max-cost-usd is not supported for driver "${driver.id}" (no live USD cost metering; supported: ${supported.join(", ") || "none"})`,
      );
    }
  }
  if (!options.spawnClient) {
    if (!existsSync(options.binary)) {
      throw new Error(`wrathplus binary not found at ${options.binary}`);
    }
    if (!existsSync(options.dataDir)) {
      throw new Error(`WoW Data directory not found at ${options.dataDir}`);
    }
  }

  const log = options.log ?? ((line) => console.log(line));
  const contract = options.contract === undefined ? "wrathbench" : options.contract;
  const members = selectPartyMembers(DEADMINES_MEMBERS, options.memberFilter);
  const headedSet = new Set((options.headedMembers ?? []).map((s) => s.trim().toLowerCase()).filter(Boolean));
  const basePort = options.basePort ?? 17991;
  const partyId = makePartyId(evalId, options.driver, options.model);
  const startedAt = new Date().toISOString();

  if (options.stage) {
    if (!options.wrathbenchDir) {
      throw new Error("pass --wrathbench-dir <path> (or set WRATHBENCH_DIR) when using --stage");
    }
    await stageDeadminesParty(options.wrathbenchDir, options.wrathbenchNetwork ?? "wrathbench_wrathbench", members, partyId, log);
  }

  const partyClientsRoot = join(evalsDir(options.home), "party-clients", partyId);
  mkdirSync(partyClientsRoot, { recursive: true, mode: 0o700 });
  const partyEventsFile = join(partyClientsRoot, "party-kills.jsonl");
  const spawned: SpawnedClient[] = [];

  // Install cancellation BEFORE spawning any client so SIGINT/SIGTERM during readiness always cleans up.
  const sharedAbort = new AbortController();
  const onSig = () => {
    log("[party] interrupted by signal — stopping all members");
    if (!sharedAbort.signal.aborted) sharedAbort.abort("manual-stop");
  };
  const onExternalAbort = () => {
    if (!sharedAbort.signal.aborted) sharedAbort.abort(options.signal?.reason ?? "manual-stop");
  };
  process.once("SIGINT", onSig);
  process.once("SIGTERM", onSig);
  if (options.signal) {
    if (options.signal.aborted) onExternalAbort();
    else options.signal.addEventListener("abort", onExternalAbort, { once: true });
  }

  const spawnFn = options.spawnClient ?? spawnMemberClient;
  const runMemberFn = options.runMemberEval ?? runEval;
  const readinessTimeoutMs = options.readinessTimeoutMs ?? 45_000;

  try {
    if (sharedAbort.signal.aborted) {
      throw new Error(`party launch cancelled (${String(sharedAbort.signal.reason ?? "aborted")})`);
    }
    log(
      `[party] launching ${members.length} WrathPlus client(s) for ${partyId} ` +
        `(server=${options.server}, realm=${options.realm}, headed=[${[...headedSet].join(",") || "none"}]${options.plus ? ", plus" : ""})`,
    );
    for (let i = 0; i < members.length; i++) {
      if (sharedAbort.signal.aborted) {
        throw new Error(`party launch cancelled (${String(sharedAbort.signal.reason ?? "aborted")})`);
      }
      const spec = members[i]!;
      const headed = headedSet.has(spec.member.toLowerCase()) || headedSet.has("all");
      const client = spawnFn(spec, basePort + i, partyClientsRoot, options, headed, contract);
      spawned.push(client);
    }

    const readySettled = await Promise.allSettled(
      spawned.map(async (c) => {
        try {
          await waitForClientInWorld(c, contract, readinessTimeoutMs, sharedAbort.signal);
          log(`[party] ready in world: ${c.spec.character} (${c.spec.member}, ${c.headed ? "headed" : "headless"}, ${c.url})`);
        } catch (err) {
          if (!sharedAbort.signal.aborted) sharedAbort.abort("readiness-failed");
          throw err;
        }
      }),
    );
    const firstReadyError = readySettled.find((r): r is PromiseRejectedResult => r.status === "rejected");
    if (firstReadyError) throw firstReadyError.reason;

    const sharedKilledBosses = new Set<number>();
    const memberCosts = new Map<string, number>();
    const partyBudget =
      options.maxCostUsd !== undefined
        ? createBudgetAllocator(options.maxCostUsd, members.length, (spent) => {
            if (!sharedAbort.signal.aborted) {
              log(
                `[party] combined cost limit reached ($${spent.toFixed(2)} >= $${options.maxCostUsd!.toFixed(2)}) — stopping all party members`,
              );
              sharedAbort.abort("max-cost");
            }
          })
        : undefined;
    const checkCombinedCost = (member: string, costUsd: number | null | undefined) => {
      if (typeof costUsd !== "number" || !Number.isFinite(costUsd)) return;
      memberCosts.set(member, costUsd);
      if (options.maxCostUsd === undefined || sharedAbort.signal.aborted) return;
      let combined = 0;
      for (const c of memberCosts.values()) combined += c;
      if (combined >= options.maxCostUsd) {
        log(
          `[party] combined cost limit reached ($${combined.toFixed(2)} >= $${options.maxCostUsd.toFixed(2)}) — stopping all party members`,
        );
        sharedAbort.abort("max-cost");
      }
    };

    // Use allSettled + shared abort on any member failure so every started sibling finishes
    // finalization (MCP close, session flush, ownership release) BEFORE clients are torn down.
    const settled = await Promise.allSettled(
      spawned.map(async (client) => {
        try {
          const promptOverride = buildDeadminesPrompt(client.spec, members);
          const summary = await runMemberFn({
            home: options.home,
            evalId,
            driver: options.driver,
            model: options.model,
            effort: options.effort,
            url: client.url,
            token: client.token,
            tokenFile: client.tokenFile,
            agentId: client.spec.account,
            contract,
            autoplay: options.autoplay,
            allowExisting: options.allowExisting,
            maxDurationMs: options.maxDurationMs,
            idleMs: options.idleMs,
            maxTurns: options.maxTurns,
            budget: partyBudget,
            drivers: options.drivers,
            character: client.spec.character,
            promptOverride,
            party: { id: partyId, member: client.spec.member, role: client.spec.role, size: members.length },
            partyEventsFile,
            externalSignal: sharedAbort.signal,
            sharedKilledBosses,
            onCostUpdate: (costUsd) => checkCombinedCost(client.spec.member, costUsd),
            onBossKill: ({ entry, name }) => {
              log(`[party] ${client.spec.character} observed boss kill: ${name} (#${entry})`);
              if (entry === evalDef.dungeon!.goalBossEntry && !sharedAbort.signal.aborted) {
                log(`[party] VICTORY: ${name} defeated — stopping all party members cleanly!`);
                sharedAbort.abort("goal-complete");
              }
            },
            log: (line) => log(`[${client.spec.member}] ${line}`),
          });
          checkCombinedCost(client.spec.member, summary.run.costUsd);
          const abortCode = abortCodeFromEndReason(summary.run.endReason);
          if (!sharedAbort.signal.aborted && !summary.score.passed && abortCode) {
            log(
              `[party] ${client.spec.character} (${client.spec.member}) ended early (${summary.run.endReason}) — stopping remaining party members`,
            );
            sharedAbort.abort(`member-${abortCode}`);
          }
          return { client, summary };
        } catch (err) {
          if (!sharedAbort.signal.aborted) sharedAbort.abort("member-failed");
          throw err;
        }
      }),
    );

    const firstMemberError = settled.find((r): r is PromiseRejectedResult => r.status === "rejected");
    if (firstMemberError) throw firstMemberError.reason;
    const results = settled.map((r) => (r as PromiseFulfilledResult<{ client: SpawnedClient; summary: EvalRunnerSummary }>).value);

    const endedAt = new Date().toISOString();
    const passed = results.some((r) => r.summary.score.passed) || sharedKilledBosses.has(evalDef.dungeon.goalBossEntry);
    const totalCostUsd = results.reduce((acc, r) => acc + (r.summary.run.costUsd ?? 0), 0);

    const summary: PartyEvalSummary = {
      partyId,
      evalId,
      driver: options.driver,
      model: options.model,
      startedAt,
      endedAt,
      passed,
      killedBossEntries: [...sharedKilledBosses].sort((a, b) => a - b),
      totalCostUsd: Math.round(totalCostUsd * 10_000) / 10_000,
      members: results.map(({ client, summary: s }) => ({
        member: client.spec.member,
        role: client.spec.role,
        character: client.spec.character,
        account: client.spec.account,
        runId: s.run.id,
        status: s.run.status,
        score: s.score.total,
        passed: s.score.passed,
        deaths: s.score.metrics.deaths,
        turns: s.run.turns,
        toolCalls: s.run.toolCalls,
        costUsd: s.run.costUsd,
      })),
    };

    writeFileSync(join(evalsDir(options.home), `party-${partyId}.json`), `${JSON.stringify(summary, null, 2)}\n`, {
      mode: 0o600,
    });
    return summary;
  } finally {
    process.off("SIGINT", onSig);
    process.off("SIGTERM", onSig);
    options.signal?.removeEventListener("abort", onExternalAbort);
    for (const c of spawned) {
      try {
        c.proc.kill("SIGTERM");
      } catch {
        // Already exited.
      }
    }
    await Promise.all(
      spawned.map((c) => Promise.race([c.proc.exited, Bun.sleep(4_000).then(() => c.proc.kill("SIGKILL"))]).catch(() => {})),
    );
    // Remove per-run bearer tokens & temporary client dirs once clients have exited.
    try {
      rmSync(partyClientsRoot, { recursive: true, force: true });
    } catch {
      // Best-effort cleanup.
    }
  }
}

export function formatPartySummary(summary: PartyEvalSummary, scores?: Map<string, EvalScore>): string {
  const lines = [
    `Party: ${summary.partyId}  |  Eval: ${summary.evalId}  |  ${summary.passed ? "PASSED" : "INCOMPLETE"}  |  Bosses: ${summary.killedBossEntries.length}  |  Total cost: $${summary.totalCostUsd.toFixed(2)}`,
  ];
  for (const m of summary.members) {
    const extra = scores?.get(m.runId)?.rubric.goal.detail;
    lines.push(
      `  ${m.member.padEnd(8)} (${m.character.padEnd(11)})  ${m.status.padEnd(8)} ${m.score.toFixed(1).padStart(5)}/100  deaths=${m.deaths}  turns=${m.turns}  calls=${m.toolCalls}  run=${m.runId}${extra ? `  [${extra}]` : ""}`,
    );
  }
  return lines.join("\n");
}
