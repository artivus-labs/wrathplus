// Multi-team 3v3 Arena eval orchestrator (`bun run agent eval arena`):
// Stages two symmetric untalented level-80 PvP teams (Team Alpha vs Team Beta), spawns 6 WrathPlus
// clients (headless by default, optional `--headed` / `--plus` POVs), queues both 3-player parties
// into a live 3v3 Arena Skirmish at Beka Zipwhistle, concurrently verifies all 6 landed in the same
// Arena instance with reciprocal 3v3 team rosters, runs all 6 AI drivers concurrently (supporting
// both mirror self-play and Model A vs Model B showdowns) under a shared budget/abort controller,
// reconciles one coherent team snapshot per team independently of callback order, and writes a
// unified match report.

import { randomBytes } from "node:crypto";
import { chmodSync, closeSync, copyFileSync, existsSync, mkdirSync, openSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import {
  ARENA_3V3,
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
  scoreArena,
  type ArenaMemberSpec,
  type ArenaTeamId,
  type EvalMetrics,
} from "../../../console/server/evals.ts";
import {
  createAutoRecordHub,
  hasAutoRecordTriggers,
  type AutoRecordConfig,
} from "./auto-record.ts";
import { abortableSleep, abortCodeFromEndReason, createBudgetAllocator } from "./drivers/shared.ts";
import { EVAL_DRIVERS, runEval, type ArenaRosterVerification, type RunEvalOptions } from "./runner.ts";
import { stageArenaEval, type StageArenaOptions } from "./stage-arena.ts";
import { parseEnvFile } from "./stage-profession.ts";
import type { EvalDriver, EvalRunnerSummary } from "./types.ts";

const MIN_BUDGET_LEASE_USD = 0.0001;
const DEFAULT_MATCH_END_GRACE_MS = 6_000;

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
  proc: { exited: Promise<number>; kill: (signal?: NodeJS.Signals | number) => void };
}

export type ArenaMatchOutcome =
  | "alpha-win"
  | "beta-win"
  | "draw"
  | "timeout"
  | "incomplete"
  | "invalid";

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
  matchEndGraceMs?: number;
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
  outcome: ArenaMatchOutcome;
  winnerTeam: ArenaTeamId | null;
  rosterVerified: boolean;
  invalidReason?: string;
  teamA: ArenaTeamConfig & { score: number; eliminations: number; deaths: number; damageDone: number; healingDone: number };
  teamB: ArenaTeamConfig & { score: number; eliminations: number; deaths: number; damageDone: number; healingDone: number };
  totalCostUsd: number;
  costIncomplete?: boolean;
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

/** Thrown by `runArenaEval` when a match finishes invalid or fails due to seat/client errors; carries the persisted diagnostic summary. */
export class ArenaMatchError extends Error {
  readonly summary: ArenaMatchSummary;

  constructor(message: string, summary: ArenaMatchSummary) {
    super(message);
    this.name = "ArenaMatchError";
    this.summary = summary;
  }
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

  // Single shared FD for stdout + stderr so both streams append atomically without overwriting each other.
  const logFd = openSync(logFile, "w", 0o600);
  let proc: ReturnType<typeof Bun.spawn>;
  try {
    proc = Bun.spawn(args, {
      cwd: memberDir,
      stdout: logFd,
      stderr: logFd,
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
  } finally {
    closeSync(logFd);
  }

  return {
    member,
    port,
    url: `http://127.0.0.1:${port}`,
    token,
    tokenFile,
    logFile,
    proc: {
      exited: proc.exited,
      kill: (sig?: NodeJS.Signals | number) => {
        try {
          proc.kill(sig ?? "SIGTERM");
        } catch {
          // Already exited.
        }
      },
    },
  };
}

function combinedSignal(timeoutMs: number, signal?: AbortSignal): AbortSignal {
  const timeout = AbortSignal.timeout(timeoutMs);
  return signal ? AbortSignal.any([signal, timeout]) : timeout;
}

async function clientReq(
  client: ArenaSpawnedClient,
  contract: string | null,
  path: string,
  init?: RequestInit,
  signal?: AbortSignal,
): Promise<Response> {
  const headers: Record<string, string> = {
    Authorization: `Bearer ${client.token}`,
    ...(contract ? { "X-Agent-Contract": contract } : {}),
    ...(init?.headers as Record<string, string> | undefined),
  };
  return fetch(`${client.url}${path}`, {
    ...init,
    headers,
    signal: init?.signal ?? combinedSignal(10_000, signal),
  });
}

async function runClientLua(
  client: ArenaSpawnedClient,
  contract: string | null,
  code: string,
  signal?: AbortSignal,
): Promise<unknown> {
  const res = await clientReq(
    client,
    contract,
    "/lua",
    {
      method: "POST",
      headers: { "Content-Type": "text/plain; charset=utf-8" },
      body: code,
    },
    signal,
  );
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
      if (signal?.aborted) throw new Error("aborted while waiting for Arena clients to enter world");
      if (ready.has(c.member.member)) continue;
      try {
        const res = await clientReq(c, contract, "/status", { signal: combinedSignal(2_500, signal) });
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

/** Transient in-memory verification snapshot for confirming all 6 combatants share one exact Arena match instance. */
export const ARENA_VERIFY_INSTANCE_LUA = `
local st, mapName, instanceId, _, _, teamSize = nil, nil, nil, nil, nil, nil
if GetBattlefieldStatus then
  st, mapName, instanceId, _, _, teamSize = GetBattlefieldStatus(1)
end
local arenaFaction = nil
if GetBattlefieldArenaFaction then
  arenaFaction = GetBattlefieldArenaFaction() and 1 or 0
end
local runTimeMs = GetBattlefieldInstanceRunTime and GetBattlefieldInstanceRunTime() or nil
local party = {}
local selfName = UnitName and UnitName("player") or nil
if selfName and selfName ~= "" then party[#party + 1] = selfName end
if UnitName then
  for i = 1, 4 do
    local n = UnitName("party" .. i)
    if n and n ~= "" then party[#party + 1] = n end
  end
end
if RequestBattlefieldScoreData then RequestBattlefieldScoreData() end
local board = {}
if GetNumBattlefieldScores and GetBattlefieldScore then
  local nscores = GetNumBattlefieldScores() or 0
  for i = 1, nscores do
    local pname, _, _, _, _, faction = GetBattlefieldScore(i)
    if pname and type(faction) == "number" then
      board[#board + 1] = { name = pname, faction = faction }
    end
  end
end
return {
  bfStatus = st,
  mapName = mapName,
  instanceId = instanceId,
  teamSize = teamSize,
  arenaFaction = arenaFaction,
  runTimeMs = runTimeMs,
  party = party,
  board = board,
}
`;

interface InstanceVerifySnap {
  bfStatus?: string | null;
  mapName?: string | null;
  instanceId?: number | null;
  teamSize?: number | null;
  arenaFaction?: number | null;
  runTimeMs?: number | null;
  party?: string[] | Record<string, never> | null;
  board?: Array<{ name?: string; faction?: number }> | Record<string, never> | null;
}

function normalizeList<T>(val: unknown): T[] {
  return Array.isArray(val) ? (val as T[]) : [];
}

export type ArenaInstanceVerificationResult =
  | { status: "waiting" }
  | { status: "mismatch"; reason: string }
  | { status: "verified"; map: number; instanceId: number; provisional: boolean };

/**
 * Concurrently verify all 6 combatants are in world on the exact same Arena map, in the exact same
 * Arena instance (`GetBattlefieldStatus(1)` `instanceID` and/or reciprocal 3v3 scoreboard partition),
 * with exact teammate rosters and zero foreign combatants. Scoreboard names are checked transiently
 * in memory and never persisted or logged.
 */
export async function verifyAllInSameArenaInstance(
  clients: readonly ArenaSpawnedClient[],
  contract: string | null,
  signal?: AbortSignal,
): Promise<ArenaInstanceVerificationResult> {
  const expectedAlphaNames = new Set(clients.filter((c) => c.member.team === "alpha").map((c) => c.member.character.toLowerCase()));
  const expectedBetaNames = new Set(clients.filter((c) => c.member.team === "beta").map((c) => c.member.character.toLowerCase()));
  const expectedAllNames = new Set([...expectedAlphaNames, ...expectedBetaNames]);

  const snaps = await Promise.all(
    clients.map(async (c) => {
      try {
        const stRes = await clientReq(c, contract, "/status", { signal: combinedSignal(2_500, signal) });
        if (!stRes.ok) return { client: c, ok: false as const };
        const st = (await stRes.json()) as { in_world?: boolean; world?: { map?: number } | null };
        if (!st.in_world || !isArenaMap(st.world?.map)) {
          return { client: c, ok: false as const };
        }
        const luaRes = (await runClientLua(c, contract, ARENA_VERIFY_INSTANCE_LUA, signal)) as InstanceVerifySnap | null;
        if (!luaRes || luaRes.bfStatus !== "active") {
          return { client: c, ok: false as const };
        }
        return {
          client: c,
          ok: true as const,
          map: st.world!.map!,
          instanceId: typeof luaRes.instanceId === "number" ? luaRes.instanceId : null,
          arenaFaction: luaRes.arenaFaction === 0 || luaRes.arenaFaction === 1 ? luaRes.arenaFaction : null,
          runTimeMs: typeof luaRes.runTimeMs === "number" && Number.isFinite(luaRes.runTimeMs) ? luaRes.runTimeMs : null,
          party: normalizeList<string>(luaRes.party)
            .filter((n): n is string => typeof n === "string" && n.length > 0)
            .map((n) => n.toLowerCase()),
          board: normalizeList<{ name?: string; faction?: number }>(luaRes.board).filter(
            (r) => typeof r?.name === "string" && r.name.length > 0 && (r.faction === 0 || r.faction === 1),
          ),
        };
      } catch {
        return { client: c, ok: false as const };
      }
    }),
  );

  if (snaps.some((s) => !s.ok)) {
    return { status: "waiting" };
  }
  const active = snaps as Array<Extract<(typeof snaps)[number], { ok: true }>>;

  // 1) All 6 must be on the exact same Arena map.
  const distinctMaps = new Set(active.map((s) => s.map));
  if (distinctMaps.size !== 1) {
    const breakdown = active.map((s) => `${s.client.member.character}=map${s.map}`).join(", ");
    return { status: "mismatch", reason: `Arena map mismatch across teams (${breakdown})` };
  }
  const sharedMap = active[0]!.map;

  // 2) All 6 must agree on battlefield instanceId (reject different instances of the same Arena map).
  if (active.some((s) => s.instanceId === null || !Number.isInteger(s.instanceId) || s.instanceId < 0)) {
    return { status: "waiting" };
  }
  const distinctInstances = new Set(active.map((s) => s.instanceId!));
  if (distinctInstances.size !== 1) {
    const breakdown = active.map((s) => `${s.client.member.character}=inst${s.instanceId}`).join(", ");
    return {
      status: "mismatch",
      reason: `Arena instanceID mismatch on map ${sharedMap} (${breakdown})`,
    };
  }
  const sharedInstanceId = active[0]!.instanceId!;

  // 3) Exact teammate roster verification per seat.
  // Right after map transfer, AzerothCore rebuilds the Arena battlefield group (`SMSG_GROUP_LIST` +
  // `SMSG_NAME_QUERY_RESPONSE`), so `party1..2` may momentarily be missing or `"Unknown"` for a tick.
  // Fail fast on unexpected/wrong-team names, and wait while valid teammates are still populating.
  let waitingForPartySync = false;
  for (const s of active) {
    const expectedTeam = s.client.member.team === "alpha" ? expectedAlphaNames : expectedBetaNames;
    const resolvedNames = new Set<string>();
    for (const n of s.party) {
      if (n === "unknown") {
        waitingForPartySync = true;
        continue;
      }
      if (!expectedTeam.has(n)) {
        return {
          status: "mismatch",
          reason: `unexpected party member inside Arena for ${s.client.member.character} (expected ${expectedTeam.size} exact teammates)`,
        };
      }
      resolvedNames.add(n);
    }
    if (resolvedNames.size < expectedTeam.size) {
      waitingForPartySync = true;
    }
  }
  if (waitingForPartySync) {
    return { status: "waiting" };
  }

  // 4) Check opposing Arena team factions (`GetBattlefieldArenaFaction`) and synchronized instance runtime.
  const seatAlphaFactions = new Set<number>();
  const seatBetaFactions = new Set<number>();
  for (const s of active) {
    if (s.arenaFaction === null) continue;
    if (s.client.member.team === "alpha") seatAlphaFactions.add(s.arenaFaction);
    else seatBetaFactions.add(s.arenaFaction);
  }
  if (seatAlphaFactions.size > 1 || seatBetaFactions.size > 1) {
    return { status: "mismatch", reason: "conflicting GetBattlefieldArenaFaction within a team" };
  }
  const hasOppositeArenaFactions =
    seatAlphaFactions.size === 1 &&
    seatBetaFactions.size === 1 &&
    [...seatAlphaFactions][0] !== [...seatBetaFactions][0];
  if (seatAlphaFactions.size === 1 && seatBetaFactions.size === 1 && !hasOppositeArenaFactions) {
    return {
      status: "mismatch",
      reason: `Team Alpha and Team Beta have the same Arena faction (${[...seatAlphaFactions][0]}) — not playing each other`,
    };
  }
  const runTimes = active.map((s) => s.runTimeMs).filter((t): t is number => t !== null);
  const synchronizedRunTime =
    runTimes.length === active.length && Math.max(...runTimes) - Math.min(...runTimes) <= 10_000;
  if (runTimes.length === active.length && !synchronizedRunTime) {
    return {
      status: "mismatch",
      reason: `Arena instance runtime mismatch across seats (spread=${Math.max(...runTimes) - Math.min(...runTimes)}ms)`,
    };
  }

  // 5) Transient in-memory scoreboard partition check (never logs foreign player identities).
  let fullReciprocalBoards = 0;
  const globalAlphaFactions = new Set<number>();
  const globalBetaFactions = new Set<number>();
  for (const s of active) {
    if (s.board.length === 0) continue;
    const seenNames = new Set<string>();
    const alphaFactions = new Set<number>();
    const betaFactions = new Set<number>();
    for (const row of s.board) {
      const lower = row.name!.toLowerCase();
      if (!expectedAllNames.has(lower)) {
        return {
          status: "mismatch",
          reason: `unexpected foreign player detected on Arena scoreboard for ${s.client.member.character}`,
        };
      }
      seenNames.add(lower);
      if (expectedAlphaNames.has(lower)) {
        alphaFactions.add(row.faction!);
        globalAlphaFactions.add(row.faction!);
      } else {
        betaFactions.add(row.faction!);
        globalBetaFactions.add(row.faction!);
      }
    }
    if (alphaFactions.size > 1 || betaFactions.size > 1) {
      return { status: "mismatch", reason: "inconsistent team faction partition on Arena scoreboard" };
    }
    if (alphaFactions.size === 1 && betaFactions.size === 1) {
      const fA = [...alphaFactions][0]!;
      const fB = [...betaFactions][0]!;
      if (fA === fB) {
        return { status: "mismatch", reason: `Team Alpha and Team Beta share Arena faction ${fA}` };
      }
      if (seenNames.size === expectedAllNames.size) {
        fullReciprocalBoards++;
      }
    }
  }
  if (globalAlphaFactions.size > 1 || globalBetaFactions.size > 1) {
    return { status: "mismatch", reason: "conflicting team faction assignments across Arena seats" };
  }
  if (globalAlphaFactions.size === 1 && globalBetaFactions.size === 1) {
    if ([...globalAlphaFactions][0] === [...globalBetaFactions][0]) {
      return { status: "mismatch", reason: "Team Alpha and Team Beta reported the same Arena faction" };
    }
  }

  // Positive shared instanceId or full reciprocal 3v3 scoreboard proves opponent identity upfront.
  if (sharedInstanceId > 0 || fullReciprocalBoards === active.length) {
    return { status: "verified", map: sharedMap, instanceId: sharedInstanceId, provisional: false };
  }

  // Zero-ID skirmish prep rooms (where AzerothCore sends instanceId=0 and omits MSG_PVP_LOG_DATA
  // until match end) are ONLY provisional: opposing GetBattlefieldArenaFaction() + synchronized
  // runtime lets the match begin, while final reconciliation strictly requires a verified 6-player
  // roster + side partition before certifying any result.
  if (hasOppositeArenaFactions && synchronizedRunTime) {
    return { status: "verified", map: sharedMap, instanceId: sharedInstanceId, provisional: true };
  }

  return { status: "waiting" };
}

/** Queue both 3-player parties into a 3v3 Arena Skirmish at Beka Zipwhistle and port all 6 into the SAME verified Arena instance. */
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
  const reportedArrival = new Set<string>();

  while (Date.now() < deadline) {
    if (signal?.aborted) throw new Error("aborted while queuing for 3v3 Arena");

    for (const leader of leaders) {
      if (signal?.aborted) throw new Error("aborted while queuing for 3v3 Arena");
      if (queuedLeaders.has(leader.member.member)) continue;
      try {
        const res = (await runClientLua(leader, contract, ARENA_LEADER_QUEUE_LUA, signal)) as {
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

    // Check current live status for EVERY client (never sticky: if an early arrival disconnects, we notice).
    let currentlyInArena = 0;
    for (const c of clients) {
      if (signal?.aborted) throw new Error("aborted while queuing for 3v3 Arena");
      try {
        const stRes = await clientReq(c, contract, "/status", { signal: combinedSignal(2_500, signal) });
        if (stRes.ok) {
          const st = (await stRes.json()) as { in_world?: boolean; world?: { map?: number } | null };
          if (st.in_world && isArenaMap(st.world?.map)) {
            currentlyInArena++;
            if (!reportedArrival.has(c.member.member)) {
              reportedArrival.add(c.member.member);
              log(
                `[arena] ${c.member.character} (${c.member.team}) ported into ${ARENA_MAP_NAMES[st.world!.map!] ?? `map ${st.world!.map}`} (${reportedArrival.size}/${clients.length})`,
              );
            }
            continue;
          }
          if (reportedArrival.has(c.member.member)) {
            reportedArrival.delete(c.member.member);
            accepted.delete(c.member.member);
            log(`[arena] ${c.member.character} left Arena / dropped during port; re-verifying`);
          }
        }
        if (!accepted.has(c.member.member)) {
          const portRes = (await runClientLua(c, contract, ARENA_PORT_ACCEPT_LUA, signal)) as {
            status?: string;
            name?: string;
          } | null;
          if (portRes?.status === "accepted") {
            accepted.add(c.member.member);
            log(`[arena] ${c.member.character} accepted Arena invite (${portRes.name ?? "Arena"})`);
          }
        }
      } catch {
        // Transient load screen or dropped client during map transfer.
        reportedArrival.delete(c.member.member);
      }
    }

    if (currentlyInArena === clients.length) {
      const verify = await verifyAllInSameArenaInstance(clients, contract, signal);
      if (verify.status === "verified") {
        if (verify.provisional) {
          log(
            `[arena] prep verification provisional on map ${verify.map} (instanceId=0, empty prep-room scoreboard); final 6-player roster partition will be enforced before certifying result`,
          );
        }
        return verify.map;
      }
      if (verify.status === "mismatch") {
        throw new Error(`Arena instance verification failed: ${verify.reason}`);
      }
    }

    await abortableSleep(750, signal);
  }

  const missing = clients.filter((c) => !reportedArrival.has(c.member.member)).map((c) => c.member.character);
  throw new Error(
    missing.length > 0
      ? `timed out entering 3v3 Arena instance (not yet in Arena: ${missing.join(", ")})`
      : "timed out verifying all 6 combatants share the same 3v3 Arena instance",
  );
}

interface SeatResult {
  member: ArenaMemberSpec;
  teamCfg: ArenaTeamConfig;
  summary: EvalRunnerSummary | null;
  error?: string;
}

interface ObservedArenaEnd {
  member: string;
  team: ArenaTeamId;
  winnerFaction: number;
  teamFaction: number | null;
  won: boolean;
  map: number | null;
  roster?: ArenaRosterVerification;
}

/**
 * Reconcile all 6 seat results into one coherent match summary, completely independent of callback
 * or completion order. Never mixes metrics from separate POVs without recomputing `scoreArena` on
 * one coherent team snapshot, requires a verified final 6-player roster + side partition before
 * awarding any result, gives premature seat loss / early stops precedence over racing late winner
 * reports, and fails closed (`outcome: "invalid"`) on contradictions or missing membership.
 */
export function reconcileArenaMatch(params: {
  matchId: string;
  arenaMap: number;
  startedAt: string;
  endedAt: string;
  teamA: ArenaTeamConfig;
  teamB: ArenaTeamConfig;
  results: readonly SeatResult[];
  observedEnds: readonly ObservedArenaEnd[];
  rosterChecks?: ReadonlyMap<string, ArenaRosterVerification>;
  prematureSeatStops?: readonly string[];
  clientExitErrors: readonly string[];
  abortReason: string | null;
  abortedBeforeOfficialEnd?: boolean;
  timedOutBeforeOfficialEnd?: boolean;
}): ArenaMatchSummary {
  const {
    matchId,
    arenaMap,
    startedAt,
    endedAt,
    teamA,
    teamB,
    results,
    observedEnds,
    rosterChecks,
    prematureSeatStops = [],
    clientExitErrors,
    abortReason,
    abortedBeforeOfficialEnd = false,
    timedOutBeforeOfficialEnd = false,
  } = params;
  const arenaMapName = ARENA_MAP_NAMES[arenaMap] ?? `Arena #${arenaMap}`;
  const invalidReasons: string[] = [];

  if (!isArenaMap(arenaMap)) {
    invalidReasons.push(`invalid Arena map ${arenaMap}`);
  }
  if (clientExitErrors.length > 0) {
    invalidReasons.push(`client process exited unexpectedly (${clientExitErrors.join("; ")})`);
  }
  if (prematureSeatStops.length > 0) {
    invalidReasons.push(`active seat ended before official match completion (${prematureSeatStops.join("; ")})`);
  }

  const erroredSeats = results.filter((r) => Boolean(r.error) || !r.summary);
  if (erroredSeats.length > 0) {
    invalidReasons.push(
      `${erroredSeats.length}/${results.length} seat(s) failed (${erroredSeats.map((r) => `${r.member.character}: ${r.error ?? "no summary"}`).join("; ")})`,
    );
  }

  const driverErrorSeats = results.filter(
    (r) => r.summary && abortCodeFromEndReason(r.summary.run.endReason) === "driver-error",
  );
  if (driverErrorSeats.length > 0) {
    invalidReasons.push(
      `driver error on ${driverErrorSeats.map((r) => `${r.member.character} (${r.summary!.run.endReason})`).join(", ")}`,
    );
  }

  // Verify consistent Arena map across all seats that observed one.
  const observedMaps = new Set<number>();
  for (const r of results) {
    const m = r.summary?.score.metrics.arenaMap;
    if (typeof m === "number") observedMaps.add(m);
  }
  for (const ev of observedEnds) {
    if (typeof ev.map === "number") observedMaps.add(ev.map);
  }
  if (observedMaps.size > 1 || (observedMaps.size === 1 && !observedMaps.has(arenaMap))) {
    invalidReasons.push(`conflicting Arena maps observed across seats ([${[...observedMaps].join(", ")}] vs ${arenaMap})`);
  }

  // Collect team faction memberships & transient final-roster verification across all seats.
  const alphaFactions = new Set<number>();
  const betaFactions = new Set<number>();
  const winnerFactions = new Set<number>();
  let alphaClaimedWin = false;
  let betaClaimedWin = false;

  // Track which seats actually observed a terminal winner so a non-terminal finalizer's roster
  // can NEVER promote `rosterVerified = true` on its own.
  const seatsWithWinner = new Set<string>();
  for (const r of results) {
    const wf = r.summary?.score.metrics.arenaWinnerFaction;
    if (wf === 0 || wf === 1 || wf === 2) seatsWithWinner.add(r.member.member);
  }
  for (const ev of observedEnds) {
    if (ev.winnerFaction === 0 || ev.winnerFaction === 1 || ev.winnerFaction === 2) {
      seatsWithWinner.add(ev.member);
    }
  }

  // Merge per-seat roster verification statuses (final snapshot overrides earlier match-end snapshot,
  // while hard violations — foreign-player / faction-mismatch — stay sticky once observed).
  const mergedRoster = new Map<string, ArenaRosterVerification>();
  const mergeRosterCheck = (member: string, check: ArenaRosterVerification | undefined, hasTerminalWinner: boolean) => {
    if (!check || check.status === "none") return;
    const isHardViolation = check.status === "foreign-player" || check.status === "faction-mismatch";
    if (!hasTerminalWinner && !isHardViolation) return;
    const prev = mergedRoster.get(member);
    if (prev && (prev.status === "foreign-player" || prev.status === "faction-mismatch")) return;
    if (!prev || isHardViolation || check.status === "verified" || check.status === "missing-rows") {
      // Allow a late complete final board (`verified`) to supersede earlier partial (`missing-rows`),
      // while never allowing `missing-rows` to be silently masked by a non-terminal check.
      if (prev?.status === "verified" && check.status === "missing-rows") return;
      mergedRoster.set(member, check);
    }
  };
  for (const ev of observedEnds) {
    mergeRosterCheck(ev.member, ev.roster, ev.winnerFaction === 0 || ev.winnerFaction === 1 || ev.winnerFaction === 2);
  }
  if (rosterChecks) {
    for (const [member, check] of rosterChecks) {
      mergeRosterCheck(member, check, seatsWithWinner.has(member));
    }
  }

  let foreignBoardSeen = false;
  let factionMismatchBoardSeen = false;
  let missingRowsBoardSeen = false;
  let verifiedRosterSeats = 0;

  for (const check of mergedRoster.values()) {
    if (check.status === "foreign-player") foreignBoardSeen = true;
    else if (check.status === "faction-mismatch") factionMismatchBoardSeen = true;
    else if (check.status === "missing-rows") missingRowsBoardSeen = true;
    else if (check.status === "verified") {
      verifiedRosterSeats++;
      if (check.alphaFaction === 0 || check.alphaFaction === 1) alphaFactions.add(check.alphaFaction);
      if (check.betaFaction === 0 || check.betaFaction === 1) betaFactions.add(check.betaFaction);
    }
  }

  if (foreignBoardSeen) {
    invalidReasons.push("final Arena scoreboard contained unexpected foreign player(s)");
  }
  if (factionMismatchBoardSeen) {
    invalidReasons.push("final Arena scoreboard reported inconsistent team faction partition");
  }
  if (missingRowsBoardSeen) {
    invalidReasons.push("final Arena scoreboard was missing expected combatant row(s)");
  }

  const rosterVerified =
    verifiedRosterSeats > 0 && !foreignBoardSeen && !factionMismatchBoardSeen && !missingRowsBoardSeen;

  for (const r of results) {
    const metrics = r.summary?.score.metrics;
    if (!metrics) continue;
    const tf = metrics.arenaTeamFaction;
    if (tf === 0 || tf === 1) {
      if (r.member.team === "alpha") alphaFactions.add(tf);
      else betaFactions.add(tf);
    }
    const wf = metrics.arenaWinnerFaction;
    if (wf === 0 || wf === 1 || wf === 2) {
      winnerFactions.add(wf);
    }
    if (r.summary!.score.passed || metrics.arenaWon) {
      if (r.member.team === "alpha") alphaClaimedWin = true;
      else betaClaimedWin = true;
    }
  }
  for (const ev of observedEnds) {
    if (ev.teamFaction === 0 || ev.teamFaction === 1) {
      if (ev.team === "alpha") alphaFactions.add(ev.teamFaction);
      else betaFactions.add(ev.teamFaction);
    }
    if (ev.winnerFaction === 0 || ev.winnerFaction === 1 || ev.winnerFaction === 2) {
      winnerFactions.add(ev.winnerFaction);
    }
    if (ev.won) {
      if (ev.team === "alpha") alphaClaimedWin = true;
      else betaClaimedWin = true;
    }
  }

  if (alphaFactions.size > 1) {
    invalidReasons.push(`conflicting Arena faction IDs within Team Alpha ([${[...alphaFactions].join(", ")}])`);
  }
  if (betaFactions.size > 1) {
    invalidReasons.push(`conflicting Arena faction IDs within Team Beta ([${[...betaFactions].join(", ")}])`);
  }
  let alphaFaction: number | null = alphaFactions.size === 1 ? [...alphaFactions][0]! : null;
  let betaFaction: number | null = betaFactions.size === 1 ? [...betaFactions][0]! : null;
  if (alphaFaction !== null && betaFaction !== null && alphaFaction === betaFaction) {
    invalidReasons.push(`Team Alpha and Team Beta reported the same Arena faction (${alphaFaction})`);
  }
  // Infer opposing faction cleanly when one side's faction is known (e.g., losing Alpha observed Beta's win).
  if (alphaFaction !== null && betaFaction === null) betaFaction = alphaFaction === 0 ? 1 : 0;
  if (betaFaction !== null && alphaFaction === null) alphaFaction = betaFaction === 0 ? 1 : 0;

  const officialWinnerFaction: number | null =
    !abortedBeforeOfficialEnd && !timedOutBeforeOfficialEnd && winnerFactions.size === 1
      ? [...winnerFactions][0]!
      : null;
  let officialWinnerTeam: ArenaTeamId | null = null;

  if (!abortedBeforeOfficialEnd && !timedOutBeforeOfficialEnd) {
    if (winnerFactions.size > 1) {
      invalidReasons.push(`contradictory official winnerFaction values reported ([${[...winnerFactions].join(", ")}])`);
    }
    if (alphaClaimedWin && betaClaimedWin) {
      invalidReasons.push("contradictory win claims: both Team Alpha and Team Beta reported victory");
    }

    if (officialWinnerFaction === 0 || officialWinnerFaction === 1) {
      if (alphaFaction === null || betaFaction === null) {
        invalidReasons.push(
          `official winnerFaction=${officialWinnerFaction} observed without team faction membership on either side`,
        );
      } else if (alphaFaction !== betaFaction) {
        officialWinnerTeam = officialWinnerFaction === alphaFaction ? "alpha" : "beta";
        if ((officialWinnerTeam === "alpha" && betaClaimedWin) || (officialWinnerTeam === "beta" && alphaClaimedWin)) {
          invalidReasons.push(`contradictory win claim against official winnerFaction=${officialWinnerFaction}`);
        }
      }
    } else if (alphaClaimedWin || betaClaimedWin) {
      invalidReasons.push("seat claimed victory without a valid official winnerFaction");
    }

    // Require complete verified final 6-player roster + side partition before certifying ANY awarded result
    // (preventing two unrelated same-map zero-ID skirmishes with agreeing winner bytes from certifying a match).
    if (
      (officialWinnerFaction === 0 || officialWinnerFaction === 1 || officialWinnerFaction === 2) &&
      !rosterVerified
    ) {
      invalidReasons.push(
        "official Arena result observed without a verified 6-player final scoreboard roster and opposing team partition",
      );
    }
  }

  let outcome: ArenaMatchOutcome;
  let winnerTeam: ArenaTeamId | null = null;
  if (invalidReasons.length > 0) {
    outcome = "invalid";
    winnerTeam = null;
  } else if (timedOutBeforeOfficialEnd) {
    // Shared match deadline / first pre-result `episode-limit` takes precedence over any late winner fields during unwind.
    outcome = "timeout";
    winnerTeam = null;
  } else if (abortedBeforeOfficialEnd) {
    // Non-invalid early stop (e.g., max-cost or manual-stop) that fired BEFORE official match end
    // takes precedence over any racing late winner callback or late returned summary.
    outcome = "incomplete";
    winnerTeam = null;
  } else if (officialWinnerFaction === 2) {
    outcome = "draw";
    winnerTeam = null;
  } else if (officialWinnerTeam === "alpha") {
    outcome = "alpha-win";
    winnerTeam = "alpha";
  } else if (officialWinnerTeam === "beta") {
    outcome = "beta-win";
    winnerTeam = "beta";
  } else {
    const endReasons = results.map((r) => r.summary?.run.endReason ?? "");
    const hitTimeout = endReasons.some((er) => er === "episode-limit");
    const hitEarlyStop =
      Boolean(abortReason && abortReason !== "arena-match-end" && abortReason !== "goal-complete") ||
      endReasons.some(
        (er) =>
          er === "manual-stop" ||
          er === "max-cost" ||
          er === "idle-limit" ||
          er === "max-turns" ||
          er.startsWith("member-") ||
          er.startsWith("client-"),
      );
    outcome = hitEarlyStop ? "incomplete" : hitTimeout ? "timeout" : "incomplete";
    winnerTeam = null;
  }

  // Build ONE coherent team snapshot per team and compute score via `scoreArena` so headline
  // scores and headline metrics can never diverge or grant a lone survivor clean-sweep survival.
  const buildTeamSummary = (team: ArenaTeamId, cfg: ArenaTeamConfig) => {
    const teamSeats = results.filter((r) => r.member.team === team && r.summary);
    const oppSeats = results.filter((r) => r.member.team !== team && r.summary);
    const teamFaction = team === "alpha" ? alphaFaction : betaFaction;
    const teamWon = winnerTeam === team;
    const teamLost = winnerTeam !== null && winnerTeam !== team;

    const ownSeatsDead = teamSeats.filter((r) => (r.summary!.score.metrics.deaths ?? 0) > 0).length;
    const maxReportedTeamDeaths = teamSeats.reduce(
      (m, r) => Math.max(m, r.summary!.score.metrics.arenaTeamDeaths ?? 0),
      0,
    );
    const oppReportedElims = oppSeats.reduce(
      (m, r) => Math.max(m, r.summary!.score.metrics.arenaEnemyEliminations ?? 0),
      0,
    );
    const teamDeaths = Math.min(3, Math.max(ownSeatsDead, maxReportedTeamDeaths, oppReportedElims, teamLost ? 3 : 0));

    const oppSeatsDead = oppSeats.filter((r) => (r.summary!.score.metrics.deaths ?? 0) > 0).length;
    const maxReportedElims = teamSeats.reduce(
      (m, r) => Math.max(m, r.summary!.score.metrics.arenaEnemyEliminations ?? 0),
      0,
    );
    const oppReportedDeaths = oppSeats.reduce(
      (m, r) => Math.max(m, r.summary!.score.metrics.arenaTeamDeaths ?? 0),
      0,
    );
    const enemyElims = Math.min(3, Math.max(maxReportedElims, oppSeatsDead, oppReportedDeaths, teamWon ? 3 : 0));

    // Pick ONE coherent scoreboard snapshot for damageDone + healingDone (preferring a seat that observed match end).
    const sortedSnapshots = [...teamSeats].sort((a, b) => {
      const aHasEnd = a.summary!.score.metrics.arenaWinnerFaction != null ? 1 : 0;
      const bHasEnd = b.summary!.score.metrics.arenaWinnerFaction != null ? 1 : 0;
      if (aHasEnd !== bHasEnd) return bHasEnd - aHasEnd;
      const aImpact =
        (a.summary!.score.metrics.arenaDamageDone ?? 0) + (a.summary!.score.metrics.arenaHealingDone ?? 0);
      const bImpact =
        (b.summary!.score.metrics.arenaDamageDone ?? 0) + (b.summary!.score.metrics.arenaHealingDone ?? 0);
      if (aImpact !== bImpact) return bImpact - aImpact;
      return a.member.member.localeCompare(b.member.member);
    });
    const bestSnap = sortedSnapshots[0]?.summary?.score.metrics;
    const damageDone = Math.max(0, Math.trunc(bestSnap?.arenaDamageDone ?? 0));
    const healingDone = Math.max(0, Math.trunc(bestSnap?.arenaHealingDone ?? 0));

    const endedTimes = teamSeats
      .map((r) => r.summary!.score.metrics.arenaEndedAtMs)
      .filter((t): t is number => typeof t === "number" && Number.isFinite(t));
    const arenaEndedAtMs = endedTimes.length > 0 ? Math.min(...endedTimes) : null;
    const durationMs = teamSeats.reduce((m, r) => Math.max(m, r.summary!.score.metrics.durationMs ?? 0), 0);
    const enteredInstance = teamSeats.some((r) => Boolean(r.summary!.score.metrics.enteredInstance || isArenaMap(r.summary!.score.metrics.arenaMap)));

    const coherentMetrics: EvalMetrics = {
      durationMs,
      level: 80,
      xpGained: 0,
      moneyGained: 0,
      deaths: teamDeaths,
      completedQuestIds: [],
      reachedGoldshire: false,
      reachedGoldshireAtMs: null,
      reportTurnedIn: false,
      reportTurnedInAtMs: null,
      closestMarshalYards: null,
      zonesVisited: [],
      areasVisited: [],
      enteredInstance: enteredInstance || (isArenaMap(arenaMap) && teamSeats.length > 0),
      enteredInstanceAtMs: enteredInstance ? 0 : null,
      arenaMap: isArenaMap(arenaMap) ? arenaMap : null,
      arenaTeamFaction: teamFaction,
      arenaWinnerFaction: officialWinnerFaction,
      arenaWon: teamWon,
      arenaEndedAtMs,
      arenaEnemyEliminations: enemyElims,
      arenaTeamDeaths: teamDeaths,
      arenaDamageDone: damageDone,
      arenaHealingDone: healingDone,
    };

    const teamScore = teamSeats.length > 0 ? scoreArena(ARENA_3V3, coherentMetrics, new Date(endedAt)) : null;
    return {
      driver: cfg.driver,
      model: cfg.model,
      ...(cfg.effort ? { effort: cfg.effort } : {}),
      score: teamScore ? teamScore.total : 0,
      eliminations: teamScore ? (teamScore.metrics.arenaEnemyEliminations ?? enemyElims) : enemyElims,
      deaths: teamScore ? (teamScore.metrics.arenaTeamDeaths ?? teamDeaths) : teamDeaths,
      damageDone,
      healingDone,
    };
  };

  const totalCostUsd = results.reduce((acc, r) => acc + (r.summary?.run.costUsd ?? 0), 0);
  const costIncomplete = results.some((r) => r.summary === null || r.summary.run.costUsd === null);

  return {
    matchId,
    evalId: ARENA_3V3_EVAL_ID,
    arenaMap: isArenaMap(arenaMap) ? arenaMap : null,
    arenaMapName,
    startedAt,
    endedAt,
    outcome,
    winnerTeam,
    rosterVerified,
    ...(invalidReasons.length > 0 ? { invalidReason: invalidReasons.join("; ") } : {}),
    teamA: buildTeamSummary("alpha", teamA),
    teamB: buildTeamSummary("beta", teamB),
    totalCostUsd: Math.round(totalCostUsd * 10_000) / 10_000,
    ...(costIncomplete ? { costIncomplete: true } : {}),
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
  const minBudgetUsd = ARENA_3V3_MEMBERS.length * MIN_BUDGET_LEASE_USD;
  if (options.maxCostUsd !== undefined) {
    if (!(Number.isFinite(options.maxCostUsd) && options.maxCostUsd > 0)) {
      throw new Error("--max-cost-usd must be > 0");
    }
    if (options.maxCostUsd < minBudgetUsd - 1e-9) {
      throw new Error(
        `--max-cost-usd ($${options.maxCostUsd}) is too small to allocate disjoint leases across ${ARENA_3V3_MEMBERS.length} concurrent Arena seats (minimum $${minBudgetUsd.toFixed(4)})`,
      );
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
  if (options.signal?.aborted) {
    throw new Error("Arena eval aborted before start");
  }

  const matchId = makeMatchId();
  const startedAt = new Date().toISOString();
  const contract = options.contract === undefined ? "wrathbench" : options.contract;
  const maxDurationMs = options.maxDurationMs ?? ARENA_3V3_MAX_DURATION_MS;
  const basePort = options.basePort ?? 17991;
  const headedSet = new Set((options.headedMembers ?? []).map((s) => s.toLowerCase()));
  const passwords = loadWrathbenchAccountPasswords(options.wrathbenchDir);

  // Shared cancellation controller covering staging, spawn, readiness, queuing, and match execution.
  // Match-state latches live at top scope so external/process signals synchronously latch pre-end
  // cancellation before any racing late callback or unwinding summary can overwrite them.
  const sharedAbort = new AbortController();
  let abortReason: string | null = null;
  let officialMatchEndObserved = false;
  let abortedBeforeOfficialEnd = false;
  let timedOutBeforeOfficialEnd = false;
  const triggerSharedAbort = (reason: string) => {
    if (!abortReason) abortReason = reason;
    if (!sharedAbort.signal.aborted) sharedAbort.abort(reason);
  };
  const triggerEarlyMatchStop = (reason: string) => {
    if (!officialMatchEndObserved) abortedBeforeOfficialEnd = true;
    triggerSharedAbort(reason);
  };
  const triggerMatchTimeout = () => {
    if (!officialMatchEndObserved) {
      timedOutBeforeOfficialEnd = true;
      abortedBeforeOfficialEnd = true;
    }
    triggerSharedAbort("episode-limit");
  };
  const onExternalAbort = () => {
    // Synchronously latch pre-end cancellation (post-result cleanup keeps officialMatchEndObserved=true).
    if (!officialMatchEndObserved) abortedBeforeOfficialEnd = true;
    triggerSharedAbort("manual-stop");
  };
  const onProcessSignal = () => {
    log("[arena] interrupted by signal — stopping all Arena clients and agents");
    if (!officialMatchEndObserved) abortedBeforeOfficialEnd = true;
    triggerSharedAbort("manual-stop");
  };
  options.signal?.addEventListener("abort", onExternalAbort, { once: true });
  process.on("SIGINT", onProcessSignal);
  process.on("SIGTERM", onProcessSignal);

  const clientsRoot = join(evalsDir(options.home), "arena-clients", matchId);
  const spawned: ArenaSpawnedClient[] = [];
  let shuttingDown = false;
  const clientExitErrors: string[] = [];

  const cleanupClients = async () => {
    shuttingDown = true;
    for (const c of spawned) c.proc.kill("SIGTERM");
    if (spawned.length > 0) {
      const waitExits = Promise.allSettled(spawned.map((c) => c.proc.exited));
      const exitedInTime = await Promise.race([
        waitExits.then(() => true),
        Bun.sleep(4_000).then(() => false),
      ]);
      if (!exitedInTime) {
        for (const c of spawned) c.proc.kill("SIGKILL");
        await Promise.race([waitExits, Bun.sleep(1_000)]);
      }
    }
    const logArchive = join(evalsDir(options.home), "arena-logs", matchId);
    try {
      if (spawned.some((c) => existsSync(c.logFile))) {
        mkdirSync(logArchive, { recursive: true, mode: 0o700 });
        for (const c of spawned) {
          if (existsSync(c.logFile)) copyFileSync(c.logFile, join(logArchive, `${c.member.member}.log`));
        }
      }
    } catch {
      // Best-effort log archive.
    }
    try {
      if (existsSync(clientsRoot)) rmSync(clientsRoot, { recursive: true, force: true });
    } catch {
      // Best-effort cleanup.
    }
  };

  try {
    // 1) Optional staging of both 3-player PvP teams (checks cancellation signal between safe phases).
    if (options.stage) {
      if (!options.wrathbenchDir) throw new Error("--stage requires --wrathbench-dir (or WRATHBENCH_DIR)");
      if (sharedAbort.signal.aborted) throw new Error("Arena eval aborted before staging");
      const stager = options.stageArena ?? stageArenaEval;
      await stager({ evalId: ARENA_3V3_EVAL_ID, wrathbenchDir: options.wrathbenchDir, signal: sharedAbort.signal, log });
    }
    if (sharedAbort.signal.aborted) throw new Error("Arena eval aborted before spawning clients");

    // 2) Spawn all 6 WrathPlus clients and attach process-exit watchdogs immediately.
    mkdirSync(clientsRoot, { recursive: true, mode: 0o700 });
    const spawnOne =
      options.spawnClient ??
      ((m, p, root, o, headed, ct) => defaultSpawnArenaClient(m, p, root, o, headed, ct, passwords));

    for (let i = 0; i < ARENA_3V3_MEMBERS.length; i++) {
      if (sharedAbort.signal.aborted) throw new Error("Arena eval aborted while spawning clients");
      const m = ARENA_3V3_MEMBERS[i]!;
      const headed = headedSet.has(m.member) || headedSet.has("all");
      const c = spawnOne(m, basePort + i, clientsRoot, options, headed, contract);
      spawned.push(c);
      void c.proc.exited.then(
        (code) => {
          if (shuttingDown) return;
          const msg = `${c.member.character} (${c.member.member}) exited unexpectedly (code=${code})`;
          clientExitErrors.push(msg);
          log(`[arena] ${msg} — stopping remaining Arena agents`);
          triggerSharedAbort(`client-exited:${c.member.member}`);
        },
        (err) => {
          if (shuttingDown) return;
          const msg = `${c.member.character} (${c.member.member}) exit watcher rejected (${err instanceof Error ? err.message : String(err)})`;
          clientExitErrors.push(msg);
          log(`[arena] ${msg} — stopping remaining Arena agents`);
          triggerSharedAbort(`client-exited:${c.member.member}`);
        },
      );
    }

    // 3) Wait for all 6 clients in world, then queue & concurrently verify all 6 in the same Arena instance.
    if (!options.queueAndEnterArena) {
      await waitForInWorld(spawned, contract, options.readinessTimeoutMs ?? 45_000, log, sharedAbort.signal);
    }
    const queueFn = options.queueAndEnterArena ?? defaultQueueAndEnterArena3v3;
    const arenaMap = await queueFn(spawned, contract, options.queueTimeoutMs ?? 90_000, log, sharedAbort.signal);
    if (sharedAbort.signal.aborted) {
      throw new Error(`Arena eval aborted before match start (${abortReason ?? "aborted"})`);
    }
    const arenaMapName = ARENA_MAP_NAMES[arenaMap] ?? `Arena #${arenaMap}`;
    log(`[arena] ALL 6 COMBATANTS VERIFIED IN ${arenaMapName} (map ${arenaMap}) — starting match ${matchId}!`);

    // 4) Run all 6 AI drivers concurrently inside the Arena under a shared budget, deadline & abort controller.
    const observedEnds: ObservedArenaEnd[] = [];
    const rosterChecks = new Map<string, ArenaRosterVerification>();
    const prematureSeatStops: string[] = [];
    const endedMembers = new Set<string>();
    let graceTimer: ReturnType<typeof setTimeout> | null = null;
    const matchEndGraceMs = options.matchEndGraceMs ?? DEFAULT_MATCH_END_GRACE_MS;

    // Shared match-wide deadline so all 6 seats stop together on timeout (no 2v3 after staggered expiry).
    const matchDeadlineTimer = setTimeout(() => {
      if (!officialMatchEndObserved && !sharedAbort.signal.aborted) {
        log(`[arena] shared match deadline reached (${(maxDurationMs / 60_000).toFixed(1)}m) — stopping all 6 seats`);
        triggerMatchTimeout();
      }
    }, maxDurationMs);

    const recordRosterCheck = (
      member: string,
      check: ArenaRosterVerification | undefined,
      hasTerminalWinner: boolean,
    ) => {
      if (!check || check.status === "none") return;
      const isHardViolation = check.status === "foreign-player" || check.status === "faction-mismatch";
      // Never promote a non-terminal snapshot's roster into `verified`; always preserve hard violations.
      if (!hasTerminalWinner && !isHardViolation) return;
      const prev = rosterChecks.get(member);
      if (prev && (prev.status === "foreign-player" || prev.status === "faction-mismatch")) return;
      if (!prev || isHardViolation || check.status === "verified" || check.status === "missing-rows") {
        if (prev?.status === "verified" && check.status === "missing-rows") return;
        rosterChecks.set(member, check);
      }
    };

    const costByMember = new Map<string, number>();
    const checkCombinedCost = (member: string, costUsd: number | null) => {
      if (options.maxCostUsd === undefined || typeof costUsd !== "number" || !Number.isFinite(costUsd)) return;
      const prev = costByMember.get(member) ?? 0;
      if (costUsd > prev) costByMember.set(member, costUsd);
      let total = 0;
      for (const v of costByMember.values()) total += v;
      if (total >= options.maxCostUsd - 1e-6 && !sharedAbort.signal.aborted) {
        log(`[arena] shared cost cap reached ($${total.toFixed(4)} >= $${options.maxCostUsd.toFixed(4)}) — stopping all seats`);
        triggerEarlyMatchStop("max-cost");
      }
    };

    const arenaBudget =
      options.maxCostUsd !== undefined
        ? createBudgetAllocator(options.maxCostUsd, spawned.length, (spent) => {
            if (!sharedAbort.signal.aborted) {
              log(`[arena] shared budget exhausted ($${spent.toFixed(4)} >= $${options.maxCostUsd!.toFixed(4)}) — stopping all seats`);
              triggerEarlyMatchStop("max-cost");
            }
          })
        : undefined;

    const recordSet = new Set(
      (options.recordMembers && options.recordMembers.length > 0 ? options.recordMembers : ["alphawar", "betawar"]).map((s) =>
        s.toLowerCase(),
      ),
    );
    const autoRecordHub = hasAutoRecordTriggers(options.autoRecord) ? createAutoRecordHub() : undefined;
    const runMember = options.runMemberEval ?? runEval;

    const settled = await Promise.allSettled(
      spawned.map(async (c): Promise<SeatResult> => {
        const teamCfg = c.member.team === "alpha" ? options.teamA : options.teamB;
        const teammates = c.member.team === "alpha" ? ARENA_TEAM_ALPHA : ARENA_TEAM_BETA;
        const opponents = c.member.team === "alpha" ? ARENA_TEAM_BETA : ARENA_TEAM_ALPHA;
        const shouldRecord =
          hasAutoRecordTriggers(options.autoRecord) && (recordSet.has("all") || recordSet.has(c.member.member));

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
            ...(arenaBudget ? { budget: arenaBudget } : {}),
            onCostUpdate: (costUsd) => checkCombinedCost(c.member.member, costUsd),
            promptOverride: buildArenaPrompt(c.member, teammates, opponents, maxDurationMs),
            party: {
              id: matchId,
              member: c.member.member,
              role: `${c.member.team}:${c.member.role}`,
              size: spawned.length,
            },
            externalSignal: sharedAbort.signal,
            ...(shouldRecord ? { autoRecord: options.autoRecord, autoRecordHub } : {}),
            onArenaMatchEnd: (info) => {
              const hasTerminalWinner =
                info.winnerFaction === 0 || info.winnerFaction === 1 || info.winnerFaction === 2;
              recordRosterCheck(c.member.member, info.roster, hasTerminalWinner);
              // If an active seat already dropped, timeout expired, or external/early stop fired
              // before official match end, do NOT treat a racing late callback as a clean completion.
              if (
                abortedBeforeOfficialEnd ||
                timedOutBeforeOfficialEnd ||
                prematureSeatStops.length > 0 ||
                clientExitErrors.length > 0 ||
                (sharedAbort.signal.aborted && abortReason !== "arena-match-end")
              ) {
                return;
              }
              officialMatchEndObserved = true;
              observedEnds.push({
                member: c.member.member,
                team: c.member.team,
                winnerFaction: info.winnerFaction,
                teamFaction: info.teamFaction,
                won: info.won,
                map: info.map,
                roster: info.roster,
              });
              endedMembers.add(c.member.member);
              if (endedMembers.size >= spawned.length) {
                if (graceTimer) {
                  clearTimeout(graceTimer);
                  graceTimer = null;
                }
                triggerSharedAbort("arena-match-end");
              } else if (!graceTimer && !sharedAbort.signal.aborted) {
                // Grace window (>= 6s > 3s poll interval) so siblings poll final GetBattlefieldWinner() + scoreboard;
                // any seat still lagging gets one bounded final Arena poll in runner.ts on `arena-match-end`.
                graceTimer = setTimeout(() => {
                  graceTimer = null;
                  triggerSharedAbort("arena-match-end");
                }, matchEndGraceMs);
              }
            },
            onArenaFinalSnapshot: (info) => {
              const hasTerminalWinner =
                info.winnerFaction === 0 || info.winnerFaction === 1 || info.winnerFaction === 2;
              recordRosterCheck(c.member.member, info.roster, hasTerminalWinner);
            },
            drivers,
            log: (line) => log(`[${c.member.member}] ${line}`),
          });
          checkCombinedCost(c.member.member, summary.run.costUsd);
          const wf = summary.score.metrics.arenaWinnerFaction;
          const sawOfficialEnd = wf === 0 || wf === 1 || wf === 2;
          const endReason = summary.run.endReason ?? "";
          const alreadyStoppedBeforeEnd =
            abortedBeforeOfficialEnd ||
            timedOutBeforeOfficialEnd ||
            prematureSeatStops.length > 0 ||
            clientExitErrors.length > 0 ||
            (sharedAbort.signal.aborted && abortReason !== "arena-match-end");
          // NEVER allow a returned summary during post-cancel unwind to undo latched pre-end cancellation!
          if (sawOfficialEnd && !alreadyStoppedBeforeEnd) {
            officialMatchEndObserved = true;
          }
          if (!officialMatchEndObserved && !sawOfficialEnd && !alreadyStoppedBeforeEnd) {
            if (endReason === "episode-limit") {
              // First pre-result timeout latches match-wide timeout and cancels all 5 remaining seats immediately.
              log(`[arena] ${c.member.character} reached episode-limit before match end — stopping all remaining seats`);
              triggerMatchTimeout();
            } else if (endReason === "max-cost" || endReason === "manual-stop") {
              log(`[arena] ${c.member.character} stopped early (${endReason}) — stopping remaining seats`);
              triggerEarlyMatchStop(endReason);
            } else if (endReason !== "goal-complete" && endReason !== "arena-match-end") {
              // ANY active seat exiting before official match end (e.g., max-turns, idle-limit, driver-error,
              // completed, stub-complete) turns the 3v3 into an invalid 2v3 — abort all remaining paid seats!
              const detail = `${c.member.character} (${c.member.member}): ${endReason || "ended-early"}`;
              prematureSeatStops.push(detail);
              log(`[arena] ${c.member.character} ended before match completion (${endReason || "unknown"}) — stopping remaining seats to prevent 2v3`);
              triggerEarlyMatchStop(`member-ended-early:${c.member.member}:${endReason || "unknown"}`);
            }
          }
          return { member: c.member, teamCfg, summary };
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          log(`[arena] ${c.member.character} failed (${msg}) — aborting remaining seats`);
          triggerEarlyMatchStop(`member-failed:${c.member.member}`);
          return {
            member: c.member,
            teamCfg,
            summary: null,
            error: msg,
          };
        }
      }),
    );

    clearTimeout(matchDeadlineTimer);
    if (graceTimer) {
      clearTimeout(graceTimer);
      graceTimer = null;
    }

    const results: SeatResult[] = settled.map((s, idx) => {
      if (s.status === "fulfilled") return s.value;
      const c = spawned[idx]!;
      const teamCfg = c.member.team === "alpha" ? options.teamA : options.teamB;
      return {
        member: c.member,
        teamCfg,
        summary: null,
        error: s.reason instanceof Error ? s.reason.message : String(s.reason),
      };
    });

    const endedAt = new Date().toISOString();
    const summary = reconcileArenaMatch({
      matchId,
      arenaMap,
      startedAt,
      endedAt,
      teamA: options.teamA,
      teamB: options.teamB,
      results,
      observedEnds,
      rosterChecks,
      prematureSeatStops,
      clientExitErrors,
      abortReason,
      abortedBeforeOfficialEnd,
      timedOutBeforeOfficialEnd,
    });

    const matchDir = join(evalsDir(options.home), "arena-matches", matchId);
    mkdirSync(matchDir, { recursive: true, mode: 0o700 });
    writeFileSync(join(matchDir, "match.json"), `${JSON.stringify(summary, null, 2)}\n`, { mode: 0o600 });

    if (summary.outcome === "invalid") {
      throw new ArenaMatchError(
        `Arena match ${matchId} invalid: ${summary.invalidReason ?? "match failed"}`,
        summary,
      );
    }
    return summary;
  } finally {
    options.signal?.removeEventListener("abort", onExternalAbort);
    process.off("SIGINT", onProcessSignal);
    process.off("SIGTERM", onProcessSignal);
    await cleanupClients();
  }
}

export function formatArenaSummary(summary: ArenaMatchSummary): string {
  const outcomeLabel =
    summary.outcome === "alpha-win"
      ? `TEAM ALPHA WINS (${summary.teamA.driver}:${summary.teamA.model})`
      : summary.outcome === "beta-win"
        ? `TEAM BETA WINS (${summary.teamB.driver}:${summary.teamB.model})`
        : summary.outcome === "draw"
          ? "OFFICIAL DRAW"
          : summary.outcome === "timeout"
            ? "TIMEOUT (NO WINNER)"
            : summary.outcome === "incomplete"
              ? "INCOMPLETE (STOPPED EARLY)"
              : `INVALID (${summary.invalidReason ?? "failed"})`;
  const spendText = `$${summary.totalCostUsd.toFixed(2)}${summary.costIncomplete ? " (incomplete)" : ""}`;
  const lines = [
    `Arena 3v3 Match ${summary.matchId} — ${summary.arenaMapName} — ${outcomeLabel}`,
    `  Team Alpha (${summary.teamA.driver}:${summary.teamA.model}): ${summary.teamA.score}/100  ${summary.teamA.eliminations}/3 elims · ${summary.teamA.deaths} deaths · ${summary.teamA.damageDone.toLocaleString()} dmg · ${summary.teamA.healingDone.toLocaleString()} heal`,
    `  Team Beta  (${summary.teamB.driver}:${summary.teamB.model}): ${summary.teamB.score}/100  ${summary.teamB.eliminations}/3 elims · ${summary.teamB.deaths} deaths · ${summary.teamB.damageDone.toLocaleString()} dmg · ${summary.teamB.healingDone.toLocaleString()} heal`,
    `  Total spend: ${spendText}`,
  ];
  for (const m of summary.members) {
    const scoreText = m.score !== null ? `${m.score.toFixed(1)}/100` : "–/100";
    lines.push(
      `  [${m.team.padEnd(5)}] ${m.character.padEnd(12)} ${m.driver}:${m.model.padEnd(14)} ${m.status.padEnd(8)} ${scoreText.padStart(8)}  ${m.endReason ?? m.error ?? ""}`,
    );
  }
  return lines.join("\n");
}
