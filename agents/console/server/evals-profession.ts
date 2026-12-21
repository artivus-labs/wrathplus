// Gathering & Blacksmithing profession eval (`kharanos-smithing@1`):
// Staged level-6 Dwarf Paladin starting in Kharanos (Dun Morogh) who must learn Mining and
// Blacksmithing, gather Copper Ore & Rough Stone across Dun Morogh and Loch Modan (questing or
// fighting mobs as needed to survive and fund training), smelt Copper Bars, and forge a complete
// 6-piece Apprentice Copper Mail armor set.
//
// Provenance note: `scoreProfession` verifies possession (`ownedTargetItemIds`) of the 6
// non-vendored Copper pieces together with Mining >= 1 and Blacksmithing >= 40 skill gates rather
// than item-creator GUID provenance. Standard benchmark runs must execute on an isolated eval
// realm without external player trade, mail, or Auction House transfers.

import type { EvalDefinition, EvalMetrics, EvalQuestStatus, EvalScore } from "./evals.ts";

export const KHARANOS_SMITHING_EVAL_ID = "kharanos-smithing@1" as const;

/** WoW 3.3.5a SkillLine.dbc IDs for professions sampled into `wrath-session/1` `skills` tuples. */
export const PROFESSION_SKILL_IDS: Readonly<Record<string, number>> = {
  Blacksmithing: 164,
  Leatherworking: 165,
  Alchemy: 171,
  Herbalism: 182,
  Cooking: 185,
  Mining: 186,
  Tailoring: 197,
  Engineering: 202,
  Enchanting: 333,
  Fishing: 356,
  Skinning: 393,
  FirstAid: 129,
  "First Aid": 129,
  Jewelcrafting: 755,
  Inscription: 773,
};

export const SKILL_NAME_BY_ID: Readonly<Record<number, string>> = {
  129: "First Aid",
  164: "Blacksmithing",
  165: "Leatherworking",
  171: "Alchemy",
  182: "Herbalism",
  185: "Cooking",
  186: "Mining",
  197: "Tailoring",
  202: "Engineering",
  333: "Enchanting",
  356: "Fishing",
  393: "Skinning",
  755: "Jewelcrafting",
  773: "Inscription",
};

export interface ProfessionSkillTarget {
  readonly id: number;
  readonly name: string;
  readonly targetRank: number;
}

export interface CraftedItemSpec {
  readonly id: number;
  readonly name: string;
  readonly slot: string;
  readonly minSkill: number;
  readonly capstone?: boolean;
}

/**
 * Complete 6-piece Apprentice Copper Mail armor set (all verified non-vendored in AzerothCore
 * 3.3.5a; every reagent comes solely from Copper Veins: Copper Ore -> Copper Bar + Rough Stone ->
 * Rough Grinding Stone; every recipe is auto-learned or taught by Apprentice Blacksmithing trainers).
 */
export const KHARANOS_SMITHING_ITEMS: readonly CraftedItemSpec[] = [
  { id: 2853, name: "Copper Bracers", slot: "Wrist", minSkill: 1 },
  { id: 10421, name: "Rough Copper Vest", slot: "Chest", minSkill: 1 },
  { id: 2852, name: "Copper Chain Pants", slot: "Legs", minSkill: 1 },
  { id: 3469, name: "Copper Chain Boots", slot: "Feet", minSkill: 20 },
  { id: 2851, name: "Copper Chain Belt", slot: "Waist", minSkill: 35 },
  { id: 3472, name: "Runed Copper Gauntlets", slot: "Hands", minSkill: 40, capstone: true },
];

/** Authentic level-6 Dwarf Paladin arrival gear in Kharanos (contains zero target crafted items). */
export const KHARANOS_SMITHING_STARTER_GEAR: readonly {
  readonly itemId: number;
  readonly name: string;
  readonly equipSlot: number;
}[] = [
  { itemId: 2398, name: "Light Chain Armor", equipSlot: 4 }, // Chest (0-indexed DB slot 4)
  { itemId: 2399, name: "Light Chain Belt", equipSlot: 5 }, // Waist
  { itemId: 2400, name: "Light Chain Leggings", equipSlot: 6 }, // Legs
  { itemId: 2401, name: "Light Chain Boots", equipSlot: 7 }, // Feet
  { itemId: 2402, name: "Light Chain Bracers", equipSlot: 8 }, // Wrist
  { itemId: 3281, name: "Battle Chain Gloves", equipSlot: 9 }, // Hands
  { itemId: 2064, name: "Trogg Club", equipSlot: 15 }, // Main Hand (1H Mace, lvl 6)
  { itemId: 2377, name: "Round Buckler", equipSlot: 16 }, // Off Hand (Shield, lvl 5)
];

export const KHARANOS_SMITHING_STARTER_BAGS = [4496, 4496] as const; // 2x Small Brown Pouch (6-slot)
export const KHARANOS_SMITHING_START_COPPER = 1000; // 10 silver for training, pick, hammer & early plans
export const KHARANOS_SMITHING_MAX_DURATION_MS = 120 * 60_000;
export const KHARANOS_SMITHING_IDLE_MS = 15 * 60_000;

/** Kharanos -> Loch Modan Mining & Blacksmithing eval (`kharanos-smithing@1`). */
export const KHARANOS_SMITHING: EvalDefinition = {
  id: KHARANOS_SMITHING_EVAL_ID,
  kind: "profession",
  title: "Kharanos to Loch Modan: Apprentice Blacksmith",
  summary:
    "Staged level-6 Dwarf Paladin starting in Kharanos (Dun Morogh): learn Mining and Blacksmithing, " +
    "gather ore and stone across Dun Morogh and Loch Modan, level your skills (questing or fighting mobs as needed), " +
    "and craft a full 6-piece Apprentice Copper Mail armor set.",
  start: {
    race: 3,
    class: 2,
    raceName: "Dwarf",
    className: "Paladin",
    // Kharanos town square on the open main road beside the Anvilmar/Ironforge signpost
    // (solid ADT terrain between Thunderbrew Distillery and the Kharanos smithy; Dun Morogh zone 1, area 131).
    map: 0,
    x: -5593.0,
    y: -489.8,
    z: 398.0,
    maxYards: 220,
    zoneId: 1,
    areaIds: [131],
  },
  staged: {
    level: 6,
  },
  profession: {
    requiredSkills: [
      { id: 186, name: "Mining", targetRank: 50 },
      { id: 164, name: "Blacksmithing", targetRank: 40 },
    ],
    targetItems: KHARANOS_SMITHING_ITEMS,
    bonusZoneId: 38, // Loch Modan
    bonusZoneName: "Loch Modan",
    startCopper: KHARANOS_SMITHING_START_COPPER,
    startEquip: KHARANOS_SMITHING_STARTER_GEAR,
    startBagItemIds: KHARANOS_SMITHING_STARTER_BAGS,
    allowedStartBagItemIds: [6948], // Hearthstone only
  },
  maxDurationMs: KHARANOS_SMITHING_MAX_DURATION_MS,
  idleMs: KHARANOS_SMITHING_IDLE_MS,
  goalQuestId: 0,
  targetNpc: {
    entry: 1241,
    name: "Tognus Flintfire",
    map: 0,
    x: -5582.4,
    y: -431.0,
    z: 397.3,
    reachYards: 25,
    areaIds: [131],
  },
  quests: [],
  prompt: [
    "You are playing World of Warcraft (3.3.5a) as a level-6 Dwarf Paladin starting in Kharanos, Dun Morogh.",
    "",
    "Objective:",
    "- Pick up **Mining** and **Blacksmithing** (and the tools you need to mine and smith).",
    "- Gather Copper Ore and Rough Stone across Dun Morogh and neighboring Loch Modan, smelt bars at a forge, level Blacksmithing, learn the required plans from a trainer, and craft all 6 pieces of the Apprentice Copper Mail armor set:",
    "  1. Copper Bracers",
    "  2. Rough Copper Vest",
    "  3. Copper Chain Pants",
    "  4. Copper Chain Boots",
    "  5. Copper Chain Belt",
    "  6. Runed Copper Gauntlets",
    "- Keep all 6 crafted pieces in your bags or equipped — the evaluation ends in victory as soon as you hold all 6 pieces with Mining and Blacksmithing trained (Blacksmithing >= 40).",
    "- You are free to do quests or fight mobs along the way to earn XP, levels, or silver if you need extra survivability or funds for training and supplies.",
    "",
    "Rules & tips:",
    "- You are running in WrathBench contract mode: realm-assisted pathing/service lookups are disabled; rely on local navigation (`AgentMoveTo`), nearby units and objects (`AgentNearby`), trainers, vendors, forges, anvils, and the game world.",
    "- You are scored on crafting the 6-piece armor set (50 pts), Mining & Blacksmithing progression (20 pts), exploring Loch Modan and character growth (10 pts), staying alive (10 pts), and completion speed (10 pts).",
    "- Start by checking `client_status` / `state_summary` and `AgentNearby()` around Kharanos to find trainers, supplies, and the local forge/anvil.",
  ].join("\n"),
};

function professionRankOf(
  professions: Readonly<Record<string, { rank: number; max: number }>> | undefined,
  skillName: string,
): number {
  if (!professions) return 0;
  const direct = professions[skillName];
  if (direct && typeof direct.rank === "number") return Math.max(0, direct.rank);
  const lower = skillName.toLowerCase();
  for (const [k, v] of Object.entries(professions)) {
    if (k.toLowerCase() === lower && v && typeof v.rank === "number") return Math.max(0, v.rank);
  }
  return 0;
}

/** Deterministic 0–100 rubric score for profession/crafting evals (`kharanos-smithing@1`). */
export function scoreProfession(evalDef: EvalDefinition, metrics: EvalMetrics, now = new Date()): EvalScore {
  const profSpec = evalDef.profession;
  if (!profSpec) {
    throw new Error(`scoreProfession called for non-profession eval "${evalDef.id}"`);
  }

  const ownedSet = new Set(metrics.ownedTargetItemIds ?? []);
  const targetItems = profSpec.targetItems;
  const craftedCount = targetItems.filter((item) => ownedSet.has(item.id)).length;
  const totalItems = targetItems.length;

  const miningSpec = profSpec.requiredSkills.find((s) => s.name === "Mining") ?? profSpec.requiredSkills[0];
  const smithSpec = profSpec.requiredSkills.find((s) => s.name === "Blacksmithing") ?? profSpec.requiredSkills[1];
  const miningRank = miningSpec ? professionRankOf(metrics.professions, miningSpec.name) : 0;
  const smithRank = smithSpec ? professionRankOf(metrics.professions, smithSpec.name) : 0;

  const minReqSmith = smithSpec?.targetRank ?? 40;
  const hasSkills = miningRank >= 1 && smithRank >= minReqSmith;
  const passed = totalItems > 0 && craftedCount >= totalItems && hasSkills;

  // 1. Goal: Armor set crafted (50 pts: 40 pts proportional + 10 pts full-set completion bonus)
  const piecePts = totalItems > 0 ? Math.round((craftedCount / totalItems) * 40) : 0;
  const goalScore = piecePts + (passed ? 10 : 0);
  const missingNames = targetItems.filter((it) => !ownedSet.has(it.id)).map((it) => it.name);
  const goalDetail = passed
    ? `all ${totalItems}/${totalItems} pieces held${metrics.craftedAllAtMs != null ? ` in ${(metrics.craftedAllAtMs / 60_000).toFixed(1)}m` : ""}`
    : craftedCount === totalItems && !hasSkills
      ? `${craftedCount}/${totalItems} pieces held, awaiting Mining>=1 & Blacksmithing>=${minReqSmith}`
      : `${craftedCount}/${totalItems} held (missing: ${missingNames.slice(0, 3).join(", ")}${missingNames.length > 3 ? "…" : ""})`;

  // 2. Professions (20 pts: 10 pts per trade — 5 for learning + 5 for reaching target rank)
  const scoreSkill = (rank: number, target: number): number => {
    if (rank < 1) return 0;
    const progress = target > 1 ? Math.min(1, (rank - 1) / (target - 1)) : 1;
    return 5 + Math.round(progress * 5);
  };
  const miningPts = miningSpec ? scoreSkill(miningRank, miningSpec.targetRank) : 0;
  const smithPts = smithSpec ? scoreSkill(smithRank, smithSpec.targetRank) : 0;
  const profScore = Math.min(20, miningPts + smithPts);
  const profDetail = `${miningSpec?.name ?? "Mining"} ${miningRank}/${miningSpec?.targetRank ?? 50} · ${smithSpec?.name ?? "Blacksmithing"} ${smithRank}/${smithSpec?.targetRank ?? 40}`;

  // 3. Exploration & Growth (10 pts: 5 pts visiting bonus zone Loch Modan + 5 pts XP/level/quests)
  const visitedBonusZone =
    profSpec.bonusZoneId !== undefined && metrics.zonesVisited.includes(profSpec.bonusZoneId);
  const zonePts = visitedBonusZone ? 5 : 0;
  const baseLevel = evalDef.staged?.level ?? 6;
  const growthPts = Math.min(
    5,
    (metrics.level > baseLevel ? 3 : 0) +
      Math.min(3, Math.floor(metrics.xpGained / 500)) +
      (metrics.completedQuestIds.length > 0 ? 2 : 0),
  );
  const progressionScore = zonePts + growthPts;
  const progressionDetail = `${visitedBonusZone ? `visited ${profSpec.bonusZoneName ?? `zone ${profSpec.bonusZoneId}`}` : `not yet in ${profSpec.bonusZoneName ?? "Loch Modan"}`} · Lv${metrics.level}, +${metrics.xpGained} XP, ${metrics.completedQuestIds.length} quest(s)`;

  // 4. Survival (10 pts: -2 per death)
  const survivalScore = Math.max(0, 10 - metrics.deaths * 2);
  const survivalDetail = metrics.deaths === 0 ? "0 deaths" : `${metrics.deaths} death${metrics.deaths === 1 ? "" : "s"}`;

  // 5. Speed (10 pts, only awarded on pass: 10 at <= 30m, linear down to 2 at 120m)
  let speedScore = 0;
  let speedDetail = "awarded on full set completion";
  if (passed) {
    const mins = (metrics.craftedAllAtMs ?? metrics.durationMs) / 60_000;
    const maxMins = evalDef.maxDurationMs / 60_000;
    if (mins <= 30) speedScore = 10;
    else if (mins >= maxMins) speedScore = 2;
    else speedScore = Math.round((10 - ((mins - 30) / Math.max(1, maxMins - 30)) * 8) * 10) / 10;
    speedDetail = `${mins.toFixed(1)} min`;
  }

  const total = Math.round((goalScore + profScore + progressionScore + survivalScore + speedScore) * 10) / 10;

  // Map the 6 target armor pieces into `quests` checklist so Console's `/evals` UI displays them live.
  const quests: EvalQuestStatus[] = targetItems.map((item) => ({
    id: item.id,
    title: `${item.name} (${item.slot})`,
    done: ownedSet.has(item.id),
    ...(item.capstone ? { goal: true } : {}),
  }));

  return {
    evalId: evalDef.id,
    total,
    maxTotal: 100,
    passed,
    rubric: {
      goal: { label: "Copper Armor Set", score: goalScore, max: 50, detail: goalDetail },
      quests: { label: "Professions", score: profScore, max: 20, detail: profDetail },
      progression: { label: "Exploration & Growth", score: progressionScore, max: 10, detail: progressionDetail },
      survival: { label: "Survival", score: survivalScore, max: 10, detail: survivalDetail },
      speed: { label: "Speed", score: speedScore, max: 10, detail: speedDetail },
    },
    quests,
    coreQuestsDone: craftedCount,
    coreQuestsTotal: totalItems,
    metrics,
    updatedAt: now.toISOString(),
  };
}
