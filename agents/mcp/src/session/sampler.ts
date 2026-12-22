// Periodic client sampler feeding `SessionWriter` over the WrathPlus control port: reads
// `/status` (world coords, zone/area ids, player state), one stock-API Lua chunk (guid, XP,
// money, quest log, server-confirmed completed quests) and `/events` (deaths, own chat).

import { existsSync, readFileSync } from "node:fs";
import type { SamplePort } from "../scorecard.ts";
import type { TraceChatKind, TraceTarget } from "./format.ts";
import { PLAYER_CHAT_EVENTS } from "./gate.ts";
import type { RecordedArenaState, RecordedKill, SessionSample, SessionWriter } from "./writer.ts";

const ARENA_MAP_IDS = new Set([559, 562, 572, 617, 618]);

/** Extract 24-bit creature/vehicle entry ID from a WoW 3.3.5a 64-bit hex GUID (`0xF130...`/`0xF150...`). */
function creatureEntryFromGuid(guid: unknown): number | null {
  if (typeof guid !== "string") return null;
  const trimmed = guid.trim();
  if (!/^0x[0-9a-fA-F]{1,16}$/.test(trimmed)) return null;
  try {
    const n = BigInt(trimmed);
    const high16 = Number((n >> 48n) & 0xffffn);
    if (high16 !== 0xf130 && high16 !== 0xf150) return null;
    const entry = Number((n >> 24n) & 0xffffffn);
    return entry > 0 ? entry : null;
  } catch {
    return null;
  }
}

/** WoW 3.3.5a combat-log affiliation mask for MINE | PARTY | RAID. */
const COMBATLOG_AFFILIATION_GROUP = 0x01 | 0x02 | 0x04;

/** Stock-API Lua read: character identity, unit state, quest log and server-confirmed completed
 *  quests (`GetQuestsCompleted`). Triggers `QueryQuestsCompleted` when asked. */
export function buildSampleLua(queryQuests: boolean, requestArenaScore = false): string {
  return `
local ok_q = GetQuestsCompleted ~= nil
if ${queryQuests ? "true" : "false"} and QueryQuestsCompleted then QueryQuestsCompleted() end
if ${requestArenaScore ? "true" : "false"} and RequestBattlefieldScoreData then RequestBattlefieldScoreData() end
local completed = nil
if ok_q then
  local raw = GetQuestsCompleted()
  if type(raw) == "table" then
    completed = {}
    for k, v in pairs(raw) do if v and type(k) == "number" then completed[#completed + 1] = k end end
    table.sort(completed)
  end
end
local quests = {}
for i = 1, 100 do
  local title, _, _, _, header, _, complete, _, id = GetQuestLogTitle(i)
  if title == nil then break end
  if not header and type(id) == "number" then
    local st = complete == 1 and 1 or (complete == -1 and -1 or 0)
    quests[#quests + 1] = { i, id, st }
  end
end
local target = nil
if UnitExists and UnitExists("target") then
  if UnitIsPlayer and UnitIsPlayer("target") then
    target = { kind = "player" }
  else
    local tmax = UnitHealthMax("target") or 0
    local hpPct = tmax > 0 and math.floor(((UnitHealth("target") or 0) * 100) / tmax) or nil
    target = { kind = "creature", hpPct = hpPct }
  end
end
local nearbyPlayers = {}
if AgentNearby then
  for _, u in ipairs(AgentNearby(100) or {}) do
    if u.kind == "player" and u.guid and u.name then
      nearbyPlayers[#nearbyPlayers + 1] = { guid = u.guid, name = u.name }
    end
  end
end
local partyGuids = {}
local petGuids = {}
if UnitGUID then
  for i = 1, 4 do
    local g = UnitGUID("party" .. i)
    if g then partyGuids[#partyGuids + 1] = g end
    local ppg = UnitGUID("partypet" .. i)
    if ppg then petGuids[#petGuids + 1] = ppg end
  end
  local nraid = GetNumRaidMembers and GetNumRaidMembers() or 0
  for i = 1, nraid do
    local g = UnitGUID("raid" .. i)
    if g then partyGuids[#partyGuids + 1] = g end
    local rpg = UnitGUID("raidpet" .. i)
    if rpg then petGuids[#petGuids + 1] = rpg end
  end
  local pg = UnitGUID("pet")
  if pg then petGuids[#petGuids + 1] = pg end
end
local _, raceToken = UnitRace("player")
local _, classToken = UnitClass("player")
local equip = {}
if GetInventoryItemID or GetInventoryItemLink then
  for slot = 1, 19 do
    local id = GetInventoryItemID and GetInventoryItemID("player", slot) or nil
    if not id and GetInventoryItemLink then
      local link = GetInventoryItemLink("player", slot)
      if type(link) == "string" then id = tonumber(link:match("item:(%d+)")) end
    end
    if type(id) == "number" and id > 0 then
      equip[#equip + 1] = { slot - 1, id }
    end
  end
end
local inv = {}
if GetContainerNumSlots and (GetContainerItemID or GetContainerItemLink) then
  for bag = 0, 4 do
    local nslots = GetContainerNumSlots(bag) or 0
    local wireBag = bag == 0 and 255 or (18 + bag)
    for slot = 1, nslots do
      local id = GetContainerItemID and GetContainerItemID(bag, slot) or nil
      if not id and GetContainerItemLink then
        local link = GetContainerItemLink(bag, slot)
        if type(link) == "string" then id = tonumber(link:match("item:(%d+)")) end
      end
      if type(id) == "number" and id > 0 then
        local count = 1
        if GetContainerItemInfo then
          local _, c = GetContainerItemInfo(bag, slot)
          if type(c) == "number" then count = c end
        end
        local wireSlot = bag == 0 and (slot + 22) or (slot - 1)
        if count > 1 then
          inv[#inv + 1] = { wireBag, wireSlot, id, count }
        else
          inv[#inv + 1] = { wireBag, wireSlot, id }
        end
      end
    end
  end
end
local skillMap = {
  ["First Aid"] = 129, ["Blacksmithing"] = 164, ["Leatherworking"] = 165, ["Alchemy"] = 171,
  ["Herbalism"] = 182, ["Cooking"] = 185, ["Mining"] = 186, ["Tailoring"] = 197,
  ["Engineering"] = 202, ["Enchanting"] = 333, ["Fishing"] = 356, ["Skinning"] = 393,
  ["Jewelcrafting"] = 755, ["Inscription"] = 773,
}
local skills = nil
if GetNumSkillLines and GetSkillLineInfo then
  local collapsedHeaders = {}
  local hasCollapsed = false
  for i = 1, (GetNumSkillLines() or 0) do
    local sname, header, isExpanded = GetSkillLineInfo(i)
    if header and not isExpanded then
      hasCollapsed = true
      if sname then collapsedHeaders[sname] = true end
    end
  end
  local canReadAll = true
  if hasCollapsed then
    if ExpandSkillHeader then
      ExpandSkillHeader(0)
    else
      canReadAll = false
    end
  end
  if canReadAll then
    local rows = {}
    local stillCollapsed = false
    for i = 1, (GetNumSkillLines() or 0) do
      local sname, header, isExpanded, rank, _, _, smax = GetSkillLineInfo(i)
      if header then
        if not isExpanded then stillCollapsed = true end
      else
        local sid = sname and skillMap[sname] or nil
        if sid then
          rows[#rows + 1] = { sid, rank or 0, smax or 0 }
        end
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
    if not stillCollapsed then
      skills = rows
    end
  end
end
-- Arena scoreboard & live distinct teammate death tracking.
-- Note: 3.3.5a Arena SMSG_PVP_LOG_DATA omits per-player deaths (always 0), so we read
-- own/opposing killing blows from GetBattlefieldScore plus live dead teammate GUIDs (kept
-- transient in SessionSampler memory and never written to disk).
local deadTeamGuids = {}
if UnitIsDeadOrGhost and UnitGUID then
  if UnitIsDeadOrGhost("player") then
    local g = UnitGUID("player")
    if g then deadTeamGuids[#deadTeamGuids + 1] = g end
  end
  for i = 1, 4 do
    local u = "party" .. i
    if UnitExists and UnitExists(u) and UnitIsDeadOrGhost(u) then
      local g = UnitGUID(u)
      if g then deadTeamGuids[#deadTeamGuids + 1] = g end
    end
  end
end
local arenaBoard = nil
if GetBattlefieldWinner and GetNumBattlefieldScores and GetBattlefieldScore then
  local winner = GetBattlefieldWinner()
  local nscores = GetNumBattlefieldScores() or 0
  if winner ~= nil or nscores > 0 then
    local selfName = UnitName("player")
    local myFaction = nil
    local rows = {}
    for i = 1, nscores do
      local pname, kb, _, deaths, _, faction, _, _, _, _, dmg, heal = GetBattlefieldScore(i)
      if pname and type(faction) == "number" then
        if pname == selfName then myFaction = faction end
        rows[#rows + 1] = { faction = faction, deaths = deaths or 0, dmg = dmg or 0, heal = heal or 0, kb = kb or 0 }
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
        teamDeaths = oppKB,
        damageDone = dmgSum,
        healingDone = healSum,
      }
    end
  end
end
return {
  guid = UnitGUID and UnitGUID("player") or nil,
  name = UnitName("player"),
  race = raceToken,
  class = classToken,
  hp = UnitHealth("player"),
  hpMax = UnitHealthMax("player"),
  pw = UnitPower("player"),
  pwMax = UnitPowerMax("player"),
  pwType = UnitPowerType("player"),
  level = UnitLevel("player"),
  xp = UnitXP("player"),
  xpMax = UnitXPMax("player"),
  money = GetMoney and GetMoney() or nil,
  combat = UnitAffectingCombat("player") and true or false,
  mounted = IsMounted and (IsMounted() and true or false) or false,
  taxi = UnitOnTaxi and (UnitOnTaxi("player") and true or false) or false,
  dead = UnitIsDead and (UnitIsDead("player") and true or false) or (UnitIsDeadOrGhost("player") and true or false),
  ghost = UnitIsGhost and (UnitIsGhost("player") and true or false) or false,
  resting = IsResting and (IsResting() and true or false) or false,
  quests = quests,
  completed = completed,
  equip = equip,
  inv = inv,
  skills = skills,
  target = target,
  nearbyPlayers = nearbyPlayers,
  partyGuids = partyGuids,
  petGuids = petGuids,
  deadTeamGuids = deadTeamGuids,
  arenaBoard = arenaBoard,
}`;
}

interface ClientStatus {
  in_world?: boolean;
  player?: {
    name?: string;
    race?: string;
    class?: string;
    level?: number;
    health?: number;
    health_max?: number;
    power?: number;
    power_max?: number;
    dead?: boolean;
    combat?: boolean;
  } | null;
  world?: {
    map?: number;
    x?: number;
    y?: number;
    z?: number;
    facing?: number;
    area_id?: number | null;
    zone_id?: number | null;
  } | null;
}

interface LuaSnapshot {
  guid?: string | null;
  name?: string | null;
  race?: string | null;
  class?: string | null;
  hp?: number | null;
  hpMax?: number | null;
  pw?: number | null;
  pwMax?: number | null;
  pwType?: number | null;
  level?: number | null;
  xp?: number | null;
  xpMax?: number | null;
  money?: number | null;
  combat?: boolean;
  mounted?: boolean;
  taxi?: boolean;
  dead?: boolean;
  ghost?: boolean;
  resting?: boolean;
  quests?: number[][];
  completed?: number[] | null;
  equip?: number[][];
  inv?: number[][];
  skills?: number[][];
  target?: TraceTarget | null;
  nearbyPlayers?: { guid?: string | null; name?: string | null }[];
  partyGuids?: string[];
  petGuids?: string[];
  deadTeamGuids?: string[];
  arenaBoard?: {
    teamFaction?: number | null;
    winnerFaction?: number | null;
    enemyEliminations?: number;
    opposingKillingBlows?: number;
    teamDeaths?: number;
    damageDone?: number;
    healingDone?: number;
  } | null;
}

interface EventEntry {
  seq?: number;
  event?: string;
  args?: unknown[];
}

const CHAT_EVENTS: Record<string, TraceChatKind> = {
  CHAT_MSG_SAY: "say",
  CHAT_MSG_PARTY: "party",
  CHAT_MSG_PARTY_LEADER: "party",
  CHAT_MSG_RAID: "raid",
  CHAT_MSG_RAID_LEADER: "raid",
  CHAT_MSG_YELL: "yell",
  CHAT_MSG_EMOTE: "emote",
};

export interface SessionSamplerOptions {
  port: SamplePort;
  writer: SessionWriter;
  /** Sampling cadence in ms (default 2000). */
  intervalMs?: number;
  /** Query `QueryQuestsCompleted()` every N ticks (default 5 = ~10 s) plus on quest events. */
  questQueryEvery?: number;
  /** On a brand-new character (like an eval start), treat even first-tick completed quests as gains. */
  freshCharacter?: boolean;
  /** Optional append-only JSONL file of credited party kills shared across a multi-agent run. */
  partyEventsFile?: string;
  now?: () => number;
  log?: (msg: string) => void;
}

export class SessionSampler {
  readonly #port: SamplePort;
  readonly #writer: SessionWriter;
  readonly #intervalMs: number;
  readonly #questQueryEvery: number;
  readonly #freshCharacter: boolean;
  readonly #partyEventsFile: string | undefined;
  readonly #now: () => number;
  readonly #log: (msg: string) => void;

  #timer: ReturnType<typeof setInterval> | undefined;
  #inFlight: Promise<boolean> | undefined;
  #stopped = false;
  #cursor: number | undefined;
  #eventsCount = 0;
  #tickCount = 0;
  #needQuestQuery = true;
  #questQueryReplied = false;
  #knownCompleted: Set<number> | null = null;
  #recordedKillKeys = new Set<string>();
  #arenaDeadTeamGuids = new Set<string>();
  #partyEventsReadCount = 0;

  constructor(options: SessionSamplerOptions) {
    this.#port = options.port;
    this.#writer = options.writer;
    this.#intervalMs = options.intervalMs ?? 2_000;
    this.#questQueryEvery = Math.max(1, options.questQueryEvery ?? 5);
    this.#freshCharacter = options.freshCharacter ?? false;
    this.#partyEventsFile = options.partyEventsFile;
    this.#now = options.now ?? Date.now;
    this.#log = options.log ?? (() => {});
  }

  start(): void {
    if (this.#timer || this.#stopped) return;
    void this.tick();
    this.#timer = setInterval(() => {
      void this.tick();
    }, this.#intervalMs);
    this.#timer.unref?.();
  }

  async stop(options?: number | { timeoutMs?: number; finalSample?: boolean; onTimeout?: () => void }): Promise<void> {
    const opts = typeof options === "number" ? { timeoutMs: options } : (options ?? {});
    const timeoutMs = opts.timeoutMs ?? 1_500;
    if (this.#timer) {
      clearInterval(this.#timer);
      this.#timer = undefined;
    }

    const deadline = Date.now() + timeoutMs;
    const awaitBounded = async (p: Promise<unknown>): Promise<boolean> => {
      const remaining = Math.max(1, deadline - Date.now());
      let timer: ReturnType<typeof setTimeout> | undefined;
      let timedOut = false;
      try {
        await Promise.race([
          p.catch(() => {}),
          new Promise<void>((resolve) => {
            timer = setTimeout(() => {
              timedOut = true;
              opts.onTimeout?.();
              resolve();
            }, remaining);
          }),
        ]);
      } finally {
        if (timer) clearTimeout(timer);
      }
      return !timedOut;
    };

    if (this.#inFlight) {
      const finished = await awaitBounded(this.#inFlight);
      if (!finished) {
        this.#stopped = true;
        return;
      }
    }

    if (opts.finalSample && !this.#stopped && !this.#writer.closed) {
      await awaitBounded(this.tick());
    }
    // Always flush any remaining credited party kills even if the final client poll timed out.
    if (!this.#writer.closed) {
      const shared = this.#drainSharedPartyKills();
      if (shared.length > 0) this.#writer.recordKills(shared);
    }
    this.#stopped = true;
  }

  #killDedupKey(victimGuid: string, entry: number | null): string {
    return victimGuid ? `g:${victimGuid.toLowerCase()}` : `e:${entry ?? 0}`;
  }

  #drainSharedPartyKills(): RecordedKill[] {
    if (!this.#partyEventsFile || !existsSync(this.#partyEventsFile)) return [];
    const out: RecordedKill[] = [];
    try {
      const lines = readFileSync(this.#partyEventsFile, "utf8").split("\n").filter((l) => l.trim().length > 0);
      for (let i = this.#partyEventsReadCount; i < lines.length; i++) {
        try {
          const row = JSON.parse(lines[i]!) as {
            ts?: number;
            killerGuid?: string;
            victimGuid?: string;
            entry?: number;
            member?: boolean;
          };
          if (row.member !== true) continue;
          const victimGuid = typeof row.victimGuid === "string" ? row.victimGuid : "";
          const entry = typeof row.entry === "number" && row.entry > 0 ? row.entry : creatureEntryFromGuid(victimGuid);
          if (entry === null) continue;
          const key = this.#killDedupKey(victimGuid, entry);
          if (this.#recordedKillKeys.has(key)) continue;
          this.#recordedKillKeys.add(key);
          out.push({
            ts: typeof row.ts === "number" && Number.isFinite(row.ts) ? Math.trunc(row.ts) : undefined,
            killerGuid: typeof row.killerGuid === "string" ? row.killerGuid : "",
            victimGuid,
            entry,
            self: false,
            member: true,
            shared: true,
          });
        } catch {
          // Ignore malformed or torn trailing JSONL line.
        }
      }
      this.#partyEventsReadCount = lines.length;
    } catch {
      // Ignore transient read error.
    }
    return out;
  }

  /** Take one sample; overlapping calls return the in-flight tick. */
  tick(): Promise<boolean> {
    if (this.#stopped) return Promise.resolve(false);
    if (this.#inFlight) return this.#inFlight;
    this.#inFlight = this.#runTick().finally(() => {
      this.#inFlight = undefined;
    });
    return this.#inFlight;
  }

  async #runTick(): Promise<boolean> {
    if (this.#stopped || this.#writer.closed) return false;
    try {
      const status = (await this.#port.status()) as ClientStatus | null;
      if (!status || !status.in_world || !status.player) return false;

      // Poll UI events for quest completion triggers, QUEST_QUERY_COMPLETE, chat, and combat log kills.
      const evResp = (await this.#port.events({
        ...(this.#cursor !== undefined ? { since: this.#cursor } : {}),
        names: ["QUEST_", "PLAYER_DEAD", "CHAT_MSG_", "COMBAT_LOG_EVENT_UNFILTERED"],
        limit: 200,
      })) as { events?: EventEntry[]; next?: number } | null;
      const evs = Array.isArray(evResp?.events) ? evResp.events : [];
      if (typeof evResp?.next === "number") this.#cursor = evResp.next;
      this.#eventsCount += evs.length;

      let sawQuestEvent = false;
      let sawQueryComplete = false;
      const chat: [TraceChatKind, string][] = [];
      const rawPartyKills: Array<{ killerGuid: string; sourceFlags: number; victimGuid: string; entry: number }> = [];
      const foreignPlayers: { guid?: string | null; name?: string | null }[] = [];
      const selfName = status.player.name ?? null;
      for (const e of evs) {
        if (e.event === "QUEST_FINISHED" || e.event === "QUEST_LOG_UPDATE") sawQuestEvent = true;
        if (e.event === "QUEST_QUERY_COMPLETE") sawQueryComplete = true;
        if (e.event === "COMBAT_LOG_EVENT_UNFILTERED" && Array.isArray(e.args) && e.args[1] === "PARTY_KILL") {
          const victimGuid = typeof e.args[5] === "string" ? e.args[5] : "";
          const entry = creatureEntryFromGuid(victimGuid);
          if (entry !== null) {
            rawPartyKills.push({
              killerGuid: typeof e.args[2] === "string" ? e.args[2] : "",
              sourceFlags: typeof e.args[4] === "number" ? e.args[4] : 0,
              victimGuid,
              entry,
            });
          }
        }
        const kind = e.event ? CHAT_EVENTS[e.event] : undefined;
        const isPlayerChat = Boolean(e.event && PLAYER_CHAT_EVENTS.has(e.event));
        if (isPlayerChat && Array.isArray(e.args) && typeof e.args[0] === "string") {
          const sender = typeof e.args[1] === "string" ? e.args[1] : null;
          if (kind && selfName && sender === selfName) {
            chat.push([kind, e.args[0]]);
          } else if (sender && (!selfName || sender !== selfName)) {
            // Optional guid arg in 3.3.5a CHAT_MSG_* (arg12 in 1-based Lua = index 11).
            const guid = typeof e.args[11] === "string" ? e.args[11] : undefined;
            foreignPlayers.push({ name: sender, ...(guid ? { guid } : {}) });
          }
        }
      }
      if (sawQueryComplete) this.#questQueryReplied = true;

      this.#tickCount++;
      const doQuery = this.#needQuestQuery || sawQuestEvent || this.#tickCount % this.#questQueryEvery === 0;
      this.#needQuestQuery = false;

      const inArenaMap = typeof status.world?.map === "number" && ARENA_MAP_IDS.has(status.world.map);
      const luaResp = (await this.#port.lua(buildSampleLua(doQuery, inArenaMap))) as { ok?: boolean; values?: unknown[] } | null;
      const snap = (luaResp?.ok && Array.isArray(luaResp.values) ? luaResp.values[0] : null) as LuaSnapshot | null;

      // Never fold character-dependent /status fallbacks when /lua failed or returned no GUID.
      if (!luaResp?.ok || !snap || typeof snap.guid !== "string" || snap.guid.length === 0) {
        this.#log("session sample skipped: Lua snapshot unavailable or missing character GUID");
        return false;
      }

      // Guard against a character switch between /status and /lua: never fold mixed data.
      if (snap.name && status.player.name && snap.name !== status.player.name) {
        this.#log(`session sample skipped: character changed mid-tick (${status.player.name} -> ${snap.name})`);
        return false;
      }

      if (Array.isArray(snap?.nearbyPlayers)) {
        for (const p of snap.nearbyPlayers) foreignPlayers.push(p);
      }
      if (foreignPlayers.length > 0) this.#writer.notePlayers(foreignPlayers);

      // Compute newly server-confirmed completed quests.
      // QueryQuestsCompleted() is async: for non-fresh sessions, never establish an empty
      // baseline before the initial QUEST_QUERY_COMPLETE response has arrived, or historical
      // completions would be misclassified as earned during this session.
      const qdone: number[] = [];
      if (snap?.completed && Array.isArray(snap.completed)) {
        if (this.#freshCharacter) {
          if (this.#knownCompleted === null) this.#knownCompleted = new Set();
          for (const id of snap.completed) {
            if (!this.#knownCompleted.has(id)) {
              this.#knownCompleted.add(id);
              qdone.push(id);
            }
          }
        } else if (this.#questQueryReplied) {
          if (this.#knownCompleted === null) {
            this.#knownCompleted = new Set(snap.completed);
          } else {
            for (const id of snap.completed) {
              if (!this.#knownCompleted.has(id)) {
                this.#knownCompleted.add(id);
                qdone.push(id);
              }
            }
          }
        }
      }

      const w = status.world;
      const pos =
        w &&
        typeof w.map === "number" &&
        typeof w.x === "number" &&
        typeof w.y === "number" &&
        typeof w.z === "number"
          ? { map: w.map, x: w.x, y: w.y, z: w.z, o: typeof w.facing === "number" ? w.facing : 0 }
          : null;

      const sampleTs = Math.trunc(this.#now());
      const selfGuidLower = snap.guid.toLowerCase();
      const partyGuids = Array.isArray(snap.partyGuids) ? snap.partyGuids.filter((g): g is string => typeof g === "string" && g.length > 0) : [];
      const petGuids = Array.isArray(snap.petGuids) ? snap.petGuids.filter((g): g is string => typeof g === "string" && g.length > 0) : [];
      // Pets count for combat-log kill attribution, never as players in the group roster.
      const attributionGuidSet = new Set([...partyGuids, ...petGuids].map((g) => g.toLowerCase()));
      const kills: RecordedKill[] = [];
      for (const k of rawPartyKills) {
        const killerLower = k.killerGuid.toLowerCase();
        const self = killerLower !== "" && killerLower === selfGuidLower;
        const member =
          self ||
          (killerLower !== "" && attributionGuidSet.has(killerLower)) ||
          (k.sourceFlags & COMBATLOG_AFFILIATION_GROUP) !== 0;
        if (!member) continue;
        const key = this.#killDedupKey(k.victimGuid, k.entry);
        if (this.#recordedKillKeys.has(key)) continue;
        this.#recordedKillKeys.add(key);
        kills.push({
          ts: sampleTs,
          killerGuid: k.killerGuid,
          victimGuid: k.victimGuid,
          entry: k.entry,
          self,
          member: true,
        });
      }
      for (const shared of this.#drainSharedPartyKills()) kills.push(shared);

      const group =
        partyGuids.length > 0
          ? { members: [snap.guid, ...partyGuids], foreign: 0, count: 1 + partyGuids.length }
          : null;

      const asTupleList = (val: unknown): number[][] | null => {
        if (Array.isArray(val)) return val as number[][];
        if (val !== null && typeof val === "object" && Object.keys(val).length === 0) return [];
        return null;
      };

      const quests = asTupleList(snap?.quests);
      const equip = asTupleList(snap?.equip);
      const inv = asTupleList(snap?.inv);
      const skills = asTupleList(snap?.skills);

      if (inArenaMap && Array.isArray(snap?.deadTeamGuids)) {
        for (const g of snap.deadTeamGuids) {
          if (typeof g === "string" && g.length > 0) this.#arenaDeadTeamGuids.add(g.toLowerCase());
        }
      }
      if (inArenaMap && snap?.dead && snap.guid) {
        this.#arenaDeadTeamGuids.add(snap.guid.toLowerCase());
      }
      const arenaTeamFaction = typeof snap?.arenaBoard?.teamFaction === "number" ? snap.arenaBoard.teamFaction : null;
      const arenaWinnerFaction = typeof snap?.arenaBoard?.winnerFaction === "number" ? snap.arenaBoard.winnerFaction : null;
      const arenaOppKB =
        typeof snap?.arenaBoard?.opposingKillingBlows === "number"
          ? Math.max(0, Math.trunc(snap.arenaBoard.opposingKillingBlows))
          : typeof snap?.arenaBoard?.teamDeaths === "number"
            ? Math.max(0, Math.trunc(snap.arenaBoard.teamDeaths))
            : 0;
      const arenaWonNow = arenaTeamFaction !== null && arenaWinnerFaction !== null && arenaWinnerFaction === arenaTeamFaction;
      const arenaLostNow =
        arenaTeamFaction !== null &&
        arenaWinnerFaction !== null &&
        (arenaWinnerFaction === 0 || arenaWinnerFaction === 1) &&
        arenaWinnerFaction !== arenaTeamFaction;
      const arena: RecordedArenaState | null =
        inArenaMap && (snap?.arenaBoard || this.#arenaDeadTeamGuids.size > 0)
          ? {
              map: status.world!.map!,
              teamFaction: arenaTeamFaction,
              winnerFaction: arenaWinnerFaction,
              enemyEliminations: Math.max(
                typeof snap?.arenaBoard?.enemyEliminations === "number" ? Math.max(0, Math.trunc(snap.arenaBoard.enemyEliminations)) : 0,
                arenaWonNow ? 3 : 0,
              ),
              teamDeaths: Math.min(3, Math.max(this.#arenaDeadTeamGuids.size, arenaOppKB, arenaLostNow ? 3 : 0)),
              damageDone: typeof snap?.arenaBoard?.damageDone === "number" ? Math.max(0, Math.trunc(snap.arenaBoard.damageDone)) : 0,
              healingDone: typeof snap?.arenaBoard?.healingDone === "number" ? Math.max(0, Math.trunc(snap.arenaBoard.healingDone)) : 0,
            }
          : null;

      const sample: SessionSample = {
        ts: sampleTs,
        character: snap?.guid
          ? {
              guid: snap.guid,
              name: snap.name ?? status.player.name ?? null,
              race: snap.race ?? status.player.race ?? null,
              class: snap.class ?? status.player.class ?? null,
            }
          : null,
        pos,
        state: {
          hp: snap?.hp ?? status.player.health ?? null,
          hpMax: snap?.hpMax ?? status.player.health_max ?? null,
          pw: snap?.pw ?? status.player.power ?? null,
          pwMax: snap?.pwMax ?? status.player.power_max ?? null,
          pwType: snap?.pwType ?? null,
          level: snap?.level ?? status.player.level ?? null,
          xp: snap?.xp ?? null,
          xpMax: snap?.xpMax ?? null,
          combat: snap?.combat ?? status.player.combat ?? false,
          mounted: snap?.mounted ?? false,
          taxi: snap?.taxi ?? false,
          dead: snap?.dead ?? status.player.dead ?? false,
          ghost: snap?.ghost ?? false,
          resting: snap?.resting ?? false,
          zone: w?.zone_id ?? null,
          area: w?.area_id ?? null,
          target: snap?.target ?? null,
        },
        sheet: {
          money: snap?.money ?? null,
          // Omit null sheet lists (e.g. unreadable collapsed skill headers) so SessionWriter preserves prior known rows instead of clearing them.
          ...(quests !== null ? { quests } : {}),
          ...(equip !== null ? { equip } : {}),
          ...(inv !== null ? { inv } : {}),
          ...(skills !== null ? { skills } : {}),
        },
        group,
        ...(qdone.length > 0 ? { qdone } : {}),
        ...(kills.length > 0 ? { kills } : {}),
        ...(arena ? { arena } : {}),
        ...(chat.length > 0 ? { chat } : {}),
        stream: { connected: true, events: this.#eventsCount, seq: this.#cursor ?? 0 },
      };

      if (this.#stopped || this.#writer.closed) return false;
      this.#writer.observeSample(sample);
      return true;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this.#log(`session sample skipped: ${msg}`);
      if (msg.includes("character switch refused") && this.#timer) {
        clearInterval(this.#timer);
        this.#timer = undefined;
      }
      return false;
    }
  }
}
