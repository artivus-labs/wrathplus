// Multi-agent party eval orchestrator (`bun run agent eval party`):
// optionally stages a fresh party via WrathBench's `stage-party.ts`, spawns WrathPlus clients
// (mixing headed Plus-graphics POVs and headless teammates), waits for every member in-world,
// runs all drivers concurrently with shared boss-kill / victory sync, and cleans up on exit.

import { randomBytes } from "node:crypto";
import {
  chmodSync,
  closeSync,
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join, resolve } from "node:path";
import {
  buildDeadminesPrompt,
  buildIccPrompt,
  DEADMINES_EVAL_ID,
  DEADMINES_MEMBERS,
  evalsDir,
  getEval,
  ICECROWN_CITADEL_25_EVAL_ID,
  ICECROWN_CITADEL_25_MEMBERS,
  ICECROWN_CITADEL_EVAL_ID,
  ICECROWN_CITADEL_MEMBERS,
  type EvalScore,
  type PartyMemberSpec,
} from "../../../console/server/evals.ts";
import { needsRestart } from "../manager.ts";
import {
  createAutoRecordHub,
  describeAutoRecordTriggers,
  hasAutoRecordTriggers,
  selectAutoRecordMembers,
  type AutoRecordConfig,
} from "./auto-record.ts";
import { abortableSleep, abortCodeFromEndReason, createBudgetAllocator } from "./drivers/shared.ts";
import {
  isSupportedHybridDriver,
  runLightSquad,
  SUPPORTED_HYBRID_DRIVERS,
  type LightSquadResult,
  type RunLightSquadOptions,
} from "./light-squad-runner.ts";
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
  /** Run unselected roster members as WrathBench light clients alongside WrathPlus 3D clients. */
  hybrid?: boolean;
  /** Override WrathBench mod-agent URL for `--hybrid` (default `http://127.0.0.1:8086`). */
  lightModuleUrl?: string;
  /** Override model for the `--hybrid` light-client squad coordinator (defaults to `model`). */
  lightModel?: string;
  /** Run WrathBench's `infra/fixtures/stage-party.ts` via Docker before launching clients. */
  stage?: boolean;
  /** Path to the WrathBench repository checkout (for `--stage` and `--hybrid`). */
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
  /** Interval in ms between client health checks for auto-reconnect (default 10_000). */
  reconnectPollMs?: number;
  /** Maximum automatic client restarts per member after a disconnect or crash (default 5; 0 disables). */
  maxClientRestarts?: number;
  /** Optional event-triggered automatic MP4 recording config. */
  autoRecord?: AutoRecordConfig;
  /** Party members to record when `autoRecord` is set (default: first tank + first healer, or "all"). */
  recordMembers?: readonly string[];
  /** Optional client spawner override (testing). */
  spawnClient?: (
    spec: PartyMemberSpec,
    port: number,
    partyClientsRoot: string,
    options: RunPartyEvalOptions,
    headed: boolean,
    contract: string | null,
    existing?: ReuseMemberClient,
  ) => SpawnedClient;
  /** Optional driver registry override (testing). */
  drivers?: Readonly<Record<string, EvalDriver>>;
  /** Optional member eval runner override (testing). */
  runMemberEval?: (opts: RunEvalOptions) => Promise<EvalRunnerSummary>;
  /** Optional hybrid light-squad runner override (testing). */
  runLightSquad?: (opts: RunLightSquadOptions) => Promise<LightSquadResult>;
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
  /** True when at least one paid participant ended without reporting final spend (e.g. mid-query abort). */
  costIncomplete?: boolean;
  lightSquad?: {
    seats: number;
    status: LightSquadResult["status"];
    endReason?: LightSquadResult["endReason"];
    turns: number;
    costUsd: number | null;
    error?: string;
  };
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

export interface ReuseMemberClient {
  token: string;
  tokenFile: string;
  homeDir: string;
  /** 1-based spawn attempt (attempt 2 writes `client.restart-1.log`, etc.). */
  attempt: number;
}

export interface SpawnedClientProc {
  readonly exitCode: number | null;
  readonly signalCode?: number | NodeJS.Signals | null;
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

/** Return the roster seats not selected for WrathPlus 3D clients (used by `--hybrid`). */
export function selectHybridLightMembers(
  all: readonly PartyMemberSpec[],
  selected: readonly PartyMemberSpec[],
): PartyMemberSpec[] {
  const chosen = new Set(selected.map((m) => m.character.toLowerCase()));
  return all.filter((m) => !chosen.has(m.character.toLowerCase()));
}

function partySpecForEval(evalId: string): {
  members: readonly PartyMemberSpec[];
  scenario: string;
  level: number;
  buildPrompt: (member: PartyMemberSpec, roster: readonly PartyMemberSpec[], maxDurationMs: number) => string;
} {
  if (evalId === ICECROWN_CITADEL_25_EVAL_ID) {
    return {
      members: ICECROWN_CITADEL_25_MEMBERS,
      scenario: "icecrown-steps",
      level: 80,
      buildPrompt: buildIccPrompt,
    };
  }
  if (evalId === ICECROWN_CITADEL_EVAL_ID) {
    return {
      members: ICECROWN_CITADEL_MEMBERS,
      scenario: "icecrown-steps",
      level: 80,
      buildPrompt: buildIccPrompt,
    };
  }
  return {
    members: DEADMINES_MEMBERS,
    scenario: "moonbrook-mine",
    level: 20,
    buildPrompt: buildDeadminesPrompt,
  };
}

/** Invoke WrathBench's `stage-party.ts` inside `oven/bun:1.4.4` on the local WrathBench Docker network. */
export async function stageDeadminesParty(
  wrathbenchDir: string,
  network: string,
  members: readonly PartyMemberSpec[],
  partyId: string,
  log: (line: string) => void,
  opts?: { scenario?: string; level?: number; label?: string },
): Promise<void> {
  const envFile = join(wrathbenchDir, ".env");
  if (!existsSync(envFile)) {
    throw new Error(`WrathBench .env not found at ${envFile} (required for --stage)`);
  }
  const scenario = opts?.scenario ?? "moonbrook-mine";
  const level = opts?.level ?? 20;
  const label = opts?.label ?? (scenario === "icecrown-steps" ? "Icecrown Citadel" : "Deadmines");
  const req = {
    party: partyId,
    campaign: "wrathplus-eval",
    version: 1,
    scenario,
    level,
    members: members.map((m) => ({
      member: m.member,
      role: m.role,
      ...(m.spec ? { spec: m.spec } : {}),
      race: m.race,
      class: m.class,
      character: m.character,
      account: m.account,
      runId: `${partyId}-${m.member}`,
    })),
  };
  log(`[party] staging ${members.length} ${label} members via ${wrathbenchDir}/infra/fixtures/stage-party.ts ...`);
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

function procExited(proc: SpawnedClientProc): boolean {
  return proc.exitCode !== null || (proc.signalCode ?? null) !== null;
}

async function stopClientProc(proc: SpawnedClientProc, killAfterMs = 4_000): Promise<void> {
  if (procExited(proc)) {
    await Promise.race([proc.exited, Bun.sleep(500)]).catch(() => {});
    return;
  }
  try {
    proc.kill("SIGTERM");
  } catch {
    // Already exited.
  }
  let killTimer: ReturnType<typeof setTimeout> | undefined;
  let timedOut = false;
  try {
    await Promise.race([
      proc.exited.catch(() => {}),
      new Promise<void>((resolve) => {
        killTimer = setTimeout(() => {
          timedOut = true;
          try {
            proc.kill("SIGKILL");
          } catch {
            // Already exited.
          }
          resolve();
        }, killAfterMs);
      }),
    ]);
  } finally {
    if (killTimer !== undefined) clearTimeout(killTimer);
  }
  if (timedOut) {
    await Promise.race([proc.exited, Bun.sleep(1_000)]).catch(() => {});
  }
}

async function fetchClientStatus(
  client: SpawnedClient,
  contract: string | null,
  signal?: AbortSignal,
): Promise<Record<string, unknown> | null> {
  try {
    const reqSig = signal ? AbortSignal.any([signal, AbortSignal.timeout(3_000)]) : AbortSignal.timeout(3_000);
    const res = await fetch(`${client.url}/status`, {
      headers: {
        Authorization: `Bearer ${client.token}`,
        ...(contract ? { "X-Agent-Contract": contract } : {}),
      },
      signal: reqSig,
    });
    if (!res.ok) return null;
    const body = (await res.json()) as unknown;
    return body && typeof body === "object" ? (body as Record<string, unknown>) : null;
  } catch {
    return null;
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
    if (procExited(client.proc)) {
      const detail = client.proc.signalCode ?? `code ${client.proc.exitCode}`;
      throw new Error(`client for ${client.spec.character} exited early (${detail})`);
    }
    const body = await fetchClientStatus(client, contract, signal);
    if (signal?.aborted) {
      throw new Error(`cancelled waiting for ${client.spec.character} (${String(signal.reason ?? "aborted")})`);
    }
    if (body?.in_world && body.player) return;
    await abortableSleep(500, signal);
  }
  throw new Error(`timed out waiting for ${client.spec.character} (${client.url}) to enter world`);
}

/** Log filename inside a member's `WRATHPLUS_HOME` for a 1-based spawn attempt (preserves prior logs on restart). */
export function clientLogNameForAttempt(attempt: number): string {
  return attempt <= 1 ? "client.log" : `client.restart-${attempt - 1}.log`;
}

const CLIENT_LOG_RE = /^client(?:\.restart-(\d+))?\.log$/;

/** Preserve every member's `client*.log` files into `logsDir` (mode 0600) before temporary token dirs are wiped.
 *  Never copies bearer tokens, `config.toml`, or symlinks. */
export function preservePartyClientLogs(
  spawned: readonly SpawnedClient[],
  logsDir: string,
  warn?: (line: string) => void,
): string[] {
  const saved: string[] = [];
  let dirCreated = false;
  for (const client of spawned) {
    if (!existsSync(client.homeDir)) continue;
    let entries: string[];
    try {
      entries = readdirSync(client.homeDir);
    } catch (err) {
      warn?.(
        `[party] warning: could not list client logs for ${client.spec.member}: ${err instanceof Error ? err.message : String(err)}`,
      );
      continue;
    }
    const matches = entries
      .map((name) => {
        const m = CLIENT_LOG_RE.exec(name);
        return m ? { name, restartIndex: m[1] ? Number(m[1]) : 0 } : null;
      })
      .filter((x): x is { name: string; restartIndex: number } => x !== null)
      .sort((a, b) => a.restartIndex - b.restartIndex);

    for (const { name, restartIndex } of matches) {
      const src = join(client.homeDir, name);
      try {
        if (!lstatSync(src).isFile()) continue;
        if (!dirCreated) {
          mkdirSync(logsDir, { recursive: true, mode: 0o700 });
          dirCreated = true;
        }
        const suffix = restartIndex === 0 ? ".log" : `.restart-${restartIndex}.log`;
        const dst = join(logsDir, `${client.spec.member}${suffix}`);
        copyFileSync(src, dst);
        chmodSync(dst, 0o600);
        saved.push(dst);
      } catch (err) {
        warn?.(
          `[party] warning: could not preserve ${client.spec.member}/${name}: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    }
  }
  return saved;
}

/** Prepare a member client's isolated `WRATHPLUS_HOME` directory (token file + optional Plus profile). */
export function prepareMemberClientHome(
  homeDir: string,
  options: { plus?: boolean; token?: string },
): { token: string; tokenFile: string } {
  mkdirSync(homeDir, { recursive: true, mode: 0o700 });
  const token = options.token ?? randomBytes(24).toString("hex");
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
  existing?: ReuseMemberClient,
): SpawnedClient {
  const homeDir = existing?.homeDir ?? join(partyClientsRoot, spec.member);
  const { token, tokenFile } = prepareMemberClientHome(homeDir, {
    plus: options.plus,
    token: existing?.token,
  });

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
    WOW_ALLOW_ACCOUNT: "1",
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

  const logPath = join(homeDir, clientLogNameForAttempt(existing?.attempt ?? 1));
  const logFd = openSync(logPath, "w", 0o600);
  chmodSync(logPath, 0o600);
  let proc: ReturnType<typeof Bun.spawn>;
  try {
    proc = Bun.spawn(args, {
      env,
      stdout: logFd,
      stderr: logFd,
    });
  } finally {
    closeSync(logFd);
  }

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

/** Watch a live party client and automatically restart it into the same character (reusing port
 *  and bearer token) if it crashes or drops back to the `Login` screen. */
async function keepPartyClient(
  client: SpawnedClient,
  contract: string | null,
  partyClientsRoot: string,
  options: RunPartyEvalOptions,
  spawnFn: NonNullable<RunPartyEvalOptions["spawnClient"]>,
  readinessTimeoutMs: number,
  signal: AbortSignal,
  log: (line: string) => void,
  onTerminalFailure: (reason: string) => void,
): Promise<void> {
  const maxRestarts = options.maxClientRestarts ?? 5;
  if (maxRestarts <= 0) return;
  const pollMs = Math.max(20, options.reconnectPollMs ?? 10_000);
  let wasInWorld = true;
  let restarts = 0;

  while (!signal.aborted) {
    await abortableSleep(pollMs, signal);
    if (signal.aborted) return;

    const exitedBefore = procExited(client.proc);
    let status: Record<string, unknown> | null = null;
    if (!exitedBefore) {
      status = await fetchClientStatus(client, contract, signal);
      if (signal.aborted) return;
      if (status?.in_world) wasInWorld = true;
    }
    const exited = exitedBefore || procExited(client.proc);
    if (!needsRestart(status, wasInWorld, exited)) continue;

    if (restarts >= maxRestarts) {
      log(
        `[party] ${client.spec.character} (${client.spec.member}) ${exited ? "exited" : "dropped to Login"} ` +
          `after ${maxRestarts} restart(s) — stopping party`,
      );
      onTerminalFailure("client-reconnect-exhausted");
      return;
    }

    restarts++;
    const reason = exited
      ? `exited (${client.proc.signalCode ?? `code ${client.proc.exitCode}`})`
      : "dropped to Login screen";
    log(
      `[party] ${client.spec.character} (${client.spec.member}) ${reason} — restarting client (attempt ${restarts}/${maxRestarts})...`,
    );

    await stopClientProc(client.proc);
    if (signal.aborted) return;

    try {
      const next = spawnFn(client.spec, client.port, partyClientsRoot, options, client.headed, contract, {
        token: client.token,
        tokenFile: client.tokenFile,
        homeDir: client.homeDir,
        attempt: restarts + 1,
      });
      client.proc = next.proc;
    } catch (err) {
      if (signal.aborted) return;
      log(
        `[party] reconnect spawn ${restarts}/${maxRestarts} for ${client.spec.character} (${client.spec.member}) failed: ` +
          `${err instanceof Error ? err.message : String(err)}`,
      );
      if (restarts >= maxRestarts) {
        log(
          `[party] ${client.spec.character} (${client.spec.member}) exhausted ${maxRestarts} restart(s) — stopping party`,
        );
        onTerminalFailure("client-reconnect-exhausted");
        return;
      }
      continue;
    }

    try {
      await waitForClientInWorld(client, contract, readinessTimeoutMs, signal);
      if (signal.aborted) return;
      wasInWorld = true;
      log(`[party] reconnected in world: ${client.spec.character} (${client.spec.member}, restart #${restarts})`);
    } catch (err) {
      if (signal.aborted) return;
      log(
        `[party] reconnect attempt ${restarts}/${maxRestarts} for ${client.spec.character} (${client.spec.member}) failed: ` +
          `${err instanceof Error ? err.message : String(err)}`,
      );
      await stopClientProc(client.proc);
      if (signal.aborted) return;
      if (restarts >= maxRestarts) {
        log(
          `[party] ${client.spec.character} (${client.spec.member}) exhausted ${maxRestarts} restart(s) — stopping party`,
        );
        onTerminalFailure("client-reconnect-exhausted");
        return;
      }
    }
  }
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
  const spec = partySpecForEval(evalId);
  const members = selectPartyMembers(spec.members, options.memberFilter);
  const lightMembers = options.hybrid ? selectHybridLightMembers(spec.members, members) : [];
  if (options.hybrid) {
    if (!isSupportedHybridDriver(options.driver)) {
      throw new Error(
        `--hybrid does not support --driver "${options.driver}" (supported hybrid drivers: ${SUPPORTED_HYBRID_DRIVERS.join(", ")})`,
      );
    }
    if (lightMembers.length === 0) {
      throw new Error(
        `--hybrid requires --members <subset> so remaining roster seats run as WrathBench light clients (all ${spec.members.length} seats are currently on WrathPlus)`,
      );
    }
    if (!options.wrathbenchDir) {
      throw new Error("pass --wrathbench-dir <path> (or set WRATHBENCH_DIR) when using --hybrid");
    }
  }
  const promptRoster =
    options.hybrid || evalId === ICECROWN_CITADEL_EVAL_ID || evalId === ICECROWN_CITADEL_25_EVAL_ID ? spec.members : members;
  const recordMemberSet = hasAutoRecordTriggers(options.autoRecord)
    ? selectAutoRecordMembers(members, options.recordMembers)
    : null;
  const autoRecordHub = recordMemberSet ? createAutoRecordHub() : undefined;
  const watchBossEntries = options.autoRecord
    ? [...new Set([...(options.autoRecord.bossEntries ?? []), ...(options.autoRecord.bossKillEntries ?? [])])]
    : undefined;
  const headedSet = new Set((options.headedMembers ?? []).map((s) => s.trim().toLowerCase()).filter(Boolean));
  const basePort = options.basePort ?? 17991;
  const partyId = makePartyId(evalId, options.driver, options.model);
  const startedAt = new Date().toISOString();

  if (options.stage) {
    if (!options.wrathbenchDir) {
      throw new Error("pass --wrathbench-dir <path> (or set WRATHBENCH_DIR) when using --stage");
    }
    const stageRoster = options.hybrid ? spec.members : members;
    await stageDeadminesParty(options.wrathbenchDir, options.wrathbenchNetwork ?? "wrathbench_wrathbench", stageRoster, partyId, log, {
      scenario: spec.scenario,
      level: spec.level,
      label: evalDef.title,
    });
  }

  const partyClientsRoot = join(evalsDir(options.home), "party-clients", partyId);
  const partyLogsDir = join(evalsDir(options.home), "party-logs", partyId);
  mkdirSync(partyClientsRoot, { recursive: true, mode: 0o700 });
  const partyEventsFile = join(partyClientsRoot, "party-kills.jsonl");
  const spawned: SpawnedClient[] = [];
  const watchdogAborts: AbortController[] = [];
  const watchdogTasks: Promise<void>[] = [];
  const lightSquadAbort = new AbortController();
  let lightSquadPromise: Promise<LightSquadResult> | null = null;
  let partyFinishing = false;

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
        `(server=${options.server}, realm=${options.realm}, headed=[${[...headedSet].join(",") || "none"}]${options.plus ? ", plus" : ""}` +
        `${recordMemberSet && options.autoRecord ? `, auto-record=[${[...recordMemberSet].join(",")}] on ${describeAutoRecordTriggers(options.autoRecord)}` : ""})`,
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
    const hasPaidLightSquad = Boolean(options.hybrid && lightMembers.length > 0 && options.driver !== "stub");
    const budgetSlots = hasPaidLightSquad ? members.length + 1 : members.length;
    const partyBudget =
      options.maxCostUsd !== undefined
        ? createBudgetAllocator(options.maxCostUsd, budgetSlots, (spent) => {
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

    const abortLightSquad = () => {
      if (!lightSquadAbort.signal.aborted) lightSquadAbort.abort(sharedAbort.signal.reason ?? "party-stop");
    };
    if (sharedAbort.signal.aborted) abortLightSquad();
    else sharedAbort.signal.addEventListener("abort", abortLightSquad, { once: true });

    const runLightSquadFn = options.runLightSquad ?? runLightSquad;
    if (options.hybrid && lightMembers.length > 0) {
      const rawLightPromise = runLightSquadFn({
        driver: options.driver,
        evalId,
        evalName: evalDef.title,
        lightMembers,
        wrathplusMembers: members,
        wrathbenchDir: options.wrathbenchDir!,
        moduleUrl: options.lightModuleUrl,
        model: options.lightModel ?? options.model,
        maxDurationMs: options.maxDurationMs ?? evalDef.maxDurationMs,
        signal: lightSquadAbort.signal,
        ...(hasPaidLightSquad && partyBudget ? { budget: partyBudget } : {}),
        onCost: (usd) => checkCombinedCost("light-squad", usd),
        log,
      });

      // Observe the light-squad promise immediately at launch: any error, rejection, budget
      // exhaustion, or premature loss of the required squad aborts the active 3D party so paid
      // members finalize cleanly instead of continuing without their raid.
      lightSquadPromise = rawLightPromise.then(
        (res): LightSquadResult => {
          if (res.costUsd !== null) checkCombinedCost("light-squad", res.costUsd);
          if (!partyFinishing && !sharedAbort.signal.aborted) {
            if (res.endReason === "max-cost") {
              log("[party] hybrid light-squad hit cost limit — stopping all party members");
              sharedAbort.abort("max-cost");
            } else if (res.status === "error") {
              log(`[party] hybrid light-squad failed (${res.error ?? "error"}) — stopping all party members`);
              sharedAbort.abort("light-squad-error");
            } else {
              log(`[party] hybrid light-squad ended early (${res.status}) — stopping remaining party members`);
              sharedAbort.abort("light-squad-ended");
            }
          }
          return res;
        },
        (err): LightSquadResult => {
          const detail = err instanceof Error ? err.message : String(err);
          if (!partyFinishing && !sharedAbort.signal.aborted) {
            log(`[party] hybrid light-squad rejected (${detail}) — stopping all party members`);
            sharedAbort.abort("light-squad-error");
          }
          return { status: "error", endReason: "error", turns: 0, costUsd: null, error: detail };
        },
      );
    }

    // Use allSettled + shared abort on any member failure so every started sibling finishes
    // finalization (MCP close, session flush, ownership release) BEFORE clients are torn down.
    const settled = await Promise.allSettled(
      spawned.map(async (client) => {
        const memberWatchdogAbort = new AbortController();
        const abortMemberWatchdog = () => {
          if (!memberWatchdogAbort.signal.aborted) memberWatchdogAbort.abort(sharedAbort.signal.reason ?? "party-stop");
        };
        watchdogAborts.push(memberWatchdogAbort);
        if (sharedAbort.signal.aborted) abortMemberWatchdog();
        else sharedAbort.signal.addEventListener("abort", abortMemberWatchdog, { once: true });

        const onWatchdogFailure = (reason: string) => {
          if (!sharedAbort.signal.aborted) sharedAbort.abort(reason);
        };
        const watchdogTask = keepPartyClient(
          client,
          contract,
          partyClientsRoot,
          options,
          spawnFn,
          readinessTimeoutMs,
          memberWatchdogAbort.signal,
          log,
          onWatchdogFailure,
        ).catch((err) => {
          if (memberWatchdogAbort.signal.aborted) return;
          log(
            `[party] client watchdog error for ${client.spec.character} (${client.spec.member}): ` +
              `${err instanceof Error ? err.message : String(err)} — stopping party`,
          );
          onWatchdogFailure("client-watchdog-error");
        });
        watchdogTasks.push(watchdogTask);

        try {
          const promptOverride = spec.buildPrompt(
            client.spec,
            promptRoster,
            options.maxDurationMs ?? evalDef.maxDurationMs,
          );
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
            party: { id: partyId, member: client.spec.member, role: client.spec.role, size: promptRoster.length },
            partyEventsFile,
            externalSignal: sharedAbort.signal,
            sharedKilledBosses,
            autoRecord: recordMemberSet?.has(client.spec.member.toLowerCase()) ? options.autoRecord : undefined,
            autoRecordHub,
            autoRecordWatchBossEntries: watchBossEntries,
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
        } finally {
          sharedAbort.signal.removeEventListener("abort", abortMemberWatchdog);
          if (!memberWatchdogAbort.signal.aborted) memberWatchdogAbort.abort("member-finished");
          await watchdogTask;
        }
      }),
    );

    const firstMemberError = settled.find((r): r is PromiseRejectedResult => r.status === "rejected");
    if (firstMemberError) throw firstMemberError.reason;
    const results = settled.map((r) => (r as PromiseFulfilledResult<{ client: SpawnedClient; summary: EvalRunnerSummary }>).value);

    // Stop the hybrid light-client squad cleanly once all WrathPlus members finish.
    partyFinishing = true;
    let lightSquadResult: LightSquadResult | null = null;
    if (lightSquadPromise) {
      if (!lightSquadAbort.signal.aborted) lightSquadAbort.abort("party-finished");
      const pending = lightSquadPromise;
      lightSquadPromise = null;
      lightSquadResult = await pending;
    }

    const endedAt = new Date().toISOString();
    const passed = results.some((r) => r.summary.score.passed) || sharedKilledBosses.has(evalDef.dungeon.goalBossEntry);
    const totalCostUsd =
      results.reduce((acc, r) => acc + (r.summary.run.costUsd ?? 0), 0) + (lightSquadResult?.costUsd ?? 0);
    const costIncomplete =
      results.some((r) => r.summary.run.costUsd === null) ||
      (lightSquadResult !== null && lightSquadResult.costUsd === null);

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
      ...(costIncomplete ? { costIncomplete: true } : {}),
      ...(lightSquadResult
        ? {
            lightSquad: {
              seats: lightMembers.length,
              status: lightSquadResult.status,
              ...(lightSquadResult.endReason ? { endReason: lightSquadResult.endReason } : {}),
              turns: lightSquadResult.turns,
              costUsd: lightSquadResult.costUsd,
              ...(lightSquadResult.error ? { error: lightSquadResult.error } : {}),
            },
          }
        : {}),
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
    partyFinishing = true;
    process.off("SIGINT", onSig);
    process.off("SIGTERM", onSig);
    options.signal?.removeEventListener("abort", onExternalAbort);
    if (!lightSquadAbort.signal.aborted) lightSquadAbort.abort("party-cleanup");
    if (lightSquadPromise) {
      await lightSquadPromise.catch(() => undefined);
    }
    for (const ac of watchdogAborts) {
      if (!ac.signal.aborted) ac.abort("party-cleanup");
    }
    await Promise.allSettled(watchdogTasks);
    await Promise.all(spawned.map((c) => stopClientProc(c.proc)));
    // Preserve member client*.log files (never bearer tokens) before wiping temporary client dirs.
    const savedLogs = preservePartyClientLogs(spawned, partyLogsDir, log);
    if (savedLogs.length > 0) {
      log(`[party] saved ${savedLogs.length} client log(s) to ${partyLogsDir}`);
    }
    // Remove per-run bearer tokens & temporary client dirs once clients have exited.
    try {
      rmSync(partyClientsRoot, { recursive: true, force: true });
    } catch {
      // Best-effort cleanup.
    }
  }
}

export function formatPartySummary(summary: PartyEvalSummary, scores?: Map<string, EvalScore>): string {
  const costSuffix = summary.costIncomplete ? " (partial)" : "";
  const lines = [
    `Party: ${summary.partyId}  |  Eval: ${summary.evalId}  |  ${summary.passed ? "PASSED" : "INCOMPLETE"}  |  Bosses: ${summary.killedBossEntries.length}  |  Total cost: $${summary.totalCostUsd.toFixed(2)}${costSuffix}`,
  ];
  for (const m of summary.members) {
    const extra = scores?.get(m.runId)?.rubric.goal.detail;
    lines.push(
      `  ${m.member.padEnd(8)} (${m.character.padEnd(11)})  ${m.status.padEnd(8)} ${m.score.toFixed(1).padStart(5)}/100  deaths=${m.deaths}  turns=${m.turns}  calls=${m.toolCalls}  run=${m.runId}${extra ? `  [${extra}]` : ""}`,
    );
  }
  if (summary.lightSquad) {
    const ls = summary.lightSquad;
    const lsCost = ls.costUsd !== null ? `cost=$${ls.costUsd.toFixed(2)}` : "cost=unknown";
    lines.push(
      `  light-squad (${ls.seats} seats)  ${ls.status.padEnd(8)} turns=${ls.turns}  ${lsCost}${ls.error ? `  [${ls.error}]` : ""}`,
    );
  }
  return lines.join("\n");
}
