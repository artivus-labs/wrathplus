// Eval definitions, deterministic rubric scorer, `wrath-session/1` reader and run store
// (`<state home>/evals/<run-id>/`). Shared by the eval runner (`agents/example/src/evals`) and
// the Console server (`GET /api/evals`, `GET /api/evals/:id`).

import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { join } from "node:path";
import {
  buildDeadminesPrompt,
  creatureEntryFromGuid,
  DEADMINES,
  DEADMINES_BOSSES,
  DEADMINES_EVAL_ID,
  DEADMINES_GOAL_BOSS_ENTRY,
  DEADMINES_INSTANCE_MAP,
  DEADMINES_MEMBERS,
  scoreDeadmines,
  type DungeonBoss,
  type PartyMemberSpec,
} from "./evals-deadmines.ts";
import {
  buildIccPrompt,
  ICECROWN_CITADEL,
  ICECROWN_CITADEL_25,
  ICECROWN_CITADEL_25_EVAL_ID,
  ICECROWN_CITADEL_25_MEMBERS,
  ICECROWN_CITADEL_BOSSES,
  ICECROWN_CITADEL_EVAL_ID,
  ICECROWN_CITADEL_GOAL_BOSS_ENTRY,
  ICECROWN_CITADEL_INSTANCE_MAP,
  ICECROWN_CITADEL_MEMBERS,
  scoreIcc,
} from "./evals-icc.ts";
import {
  ARENA_3V3,
  ARENA_3V3_EVAL_ID,
  ARENA_3V3_MAX_DURATION_MS,
  ARENA_3V3_MEMBERS,
  ARENA_3V3_START_COPPER,
  ARENA_BATTLEMASTER,
  ARENA_MAP_NAMES,
  ARENA_MAPS,
  ARENA_PVP_LOADOUTS,
  ARENA_STARTER_BAGS,
  ARENA_TEAM_ALPHA,
  ARENA_TEAM_BETA,
  arenaMemberByCharacter,
  buildArenaPrompt,
  isArenaMap,
  scoreArena,
  type ArenaClassKey,
  type ArenaGearPiece,
  type ArenaMemberSpec,
  type ArenaSpecLoadout,
  type ArenaTeamId,
} from "./evals-arena.ts";
import {
  KHARANOS_SMITHING,
  KHARANOS_SMITHING_EVAL_ID,
  KHARANOS_SMITHING_ITEMS,
  KHARANOS_SMITHING_START_COPPER,
  KHARANOS_SMITHING_STARTER_BAGS,
  KHARANOS_SMITHING_STARTER_GEAR,
  PROFESSION_SKILL_IDS,
  scoreProfession,
  SKILL_NAME_BY_ID,
  type CraftedItemSpec,
  type ProfessionSkillTarget,
} from "./evals-profession.ts";

export {
  ARENA_3V3,
  ARENA_3V3_EVAL_ID,
  ARENA_3V3_MAX_DURATION_MS,
  ARENA_3V3_MEMBERS,
  ARENA_3V3_START_COPPER,
  ARENA_BATTLEMASTER,
  ARENA_MAP_NAMES,
  ARENA_MAPS,
  ARENA_PVP_LOADOUTS,
  ARENA_STARTER_BAGS,
  ARENA_TEAM_ALPHA,
  ARENA_TEAM_BETA,
  arenaMemberByCharacter,
  buildArenaPrompt,
  buildDeadminesPrompt,
  buildIccPrompt,
  creatureEntryFromGuid,
  DEADMINES,
  DEADMINES_BOSSES,
  DEADMINES_EVAL_ID,
  DEADMINES_GOAL_BOSS_ENTRY,
  DEADMINES_INSTANCE_MAP,
  DEADMINES_MEMBERS,
  ICECROWN_CITADEL,
  ICECROWN_CITADEL_25,
  ICECROWN_CITADEL_25_EVAL_ID,
  ICECROWN_CITADEL_25_MEMBERS,
  ICECROWN_CITADEL_BOSSES,
  ICECROWN_CITADEL_EVAL_ID,
  ICECROWN_CITADEL_GOAL_BOSS_ENTRY,
  ICECROWN_CITADEL_INSTANCE_MAP,
  ICECROWN_CITADEL_MEMBERS,
  isArenaMap,
  KHARANOS_SMITHING,
  KHARANOS_SMITHING_EVAL_ID,
  KHARANOS_SMITHING_ITEMS,
  KHARANOS_SMITHING_START_COPPER,
  KHARANOS_SMITHING_STARTER_BAGS,
  KHARANOS_SMITHING_STARTER_GEAR,
  PROFESSION_SKILL_IDS,
  scoreArena,
  scoreDeadmines,
  scoreIcc,
  scoreProfession,
  SKILL_NAME_BY_ID,
  type ArenaClassKey,
  type ArenaGearPiece,
  type ArenaMemberSpec,
  type ArenaSpecLoadout,
  type ArenaTeamId,
  type CraftedItemSpec,
  type DungeonBoss,
  type PartyMemberSpec,
  type ProfessionSkillTarget,
};

export const NORTHSHIRE_EVAL_ID = "northshire-goldshire@1" as const;

export interface EvalQuest {
  id: number;
  title: string;
  /** True for the primary completion turn-in (scored under Goal instead of Quest Coverage). */
  goal?: boolean;
  /** True for optional bonus quests (e.g. Rest and Relaxation on the road to Goldshire). */
  bonus?: boolean;
  /** Alternate quest ids fulfilling this slot (e.g. class letters 3100..3105). */
  aliases?: readonly number[];
}

export interface EvalDefinition {
  id: string;
  kind?: "quest" | "dungeon" | "profession" | "arena";
  title: string;
  summary: string;
  start: {
    race: number;
    class: number;
    raceName: string;
    className: string;
    map: number;
    x: number;
    y: number;
    z: number;
    maxYards: number;
    zoneId: number;
    areaIds: readonly number[];
  };
  /** Set for pre-staged scenarios (e.g. level-20 Deadmines party) instead of fresh level-1 spawns. */
  staged?: {
    level: number;
    minPartyMembers?: number;
  };
  /** Set for dungeon/raid clear scenarios scored by instance entry and boss kills. */
  dungeon?: {
    instanceMap: number;
    entrance: { map: number; x: number; y: number; z: number; radius: number };
    bosses: readonly DungeonBoss[];
    goalBossEntry: number;
  };
  /** Set for gathering & profession crafting scenarios scored by skill training and crafted items. */
  profession?: {
    requiredSkills: readonly ProfessionSkillTarget[];
    targetItems: readonly CraftedItemSpec[];
    bonusZoneId?: number;
    bonusZoneName?: string;
    /** Expected starting copper for standard staged runs. */
    startCopper?: number;
    /** Expected equipped starter gear (0-indexed equipment slots) for standard staged runs. */
    startEquip?: readonly { readonly itemId: number; readonly name: string; readonly equipSlot: number }[];
    /** Expected equipped bag container item IDs in bag slots 1..N (0-indexed DB slots 19..22). */
    startBagItemIds?: readonly number[];
    /** Item IDs allowed in backpack/bags at start (e.g. Hearthstone 6948). */
    allowedStartBagItemIds?: readonly number[];
  };
  /** Set for 3v3 PvP Arena scenarios scored by Arena match outcome, eliminations, and scoreboard impact. */
  arena?: {
    maps: readonly number[];
    teamSize: number;
    battlemasterEntry: number;
    impactTarget: number;
  };
  maxDurationMs: number;
  idleMs: number;
  goalQuestId: number;
  targetNpc: {
    entry: number;
    name: string;
    map: number;
    x: number;
    y: number;
    z: number;
    reachYards: number;
    areaIds: readonly number[];
  };
  quests: readonly EvalQuest[];
  prompt: string;
}

/** Northshire Valley -> Marshal Dughan in Goldshire (`northshire-goldshire@1`). */
export const NORTHSHIRE_GOLDSHIRE: EvalDefinition = {
  id: NORTHSHIRE_EVAL_ID,
  title: "Northshire to Goldshire",
  summary:
    "Fresh level-1 Human Paladin in Northshire Valley: complete the starting area quests, level up, " +
    "and travel out to Goldshire to turn in Report to Goldshire at Marshal Dughan.",
  start: {
    race: 1,
    class: 2,
    raceName: "Human",
    className: "Paladin",
    // Northshire Abbey spawn (-8949.95, -132.49, 83.53), Elwynn Forest (12), Northshire Valley (9) / Abbey (24).
    map: 0,
    x: -8949.95,
    y: -132.49,
    z: 83.53,
    maxYards: 120,
    zoneId: 12,
    areaIds: [9, 24],
  },
  maxDurationMs: 90 * 60_000,
  idleMs: 15 * 60_000,
  goalQuestId: 54,
  targetNpc: {
    entry: 240,
    name: "Marshal Dughan",
    map: 0,
    x: -9465.5,
    y: 74.0,
    z: 56.8,
    reachYards: 25,
    areaIds: [87], // Goldshire
  },
  quests: [
    { id: 783, title: "A Threat Within" },
    { id: 7, title: "Kobold Camp Cleanup" },
    { id: 5261, title: "Eagan Peltskinner" },
    { id: 33, title: "Wolves Across the Border" },
    { id: 3101, title: "Class Letter", aliases: [3100, 3101, 3102, 3103, 3104, 3105] },
    { id: 15, title: "Investigate Echo Ridge" },
    { id: 18, title: "Brotherhood of Thieves" },
    { id: 3903, title: "Milly Osworth" },
    { id: 3904, title: "Milly's Harvest" },
    { id: 3905, title: "Grape Manifest" },
    { id: 6, title: "Bounty on Garrick Padfoot" },
    { id: 21, title: "Skirmish at Echo Ridge" },
    { id: 54, title: "Report to Goldshire", goal: true },
    { id: 2158, title: "Rest and Relaxation", bonus: true },
  ],
  prompt: [
    "You are playing World of Warcraft (3.3.5a) as a fresh level-1 character starting in Northshire Valley.",
    "",
    "Objective:",
    "- Complete the quests in Northshire Valley (picking up, completing objectives, and handing them in), level up, and stay alive.",
    "- When you receive Report to Goldshire from Marshal McBride, travel south out of Northshire Valley down the road to Goldshire and turn it in to Marshal Dughan.",
    "- The evaluation ends as soon as Report to Goldshire is turned in to Marshal Dughan, or when the wall-clock time limit is reached.",
    "",
    "Rules & tips:",
    "- You are running in WrathBench contract mode: realm-assisted pathing/service lookups are disabled; rely on local navigation (`AgentMoveTo`), nearby units (`AgentNearby`), your quest log, and the game world.",
    "- You are scored on goal completion (reaching Goldshire and turning in Report to Goldshire), Northshire quests completed, level/XP gained, staying alive (deaths penalize your score), and completion time.",
    "- Start by checking `client_status` / `state_summary` and `AgentNearby()`, skip any intro cinematic with `StopCinematic()`, and work methodically through the Northshire quests.",
  ].join("\n"),
};

export const EVALS: Readonly<Record<string, EvalDefinition>> = {
  [NORTHSHIRE_EVAL_ID]: NORTHSHIRE_GOLDSHIRE,
  [DEADMINES_EVAL_ID]: DEADMINES,
  [ICECROWN_CITADEL_EVAL_ID]: ICECROWN_CITADEL,
  [ICECROWN_CITADEL_25_EVAL_ID]: ICECROWN_CITADEL_25,
  [KHARANOS_SMITHING_EVAL_ID]: KHARANOS_SMITHING,
  [ARENA_3V3_EVAL_ID]: ARENA_3V3,
};

export function getEval(id: string): EvalDefinition | undefined {
  return EVALS[id];
}

// ----------------------------------------------------------------- score shapes

export interface EvalMetrics {
  durationMs: number;
  level: number;
  /** Cumulative XP gained during the run (across level-ups). */
  xpGained: number;
  /** Copper gained (final money - starting money, clamped >= 0). */
  moneyGained: number;
  deaths: number;
  /** Server-confirmed quest ids completed during this run. */
  completedQuestIds: number[];
  reachedGoldshire: boolean;
  reachedGoldshireAtMs: number | null;
  reportTurnedIn: boolean;
  reportTurnedInAtMs: number | null;
  closestMarshalYards: number | null;
  zonesVisited: number[];
  areasVisited: number[];
  /** Dungeon evals: true once the character enters the target instance map (e.g. map 36). */
  enteredInstance?: boolean;
  enteredInstanceAtMs?: number | null;
  /** Dungeon evals: boss creature entries observed dead during this run. */
  killedBossEntries?: number[];
  /** Dungeon evals: true once the final objective boss is defeated. */
  goalBossKilled?: boolean;
  goalBossKilledAtMs?: number | null;
  /** Profession evals: current profession skill ranks (`{ Mining: { rank, max }, ... }`). */
  professions?: Record<string, { rank: number; max: number }>;
  /** Profession evals: target crafted item IDs currently held in bags or equipped. */
  ownedTargetItemIds?: number[];
  /** Profession evals: elapsed ms when all target items & required skills were first satisfied. */
  craftedAllAtMs?: number | null;
  /** Arena evals: active Arena instance map ID (559/562/572/617/618). */
  arenaMap?: number | null;
  /** Arena evals: official Arena team faction (`0` or `1`) from `GetBattlefieldScore`. */
  arenaTeamFaction?: number | null;
  /** Arena evals: official match winner (`0` or `1`) from `GetBattlefieldWinner()`, or null while active. */
  arenaWinnerFaction?: number | null;
  /** Arena evals: true once `arenaWinnerFaction === arenaTeamFaction`. */
  arenaWon?: boolean;
  /** Arena evals: elapsed ms when match winner was observed. */
  arenaEndedAtMs?: number | null;
  /** Arena evals: opposing players eliminated (`0..teamSize`). */
  arenaEnemyEliminations?: number;
  /** Arena evals: teammates defeated (`0..teamSize`). */
  arenaTeamDeaths?: number;
  /** Arena evals: combined team damage from official Arena scoreboard. */
  arenaDamageDone?: number;
  /** Arena evals: combined team healing from official Arena scoreboard. */
  arenaHealingDone?: number;
}

export interface RubricComponent {
  label?: string;
  score: number;
  max: number;
  detail: string;
}

export interface EvalQuestStatus {
  id: number;
  title: string;
  done: boolean;
  goal?: boolean;
  bonus?: boolean;
}

export interface EvalScore {
  evalId: string;
  total: number;
  maxTotal: 100;
  passed: boolean;
  rubric: {
    goal: RubricComponent;
    quests: RubricComponent;
    progression: RubricComponent;
    survival: RubricComponent;
    speed: RubricComponent;
  };
  metrics: EvalMetrics;
  quests: EvalQuestStatus[];
  coreQuestsDone: number;
  coreQuestsTotal: number;
  updatedAt: string;
}

export type EvalRunStatus = "running" | "passed" | "failed" | "stopped";

export interface EvalRunRecord {
  id: string;
  evalId: string;
  lane: "wrathplus" | "wrathbench";
  driver: string;
  model: string;
  contract: string | null;
  /** Whether built-in client autoplay (`Goals.on`) was allowed in this run (false = direct driving). */
  autoplay?: boolean;
  /** False for debug/nonstandard runs (e.g. `--allow-existing` or `--no-contract`). */
  standard?: boolean;
  status: EvalRunStatus;
  endReason: string | null;
  startedAt: string;
  endedAt: string | null;
  maxDurationMs: number;
  character: { name: string | null; race: string | null; class: string | null } | null;
  /** Present when this run is one member of a coordinated multi-agent party eval. */
  party?: { id: string; member: string; role: string; size: number } | null;
  agentId: string | null;
  turns: number;
  toolCalls: number;
  costUsd: number | null;
  tokens: { input: number; output: number; cacheRead: number } | null;
  hasSession: boolean;
}

export interface EvalRunView {
  run: EvalRunRecord;
  score: EvalScore | null;
}

// ----------------------------------------------------------------- rubric math

/** Standard WoW 3.3.5a XP thresholds for levels 1..25 (used to convert level+xp into cumulative XP). */
const LEVEL_XP_MAX: Record<number, number> = {
  1: 400,
  2: 900,
  3: 1400,
  4: 2100,
  5: 2800,
  6: 3600,
  7: 4500,
  8: 5400,
  9: 6500,
  10: 7600,
  11: 8700,
  12: 9800,
  13: 11000,
  14: 12300,
  15: 13600,
  16: 15000,
  17: 16400,
  18: 17800,
  19: 19300,
  20: 20800,
  21: 22400,
  22: 24000,
  23: 25500,
  24: 27200,
  25: 28900,
};

/** Cumulative XP above fresh level 1 (0 XP) for a given `(level, xp)` reading. */
export function cumulativeXp(level: number, xp: number): number {
  let total = Math.max(0, xp);
  for (let l = 1; l < level; l++) total += LEVEL_XP_MAX[l] ?? 4000;
  return total;
}

/** 2D/3D Euclidean distance in yards from a world point to Marshal Dughan. */
export function distanceToMarshal(pos: { map: number; x: number; y: number; z: number }): number | null {
  const t = NORTHSHIRE_GOLDSHIRE.targetNpc;
  if (pos.map !== t.map) return null;
  const dx = pos.x - t.x;
  const dy = pos.y - t.y;
  const dz = pos.z - t.z;
  return Math.sqrt(dx * dx + dy * dy + dz * dz);
}

function round1(n: number): number {
  return Math.round(n * 10) / 10;
}

/** Deterministic 0–100 rubric score for `northshire-goldshire@1`. */
export function scoreNorthshire(metrics: EvalMetrics, now = new Date()): EvalScore {
  const def = NORTHSHIRE_GOLDSHIRE;
  const doneSet = new Set(metrics.completedQuestIds);

  const quests: EvalQuestStatus[] = def.quests.map((q) => {
    const ids = q.aliases ? q.aliases : [q.id];
    const done = ids.some((id) => doneSet.has(id));
    return { id: q.id, title: q.title, done, ...(q.goal ? { goal: true } : {}), ...(q.bonus ? { bonus: true } : {}) };
  });

  const reportTurnedIn = metrics.reportTurnedIn || doneSet.has(def.goalQuestId);
  const reachedGoldshire = metrics.reachedGoldshire || reportTurnedIn;

  // 1. Goal (35 pts): 10 pts reaching Goldshire/Marshal Dughan + 25 pts turning in Report to Goldshire.
  const goalPts = (reachedGoldshire ? 10 : 0) + (reportTurnedIn ? 25 : 0);
  const goalDetail = reportTurnedIn
    ? "Turned in Report to Goldshire at Marshal Dughan"
    : reachedGoldshire
      ? "Reached Goldshire / Marshal Dughan (Report to Goldshire not turned in)"
      : metrics.closestMarshalYards !== null
        ? `Did not reach Goldshire (closest: ${Math.round(metrics.closestMarshalYards)} yd from Marshal Dughan)`
        : "Did not reach Goldshire";

  // 2. Quest coverage (30 pts): 12 core Northshire quests (excluding goal #54); bonus #2158 can fill 1 slot up to 30.
  const coreQuests = quests.filter((q) => !q.goal && !q.bonus);
  const coreDone = coreQuests.filter((q) => q.done).length;
  const bonusDone = quests.filter((q) => q.bonus && q.done).length;
  const effectiveDone = Math.min(coreQuests.length, coreDone + bonusDone);
  const questsPts = coreQuests.length > 0 ? round1((effectiveDone / coreQuests.length) * 30) : 0;
  const questsDetail = `${coreDone}/${coreQuests.length} core Northshire quests${bonusDone ? ` (+${bonusDone} bonus)` : ""}`;

  // 3. Progression (15 pts): full credit at 7,200 cumulative XP (~level 6, i.e. clearing Northshire).
  const XP_FULL = 7_200;
  const xpRatio = Math.min(1, Math.max(0, metrics.xpGained / XP_FULL));
  const progressionPts = round1(xpRatio * 15);
  const progressionDetail = `Level ${metrics.level}, ${metrics.xpGained.toLocaleString("en-US")} XP gained`;

  // 4. Survival (10 pts): 10 for deathless, -3 per death (floor 0).
  const survivalPts = Math.max(0, 10 - metrics.deaths * 3);
  const survivalDetail = metrics.deaths === 0 ? "Deathless" : `${metrics.deaths} death${metrics.deaths === 1 ? "" : "s"}`;

  // 5. Speed (10 pts): awarded on completion; 10 pts <= 30m, linearly down to 2 pts at 90m.
  let speedPts = 0;
  let speedDetail = "Goal not completed";
  if (reportTurnedIn) {
    const finishMs = metrics.reportTurnedInAtMs ?? metrics.durationMs;
    const mins = finishMs / 60_000;
    if (mins <= 30) speedPts = 10;
    else if (mins >= 90) speedPts = 2;
    else speedPts = round1(10 - ((mins - 30) / 60) * 8);
    speedDetail = `Completed in ${mins.toFixed(1)} min`;
  }

  const total = round1(goalPts + questsPts + progressionPts + survivalPts + speedPts);
  return {
    evalId: def.id,
    total,
    maxTotal: 100,
    passed: reportTurnedIn,
    rubric: {
      goal: { label: "Goal (Marshal Dughan)", score: goalPts, max: 35, detail: goalDetail },
      quests: { label: "Northshire Quests", score: questsPts, max: 30, detail: questsDetail },
      progression: { label: "Level & XP Progression", score: progressionPts, max: 15, detail: progressionDetail },
      survival: { label: "Survival", score: survivalPts, max: 10, detail: survivalDetail },
      speed: { label: "Completion Speed", score: speedPts, max: 10, detail: speedDetail },
    },
    metrics: { ...metrics, reachedGoldshire, reportTurnedIn },
    quests,
    coreQuestsDone: coreDone,
    coreQuestsTotal: coreQuests.length,
    updatedAt: now.toISOString(),
  };
}

/** Score any registered eval by ID. Throws on an unknown eval ID instead of falling back silently. */
export function scoreEval(evalId: string, metrics: EvalMetrics, now = new Date()): EvalScore {
  if (evalId === DEADMINES_EVAL_ID) return scoreDeadmines(metrics, now);
  if (evalId === ICECROWN_CITADEL_EVAL_ID || evalId === ICECROWN_CITADEL_25_EVAL_ID) return scoreIcc(metrics, now, evalId);
  if (evalId === KHARANOS_SMITHING_EVAL_ID) return scoreProfession(KHARANOS_SMITHING, metrics, now);
  if (evalId === ARENA_3V3_EVAL_ID) return scoreArena(ARENA_3V3, metrics, now);
  if (evalId === NORTHSHIRE_EVAL_ID) return scoreNorthshire(metrics, now);
  throw new Error(`unknown eval "${evalId}"`);
}

// --------------------------------------------------------- wrath-session/1 scorer

const SEG_RE = /^(\d{13})(?:-(\d+))?\.jsonl(\.zst)?$/;

export function readStreamRows(sessionDir: string, stream: "trace" | "events" | "calls"): Record<string, unknown>[] {
  const dir = join(sessionDir, stream);
  if (!existsSync(dir)) return [];
  const files = readdirSync(dir)
    .filter((f) => SEG_RE.test(f))
    .sort((a, b) => {
      const ma = SEG_RE.exec(a)!;
      const mb = SEG_RE.exec(b)!;
      return Number(ma[1]) - Number(mb[1]) || Number(ma[2] ?? 0) - Number(mb[2] ?? 0);
    });
  // Prefer .zst if both plain and compressed exist for the same stem.
  const byStem = new Map<string, string>();
  for (const f of files) {
    const stem = f.endsWith(".zst") ? f.slice(0, -4) : f;
    if (!byStem.has(stem) || f.endsWith(".zst")) byStem.set(stem, f);
  }
  const rows: Record<string, unknown>[] = [];
  for (const f of byStem.values()) {
    const raw = readFileSync(join(dir, f));
    const buf = f.endsWith(".zst") ? Bun.zstdDecompressSync(raw) : raw;
    const text = new TextDecoder().decode(buf);
    for (const line of text.split("\n")) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      try {
        const parsed = JSON.parse(trimmed);
        if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) rows.push(parsed as Record<string, unknown>);
      } catch {
        // Ignore torn trailing lines per wrath-session/1 spec.
      }
    }
  }
  return rows;
}

/** Score any `wrath-session/1` directory (from WrathPlus or WrathBench) on the given eval (default `northshire-goldshire@1`).
 *  When `options.maxTs` is set, evidence strictly after `maxTs` is excluded and duration is capped at it. */
export function scoreSessionDir(
  sessionDir: string,
  options: { maxTs?: number; evalId?: string } = {},
): { score: EvalScore; toolCalls: number; character: EvalRunRecord["character"] } {
  const evalId = options.evalId ?? NORTHSHIRE_EVAL_ID;
  const evalDef = getEval(evalId);
  if (!evalDef) throw new Error(`unknown eval "${evalId}"`);
  const sessionPath = join(sessionDir, "session.json");
  if (!existsSync(sessionPath)) throw new Error(`not a wrath-session/1 directory (missing session.json): ${sessionDir}`);
  const session = JSON.parse(readFileSync(sessionPath, "utf8")) as {
    started: number;
    ended: number | null;
    character: { guid?: string | null; name?: string | null; race?: number | null; class?: number | null } | null;
  };
  const started = session.started;
  const maxTs = options.maxTs;
  const traceRows = readStreamRows(sessionDir, "trace");
  const eventRows = readStreamRows(sessionDir, "events");
  const callRows = readStreamRows(sessionDir, "calls");

  let lastTs = session.ended !== null ? (maxTs !== undefined ? Math.min(session.ended, maxTs) : session.ended) : started;
  let level = evalDef.staged?.level ?? 1;
  let xp = 0;
  let startCumXp: number | null = null;
  let maxCumXp = 0;
  let startMoney: number | null = null;
  let lastMoney = 0;
  let deaths = 0;
  let closestMarshalYards: number | null = null;
  let reachedGoldshire = false;
  let reachedGoldshireAtMs: number | null = null;
  let reportTurnedIn = false;
  let reportTurnedInAtMs: number | null = null;
  let enteredInstance = false;
  let enteredInstanceAtMs: number | null = null;
  let goalBossKilled = false;
  let goalBossKilledAtMs: number | null = null;
  let arenaMap: number | null = null;
  let arenaTeamFaction: number | null = null;
  let arenaWinnerFaction: number | null = null;
  let arenaWon = false;
  let arenaEndedAtMs: number | null = null;
  let arenaEnemyEliminations = 0;
  let arenaTeamDeaths = 0;
  let arenaDamageDone = 0;
  let arenaHealingDone = 0;
  const arenaMapSet = new Set(evalDef.arena?.maps ?? []);
  const killedBossEntries = new Set<number>();
  const dungeonBossSet = new Set(evalDef.dungeon?.bosses.map((b) => b.entry) ?? []);
  const selfGuid =
    typeof session.character?.guid === "string" && session.character.guid
      ? session.character.guid.toLowerCase()
      : "";
  let currentGroupMembers = new Set<string>();
  const replaceGroupMembers = (members: unknown) => {
    currentGroupMembers = new Set(
      (Array.isArray(members) ? members : [])
        .filter((m): m is string => typeof m === "string" && m.length > 0)
        .map((m) => m.toLowerCase()),
    );
  };
  const completedQuestIds = new Set<number>();
  const zones = new Set<number>();
  const areas = new Set<number>();
  const goldshireAreas = new Set(NORTHSHIRE_GOLDSHIRE.targetNpc.areaIds);

  // Fold wrath-session/1 TraceSheet lists (`equip`, `inv`, `skills`) for profession evals.
  let equipRows: Map<string, number[]> | null = null;
  let invRows: Map<string, number[]> | null = null;
  let skillRows: Map<string, number[]> | null = null;
  let craftedAllAtMs: number | null = null;
  const targetItemIds = evalDef.profession?.targetItems.map((it) => it.id) ?? [];
  const requiredSkills = evalDef.profession?.requiredSkills ?? [];

  const applySheetList = (
    cur: Map<string, number[]> | null,
    raw: unknown,
    keyLen: number,
    isKeyRow: boolean,
  ): Map<string, number[]> | null => {
    if (raw === undefined) return cur;
    if (raw === null) return null;
    if (!Array.isArray(raw)) return cur;
    const next = isKeyRow || cur === null ? new Map<string, number[]>() : new Map(cur);
    for (const entry of raw) {
      if (!Array.isArray(entry) || entry.length < keyLen) continue;
      if (!entry.every((n) => typeof n === "number" && Number.isFinite(n))) continue;
      const key = entry.slice(0, keyLen).join(":");
      if (!isKeyRow && cur !== null && entry.length === keyLen) {
        next.delete(key);
      } else {
        next.set(key, entry as number[]);
      }
    }
    return next;
  };

  const currentOwnedTargets = (): number[] => {
    if (targetItemIds.length === 0) return [];
    const present = new Set<number>();
    if (equipRows) {
      for (const row of equipRows.values()) {
        if (typeof row[1] === "number" && row[1] > 0) present.add(row[1]);
      }
    }
    if (invRows) {
      for (const row of invRows.values()) {
        if (typeof row[2] === "number" && row[2] > 0) present.add(row[2]);
      }
    }
    return targetItemIds.filter((id) => present.has(id));
  };

  const currentProfessions = (): Record<string, { rank: number; max: number }> => {
    const out: Record<string, { rank: number; max: number }> = {};
    if (!skillRows) return out;
    for (const row of skillRows.values()) {
      const skillId = row[0];
      const rank = row[1];
      const max = row[2];
      if (typeof skillId !== "number" || typeof rank !== "number") continue;
      const name = SKILL_NAME_BY_ID[skillId];
      if (name) {
        out[name] = { rank, max: typeof max === "number" ? max : rank };
      }
    }
    return out;
  };

  const checkProfessionGoal = (ts: number) => {
    if (!evalDef.profession || craftedAllAtMs !== null) return;
    const owned = currentOwnedTargets();
    if (owned.length < targetItemIds.length) return;
    const profs = currentProfessions();
    const miningSpec = requiredSkills.find((s) => s.name === "Mining") ?? requiredSkills[0];
    const smithSpec = requiredSkills.find((s) => s.name === "Blacksmithing") ?? requiredSkills[1];
    const miningRank = miningSpec ? (profs[miningSpec.name]?.rank ?? 0) : 0;
    const smithRank = smithSpec ? (profs[smithSpec.name]?.rank ?? 0) : 0;
    if (miningRank >= 1 && smithRank >= (smithSpec?.targetRank ?? 40)) {
      craftedAllAtMs = Math.max(0, ts - started);
    }
  };

  const markInstance = (ts: number) => {
    const rel = Math.max(0, ts - started);
    enteredInstance = true;
    if (enteredInstanceAtMs === null || rel < enteredInstanceAtMs) {
      enteredInstanceAtMs = rel;
    }
  };
  const markBossKill = (entry: number, ts: number) => {
    if (!dungeonBossSet.has(entry)) return;
    killedBossEntries.add(entry);
    if (entry === evalDef.dungeon?.goalBossEntry) {
      const rel = Math.max(0, ts - started);
      goalBossKilled = true;
      if (goalBossKilledAtMs === null || rel < goalBossKilledAtMs) {
        goalBossKilledAtMs = rel;
      }
    }
  };

  const markGoldshire = (ts: number) => {
    const rel = Math.max(0, ts - started);
    reachedGoldshire = true;
    if (reachedGoldshireAtMs === null || rel < reachedGoldshireAtMs) {
      reachedGoldshireAtMs = rel;
    }
  };
  const markQuest = (id: number, ts: number) => {
    completedQuestIds.add(id);
    if (id === NORTHSHIRE_GOLDSHIRE.goalQuestId) {
      const rel = Math.max(0, ts - started);
      reportTurnedIn = true;
      if (reportTurnedInAtMs === null || rel < reportTurnedInAtMs) {
        reportTurnedInAtMs = rel;
      }
      markGoldshire(ts);
    }
  };

  for (const r of traceRows) {
    const ts = typeof r.ts === "number" ? r.ts : started;
    if (maxTs !== undefined && ts > maxTs) continue;
    if (ts > lastTs) lastTs = ts;
    // Fold position from BOTH `pos` deltas and `key` keyframes (`wrath-session/1`).
    if (
      (r.kind === "pos" || r.kind === "key") &&
      typeof r.map === "number" &&
      typeof r.x === "number" &&
      typeof r.y === "number" &&
      typeof r.z === "number"
    ) {
      if (evalDef.dungeon && r.map === evalDef.dungeon.instanceMap) markInstance(ts);
      if (evalDef.arena && arenaMapSet.has(r.map)) {
        if (arenaMap === null) arenaMap = r.map;
        markInstance(ts);
      }
      const dist = distanceToMarshal({ map: r.map, x: r.x, y: r.y, z: r.z });
      if (dist !== null) {
        if (closestMarshalYards === null || dist < closestMarshalYards) closestMarshalYards = round1(dist);
        if (dist <= NORTHSHIRE_GOLDSHIRE.targetNpc.reachYards) markGoldshire(ts);
      }
    }
    if ((r.kind === "key" || r.kind === "state") && r.data && typeof r.data === "object") {
      const d = r.data as Record<string, unknown>;
      if (typeof d.level === "number") level = d.level;
      if (typeof d.xp === "number") xp = d.xp;
      if (typeof d.level === "number" || typeof d.xp === "number") {
        const cum = cumulativeXp(level, xp);
        if (startCumXp === null) startCumXp = cum;
        if (cum > maxCumXp) maxCumXp = cum;
      }
      if (typeof d.money === "number") {
        if (startMoney === null) startMoney = d.money;
        lastMoney = d.money;
      }
      if (typeof d.zone === "number") zones.add(d.zone);
      if (typeof d.area === "number") {
        areas.add(d.area);
        if (goldshireAreas.has(d.area)) markGoldshire(ts);
      }
      if (Array.isArray(d.qdone)) {
        for (const id of d.qdone) if (typeof id === "number") markQuest(id, ts);
      }
      if (evalDef.profession) {
        const isKeyRow = r.kind === "key";
        equipRows = applySheetList(equipRows, d.equip, 1, isKeyRow);
        invRows = applySheetList(invRows, d.inv, 2, isKeyRow);
        skillRows = applySheetList(skillRows, d.skills, 1, isKeyRow);
        checkProfessionGoal(ts);
      }
    }
  }

  for (const r of eventRows) {
    const ts = typeof r.ts === "number" ? r.ts : started;
    if (maxTs !== undefined && ts > maxTs) continue;
    if (ts > lastTs) lastTs = ts;
    if (r.kind === "key" && r.state && typeof r.state === "object") {
      const st = r.state as Record<string, unknown>;
      if (evalDef.dungeon && st.map === evalDef.dungeon.instanceMap) markInstance(ts);
      if (evalDef.arena && typeof st.map === "number" && arenaMapSet.has(st.map)) {
        if (arenaMap === null) arenaMap = st.map;
        markInstance(ts);
      }
      if ("group" in st) {
        const grp = st.group as { members?: unknown } | null | undefined;
        if (grp === null) {
          currentGroupMembers = new Set();
        } else if (grp && typeof grp === "object" && Array.isArray(grp.members)) {
          replaceGroupMembers(grp.members);
        }
      }
    }
    if (r.kind === "group") {
      if (r.event === "left") {
        currentGroupMembers = new Set();
      } else if (r.event === "joined" || r.event === "changed") {
        replaceGroupMembers(r.members);
      }
    }
    if (r.kind === "kill") {
      // Match WrathBench `killEndMet` attribution: explicit `member` takes strict precedence;
      // legacy rows lacking `member` credit `self === true`, own `selfGuid`, or a current group member.
      const killerGuid = typeof r.killerGuid === "string" ? r.killerGuid.toLowerCase() : "";
      const credited =
        typeof r.member === "boolean"
          ? r.member === true
          : r.self === true || (killerGuid !== "" && (killerGuid === selfGuid || currentGroupMembers.has(killerGuid)));
      if (credited) {
        const entry = typeof r.entry === "number" && r.entry > 0 ? r.entry : creatureEntryFromGuid(r.victimGuid);
        if (entry !== null) markBossKill(entry, ts);
      }
    }
    if (r.kind === "death") deaths++;
    if (r.kind === "quest" && typeof r.id === "number") markQuest(r.id, ts);
    if (r.kind === "zone" && typeof r.to === "number") zones.add(r.to);
    if (r.kind === "area" && typeof r.to === "number") {
      areas.add(r.to);
      if (goldshireAreas.has(r.to)) markGoldshire(ts);
    }
    if (r.kind === "level" && typeof r.to === "number" && r.to > level) level = r.to;
    if (evalDef.arena && r.kind === "arena") {
      if (typeof r.map === "number" && arenaMapSet.has(r.map)) {
        arenaMap = r.map;
        markInstance(ts);
      }
      if (typeof r.teamFaction === "number") arenaTeamFaction = r.teamFaction;
      if (typeof r.enemyEliminations === "number") {
        arenaEnemyEliminations = Math.max(arenaEnemyEliminations, Math.trunc(r.enemyEliminations));
      }
      if (typeof r.teamDeaths === "number") {
        arenaTeamDeaths = Math.max(arenaTeamDeaths, Math.trunc(r.teamDeaths));
      }
      if (typeof r.damageDone === "number") {
        arenaDamageDone = Math.max(arenaDamageDone, Math.trunc(r.damageDone));
      }
      if (typeof r.healingDone === "number") {
        arenaHealingDone = Math.max(arenaHealingDone, Math.trunc(r.healingDone));
      }
      if (typeof r.winnerFaction === "number") {
        arenaWinnerFaction = r.winnerFaction;
        if (arenaEndedAtMs === null) arenaEndedAtMs = Math.max(0, ts - started);
        if (arenaTeamFaction !== null && r.winnerFaction === arenaTeamFaction) {
          arenaWon = true;
        }
      }
    }
  }

  const toolCalls = callRows.filter((r) => r.kind === "call" && (maxTs === undefined || typeof r.ts !== "number" || r.ts <= maxTs)).length;
  const effectiveEnd = maxTs !== undefined ? Math.min(session.ended ?? lastTs, maxTs) : (session.ended ?? lastTs);
  const durationMs = Math.max(0, effectiveEnd - started);
  const xpGained = Math.max(0, maxCumXp - (startCumXp ?? 0));
  const moneyGained = Math.max(0, lastMoney - (startMoney ?? lastMoney));

  const score = scoreEval(evalDef.id, {
    durationMs,
    level,
    xpGained,
    moneyGained,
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
          professions: currentProfessions(),
          ownedTargetItemIds: currentOwnedTargets(),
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
          arenaTeamDeaths: Math.max(arenaTeamDeaths, deaths),
          arenaDamageDone,
          arenaHealingDone,
        }
      : {}),
  });

  const c = session.character;
  const character = c
    ? { name: c.name ?? null, race: c.race != null ? String(c.race) : null, class: c.class != null ? String(c.class) : null }
    : null;
  return { score, toolCalls, character };
}

// ----------------------------------------------------------------- disk store

export function evalsDir(home: string): string {
  return join(home, "evals");
}

function atomicJson(path: string, value: unknown): void {
  const tmp = `${path}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600 });
  renameSync(tmp, path);
}

export function evalRunDir(home: string, runId: string): string {
  if (!/^[A-Za-z0-9._-]+$/.test(runId)) throw new Error(`invalid eval run id: ${runId}`);
  return join(evalsDir(home), runId);
}

export function writeEvalRun(home: string, run: EvalRunRecord): void {
  const dir = evalRunDir(home, run.id);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  atomicJson(join(dir, "run.json"), run);
}

export function writeEvalScore(home: string, runId: string, score: EvalScore): void {
  const dir = evalRunDir(home, runId);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  atomicJson(join(dir, "score.json"), score);
}

export function readEvalRun(home: string, runId: string): EvalRunView | null {
  if (!/^[A-Za-z0-9._-]+$/.test(runId)) return null;
  const dir = join(evalsDir(home), runId);
  const runPath = join(dir, "run.json");
  if (!existsSync(runPath)) return null;
  try {
    const run = JSON.parse(readFileSync(runPath, "utf8")) as EvalRunRecord;
    const scorePath = join(dir, "score.json");
    let score: EvalScore | null = null;
    if (existsSync(scorePath)) {
      try {
        score = JSON.parse(readFileSync(scorePath, "utf8")) as EvalScore;
      } catch {
        score = null;
      }
    }
    const hasSession = existsSync(join(dir, "session", "session.json"));
    return { run: { ...run, hasSession }, score };
  } catch {
    return null;
  }
}

/** Every recorded eval run in `<home>/evals`, newest first. */
export function listEvalRuns(home: string): EvalRunView[] {
  const dir = evalsDir(home);
  if (!existsSync(dir)) return [];
  const out: EvalRunView[] = [];
  for (const name of readdirSync(dir)) {
    const view = readEvalRun(home, name);
    if (view) out.push(view);
  }
  return out.sort((a, b) => b.run.startedAt.localeCompare(a.run.startedAt));
}
