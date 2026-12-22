// Eval runner (`bun run agent eval run`): enforces client ownership & contract mode, verifies
// strict scenario preconditions, runs a pluggable driver over WrathPlus MCP with independent
// wall-clock and gameplay-progress watchdogs, and persists live + final scores for the Console.

import { randomBytes } from "node:crypto";
import { appendFileSync, existsSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import {
  ARENA_PVP_LOADOUTS,
  ARENA_TEAM_ALPHA,
  ARENA_TEAM_BETA,
  arenaMemberByCharacter,
  creatureEntryFromGuid,
  cumulativeXp,
  distanceToMarshal,
  evalRunDir,
  evalsDir,
  getEval,
  NORTHSHIRE_EVAL_ID,
  PROFESSION_SKILL_IDS,
  scoreEval,
  scoreSessionDir,
  writeEvalRun,
  writeEvalScore,
  type ArenaClassKey,
  type EvalDefinition,
  type EvalMetrics,
  type EvalRunRecord,
  type EvalScore,
} from "../../../console/server/evals.ts";
import { appendEvalActivity, writeEvalClientLink } from "../../../console/server/eval-live.ts";
import { loadAttached } from "../agent-config.ts";
import { acquireClientLock, canonicalClientUrl, clearRunning, loadAgents, markRunning, runningOf, urlOf } from "../manager.ts";
import {
  EvalAutoRecorder,
  hasAutoRecordTriggers,
  needsBossCombatLog,
  type AutoRecordConfig,
  type AutoRecordHub,
} from "./auto-record.ts";
import { claudeDriver } from "./drivers/claude.ts";
import { codexDriver } from "./drivers/codex.ts";
import { createBudgetAllocator } from "./drivers/shared.ts";
import { stubDriver } from "./drivers/stub.ts";
import type { BudgetAllocator, DriverProgress, EvalDriver, EvalRunnerSummary } from "./types.ts";

export const EVAL_DRIVERS: Readonly<Record<string, EvalDriver>> = {
  stub: stubDriver,
  claude: claudeDriver,
  codex: codexDriver,
};

export type ArenaRosterStatus = "none" | "missing-rows" | "foreign-player" | "faction-mismatch" | "verified";

/** Transient, privacy-safe verification summary of an official 3v3 Arena scoreboard (zero raw player names). */
export interface ArenaRosterVerification {
  status: ArenaRosterStatus;
  alphaFaction: number | null;
  betaFaction: number | null;
}

const EXPECTED_ALPHA_NAMES = new Set(ARENA_TEAM_ALPHA.map((m) => m.character.toLowerCase()));
const EXPECTED_BETA_NAMES = new Set(ARENA_TEAM_BETA.map((m) => m.character.toLowerCase()));
const EXPECTED_ARENA_NAMES = new Set([...EXPECTED_ALPHA_NAMES, ...EXPECTED_BETA_NAMES]);

/** Verify transient in-memory scoreboard rows against the expected 6 combatants and opposing faction partition. */
export function verifyArenaBoardRoster(
  rows: readonly { name?: string; faction?: number }[] | null | undefined,
): ArenaRosterVerification {
  if (!rows || rows.length === 0) {
    return { status: "none", alphaFaction: null, betaFaction: null };
  }
  const seenExpected = new Set<string>();
  const alphaFactions = new Set<number>();
  const betaFactions = new Set<number>();

  for (const row of rows) {
    const rawName = typeof row?.name === "string" ? row.name.trim() : "";
    const faction = row?.faction;
    if (!rawName || (faction !== 0 && faction !== 1)) continue;
    const lower = rawName.toLowerCase();
    if (!EXPECTED_ARENA_NAMES.has(lower)) {
      return { status: "foreign-player", alphaFaction: null, betaFaction: null };
    }
    seenExpected.add(lower);
    if (EXPECTED_ALPHA_NAMES.has(lower)) alphaFactions.add(faction);
    else betaFactions.add(faction);
  }

  if (seenExpected.size === 0) {
    return { status: "none", alphaFaction: null, betaFaction: null };
  }
  if (alphaFactions.size > 1 || betaFactions.size > 1) {
    return { status: "faction-mismatch", alphaFaction: null, betaFaction: null };
  }
  const alphaFaction = alphaFactions.size === 1 ? [...alphaFactions][0]! : null;
  const betaFaction = betaFactions.size === 1 ? [...betaFactions][0]! : null;
  if (alphaFaction !== null && betaFaction !== null && alphaFaction === betaFaction) {
    return { status: "faction-mismatch", alphaFaction: null, betaFaction: null };
  }
  if (seenExpected.size < EXPECTED_ARENA_NAMES.size || alphaFaction === null || betaFaction === null) {
    return { status: "missing-rows", alphaFaction, betaFaction };
  }
  return { status: "verified", alphaFaction, betaFaction };
}

export interface RunEvalOptions {
  /** State home where `<home>/evals/<run-id>/` is written. */
  home: string;
  evalId?: string;
  driver: string;
  model: string;
  effort?: "low" | "medium" | "high" | "max";
  url: string;
  token: string;
  /** Optional path to the client token file (stored server-side only in `client.json` for live Console streaming). */
  tokenFile?: string | null;
  /** Optional Console/Manager agent id (acquires shared `running.json` lock when managed). */
  agentId?: string | null;
  /** Enforced contract mode (`wrathbench` by default; pass null only for explicit debug runs). */
  contract?: string | null;
  /** Allow built-in `Goals.on` autoplay (default false = direct driving). */
  autoplay?: boolean;
  /** Allow an existing non-fresh character (marks run `standard: false` for debug/shakeout). */
  allowExisting?: boolean;
  /** Override wall-clock duration cap in ms (default: evalDef.maxDurationMs = 90m). */
  maxDurationMs?: number;
  /** Override gameplay idle watchdog in ms (default: evalDef.idleMs = 15m). */
  idleMs?: number;
  /** Optional max turns cap (for quick smoke runs). */
  maxTurns?: number;
  /** Optional per-run USD cost cap; rejected before launch on drivers without USD metering. */
  maxCostUsd?: number;
  /** Optional shared budget allocator (used by party launcher to hand out disjoint member slices). */
  budget?: BudgetAllocator;
  /** Optional callback notified whenever the driver reports an updated cumulative cost (USD). */
  onCostUpdate?: (costUsd: number) => void;
  /** Optional character name to create/enter at character select or verify in world. */
  character?: string;
  /** Create a brand-new character at CharSelect (refuses if character already exists). */
  fresh?: boolean;
  /** Path to `agents/mcp/src/index.ts`. */
  mcpEntry?: string;
  /** Polling interval for live rubric scoring (ms, default 3000). */
  pollMs?: number;
  /** Max time to wait for initial QUEST_QUERY_COMPLETE confirmation (ms, default 4000). */
  questConfirmTimeoutMs?: number;
  /** Custom driver registry override (testing). */
  drivers?: Readonly<Record<string, EvalDriver>>;
  /** Optional prompt override (e.g. role-specific party prompt). */
  promptOverride?: string;
  /** Optional party metadata attached to `run.json` when running as part of a multi-agent party eval. */
  party?: EvalRunRecord["party"];
  /** Optional shared party events JSONL file where credited kills are persisted for replay. */
  partyEventsFile?: string;
  /** Optional external abort signal (e.g. shared party stop when a teammate defeats the final boss). */
  externalSignal?: AbortSignal;
  /** Optional shared boss-kill set synchronized across a multi-agent party run. */
  sharedKilledBosses?: Set<number>;
  /** Optional callback fired when this client observes a credited dungeon boss kill. */
  onBossKill?: (kill: { entry: number; name: string; observedMs: number; killerGuid: string; victimGuid: string }) => void;
  /** Optional callback fired when this client observes an official Arena match winner (`GetBattlefieldWinner()`). */
  onArenaMatchEnd?: (info: {
    winnerFaction: number;
    teamFaction: number | null;
    won: boolean;
    map: number | null;
    elapsedMs: number;
    roster: ArenaRosterVerification;
  }) => void;
  /** Optional callback fired once right before `runEval` finishes, delivering final transient Arena scoreboard verification status. */
  onArenaFinalSnapshot?: (info: {
    map: number | null;
    teamFaction: number | null;
    winnerFaction: number | null;
    won: boolean;
    roster: ArenaRosterVerification;
  }) => void;
  /** Optional event-triggered automatic MP4 recording config. */
  autoRecord?: AutoRecordConfig;
  /** Optional shared hub for broadcasting/receiving boss auto-record triggers across a party. */
  autoRecordHub?: AutoRecordHub;
  /** Extra boss entries to observe and broadcast on `autoRecordHub` (e.g. non-recording party members). */
  autoRecordWatchBossEntries?: readonly number[];
  log?: (line: string) => void;
}

const COMBATLOG_AFFILIATION_GROUP = 0x01 | 0x02 | 0x04;

export function buildPollLua(
  queryQuests: boolean,
  enforceNoAutoplay: boolean,
  targetItemIds: readonly number[] = [],
  includeProfessions = false,
  includeArena = false,
): string {
  // Slot-based ownership scan matching sampler.ts (avoids GetItemCount, which skips 0-durability broken gear).
  // Expands any collapsed skill headers before reading so hidden professions cannot be missed, then restores UI fold state.
  const profSnippet = includeProfessions
    ? `
local skillsOk = (GetNumSkillLines ~= nil and GetSkillLineInfo ~= nil)
local professions = nil
if skillsOk then
  local collapsedHeaders = {}
  local hasCollapsed = false
  for i = 1, (GetNumSkillLines() or 0) do
    local sname, header, isExpanded = GetSkillLineInfo(i)
    if header and not isExpanded then
      hasCollapsed = true
      if sname then collapsedHeaders[sname] = true end
    end
  end
  if hasCollapsed then
    if ExpandSkillHeader then
      ExpandSkillHeader(0)
    else
      skillsOk = false
    end
  end
  if skillsOk then
    professions = {}
    local stillCollapsed = false
    for i = 1, (GetNumSkillLines() or 0) do
      local sname, header, isExpanded, rank, _, _, smax = GetSkillLineInfo(i)
      if header then
        if not isExpanded then stillCollapsed = true end
      elseif sname then
        professions[sname] = { rank = rank or 0, max = smax or 0 }
      end
    end
    if hasCollapsed and CollapseSkillHeader then
      for i = (GetNumSkillLines() or 0), 1, -1 do
        local sname, header = GetSkillLineInfo(i)
        if header and sname and collapsedHeaders[sname] then
          CollapseSkillHeader(i)
        end
      end
    end
    if stillCollapsed then
      skillsOk = false
      professions = nil
    end
  end
end
local hasEquipApi = (GetInventoryItemID ~= nil or GetInventoryItemLink ~= nil)
local hasBagApi = (GetContainerNumSlots ~= nil and (GetContainerItemID ~= nil or GetContainerItemLink ~= nil))
local inventoryOk = hasEquipApi and hasBagApi
local ownedTargets = nil
local equipItems = nil
local bagSlots = nil
local bagItems = nil
if inventoryOk then
  ownedTargets = {}
  equipItems = {}
  bagSlots = {}
  bagItems = {}
  local seen = {}
  local targetSet = { ${targetItemIds.map((id) => `[${id}] = true`).join(", ")} }
  local function invIdAt(slot)
    local id = GetInventoryItemID and GetInventoryItemID("player", slot) or nil
    if not id and GetInventoryItemLink then
      local link = GetInventoryItemLink("player", slot)
      if type(link) == "string" then id = tonumber(link:match("item:(%d+)")) end
    end
    return (type(id) == "number" and id > 0) and id or nil
  end
  for slot = 1, 19 do
    local id = invIdAt(slot)
    if id then
      equipItems[#equipItems + 1] = { slot = slot - 1, id = id }
      if targetSet[id] and not seen[id] then seen[id] = true; ownedTargets[#ownedTargets + 1] = id end
    end
  end
  for slot = 20, 23 do
    local id = invIdAt(slot)
    if id then
      bagSlots[#bagSlots + 1] = { slot = slot - 1, id = id }
    end
  end
  for bag = 0, 4 do
    for slot = 1, (GetContainerNumSlots(bag) or 0) do
      local id = GetContainerItemID and GetContainerItemID(bag, slot) or nil
      if not id and GetContainerItemLink then
        local link = GetContainerItemLink(bag, slot)
        if type(link) == "string" then id = tonumber(link:match("item:(%d+)")) end
      end
      if type(id) == "number" and id > 0 then
        bagItems[#bagItems + 1] = { bag = bag, slot = slot, id = id }
        if targetSet[id] and not seen[id] then seen[id] = true; ownedTargets[#ownedTargets + 1] = id end
      end
    end
  end
  table.sort(ownedTargets)
end`
    : `local skillsOk = nil
local professions = nil
local inventoryOk = nil
local ownedTargets = nil
local equipItems = nil
local bagSlots = nil
local bagItems = nil`;
  return `
${enforceNoAutoplay ? "local had_goals = Goals and Goals.on and true or false; if had_goals then Goals.on = false end" : "local had_goals = false"}
if ${queryQuests ? "true" : "false"} and QueryQuestsCompleted then QueryQuestsCompleted() end
local completedOk = false
local completed = nil
if GetQuestsCompleted then
  local raw = GetQuestsCompleted()
  if type(raw) == "table" then
    completedOk = true
    completed = {}
    for k, v in pairs(raw) do if v and type(k) == "number" then completed[#completed + 1] = k end end
    table.sort(completed)
  end
end
local partyGuids = {}
if UnitGUID then
  for i = 1, 4 do
    local g = UnitGUID("party" .. i)
    if g then partyGuids[#partyGuids + 1] = g end
  end
  local nraid = GetNumRaidMembers and GetNumRaidMembers() or 0
  for i = 1, nraid do
    local g = UnitGUID("raid" .. i)
    if g then partyGuids[#partyGuids + 1] = g end
  end
  local pg = UnitGUID("pet")
  if pg then partyGuids[#partyGuids + 1] = pg end
end
${profSnippet}
${includeArena ? `
local equipOk = (GetInventoryItemID ~= nil or GetInventoryItemLink ~= nil)
if not equipItems and equipOk then
  equipItems = {}
  for slot = 1, 19 do
    local id = GetInventoryItemID and GetInventoryItemID("player", slot) or nil
    if not id and GetInventoryItemLink then
      local link = GetInventoryItemLink("player", slot)
      if type(link) == "string" then id = tonumber(link:match("item:(%d+)")) end
    end
    if type(id) == "number" and id > 0 then
      equipItems[#equipItems + 1] = { slot = slot - 1, id = id }
    end
  end
end
local talentsOk = (GetNumTalentTabs ~= nil and GetTalentTabInfo ~= nil)
local talentsSpent = nil
if talentsOk then
  local tabs = GetNumTalentTabs() or 0
  if tabs <= 0 then
    talentsOk = false
  else
    talentsSpent = 0
    for t = 1, tabs do
      local _, _, pts = GetTalentTabInfo(t)
      if type(pts) ~= "number" then
        talentsOk = false
        talentsSpent = nil
        break
      end
      talentsSpent = talentsSpent + pts
    end
  end
end
local deadTeamGuids = {}
if UnitIsDeadOrGhost and UnitGUID then
  if UnitIsDeadOrGhost("player") then
    local g = UnitGUID("player")
    if g then deadTeamGuids[#deadTeamGuids + 1] = g end
  end
  for i = 1, 4 do
    local u = "party" .. i
    if UnitIsDeadOrGhost(u) then
      local g = UnitGUID(u)
      if g then deadTeamGuids[#deadTeamGuids + 1] = g end
    end
  end
end
if RequestBattlefieldScoreData then RequestBattlefieldScoreData() end
local arenaBoard = nil
if GetBattlefieldWinner and GetNumBattlefieldScores and GetBattlefieldScore then
  local winner = GetBattlefieldWinner()
  local nscores = GetNumBattlefieldScores() or 0
  if winner ~= nil or nscores > 0 then
    local selfName = UnitName("player")
    local myFaction = nil
    local rows = {}
    local roster = {}
    for i = 1, nscores do
      local pname, kb, _, _, _, faction, _, _, _, _, dmg, heal = GetBattlefieldScore(i)
      if pname and type(faction) == "number" then
        if pname == selfName then myFaction = faction end
        rows[#rows + 1] = { faction = faction, dmg = dmg or 0, heal = heal or 0, kb = kb or 0 }
        roster[#roster + 1] = { name = pname, faction = faction }
      end
    end
    if myFaction ~= nil or winner ~= nil then
      local myKB, oppKB, dmgSum, healSum = 0, 0, 0, 0
      for _, r in ipairs(rows) do
        if myFaction ~= nil and r.faction == myFaction then
          dmgSum = dmgSum + r.dmg
          healSum = healSum + r.heal
          myKB = myKB + r.kb
        elseif myFaction ~= nil and r.faction ~= myFaction then
          oppKB = oppKB + r.kb
        end
      end
      arenaBoard = {
        teamFaction = myFaction,
        winnerFaction = winner,
        enemyEliminations = myKB,
        opposingKillingBlows = oppKB,
        damageDone = dmgSum,
        healingDone = healSum,
        roster = roster,
      }
    end
  end
end` : `local equipOk = nil
local talentsOk = nil
local talentsSpent = nil
local deadTeamGuids = nil
local arenaBoard = nil`}
return {
  guid = UnitGUID and UnitGUID("player") or nil,
  name = UnitName("player"),
  race = select(2, UnitRace("player")) or select(1, UnitRace("player")),
  class = select(2, UnitClass("player")) or select(1, UnitClass("player")),
  level = UnitLevel("player") or 1,
  xp = UnitXP("player") or 0,
  money = GetMoney and GetMoney() or 0,
  dead = UnitIsDeadOrGhost("player") and true or false,
  combat = UnitAffectingCombat and (UnitAffectingCombat("player") and true or false) or false,
  party = math.max(GetNumPartyMembers and GetNumPartyMembers() or 0, GetNumRaidMembers and GetNumRaidMembers() or 0),
  partyGuids = partyGuids,
  completedOk = completedOk,
  completed = completed,
  skillsOk = skillsOk,
  professions = professions,
  inventoryOk = inventoryOk,
  ownedTargets = ownedTargets,
  equipOk = equipOk,
  equipItems = equipItems,
  bagSlots = bagSlots,
  bagItems = bagItems,
  talentsOk = talentsOk,
  talentsSpent = talentsSpent,
  deadTeamGuids = deadTeamGuids,
  arenaBoard = arenaBoard,
  had_goals = had_goals,
}`;
}

interface ClientStatus {
  state?: string;
  in_world?: boolean;
  ui_ready?: boolean;
  cinematic?: boolean;
  contract?: { name?: string } | null;
  player?: { name?: string; race?: string; class?: string; class_name?: string; level?: number; dead?: boolean; combat?: boolean } | null;
  world?: { map?: number; x?: number; y?: number; z?: number; facing?: number; zone_id?: number | null; area_id?: number | null } | null;
}

interface PollSnapshot {
  guid?: string | null;
  name?: string;
  race?: string;
  class?: string;
  level?: number;
  xp?: number;
  money?: number;
  dead?: boolean;
  combat?: boolean;
  party?: number;
  partyGuids?: string[];
  completedOk?: boolean | null;
  completed?: number[] | Record<string, never> | null;
  skillsOk?: boolean | null;
  professions?: Record<string, { rank: number; max: number }> | null;
  inventoryOk?: boolean | null;
  ownedTargets?: number[] | Record<string, never> | null;
  equipOk?: boolean | null;
  equipItems?: { slot: number; id: number }[] | Record<string, never> | null;
  bagSlots?: { slot: number; id: number }[] | Record<string, never> | null;
  bagItems?: { bag: number; slot: number; id: number }[] | Record<string, never> | null;
  talentsOk?: boolean | null;
  talentsSpent?: number | null;
  deadTeamGuids?: string[] | Record<string, never> | null;
  arenaBoard?: {
    teamFaction?: number | null;
    winnerFaction?: number | null;
    enemyEliminations?: number;
    opposingKillingBlows?: number;
    teamDeaths?: number;
    damageDone?: number;
    healingDone?: number;
    roster?: Array<{ name?: string; faction?: number }> | Record<string, never> | null;
  } | null;
  had_goals?: boolean;
}

/** Normalize a JSON array or empty Lua table (`{}`) to an array; returns null if missing/malformed. */
function luaArray<T>(val: unknown): T[] | null {
  if (Array.isArray(val)) return val as T[];
  if (val !== null && typeof val === "object" && Object.keys(val).length === 0) return [];
  return null;
}

function normToken(v: string | null | undefined): string {
  return (v ?? "").toLowerCase().replace(/[^a-z0-9]/g, "");
}

function makeRunId(evalId: string, driver: string, model: string): string {
  const stamp = new Date().toISOString().replace(/[:.]/g, "").replace("T", "-").slice(0, 17);
  const rand = randomBytes(3).toString("hex");
  const slug = `${driver}-${model}`.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 28);
  const evalSlug = evalId.split("@")[0]!.replace(/[^a-z0-9-]+/gi, "-");
  return `${evalSlug}-${slug}-${stamp}-${rand}`;
}

/** Exclusively allocate a fresh run directory, retrying with new random entropy on collision. */
function allocateRunDir(home: string, evalId: string, driver: string, model: string): { runId: string; runDir: string } {
  mkdirSync(evalsDir(home), { recursive: true, mode: 0o700 });
  for (let attempt = 0; attempt < 8; attempt++) {
    const runId = makeRunId(evalId, driver, model);
    const runDir = evalRunDir(home, runId);
    try {
      mkdirSync(runDir, { mode: 0o700 });
      return { runId, runDir };
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code === "EEXIST") continue;
      throw err;
    }
  }
  throw new Error("could not allocate a unique eval run directory");
}

/** Acquire shared canonical ownership across ordinary harnesses and evals (managed, attached, or raw URL). */
function acquireClientOwnership(
  home: string,
  url: string,
  agentId: string | null,
  info: { evalId: string; driver: string; model: string },
): () => void {
  const canonical = canonicalClientUrl(url);
  const agents = loadAgents(home);
  const managed = agentId
    ? agents.find((a) => a.account.toLowerCase() === agentId.toLowerCase() || a.name.toLowerCase() === agentId.toLowerCase())
    : agents.find((a) => canonicalClientUrl(urlOf(a)) === canonical);
  if (managed) {
    const existing = runningOf(home, managed);
    if (existing) {
      throw new Error(`agent "${managed.name}" is already driven by pid ${existing.pid} (${existing.model}: ${existing.goal})`);
    }
  }

  // Also resolve attached client id when matching by canonical URL.
  const attached = loadAttached(home).find(
    (a) =>
      (agentId && (a.id.toLowerCase() === agentId.toLowerCase() || a.name.toLowerCase() === agentId.toLowerCase())) ||
      canonicalClientUrl(a.url) === canonical,
  );

  const releaseUrlLock = acquireClientLock(home, canonical, {
    owner: `eval:${info.driver}:${info.model}`,
    agentId: managed?.account ?? attached?.id ?? agentId,
  });

  if (managed) {
    markRunning(home, managed, {
      pid: process.pid,
      port: managed.port,
      model: `${info.driver}:${info.model}`,
      goal: `eval:${info.evalId}`,
      started: new Date().toISOString(),
    });
  }

  let released = false;
  return () => {
    if (released) return;
    released = true;
    releaseUrlLock();
    if (managed) clearRunning(home, managed);
  };
}

function requestSignal(timeoutMs: number, signal?: AbortSignal): AbortSignal {
  const timeout = AbortSignal.timeout(timeoutMs);
  return signal ? AbortSignal.any([signal, timeout]) : timeout;
}

async function clientGet(
  url: string,
  token: string,
  contract: string | null,
  path: string,
  signal?: AbortSignal,
): Promise<Response> {
  return fetch(`${url}${path}`, {
    headers: {
      Authorization: `Bearer ${token}`,
      ...(contract ? { "X-Agent-Contract": contract } : {}),
    },
    signal: requestSignal(15_000, signal),
  });
}

async function clientLua(
  url: string,
  token: string,
  contract: string | null,
  code: string,
  signal?: AbortSignal,
): Promise<unknown> {
  const res = await fetch(`${url}/lua`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${token}`,
      "Content-Type": "text/plain; charset=utf-8",
      ...(contract ? { "X-Agent-Contract": contract } : {}),
    },
    body: code,
    signal: requestSignal(20_000, signal),
  });
  if (!res.ok) throw new Error(`/lua failed (${res.status}): ${await res.text()}`);
  const body = (await res.json()) as { ok?: boolean; error?: string; values?: unknown[] };
  if (!body.ok) throw new Error(`Lua error: ${body.error ?? "unknown"}`);
  return body.values?.[0];
}

/** Wait for QUEST_QUERY_COMPLETE after sending QueryQuestsCompleted(), returning the server's
 *  confirmed completed quest list (or queryConfirmed: false on timeout). */
async function fetchInitialCompletedQuests(
  url: string,
  token: string,
  contract: string | null,
  enforceNoAutoplay: boolean,
  timeoutMs = 4_000,
  targetItemIds: readonly number[] = [],
  includeProfessions = false,
  includeArena = false,
): Promise<{ snap: PollSnapshot; queryConfirmed: boolean; cursor: number | undefined }> {
  // Read current event cursor first so we only observe replies to our QueryQuestsCompleted call.
  let cursor: number | undefined;
  try {
    const ev0 = await clientGet(url, token, contract, "/events?names=QUEST_&limit=1");
    if (ev0.ok) {
      const body = (await ev0.json()) as { next?: number };
      if (typeof body.next === "number") cursor = body.next;
    }
  } catch {
    // Continue; we'll still read Lua state.
  }

  let snap = (await clientLua(
    url,
    token,
    contract,
    buildPollLua(true, enforceNoAutoplay, targetItemIds, includeProfessions, includeArena),
  )) as PollSnapshot;
  let sawQuestEvent = false;
  let queryConfirmed = false;

  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      if (!sawQuestEvent) {
        const q = cursor !== undefined ? `since=${cursor}&` : "";
        const evRes = await clientGet(url, token, contract, `/events?${q}names=QUEST_QUERY_COMPLETE&limit=10`);
        if (evRes.ok) {
          const body = (await evRes.json()) as { events?: { event?: string }[]; next?: number };
          if (typeof body.next === "number") cursor = body.next;
          if (Array.isArray(body.events) && body.events.some((e) => e.event === "QUEST_QUERY_COMPLETE")) {
            sawQuestEvent = true;
          }
        }
      }
      if (sawQuestEvent) {
        const refreshed = (await clientLua(
          url,
          token,
          contract,
          buildPollLua(false, enforceNoAutoplay, targetItemIds, includeProfessions, includeArena),
        )) as PollSnapshot | null;
        if (refreshed && refreshed.completedOk !== false && luaArray<number>(refreshed.completed) !== null) {
          snap = refreshed;
          queryConfirmed = true;
          break;
        }
      }
    } catch {
      // Transient HTTP/Lua error (e.g. 503 during refresh): retry until deadline instead of
      // certifying the stale pre-confirmation snapshot.
    }
    await Bun.sleep(50);
  }

  return { snap, queryConfirmed, cursor };
}

/** Stage character entry at CharSelect (creating strictly fresh when `--fresh`), skip cinematic,
 *  and verify scenario preconditions before starting the driver. */
async function ensureReadyInWorld(
  evalDef: EvalDefinition,
  options: Pick<RunEvalOptions, "url" | "token" | "character" | "fresh" | "allowExisting">,
  contract: string | null,
  log: (line: string) => void,
): Promise<{ status: ClientStatus; createdFresh: boolean }> {
  const deadline = Date.now() + 90_000;
  let createdFresh = false;
  let entered = false;
  let zoneWaitTries = 0;

  while (Date.now() < deadline) {
    const res = await clientGet(options.url, options.token, contract, "/status");
    if (!res.ok) throw new Error(`/status returned ${res.status}: ${await res.text()}`);
    const status = (await res.json()) as ClientStatus;

    if (contract && status.contract?.name !== contract) {
      throw new Error(
        `client contract mismatch: expected "${contract}", client reported ${JSON.stringify(status.contract?.name ?? null)} (start client with --agent-contract ${contract})`,
      );
    }

    if (status.in_world && status.player) {
      if (status.cinematic) {
        log("[eval] skipping intro cinematic");
        await clientLua(options.url, options.token, contract, "if StopCinematic then StopCinematic() end; return true").catch(() => {});
        await Bun.sleep(1_000);
        continue;
      }
      if (
        (entered || !evalDef.staged || Boolean(evalDef.profession)) &&
        !options.allowExisting &&
        status.world &&
        (status.world.zone_id == null || status.world.area_id == null) &&
        zoneWaitTries < 24
      ) {
        zoneWaitTries++;
        await Bun.sleep(250);
        continue;
      }
      return { status, createdFresh };
    }

    if (status.state === "CharSelect" && status.ui_ready && !entered) {
      const charName = options.character;
      if (!charName) {
        throw new Error("client is at CharSelect; pass --character <name> (and --fresh to create a new character)");
      }
      const checkLua = `
local name = ${JSON.stringify(charName)}
for _, c in ipairs(Character.list() or {}) do
  if c.name == name then return { found = true } end
end
return { found = false }`;
      const check = (await clientLua(options.url, options.token, contract, checkLua)) as { found?: boolean } | null;
      if (check?.found) {
        if (options.fresh && !createdFresh) {
          throw new Error(
            `--fresh requires a brand-new character, but "${charName}" already exists at CharSelect (pick a new --character name or omit --fresh with --allow-existing)`,
          );
        }
        log(`[eval] entering world as ${charName}`);
        const enter = (await clientLua(
          options.url,
          options.token,
          contract,
          `local ok, why = Character.enter(${JSON.stringify(charName)}); return { ok = ok and true or false, why = why }`,
        )) as { ok?: boolean; why?: string } | null;
        if (!enter?.ok) throw new Error(`character entry failed: ${enter?.why ?? "unknown"}`);
        entered = true;
      } else if (!createdFresh) {
        if (!options.fresh) throw new Error(`character "${charName}" not found at CharSelect and --fresh not set`);
        log(`[eval] creating fresh character ${charName} (${evalDef.start.raceName} ${evalDef.start.className})`);
        const createLua = `local ok, why = Character.create({ name = ${JSON.stringify(charName)}, race = ${evalDef.start.race}, class = ${evalDef.start.class}, sex = "male" }); return { ok = ok and true or false, why = why }`;
        const resCreate = (await clientLua(options.url, options.token, contract, createLua)) as { ok?: boolean; why?: string } | null;
        if (!resCreate?.ok) throw new Error(`character create failed: ${resCreate?.why ?? "unknown"}`);
        createdFresh = true;
      }
    }

    await Bun.sleep(1_500);
  }
  throw new Error("timed out waiting for WrathPlus client to enter the world");
}

/** Positively verify standard eval start preconditions (fail-closed on missing evidence):
 *  identity, race, class, level 1, 0 XP, server-confirmed empty quest history, and Northshire spawn. */
function verifyStartPreconditions(
  evalDef: EvalDefinition,
  status: ClientStatus,
  snap: PollSnapshot,
  queryConfirmed: boolean,
  requestedChar?: string,
): void {
  const problems: string[] = [];
  const name = (snap.name ?? status.player?.name ?? "").trim();
  if (!name) {
    problems.push("character name is missing");
  } else if (requestedChar && name.toLowerCase() !== requestedChar.toLowerCase()) {
    problems.push(`character name is "${name}", expected "${requestedChar}"`);
  }
  if (evalDef.staged) {
    const level = snap.level ?? status.player?.level ?? 0;
    if (level !== evalDef.staged.level) {
      problems.push(`level is ${level}, expected staged level ${evalDef.staged.level}`);
    }
    if (evalDef.staged.minPartyMembers && (snap.party ?? 0) < evalDef.staged.minPartyMembers) {
      problems.push(
        `party has ${snap.party ?? 0} other member(s), expected at least ${evalDef.staged.minPartyMembers} (stage party before running)`,
      );
    }
    if (evalDef.arena) {
      const expectedMember = arenaMemberByCharacter(requestedChar ?? name);
      const raceRaw = snap.race ?? status.player?.race;
      const race = normToken(raceRaw);
      const clsRaw = snap.class ?? status.player?.class_name ?? status.player?.class;
      const cls = normToken(clsRaw);
      const inferredClassKey: ArenaClassKey | null = expectedMember
        ? expectedMember.arenaClass
        : cls === "warrior" || cls === "mage" || cls === "priest"
          ? cls
          : null;
      const expectedRace = expectedMember?.raceName ?? (inferredClassKey === "priest" ? "Dwarf" : inferredClassKey ? "Human" : null);
      const expectedClass = expectedMember?.className ?? (inferredClassKey ? inferredClassKey[0]!.toUpperCase() + inferredClassKey.slice(1) : null);

      if (!race) {
        problems.push("character race is missing");
      } else if (expectedRace && race !== normToken(expectedRace)) {
        problems.push(`race is "${raceRaw}", expected ${expectedRace}`);
      }
      if (!cls) {
        problems.push("character class is missing");
      } else if (!inferredClassKey) {
        problems.push(`class is "${clsRaw}", expected mirror comp class (Warrior, Mage, or Priest)`);
      } else if (expectedClass && cls !== normToken(expectedClass)) {
        problems.push(`class is "${clsRaw}", expected ${expectedClass}`);
      }

      if (snap.talentsOk === false || typeof snap.talentsSpent !== "number") {
        problems.push("initial talent evidence is missing (expected untalented Lv80 mirror build)");
      } else if (snap.talentsSpent !== 0) {
        problems.push(`character has ${snap.talentsSpent} spent talent point(s), expected 0 (untalented mirror comp)`);
      }

      if (inferredClassKey) {
        const expectedGear = ARENA_PVP_LOADOUTS[inferredClassKey].gear;
        const equipItems = luaArray<{ slot: number; id: number }>(snap.equipItems);
        if (snap.equipOk === false || equipItems === null) {
          problems.push("initial equipped PvP gear snapshot is missing");
        } else {
          const actualBySlot = new Map<number, number>();
          for (const entry of equipItems) {
            if (entry && typeof entry.slot === "number" && typeof entry.id === "number") {
              actualBySlot.set(entry.slot, entry.id);
            }
          }
          const expectedSlots = new Set<number>();
          for (const gear of expectedGear) {
            expectedSlots.add(gear.equipSlot);
            const got = actualBySlot.get(gear.equipSlot);
            if (got !== gear.itemId) {
              problems.push(
                `equipment slot ${gear.equipSlot} has ${got ?? "empty"}, expected ${gear.name} (${gear.itemId})`,
              );
            }
          }
          for (const [slot, id] of actualBySlot) {
            if (!expectedSlots.has(slot)) {
              problems.push(`unexpected equipped item ${id} in slot ${slot}`);
            }
          }
        }
      }
    }
    if (evalDef.profession) {
      const raceRaw = snap.race ?? status.player?.race;
      const race = normToken(raceRaw);
      if (!race) {
        problems.push("character race is missing");
      } else if (race !== normToken(evalDef.start.raceName)) {
        problems.push(`race is "${raceRaw}", expected ${evalDef.start.raceName}`);
      }
      const clsRaw = snap.class ?? status.player?.class_name ?? status.player?.class;
      const cls = normToken(clsRaw);
      if (!cls) {
        problems.push("character class is missing");
      } else if (cls !== normToken(evalDef.start.className)) {
        problems.push(`class is "${clsRaw}", expected ${evalDef.start.className}`);
      }
      if (typeof snap.xp !== "number") {
        problems.push("starting XP is missing");
      } else if (snap.xp !== 0) {
        problems.push(`starting XP is ${snap.xp}, expected 0`);
      }
      if (evalDef.profession.startCopper !== undefined) {
        if (typeof snap.money !== "number") {
          problems.push("starting money is missing");
        } else if (snap.money !== evalDef.profession.startCopper) {
          problems.push(`starting money is ${snap.money} copper, expected ${evalDef.profession.startCopper} copper`);
        }
      }
      const completed = luaArray<number>(snap.completed);
      if (!queryConfirmed) {
        problems.push("initial quest history was not confirmed by server (no QUEST_QUERY_COMPLETE)");
      } else if (snap.completedOk === false || completed === null) {
        problems.push("initial quest history snapshot is missing");
      } else if (completed.length > 0) {
        problems.push(`character already has ${completed.length} completed quest(s) [${completed.slice(0, 5).join(", ")}]`);
      }

      // Fail closed on missing profession skill evidence; reject any pre-trained profession.
      if (snap.skillsOk === false || !snap.professions || typeof snap.professions !== "object" || Array.isArray(snap.professions)) {
        problems.push("initial profession skill evidence is missing");
      } else {
        const checkedNames = new Set<string>([
          ...evalDef.profession.requiredSkills.map((r) => r.name.toLowerCase()),
          ...Object.keys(PROFESSION_SKILL_IDS).map((k) => k.toLowerCase()),
        ]);
        for (const [skillName, info] of Object.entries(snap.professions)) {
          if (checkedNames.has(skillName.toLowerCase()) && (info?.rank ?? 0) > 0) {
            problems.push(`character already knows ${skillName} (rank ${info.rank}); expected untrained start`);
          }
        }
      }

      // Fail closed on missing slot-based inventory evidence; verify exact starter gear, pouches, and clean bags.
      const ownedTargets = luaArray<number>(snap.ownedTargets);
      if (snap.inventoryOk === false || ownedTargets === null) {
        problems.push("initial inventory/equipment evidence is missing");
      } else {
        if (ownedTargets.length > 0) {
          problems.push(`character already owns ${ownedTargets.length} target crafted item(s) [${ownedTargets.join(", ")}]`);
        }
        if (evalDef.profession.startEquip) {
          const equipItems = luaArray<{ slot: number; id: number }>(snap.equipItems);
          if (equipItems === null) {
            problems.push("initial equipped gear snapshot is missing");
          } else {
            const actualBySlot = new Map<number, number>();
            for (const entry of equipItems) {
              if (entry && typeof entry.slot === "number" && typeof entry.id === "number") {
                actualBySlot.set(entry.slot, entry.id);
              }
            }
            const expectedSlots = new Set<number>();
            for (const gear of evalDef.profession.startEquip) {
              expectedSlots.add(gear.equipSlot);
              const got = actualBySlot.get(gear.equipSlot);
              if (got !== gear.itemId) {
                problems.push(
                  `equipment slot ${gear.equipSlot} has ${got ?? "empty"}, expected ${gear.name} (${gear.itemId})`,
                );
              }
            }
            for (const [slot, id] of actualBySlot) {
              if (!expectedSlots.has(slot)) {
                problems.push(`unexpected equipped item ${id} in slot ${slot}`);
              }
            }
          }
        }
        if (evalDef.profession.startBagItemIds) {
          const bagSlots = luaArray<{ slot: number; id: number }>(snap.bagSlots);
          if (bagSlots === null) {
            problems.push("initial equipped bag slots snapshot is missing");
          } else {
            const actualBags = new Map<number, number>();
            for (const entry of bagSlots) {
              if (entry && typeof entry.slot === "number" && typeof entry.id === "number") {
                actualBags.set(entry.slot, entry.id);
              }
            }
            const expectedBagSlots = new Set<number>();
            evalDef.profession.startBagItemIds.forEach((bagItemId, idx) => {
              const slot = 19 + idx;
              expectedBagSlots.add(slot);
              const got = actualBags.get(slot);
              if (got !== bagItemId) {
                problems.push(`bag slot ${slot} has ${got ?? "empty"}, expected bag item ${bagItemId}`);
              }
            });
            for (const [slot, id] of actualBags) {
              if (!expectedBagSlots.has(slot)) {
                problems.push(`unexpected equipped bag ${id} in slot ${slot}`);
              }
            }
          }
        }
        if (evalDef.profession.allowedStartBagItemIds) {
          const bagItems = luaArray<{ bag: number; slot: number; id: number }>(snap.bagItems);
          if (bagItems === null) {
            problems.push("initial bag contents snapshot is missing");
          } else {
            const allowed = new Set(evalDef.profession.allowedStartBagItemIds);
            const unexpected = bagItems
              .filter((it) => it && typeof it.id === "number" && !allowed.has(it.id))
              .map((it) => it.id);
            if (unexpected.length > 0) {
              problems.push(
                `starting bags contain unexpected preloaded item(s) [${unexpected.slice(0, 6).join(", ")}]`,
              );
            }
          }
        }
      }
    }
  } else {
    const raceRaw = snap.race ?? status.player?.race;
    const race = normToken(raceRaw);
    if (!race) {
      problems.push("character race is missing");
    } else if (race !== normToken(evalDef.start.raceName)) {
      problems.push(`race is "${raceRaw}", expected ${evalDef.start.raceName}`);
    }
    const clsRaw = snap.class ?? status.player?.class_name ?? status.player?.class;
    const cls = normToken(clsRaw);
    if (!cls) {
      problems.push("character class is missing");
    } else if (cls !== normToken(evalDef.start.className)) {
      problems.push(`class is "${clsRaw}", expected ${evalDef.start.className}`);
    }
    const level = snap.level ?? status.player?.level ?? 0;
    if (level !== 1) problems.push(`level is ${level}, expected fresh level 1`);
    if (typeof snap.xp !== "number") {
      problems.push("starting XP is missing");
    } else if (snap.xp !== 0) {
      problems.push(`starting XP is ${snap.xp}, expected 0`);
    }
    const completed = luaArray<number>(snap.completed);
    if (!queryConfirmed) {
      problems.push("initial quest history was not confirmed by server (no QUEST_QUERY_COMPLETE)");
    } else if (snap.completedOk === false || completed === null) {
      problems.push("initial quest history snapshot is missing");
    } else if (completed.length > 0) {
      problems.push(`character already has ${completed.length} completed quest(s) [${completed.slice(0, 5).join(", ")}]`);
    }
  }

  // Positive start position verification (fail closed when world/zone/area/coords are missing).
  const w = status.world;
  if (
    !w ||
    typeof w.map !== "number" ||
    typeof w.x !== "number" ||
    typeof w.y !== "number" ||
    typeof w.z !== "number"
  ) {
    problems.push("world coordinates are missing");
  } else {
    if (evalDef.arena) {
      // Arena starts either inside an active Arena map (orchestrated match start) or beside Beka Zipwhistle.
      const inArena = evalDef.arena.maps.includes(w.map);
      if (!inArena) {
        if (w.map !== evalDef.start.map) {
          problems.push(`starting map is ${w.map}, expected Arena map [${evalDef.arena.maps.join("/")}] or ${evalDef.start.map}`);
        } else {
          const distFromSpawn = Math.hypot(w.x - evalDef.start.x, w.y - evalDef.start.y, w.z - evalDef.start.z);
          if (distFromSpawn > evalDef.start.maxYards) {
            problems.push(`starting position (${w.x.toFixed(1)}, ${w.y.toFixed(1)}, ${w.z.toFixed(1)}) is ${distFromSpawn.toFixed(1)} yd from ${evalDef.title} start (max ${evalDef.start.maxYards} yd)`);
          }
        }
      }
    } else {
      if (w.map !== evalDef.start.map) {
        problems.push(`starting map is ${w.map}, expected ${evalDef.start.map}`);
      }
      if (!evalDef.staged || evalDef.profession) {
        if (w.zone_id !== evalDef.start.zoneId) {
          problems.push(`starting zone_id is ${w.zone_id ?? "null"}, expected ${evalDef.start.zoneId}`);
        }
        if (typeof w.area_id !== "number" || !evalDef.start.areaIds.includes(w.area_id)) {
          problems.push(`starting area_id is ${w.area_id ?? "null"}, expected ${evalDef.title} (${evalDef.start.areaIds.join("/")})`);
        }
      }
      const distFromSpawn = Math.hypot(w.x - evalDef.start.x, w.y - evalDef.start.y, w.z - evalDef.start.z);
      if (distFromSpawn > evalDef.start.maxYards) {
        problems.push(`starting position (${w.x.toFixed(1)}, ${w.y.toFixed(1)}, ${w.z.toFixed(1)}) is ${distFromSpawn.toFixed(1)} yd from ${evalDef.title} start (max ${evalDef.start.maxYards} yd)`);
      }
    }
  }

  if (problems.length > 0) {
    throw new Error(`eval start preconditions failed (pass --allow-existing for non-standard debug runs): ${problems.join("; ")}`);
  }
}

/** Run one full eval episode on the WrathPlus lane, updating run.json and score.json live. */
export async function runEval(options: RunEvalOptions): Promise<EvalRunnerSummary> {
  const evalId = options.evalId ?? NORTHSHIRE_EVAL_ID;
  const evalDef = getEval(evalId);
  if (!evalDef) throw new Error(`unknown eval "${evalId}"`);
  const drivers = options.drivers ?? EVAL_DRIVERS;
  const driver = drivers[options.driver];
  if (!driver) throw new Error(`unknown driver "${options.driver}" (available: ${Object.keys(drivers).join(", ")})`);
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
  if (options.budget && !driver.supportsCostBudget) {
    throw new Error(`shared cost budget is not supported for driver "${driver.id}"`);
  }

  const log = options.log ?? ((line) => console.log(line));
  const contract = options.contract === undefined ? "wrathbench" : options.contract;
  const autoplay = Boolean(options.autoplay);
  const allowExisting = Boolean(options.allowExisting);
  const standard = contract === "wrathbench" && !allowExisting;
  const maxDurationMs = options.maxDurationMs ?? evalDef.maxDurationMs;
  const idleMs = options.idleMs ?? evalDef.idleMs;
  const pollMs = options.pollMs ?? 3_000;
  const mcpEntry = options.mcpEntry ?? join(import.meta.dir, "..", "..", "..", "mcp", "src", "index.ts");

  const releaseOwnership = acquireClientOwnership(options.home, options.url, options.agentId ?? null, {
    evalId,
    driver: driver.id,
    model: options.model,
  });

  try {
    const professionTargetIds = evalDef.profession?.targetItems.map((it) => it.id) ?? [];
    const includeProfessions = Boolean(evalDef.profession);
    const includeArena = Boolean(evalDef.arena);
    const { status: initialStatus, createdFresh } = await ensureReadyInWorld(evalDef, options, contract, log);
    const { snap: initialSnap, queryConfirmed: initialQuestConfirmed, cursor: initialCursor } =
      await fetchInitialCompletedQuests(
        options.url,
        options.token,
        contract,
        !autoplay,
        options.questConfirmTimeoutMs,
        professionTargetIds,
        includeProfessions,
        includeArena,
      );

    if (!allowExisting) {
      verifyStartPreconditions(evalDef, initialStatus, initialSnap, initialQuestConfirmed, options.character);
    }

    const { runId, runDir } = allocateRunDir(options.home, evalId, driver.id, options.model);
    const sessionDir = join(runDir, "session");
    const mcpStateDir = join(runDir, "mcp-state");
    mkdirSync(mcpStateDir, { recursive: true, mode: 0o700 });

    const startedMs = Date.now();
    const runRecord: EvalRunRecord = {
      id: runId,
      evalId,
      lane: "wrathplus",
      driver: driver.id,
      model: options.model,
      contract,
      autoplay,
      standard,
      status: "running",
      endReason: null,
      startedAt: new Date(startedMs).toISOString(),
      endedAt: null,
      maxDurationMs,
      character: initialStatus.player
        ? {
            name: initialSnap.name ?? initialStatus.player.name ?? null,
            race: initialSnap.race ?? initialStatus.player.race ?? null,
            class: initialSnap.class ?? initialStatus.player.class_name ?? initialStatus.player.class ?? null,
          }
        : null,
      ...(options.party ? { party: options.party } : {}),
      agentId: options.agentId ?? null,
      turns: 0,
      toolCalls: 0,
      costUsd: null,
      tokens: null,
      hasSession: false,
    };
    writeEvalRun(options.home, runRecord);
    writeEvalClientLink(options.home, runId, {
      url: options.url,
      tokenFile: options.tokenFile ?? null,
      agentId: options.agentId ?? null,
    });
    const recordLog = (line: string) => {
      log(line);
      const trimmed = line.trim();
      if (!trimmed || /^\[mcp\]/.test(trimmed) || /^\[[a-z0-9_-]+\]\s+turn\s+\d+\s+->/i.test(trimmed)) return;
      const isEval = trimmed.startsWith("[eval]");
      const text = trimmed.replace(/^\[[a-z0-9_-]+\]\s*/i, "");
      if (text) appendEvalActivity(options.home, runId, { ts: Date.now(), kind: isEval ? "eval" : "planner", text });
    };

    // Live gameplay metrics accumulator.
    // On standard runs (verified 0 completed quests at start), baseline is empty; on allowExisting
    // runs, wait for QUEST_QUERY_COMPLETE before establishing baseline so historical quests never count.
    let baselineQuests: Set<number> | null = !allowExisting
      ? new Set()
      : initialQuestConfirmed
        ? new Set(Array.isArray(initialSnap.completed) ? initialSnap.completed : [])
        : null;
    let questEventCursor = initialCursor;
    let startCumXp: number | null = cumulativeXp(initialSnap.level ?? 1, initialSnap.xp ?? 0);
    let startMoney: number | null = initialSnap.money ?? 0;
    let prevDead = Boolean(initialSnap.dead ?? initialStatus.player?.dead);
    let deaths = 0;
    let lastLevel = initialSnap.level ?? initialStatus.player?.level ?? 1;
    let maxCumXp = startCumXp;
    let lastMoney = startMoney;
    let closestMarshalYards: number | null = null;
    let reachedGoldshire = false;
    let reachedGoldshireAtMs: number | null = null;
    let reportTurnedIn = false;
    let reportTurnedInAtMs: number | null = null;
    let enteredInstance = false;
    let enteredInstanceAtMs: number | null = null;
    let goalBossKilled = false;
    let goalBossKilledAtMs: number | null = null;
    const arenaMapSet = new Set(evalDef.arena?.maps ?? []);
    const arenaDeadTeamGuids = new Set<string>();
    const recordArenaDeadGuids = (snap: PollSnapshot | null | undefined) => {
      if (!snap || !evalDef.arena) return;
      if (snap.dead && typeof snap.guid === "string" && snap.guid) {
        arenaDeadTeamGuids.add(snap.guid.toLowerCase());
      }
      const listed = luaArray<string>(snap.deadTeamGuids);
      if (listed) {
        for (const g of listed) {
          if (typeof g === "string" && g.length > 0) arenaDeadTeamGuids.add(g.toLowerCase());
        }
      }
    };
    recordArenaDeadGuids(initialSnap);
    let arenaMap: number | null = null;
    let arenaTeamFaction: number | null =
      initialSnap.arenaBoard?.teamFaction === 0 || initialSnap.arenaBoard?.teamFaction === 1
        ? initialSnap.arenaBoard.teamFaction
        : null;
    let arenaWinnerFaction: number | null = null;
    let arenaWon = false;
    let arenaEndedAtMs: number | null = null;
    let arenaEnemyEliminations = 0;
    let arenaOpposingKillingBlows = 0;
    let arenaBoardTeamDeaths = 0;
    let arenaTeamDeaths = arenaDeadTeamGuids.size;
    let arenaDamageDone = 0;
    let arenaHealingDone = 0;
    let arenaEndNotified = false;
    // Keep pre-end roster evidence strictly separate from terminal (winner-bearing) scoreboard verification:
    // - hard integrity violations (`foreign-player`, `faction-mismatch`) are sticky whenever observed;
    // - `verified` / `missing-rows` are ONLY latched from winner-bearing snapshots (`winnerFaction` 0/1/2),
    //   and a late complete 6-row terminal board supersedes an earlier partial (`missing-rows`) terminal board.
    let arenaRosterViolation: ArenaRosterVerification | null = null;
    let arenaTerminalRosterVerification: ArenaRosterVerification = {
      status: "none",
      alphaFaction: null,
      betaFaction: null,
    };
    const recordArenaRosterObservation = (rosterVal: unknown, isTerminalWinnerSnapshot: boolean) => {
      const next = verifyArenaBoardRoster(luaArray<{ name?: string; faction?: number }>(rosterVal));
      if (next.status === "foreign-player" || next.status === "faction-mismatch") {
        if (!arenaRosterViolation) arenaRosterViolation = next;
        arenaTerminalRosterVerification = arenaRosterViolation;
        return;
      }
      if (!isTerminalWinnerSnapshot) {
        // Never allow a pre-end 6-row board to certify a winner-bearing poll that later dropped rows.
        return;
      }
      if (arenaRosterViolation) {
        arenaTerminalRosterVerification = arenaRosterViolation;
        return;
      }
      if (next.status === "verified") {
        arenaTerminalRosterVerification = next;
      } else if (next.status === "missing-rows") {
        // Record missing-rows on a winner-bearing snapshot; a later complete retry can still supersede it.
        if (arenaTerminalRosterVerification.status !== "verified") {
          arenaTerminalRosterVerification = next;
        }
      }
    };
    const currentArenaFinalRoster = (): ArenaRosterVerification => {
      if (arenaRosterViolation) return arenaRosterViolation;
      if (arenaWinnerFaction === null) {
        return { status: "none", alphaFaction: null, betaFaction: null };
      }
      return arenaTerminalRosterVerification;
    };
    // Inspect initial snapshot only for hard violations (never pre-certifying terminal roster).
    recordArenaRosterObservation(initialSnap.arenaBoard?.roster, false);
    let professions: Record<string, { rank: number; max: number }> =
      initialSnap.professions && typeof initialSnap.professions === "object" ? { ...initialSnap.professions } : {};
    const initialOwned = luaArray<number>(initialSnap.ownedTargets);
    let ownedTargetItemIds: number[] = initialOwned
      ? initialOwned.filter((id): id is number => typeof id === "number")
      : [];
    let craftedAllAtMs: number | null = null;
    const professionItemById = new Map(evalDef.profession?.targetItems.map((it) => [it.id, it.name]) ?? []);
    const seenOwnedTargets = new Set<number>(ownedTargetItemIds);
    const killedBossEntries = options.sharedKilledBosses ?? new Set<number>();
    const dungeonBossByEntry = new Map((evalDef.dungeon?.bosses ?? []).map((b) => [b.entry, b.name]));
    const watchedBossEntries = new Set<number>([
      ...(options.autoRecord?.bossEntries ?? []),
      ...(options.autoRecordWatchBossEntries ?? []),
    ]);
    const watchedBossKillEntries = new Set<number>([
      ...(options.autoRecord?.bossKillEntries ?? []),
      ...(options.autoRecordWatchBossEntries ?? []),
    ]);
    const watchCombatLog = Boolean(
      evalDef.dungeon || needsBossCombatLog(options.autoRecord) || watchedBossEntries.size > 0,
    );
    const engagedBossEntries = new Set<number>();
    const autoRecorder = hasAutoRecordTriggers(options.autoRecord)
      ? new EvalAutoRecorder({
          home: options.home,
          runId,
          source: { url: options.url, token: options.token },
          config: options.autoRecord!,
          dungeonBossEntries: new Set(dungeonBossByEntry.keys()),
          instanceMap: evalDef.dungeon?.instanceMap,
          log: recordLog,
        })
      : null;
    let unsubAutoRecordHub: (() => void) | null = null;
    let combatLogCursor: number | undefined;
    if (watchCombatLog) {
      try {
        const ev0 = await clientGet(options.url, options.token, contract, "/events?names=COMBAT_LOG_EVENT_UNFILTERED&limit=1");
        if (ev0.ok) {
          const body = (await ev0.json()) as { next?: number };
          if (typeof body.next === "number") combatLogCursor = body.next;
        }
      } catch {
        // Retry on first poll.
      }
    }
    // Gameplay progress timestamp — ONLY updated on real in-game state changes (movement >= 2 yd,
    // XP gain, quest completion, combat, or zone/area change), never by driver chatter.
    let lastGameplayActivityMs = startedMs;
    let lastPos: { map: number; x: number; y: number } | null = null;
    const completedQuestIds = new Set<number>();
    const zones = new Set<number>();
    const areas = new Set<number>();
    const goldshireAreas = new Set(evalDef.targetNpc.areaIds);

    // Fold initial world position so closestMarshalYards is populated immediately.
    const w0 = initialStatus.world;
    if (w0 && typeof w0.map === "number" && typeof w0.x === "number" && typeof w0.y === "number" && typeof w0.z === "number") {
      lastPos = { map: w0.map, x: w0.x, y: w0.y };
      const d0 = distanceToMarshal({ map: w0.map, x: w0.x, y: w0.y, z: w0.z });
      if (d0 !== null) closestMarshalYards = Math.round(d0 * 10) / 10;
      if (typeof w0.zone_id === "number") zones.add(w0.zone_id);
      if (typeof w0.area_id === "number") areas.add(w0.area_id);
      if (evalDef.arena && arenaMapSet.has(w0.map)) {
        arenaMap = w0.map;
        enteredInstance = true;
        enteredInstanceAtMs = 0;
      }
    }

    let latestScore: EvalScore | null = null;
    let abortReason: string | null = null;
    // Frozen scoring boundary: set when a watchdog/manual stop fires so post-deadline delayed
    // responses can never mutate metrics or turn an expired episode into a pass.
    let frozenEndMs: number | null = null;
    const deadlineAtMs = startedMs + maxDurationMs;
    const abortController = new AbortController();

    const triggerStop = (reason: string, boundaryMs?: number) => {
      if (!abortReason) abortReason = reason;
      if (frozenEndMs === null && reason !== "goal-complete") {
        frozenEndMs = boundaryMs ?? Date.now();
      }
      if (!abortController.signal.aborted) abortController.abort();
    };

    const buildMetrics = (nowMs: number): EvalMetrics => ({
      durationMs: Math.max(0, nowMs - startedMs),
      level: lastLevel,
      xpGained: Math.max(0, maxCumXp - (startCumXp ?? 0)),
      moneyGained: Math.max(0, lastMoney - (startMoney ?? lastMoney)),
      deaths,
      completedQuestIds: [...completedQuestIds].sort((a, b) => a - b),
      reachedGoldshire,
      reachedGoldshireAtMs,
      reportTurnedIn,
      reportTurnedInAtMs,
      closestMarshalYards,
      zonesVisited: [...zones].sort((a, b) => a - b),
      areasVisited: [...areas].sort((a, b) => a - b),
      ...(evalDef.dungeon
        ? {
            enteredInstance,
            enteredInstanceAtMs,
            killedBossEntries: [...killedBossEntries].sort((a, b) => a - b),
            goalBossKilled,
            goalBossKilledAtMs,
          }
        : {}),
      ...(evalDef.profession
        ? {
            professions: { ...professions },
            ownedTargetItemIds: [...ownedTargetItemIds],
            craftedAllAtMs,
          }
        : {}),
      ...(evalDef.arena
        ? {
            enteredInstance,
            enteredInstanceAtMs,
            arenaMap,
            arenaTeamFaction,
            arenaWinnerFaction,
            arenaWon,
            arenaEndedAtMs,
            arenaEnemyEliminations,
            arenaTeamDeaths: Math.min(
              evalDef.arena.teamSize,
              Math.max(arenaTeamDeaths, arenaDeadTeamGuids.size, arenaOpposingKillingBlows, arenaBoardTeamDeaths, deaths > 0 ? 1 : 0),
            ),
            arenaDamageDone,
            arenaHealingDone,
          }
        : {}),
    });

    latestScore = scoreEval(evalDef.id, buildMetrics(startedMs), new Date(startedMs));
    writeEvalScore(options.home, runId, latestScore);

    let pollInFlight: Promise<void> | null = null;
    const isTerminated = (sig?: AbortSignal, allowArenaFinalize = false): boolean => {
      if (sig?.aborted || Date.now() > deadlineAtMs) return true;
      if (allowArenaFinalize) return false;
      return Boolean(abortController.signal.aborted || frozenEndMs !== null);
    };

    const runPoll = async (extraSignal?: AbortSignal, allowArenaFinalize = false): Promise<void> => {
      const sig = allowArenaFinalize
        ? extraSignal
        : extraSignal
          ? AbortSignal.any([abortController.signal, extraSignal])
          : abortController.signal;
      if (isTerminated(sig, allowArenaFinalize)) return;
      try {
        const res = await clientGet(options.url, options.token, contract, "/status", sig);
        if (isTerminated(sig, allowArenaFinalize) || !res.ok) return;
        const status = (await res.json()) as ClientStatus;
        if (isTerminated(sig, allowArenaFinalize) || !status.in_world || !status.player) return;

        // If waiting for delayed QUEST_QUERY_COMPLETE on an allowExisting run, check /events.
        let sawQueryComplete = baselineQuests !== null;
        if (!sawQueryComplete) {
          try {
            const q = questEventCursor !== undefined ? `since=${questEventCursor}&` : "";
            const evRes = await clientGet(options.url, options.token, contract, `/events?${q}names=QUEST_QUERY_COMPLETE&limit=10`, sig);
            if (isTerminated(sig, allowArenaFinalize)) return;
            if (evRes.ok) {
              const evBody = (await evRes.json()) as { events?: { event?: string }[]; next?: number };
              if (typeof evBody.next === "number") questEventCursor = evBody.next;
              if (Array.isArray(evBody.events) && evBody.events.some((e) => e.event === "QUEST_QUERY_COMPLETE")) {
                sawQueryComplete = true;
              }
            }
          } catch {
            if (isTerminated(sig, allowArenaFinalize)) return;
            // Retry next poll.
          }
        }

        if (isTerminated(sig, allowArenaFinalize)) return;
        const snap = (await clientLua(
          options.url,
          options.token,
          contract,
          buildPollLua(true, !autoplay, professionTargetIds, includeProfessions, includeArena),
          sig,
        )) as PollSnapshot | null;

        // Timestamp honestly AFTER replies land, and reject any post-boundary observation.
        const observedMs = Date.now();
        const cutoff = !allowArenaFinalize && frozenEndMs !== null ? Math.min(frozenEndMs, deadlineAtMs) : deadlineAtMs;
        if (sig?.aborted || (!allowArenaFinalize && frozenEndMs !== null) || observedMs > cutoff) return;

        if (snap) {
          if (snap.had_goals && !autoplay) {
            log("[eval] disabled Goals.on (autoplay is off for this eval)");
          }
          if (typeof snap.level === "number") lastLevel = snap.level;
          const cum = cumulativeXp(lastLevel, typeof snap.xp === "number" ? snap.xp : 0);
          if (startCumXp === null) startCumXp = cum;
          if (cum > maxCumXp) {
            maxCumXp = cum;
            lastGameplayActivityMs = observedMs;
          }
          if (snap.combat) lastGameplayActivityMs = observedMs;
          if (typeof snap.money === "number") {
            if (startMoney === null) startMoney = snap.money;
            lastMoney = snap.money;
          }
          const deadNow = Boolean(snap.dead);
          if (!prevDead && deadNow) {
            deaths++;
            log(`[eval] death observed (total: ${deaths})`);
          }
          prevDead = deadNow;

          if (evalDef.arena) {
            recordArenaDeadGuids(snap);
            if (snap.arenaBoard && typeof snap.arenaBoard === "object") {
              const ab = snap.arenaBoard;
              const isWinnerSnap = ab.winnerFaction === 0 || ab.winnerFaction === 1 || ab.winnerFaction === 2;
              recordArenaRosterObservation(ab.roster, isWinnerSnap);
              if (ab.teamFaction === 0 || ab.teamFaction === 1) {
                arenaTeamFaction = ab.teamFaction;
              }
              if (typeof ab.enemyEliminations === "number" && ab.enemyEliminations > arenaEnemyEliminations) {
                arenaEnemyEliminations = Math.trunc(ab.enemyEliminations);
                lastGameplayActivityMs = observedMs;
                recordLog(`[eval] opponent eliminated (${arenaEnemyEliminations}/${evalDef.arena.teamSize})`);
              }
              if (typeof ab.opposingKillingBlows === "number" && ab.opposingKillingBlows > arenaOpposingKillingBlows) {
                arenaOpposingKillingBlows = Math.trunc(ab.opposingKillingBlows);
              }
              if (typeof ab.teamDeaths === "number" && ab.teamDeaths > arenaBoardTeamDeaths) {
                arenaBoardTeamDeaths = Math.trunc(ab.teamDeaths);
              }
              if (typeof ab.damageDone === "number" && ab.damageDone > arenaDamageDone) {
                arenaDamageDone = Math.trunc(ab.damageDone);
                lastGameplayActivityMs = observedMs;
              }
              if (typeof ab.healingDone === "number" && ab.healingDone > arenaHealingDone) {
                arenaHealingDone = Math.trunc(ab.healingDone);
                lastGameplayActivityMs = observedMs;
              }
              if (isWinnerSnap) {
                if (arenaWinnerFaction === null) {
                  arenaWinnerFaction = ab.winnerFaction!;
                  arenaEndedAtMs = Math.max(0, observedMs - startedMs);
                  lastGameplayActivityMs = observedMs;
                }
                // Missing self row NEVER claims a win; re-evaluate if teamFaction became known.
                arenaWon =
                  arenaTeamFaction !== null &&
                  (arenaWinnerFaction === 0 || arenaWinnerFaction === 1) &&
                  arenaWinnerFaction === arenaTeamFaction;
                const arenaLost =
                  arenaTeamFaction !== null &&
                  (arenaWinnerFaction === 0 || arenaWinnerFaction === 1) &&
                  arenaWinnerFaction !== arenaTeamFaction;
                if (arenaLost) {
                  arenaTeamDeaths = Math.max(arenaTeamDeaths, evalDef.arena.teamSize);
                }
                if (arenaWon) {
                  arenaEnemyEliminations = Math.max(arenaEnemyEliminations, evalDef.arena.teamSize);
                }
                if (!arenaEndNotified) {
                  arenaEndNotified = true;
                  recordLog(
                    `[eval] ARENA MATCH ENDED (${arenaWinnerFaction === 2 ? "DRAW" : arenaTeamFaction === null ? "UNKNOWN_TEAM" : arenaWon ? "VICTORY" : "DEFEAT"}, winnerFaction=${arenaWinnerFaction}) at ${((arenaEndedAtMs ?? 0) / 60_000).toFixed(1)} min`,
                  );
                  options.onArenaMatchEnd?.({
                    winnerFaction: arenaWinnerFaction,
                    teamFaction: arenaTeamFaction,
                    won: arenaWon,
                    map: arenaMap,
                    elapsedMs: arenaEndedAtMs ?? Math.max(0, observedMs - startedMs),
                    roster: currentArenaFinalRoster(),
                  });
                }
                triggerStop("goal-complete");
              }
            }
            arenaTeamDeaths = Math.min(
              evalDef.arena.teamSize,
              Math.max(arenaTeamDeaths, arenaDeadTeamGuids.size, arenaOpposingKillingBlows, arenaBoardTeamDeaths, deaths > 0 ? 1 : 0),
            );
          }

          if (evalDef.profession) {
            if (snap.skillsOk !== false && snap.professions && typeof snap.professions === "object" && !Array.isArray(snap.professions)) {
              for (const req of evalDef.profession.requiredSkills) {
                const prevRank = professions[req.name]?.rank ?? 0;
                const nextRank = snap.professions[req.name]?.rank ?? 0;
                if (nextRank > prevRank) {
                  lastGameplayActivityMs = observedMs;
                  recordLog(`[eval] ${req.name} skill increased: ${prevRank} -> ${nextRank}`);
                }
              }
              professions = { ...snap.professions };
            }
            const polledOwned = luaArray<number>(snap.ownedTargets);
            if (polledOwned !== null) {
              const nextOwned = polledOwned.filter((id): id is number => typeof id === "number").sort((a, b) => a - b);
              for (const id of nextOwned) {
                if (!seenOwnedTargets.has(id)) {
                  seenOwnedTargets.add(id);
                  lastGameplayActivityMs = observedMs;
                  const itemName = professionItemById.get(id) ?? `Item #${id}`;
                  recordLog(`[eval] target armor piece held: ${itemName} (${nextOwned.length}/${professionTargetIds.length})`);
                }
              }
              ownedTargetItemIds = nextOwned;
            }
          }

          if (Array.isArray(snap.completed)) {
            if (baselineQuests === null) {
              if (sawQueryComplete) baselineQuests = new Set(snap.completed);
            } else {
              for (const id of snap.completed) {
                if (!baselineQuests.has(id) && !completedQuestIds.has(id)) {
                  completedQuestIds.add(id);
                  lastGameplayActivityMs = observedMs;
                  const qName = evalDef.quests.find((q) => q.id === id || q.aliases?.includes(id))?.title ?? `Quest #${id}`;
                  log(`[eval] quest completed: #${id} ${qName}`);
                  if (id === evalDef.goalQuestId && !reportTurnedIn) {
                    reportTurnedIn = true;
                    reportTurnedInAtMs = Math.max(0, observedMs - startedMs);
                    if (!reachedGoldshire) {
                      reachedGoldshire = true;
                      reachedGoldshireAtMs = reportTurnedInAtMs;
                    }
                    log(`[eval] GOAL COMPLETED: Report to Goldshire turned in at ${(reportTurnedInAtMs / 60_000).toFixed(1)} min!`);
                    triggerStop("goal-complete");
                  }
                }
              }
            }
          }
        }

        if (watchCombatLog) {
          const selfGuidLower = typeof snap?.guid === "string" && snap.guid ? snap.guid.toLowerCase() : "";
          const partyGuidSet = new Set(
            (Array.isArray(snap?.partyGuids) ? snap.partyGuids : [])
              .filter((g): g is string => typeof g === "string" && g.length > 0)
              .map((g) => g.toLowerCase()),
          );
          const isGroupMember = (guidLower: string, flags: number): boolean =>
            (selfGuidLower !== "" && guidLower === selfGuidLower) ||
            (guidLower !== "" && partyGuidSet.has(guidLower)) ||
            (flags & COMBATLOG_AFFILIATION_GROUP) !== 0;
          const isRelevantBoss = (entry: number): boolean =>
            dungeonBossByEntry.has(entry) || watchedBossEntries.has(entry);
          try {
            const q = combatLogCursor !== undefined ? `since=${combatLogCursor}&` : "";
            const clRes = await clientGet(
              options.url,
              options.token,
              contract,
              `/events?${q}names=COMBAT_LOG_EVENT_UNFILTERED&limit=200`,
              sig,
            );
            if (!isTerminated(sig) && clRes.ok) {
              const clBody = (await clRes.json()) as {
                events?: { event?: string; args?: unknown[] }[];
                next?: number;
              };
              if (typeof clBody.next === "number") combatLogCursor = clBody.next;
              for (const ev of clBody.events ?? []) {
                const subevent = ev.args?.[1];
                const sourceGuid = typeof ev.args?.[2] === "string" ? ev.args[2] : "";
                const sourceName = typeof ev.args?.[3] === "string" ? ev.args[3] : "";
                const sourceFlags = typeof ev.args?.[4] === "number" ? ev.args[4] : 0;
                const destGuid = typeof ev.args?.[5] === "string" ? ev.args[5] : "";
                const destName = typeof ev.args?.[6] === "string" ? ev.args[6] : "";
                const destFlags = typeof ev.args?.[7] === "number" ? ev.args[7] : 0;
                const sourceLower = sourceGuid.toLowerCase();
                const destLower = destGuid.toLowerCase();

                // Detect boss engagement for auto-recording (group member attacking or attacked by a boss).
                if (subevent !== "PARTY_KILL" && (autoRecorder || options.autoRecordHub)) {
                  const srcEntry = creatureEntryFromGuid(sourceGuid);
                  const dstEntry = creatureEntryFromGuid(destGuid);
                  let engagedEntry: number | null = null;
                  let engagedRawName = "";
                  if (srcEntry !== null && isRelevantBoss(srcEntry) && isGroupMember(destLower, destFlags)) {
                    engagedEntry = srcEntry;
                    engagedRawName = sourceName;
                  } else if (dstEntry !== null && isRelevantBoss(dstEntry) && isGroupMember(sourceLower, sourceFlags)) {
                    engagedEntry = dstEntry;
                    engagedRawName = destName;
                  }
                  if (engagedEntry !== null && !engagedBossEntries.has(engagedEntry)) {
                    engagedBossEntries.add(engagedEntry);
                    const bossName = dungeonBossByEntry.get(engagedEntry) ?? (engagedRawName || `Boss #${engagedEntry}`);
                    autoRecorder?.onBossEngage(engagedEntry, bossName);
                    options.autoRecordHub?.emit({ kind: "boss-engage", entry: engagedEntry, name: bossName });
                  }
                }

                // Only credit attributable PARTY_KILL events (never uncredited UNIT_DIED from foreign kills).
                if (subevent !== "PARTY_KILL") continue;
                const entry = creatureEntryFromGuid(destGuid);
                if (entry === null) continue;
                const isDungeonBoss = dungeonBossByEntry.has(entry);
                const isWatchedKill = watchedBossKillEntries.has(entry) || watchedBossEntries.has(entry);
                if (!isDungeonBoss && !isWatchedKill) continue;
                if (!isGroupMember(sourceLower, sourceFlags)) continue;
                const bossName = dungeonBossByEntry.get(entry) ?? (destName || `Boss #${entry}`);
                if (isDungeonBoss && !killedBossEntries.has(entry)) {
                  killedBossEntries.add(entry);
                  lastGameplayActivityMs = observedMs;
                  recordLog(`[eval] boss defeated: ${bossName} (#${entry})`);
                  if (options.partyEventsFile) {
                    try {
                      appendFileSync(
                        options.partyEventsFile,
                        `${JSON.stringify({ ts: observedMs, killerGuid: sourceGuid, victimGuid: destGuid, entry, name: bossName, member: true })}\n`,
                        { mode: 0o600 },
                      );
                    } catch {
                      // Best-effort party event sync.
                    }
                  }
                  options.onBossKill?.({ entry, name: bossName, observedMs, killerGuid: sourceGuid, victimGuid: destGuid });
                }
                autoRecorder?.onBossKill(entry, bossName);
                options.autoRecordHub?.emit({ kind: "boss-kill", entry, name: bossName });
              }
            }
          } catch {
            // Retry next poll.
          }
          if (evalDef.dungeon && killedBossEntries.has(evalDef.dungeon.goalBossEntry) && !goalBossKilled) {
            goalBossKilled = true;
            goalBossKilledAtMs = Math.max(0, observedMs - startedMs);
            const goalName = dungeonBossByEntry.get(evalDef.dungeon.goalBossEntry) ?? "Final Boss";
            recordLog(`[eval] GOAL COMPLETED: ${goalName} defeated at ${(goalBossKilledAtMs / 60_000).toFixed(1)} min!`);
            triggerStop("goal-complete");
          }
        }

        const w = status.world;
        if (w && typeof w.map === "number" && typeof w.x === "number" && typeof w.y === "number" && typeof w.z === "number") {
          const moved =
            !lastPos ||
            lastPos.map !== w.map ||
            Math.hypot(w.x - lastPos.x, w.y - lastPos.y) >= 2;
          if (moved) {
            lastPos = { map: w.map, x: w.x, y: w.y };
            lastGameplayActivityMs = observedMs;
          }
          if (evalDef.dungeon && w.map === evalDef.dungeon.instanceMap && !enteredInstance) {
            enteredInstance = true;
            enteredInstanceAtMs = Math.max(0, observedMs - startedMs);
            lastGameplayActivityMs = observedMs;
            recordLog(`[eval] entered ${evalDef.title} (map ${w.map}) at ${(enteredInstanceAtMs / 60_000).toFixed(1)} min`);
          }
          if (evalDef.arena && arenaMapSet.has(w.map) && !enteredInstance) {
            arenaMap = w.map;
            enteredInstance = true;
            enteredInstanceAtMs = Math.max(0, observedMs - startedMs);
            lastGameplayActivityMs = observedMs;
            recordLog(`[eval] entered Arena map ${w.map} at ${(enteredInstanceAtMs / 60_000).toFixed(1)} min`);
          }
          if (!evalDef.dungeon && !evalDef.profession && !evalDef.arena) {
            const dist = distanceToMarshal({ map: w.map, x: w.x, y: w.y, z: w.z });
            if (dist !== null) {
              const rounded = Math.round(dist * 10) / 10;
              if (closestMarshalYards === null || rounded < closestMarshalYards) closestMarshalYards = rounded;
              if (rounded <= evalDef.targetNpc.reachYards && !reachedGoldshire) {
                reachedGoldshire = true;
                reachedGoldshireAtMs = Math.max(0, observedMs - startedMs);
                log(`[eval] reached Marshal Dughan (${rounded} yd) at ${(reachedGoldshireAtMs / 60_000).toFixed(1)} min`);
              }
            }
          }
          if (typeof w.zone_id === "number") {
            if (!zones.has(w.zone_id)) lastGameplayActivityMs = observedMs;
            zones.add(w.zone_id);
          }
          if (typeof w.area_id === "number") {
            if (!areas.has(w.area_id)) lastGameplayActivityMs = observedMs;
            areas.add(w.area_id);
            if (!evalDef.dungeon && !evalDef.profession && !evalDef.arena && goldshireAreas.has(w.area_id) && !reachedGoldshire) {
              reachedGoldshire = true;
              reachedGoldshireAtMs = Math.max(0, observedMs - startedMs);
              log(`[eval] entered Goldshire (area ${w.area_id}) at ${(reachedGoldshireAtMs / 60_000).toFixed(1)} min`);
            }
          }
          autoRecorder?.onWorld(w);
        }

        latestScore = scoreEval(evalDef.id, buildMetrics(observedMs), new Date(observedMs));
        if (evalDef.profession && latestScore.passed && craftedAllAtMs === null) {
          craftedAllAtMs = Math.max(0, observedMs - startedMs);
          latestScore = scoreEval(evalDef.id, buildMetrics(observedMs), new Date(observedMs));
          recordLog(`[eval] GOAL COMPLETED: all ${professionTargetIds.length} armor pieces crafted at ${(craftedAllAtMs / 60_000).toFixed(1)} min!`);
          triggerStop("goal-complete");
        }
        writeEvalScore(options.home, runId, latestScore);
      } catch {
        // Transient client error: independent deadline & idle timers still enforce bounds.
      }
    };

    const pollOnce = (extraSignal?: AbortSignal, allowArenaFinalize = false): Promise<void> => {
      if (pollInFlight) return pollInFlight;
      pollInFlight = runPoll(extraSignal, allowArenaFinalize).finally(() => {
        pollInFlight = null;
      });
      return pollInFlight;
    };

    // Independent wall-clock deadline timer — fires even if the client is 503 or hung.
    const deadlineTimer = setTimeout(() => {
      log(`[eval] wall-clock limit reached (${(maxDurationMs / 60_000).toFixed(1)}m)`);
      triggerStop("episode-limit", deadlineAtMs);
    }, maxDurationMs);

    // Independent gameplay-idle watchdog — checks gameplay progress even on failed polls or driver chatter.
    const idleCheckMs = Math.max(10, Math.min(pollMs, Math.floor(idleMs / 4) || 10));
    const idleTimer = setInterval(() => {
      if (Date.now() - lastGameplayActivityMs >= idleMs) {
        log(`[eval] gameplay idle limit reached (${(idleMs / 60_000).toFixed(1)}m without in-game progress)`);
        triggerStop("idle-limit", Math.min(Date.now(), deadlineAtMs));
      }
    }, idleCheckMs);

    const pollTimer = setInterval(() => {
      void pollOnce();
    }, pollMs);

    const onSig = () => {
      log("[eval] interrupted by signal");
      triggerStop("manual-stop", Math.min(Date.now(), deadlineAtMs));
    };
    const onExternalAbort = () => {
      const reason =
        typeof options.externalSignal?.reason === "string" && options.externalSignal.reason
          ? options.externalSignal.reason
          : "party-stop";
      triggerStop(reason, Math.min(Date.now(), deadlineAtMs));
    };
    process.once("SIGINT", onSig);
    process.once("SIGTERM", onSig);
    if (options.externalSignal) {
      if (options.externalSignal.aborted) onExternalAbort();
      else options.externalSignal.addEventListener("abort", onExternalAbort, { once: true });
    }

    const onProgress = (p: DriverProgress) => {
      runRecord.turns = p.turns;
      runRecord.toolCalls = p.toolCalls;
      runRecord.costUsd = p.costUsd;
      runRecord.tokens = p.tokens;
      runRecord.hasSession = existsSync(join(sessionDir, "session.json"));
      writeEvalRun(options.home, runRecord);
      if (typeof p.costUsd === "number" && Number.isFinite(p.costUsd)) {
        options.onCostUpdate?.(p.costUsd);
        if (
          options.maxCostUsd !== undefined &&
          p.costUsd >= options.maxCostUsd &&
          !abortController.signal.aborted
        ) {
          recordLog(`[eval] cost limit reached ($${p.costUsd.toFixed(2)} >= $${options.maxCostUsd.toFixed(2)})`);
          triggerStop("max-cost", Math.min(Date.now(), deadlineAtMs));
        }
      }
    };

    recordLog(
      `[eval] starting ${runId} (${evalId}) driver=${driver.id} model=${options.model} ` +
        `autoplay=${autoplay ? "on" : "off"} standard=${standard ? "yes" : "no"} cap=${(maxDurationMs / 60_000).toFixed(1)}m` +
        `${createdFresh ? " (fresh char created)" : ""}`,
    );
    if (autoRecorder && !abortController.signal.aborted) {
      unsubAutoRecordHub = options.autoRecordHub
        ? options.autoRecordHub.register((ev) => autoRecorder.onBroadcast(ev))
        : null;
      autoRecorder.onStart();
      autoRecorder.onWorld(w0);
    }
    let driverRes = {
      turns: runRecord.turns,
      toolCalls: runRecord.toolCalls,
      costUsd: runRecord.costUsd,
      tokens: runRecord.tokens,
      endReason: abortReason ?? "completed",
    } as {
      turns: number;
      toolCalls: number;
      costUsd: number | null;
      tokens: EvalRunRecord["tokens"];
      endReason: string;
      error?: string;
    };
    const budget =
      options.budget ??
      (options.maxCostUsd !== undefined
        ? createBudgetAllocator(options.maxCostUsd, 1, (spent) => {
            if (!abortController.signal.aborted) {
              recordLog(`[eval] cost limit reached ($${spent.toFixed(2)} >= $${options.maxCostUsd!.toFixed(2)})`);
              triggerStop("max-cost", Math.min(Date.now(), deadlineAtMs));
            }
          })
        : undefined);

    const driverEvalDef = {
      ...evalDef,
      maxDurationMs,
      ...(options.promptOverride ? { prompt: options.promptOverride } : {}),
    };
    try {
      if (!abortController.signal.aborted) {
        driverRes = await driver.run({
          runId,
          evalDef: driverEvalDef,
          model: options.model,
          effort: options.effort,
          url: options.url,
          token: options.token,
          mcpEntry,
          contract,
          autoplay,
          sessionDir,
          mcpStateDir,
          partyEventsFile: options.partyEventsFile,
          party: options.party,
          maxTurns: options.maxTurns,
          budget,
          signal: abortController.signal,
          latestScore: () => latestScore,
          onProgress,
          log: recordLog,
        });
      }
    } catch (err) {
      if (abortController.signal.aborted) {
        driverRes.endReason = abortReason ?? "aborted";
      } else {
        driverRes.endReason = "driver-error";
        driverRes.error = err instanceof Error ? err.message : String(err);
      }
    } finally {
      clearInterval(pollTimer);
    }

    // Bounded finalization: keep deadline/signal cancellation active while settling any in-flight
    // poll or taking one bounded final snapshot on natural completion, then abort and fully settle
    // ALL control-port work BEFORE releasing client ownership.
    // For Arena runs stopped via `arena-match-end` or `goal-complete` before this seat captured both
    // `GetBattlefieldWinner()` and a verified 6-player final scoreboard, allow ONE bounded final poll (`<= 2.5s`).
    try {
      const currentFinalStatus = currentArenaFinalRoster().status;
      const needsArenaFinalPoll =
        Boolean(evalDef.arena) &&
        (abortReason === "arena-match-end" || abortReason === "goal-complete") &&
        (arenaWinnerFaction === null || currentFinalStatus === "none" || currentFinalStatus === "missing-rows") &&
        Date.now() < deadlineAtMs;
      if (needsArenaFinalPoll) {
        const remainingMs = Math.max(1, Math.min(2_500, deadlineAtMs - Date.now()));
        const finalCtrl = new AbortController();
        const finalTimer = setTimeout(() => finalCtrl.abort(), remainingMs);
        try {
          if (pollInFlight) {
            await Promise.race([
              pollInFlight,
              new Promise<void>((r) => finalCtrl.signal.addEventListener("abort", () => r(), { once: true })),
            ]);
          }
          if (!finalCtrl.signal.aborted && Date.now() < deadlineAtMs) {
            await pollOnce(finalCtrl.signal, true);
          }
        } finally {
          clearTimeout(finalTimer);
        }
      } else if (frozenEndMs === null && !abortController.signal.aborted && Date.now() < deadlineAtMs) {
        const remainingMs = Math.max(1, Math.min(200, deadlineAtMs - Date.now()));
        const finalCtrl = new AbortController();
        const finalTimer = setTimeout(() => finalCtrl.abort(), remainingMs);
        try {
          if (pollInFlight) {
            await Promise.race([pollInFlight, new Promise<void>((r) => finalCtrl.signal.addEventListener("abort", () => r(), { once: true }))]);
          }
          if (!finalCtrl.signal.aborted && !abortController.signal.aborted && frozenEndMs === null && Date.now() < deadlineAtMs) {
            await pollOnce(finalCtrl.signal);
          }
        } finally {
          clearTimeout(finalTimer);
        }
      }
    } finally {
      // Cancel every remaining episode control request and wait for it to settle before releasing ownership.
      if (!abortController.signal.aborted) abortController.abort();
      if (pollInFlight) await pollInFlight;
      clearTimeout(deadlineTimer);
      clearInterval(idleTimer);
      process.off("SIGINT", onSig);
      process.off("SIGTERM", onSig);
      options.externalSignal?.removeEventListener("abort", onExternalAbort);
      unsubAutoRecordHub?.();
      if (autoRecorder) await autoRecorder.stop();
    }

    if (evalDef.arena) {
      options.onArenaFinalSnapshot?.({
        map: arenaMap,
        teamFaction: arenaTeamFaction,
        winnerFaction: arenaWinnerFaction,
        won: arenaWon,
        roster: currentArenaFinalRoster(),
      });
    }

    const effectiveEndMs = frozenEndMs !== null ? Math.min(frozenEndMs, deadlineAtMs) : Math.min(Date.now(), deadlineAtMs);
    if (evalDef.dungeon && killedBossEntries.has(evalDef.dungeon.goalBossEntry) && !goalBossKilled) {
      goalBossKilled = true;
      goalBossKilledAtMs = Math.max(0, effectiveEndMs - startedMs);
    }
    let finalScore = scoreEval(evalDef.id, buildMetrics(effectiveEndMs), new Date(effectiveEndMs));
    const hasSession = existsSync(join(sessionDir, "session.json"));
    if (hasSession) {
      try {
        const fromSession = scoreSessionDir(sessionDir, { maxTs: effectiveEndMs, evalId: evalDef.id });
        if (fromSession.toolCalls > driverRes.toolCalls) driverRes.toolCalls = fromSession.toolCalls;
        if (evalDef.arena) {
          const liveHasWinner = finalScore.metrics.arenaWinnerFaction != null;
          const sessHasWinner = fromSession.score.metrics.arenaWinnerFaction != null;
          if (sessHasWinner && !liveHasWinner) {
            finalScore = fromSession.score;
          } else if (sessHasWinner === liveHasWinner && fromSession.score.total > finalScore.total) {
            // Never let a pre-wipe session snapshot hide observed deaths.
            if ((fromSession.score.metrics.arenaTeamDeaths ?? 0) >= (finalScore.metrics.arenaTeamDeaths ?? 0)) {
              finalScore = fromSession.score;
            }
          }
        } else if (fromSession.score.total > finalScore.total) {
          finalScore = fromSession.score;
        }
      } catch {
        // Keep live-polled score if session file is incomplete.
      }
    }

    const endReason = abortReason ?? driverRes.endReason;
    runRecord.endedAt = new Date(effectiveEndMs).toISOString();
    runRecord.endReason = driverRes.error ? `${endReason}: ${driverRes.error}` : endReason;
    runRecord.turns = driverRes.turns;
    runRecord.toolCalls = driverRes.toolCalls;
    runRecord.costUsd = driverRes.costUsd;
    runRecord.tokens = driverRes.tokens;
    runRecord.hasSession = hasSession;
    runRecord.status = finalScore.passed
      ? "passed"
      : endReason === "manual-stop"
        ? "stopped"
        : "failed";

    writeEvalRun(options.home, runRecord);
    writeEvalScore(options.home, runId, finalScore);

    return { run: runRecord, score: finalScore };
  } finally {
    releaseOwnership();
  }
}
