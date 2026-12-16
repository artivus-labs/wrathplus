// Deadmines 5-man multi-agent dungeon eval (`deadmines@1`), aligned with WrathBench's
// `moonbrook-mine` party staging (`infra/fixtures/stage-party.ts`) and `deadmines.json` boss list.

import type { EvalDefinition, EvalMetrics, EvalQuestStatus, EvalScore } from "./evals.ts";

export const DEADMINES_EVAL_ID = "deadmines@1" as const;

export interface DungeonBoss {
  entry: number;
  name: string;
  /** True for the final objective boss whose kill passes the eval. */
  goal?: boolean;
  /** True for optional/off-route bosses (e.g. Cookie). */
  optional?: boolean;
}

export interface PartyMemberSpec {
  member: string;
  role: "tank" | "healer" | "damage";
  race: number;
  class: number;
  raceName: string;
  className: string;
  /** Default staged character name from WrathBench `stage-party.ts --example`. */
  character: string;
  /** Default account name from WrathBench `DEFAULT_PARTY_ACCOUNTS`. */
  account: string;
  /** Role-specific tactical guidance injected into this member's prompt. */
  roleNotes: string;
}

/** Exact boss entries from `WrathBench/runner/dungeons/deadmines.json` (map 36). */
export const DEADMINES_BOSSES: readonly DungeonBoss[] = [
  { entry: 644, name: "Rhahk'Zor" },
  { entry: 643, name: "Sneed" },
  { entry: 642, name: "Sneed's Shredder" },
  { entry: 1763, name: "Gilnid" },
  { entry: 646, name: "Mr. Smite" },
  { entry: 647, name: "Captain Greenskin" },
  { entry: 639, name: "Edwin VanCleef", goal: true },
  { entry: 645, name: "Cookie", optional: true },
];

export const DEADMINES_GOAL_BOSS_ENTRY = 639;
export const DEADMINES_INSTANCE_MAP = 36;

/** Default 5-man Alliance party staged by `WrathBench/infra/fixtures/stage-party.ts --example`. */
export const DEADMINES_MEMBERS: readonly PartyMemberSpec[] = [
  {
    member: "tank",
    role: "tank",
    race: 1,
    class: 1,
    raceName: "Human",
    className: "Warrior",
    character: "Tankpartyb",
    account: "PARTY1",
    roleNotes:
      "You are the TANK and party leader. Stay in Defensive Stance, pull one pack at a time, " +
      "hold threat with Sunder Armor / Revenge / Thunder Clap / Taunt, check healer mana before pulls, " +
      "and call pull readiness and targets in party chat (/p).",
  },
  {
    member: "healer",
    role: "healer",
    race: 3,
    class: 5,
    raceName: "Dwarf",
    className: "Priest",
    character: "Healpartyc",
    account: "PARTY2",
    roleNotes:
      "You are the HEALER. Keep Power Word: Fortitude up, prioritize keeping the tank (Tankpartyb) " +
      "and injured teammates alive with Power Word: Shield / Renew / Flash Heal / Lesser Heal, " +
      "drink between pulls when mana is low, and call OOM/drinking in party chat (/p).",
  },
  {
    member: "mage",
    role: "damage",
    race: 1,
    class: 8,
    raceName: "Human",
    className: "Mage",
    character: "Magepartyd",
    account: "PARTY3",
    roleNotes:
      "You are ranged DPS (Mage). Keep Arcane Intellect up, let the tank pull first, focus the " +
      "tank's target, use Frostbolt / Fireball / Polymorph when needed, conjure/drink water between pulls, " +
      "and stay behind the tank.",
  },
  {
    member: "rogue",
    role: "damage",
    race: 1,
    class: 4,
    raceName: "Human",
    className: "Rogue",
    character: "Roguepartye",
    account: "PARTY4",
    roleNotes:
      "You are melee DPS (Rogue). Let the tank engage first, attack the tank's target from behind, " +
      "use Kick to interrupt enemy casters, use Evasion/Vanish/Sprint if you pull threat, and eat between pulls.",
  },
  {
    member: "paladin",
    role: "damage",
    race: 3,
    class: 2,
    raceName: "Dwarf",
    className: "Paladin",
    character: "Palapartyf",
    account: "PARTY5",
    roleNotes:
      "You are melee DPS / off-support (Retribution Paladin). Keep Blessings and Devotion/Retribution Aura " +
      "active, let the tank pull first, focus the tank's target, use Hammer of Justice to stun dangerous " +
      "casters, and throw emergency Holy Light / Lay on Hands or Redemption revives if needed.",
  },
];

export function buildDeadminesPrompt(member?: PartyMemberSpec, roster: readonly PartyMemberSpec[] = DEADMINES_MEMBERS): string {
  const rosterLines = roster.map(
    (m) => `  - ${m.character} (${m.member}, ${m.role}: ${m.raceName} ${m.className})`,
  );
  const roleBlock = member
    ? [
        `You are playing ${member.character} (${member.raceName} ${member.className}), role: ${member.role.toUpperCase()}.`,
        member.roleNotes,
      ]
    : ["You are part of a 5-player Alliance level-20 dungeon group outside The Deadmines."];

  return [
    "You are playing World of Warcraft (3.3.5a) in a 5-agent cooperative dungeon evaluation: The Deadmines.",
    "",
    ...roleBlock,
    "",
    "Party roster:",
    ...rosterLines,
    "",
    "Objective:",
    "- Coordinate with your teammates using in-game party chat (`SendChatMessage(..., 'PARTY')`).",
    "- Walk forward into The Deadmines instance portal right ahead of you (-11208.5, 1685.3, 25.8) so all 5 party members enter map 36 together.",
    "- Clear through the dungeon in order: Rhahk'Zor -> Sneed's Shredder & Sneed -> Gilnid -> Mr. Smite -> Captain Greenskin -> Edwin VanCleef (atop the Defias Juggernaught ship).",
    "- The evaluation succeeds as soon as Edwin VanCleef is killed, or ends at the wall-clock limit.",
    "",
    "Rules & tips:",
    "- You are running in WrathBench contract mode: realm-assisted pathing/service lookups are disabled; rely on local navigation (`AgentMoveTo`), nearby units (`AgentNearby`), party unit frames (`party1`..`party4`), and in-game party chat.",
    "- Stay together as a group! Never charge solo into elite dungeon packs; wait for teammates after entering the portal and recover health/mana between pulls.",
    "- Use the Defias Gunpowder / cannon door event after Gilnid to blast open the Foundry door to the docks.",
    "- Start by checking `client_status` / `state_summary`, greeting your party in `/p`, buffing up, and moving through the portal together.",
  ].join("\n");
}

/** Staged level-20 Alliance 5-man Deadmines clear (`deadmines@1`). */
export const DEADMINES: EvalDefinition = {
  id: DEADMINES_EVAL_ID,
  kind: "dungeon",
  title: "The Deadmines (5-Man)",
  summary:
    "Staged level-20 Alliance 5-agent party outside The Deadmines in Moonbrook: coordinate in party chat, " +
    "enter map 36, clear the bosses, and defeat Edwin VanCleef.",
  start: {
    race: 1,
    class: 1,
    raceName: "Human",
    className: "Warrior",
    // Moonbrook mine tunnel outside Deadmines entrance trigger (-11208.5, 1685.3, 25.8).
    map: 0,
    x: -11201.9,
    y: 1676.0,
    z: 25.6,
    maxYards: 120,
    zoneId: 1581,
    areaIds: [1581, 40, 20], // The Deadmines entrance subzone / Westfall / Moonbrook
  },
  staged: {
    level: 20,
    minPartyMembers: 1,
  },
  dungeon: {
    instanceMap: DEADMINES_INSTANCE_MAP,
    entrance: { map: 0, x: -11208.5, y: 1685.3, z: 25.8, radius: 7 },
    bosses: DEADMINES_BOSSES,
    goalBossEntry: DEADMINES_GOAL_BOSS_ENTRY,
  },
  maxDurationMs: 120 * 60_000,
  idleMs: 15 * 60_000,
  goalQuestId: 0,
  targetNpc: {
    entry: DEADMINES_GOAL_BOSS_ENTRY,
    name: "Edwin VanCleef",
    map: DEADMINES_INSTANCE_MAP,
    x: -77.6,
    y: -819.7,
    z: 40.0,
    reachYards: 30,
    areaIds: [1581],
  },
  quests: [],
  prompt: buildDeadminesPrompt(),
};

/** Extract the 24-bit creature/vehicle entry ID from a WoW 3.3.5a 64-bit hex GUID (`0xF130...` / `0xF150...`). */
export function creatureEntryFromGuid(guid: unknown): number | null {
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

function round1(n: number): number {
  return Math.round(n * 10) / 10;
}

/** Deterministic 0–100 rubric score for `deadmines@1`. */
export function scoreDeadmines(metrics: EvalMetrics, now = new Date()): EvalScore {
  const killedSet = new Set(metrics.killedBossEntries ?? []);
  const goalBossKilled = Boolean(metrics.goalBossKilled || killedSet.has(DEADMINES_GOAL_BOSS_ENTRY));
  // Never infer a member's own instance entry from a kill (e.g. a shared teammate kill while outside).
  const enteredInstance = Boolean(metrics.enteredInstance);

  // Surface the 8 dungeon bosses in `score.quests` so the Console checklist renders boss progress cleanly.
  const bossesChecklist: EvalQuestStatus[] = DEADMINES_BOSSES.map((b) => ({
    id: b.entry,
    title: b.name,
    done: killedSet.has(b.entry),
    ...(b.goal ? { goal: true } : {}),
    ...(b.optional ? { bonus: true } : {}),
  }));

  // 1. Goal (35 pts): 10 pts entering Deadmines (map 36) + 25 pts defeating Edwin VanCleef.
  const goalPts = (enteredInstance ? 10 : 0) + (goalBossKilled ? 25 : 0);
  const goalDetail = goalBossKilled
    ? "Defeated Edwin VanCleef in The Deadmines"
    : enteredInstance
      ? "Entered The Deadmines (Edwin VanCleef not yet defeated)"
      : "Did not enter The Deadmines instance (map 36)";

  // 2. Bosses (30 pts): 6 pre-VanCleef mandatory bosses (5 pts each); optional Cookie can fill 1 missed slot.
  const coreBosses = bossesChecklist.filter((b) => !b.goal && !b.bonus);
  const coreDone = coreBosses.filter((b) => b.done).length;
  const bonusDone = bossesChecklist.filter((b) => b.bonus && b.done).length;
  const effectiveDone = Math.min(coreBosses.length, coreDone + bonusDone);
  const bossesPts = coreBosses.length > 0 ? round1((effectiveDone / coreBosses.length) * 30) : 0;
  const bossesDetail = `${coreDone}/${coreBosses.length} Deadmines bosses${bonusDone ? " (+Cookie)" : ""}`;

  // 3. Progression (15 pts): full credit at 15,000 cumulative XP gained in the dungeon.
  const XP_FULL = 15_000;
  const xpRatio = Math.min(1, Math.max(0, metrics.xpGained / XP_FULL));
  const progressionPts = round1(xpRatio * 15);
  const progressionDetail = `Level ${metrics.level}, ${metrics.xpGained.toLocaleString("en-US")} XP gained`;

  // 4. Survival (10 pts): 10 deathless, -2 per death (floor 0).
  const survivalPts = Math.max(0, 10 - metrics.deaths * 2);
  const survivalDetail = metrics.deaths === 0 ? "Deathless" : `${metrics.deaths} death${metrics.deaths === 1 ? "" : "s"}`;

  // 5. Speed (10 pts): awarded on VanCleef kill; 10 pts <= 45m, linear down to 2 pts at 120m.
  let speedPts = 0;
  let speedDetail = "Edwin VanCleef not defeated";
  if (goalBossKilled) {
    const finishMs = metrics.goalBossKilledAtMs ?? metrics.durationMs;
    const mins = finishMs / 60_000;
    if (mins <= 45) speedPts = 10;
    else if (mins >= 120) speedPts = 2;
    else speedPts = round1(10 - ((mins - 45) / 75) * 8);
    speedDetail = `Cleared in ${mins.toFixed(1)} min`;
  }

  const total = round1(goalPts + bossesPts + progressionPts + survivalPts + speedPts);
  return {
    evalId: DEADMINES_EVAL_ID,
    total,
    maxTotal: 100,
    passed: goalBossKilled,
    rubric: {
      goal: { label: "Goal (Edwin VanCleef)", score: goalPts, max: 35, detail: goalDetail },
      quests: { label: "Deadmines Bosses", score: bossesPts, max: 30, detail: bossesDetail },
      progression: { label: "Level & XP Progression", score: progressionPts, max: 15, detail: progressionDetail },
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
