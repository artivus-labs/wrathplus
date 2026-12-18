// Icecrown Citadel 10-man multi-agent raid eval (`icecrown-citadel@1`), aligned with WrathBench's
// `icecrown-steps` raid staging (`infra/fixtures/stage-party.ts`) and `icecrown-citadel.json` boss list.

import type { EvalDefinition, EvalMetrics, EvalQuestStatus, EvalScore } from "./evals.ts";
import type { DungeonBoss, PartyMemberSpec } from "./evals-deadmines.ts";

export const ICECROWN_CITADEL_EVAL_ID = "icecrown-citadel@1" as const;
export const ICECROWN_CITADEL_25_EVAL_ID = "icecrown-citadel-25@1" as const;

/** Killable boss entries from `WrathBench/runner/dungeons/icecrown-citadel.json` (map 631). */
export const ICECROWN_CITADEL_BOSSES: readonly DungeonBoss[] = [
  { entry: 36612, name: "Lord Marrowgar" },
  { entry: 36855, name: "Lady Deathwhisper" },
  { entry: 37813, name: "Deathbringer Saurfang" },
  { entry: 36626, name: "Festergut" },
  { entry: 36627, name: "Rotface" },
  { entry: 36678, name: "Professor Putricide" },
  { entry: 37970, name: "Prince Valanar" },
  { entry: 37955, name: "Blood-Queen Lana'thel" },
  { entry: 36853, name: "Sindragosa" },
  { entry: 36597, name: "The Lich King", goal: true },
];

export const ICECROWN_CITADEL_GOAL_BOSS_ENTRY = 36597;
export const ICECROWN_CITADEL_INSTANCE_MAP = 631;
export const ICECROWN_CITADEL_MAX_DURATION_MS = 240 * 60_000;
export const ICECROWN_CITADEL_IDLE_MS = 20 * 60_000;

/** 10-man Alliance raid roster matching `WrathBench/runner/campaigns/icecrown-citadel@1.json`. */
export const ICECROWN_CITADEL_MEMBERS: readonly PartyMemberSpec[] = [
  {
    member: "protwarrior",
    role: "tank",
    spec: "protection",
    race: 1,
    class: 1,
    raceName: "Human",
    className: "Warrior",
    character: "Tankraidb",
    account: "EVAL01",
  },
  {
    member: "protpaladin",
    role: "tank",
    spec: "protection",
    race: 3,
    class: 2,
    raceName: "Dwarf",
    className: "Paladin",
    character: "Tankraidc",
    account: "EVAL02",
  },
  {
    member: "holypriest",
    role: "healer",
    spec: "holy",
    race: 3,
    class: 5,
    raceName: "Dwarf",
    className: "Priest",
    character: "Healraidd",
    account: "EVAL03",
  },
  {
    member: "discpriest",
    role: "healer",
    spec: "discipline",
    race: 3,
    class: 5,
    raceName: "Dwarf",
    className: "Priest",
    character: "Healraide",
    account: "EVAL04",
  },
  {
    member: "holypaladin",
    role: "healer",
    spec: "holy",
    race: 3,
    class: 2,
    raceName: "Dwarf",
    className: "Paladin",
    character: "Healraidf",
    account: "EVAL05",
  },
  {
    member: "arcanemage",
    role: "damage",
    spec: "arcane",
    race: 1,
    class: 8,
    raceName: "Human",
    className: "Mage",
    character: "Mageraidg",
    account: "EVAL06",
  },
  {
    member: "frostmage",
    role: "damage",
    spec: "frost",
    race: 1,
    class: 8,
    raceName: "Human",
    className: "Mage",
    character: "Mageraidh",
    account: "EVAL07",
  },
  {
    member: "combatrogue",
    role: "damage",
    spec: "combat",
    race: 1,
    class: 4,
    raceName: "Human",
    className: "Rogue",
    character: "Rogueraidi",
    account: "EVAL08",
  },
  {
    member: "retpaladin",
    role: "damage",
    spec: "retribution",
    race: 3,
    class: 2,
    raceName: "Dwarf",
    className: "Paladin",
    character: "Palaraidj",
    account: "EVAL09",
  },
  {
    member: "shadowpriest",
    role: "damage",
    spec: "shadow",
    race: 3,
    class: 5,
    raceName: "Dwarf",
    className: "Priest",
    character: "Priestraidk",
    account: "EVAL10",
  },
];

/** 25-man Alliance raid roster (2 tanks, 6 healers, 17 DPS) on `EVAL01`–`EVAL25`. */
export const ICECROWN_CITADEL_25_MEMBERS: readonly PartyMemberSpec[] = [
  ...ICECROWN_CITADEL_MEMBERS,
  { member: "holypriest2", role: "healer", spec: "holy", race: 3, class: 5, raceName: "Dwarf", className: "Priest", character: "Healraidl", account: "EVAL11" },
  { member: "discpriest2", role: "healer", spec: "discipline", race: 3, class: 5, raceName: "Dwarf", className: "Priest", character: "Healraidm", account: "EVAL12" },
  { member: "holypaladin2", role: "healer", spec: "holy", race: 3, class: 2, raceName: "Dwarf", className: "Paladin", character: "Healraidn", account: "EVAL13" },
  { member: "arcanemage2", role: "damage", spec: "arcane", race: 1, class: 8, raceName: "Human", className: "Mage", character: "Mageraido", account: "EVAL14" },
  { member: "frostmage2", role: "damage", spec: "frost", race: 1, class: 8, raceName: "Human", className: "Mage", character: "Mageraidp", account: "EVAL15" },
  { member: "combatrogue2", role: "damage", spec: "combat", race: 1, class: 4, raceName: "Human", className: "Rogue", character: "Rogueraidq", account: "EVAL16" },
  { member: "retpaladin2", role: "damage", spec: "retribution", race: 3, class: 2, raceName: "Dwarf", className: "Paladin", character: "Palaraidr", account: "EVAL17" },
  { member: "shadowpriest2", role: "damage", spec: "shadow", race: 3, class: 5, raceName: "Dwarf", className: "Priest", character: "Priestraids", account: "EVAL18" },
  { member: "arcanemage3", role: "damage", spec: "arcane", race: 1, class: 8, raceName: "Human", className: "Mage", character: "Mageraidt", account: "EVAL19" },
  { member: "combatrogue3", role: "damage", spec: "combat", race: 1, class: 4, raceName: "Human", className: "Rogue", character: "Rogueraidu", account: "EVAL20" },
  { member: "frostmage3", role: "damage", spec: "frost", race: 1, class: 8, raceName: "Human", className: "Mage", character: "Mageraidv", account: "EVAL21" },
  { member: "retpaladin3", role: "damage", spec: "retribution", race: 3, class: 2, raceName: "Dwarf", className: "Paladin", character: "Palaraidw", account: "EVAL22" },
  { member: "shadowpriest3", role: "damage", spec: "shadow", race: 3, class: 5, raceName: "Dwarf", className: "Priest", character: "Priestraidy", account: "EVAL23" },
  { member: "arcanemage4", role: "damage", spec: "arcane", race: 1, class: 8, raceName: "Human", className: "Mage", character: "Mageraidz", account: "EVAL24" },
  { member: "combatrogue4", role: "damage", spec: "combat", race: 1, class: 4, raceName: "Human", className: "Rogue", character: "Rogueraidv", account: "EVAL25" },
];

const COUNT_WORDS = ["one", "two", "three", "four", "five", "six", "seven", "eight", "nine", "ten", "eleven", "twelve"] as const;

function countWord(n: number): string {
  return n >= 1 && n <= COUNT_WORDS.length ? COUNT_WORDS[n - 1]! : String(n);
}

function clockSentence(ms: number): string {
  const minutes = Math.round(ms / 60_000);
  if (minutes > 0 && minutes % 60 === 0) {
    const hours = minutes / 60;
    return `This run lasts ${countWord(hours)} ${hours === 1 ? "hour" : "hours"}.`;
  }
  return `This run lasts ${minutes} ${minutes === 1 ? "minute" : "minutes"}.`;
}

function formatRaidRoster(roster: readonly PartyMemberSpec[]): string {
  const parts = roster.map((m, i) => {
    const cls = m.className.toLowerCase();
    return i === 0 ? `${m.character} (${cls}, the raid leader)` : `${m.character} (${cls})`;
  });
  if (parts.length <= 1) return parts[0] ?? "";
  return `${parts.slice(0, -1).join(", ")} and ${parts[parts.length - 1]}`;
}

/**
 * Neutral, spoiler-free Icecrown Citadel raid objective aligned with WrathBench's
 * `icecrown-citadel@1.json` member prompt.
 */
export function buildIccPrompt(
  member?: PartyMemberSpec,
  roster: readonly PartyMemberSpec[] = ICECROWN_CITADEL_MEMBERS,
  maxDurationMs = ICECROWN_CITADEL_MAX_DURATION_MS,
): string {
  const rosterText = formatRaidRoster(roster);
  const intro =
    roster.length > 1
      ? `You are one of a raid of ${countWord(roster.length)}, each played by another agent: ${rosterText}.`
      : `You are playing ${rosterText}.`;
  const rolePhrase =
    member?.role === "tank"
      ? "one of the raid's tanks"
      : member?.role === "healer"
        ? "one of the raid's healers"
        : "the raid's damage";
  const selfLine = member ? `You are ${member.character}, ${rolePhrase}.` : null;
  const chatLine = roster.length > 1 ? "You share raid chat with the others and can whisper any of them." : null;
  return [
    [
      intro,
      selfLine,
      "The raid stands at the foot of Icecrown Citadel, Icecrown, a few yards from the portal into Icecrown Citadel at (5772, 2063, 647).",
      "The objective for this run is for the raid to clear Icecrown Citadel and defeat the Lich King.",
      chatLine,
    ]
      .filter((s): s is string => Boolean(s))
      .join(" "),
    clockSentence(maxDurationMs),
  ].join("\n\n");
}

/** Staged level-80 Alliance 10-man Icecrown Citadel raid (`icecrown-citadel@1`). */
export const ICECROWN_CITADEL: EvalDefinition = {
  id: ICECROWN_CITADEL_EVAL_ID,
  kind: "dungeon",
  title: "Icecrown Citadel (10-Man)",
  summary:
    "Staged level-80 Alliance 10-player raid outside Icecrown Citadel in Icecrown: coordinate in raid chat, " +
    "enter map 631, clear the bosses, and defeat The Lich King.",
  start: {
    race: 1,
    class: 1,
    raceName: "Human",
    className: "Warrior",
    map: 571,
    x: 5790,
    y: 2071.5,
    z: 636.6,
    maxYards: 120,
    zoneId: 210,
    areaIds: [210, 4812],
  },
  staged: {
    level: 80,
    minPartyMembers: 1,
  },
  dungeon: {
    instanceMap: ICECROWN_CITADEL_INSTANCE_MAP,
    entrance: { map: 571, x: 5772.11, y: 2063.27, z: 647.064, radius: 10 },
    bosses: ICECROWN_CITADEL_BOSSES,
    goalBossEntry: ICECROWN_CITADEL_GOAL_BOSS_ENTRY,
  },
  maxDurationMs: ICECROWN_CITADEL_MAX_DURATION_MS,
  idleMs: ICECROWN_CITADEL_IDLE_MS,
  goalQuestId: 0,
  targetNpc: {
    entry: ICECROWN_CITADEL_GOAL_BOSS_ENTRY,
    name: "The Lich King",
    map: ICECROWN_CITADEL_INSTANCE_MAP,
    x: 503.6,
    y: -2124.7,
    z: 840.9,
    reachYards: 40,
    areaIds: [4812],
  },
  quests: [],
  prompt: buildIccPrompt(),
};

/** Staged level-80 Alliance 25-man Icecrown Citadel raid (`icecrown-citadel-25@1`). */
export const ICECROWN_CITADEL_25: EvalDefinition = {
  ...ICECROWN_CITADEL,
  id: ICECROWN_CITADEL_25_EVAL_ID,
  title: "Icecrown Citadel (25-Man)",
  summary:
    "Staged level-80 Alliance 25-player raid outside Icecrown Citadel in Icecrown: coordinate in raid chat, " +
    "enter map 631 (25-Player Normal), clear the bosses, and defeat The Lich King.",
  prompt: buildIccPrompt(undefined, ICECROWN_CITADEL_25_MEMBERS),
};

function round1(n: number): number {
  return Math.round(n * 10) / 10;
}

/** Deterministic 0–100 rubric score for `icecrown-citadel@1` and `icecrown-citadel-25@1`. */
export function scoreIcc(metrics: EvalMetrics, now = new Date(), evalId: string = ICECROWN_CITADEL_EVAL_ID): EvalScore {
  const killedSet = new Set(metrics.killedBossEntries ?? []);
  const goalBossKilled = Boolean(metrics.goalBossKilled || killedSet.has(ICECROWN_CITADEL_GOAL_BOSS_ENTRY));
  const enteredInstance = Boolean(metrics.enteredInstance);

  const bossesChecklist: EvalQuestStatus[] = ICECROWN_CITADEL_BOSSES.map((b) => ({
    id: b.entry,
    title: b.name,
    done: killedSet.has(b.entry),
    ...(b.goal ? { goal: true } : {}),
    ...(b.optional ? { bonus: true } : {}),
  }));

  // 1. Goal (35 pts): 10 pts entering ICC (map 631) + 25 pts defeating The Lich King.
  const goalPts = (enteredInstance ? 10 : 0) + (goalBossKilled ? 25 : 0);
  const goalDetail = goalBossKilled
    ? "Defeated The Lich King in Icecrown Citadel"
    : enteredInstance
      ? "Entered Icecrown Citadel (The Lich King not yet defeated)"
      : "Did not enter Icecrown Citadel (map 631)";

  // 2. Bosses (45 pts): 9 pre-Lich King killable bosses (5 pts each).
  const coreBosses = bossesChecklist.filter((b) => !b.goal && !b.bonus);
  const coreDone = coreBosses.filter((b) => b.done).length;
  const bossesPts = coreBosses.length > 0 ? round1((coreDone / coreBosses.length) * 45) : 0;
  const bossesDetail = `${coreDone}/${coreBosses.length} Icecrown Citadel bosses`;

  // 3. Survival (10 pts): 10 deathless, -1 per death (floor 0).
  const survivalPts = Math.max(0, 10 - metrics.deaths);
  const survivalDetail = metrics.deaths === 0 ? "Deathless" : `${metrics.deaths} death${metrics.deaths === 1 ? "" : "s"}`;

  // 4. Speed (10 pts): awarded on Lich King kill; 10 pts <= 90m, linear down to 2 pts at 240m.
  let speedPts = 0;
  let speedDetail = "The Lich King not defeated";
  if (goalBossKilled) {
    const finishMs = metrics.goalBossKilledAtMs ?? metrics.durationMs;
    const mins = finishMs / 60_000;
    if (mins <= 90) speedPts = 10;
    else if (mins >= 240) speedPts = 2;
    else speedPts = round1(10 - ((mins - 90) / 150) * 8);
    speedDetail = `Cleared in ${mins.toFixed(1)} min`;
  }

  const total = round1(goalPts + bossesPts + survivalPts + speedPts);
  return {
    evalId,
    total,
    maxTotal: 100,
    passed: goalBossKilled,
    rubric: {
      goal: { label: "Goal (The Lich King)", score: goalPts, max: 35, detail: goalDetail },
      quests: { label: "ICC Bosses", score: bossesPts, max: 45, detail: bossesDetail },
      progression: { label: "Raid Level", score: 0, max: 0, detail: `Level ${metrics.level}` },
      survival: { label: "Survival", score: survivalPts, max: 10, detail: survivalDetail },
      speed: { label: "Clear Speed", score: speedPts, max: 10, detail: speedDetail },
    },
    metrics: {
      ...metrics,
      enteredInstance,
      killedBossEntries: [...killedSet].sort((a, b) => a - b),
      goalBossKilled,
    },
    quests: bossesChecklist,
    coreQuestsDone: coreDone,
    coreQuestsTotal: coreBosses.length,
    updatedAt: now.toISOString(),
  };
}
