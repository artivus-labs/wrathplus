// Multi-team 3v3 Arena eval orchestrator (`bun run agent eval arena`):
// Stages two symmetric level-80 PvP teams (Team Alpha vs Team Beta), spawns 6 WrathPlus clients
// (headless by default, optional `--headed` / `--plus` POVs), queues both 3-player parties into a
// live 3v3 Arena Skirmish at Beka Zipwhistle, ports all 6 into the Arena prep room, runs all 6 AI
// drivers concurrently (supporting both mirror self-play and Model A vs Model B showdowns), stops
// cleanly when `GetBattlefieldWinner()` declares a winner, and writes a unified match report.

import { randomBytes } from "node:crypto";
import { chmodSync, copyFileSync, existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import {
  ARENA_3V3_EVAL_ID,
  ARENA_3V3_MAX_DURATION_MS,
  ARENA_3V3_MEMBERS,
  ARENA_BATTLEMASTER,
  ARENA_MAP_NAMES,
  ARENA_TEAM_ALPHA,
  ARENA_TEAM_BETA,
  buildArenaPrompt,
  evalsDir,
  isArenaMap,
  type ArenaMemberSpec,
  type ArenaTeamId,
} from "../../../console/server/evals.ts";
import {
  createAutoRecordHub,
  hasAutoRecordTriggers,
  type AutoRecordConfig,
} from "./auto-record.ts";
import { abortableSleep, createBudgetAllocator } from "./drivers/shared.ts";
import { EVAL_DRIVERS, runEval, type RunEvalOptions } from "./runner.ts";
import { stageArenaEval, type StageArenaOptions } from "./stage-arena.ts";
import { parseEnvFile } from "./stage-profession.ts";
import type { EvalDriver, EvalRunnerSummary } from "./types.ts";

export interface ArenaTeamConfig {
  driver: string;
  model: string;
  effort?: "low" | "medium" | "high" | "max";
}

export interface ArenaSpawnedClient {
  member: ArenaMemberSpec;
  port: number;
  url: string;
  token: string;
  tokenFile: string;
  logFile: string;
  proc: { exited: Promise<number>; kill: () => void };
}

export interface RunArenaEvalOptions {
  home: string;
  teamA: ArenaTeamConfig;
  teamB: ArenaTeamConfig;
  server: string;
  realm: string;
  binary: string;
  dataDir: string;
  mmapsDir?: string;
  basePort?: number;
  headedMembers?: readonly string[];
  plus?: boolean;
  stage?: boolean;
  wrathbenchDir?: string;
  contract?: string | null;
  autoplay?: boolean;
  allowExisting?: boolean;
  maxDurationMs?: number;
  idleMs?: number;
  maxTurns?: number;
  maxCostUsd?: number;
  passwordFor?: (account: string) => string;
  signal?: AbortSignal;
  readinessTimeoutMs?: number;
  queueTimeoutMs?: number;
  autoRecord?: AutoRecordConfig;
  recordMembers?: readonly string[];
  /** Testing hooks. */
  stageArena?: (opts: StageArenaOptions) => Promise<unknown>;
  spawnClient?: (
    member: ArenaMemberSpec,
    port: number,
    clientsRoot: string,
    options: RunArenaEvalOptions,
    headed: boolean,
    contract: string | null,
  ) => ArenaSpawnedClient;
  queueAndEnterArena?: (
    clients: readonly ArenaSpawnedClient[],
    contract: string | null,
    timeoutMs: number,
    log: (line: string) => void,
    signal?: AbortSignal,
  ) => Promise<number>;
  runMemberEval?: (opts: RunEvalOptions) => Promise<EvalRunnerSummary>;
  drivers?: Readonly<Record<string, EvalDriver>>;
  log?: (line: string) => void;
}

export interface ArenaMatchSummary {
  matchId: string;
  evalId: string;
  arenaMap: number | null;
  arenaMapName: string;
  startedAt: string;
  endedAt: string;
  winnerTeam: ArenaTeamId | "draw";
  teamA: ArenaTeamConfig & { score: number; eliminations: number; deaths: number; damageDone: number; healingDone: number };
  teamB: ArenaTeamConfig & { score: number; eliminations: number; deaths: number; damageDone: number; healingDone: number };
  totalCostUsd: number;
  members: Array<{
    member: string;
    team: ArenaTeamId;
    role: string;
    character: string;
    driver: string;
    model: string;
    runId: string | null;
    status: string;
    endReason: string | null;
    score: number | null;
    passed: boolean;
    costUsd: number | null;
    error?: string;
  }>;
}

function makeMatchId(): string {
  const stamp = new Date().toISOString().replace(/[:.]/g, "").replace("T", "-").slice(0, 17);
  return `arena-3v3-${stamp}-${randomBytes(3).toString("hex")}`;
}

function loadWrathbenchAccountPasswords(wbDir?: string): Map<string, string> {
  const map = new Map<string, string>();
  if (!wbDir) return map;
  const env = parseEnvFile(join(resolve(wbDir), ".env"));
  const raw = env.WRATHBENCH_EXTRA_ACCOUNTS ?? "";
  for (const part of raw.split(/[,\s]+/)) {
    const idx = part.indexOf(":");
    if (idx > 0) {
      map.set(part.slice(0, idx).toUpperCase(), part.slice(idx + 1));
    }
  }
  return map;
}

function defaultSpawnArenaClient(
  member: ArenaMemberSpec,
  port: number,
  clientsRoot: string,
  options: RunArenaEvalOptions,
  headed: boolean,
  contract: string | null,
  passwords: ReadonlyMap<string, string>,
): ArenaSpawnedClient {
  const memberDir = join(clientsRoot, member.member);
  mkdirSync(memberDir, { recursive: true, mode: 0o700 });
  const token = randomBytes(24).toString("hex");
  const tokenFile = join(memberDir, "token");
  writeFileSync(tokenFile, `${token}\n`, { mode: 0o600 });
  chmodSync(tokenFile, 0o600);
  if (options.plus) {
    writeFileSync(join(memberDir, "config.toml"), '[experience]\nprofile = "plus"\n', { mode: 0o600 });
  }
  const logFile = join(memberDir, "client.log");
  const password = options.passwordFor?.(member.account) ?? passwords.get(member.account.toUpperCase()) ?? member.account;
  const args = [
    options.binary,
    "--server",
    options.server,
    "--account",
    member.account,
    "--password-env",
    "WP_ARENA_PASS",
    "--realm",
    options.realm,
    "--character",
    member.character,
    "--enter-world",
    "--agent-port",
    String(port),
    ...(contract ? ["--agent-contract", contract] : []),
  ];
  const proc = Bun.spawn(args, {
    cwd: memberDir,
    stdout: Bun.file(logFile),
    stderr: Bun.file(logFile),
    env: {
      ...process.env,
      WP_ARENA_PASS: password,
      WOW_ALLOW_ACCOUNT: "1",
      WOW_DATA: options.dataDir,
      WOW_CLIENT_PROFILE: "wrath",
      WOW_LOCALE: process.env.WOW_LOCALE ?? "enUS",
      WRATHPLUS_HOME: memberDir,
      WOW_AGENT_TOKEN: token,
      ...(options.mmapsDir ? { WOW_NAV_MMAPS: options.mmapsDir } : {}),
      ...(headed ? {} : { WOW_HEADLESS: "1" }),
    },
  });
  return {
    member,
    port,
    url: `http://127.0.0.1:${port}`,
    token,
    tokenFile,
    logFile,
    proc: {
      exited: proc.exited,
      kill: () => {
        try {
          proc.kill();
        } catch {
          // Already exited.
        }
      },
    },
  };
}

async function clientReq(
  client: ArenaSpawnedClient,
  contract: string | null,
  path: string,
  init?: RequestInit,
): Promise<Response> {
  const headers: Record<string, string> = {
    Authorization: `Bearer ${client.token}`,
    ...(contract ? { "X-WrathPlus-Contract": contract } : {}),
    ...(init?.headers as Record<string, string> | undefined),
  };
  return fetch(`${client.url}${path}`, {
    ...init,
    headers,
    signal: init?.signal ?? AbortSignal.timeout(10_000),
  });
}

async function runClientLua(client: ArenaSpawnedClient, contract: string | null, code: string): Promise<unknown> {
  const res = await clientReq(client, contract, "/lua", {
    method: "POST",
    headers: { "Content-Type": "text/plain; charset=utf-8" },
    body: code,
  });
  if (!res.ok) throw new Error(`/lua failed (${res.status}) on ${client.member.character}`);
  const body = (await res.json()) as { ok?: boolean; error?: string; values?: unknown[] };
  if (!body.ok) throw new Error(`Lua error on ${client.member.character}: ${body.error ?? "unknown"}`);
  return body.values?.[0];
}

async function waitForInWorld(
  clients: readonly ArenaSpawnedClient[],
  contract: string | null,
  timeoutMs: number,
  log: (line: string) => void,
  signal?: AbortSignal,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  const ready = new Set<string>();
  while (Date.now() < deadline) {
    if (signal?.aborted) throw new Error("aborted while waiting for Arena clients to enter world");
    for (const c of clients) {
      if (ready.has(c.member.member)) continue;
      try {
        const res = await clientReq(c, contract, "/status", { signal: AbortSignal.timeout(2_500) });
        if (res.ok) {
          const st = (await res.json()) as { in_world?: boolean; player?: { name?: string } | null };
          if (st.in_world && st.player?.name) {
            ready.add(c.member.member);
            log(`[arena] ${c.member.character} (${c.member.team}) in world (${ready.size}/${clients.length})`);
          }
        }
      } catch {
        // Still starting up.
      }
    }
    if (ready.size === clients.length) return;
    await abortableSleep(500, signal);
  }
  const missing = clients.filter((c) => !ready.has(c.member.member)).map((c) => c.member.character);
  throw new Error(`timed out waiting for Arena clients to enter world (missing: ${missing.join(", ")})`);
}

/** Lua state-step run on each team leader beside Beka Zipwhistle:
 *  interacts with the Arena Battlemaster -> selects gossip option 1 -> joins 3v3 Arena Skirmish (`JoinBattlefield(2, true, false)`). */
export const ARENA_LEADER_QUEUE_LUA = `
local st = GetBattlefieldStatus and select(1, GetBattlefieldStatus(1)) or nil
if st == "queued" or st == "confirm" or st == "active" then
  return { status = st }
end
local bfName = GetBattlefieldInfo and select(1, GetBattlefieldInfo()) or nil
if bfName and JoinBattlefield then
  -- Slot 2 (1-based) = 3v3 Arena, asGroup = true, isRated = false (skirmish).
  JoinBattlefield(2, true, false)
  return { status = "join-sent", bf = bfName }
end
if GetNumGossipOptions and (GetNumGossipOptions() or 0) > 0 and SelectGossipOption then
  SelectGossipOption(1)
  return { status = "gossip-selected" }
end
local targetEntry = ${ARENA_BATTLEMASTER.entry}
local nearby = AgentNearby and AgentNearby() or {}
local bmGuid = nil
for _, u in ipairs(nearby) do
  if (u.entry == targetEntry or u.name == "${ARENA_BATTLEMASTER.name}") and u.guid then bmGuid = u.guid; break end
end
if not bmGuid then return { status = "no-battlemaster", nearbyCount = #nearby } end
if AgentInteract then AgentInteract(bmGuid) end
return { status = "interacted", guid = bmGuid }
`;

export const ARENA_SELECT_GOSSIP_AND_JOIN_LUA = ARENA_LEADER_QUEUE_LUA;

export const ARENA_PORT_ACCEPT_LUA = `
local st, name = GetBattlefieldStatus and GetBattlefieldStatus(1) or nil, nil
if st == "confirm" and AcceptBattlefieldPort then
  AcceptBattlefieldPort(1, 1)
  return { status = "accepted", name = name }
end
return { status = st or "none", name = name }
`;

/** Queue both 3-player parties into a 3v3 Arena Skirmish at Beka Zipwhistle and port all 6 into the Arena prep room. */
export async function defaultQueueAndEnterArena3v3(
  clients: readonly ArenaSpawnedClient[],
  contract: string | null,
  timeoutMs: number,
  log: (line: string) => void,
  signal?: AbortSignal,
): Promise<number> {
  const leaders = [
    clients.find((c) => c.member.team === "alpha"),
    clients.find((c) => c.member.team === "beta"),
  ].filter((c): c is ArenaSpawnedClient => Boolean(c));

  log(`[arena] queuing both 3-player teams for 3v3 Arena Skirmish via ${ARENA_BATTLEMASTER.name} (#${ARENA_BATTLEMASTER.entry})...`);
  const deadline = Date.now() + timeoutMs;
  const queuedLeaders = new Set<string>();
  const lastLeaderStep = new Map<string, string>();
  const accepted = new Set<string>();
  const inArena = new Map<string, number>();

  // Step 1: Leaders interact with Beka Zipwhistle -> select Arena gossip -> JoinBattlefield(2, true, false).
  while (Date.now() < deadline && inArena.size < clients.length) {
    if (signal?.aborted) throw new Error("aborted while queuing for 3v3 Arena");

    for (const leader of leaders) {
      if (queuedLeaders.has(leader.member.member)) continue;
      try {
        const res = (await runClientLua(leader, contract, ARENA_LEADER_QUEUE_LUA)) as {
          status?: string;
          bf?: string;
          nearbyCount?: number;
        } | null;
        const step = res?.status ?? "unknown";
        if (lastLeaderStep.get(leader.member.member) !== step) {
          lastLeaderStep.set(leader.member.member, step);
          log(
            `[arena] Team ${leader.member.team} leader ${leader.member.character}: ${step}${res?.bf ? ` (${res.bf})` : ""}${res?.nearbyCount !== undefined ? ` (nearby=${res.nearbyCount})` : ""}`,
          );
        }
        if (step === "queued" || step === "confirm" || step === "active") {
          queuedLeaders.add(leader.member.member);
        }
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        if (lastLeaderStep.get(leader.member.member) !== msg) {
          lastLeaderStep.set(leader.member.member, msg);
          log(`[arena] Team ${leader.member.team} leader ${leader.member.character} retry: ${msg}`);
        }
      }
    }

    // Step 2: Accept Arena port invite as soon as any client hits status="confirm", and watch for Arena map arrival.
    for (const c of clients) {
      if (inArena.has(c.member.member)) continue;
      try {
        const stRes = await clientReq(c, contract, "/status", { signal: AbortSignal.timeout(2_500) });
        if (stRes.ok) {
          const st = (await stRes.json()) as { in_world?: boolean; world?: { map?: number } | null };
          if (st.in_world && isArenaMap(st.world?.map)) {
            inArena.set(c.member.member, st.world!.map!);
            log(
              `[arena] ${c.member.character} (${c.member.team}) ported into ${ARENA_MAP_NAMES[st.world!.map!] ?? `map ${st.world!.map}`} (${inArena.size}/${clients.length})`,
            );
            continue;
          }
        }
        if (!accepted.has(c.member.member)) {
          const portRes = (await runClientLua(c, contract, ARENA_PORT_ACCEPT_LUA)) as { status?: string; name?: string } | null;
          if (portRes?.status === "accepted") {
            accepted.add(c.member.member);
            log(`[arena] ${c.member.character} accepted Arena invite (${portRes.name ?? "Arena"})`);
          }
        }
      } catch {
        // Transient load screen during map transfer.
      }
    }

    if (inArena.size === clients.length) {
      const firstMap = inArena.values().next().value!;
      return firstMap;
    }
    await abortableSleep(750, signal);
  }

  const missing = clients.filter((c) => !inArena.has(c.member.member)).map((c) => c.member.character);
  throw new Error(`timed out entering 3v3 Arena instance (not yet in Arena: ${missing.join(", ")})`);
}

/** Run a complete 6-agent 3v3 Arena PvP eval match (Team Alpha vs Team Beta). */
export async function runArenaEval(options: RunArenaEvalOptions): Promise<ArenaMatchSummary> {
  const log = options.log ?? ((line) => console.log(line));
  const drivers = options.drivers ?? EVAL_DRIVERS;
  for (const [label, cfg] of [
    ["Team Alpha", options.teamA],
    ["Team Beta", options.teamB],
  ] as const) {
    if (!drivers[cfg.driver]) {
      throw new Error(`unknown driver "${cfg.driver}" for ${label} (available: ${Object.keys(drivers).join(", ")})`);
    }
  }
  if (options.maxCostUsd !== undefined) {
    if (!(Number.isFinite(options.maxCostUsd) && options.maxCostUsd > 0)) {
      throw new Error("--max-cost-usd must be > 0");
    }
    for (const [label, cfg] of [
      ["Team Alpha", options.teamA],
      ["Team Beta", options.teamB],
    ] as const) {
      if (!drivers[cfg.driver]?.supportsCostBudget) {
        const supported = Object.values(drivers)
          .filter((d) => d.supportsCostBudget)
          .map((d) => d.id)
          .join(", ");
        throw new Error(`--max-cost-usd is not supported by ${label} driver "${cfg.driver}" (supported: ${supported || "none"})`);
      }
    }
  }

  const matchId = makeMatchId();
  const startedAt = new Date().toISOString();
  const contract = options.contract === undefined ? "wrathbench" : options.contract;
  const maxDurationMs = options.maxDurationMs ?? ARENA_3V3_MAX_DURATION_MS;
  const basePort = options.basePort ?? 17991;
  const headedSet = new Set((options.headedMembers ?? []).map((s) => s.toLowerCase()));
  const passwords = loadWrathbenchAccountPasswords(options.wrathbenchDir);

  // 1) Optional staging of both 3-player PvP teams.
  if (options.stage) {
    if (!options.wrathbenchDir) throw new Error("--stage requires --wrathbench-dir (or WRATHBENCH_DIR)");
    const stager = options.stageArena ?? stageArenaEval;
    await stager({ evalId: ARENA_3V3_EVAL_ID, wrathbenchDir: options.wrathbenchDir, log });
  }

  // 2) Spawn all 6 WrathPlus clients.
  const clientsRoot = join(evalsDir(options.home), "arena-clients", matchId);
  mkdirSync(clientsRoot, { recursive: true, mode: 0o700 });
  const spawned: ArenaSpawnedClient[] = [];
  const spawnOne =
    options.spawnClient ??
    ((m, p, root, o, headed, ct) => defaultSpawnArenaClient(m, p, root, o, headed, ct, passwords));

  const cleanupClients = () => {
    for (const c of spawned) c.proc.kill();
    const logArchive = join(evalsDir(options.home), "arena-logs", matchId);
    try {
      mkdirSync(logArchive, { recursive: true, mode: 0o700 });
      for (const c of spawned) {
        if (existsSync(c.logFile)) copyFileSync(c.logFile, join(logArchive, `${c.member.member}.log`));
      }
    } catch {
      // Best-effort log archive.
    }
    try {
      rmSync(clientsRoot, { recursive: true, force: true });
    } catch {
      // Best-effort cleanup.
    }
  };

  try {
    for (let i = 0; i < ARENA_3V3_MEMBERS.length; i++) {
      const m = ARENA_3V3_MEMBERS[i]!;
      const headed = headedSet.has(m.member) || headedSet.has("all");
      const c = spawnOne(m, basePort + i, clientsRoot, options, headed, contract);
      spawned.push(c);
    }

    // 3) Wait for all 6 clients in world, then queue & port both 3-man teams into the Arena prep room.
    if (!options.queueAndEnterArena) {
      await waitForInWorld(spawned, contract, options.readinessTimeoutMs ?? 45_000, log, options.signal);
    }
    const queueFn = options.queueAndEnterArena ?? defaultQueueAndEnterArena3v3;
    const arenaMap = await queueFn(spawned, contract, options.queueTimeoutMs ?? 90_000, log, options.signal);
    const arenaMapName = ARENA_MAP_NAMES[arenaMap] ?? `Arena #${arenaMap}`;
    log(`[arena] ALL 6 COMBATANTS IN ${arenaMapName} (map ${arenaMap}) — starting match ${matchId}!`);

    // 4) Run all 6 AI drivers concurrently inside the Arena with shared match-end stop signal.
    const matchAbort = new AbortController();
    const onExternalAbort = () => matchAbort.abort();
    options.signal?.addEventListener("abort", onExternalAbort, { once: true });

    let matchWinnerTeam: ArenaTeamId | null = null;
    let graceTimer: ReturnType<typeof setTimeout> | null = null;
    const budget = options.maxCostUsd !== undefined ? createBudgetAllocator(options.maxCostUsd) : undefined;
    const recordSet = new Set(
      (options.recordMembers && options.recordMembers.length > 0 ? options.recordMembers : ["alphawar", "betawar"]).map((s) =>
        s.toLowerCase(),
      ),
    );
    const autoRecordHub = hasAutoRecordTriggers(options.autoRecord) ? createAutoRecordHub() : undefined;
    const runMember = options.runMemberEval ?? runEval;

    const results = await Promise.all(
      spawned.map(async (c) => {
        const teamCfg = c.member.team === "alpha" ? options.teamA : options.teamB;
        const teammates = c.member.team === "alpha" ? ARENA_TEAM_ALPHA : ARENA_TEAM_BETA;
        const opponents = c.member.team === "alpha" ? ARENA_TEAM_BETA : ARENA_TEAM_ALPHA;
        const shouldRecord =
          hasAutoRecordTriggers(options.autoRecord) && (recordSet.has("all") || recordSet.has(c.member.member));
        const memberBudget = budget ? Math.max(0.05, options.maxCostUsd! / spawned.length) : undefined;

        try {
          const summary = await runMember({
            home: options.home,
            evalId: ARENA_3V3_EVAL_ID,
            driver: teamCfg.driver,
            model: teamCfg.model,
            effort: teamCfg.effort,
            url: c.url,
            token: c.token,
            tokenFile: c.tokenFile,
            character: c.member.character,
            contract,
            autoplay: options.autoplay,
            allowExisting: options.allowExisting,
            maxDurationMs,
            idleMs: options.idleMs,
            maxTurns: options.maxTurns,
            ...(memberBudget !== undefined && drivers[teamCfg.driver]?.supportsCostBudget ? { maxCostUsd: memberBudget } : {}),
            promptOverride: buildArenaPrompt(c.member, teammates, opponents, maxDurationMs),
            party: {
              id: matchId,
              member: c.member.member,
              role: `${c.member.team}:${c.member.role}`,
              size: spawned.length,
            },
            externalSignal: matchAbort.signal,
            ...(shouldRecord ? { autoRecord: options.autoRecord, autoRecordHub } : {}),
            onArenaMatchEnd: (info) => {
              if (matchWinnerTeam === null && info.won) {
                matchWinnerTeam = c.member.team;
              }
              if (!graceTimer && !matchAbort.signal.aborted) {
                // Brief 2s grace so all 6 clients capture final GetBattlefieldWinner() + scoreboard before stopping.
                graceTimer = setTimeout(() => {
                  if (!matchAbort.signal.aborted) matchAbort.abort();
                }, 2_000);
              }
            },
            drivers,
            log: (line) => log(`[${c.member.member}] ${line}`),
          });
          return { member: c.member, teamCfg, summary, error: undefined as string | undefined };
        } catch (err) {
          return {
            member: c.member,
            teamCfg,
            summary: null as EvalRunnerSummary | null,
            error: err instanceof Error ? err.message : String(err),
          };
        }
      }),
    );

    if (graceTimer) clearTimeout(graceTimer);
    options.signal?.removeEventListener("abort", onExternalAbort);

    const aggTeam = (team: ArenaTeamId, cfg: ArenaTeamConfig) => {
      const rows = results.filter((r) => r.member.team === team && r.summary);
      const scores = rows.map((r) => r.summary!.score);
      const bestScore = scores.reduce((a, s) => Math.max(a, s.total), 0);
      const eliminations = scores.reduce((a, s) => Math.max(a, s.metrics.arenaEnemyEliminations ?? 0), 0);
      const deaths = scores.reduce((a, s) => Math.max(a, s.metrics.arenaTeamDeaths ?? s.metrics.deaths), 0);
      const damageDone = scores.reduce((a, s) => Math.max(a, s.metrics.arenaDamageDone ?? 0), 0);
      const healingDone = scores.reduce((a, s) => Math.max(a, s.metrics.arenaHealingDone ?? 0), 0);
      const won = scores.some((s) => s.passed);
      return { ...cfg, score: bestScore, eliminations, deaths, damageDone, healingDone, won };
    };

    const aAgg = aggTeam("alpha", options.teamA);
    const bAgg = aggTeam("beta", options.teamB);
    const winnerTeam: ArenaTeamId | "draw" =
      aAgg.won && !bAgg.won
        ? "alpha"
        : bAgg.won && !aAgg.won
          ? "beta"
          : matchWinnerTeam ?? "draw";

    const totalCostUsd = results.reduce((acc, r) => acc + (r.summary?.run.costUsd ?? 0), 0);
    const endedAt = new Date().toISOString();
    const summary: ArenaMatchSummary = {
      matchId,
      evalId: ARENA_3V3_EVAL_ID,
      arenaMap,
      arenaMapName,
      startedAt,
      endedAt,
      winnerTeam,
      teamA: {
        driver: aAgg.driver,
        model: aAgg.model,
        ...(aAgg.effort ? { effort: aAgg.effort } : {}),
        score: aAgg.score,
        eliminations: aAgg.eliminations,
        deaths: aAgg.deaths,
        damageDone: aAgg.damageDone,
        healingDone: aAgg.healingDone,
      },
      teamB: {
        driver: bAgg.driver,
        model: bAgg.model,
        ...(bAgg.effort ? { effort: bAgg.effort } : {}),
        score: bAgg.score,
        eliminations: bAgg.eliminations,
        deaths: bAgg.deaths,
        damageDone: bAgg.damageDone,
        healingDone: bAgg.healingDone,
      },
      totalCostUsd: Math.round(totalCostUsd * 10_000) / 10_000,
      members: results.map((r) => ({
        member: r.member.member,
        team: r.member.team,
        role: r.member.role,
        character: r.member.character,
        driver: r.teamCfg.driver,
        model: r.teamCfg.model,
        runId: r.summary?.run.id ?? null,
        status: r.summary?.run.status ?? "error",
        endReason: r.summary?.run.endReason ?? null,
        score: r.summary?.score.total ?? null,
        passed: Boolean(r.summary?.score.passed),
        costUsd: r.summary?.run.costUsd ?? null,
        ...(r.error ? { error: r.error } : {}),
      })),
    };

    const matchDir = join(evalsDir(options.home), "arena-matches", matchId);
    mkdirSync(matchDir, { recursive: true, mode: 0o700 });
    writeFileSync(join(matchDir, "match.json"), `${JSON.stringify(summary, null, 2)}\n`, { mode: 0o600 });
    return summary;
  } finally {
    cleanupClients();
  }
}

export function formatArenaSummary(summary: ArenaMatchSummary): string {
  const winnerLabel =
    summary.winnerTeam === "alpha"
      ? `TEAM ALPHA WINS (${summary.teamA.driver}:${summary.teamA.model})`
      : summary.winnerTeam === "beta"
        ? `TEAM BETA WINS (${summary.teamB.driver}:${summary.teamB.model})`
        : "DRAW / NO WINNER";
  const lines = [
    `Arena 3v3 Match ${summary.matchId} — ${summary.arenaMapName} — ${winnerLabel}`,
    `  Team Alpha (${summary.teamA.driver}:${summary.teamA.model}): ${summary.teamA.score}/100  ${summary.teamA.eliminations}/3 elims · ${summary.teamA.deaths} deaths · ${summary.teamA.damageDone.toLocaleString()} dmg · ${summary.teamA.healingDone.toLocaleString()} heal`,
    `  Team Beta  (${summary.teamB.driver}:${summary.teamB.model}): ${summary.teamB.score}/100  ${summary.teamB.eliminations}/3 elims · ${summary.teamB.deaths} deaths · ${summary.teamB.damageDone.toLocaleString()} dmg · ${summary.teamB.healingDone.toLocaleString()} heal`,
    `  Total spend: $${summary.totalCostUsd.toFixed(2)}`,
  ];
  for (const m of summary.members) {
    const scoreText = m.score !== null ? `${m.score.toFixed(1)}/100` : "–/100";
    lines.push(
      `  [${m.team.padEnd(5)}] ${m.character.padEnd(12)} ${m.driver}:${m.model.padEnd(14)} ${m.status.padEnd(8)} ${scoreText.padStart(8)}  ${m.endReason ?? m.error ?? ""}`,
    );
  }
  return lines.join("\n");
}
