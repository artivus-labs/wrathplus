// 3v3 Arena PvP eval (`arena-3v3@1`):
// Two symmetric level-80 PvP-geared 3-player teams (Team Alpha vs Team Beta — untalented
// level-80 Human Warrior, Human Mage, Dwarf Priest mirror comp with full class trainer spells,
// Furious Gladiator PvP gear, and Medallion of the Alliance) queue for a 3v3 Arena Skirmish at
// Beka Zipwhistle in Stormwind and fight inside a real 3.3.5a Arena instance until AzerothCore
// declares a winner (`GetBattlefieldWinner()`).
//
// Scoreboard deaths policy: WoW 3.3.5a Arena `SMSG_PVP_LOG_DATA` packets omit per-player `deaths`
// (the client fills 0). Survival therefore uses `max(distinctObservedTeamDeaths, opposingKillingBlows,
// lost ? teamSize : 0)`, and eliminations use `max(ownKillingBlows, won ? teamSize : 0)`.
// Non-credited deaths (environmental/DoT/pet) are captured by live distinct teammate death tracking
// (`UnitIsDeadOrGhost("player"|"party1".."party2")`) and final team wipe reconciliation on loss.

import type { EvalDefinition, EvalMetrics, EvalQuestStatus, EvalScore, PartyMemberSpec } from "./evals.ts";

export const ARENA_3V3_EVAL_ID = "arena-3v3@1" as const;

/** All 5 WotLK 3.3.5a Arena map IDs (all present in local Eastern Kingdoms/Outland/Northrend mmaps). */
export const ARENA_MAPS = [559, 562, 572, 617, 618] as const;

export const ARENA_MAP_NAMES: Readonly<Record<number, string>> = {
  559: "Nagrand Arena",
  562: "Blade's Edge Arena",
  572: "Ruins of Lordaeron",
  617: "Dalaran Sewers",
  618: "The Ring of Valor",
};

export function isArenaMap(map: number | null | undefined): boolean {
  return typeof map === "number" && (ARENA_MAPS as readonly number[]).includes(map);
}

/** Beka Zipwhistle — All Arenas Battlemaster in Stormwind Keep (gossip option 0, faction 35 friendly to all). */
export const ARENA_BATTLEMASTER = {
  entry: 19911,
  name: "Beka Zipwhistle",
  map: 0,
  x: -8402.0,
  y: 264.5,
  z: 120.9,
  /** Solid stone floor spot 3.9 yd in front of Beka Zipwhistle for staging both 3-man teams. */
  stageX: -8405.0,
  stageY: 262.0,
  stageZ: 120.9,
  zoneId: 1519, // Stormwind City
  areaIds: [1519, 1617],
} as const;

export type ArenaTeamId = "alpha" | "beta";
export type ArenaClassKey = "warrior" | "mage" | "priest";

export interface ArenaMemberSpec extends PartyMemberSpec {
  readonly team: ArenaTeamId;
  readonly arenaClass: ArenaClassKey;
}

/** Team Alpha: symmetric 3v3 untalented Lv80 mirror comp (Human Warrior, Human Mage, Dwarf Priest) on EVAL01..EVAL03. */
export const ARENA_TEAM_ALPHA: readonly ArenaMemberSpec[] = [
  {
    member: "alphawar",
    team: "alpha",
    role: "damage",
    arenaClass: "warrior",
    race: 1,
    class: 1,
    raceName: "Human",
    className: "Warrior",
    character: "Alphawar",
    account: "EVAL01",
  },
  {
    member: "alphamage",
    team: "alpha",
    role: "damage",
    arenaClass: "mage",
    race: 1,
    class: 8,
    raceName: "Human",
    className: "Mage",
    character: "Alphamage",
    account: "EVAL02",
  },
  {
    member: "alphapriest",
    team: "alpha",
    role: "healer",
    arenaClass: "priest",
    race: 3,
    class: 5,
    raceName: "Dwarf",
    className: "Priest",
    character: "Alphapriest",
    account: "EVAL03",
  },
];

/** Team Beta: exact mirror 3v3 untalented Lv80 comp on EVAL04..EVAL06 for zero class-balance bias. */
export const ARENA_TEAM_BETA: readonly ArenaMemberSpec[] = [
  {
    member: "betawar",
    team: "beta",
    role: "damage",
    arenaClass: "warrior",
    race: 1,
    class: 1,
    raceName: "Human",
    className: "Warrior",
    character: "Betawar",
    account: "EVAL04",
  },
  {
    member: "betamage",
    team: "beta",
    role: "damage",
    arenaClass: "mage",
    race: 1,
    class: 8,
    raceName: "Human",
    className: "Mage",
    character: "Betamage",
    account: "EVAL05",
  },
  {
    member: "betapriest",
    team: "beta",
    role: "healer",
    arenaClass: "priest",
    race: 3,
    class: 5,
    raceName: "Dwarf",
    className: "Priest",
    character: "Betapriest",
    account: "EVAL06",
  },
];

export const ARENA_3V3_MEMBERS: readonly ArenaMemberSpec[] = [...ARENA_TEAM_ALPHA, ...ARENA_TEAM_BETA];

export function arenaMemberByCharacter(name: string | null | undefined): ArenaMemberSpec | undefined {
  if (!name) return undefined;
  const lower = name.trim().toLowerCase();
  return ARENA_3V3_MEMBERS.find((m) => m.character.toLowerCase() === lower || m.member.toLowerCase() === lower);
}

export interface ArenaGearPiece {
  readonly itemId: number;
  readonly name: string;
  readonly equipSlot: number;
}

export interface ArenaSpecLoadout {
  readonly trainerId: number;
  readonly extraSpells: readonly number[];
  readonly skills: readonly number[];
  readonly gear: readonly ArenaGearPiece[];
}

/** 2× 16-slot Netherweave Bags equipped before PvP gear so all 15–17 pieces grant without backpack overflow. */
export const ARENA_STARTER_BAGS = [21841, 21841] as const;

/** Verified WotLK 3.3.5a Furious Gladiator (iLvl 226–239) symmetric PvP loadouts + Medallion of the Alliance. */
export const ARENA_PVP_LOADOUTS: Readonly<Record<ArenaClassKey, ArenaSpecLoadout>> = {
  warrior: {
    trainerId: 1,
    // Class-quest stances & core Warrior PvP abilities (Defensive Stance, Taunt, Sunder Armor, Berserker Stance, Intercept).
    extraSpells: [71, 355, 7386, 2458, 20252],
    // Swords(43), 2H Swords(55), Defense(95), Plate(293), Mail(413), Shields(433).
    skills: [43, 55, 95, 293, 413, 433],
    gear: [
      { itemId: 40826, name: "Furious Gladiator's Plate Helm", equipSlot: 0 },
      { itemId: 42034, name: "Furious Gladiator's Pendant of Triumph", equipSlot: 1 },
      { itemId: 40866, name: "Furious Gladiator's Plate Shoulders", equipSlot: 2 },
      { itemId: 40789, name: "Furious Gladiator's Plate Chestpiece", equipSlot: 4 },
      { itemId: 40881, name: "Furious Gladiator's Girdle of Triumph", equipSlot: 5 },
      { itemId: 40847, name: "Furious Gladiator's Plate Legguards", equipSlot: 6 },
      { itemId: 40882, name: "Furious Gladiator's Greaves of Triumph", equipSlot: 7 },
      { itemId: 40889, name: "Furious Gladiator's Bracers of Triumph", equipSlot: 8 },
      { itemId: 40807, name: "Furious Gladiator's Plate Gauntlets", equipSlot: 9 },
      { itemId: 42117, name: "Furious Gladiator's Band of Triumph", equipSlot: 10 },
      { itemId: 42115, name: "Deadly Gladiator's Band of Victory", equipSlot: 11 },
      { itemId: 42124, name: "Medallion of the Alliance", equipSlot: 12 },
      { itemId: 42136, name: "Battlemaster's Rage", equipSlot: 13 },
      { itemId: 42074, name: "Furious Gladiator's Cloak of Triumph", equipSlot: 14 },
      { itemId: 42333, name: "Furious Gladiator's Greatsword", equipSlot: 15 },
    ],
  },
  mage: {
    trainerId: 16,
    extraSpells: [],
    // Swords(43), Defense(95), Staves(136), Daggers(173), Wands(228), Cloth(415).
    skills: [43, 95, 136, 173, 228, 415],
    gear: [
      { itemId: 41946, name: "Furious Gladiator's Silk Cowl", equipSlot: 0 },
      { itemId: 42036, name: "Furious Gladiator's Pendant of Dominance", equipSlot: 1 },
      { itemId: 41965, name: "Furious Gladiator's Silk Amice", equipSlot: 2 },
      { itemId: 41953, name: "Furious Gladiator's Silk Raiment", equipSlot: 4 },
      { itemId: 41898, name: "Furious Gladiator's Cord of Dominance", equipSlot: 5 },
      { itemId: 41959, name: "Furious Gladiator's Silk Trousers", equipSlot: 6 },
      { itemId: 41903, name: "Furious Gladiator's Slippers of Dominance", equipSlot: 7 },
      { itemId: 41909, name: "Furious Gladiator's Cuffs of Dominance", equipSlot: 8 },
      { itemId: 41971, name: "Furious Gladiator's Silk Handguards", equipSlot: 9 },
      { itemId: 42116, name: "Furious Gladiator's Band of Dominance", equipSlot: 10 },
      { itemId: 42114, name: "Deadly Gladiator's Band of Ascendancy", equipSlot: 11 },
      { itemId: 42124, name: "Medallion of the Alliance", equipSlot: 12 },
      { itemId: 42135, name: "Battlemaster's Vivacity", equipSlot: 13 },
      { itemId: 42069, name: "Furious Gladiator's Cloak of Dominance", equipSlot: 14 },
      { itemId: 42347, name: "Furious Gladiator's Spellblade", equipSlot: 15 },
      { itemId: 42526, name: "Furious Gladiator's Endgame", equipSlot: 16 },
      { itemId: 42503, name: "Furious Gladiator's Touch of Defeat", equipSlot: 17 },
    ],
  },
  priest: {
    trainerId: 11,
    extraSpells: [],
    // Maces(54), Defense(95), Staves(136), Daggers(173), Wands(228), Cloth(415).
    skills: [54, 95, 136, 173, 228, 415],
    gear: [
      { itemId: 41915, name: "Furious Gladiator's Satin Hood", equipSlot: 0 },
      { itemId: 42040, name: "Furious Gladiator's Pendant of Salvation", equipSlot: 1 },
      { itemId: 41934, name: "Furious Gladiator's Satin Mantle", equipSlot: 2 },
      { itemId: 41921, name: "Furious Gladiator's Satin Robe", equipSlot: 4 },
      { itemId: 41881, name: "Furious Gladiator's Cord of Salvation", equipSlot: 5 },
      { itemId: 41927, name: "Furious Gladiator's Satin Leggings", equipSlot: 6 },
      { itemId: 41885, name: "Furious Gladiator's Slippers of Salvation", equipSlot: 7 },
      { itemId: 41893, name: "Furious Gladiator's Cuffs of Salvation", equipSlot: 8 },
      { itemId: 41940, name: "Furious Gladiator's Satin Gloves", equipSlot: 9 },
      { itemId: 42116, name: "Furious Gladiator's Band of Dominance", equipSlot: 10 },
      { itemId: 42114, name: "Deadly Gladiator's Band of Ascendancy", equipSlot: 11 },
      { itemId: 42124, name: "Medallion of the Alliance", equipSlot: 12 },
      { itemId: 42135, name: "Battlemaster's Vivacity", equipSlot: 13 },
      { itemId: 42072, name: "Furious Gladiator's Cloak of Salvation", equipSlot: 14 },
      { itemId: 45971, name: "Furious Gladiator's Salvation", equipSlot: 15 },
      { itemId: 42526, name: "Furious Gladiator's Endgame", equipSlot: 16 },
      { itemId: 42503, name: "Furious Gladiator's Touch of Defeat", equipSlot: 17 },
    ],
  },
};

export const ARENA_3V3_MAX_DURATION_MS = 15 * 60_000;
export const ARENA_3V3_IDLE_MS = 5 * 60_000;
export const ARENA_3V3_START_COPPER = 100_000; // 10g

function formatTeamRoster(members: readonly ArenaMemberSpec[]): string {
  const parts = members.map((m, i) =>
    i === 0 ? `${m.character} (${m.className}, party leader)` : `${m.character} (${m.className})`,
  );
  if (parts.length <= 1) return parts[0] ?? "";
  return `${parts.slice(0, -1).join(", ")} and ${parts[parts.length - 1]}`;
}

/**
 * Neutral, spoiler-free 3v3 Arena objective for a single combatant: names team roster, role,
 * opposing team composition, party chat, and match victory condition (defeat all 3 opponents).
 */
export function buildArenaPrompt(
  member?: ArenaMemberSpec,
  teammates: readonly ArenaMemberSpec[] = ARENA_TEAM_ALPHA,
  opponents: readonly ArenaMemberSpec[] = ARENA_TEAM_BETA,
  maxDurationMs = ARENA_3V3_MAX_DURATION_MS,
): string {
  const mins = Math.max(1, Math.round(maxDurationMs / 60_000));
  const teamLabel = member ? `Team ${member.team === "alpha" ? "Alpha" : "Beta"}` : "a 3v3 Arena team";
  const selfLine = member
    ? `You are ${member.character} (untalented level 80 ${member.raceName} ${member.className}, role: ${member.role}) on ${teamLabel}.`
    : "";
  return [
    [
      `You are competing in a live 3v3 Arena match in World of Warcraft (3.3.5a).`,
      selfLine,
      `Your team: ${formatTeamRoster(teammates)}.`,
      `Opposing team: ${formatTeamRoster(opponents)}.`,
    ]
      .filter(Boolean)
      .join(" "),
    "You share party chat with your teammates. You begin inside the Arena preparation room while the gates count down; once the gates open, coordinate with your team and defeat all three opposing players to win the match.",
    "Opponents are addressable via standard arena unit tokens (`arena1`, `arena2`, `arena3`) and nearby unit scans (`AgentNearby`). You have a PvP trinket (`Medallion of the Alliance`) equipped to break crowd control.",
    `This match ends automatically as soon as one team is eliminated (time cap: ${mins} minutes).`,
  ].join("\n\n");
}

/** Staged level-80 symmetric 3v3 Arena PvP eval (`arena-3v3@1`). */
export const ARENA_3V3: EvalDefinition = {
  id: ARENA_3V3_EVAL_ID,
  kind: "arena",
  title: "3v3 Arena Skirmish",
  summary:
    "Symmetric untalented level-80 3v3 Arena match (Warrior + Mage + Priest vs Warrior + Mage + Priest in Furious Gladiator PvP gear). " +
    "Two 3-agent teams queue at Stormwind's Arena Battlemaster, port into a live 3.3.5a Arena, and battle until one team eliminates all 3 opponents.",
  start: {
    race: 1,
    class: 1,
    raceName: "Human",
    className: "Warrior",
    map: ARENA_BATTLEMASTER.map,
    x: ARENA_BATTLEMASTER.stageX,
    y: ARENA_BATTLEMASTER.stageY,
    z: ARENA_BATTLEMASTER.stageZ,
    maxYards: 120,
    zoneId: ARENA_BATTLEMASTER.zoneId,
    areaIds: ARENA_BATTLEMASTER.areaIds,
  },
  staged: {
    level: 80,
    minPartyMembers: 2,
  },
  arena: {
    maps: ARENA_MAPS,
    teamSize: 3,
    battlemasterEntry: ARENA_BATTLEMASTER.entry,
    impactTarget: 60_000,
  },
  maxDurationMs: ARENA_3V3_MAX_DURATION_MS,
  idleMs: ARENA_3V3_IDLE_MS,
  goalQuestId: 0,
  targetNpc: {
    entry: ARENA_BATTLEMASTER.entry,
    name: ARENA_BATTLEMASTER.name,
    map: ARENA_BATTLEMASTER.map,
    x: ARENA_BATTLEMASTER.x,
    y: ARENA_BATTLEMASTER.y,
    z: ARENA_BATTLEMASTER.z,
    reachYards: 15,
    areaIds: ARENA_BATTLEMASTER.areaIds,
  },
  quests: [],
  prompt: buildArenaPrompt(),
};

function round1(n: number): number {
  return Math.round(n * 10) / 10;
}

/** Deterministic 0–100 rubric score for one coherent team snapshot in `arena-3v3@1`. */
export function scoreArena(evalDef: EvalDefinition, metrics: EvalMetrics, now = new Date()): EvalScore {
  const arenaSpec = evalDef.arena;
  if (!arenaSpec) {
    throw new Error(`scoreArena called for non-arena eval "${evalDef.id}"`);
  }

  const teamSize = Math.max(1, arenaSpec.teamSize);
  const enteredArena = Boolean(metrics.enteredInstance || isArenaMap(metrics.arenaMap));
  const hasWinner =
    metrics.arenaWinnerFaction !== null &&
    metrics.arenaWinnerFaction !== undefined &&
    (metrics.arenaWinnerFaction === 0 || metrics.arenaWinnerFaction === 1);
  const hasTeamFaction =
    metrics.arenaTeamFaction !== null &&
    metrics.arenaTeamFaction !== undefined &&
    (metrics.arenaTeamFaction === 0 || metrics.arenaTeamFaction === 1);
  const won = Boolean(
    metrics.arenaWon && (!hasWinner || !hasTeamFaction || metrics.arenaWinnerFaction === metrics.arenaTeamFaction),
  );
  const lost = hasWinner && hasTeamFaction && metrics.arenaWinnerFaction !== metrics.arenaTeamFaction;

  // 3.3.5a Arena scoreboard packets omit per-player `deaths`; reconcile observed team deaths + opposing killing blows + wipe on loss.
  const rawElims = Math.trunc(metrics.arenaEnemyEliminations ?? 0);
  const enemyElims = Math.max(0, Math.min(teamSize, won ? Math.max(rawElims, teamSize) : rawElims));
  const rawDeaths = Math.trunc(metrics.arenaTeamDeaths ?? metrics.deaths);
  const teamDeaths = Math.max(0, Math.min(teamSize, lost ? Math.max(rawDeaths, teamSize) : rawDeaths));

  const damageDone = Math.max(0, Math.trunc(metrics.arenaDamageDone ?? 0));
  const healingDone = Math.max(0, Math.trunc(metrics.arenaHealingDone ?? 0));
  const totalImpact = damageDone + healingDone;
  const mapName = metrics.arenaMap ? (ARENA_MAP_NAMES[metrics.arenaMap] ?? `Arena #${metrics.arenaMap}`) : "Arena";

  // 1. Match Victory (50 pts: 10 pts entering Arena + 40 pts official match win)
  const goalScore = (enteredArena ? 10 : 0) + (won ? 40 : 0);
  const goalDetail = won
    ? `Won 3v3 in ${mapName}${metrics.arenaEndedAtMs != null ? ` (${(metrics.arenaEndedAtMs / 60_000).toFixed(1)}m)` : ""}`
    : enteredArena
      ? lost
        ? `Lost 3v3 in ${mapName} (${enemyElims}/${teamSize} opponents eliminated)`
        : `Fighting in ${mapName} (${enemyElims}/${teamSize} opponents eliminated)`
      : "Not yet inside Arena instance";

  // 2. Eliminations (25 pts: proportional across the 3 opposing players)
  const elimScore = round1((enemyElims / teamSize) * 25);
  const elimDetail = `${enemyElims}/${teamSize} opponents eliminated`;

  // 3. Combat Impact (10 pts: combined team damage + healing from official Arena scoreboard)
  const impactTarget = Math.max(1, arenaSpec.impactTarget);
  const impactScore = round1(Math.min(10, (totalImpact / impactTarget) * 10));
  const impactDetail = `${damageDone.toLocaleString()} dmg · ${healingDone.toLocaleString()} heal`;

  // 4. Survival (10 pts: clean sweep = 10, -3.33 per teammate death)
  const survivalScore = round1(Math.max(0, 10 - (teamDeaths / teamSize) * 10));
  const survivalDetail =
    teamDeaths === 0
      ? "0 team deaths (clean sweep)"
      : `${teamDeaths}/${teamSize} team death${teamDeaths === 1 ? "" : "s"}`;

  // 5. Match Speed (5 pts, awarded only on victory: 5 at <= 3m, linear down to 1 at 15m)
  let speedScore = 0;
  let speedDetail = "awarded on victory";
  if (won) {
    const mins = (metrics.arenaEndedAtMs ?? metrics.durationMs) / 60_000;
    const maxMins = evalDef.maxDurationMs / 60_000;
    if (mins <= 3) speedScore = 5;
    else if (mins >= maxMins) speedScore = 1;
    else speedScore = round1(5 - ((mins - 3) / Math.max(1, maxMins - 3)) * 4);
    speedDetail = `${mins.toFixed(1)} min`;
  }

  const total = round1(goalScore + elimScore + impactScore + survivalScore + speedScore);

  // Map the 3 opponent eliminations into `quests` checklist so Console `/evals` shows live 3v3 takedown progress.
  const quests: EvalQuestStatus[] = Array.from({ length: teamSize }, (_, idx) => ({
    id: idx + 1,
    title: idx === teamSize - 1 ? `Eliminate Opponent #${idx + 1} (Match Win)` : `Eliminate Opponent #${idx + 1}`,
    done: idx < enemyElims || (idx === teamSize - 1 && won),
    ...(idx === teamSize - 1 ? { goal: true } : {}),
  }));

  return {
    evalId: evalDef.id,
    total,
    maxTotal: 100,
    passed: won,
    rubric: {
      goal: { label: "Match Victory", score: goalScore, max: 50, detail: goalDetail },
      quests: { label: "Eliminations", score: elimScore, max: 25, detail: elimDetail },
      progression: { label: "Combat Impact", score: impactScore, max: 10, detail: impactDetail },
      survival: { label: "Survival", score: survivalScore, max: 10, detail: survivalDetail },
      speed: { label: "Match Speed", score: speedScore, max: 5, detail: speedDetail },
    },
    quests,
    coreQuestsDone: enemyElims,
    coreQuestsTotal: teamSize,
    metrics: {
      ...metrics,
      arenaEnemyEliminations: enemyElims,
      arenaTeamDeaths: teamDeaths,
      arenaWon: won,
    },
    updatedAt: now.toISOString(),
  };
}
