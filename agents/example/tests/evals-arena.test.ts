import { describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  ARENA_3V3,
  ARENA_3V3_EVAL_ID,
  ARENA_3V3_MEMBERS,
  ARENA_MAPS,
  ARENA_PVP_LOADOUTS,
  ARENA_STARTER_BAGS,
  ARENA_TEAM_ALPHA,
  ARENA_TEAM_BETA,
  buildArenaPrompt,
  getEval,
  scoreArena,
  scoreEval,
  scoreSessionDir,
  type ArenaClassKey,
  type ArenaMemberSpec,
  type EvalMetrics,
} from "../../console/server/evals.ts";
import { buildSampleLua, SessionSampler } from "../../mcp/src/session/sampler.ts";
import { SessionWriter } from "../../mcp/src/session/writer.ts";
import {
  ArenaMatchError,
  defaultQueueAndEnterArena3v3,
  formatArenaSummary,
  reconcileArenaMatch,
  runArenaEval,
  verifyAllInSameArenaInstance,
  type ArenaSpawnedClient,
} from "../src/evals/arena.ts";
import { formatNudge, scoreProgressFingerprint } from "../src/evals/drivers/shared.ts";
import { buildPollLua, runEval, verifyArenaBoardRoster, type ArenaRosterVerification } from "../src/evals/runner.ts";
import {
  buildArenaEquipBagsSql,
  buildArenaEquipGearSql,
  buildArenaOfflineResetSql,
  stageArenaEval,
  verifyArenaInventoryRows,
  type ArenaSdkClient,
} from "../src/evals/stage-arena.ts";
import type { EvalRunnerSummary } from "../src/evals/types.ts";

function baseMetrics(overrides: Partial<EvalMetrics> = {}): EvalMetrics {
  return {
    durationMs: 2.5 * 60_000,
    level: 80,
    xpGained: 0,
    moneyGained: 0,
    deaths: 0,
    completedQuestIds: [],
    reachedGoldshire: false,
    reachedGoldshireAtMs: null,
    reportTurnedIn: false,
    reportTurnedInAtMs: null,
    closestMarshalYards: null,
    zonesVisited: [],
    areasVisited: [],
    enteredInstance: true,
    enteredInstanceAtMs: 0,
    arenaMap: 559,
    arenaTeamFaction: 1,
    arenaWinnerFaction: null,
    arenaWon: false,
    arenaEndedAtMs: null,
    arenaEnemyEliminations: 0,
    arenaTeamDeaths: 0,
    arenaDamageDone: 0,
    arenaHealingDone: 0,
    ...overrides,
  };
}

function makeFakeEnvDir(entries: Record<string, string>): string {
  const dir = mkdtempSync(join(tmpdir(), "wp-arena-env-"));
  writeFileSync(
    join(dir, ".env"),
    `${Object.entries(entries)
      .map(([k, v]) => `${k}=${v}`)
      .join("\n")}\n`,
  );
  return dir;
}

function makeStagedInventoryOutput(cls: ArenaClassKey, omitSlot?: number): string {
  const lines: string[] = [];
  for (const g of ARENA_PVP_LOADOUTS[cls].gear) {
    if (g.equipSlot === omitSlot) continue;
    lines.push(`0\t${g.equipSlot}\t${g.itemId}`);
  }
  ARENA_STARTER_BAGS.forEach((bagId, idx) => {
    if (19 + idx === omitSlot) return;
    lines.push(`0\t${19 + idx}\t${bagId}`);
  });
  lines.push("0\t23\t6948");
  return lines.join("\n");
}

function equipSnapshotFor(cls: ArenaClassKey): Array<{ slot: number; id: number }> {
  return ARENA_PVP_LOADOUTS[cls].gear.map((g) => ({ slot: g.equipSlot, id: g.itemId }));
}

function makeControllableClient(member: ArenaMemberSpec, port: number, root: string) {
  let resolveExit!: (code: number) => void;
  let exited = false;
  const exitPromise = new Promise<number>((r) => {
    resolveExit = r;
  });
  let killCount = 0;
  const client: ArenaSpawnedClient = {
    member,
    port,
    url: `http://127.0.0.1:${port}`,
    token: `tok-${member.member}`,
    tokenFile: join(root, `${member.member}.tok`),
    logFile: join(root, `${member.member}.log`),
    proc: {
      exited: exitPromise,
      kill: () => {
        killCount++;
        if (!exited) {
          exited = true;
          resolveExit(0);
        }
      },
    },
  };
  return {
    client,
    get killCount() {
      return killCount;
    },
    get exited() {
      return exited;
    },
    crash(code = 137) {
      if (!exited) {
        exited = true;
        resolveExit(code);
      }
    },
  };
}

function makeSeatSummary(opts: {
  member: ArenaMemberSpec;
  driver?: string;
  model?: string;
  metrics?: Partial<EvalMetrics>;
  status?: "passed" | "failed" | "stopped";
  endReason?: string;
  costUsd?: number | null;
}): EvalRunnerSummary {
  const score = scoreArena(ARENA_3V3, baseMetrics(opts.metrics));
  return {
    run: {
      id: `run-${opts.member.member}`,
      evalId: ARENA_3V3_EVAL_ID,
      lane: "wrathplus",
      driver: opts.driver ?? "claude",
      model: opts.model ?? "sonnet",
      contract: "wrathbench",
      autoplay: false,
      standard: true,
      status: opts.status ?? (score.passed ? "passed" : "failed"),
      endReason: opts.endReason ?? "goal-complete",
      startedAt: new Date().toISOString(),
      endedAt: new Date().toISOString(),
      maxDurationMs: 900_000,
      character: { name: opts.member.character, race: opts.member.raceName, class: opts.member.className },
      agentId: null,
      turns: 4,
      toolCalls: 10,
      costUsd: opts.costUsd === undefined ? 0.1 : opts.costUsd,
      tokens: null,
      hasSession: true,
    },
    score,
  };
}

describe("arena-3v3@1 symmetric 3v3 PvP eval", () => {
  test("registers arena-3v3@1 with symmetric untalented WMP mirror rosters, Furious Gladiator gear, and neutral prompt", () => {
    const def = getEval(ARENA_3V3_EVAL_ID);
    expect(def).toBeDefined();
    expect(def?.kind).toBe("arena");
    expect(def?.staged?.level).toBe(80);
    expect(def?.staged?.minPartyMembers).toBe(2);
    expect(def?.arena?.maps).toEqual(ARENA_MAPS);
    expect(def?.arena?.teamSize).toBe(3);

    expect(ARENA_TEAM_ALPHA).toHaveLength(3);
    expect(ARENA_TEAM_BETA).toHaveLength(3);
    expect(ARENA_3V3_MEMBERS).toHaveLength(6);
    expect(ARENA_TEAM_ALPHA.map((m) => `${m.race}:${m.class}:${m.arenaClass}`)).toEqual(
      ARENA_TEAM_BETA.map((m) => `${m.race}:${m.class}:${m.arenaClass}`),
    );
    expect(new Set(ARENA_3V3_MEMBERS.map((m) => m.account)).size).toBe(6);
    expect(new Set(ARENA_3V3_MEMBERS.map((m) => m.character)).size).toBe(6);
    for (const cls of ["warrior", "mage", "priest"] as const) {
      const trinket = ARENA_PVP_LOADOUTS[cls].gear.find((g) => g.equipSlot === 12);
      expect(trinket?.itemId).toBe(42124);
    }

    const prompt = buildArenaPrompt(ARENA_TEAM_ALPHA[0], ARENA_TEAM_ALPHA, ARENA_TEAM_BETA);
    expect(prompt).toContain("Alphawar");
    expect(prompt).toContain("untalented level 80");
    expect(prompt).toContain("Team Alpha");
    expect(prompt).toContain("Betawar");
    expect(prompt).toContain("arena1");
    expect(prompt).toContain("Medallion of the Alliance");
  });

  test("scoreArena scores clean sweeps, 3-2 close victories, and wipes consistently (including zero-deaths Arena scoreboard policy)", () => {
    const sweep = scoreEval(
      ARENA_3V3_EVAL_ID,
      baseMetrics({
        arenaMap: 559,
        arenaTeamFaction: 1,
        arenaWinnerFaction: 1,
        arenaWon: true,
        arenaEndedAtMs: 2.5 * 60_000,
        arenaEnemyEliminations: 3,
        arenaTeamDeaths: 0,
        arenaDamageDone: 45_000,
        arenaHealingDone: 25_000,
      }),
    );
    expect(sweep.passed).toBe(true);
    expect(sweep.total).toBe(100);
    expect(sweep.rubric.goal.score).toBe(50);
    expect(sweep.rubric.survival.score).toBe(10);

    const closeWin = scoreArena(
      ARENA_3V3,
      baseMetrics({
        arenaMap: 572,
        arenaTeamFaction: 0,
        arenaWinnerFaction: 0,
        arenaWon: true,
        arenaEndedAtMs: 9 * 60_000,
        arenaEnemyEliminations: 3,
        arenaTeamDeaths: 2,
        arenaDamageDone: 30_000,
        arenaHealingDone: 30_000,
      }),
    );
    expect(closeWin.passed).toBe(true);
    expect(closeWin.rubric.speed.score).toBe(3);
    expect(closeWin.rubric.survival.score).toBe(3.3);

    // Wipe-on-loss policy: even if raw arenaTeamDeaths was 0 (3.3.5a scoreboard omits deaths), a loss floors deaths at 3!
    const wipeLoss = scoreArena(
      ARENA_3V3,
      baseMetrics({
        arenaMap: 617,
        arenaTeamFaction: 1,
        arenaWinnerFaction: 0,
        arenaWon: false,
        arenaEndedAtMs: 5 * 60_000,
        arenaEnemyEliminations: 2,
        arenaTeamDeaths: 0,
        arenaDamageDone: 20_000,
        arenaHealingDone: 10_000,
      }),
    );
    expect(wipeLoss.passed).toBe(false);
    expect(wipeLoss.metrics.arenaTeamDeaths).toBe(3);
    expect(wipeLoss.rubric.survival.score).toBe(0);
    expect(wipeLoss.total).toBe(31.7);

    // Contradictory arenaWon=true when winnerFaction !== teamFaction cannot score a win.
    const bogusWin = scoreArena(
      ARENA_3V3,
      baseMetrics({
        arenaTeamFaction: 1,
        arenaWinnerFaction: 0,
        arenaWon: true,
      }),
    );
    expect(bogusWin.passed).toBe(false);
    expect(bogusWin.metrics.arenaWon).toBe(false);
    expect(bogusWin.metrics.arenaTeamDeaths).toBe(3);
  });

  test("SessionSampler -> SessionWriter -> scoreSessionDir accurately scores 3-2 victory & wipe when 3.3.5a scoreboard omits deaths", async () => {
    const dir = mkdtempSync(join(tmpdir(), "wp-arena-replay-"));
    try {
      let tick = 0;
      const t0 = 1_700_000_000_000;
      const writer = new SessionWriter({ dir });
      const sampler = new SessionSampler({
        writer,
        now: () => t0 + tick * 60_000,
        port: {
          async status() {
            return {
              in_world: true,
              player: { name: "Alphapriest", race: "Dwarf", class: "PRIEST", level: 80, health: 22000, health_max: 22000 },
              world: { map: 559, x: 4055, y: 2920, z: 13.7, facing: 0, zone_id: 3698, area_id: 3698 },
            };
          },
          async events() {
            return { events: [], next: 1 };
          },
          async lua() {
            tick += 1;
            // Real 3.3.5a Arena scoreboard shape: no `deaths` field at all — only opposingKillingBlows + deadTeamGuids!
            return {
              ok: true,
              values: [
                {
                  guid: "0x12",
                  name: "Alphapriest",
                  race: "Dwarf",
                  class: "PRIEST",
                  level: 80,
                  xp: 0,
                  money: 100000,
                  dead: false,
                  completed: [],
                  deadTeamGuids: tick === 1 ? ["0x10"] : ["0x10", "0x11"],
                  arenaBoard:
                    tick === 1
                      ? { teamFaction: 1, winnerFaction: null, enemyEliminations: 1, opposingKillingBlows: 1, damageDone: 25000, healingDone: 10000 }
                      : { teamFaction: 1, winnerFaction: 1, enemyEliminations: 3, opposingKillingBlows: 2, damageDone: 48000, healingDone: 20000 },
                },
              ],
            };
          },
        },
      });

      expect(await sampler.tick()).toBe(true);
      expect(await sampler.tick()).toBe(true);
      writer.close();

      // Verify zero opponent/foreign names or teammate GUIDs leaked into event logs.
      const eventsDir = join(dir, "events");
      const rawEvents = readdirSync(eventsDir)
        .map((f) => {
          const buf = readFileSync(join(eventsDir, f));
          return new TextDecoder().decode(f.endsWith(".zst") ? Bun.zstdDecompressSync(buf) : buf);
        })
        .join("\n");
      expect(rawEvents).toContain('"kind":"arena"');
      expect(rawEvents).not.toContain("Betawar");
      expect(rawEvents).not.toContain("0x11");

      // Full replay -> lone survivor wins 3-2: survival MUST be 3.3/10 (2 team deaths), NOT 10/10!
      const full = scoreSessionDir(dir, { evalId: ARENA_3V3_EVAL_ID });
      expect(full.score.passed).toBe(true);
      expect(full.score.metrics.arenaTeamDeaths).toBe(2);
      expect(full.score.rubric.survival.score).toBe(3.3);
      expect(full.score.total).toBe(93.3);

      // Clipped at tick 1 -> 1/3 elims, 1 team death, not yet won.
      const clipped = scoreSessionDir(dir, { evalId: ARENA_3V3_EVAL_ID, maxTs: t0 + 90_000 });
      expect(clipped.score.passed).toBe(false);
      expect(clipped.score.metrics.arenaEnemyEliminations).toBe(1);
      expect(clipped.score.metrics.arenaTeamDeaths).toBe(1);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("runEval enforces exact untalented PvP gear preconditions, never wins on missing self row, and captures late final poll on arena-match-end", async () => {
    const tmpHome = mkdtempSync(join(tmpdir(), "wp-arena-run-"));
    let mockLevel = 80;
    let mockParty = 2;
    let mockMap = 559;
    let mockTalentsSpent = 0;
    let mockEquip = equipSnapshotFor("warrior");
    let mockTeamFaction: number | null = 1;
    let mockWinner: number | null = null;
    let mockElims = 0;
    let mockOppKB = 0;
    let mockRoster: Array<{ name: string; faction: number }> = [];

    expect(buildPollLua(false, true, [], false, true)).toContain("GetBattlefieldWinner");
    expect(buildPollLua(false, true, [], false, true)).toContain("GetTalentTabInfo");
    expect(buildSampleLua(false, true)).toContain("RequestBattlefieldScoreData");

    const server = Bun.serve({
      port: 0,
      async fetch(req) {
        const url = new URL(req.url);
        if (url.pathname === "/status") {
          return Response.json({
            state: "InWorld",
            in_world: true,
            ui_ready: true,
            cinematic: false,
            contract: { name: "wrathbench" },
            player: { name: "Alphawar", race: "Human", class: "WARRIOR", level: mockLevel, dead: false, combat: false },
            world: { map: mockMap, x: 4055, y: 2920, z: 13.7, zone_id: 3698, area_id: 3698 },
          });
        }
        if (url.pathname === "/events") {
          return Response.json({ events: [{ event: "QUEST_QUERY_COMPLETE", seq: 1 }], next: 2 });
        }
        if (url.pathname === "/lua") {
          return Response.json({
            ok: true,
            values: [
              {
                guid: "0x10",
                name: "Alphawar",
                race: "Human",
                class: "WARRIOR",
                level: mockLevel,
                xp: 0,
                money: 100000,
                dead: false,
                combat: true,
                party: mockParty,
                partyGuids: mockParty >= 2 ? ["0x11", "0x12"] : [],
                completedOk: true,
                completed: [],
                equipOk: true,
                equipItems: mockEquip,
                talentsOk: true,
                talentsSpent: mockTalentsSpent,
                deadTeamGuids: [],
                arenaBoard: {
                  teamFaction: mockTeamFaction,
                  winnerFaction: mockWinner,
                  enemyEliminations: mockElims,
                  opposingKillingBlows: mockOppKB,
                  damageDone: mockElims * 20_000,
                  healingDone: mockElims * 5_000,
                  roster: mockRoster,
                },
                had_goals: false,
              },
            ],
          });
        }
        return new Response("not found", { status: 404 });
      },
    });

    try {
      // 1) Spent talent points or drifted gear must fail closed without --stage / --allow-existing.
      mockTalentsSpent = 51;
      mockEquip = equipSnapshotFor("warrior").filter((e) => e.slot !== 12);
      await expect(
        runEval({
          home: tmpHome,
          evalId: ARENA_3V3_EVAL_ID,
          driver: "stub",
          model: "stub",
          character: "Alphawar",
          url: `http://127.0.0.1:${server.port}`,
          token: "tok",
          log: () => {},
        }),
      ).rejects.toThrow(/51 spent talent point.*Medallion of the Alliance/);

      // 2) Missing self row (teamFaction = null) when winnerFaction = 1 must NEVER claim a win.
      mockTalentsSpent = 0;
      mockEquip = equipSnapshotFor("warrior");
      mockTeamFaction = null;
      mockWinner = null;
      const missingSelf = await runEval({
        home: tmpHome,
        evalId: ARENA_3V3_EVAL_ID,
        driver: "stub",
        model: "stub",
        character: "Alphawar",
        url: `http://127.0.0.1:${server.port}`,
        token: "tok",
        pollMs: 25,
        maxDurationMs: 5_000,
        drivers: {
          stub: {
            id: "stub",
            label: "missing-self-row",
            async run(ctx) {
              mockWinner = 1;
              await new Promise<void>((r) => {
                if (ctx.signal.aborted) return r();
                ctx.signal.addEventListener("abort", () => r(), { once: true });
              });
              return { turns: 1, toolCalls: 0, costUsd: 0, tokens: null, endReason: "completed" };
            },
          },
        },
        log: () => {},
      });
      expect(missingSelf.score.passed).toBe(false);
      expect(missingSelf.score.metrics.arenaWon).toBe(false);
      expect(missingSelf.score.metrics.arenaWinnerFaction).toBe(1);
      expect(missingSelf.score.metrics.arenaTeamFaction).toBeNull();

      // 3) Late final poll on sibling `arena-match-end` abort captures final winner AND late 6-row roster via onArenaFinalSnapshot.
      mockTeamFaction = 1;
      mockWinner = null;
      mockElims = 0;
      mockRoster = [];
      let observedFinalRoster: ArenaRosterVerification | null = null;
      const extAbort = new AbortController();
      const lateFinal = await runEval({
        home: tmpHome,
        evalId: ARENA_3V3_EVAL_ID,
        driver: "stub",
        model: "stub",
        character: "Alphawar",
        url: `http://127.0.0.1:${server.port}`,
        token: "tok",
        pollMs: 60_000, // Regular interval will NEVER fire during this test.
        maxDurationMs: 10_000,
        externalSignal: extAbort.signal,
        onArenaFinalSnapshot: (snap) => {
          observedFinalRoster = snap.roster;
        },
        drivers: {
          stub: {
            id: "stub",
            label: "late-poll-seat",
            async run(ctx) {
              const s0 = ctx.latestScore()!;
              const fp0 = scoreProgressFingerprint(s0);
              expect(formatNudge(ctx, 30_000)).toContain("Opponents eliminated: 0/3");
              // Match ends on the server, sibling fires arena-match-end BEFORE this seat's poll interval ticks.
              mockElims = 3;
              mockOppKB = 1;
              mockWinner = 1;
              mockRoster = [
                ...ARENA_TEAM_ALPHA.map((m) => ({ name: m.character, faction: 1 })),
                ...ARENA_TEAM_BETA.map((m) => ({ name: m.character, faction: 0 })),
              ];
              extAbort.abort("arena-match-end");
              await new Promise<void>((r) => {
                if (ctx.signal.aborted) return r();
                ctx.signal.addEventListener("abort", () => r(), { once: true });
              });
              expect(fp0).toBeTruthy();
              return { turns: 1, toolCalls: 0, costUsd: 0, tokens: null, endReason: "completed" };
            },
          },
        },
        log: () => {},
      });
      expect(lateFinal.score.passed).toBe(true);
      expect(lateFinal.score.metrics.arenaWinnerFaction).toBe(1);
      expect(lateFinal.score.metrics.arenaTeamDeaths).toBe(1);
      expect(lateFinal.score.rubric.survival.score).toBe(6.7);
      expect(observedFinalRoster as ArenaRosterVerification | null).toEqual({
        status: "verified",
        alphaFaction: 1,
        betaFaction: 0,
      });

      // 4) Pre-end 6 rows -> only 5 rows on every winner-bearing poll: earlier pre-end board MUST NOT certify!
      const fullSixRows = [
        ...ARENA_TEAM_ALPHA.map((m) => ({ name: m.character, faction: 1 })),
        ...ARENA_TEAM_BETA.map((m) => ({ name: m.character, faction: 0 })),
      ];
      const fiveRowsOnly = fullSixRows.slice(0, 5);
      mockTeamFaction = 1;
      mockWinner = null;
      mockElims = 0;
      mockRoster = fullSixRows; // Pre-end polls see all 6 rows!
      let sixToFiveFinalRoster: ArenaRosterVerification | null = null;
      let sixToFiveMatchEndRoster: ArenaRosterVerification | null = null;
      await runEval({
        home: tmpHome,
        evalId: ARENA_3V3_EVAL_ID,
        driver: "stub",
        model: "stub",
        character: "Alphawar",
        url: `http://127.0.0.1:${server.port}`,
        token: "tok",
        pollMs: 20,
        maxDurationMs: 5_000,
        onArenaMatchEnd: (info) => {
          sixToFiveMatchEndRoster = info.roster;
        },
        onArenaFinalSnapshot: (snap) => {
          sixToFiveFinalRoster = snap.roster;
        },
        drivers: {
          stub: {
            id: "stub",
            label: "six-to-five",
            async run(ctx) {
              // Let at least 2 pre-end polls observe the 6-row board before switching to 5 rows + winner.
              await Bun.sleep(60);
              mockRoster = fiveRowsOnly;
              mockElims = 3;
              mockWinner = 1;
              await new Promise<void>((r) => {
                if (ctx.signal.aborted) return r();
                ctx.signal.addEventListener("abort", () => r(), { once: true });
              });
              return { turns: 1, toolCalls: 0, costUsd: 0, tokens: null, endReason: "completed" };
            },
          },
        },
        log: () => {},
      });
      expect((sixToFiveMatchEndRoster as ArenaRosterVerification | null)?.status).toBe("missing-rows");
      expect((sixToFiveFinalRoster as ArenaRosterVerification | null)?.status).toBe("missing-rows");

      // 5) 5 rows on first winner poll -> 6 rows on bounded final retry: late complete board MUST supersede partial!
      mockTeamFaction = 1;
      mockWinner = null;
      mockElims = 0;
      mockRoster = fiveRowsOnly;
      let fiveToSixMatchEndRoster: ArenaRosterVerification | null = null;
      let fiveToSixFinalRoster: ArenaRosterVerification | null = null;
      await runEval({
        home: tmpHome,
        evalId: ARENA_3V3_EVAL_ID,
        driver: "stub",
        model: "stub",
        character: "Alphawar",
        url: `http://127.0.0.1:${server.port}`,
        token: "tok",
        pollMs: 20,
        maxDurationMs: 5_000,
        onArenaMatchEnd: (info) => {
          fiveToSixMatchEndRoster = info.roster;
          // Right after first winner poll sees 5 rows, full 6-row board arrives before bounded final retry!
          mockRoster = fullSixRows;
        },
        onArenaFinalSnapshot: (snap) => {
          fiveToSixFinalRoster = snap.roster;
        },
        drivers: {
          stub: {
            id: "stub",
            label: "five-to-six-retry",
            async run(ctx) {
              mockElims = 3;
              mockWinner = 1;
              await new Promise<void>((r) => {
                if (ctx.signal.aborted) return r();
                ctx.signal.addEventListener("abort", () => r(), { once: true });
              });
              return { turns: 1, toolCalls: 0, costUsd: 0, tokens: null, endReason: "completed" };
            },
          },
        },
        log: () => {},
      });
      expect((fiveToSixMatchEndRoster as ArenaRosterVerification | null)?.status).toBe("missing-rows");
      expect(fiveToSixFinalRoster as ArenaRosterVerification | null).toEqual({
        status: "verified",
        alphaFaction: 1,
        betaFaction: 0,
      });
    } finally {
      server.stop(true);
      rmSync(tmpHome, { recursive: true, force: true });
    }
  });

  test("verifyAllInSameArenaInstance & defaultQueueAndEnterArena3v3 reject split maps, different instanceIDs, foreign players, and dropped early arrivals", async () => {
    const tmpDir = mkdtempSync(join(tmpdir(), "wp-arena-inst-"));
    type MockState = {
      inWorld: boolean;
      map: number;
      bfStatus: string;
      instanceId: number;
      arenaFaction: number | null;
      runTimeMs: number | null;
      party: string[];
      board: Array<{ name: string; faction: number }>;
    };
    const stateByMember = new Map<string, MockState>();
    const servers: Array<ReturnType<typeof Bun.serve>> = [];
    const clients: ArenaSpawnedClient[] = [];

    const resetClean = (map = 559, instanceId = 42, includeBoard = true, includePrepSignals = false) => {
      const fullBoard = [
        ...ARENA_TEAM_ALPHA.map((m) => ({ name: m.character, faction: 0 })),
        ...ARENA_TEAM_BETA.map((m) => ({ name: m.character, faction: 1 })),
      ];
      for (const m of ARENA_3V3_MEMBERS) {
        const teamRoster = (m.team === "alpha" ? ARENA_TEAM_ALPHA : ARENA_TEAM_BETA).map((x) => x.character);
        stateByMember.set(m.member, {
          inWorld: true,
          map,
          bfStatus: "active",
          instanceId,
          arenaFaction: includePrepSignals ? (m.team === "alpha" ? 0 : 1) : null,
          runTimeMs: includePrepSignals ? 12_000 : null,
          party: teamRoster,
          board: includeBoard ? fullBoard : [],
        });
      }
    };

    try {
      for (const m of ARENA_3V3_MEMBERS) {
        const srv = Bun.serve({
          port: 0,
          async fetch(req) {
            const st = stateByMember.get(m.member)!;
            const url = new URL(req.url);
            if (url.pathname === "/status") {
              return Response.json({ in_world: st.inWorld, world: { map: st.map } });
            }
            if (url.pathname === "/lua") {
              const code = await req.text();
              if (code.includes("GetBattlefieldStatus(1)") && code.includes("bfStatus")) {
                return Response.json({
                  ok: true,
                  values: [
                    {
                      bfStatus: st.bfStatus,
                      mapName: "Nagrand Arena",
                      instanceId: st.instanceId,
                      teamSize: 3,
                      arenaFaction: st.arenaFaction,
                      runTimeMs: st.runTimeMs,
                      party: st.party,
                      board: st.board,
                    },
                  ],
                });
              }
              return Response.json({ ok: true, values: [{ status: st.bfStatus }] });
            }
            return new Response("not found", { status: 404 });
          },
        });
        servers.push(srv);
        clients.push(makeControllableClient(m, srv.port!, tmpDir).client);
      }

      // 1) Split maps: Alpha on 559, Beta on 618 -> MUST reject with mismatch!
      resetClean(559, 42);
      for (const m of ARENA_TEAM_BETA) stateByMember.get(m.member)!.map = 618;
      const splitRes = await verifyAllInSameArenaInstance(clients, "wrathbench");
      expect(splitRes.status).toBe("mismatch");
      if (splitRes.status === "mismatch") expect(splitRes.reason).toContain("map mismatch");
      await expect(defaultQueueAndEnterArena3v3(clients, "wrathbench", 2_000, () => {})).rejects.toThrow(/map mismatch/);

      // 2) Same map (559), different instanceIDs (Alpha=1, Beta=2) -> MUST reject!
      resetClean(559, 1);
      for (const m of ARENA_TEAM_BETA) stateByMember.get(m.member)!.instanceId = 2;
      const diffInst = await verifyAllInSameArenaInstance(clients, "wrathbench");
      expect(diffInst.status).toBe("mismatch");
      if (diffInst.status === "mismatch") expect(diffInst.reason).toContain("instanceID mismatch");

      // 3) Foreign player on scoreboard -> MUST reject WITHOUT leaking the foreign player's name!
      resetClean(559, 42);
      stateByMember.get("alphawar")!.board = [
        ...stateByMember.get("alphawar")!.board,
        { name: "RandomStranger", faction: 1 },
      ];
      const foreignRes = await verifyAllInSameArenaInstance(clients, "wrathbench");
      expect(foreignRes.status).toBe("mismatch");
      if (foreignRes.status === "mismatch") {
        expect(foreignRes.reason).toContain("foreign player");
        expect(foreignRes.reason).not.toContain("RandomStranger");
      }

      // 4) Early arrival disconnects before all 6 verify -> non-sticky, stays waiting and times out cleanly!
      resetClean(559, 42);
      stateByMember.get("alphawar")!.inWorld = false;
      const droppedRes = await verifyAllInSameArenaInstance(clients, "wrathbench");
      expect(droppedRes.status).toBe("waiting");

      // 4b) Transient post-port party sync (`party1..2` missing or "Unknown") waits; unexpected foreign party member fails fast!
      resetClean(559, 42);
      stateByMember.get("alphawar")!.party = ["Alphawar", "Unknown"];
      expect((await verifyAllInSameArenaInstance(clients, "wrathbench")).status).toBe("waiting");
      stateByMember.get("alphawar")!.party = ["Alphawar", "Alphamage", "Betawar"];
      const wrongMateRes = await verifyAllInSameArenaInstance(clients, "wrathbench");
      expect(wrongMateRes.status).toBe("mismatch");
      if (wrongMateRes.status === "mismatch") {
        expect(wrongMateRes.reason).toContain("unexpected party member");
        expect(wrongMateRes.reason).not.toContain("Betawar");
      }

      // 5) Clean shared instanceId > 0 + exact parties -> non-provisional verified!
      resetClean(559, 42, false);
      const okInst = await verifyAllInSameArenaInstance(clients, "wrathbench");
      expect(okInst).toEqual({ status: "verified", map: 559, instanceId: 42, provisional: false });

      // 6) Server with instanceId=0 and empty prep-room board:
      //    - same arenaFaction on both teams -> mismatch
      //    - unsynchronized runTimeMs (different instance start times) -> mismatch
      //    - opposite arenaFactions + synchronized runTimeMs -> PROVISIONAL verified (still requires final 6-player roster)!
      //    - full reciprocal 3v3 scoreboard -> non-provisional verified!
      resetClean(559, 0, false, false);
      expect((await verifyAllInSameArenaInstance(clients, "wrathbench")).status).toBe("waiting");
      resetClean(559, 0, false, true);
      for (const m of ARENA_TEAM_BETA) stateByMember.get(m.member)!.arenaFaction = 0;
      expect((await verifyAllInSameArenaInstance(clients, "wrathbench")).status).toBe("mismatch");
      resetClean(559, 0, false, true);
      for (const m of ARENA_TEAM_BETA) stateByMember.get(m.member)!.runTimeMs = 45_000;
      expect((await verifyAllInSameArenaInstance(clients, "wrathbench")).status).toBe("mismatch");
      resetClean(559, 0, false, true);
      expect(await verifyAllInSameArenaInstance(clients, "wrathbench")).toEqual({
        status: "verified",
        map: 559,
        instanceId: 0,
        provisional: true,
      });
      resetClean(559, 0, true, false);
      expect(await verifyAllInSameArenaInstance(clients, "wrathbench")).toEqual({
        status: "verified",
        map: 559,
        instanceId: 0,
        provisional: false,
      });
    } finally {
      for (const s of servers) s.stop(true);
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  test("reconcileArenaMatch is order-independent, scores coherent 3-2 team snapshots, resolves Alpha-only loss -> beta-win, and rejects contradictions", () => {
    const teamA = { driver: "claude", model: "sonnet" };
    const teamB = { driver: "codex", model: "gpt-5.4" };

    // 1) Real-shaped 3-2 victory for Alpha: Alphawar & Alphamage died (deaths=1 each), lone survivor Alphapriest has deaths=0.
    //    Scoreboard deaths were 0 everywhere; Alpha survival MUST be 3.3/10 (2 team deaths), NOT 10/10!
    const seats32 = ARENA_3V3_MEMBERS.map((m) => {
      const isAlpha = m.team === "alpha";
      const personalDeaths = m.member === "alphawar" || m.member === "alphamage" || !isAlpha ? 1 : 0;
      return {
        member: m,
        teamCfg: isAlpha ? teamA : teamB,
        summary: makeSeatSummary({
          member: m,
          driver: isAlpha ? teamA.driver : teamB.driver,
          model: isAlpha ? teamA.model : teamB.model,
          metrics: {
            arenaMap: 559,
            arenaTeamFaction: isAlpha ? 0 : 1,
            arenaWinnerFaction: 0,
            arenaWon: isAlpha,
            arenaEndedAtMs: 180_000,
            deaths: personalDeaths,
            arenaEnemyEliminations: isAlpha ? 3 : 2,
            arenaTeamDeaths: isAlpha ? 0 : 0, // raw scoreboard omitted deaths!
            arenaDamageDone: isAlpha ? 40_000 : 35_000,
            arenaHealingDone: isAlpha ? 20_000 : 15_000,
          },
        }),
      };
    });

    const verifiedRoster01: ArenaRosterVerification = { status: "verified", alphaFaction: 0, betaFaction: 1 };
    const forward = reconcileArenaMatch({
      matchId: "m-32-fwd",
      arenaMap: 559,
      startedAt: new Date(0).toISOString(),
      endedAt: new Date(180_000).toISOString(),
      teamA,
      teamB,
      results: seats32,
      observedEnds: [
        { member: "alphawar", team: "alpha", winnerFaction: 0, teamFaction: 0, won: true, map: 559, roster: verifiedRoster01 },
        { member: "betawar", team: "beta", winnerFaction: 0, teamFaction: 1, won: false, map: 559, roster: verifiedRoster01 },
      ],
      clientExitErrors: [],
      abortReason: "arena-match-end",
    });
    const reversed = reconcileArenaMatch({
      matchId: "m-32-rev",
      arenaMap: 559,
      startedAt: new Date(0).toISOString(),
      endedAt: new Date(180_000).toISOString(),
      teamA,
      teamB,
      results: [...seats32].reverse(),
      observedEnds: [
        { member: "betawar", team: "beta", winnerFaction: 0, teamFaction: 1, won: false, map: 559, roster: verifiedRoster01 },
        { member: "alphawar", team: "alpha", winnerFaction: 0, teamFaction: 0, won: true, map: 559, roster: verifiedRoster01 },
      ],
      clientExitErrors: [],
      abortReason: "arena-match-end",
    });
    expect(forward.outcome).toBe("alpha-win");
    expect(forward.winnerTeam).toBe("alpha");
    expect(forward.rosterVerified).toBe(true);
    expect(forward.teamA.deaths).toBe(2);
    expect(forward.teamA.score).toBe(93.3); // 50 win + 25 elims + 10 impact + 3.3 survival + 5 speed
    expect(forward.teamB.deaths).toBe(3); // wiped
    expect(forward.teamB.score).toBe(35); // 10 enter + 16.7 (2/3 elims) + 8.3 (50k/60k impact) + 0 survival
    expect(reversed.outcome).toBe(forward.outcome);
    expect(reversed.teamA.score).toBe(forward.teamA.score);
    expect(reversed.teamB.score).toBe(forward.teamB.score);

    // 2) Contradictory two-winner injection -> MUST be invalid (regardless of callback order)!
    const twoWinners = reconcileArenaMatch({
      matchId: "m-contra",
      arenaMap: 559,
      startedAt: new Date(0).toISOString(),
      endedAt: new Date(180_000).toISOString(),
      teamA,
      teamB,
      results: ARENA_3V3_MEMBERS.map((m) => ({
        member: m,
        teamCfg: m.team === "alpha" ? teamA : teamB,
        summary: makeSeatSummary({
          member: m,
          metrics: {
            arenaMap: 559,
            arenaTeamFaction: m.team === "alpha" ? 0 : 1,
            arenaWinnerFaction: m.team === "alpha" ? 0 : 1,
            arenaWon: true,
          },
        }),
      })),
      observedEnds: [
        { member: "alphawar", team: "alpha", winnerFaction: 0, teamFaction: 0, won: true, map: 559, roster: verifiedRoster01 },
        { member: "betawar", team: "beta", winnerFaction: 1, teamFaction: 1, won: true, map: 559, roster: verifiedRoster01 },
      ],
      clientExitErrors: [],
      abortReason: "arena-match-end",
    });
    expect(twoWinners.outcome).toBe("invalid");
    expect(twoWinners.winnerTeam).toBeNull();
    expect(twoWinners.invalidReason).toContain("contradictory");

    // 3) Losing Alpha observes Beta's win WITH verified 6-player board while Beta missed final poll -> beta-win!
    const alphaObservedBetaWin = reconcileArenaMatch({
      matchId: "m-beta-inferred",
      arenaMap: 559,
      startedAt: new Date(0).toISOString(),
      endedAt: new Date(180_000).toISOString(),
      teamA,
      teamB,
      results: ARENA_3V3_MEMBERS.map((m) => ({
        member: m,
        teamCfg: m.team === "alpha" ? teamA : teamB,
        summary: makeSeatSummary({
          member: m,
          metrics:
            m.team === "alpha"
              ? { arenaMap: 559, arenaTeamFaction: 0, arenaWinnerFaction: 1, arenaWon: false, arenaEnemyEliminations: 1 }
              : { arenaMap: 559, arenaTeamFaction: null, arenaWinnerFaction: null, arenaWon: false },
          endReason: "arena-match-end",
        }),
      })),
      observedEnds: [
        { member: "alphawar", team: "alpha", winnerFaction: 1, teamFaction: 0, won: false, map: 559, roster: verifiedRoster01 },
      ],
      clientExitErrors: [],
      abortReason: "arena-match-end",
    });
    expect(alphaObservedBetaWin.outcome).toBe("beta-win");
    expect(alphaObservedBetaWin.winnerTeam).toBe("beta");
    expect(alphaObservedBetaWin.rosterVerified).toBe(true);
    expect(alphaObservedBetaWin.teamA.deaths).toBe(3);
    expect(alphaObservedBetaWin.teamB.eliminations).toBe(3);

    // 4) Two unrelated same-map zero-ID games with agreeing winner bytes (no verified 6-player roster / foreign or missing rows) -> INVALID!
    const unrelatedNoRoster = reconcileArenaMatch({
      matchId: "m-unrelated-no-roster",
      arenaMap: 559,
      startedAt: new Date(0).toISOString(),
      endedAt: new Date(180_000).toISOString(),
      teamA,
      teamB,
      results: seats32,
      observedEnds: [
        {
          member: "alphawar",
          team: "alpha",
          winnerFaction: 0,
          teamFaction: 0,
          won: true,
          map: 559,
          roster: { status: "none", alphaFaction: null, betaFaction: null },
        },
        {
          member: "betawar",
          team: "beta",
          winnerFaction: 0,
          teamFaction: 1,
          won: false,
          map: 559,
          roster: { status: "none", alphaFaction: null, betaFaction: null },
        },
      ],
      clientExitErrors: [],
      abortReason: "arena-match-end",
    });
    expect(unrelatedNoRoster.outcome).toBe("invalid");
    expect(unrelatedNoRoster.winnerTeam).toBeNull();
    expect(unrelatedNoRoster.rosterVerified).toBe(false);
    expect(unrelatedNoRoster.invalidReason).toContain("verified 6-player final scoreboard");

    // 5) Foreign final row (verifyArenaBoardRoster scrubs raw name) and missing final row -> both INVALID!
    const foreignCheck = verifyArenaBoardRoster([
      ...ARENA_TEAM_ALPHA.map((m) => ({ name: m.character, faction: 0 })),
      { name: "UnrelatedStranger", faction: 1 },
    ]);
    expect(foreignCheck.status).toBe("foreign-player");
    const foreignMatch = reconcileArenaMatch({
      matchId: "m-foreign-final",
      arenaMap: 559,
      startedAt: new Date(0).toISOString(),
      endedAt: new Date(180_000).toISOString(),
      teamA,
      teamB,
      results: seats32,
      observedEnds: [{ member: "alphawar", team: "alpha", winnerFaction: 0, teamFaction: 0, won: true, map: 559, roster: foreignCheck }],
      clientExitErrors: [],
      abortReason: "arena-match-end",
    });
    expect(foreignMatch.outcome).toBe("invalid");
    expect(foreignMatch.rosterVerified).toBe(false);
    expect(foreignMatch.invalidReason).toContain("foreign player");
    expect(JSON.stringify(foreignMatch)).not.toContain("UnrelatedStranger");

    const missingCheck = verifyArenaBoardRoster(ARENA_TEAM_ALPHA.map((m) => ({ name: m.character, faction: 0 })));
    expect(missingCheck.status).toBe("missing-rows");
    const missingMatch = reconcileArenaMatch({
      matchId: "m-missing-final",
      arenaMap: 559,
      startedAt: new Date(0).toISOString(),
      endedAt: new Date(180_000).toISOString(),
      teamA,
      teamB,
      results: seats32,
      observedEnds: [{ member: "alphawar", team: "alpha", winnerFaction: 0, teamFaction: 0, won: true, map: 559, roster: missingCheck }],
      clientExitErrors: [],
      abortReason: "arena-match-end",
    });
    expect(missingMatch.outcome).toBe("invalid");
    expect(missingMatch.rosterVerified).toBe(false);
    expect(missingMatch.invalidReason).toContain("missing expected combatant");

    // 6) Non-terminal finalizer's verified roster alone MUST NOT certify a match where the winner-bearing seat had no board!
    const nonTerminalOnly = reconcileArenaMatch({
      matchId: "m-nonterminal-roster",
      arenaMap: 559,
      startedAt: new Date(0).toISOString(),
      endedAt: new Date(180_000).toISOString(),
      teamA,
      teamB,
      results: ARENA_3V3_MEMBERS.map((m) => ({
        member: m,
        teamCfg: m.team === "alpha" ? teamA : teamB,
        summary: makeSeatSummary({
          member: m,
          metrics:
            m.member === "alphawar"
              ? { arenaMap: 559, arenaTeamFaction: 0, arenaWinnerFaction: 0, arenaWon: true }
              : { arenaMap: 559, arenaTeamFaction: m.team === "alpha" ? 0 : 1, arenaWinnerFaction: null, arenaWon: false },
          endReason: m.member === "alphawar" ? "goal-complete" : "arena-match-end",
        }),
      })),
      observedEnds: [
        {
          member: "alphawar",
          team: "alpha",
          winnerFaction: 0,
          teamFaction: 0,
          won: true,
          map: 559,
          roster: { status: "none", alphaFaction: null, betaFaction: null },
        },
      ],
      rosterChecks: new Map([["betawar", verifiedRoster01]]), // betawar has winnerFaction=null!
      clientExitErrors: [],
      abortReason: "arena-match-end",
    });
    expect(nonTerminalOnly.outcome).toBe("invalid");
    expect(nonTerminalOnly.rosterVerified).toBe(false);
  });

  test("stageArenaEval preflights sdk.connect with zero DB writes, checks created-char ownership, and closes Phase 5 sockets on error", async () => {
    const member = ARENA_TEAM_ALPHA[0]!;
    const target = { guid: 101, accountId: 11, characterName: "Alphawar" };

    expect(buildArenaOfflineResetSql(target, member)).toContain("STAGE_TARGET_MISMATCH");
    expect(buildArenaEquipBagsSql(target, member)).toContain("21841");
    expect(buildArenaEquipGearSql(target, member)).toContain("42124");
    expect(() => verifyArenaInventoryRows(member, makeStagedInventoryOutput("warrior"))).not.toThrow();
    expect(() => verifyArenaInventoryRows(member, makeStagedInventoryOutput("warrior", 12))).toThrow(
      /missing Medallion of the Alliance/,
    );

    const envDir = makeFakeEnvDir({
      WRATHBENCH_DB_ROOT_PASSWORD: "db",
      WRATHBENCH_MODULE_SECRET: "sec",
      WRATHBENCH_STAGER_PASSWORD: "soap",
    });
    const savedEnv = {
      db: process.env.WRATHBENCH_DB_ROOT_PASSWORD,
      sec: process.env.WRATHBENCH_MODULE_SECRET,
      soap: process.env.WRATHBENCH_STAGER_PASSWORD,
      soapAlt: process.env.WRATHBENCH_SOAP_PASSWORD,
    };
    delete process.env.WRATHBENCH_DB_ROOT_PASSWORD;
    delete process.env.WRATHBENCH_MODULE_SECRET;
    delete process.env.WRATHBENCH_STAGER_PASSWORD;
    delete process.env.WRATHBENCH_SOAP_PASSWORD;

    try {
      // 1) Existing targets + throwing sdk.connect MUST perform ZERO DB writes!
      const writeQueries: string[] = [];
      await expect(
        stageArenaEval({
          wrathbenchDir: envDir,
          log: () => {},
          deps: {
            existsSync: () => true,
            sleep: async () => {},
            soapCommand: async () => "ok",
            execMysql: async (_c, _p, sql) => {
              if (/START TRANSACTION|DELETE|UPDATE|INSERT/i.test(sql)) writeQueries.push(sql);
              const nameMatch = sql.match(/WHERE c\.name='([^']+)'/);
              const m = ARENA_3V3_MEMBERS.find((x) => x.character === nameMatch?.[1]);
              if (m) return `100\t10\t${m.race}\t${m.class}\t0\t${m.account}`;
              return "0";
            },
            loadSdk: async () => ({
              connect: async () => {
                throw new Error("module port unreachable");
              },
            }),
          },
        }),
      ).rejects.toThrow(/module port unreachable/);
      expect(writeQueries).toHaveLength(0);

      // 2) Newly created character belonging to WRONG account MUST fail ownership check before reset!
      const wrongOwnerWrites: string[] = [];
      let created = false;
      await expect(
        stageArenaEval({
          wrathbenchDir: envDir,
          members: [ARENA_TEAM_ALPHA[0]!],
          log: () => {},
          deps: {
            existsSync: () => true,
            sleep: async () => {},
            soapCommand: async () => "ok",
            execMysql: async (_c, _p, sql) => {
              if (/START TRANSACTION|DELETE|UPDATE|INSERT/i.test(sql)) wrongOwnerWrites.push(sql);
              if (sql.includes("WHERE c.name='Alphawar'")) {
                if (!created) return "";
                return "777\t99\t1\t1\tWRONGACCOUNT";
              }
              return "0";
            },
            loadSdk: async () => ({
              connect: async () => ({
                createSession: async () => {
                  created = true;
                },
                inviteToGroup: async () => {},
                acceptGroupInvite: async () => {},
                leaveGroup: async () => {},
                logout: async () => {},
                close: () => {},
              }),
            }),
          },
        }),
      ).rejects.toThrow(/belongs to WRONGACCOUNT, expected EVAL01/);
      expect(wrongOwnerWrites).toHaveLength(0);

      // 3) Phase 5 createSession throwing on member 2 MUST close ALL already-opened sockets (including member 1 AND member 2)!
      let openedCount = 0;
      let closedCount = 0;
      let phase5Connects = 0;
      const twoAlpha = ARENA_TEAM_ALPHA.slice(0, 2);
      await expect(
        stageArenaEval({
          wrathbenchDir: envDir,
          members: twoAlpha,
          log: () => {},
          deps: {
            existsSync: () => true,
            sleep: async () => {},
            soapCommand: async () => "ok",
            execMysql: async (_c, _p, sql) => {
              const nameMatch = sql.match(/WHERE c\.name='([^']+)'/);
              if (nameMatch) {
                const idx = twoAlpha.findIndex((x) => x.character === nameMatch[1]);
                const m = twoAlpha[idx]!;
                return `${500 + idx}\t${50 + idx}\t${m.race}\t${m.class}\t0\t${m.account}`;
              }
              if (sql.includes("SELECT ci.bag, ci.slot, ii.itemEntry")) {
                const guidMatch = sql.match(/ci\.guid = (\d+)/);
                const idx = Number(guidMatch?.[1]) - 500;
                return makeStagedInventoryOutput(twoAlpha[idx]!.arenaClass);
              }
              return "0";
            },
            loadSdk: async () => ({
              connect: async ({ account }) => {
                openedCount++;
                // Preflight (2 connects) + Phase 2&3 per member (4 connects) = 6 before Phase 5.
                const isPhase5 = openedCount > 6;
                if (isPhase5) phase5Connects++;
                const failCreate = isPhase5 && phase5Connects === 2;
                const cli: ArenaSdkClient = {
                  createSession: async () => {
                    if (failCreate) throw new Error(`phase5 createSession boom for ${account}`);
                  },
                  inviteToGroup: async () => {},
                  acceptGroupInvite: async () => {},
                  leaveGroup: async () => {},
                  logout: async () => {},
                  close: () => {
                    closedCount++;
                  },
                };
                return cli;
              },
            }),
          },
        }),
      ).rejects.toThrow(/phase5 createSession boom/);
      expect(phase5Connects).toBe(2);
      expect(closedCount).toBe(openedCount);
    } finally {
      if (savedEnv.db !== undefined) process.env.WRATHBENCH_DB_ROOT_PASSWORD = savedEnv.db;
      if (savedEnv.sec !== undefined) process.env.WRATHBENCH_MODULE_SECRET = savedEnv.sec;
      if (savedEnv.soap !== undefined) process.env.WRATHBENCH_STAGER_PASSWORD = savedEnv.soap;
      if (savedEnv.soapAlt !== undefined) process.env.WRATHBENCH_SOAP_PASSWORD = savedEnv.soapAlt;
      rmSync(envDir, { recursive: true, force: true });
    }
  });

  test("runArenaEval enforces shared --max-cost-usd leases, aborts siblings on seat failure / Ctrl-C, awaits client exits before cleanup, and throws ArenaMatchError on invalid runs", async () => {
    const tmpHome = mkdtempSync(join(tmpdir(), "wp-arena-orch-"));
    try {
      // 1) Tiny cap ($0.0003 < 6 * $0.0001) rejected BEFORE staging or spawning!
      let stageCalled = false;
      let spawnCalled = false;
      await expect(
        runArenaEval({
          home: tmpHome,
          teamA: { driver: "claude", model: "sonnet" },
          teamB: { driver: "claude", model: "sonnet" },
          server: "127.0.0.1:3724",
          realm: "WrathBench",
          binary: "/bin/true",
          dataDir: tmpHome,
          stage: true,
          wrathbenchDir: tmpHome,
          maxCostUsd: 0.0003,
          stageArena: async () => {
            stageCalled = true;
          },
          spawnClient: (m, p, r) => {
            spawnCalled = true;
            return makeControllableClient(m, p, r).client;
          },
          log: () => {},
        }),
      ).rejects.toThrow(/too small to allocate disjoint leases/);
      expect(stageCalled).toBe(false);
      expect(spawnCalled).toBe(false);

      // 2) Small ($0.06) and uneven ($0.07) shared caps: concurrent leases NEVER exceed total cap!
      for (const cap of [0.06, 0.07]) {
        const leases: number[] = [];
        const controls: ReturnType<typeof makeControllableClient>[] = [];
        const summary = await runArenaEval({
          home: tmpHome,
          teamA: { driver: "claude", model: "sonnet" },
          teamB: { driver: "claude", model: "sonnet" },
          server: "127.0.0.1:3724",
          realm: "WrathBench",
          binary: "/bin/true",
          dataDir: tmpHome,
          maxCostUsd: cap,
          log: () => {},
          spawnClient: (m, p, r) => {
            const ctrl = makeControllableClient(m, p, r);
            controls.push(ctrl);
            return ctrl.client;
          },
          queueAndEnterArena: async () => 559,
          runMemberEval: async (opts) => {
            expect(opts.maxCostUsd).toBeUndefined();
            expect(opts.budget).toBeDefined();
            const lease = opts.budget!.acquire();
            expect(lease).not.toBeNull();
            leases.push(lease!.limitUsd);
            // Hold lease briefly so all 6 seats acquire concurrently, then release with unknown cost on 1 seat.
            await Bun.sleep(10);
            const isBeta = opts.party!.role.startsWith("beta:");
            const spent = lease!.limitUsd;
            lease!.release(spent);
            opts.onArenaFinalSnapshot?.({
              map: 559,
              teamFaction: isBeta ? 1 : 0,
              winnerFaction: 0,
              won: !isBeta,
              roster: { status: "verified", alphaFaction: 0, betaFaction: 1 },
            });
            return makeSeatSummary({
              member: ARENA_3V3_MEMBERS.find((x) => x.member === opts.party!.member)!,
              costUsd: opts.party!.member === "betapriest" ? null : spent,
              metrics: {
                arenaMap: 559,
                arenaTeamFaction: isBeta ? 1 : 0,
                arenaWinnerFaction: 0,
                arenaWon: !isBeta,
              },
            });
          },
        });
        const totalAuthorized = leases.reduce((a, b) => a + b, 0);
        expect(leases).toHaveLength(6);
        expect(totalAuthorized).toBeLessThanOrEqual(cap + 1e-9);
        expect(summary.outcome).toBe("alpha-win");
        expect(summary.costIncomplete).toBe(true);
        expect(controls.every((c) => c.killCount === 1)).toBe(true);
      }

      // 3) Ctrl-C / abort signal during queue cancels immediately and cleans up all 6 clients!
      const queueAbort = new AbortController();
      const qControls: ReturnType<typeof makeControllableClient>[] = [];
      await expect(
        runArenaEval({
          home: tmpHome,
          teamA: { driver: "stub", model: "stub" },
          teamB: { driver: "stub", model: "stub" },
          server: "127.0.0.1:3724",
          realm: "WrathBench",
          binary: "/bin/true",
          dataDir: tmpHome,
          signal: queueAbort.signal,
          log: () => {},
          spawnClient: (m, p, r) => {
            const ctrl = makeControllableClient(m, p, r);
            qControls.push(ctrl);
            return ctrl.client;
          },
          queueAndEnterArena: async (_clients, _c, _t, _l, sig) => {
            setTimeout(() => queueAbort.abort(), 20);
            await new Promise<void>((_, reject) => {
              sig?.addEventListener("abort", () => reject(new Error("aborted while queuing")), { once: true });
            });
            return 559;
          },
        }),
      ).rejects.toThrow(/aborted while queuing/);
      expect(qControls).toHaveLength(6);
      expect(qControls.every((c) => c.killCount === 1 && c.exited)).toBe(true);

      // 4) Failed seat immediately aborts the other 5 paid seats, awaits their finalizers, saves match.json, and throws ArenaMatchError!
      let abortedSiblings = 0;
      let finalizedSiblings = 0;
      let observedRootDuringExit = false;
      let failedMatchErr: ArenaMatchError | null = null;
      try {
        await runArenaEval({
          home: tmpHome,
          teamA: { driver: "claude", model: "sonnet" },
          teamB: { driver: "codex", model: "gpt-5.4" },
          server: "127.0.0.1:3724",
          realm: "WrathBench",
          binary: "/bin/true",
          dataDir: tmpHome,
          log: () => {},
          spawnClient: (m, p, root) => {
            let resolveExit!: (code: number) => void;
            const exited = new Promise<number>((r) => {
              resolveExit = r;
            });
            return {
              member: m,
              port: p,
              url: `http://127.0.0.1:${p}`,
              token: `tok-${m.member}`,
              tokenFile: join(root, `${m.member}.tok`),
              logFile: join(root, `${m.member}.log`),
              proc: {
                exited,
                kill: () => {
                  setTimeout(() => {
                    // Clients root MUST still exist until client exits finish!
                    if (existsSync(root)) observedRootDuringExit = true;
                    resolveExit(0);
                  }, 15);
                },
              },
            };
          },
          queueAndEnterArena: async () => 559,
          runMemberEval: async (opts) => {
            if (opts.party!.member === "alphawar") {
              await Bun.sleep(10);
              throw new Error("driver crash on Alphawar");
            }
            await new Promise<void>((r) => {
              if (opts.externalSignal?.aborted) {
                abortedSiblings++;
                return r();
              }
              opts.externalSignal?.addEventListener(
                "abort",
                () => {
                  abortedSiblings++;
                  r();
                },
                { once: true },
              );
            });
            await Bun.sleep(10);
            finalizedSiblings++;
            return makeSeatSummary({
              member: ARENA_3V3_MEMBERS.find((x) => x.member === opts.party!.member)!,
              endReason: "member-failed:alphawar",
              costUsd: 0.05,
              metrics: { arenaMap: 559, arenaTeamFaction: null, arenaWinnerFaction: null, arenaWon: false },
            });
          },
        });
      } catch (err) {
        if (err instanceof ArenaMatchError) failedMatchErr = err;
        else throw err;
      }
      expect(failedMatchErr).not.toBeNull();
      expect(abortedSiblings).toBe(5);
      expect(finalizedSiblings).toBe(5);
      expect(observedRootDuringExit).toBe(true);
      expect(failedMatchErr!.summary.outcome).toBe("invalid");
      expect(failedMatchErr!.summary.winnerTeam).toBeNull();
      expect(failedMatchErr!.summary.costIncomplete).toBe(true);
      const diagJson = join(tmpHome, "evals", "arena-matches", failedMatchErr!.summary.matchId, "match.json");
      expect(existsSync(diagJson)).toBe(true);
      expect(formatArenaSummary(failedMatchErr!.summary)).toContain("INVALID");

      // 5) All 6 seats throwing -> invalid (NOT draw / $0), costIncomplete=true, throws ArenaMatchError!
      let allThrowErr: ArenaMatchError | null = null;
      try {
        await runArenaEval({
          home: tmpHome,
          teamA: { driver: "stub", model: "stub" },
          teamB: { driver: "stub", model: "stub" },
          server: "127.0.0.1:3724",
          realm: "WrathBench",
          binary: "/bin/true",
          dataDir: tmpHome,
          log: () => {},
          spawnClient: (m, p, r) => makeControllableClient(m, p, r).client,
          queueAndEnterArena: async () => 559,
          runMemberEval: async () => {
            throw new Error("boom");
          },
        });
      } catch (err) {
        if (err instanceof ArenaMatchError) allThrowErr = err;
        else throw err;
      }
      expect(allThrowErr).not.toBeNull();
      expect(allThrowErr!.summary.outcome).toBe("invalid");
      expect(allThrowErr!.summary.winnerTeam).toBeNull();
      expect(allThrowErr!.summary.costIncomplete).toBe(true);

      // 6) Client process exiting unexpectedly mid-match aborts all 6 paid seats and fails closed!
      const crashControls: ReturnType<typeof makeControllableClient>[] = [];
      let crashAborts = 0;
      let crashErr: ArenaMatchError | null = null;
      try {
        await runArenaEval({
          home: tmpHome,
          teamA: { driver: "stub", model: "stub" },
          teamB: { driver: "stub", model: "stub" },
          server: "127.0.0.1:3724",
          realm: "WrathBench",
          binary: "/bin/true",
          dataDir: tmpHome,
          log: () => {},
          spawnClient: (m, p, r) => {
            const ctrl = makeControllableClient(m, p, r);
            crashControls.push(ctrl);
            return ctrl.client;
          },
          queueAndEnterArena: async () => 559,
          runMemberEval: async (opts) => {
            if (opts.party!.member === "alphawar") {
              setTimeout(() => crashControls[0]!.crash(137), 15);
            }
            await new Promise<void>((r) => {
              if (opts.externalSignal?.aborted) {
                crashAborts++;
                return r();
              }
              opts.externalSignal?.addEventListener(
                "abort",
                () => {
                  crashAborts++;
                  r();
                },
                { once: true },
              );
            });
            return makeSeatSummary({
              member: ARENA_3V3_MEMBERS.find((x) => x.member === opts.party!.member)!,
              endReason: "client-exited:alphawar",
              metrics: { arenaMap: 559, arenaTeamFaction: null, arenaWinnerFaction: null, arenaWon: false },
            });
          },
        });
      } catch (err) {
        if (err instanceof ArenaMatchError) crashErr = err;
        else throw err;
      }
      expect(crashErr).not.toBeNull();
      expect(crashAborts).toBe(6);
      expect(crashErr!.summary.outcome).toBe("invalid");
      expect(crashErr!.summary.invalidReason).toContain("exited unexpectedly");

      // 7) Premature `max-turns` on Alphapriest before official match end MUST abort all 5 waiting siblings
      //    AND take precedence over a racing late beta-win callback (no scored 2v3)!
      let waitingSiblingsAborted = 0;
      let maxTurnsErr: ArenaMatchError | null = null;
      try {
        await runArenaEval({
          home: tmpHome,
          teamA: { driver: "claude", model: "sonnet" },
          teamB: { driver: "codex", model: "gpt-5.4" },
          server: "127.0.0.1:3724",
          realm: "WrathBench",
          binary: "/bin/true",
          dataDir: tmpHome,
          log: () => {},
          spawnClient: (m, p, r) => makeControllableClient(m, p, r).client,
          queueAndEnterArena: async () => 559,
          runMemberEval: async (opts) => {
            const member = ARENA_3V3_MEMBERS.find((x) => x.member === opts.party!.member)!;
            if (member.member === "alphapriest") {
              await Bun.sleep(10);
              return makeSeatSummary({
                member,
                status: "failed",
                endReason: "max-turns",
                metrics: { arenaMap: 559, arenaTeamFaction: 0, arenaWinnerFaction: null, arenaWon: false },
              });
            }
            await new Promise<void>((r) => {
              if (opts.externalSignal?.aborted) {
                waitingSiblingsAborted++;
                return r();
              }
              opts.externalSignal?.addEventListener(
                "abort",
                () => {
                  waitingSiblingsAborted++;
                  r();
                },
                { once: true },
              );
            });
            // Simulate a racing late beta-win callback arriving while siblings unwind after Alphapriest hit max-turns!
            if (member.member === "betawar") {
              opts.onArenaMatchEnd?.({
                winnerFaction: 1,
                teamFaction: 1,
                won: true,
                map: 559,
                elapsedMs: 120_000,
                roster: { status: "verified", alphaFaction: 0, betaFaction: 1 },
              });
            }
            const isBeta = member.team === "beta";
            return makeSeatSummary({
              member,
              endReason: "member-ended-early:alphapriest:max-turns",
              metrics: {
                arenaMap: 559,
                arenaTeamFaction: isBeta ? 1 : 0,
                arenaWinnerFaction: 1,
                arenaWon: isBeta,
              },
            });
          },
        });
      } catch (err) {
        if (err instanceof ArenaMatchError) maxTurnsErr = err;
        else throw err;
      }
      expect(waitingSiblingsAborted).toBe(5);
      expect(maxTurnsErr).not.toBeNull();
      expect(maxTurnsErr!.summary.outcome).toBe("invalid");
      expect(maxTurnsErr!.summary.winnerTeam).toBeNull();
      expect(maxTurnsErr!.summary.invalidReason).toContain("Alphapriest");
      expect(maxTurnsErr!.summary.invalidReason).toContain("max-turns");

      // 8) Valid late 6-row final board delivered via onArenaFinalSnapshot (after initial match-end had empty board)
      //    certifies the match cleanly!
      const lateBoardSummary = await runArenaEval({
        home: tmpHome,
        teamA: { driver: "claude", model: "sonnet" },
        teamB: { driver: "codex", model: "gpt-5.4" },
        server: "127.0.0.1:3724",
        realm: "WrathBench",
        binary: "/bin/true",
        dataDir: tmpHome,
        matchEndGraceMs: 25,
        log: () => {},
        spawnClient: (m, p, r) => makeControllableClient(m, p, r).client,
        queueAndEnterArena: async () => 559,
        runMemberEval: async (opts) => {
          const member = ARENA_3V3_MEMBERS.find((x) => x.member === opts.party!.member)!;
          const isAlpha = member.team === "alpha";
          if (member.member === "alphawar") {
            // First callback has no board yet; final snapshot delivers the verified 6-player board!
            opts.onArenaMatchEnd?.({
              winnerFaction: 0,
              teamFaction: 0,
              won: true,
              map: 559,
              elapsedMs: 120_000,
              roster: { status: "none", alphaFaction: null, betaFaction: null },
            });
          } else {
            await new Promise<void>((r) => {
              if (opts.externalSignal?.aborted) return r();
              opts.externalSignal?.addEventListener("abort", () => r(), { once: true });
            });
          }
          opts.onArenaFinalSnapshot?.({
            map: 559,
            teamFaction: isAlpha ? 0 : 1,
            winnerFaction: 0,
            won: isAlpha,
            roster: { status: "verified", alphaFaction: 0, betaFaction: 1 },
          });
          return makeSeatSummary({
            member,
            endReason: member.member === "alphawar" ? "goal-complete" : "arena-match-end",
            metrics: {
              arenaMap: 559,
              arenaTeamFaction: isAlpha ? 0 : 1,
              arenaWinnerFaction: 0,
              arenaWon: isAlpha,
              arenaEnemyEliminations: isAlpha ? 3 : 1,
            },
          });
        },
      });
      expect(lateBoardSummary.outcome).toBe("alpha-win");
      expect(lateBoardSummary.winnerTeam).toBe("alpha");
      expect(lateBoardSummary.rosterVerified).toBe(true);

      // 9) First pre-result `episode-limit` on Alphapriest MUST cancel all 5 remaining active seats
      //    and latch `timeout` so late Beta winner fields returned during unwind cannot produce `beta-win`!
      let timeoutSiblingsAborted = 0;
      const timeoutSummary = await runArenaEval({
        home: tmpHome,
        teamA: { driver: "claude", model: "sonnet" },
        teamB: { driver: "codex", model: "gpt-5.4" },
        server: "127.0.0.1:3724",
        realm: "WrathBench",
        binary: "/bin/true",
        dataDir: tmpHome,
        log: () => {},
        spawnClient: (m, p, r) => makeControllableClient(m, p, r).client,
        queueAndEnterArena: async () => 559,
        runMemberEval: async (opts) => {
          const member = ARENA_3V3_MEMBERS.find((x) => x.member === opts.party!.member)!;
          if (member.member === "alphapriest") {
            await Bun.sleep(10);
            return makeSeatSummary({
              member,
              status: "failed",
              endReason: "episode-limit",
              metrics: { arenaMap: 559, arenaTeamFaction: 0, arenaWinnerFaction: null, arenaWon: false },
            });
          }
          await new Promise<void>((r) => {
            if (opts.externalSignal?.aborted) {
              timeoutSiblingsAborted++;
              return r();
            }
            opts.externalSignal?.addEventListener(
              "abort",
              () => {
                timeoutSiblingsAborted++;
                r();
              },
              { once: true },
            );
          });
          // Simulate late Beta winner returned during unwind after Alphapriest already hit episode-limit!
          const isBeta = member.team === "beta";
          opts.onArenaFinalSnapshot?.({
            map: 559,
            teamFaction: isBeta ? 1 : 0,
            winnerFaction: 1,
            won: isBeta,
            roster: { status: "verified", alphaFaction: 0, betaFaction: 1 },
          });
          return makeSeatSummary({
            member,
            endReason: "episode-limit",
            metrics: { arenaMap: 559, arenaTeamFaction: isBeta ? 1 : 0, arenaWinnerFaction: 1, arenaWon: isBeta },
          });
        },
      });
      expect(timeoutSiblingsAborted).toBe(5);
      expect(timeoutSummary.outcome).toBe("timeout");
      expect(timeoutSummary.winnerTeam).toBeNull();

      // 10) External cancellation BEFORE official result MUST latch synchronously and NEVER become a win
      //     even when all 6 unwinding seats return late verified Beta winner snapshots!
      const preEndCancel = new AbortController();
      let preEndCancelSeen = 0;
      const preEndSummary = await runArenaEval({
        home: tmpHome,
        teamA: { driver: "claude", model: "sonnet" },
        teamB: { driver: "codex", model: "gpt-5.4" },
        server: "127.0.0.1:3724",
        realm: "WrathBench",
        binary: "/bin/true",
        dataDir: tmpHome,
        signal: preEndCancel.signal,
        log: () => {},
        spawnClient: (m, p, r) => makeControllableClient(m, p, r).client,
        queueAndEnterArena: async () => 559,
        runMemberEval: async (opts) => {
          const member = ARENA_3V3_MEMBERS.find((x) => x.member === opts.party!.member)!;
          if (member.member === "alphawar") {
            setTimeout(() => preEndCancel.abort(), 15);
          }
          await new Promise<void>((r) => {
            if (opts.externalSignal?.aborted) {
              preEndCancelSeen++;
              return r();
            }
            opts.externalSignal?.addEventListener(
              "abort",
              () => {
                preEndCancelSeen++;
                r();
              },
              { once: true },
            );
          });
          const isBeta = member.team === "beta";
          opts.onArenaMatchEnd?.({
            winnerFaction: 1,
            teamFaction: isBeta ? 1 : 0,
            won: isBeta,
            map: 559,
            elapsedMs: 120_000,
            roster: { status: "verified", alphaFaction: 0, betaFaction: 1 },
          });
          opts.onArenaFinalSnapshot?.({
            map: 559,
            teamFaction: isBeta ? 1 : 0,
            winnerFaction: 1,
            won: isBeta,
            roster: { status: "verified", alphaFaction: 0, betaFaction: 1 },
          });
          return makeSeatSummary({
            member,
            endReason: "manual-stop",
            metrics: { arenaMap: 559, arenaTeamFaction: isBeta ? 1 : 0, arenaWinnerFaction: 1, arenaWon: isBeta },
          });
        },
      });
      expect(preEndCancelSeen).toBe(6);
      expect(preEndSummary.outcome).toBe("incomplete");
      expect(preEndSummary.winnerTeam).toBeNull();

      // 11) Reverse ordering: external cancellation AFTER official result fires MUST preserve valid post-result victory!
      const postEndCancel = new AbortController();
      const postEndSummary = await runArenaEval({
        home: tmpHome,
        teamA: { driver: "claude", model: "sonnet" },
        teamB: { driver: "codex", model: "gpt-5.4" },
        server: "127.0.0.1:3724",
        realm: "WrathBench",
        binary: "/bin/true",
        dataDir: tmpHome,
        signal: postEndCancel.signal,
        matchEndGraceMs: 25,
        log: () => {},
        spawnClient: (m, p, r) => makeControllableClient(m, p, r).client,
        queueAndEnterArena: async () => 559,
        runMemberEval: async (opts) => {
          const member = ARENA_3V3_MEMBERS.find((x) => x.member === opts.party!.member)!;
          const isBeta = member.team === "beta";
          if (member.member === "betawar") {
            opts.onArenaMatchEnd?.({
              winnerFaction: 1,
              teamFaction: 1,
              won: true,
              map: 559,
              elapsedMs: 120_000,
              roster: { status: "verified", alphaFaction: 0, betaFaction: 1 },
            });
            // Now external cancellation arrives DURING post-result unwind!
            postEndCancel.abort();
          } else {
            await new Promise<void>((r) => {
              if (opts.externalSignal?.aborted) return r();
              opts.externalSignal?.addEventListener("abort", () => r(), { once: true });
            });
          }
          opts.onArenaFinalSnapshot?.({
            map: 559,
            teamFaction: isBeta ? 1 : 0,
            winnerFaction: 1,
            won: isBeta,
            roster: { status: "verified", alphaFaction: 0, betaFaction: 1 },
          });
          return makeSeatSummary({
            member,
            endReason: member.member === "betawar" ? "goal-complete" : "manual-stop",
            metrics: { arenaMap: 559, arenaTeamFaction: isBeta ? 1 : 0, arenaWinnerFaction: 1, arenaWon: isBeta },
          });
        },
      });
      expect(postEndSummary.outcome).toBe("beta-win");
      expect(postEndSummary.winnerTeam).toBe("beta");
      expect(postEndSummary.rosterVerified).toBe(true);
    } finally {
      rmSync(tmpHome, { recursive: true, force: true });
    }
  });

  test("stageArenaEval honors AbortSignal between characters so Ctrl-C stops before resetting subsequent characters", async () => {
    const envDir = makeFakeEnvDir({
      WRATHBENCH_DB_ROOT_PASSWORD: "db",
      WRATHBENCH_MODULE_SECRET: "sec",
      WRATHBENCH_STAGER_PASSWORD: "soap",
    });
    const savedEnv = {
      db: process.env.WRATHBENCH_DB_ROOT_PASSWORD,
      sec: process.env.WRATHBENCH_MODULE_SECRET,
      soap: process.env.WRATHBENCH_STAGER_PASSWORD,
      soapAlt: process.env.WRATHBENCH_SOAP_PASSWORD,
    };
    delete process.env.WRATHBENCH_DB_ROOT_PASSWORD;
    delete process.env.WRATHBENCH_MODULE_SECRET;
    delete process.env.WRATHBENCH_STAGER_PASSWORD;
    delete process.env.WRATHBENCH_SOAP_PASSWORD;

    try {
      const abortCtrl = new AbortController();
      const resetNames: string[] = [];
      const twoAlpha = ARENA_TEAM_ALPHA.slice(0, 2);
      await expect(
        stageArenaEval({
          wrathbenchDir: envDir,
          members: twoAlpha,
          signal: abortCtrl.signal,
          log: () => {},
          deps: {
            existsSync: () => true,
            sleep: async () => {},
            soapCommand: async () => "ok",
            execMysql: async (_c, _p, sql) => {
              const resetMatch = sql.match(/AND name = '([^']+)' AND race = .*DELETE FROM character_spell/);
              if (resetMatch) resetNames.push(resetMatch[1]!);
              const nameMatch = sql.match(/WHERE c\.name='([^']+)'/);
              if (nameMatch) {
                const idx = twoAlpha.findIndex((x) => x.character === nameMatch[1]);
                const m = twoAlpha[idx]!;
                return `${500 + idx}\t${50 + idx}\t${m.race}\t${m.class}\t0\t${m.account}`;
              }
              if (sql.includes("SELECT ci.bag, ci.slot, ii.itemEntry")) {
                // Trigger Ctrl-C right as member 1 finishes verification — member 2 MUST NOT be reset!
                abortCtrl.abort();
                return makeStagedInventoryOutput(twoAlpha[0]!.arenaClass);
              }
              return "0";
            },
            loadSdk: async () => ({
              connect: async () => ({
                createSession: async () => {},
                inviteToGroup: async () => {},
                acceptGroupInvite: async () => {},
                leaveGroup: async () => {},
                logout: async () => {},
                close: () => {},
              }),
            }),
          },
        }),
      ).rejects.toThrow(/Arena staging aborted \(before-alphamage\)/);
      expect(resetNames).toEqual(["Alphawar"]);
    } finally {
      if (savedEnv.db !== undefined) process.env.WRATHBENCH_DB_ROOT_PASSWORD = savedEnv.db;
      if (savedEnv.sec !== undefined) process.env.WRATHBENCH_MODULE_SECRET = savedEnv.sec;
      if (savedEnv.soap !== undefined) process.env.WRATHBENCH_STAGER_PASSWORD = savedEnv.soap;
      if (savedEnv.soapAlt !== undefined) process.env.WRATHBENCH_SOAP_PASSWORD = savedEnv.soapAlt;
      rmSync(envDir, { recursive: true, force: true });
    }
  });
});
