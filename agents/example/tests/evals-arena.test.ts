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
  type EvalMetrics,
} from "../../console/server/evals.ts";
import { buildSampleLua, SessionSampler } from "../../mcp/src/session/sampler.ts";
import { SessionWriter } from "../../mcp/src/session/writer.ts";
import { formatArenaSummary, runArenaEval, type ArenaSpawnedClient } from "../src/evals/arena.ts";
import { formatNudge, scoreProgressFingerprint } from "../src/evals/drivers/shared.ts";
import { buildPollLua, runEval } from "../src/evals/runner.ts";
import {
  buildArenaEquipBagsSql,
  buildArenaEquipGearSql,
  buildArenaOfflineResetSql,
  stageArenaEval,
  verifyArenaInventoryRows,
} from "../src/evals/stage-arena.ts";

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

function makeStagedInventoryOutput(spec: "arms" | "frost" | "discipline", omitSlot?: number): string {
  const lines: string[] = [];
  for (const g of ARENA_PVP_LOADOUTS[spec].gear) {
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

describe("arena-3v3@1 symmetric 3v3 PvP eval", () => {
  test("registers arena-3v3@1 with symmetric WMP mirror rosters, Furious Gladiator gear, and neutral prompt", () => {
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
    // Exact mirror class/spec/race composition for fair Model A vs Model B benchmarks.
    expect(ARENA_TEAM_ALPHA.map((m) => `${m.race}:${m.class}:${m.arenaSpec}`)).toEqual(
      ARENA_TEAM_BETA.map((m) => `${m.race}:${m.class}:${m.arenaSpec}`),
    );
    // All 6 accounts & character names must be distinct.
    expect(new Set(ARENA_3V3_MEMBERS.map((m) => m.account)).size).toBe(6);
    expect(new Set(ARENA_3V3_MEMBERS.map((m) => m.character)).size).toBe(6);
    // Every loadout includes Medallion of the Alliance (42124) in slot 12.
    for (const spec of ["arms", "frost", "discipline"] as const) {
      const trinket = ARENA_PVP_LOADOUTS[spec].gear.find((g) => g.equipSlot === 12);
      expect(trinket?.itemId).toBe(42124);
    }

    const prompt = buildArenaPrompt(ARENA_TEAM_ALPHA[0], ARENA_TEAM_ALPHA, ARENA_TEAM_BETA);
    expect(prompt).toContain("Alphawar");
    expect(prompt).toContain("Team Alpha");
    expect(prompt).toContain("Betawar");
    expect(prompt).toContain("arena1");
    expect(prompt).toContain("Medallion of the Alliance");
  });

  test("scoreArena scores clean 3-0 sweeps, close victories, losses with partial credit, and pre-entry state deterministically", () => {
    // 1) Clean 3-0 victory in 2.5m with 70k combined output -> 100/100!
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
    expect(sweep.rubric.goal.detail).toContain("Nagrand Arena");
    expect(sweep.rubric.quests.score).toBe(25);
    expect(sweep.rubric.progression.score).toBe(10);
    expect(sweep.rubric.survival.score).toBe(10);
    expect(sweep.rubric.speed.score).toBe(5);
    expect(sweep.quests).toHaveLength(3);
    expect(sweep.quests.every((q) => q.done)).toBe(true);

    // 2) Slower 3-2 victory in 9m -> speed decays cleanly (3/5) and survival reflects 2 team deaths (3.3/10).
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

    // 3) Hard-fought 2-3 loss -> passed=false, keeps Arena entry (10) + 2/3 elims (16.7) + impact (5).
    const loss = scoreArena(
      ARENA_3V3,
      baseMetrics({
        arenaMap: 617,
        arenaTeamFaction: 1,
        arenaWinnerFaction: 0,
        arenaWon: false,
        arenaEndedAtMs: 5 * 60_000,
        arenaEnemyEliminations: 2,
        arenaTeamDeaths: 3,
        arenaDamageDone: 20_000,
        arenaHealingDone: 10_000,
      }),
    );
    expect(loss.passed).toBe(false);
    expect(loss.rubric.goal.score).toBe(10);
    expect(loss.rubric.goal.detail).toContain("Lost 3v3 in Dalaran Sewers");
    expect(loss.rubric.quests.score).toBe(16.7);
    expect(loss.rubric.progression.score).toBe(5);
    expect(loss.rubric.survival.score).toBe(0);
    expect(loss.rubric.speed.score).toBe(0);
    expect(loss.total).toBe(31.7);
  });

  test("SessionSampler -> SessionWriter -> scoreSessionDir replays arena-3v3@1 identically and honors maxTs without leaking player names", async () => {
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
              player: { name: "Alphawar", race: "Human", class: "WARRIOR", level: 80, health: 28000, health_max: 28000 },
              world: { map: 559, x: 4055, y: 2920, z: 13.7, facing: 0, zone_id: 3698, area_id: 3698 },
            };
          },
          async events() {
            return { events: [], next: 1 };
          },
          async lua() {
            tick += 1;
            return {
              ok: true,
              values: [
                {
                  guid: "0x10",
                  name: "Alphawar",
                  race: "Human",
                  class: "WARRIOR",
                  level: 80,
                  xp: 0,
                  money: 100000,
                  completed: [],
                  arenaBoard:
                    tick === 1
                      ? { teamFaction: 1, winnerFaction: null, enemyEliminations: 1, teamDeaths: 0, damageDone: 25000, healingDone: 10000 }
                      : { teamFaction: 1, winnerFaction: 1, enemyEliminations: 3, teamDeaths: 0, damageDone: 48000, healingDone: 20000 },
                },
              ],
            };
          },
        },
      });

      expect(await sampler.tick()).toBe(true);
      expect(await sampler.tick()).toBe(true);
      writer.close();

      // Verify zero opponent/foreign player names are serialized in the arena event rows.
      const eventsDir = join(dir, "events");
      const rawEvents = readdirSync(eventsDir)
        .map((f) => {
          const buf = readFileSync(join(eventsDir, f));
          return new TextDecoder().decode(f.endsWith(".zst") ? Bun.zstdDecompressSync(buf) : buf);
        })
        .join("\n");
      expect(rawEvents).toContain('"kind":"arena"');
      expect(rawEvents).not.toContain("Betawar");

      // Full replay -> 100/100 victory!
      const full = scoreSessionDir(dir, { evalId: ARENA_3V3_EVAL_ID });
      expect(full.score.passed).toBe(true);
      expect(full.score.total).toBe(100);
      expect(full.score.metrics.arenaMap).toBe(559);
      expect(full.score.metrics.arenaEnemyEliminations).toBe(3);

      // Clipped at tick 1 -> mid-match 1/3 eliminations, not yet won!
      const clipped = scoreSessionDir(dir, { evalId: ARENA_3V3_EVAL_ID, maxTs: t0 + 90_000 });
      expect(clipped.score.passed).toBe(false);
      expect(clipped.score.metrics.arenaEnemyEliminations).toBe(1);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("runEval enforces Arena start preconditions and auto-stops with goal-complete when GetBattlefieldWinner fires", async () => {
    const tmpHome = mkdtempSync(join(tmpdir(), "wp-arena-run-"));
    let mockLevel = 80;
    let mockParty = 2;
    let mockMap = 559;
    let mockWinner: number | null = null;
    let mockElims = 0;
    let matchEndObserved = false;

    expect(buildPollLua(false, true, [], false, true)).toContain("GetBattlefieldWinner");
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
                arenaBoard: {
                  teamFaction: 1,
                  winnerFaction: mockWinner,
                  enemyEliminations: mockElims,
                  teamDeaths: 0,
                  damageDone: mockElims * 20_000,
                  healingDone: mockElims * 5_000,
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
      // 1) Wrong level / missing teammates / wrong map must fail preconditions.
      mockLevel = 60;
      mockParty = 0;
      mockMap = 36;
      await expect(
        runEval({
          home: tmpHome,
          evalId: ARENA_3V3_EVAL_ID,
          driver: "stub",
          model: "stub",
          url: `http://127.0.0.1:${server.port}`,
          token: "tok",
          log: () => {},
        }),
      ).rejects.toThrow(/expected staged level 80.*expected at least 2.*expected Arena map/);

      // 2) Clean Lv80 3-man party inside Nagrand Arena -> auto-stops on GetBattlefieldWinner()!
      mockLevel = 80;
      mockParty = 2;
      mockMap = 559;
      mockWinner = null;
      mockElims = 0;

      const summary = await runEval({
        home: tmpHome,
        evalId: ARENA_3V3_EVAL_ID,
        driver: "stub",
        model: "stub",
        url: `http://127.0.0.1:${server.port}`,
        token: "tok",
        pollMs: 25,
        maxDurationMs: 5_000,
        onArenaMatchEnd: (info) => {
          matchEndObserved = info.won && info.winnerFaction === 1;
        },
        drivers: {
          stub: {
            id: "stub",
            label: "fake arena combatant",
            async run(ctx) {
              const s0 = ctx.latestScore()!;
              const fp0 = scoreProgressFingerprint(s0);
              expect(formatNudge(ctx, 30_000)).toContain("Opponents eliminated: 0/3");
              mockElims = 3;
              mockWinner = 1;
              await new Promise<void>((r) => {
                if (ctx.signal.aborted) return r();
                ctx.signal.addEventListener("abort", () => r(), { once: true });
              });
              expect(scoreProgressFingerprint(ctx.latestScore()!)).not.toBe(fp0);
              return { turns: 1, toolCalls: 0, costUsd: 0, tokens: null, endReason: "completed" };
            },
          },
        },
        log: () => {},
      });

      expect(matchEndObserved).toBe(true);
      expect(summary.score.passed).toBe(true);
      expect(summary.score.total).toBe(100);
      expect(summary.run.status).toBe("passed");
      expect(summary.run.endReason).toBe("goal-complete");
    } finally {
      server.stop(true);
      rmSync(tmpHome, { recursive: true, force: true });
    }
  });

  test("stage-arena preflights with zero DB writes, binds GUID-locked SQL, and verifies PvP gear slots", async () => {
    const member = ARENA_TEAM_ALPHA[0]!;
    const target = { guid: 101, accountId: 11, characterName: "Alphawar" };

    const resetSql = buildArenaOfflineResetSql(target, member);
    expect(resetSql).toContain("START TRANSACTION;");
    expect(resetSql).toContain("WHERE guid = 101 AND account = 11 AND name = 'Alphawar' AND race = 1 AND class = 1 AND online = 0 FOR UPDATE");
    expect(resetSql).toContain("STAGE_TARGET_MISMATCH");
    expect(resetSql).toContain("level = 80");
    expect(resetSql).toContain("DELETE FROM character_spell WHERE guid = @g;");
    expect(resetSql).toContain("TrainerId = 1");
    expect(resetSql).toContain("COMMIT;");

    const bagsSql = buildArenaEquipBagsSql(target, member);
    expect(bagsSql).toContain("21841");
    expect(bagsSql).toContain("STAGE_TARGET_MISMATCH");

    const gearSql = buildArenaEquipGearSql(target, member);
    expect(gearSql).toContain("42124"); // Medallion of the Alliance
    expect(gearSql).toContain("42333"); // Furious Gladiator's Greatsword
    expect(gearSql).toContain("STAGE_TARGET_MISMATCH");

    expect(() => verifyArenaInventoryRows(member, makeStagedInventoryOutput("arms"))).not.toThrow();
    expect(() => verifyArenaInventoryRows(member, makeStagedInventoryOutput("arms", 12))).toThrow(
      /missing Medallion of the Alliance/,
    );

    // Missing SOAP password -> fails with ZERO mysql calls.
    const envDirNoSoap = makeFakeEnvDir({ WRATHBENCH_DB_ROOT_PASSWORD: "db", WRATHBENCH_MODULE_SECRET: "sec" });
    const saved = {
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
      const sqlCalls: string[] = [];
      await expect(
        stageArenaEval({
          wrathbenchDir: envDirNoSoap,
          log: () => {},
          deps: {
            existsSync: () => true,
            execMysql: async (_c, _p, sql) => {
              sqlCalls.push(sql);
              return "";
            },
          },
        }),
      ).rejects.toThrow(/WRATHBENCH_STAGER_PASSWORD/);
      expect(sqlCalls).toHaveLength(0);
    } finally {
      if (saved.db !== undefined) process.env.WRATHBENCH_DB_ROOT_PASSWORD = saved.db;
      if (saved.sec !== undefined) process.env.WRATHBENCH_MODULE_SECRET = saved.sec;
      if (saved.soap !== undefined) process.env.WRATHBENCH_STAGER_PASSWORD = saved.soap;
      if (saved.soapAlt !== undefined) process.env.WRATHBENCH_SOAP_PASSWORD = saved.soapAlt;
      rmSync(envDirNoSoap, { recursive: true, force: true });
    }
  });

  test("runArenaEval orchestrates head-to-head Model A vs Model B, stops both teams on victory, writes match.json, and kills all 6 clients", async () => {
    const tmpHome = mkdtempSync(join(tmpdir(), "wp-arena-match-"));
    let killedCount = 0;
    const seenDrivers = new Map<string, string>();
    try {
      const summary = await runArenaEval({
        home: tmpHome,
        teamA: { driver: "claude", model: "sonnet" },
        teamB: { driver: "codex", model: "gpt-5.4" },
        server: "127.0.0.1:3724",
        realm: "WrathBench",
        binary: "/bin/true",
        dataDir: tmpHome,
        log: () => {},
        spawnClient: (member, port, root): ArenaSpawnedClient => ({
          member,
          port,
          url: `http://127.0.0.1:${port}`,
          token: `tok-${member.member}`,
          tokenFile: join(root, `${member.member}.tok`),
          logFile: join(root, `${member.member}.log`),
          proc: {
            exited: Promise.resolve(0),
            kill: () => {
              killedCount += 1;
            },
          },
        }),
        queueAndEnterArena: async () => 559,
        runMemberEval: async (opts) => {
          const team = opts.party?.role.startsWith("alpha:") ? "alpha" : "beta";
          seenDrivers.set(opts.party!.member, `${opts.driver}:${opts.model}`);
          const won = team === "alpha";
          if (opts.party?.member === "alphawar") {
            opts.onArenaMatchEnd?.({ winnerFaction: 1, teamFaction: 1, won: true, map: 559, elapsedMs: 120_000 });
          }
          const score = scoreArena(
            ARENA_3V3,
            baseMetrics({
              arenaMap: 559,
              arenaTeamFaction: won ? 1 : 0,
              arenaWinnerFaction: 1,
              arenaWon: won,
              arenaEndedAtMs: 120_000,
              arenaEnemyEliminations: won ? 3 : 1,
              arenaTeamDeaths: won ? 1 : 3,
              arenaDamageDone: won ? 45_000 : 20_000,
              arenaHealingDone: won ? 20_000 : 12_000,
            }),
          );
          return {
            run: {
              id: `run-${opts.party?.member}`,
              evalId: ARENA_3V3_EVAL_ID,
              lane: "wrathplus",
              driver: opts.driver,
              model: opts.model,
              contract: "wrathbench",
              autoplay: false,
              standard: true,
              status: won ? "passed" : "failed",
              endReason: "goal-complete",
              startedAt: new Date().toISOString(),
              endedAt: new Date().toISOString(),
              maxDurationMs: 900_000,
              character: { name: opts.character ?? null, race: null, class: null },
              agentId: null,
              turns: 5,
              toolCalls: 12,
              costUsd: 0.15,
              tokens: null,
              hasSession: true,
            },
            score,
            runDir: tmpHome,
          };
        },
      });

      expect(summary.winnerTeam).toBe("alpha");
      expect(summary.arenaMap).toBe(559);
      expect(summary.arenaMapName).toBe("Nagrand Arena");
      expect(summary.teamA.driver).toBe("claude");
      expect(summary.teamB.driver).toBe("codex");
      expect(summary.teamA.eliminations).toBe(3);
      expect(summary.teamB.eliminations).toBe(1);
      expect(summary.members).toHaveLength(6);
      expect(killedCount).toBe(6);
      expect(seenDrivers.get("alphawar")).toBe("claude:sonnet");
      expect(seenDrivers.get("betawar")).toBe("codex:gpt-5.4");

      const matchJson = join(tmpHome, "evals", "arena-matches", summary.matchId, "match.json");
      expect(existsSync(matchJson)).toBe(true);
      const formatted = formatArenaSummary(summary);
      expect(formatted).toContain("TEAM ALPHA WINS (claude:sonnet)");
      expect(formatted).toContain("Nagrand Arena");
    } finally {
      rmSync(tmpHome, { recursive: true, force: true });
    }
  });
});
