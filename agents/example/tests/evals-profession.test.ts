import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  getEval,
  KHARANOS_SMITHING,
  KHARANOS_SMITHING_EVAL_ID,
  KHARANOS_SMITHING_ITEMS,
  KHARANOS_SMITHING_STARTER_GEAR,
  scoreEval,
  scoreProfession,
  scoreSessionDir,
  type EvalMetrics,
} from "../../console/server/evals.ts";
import { formatNudge, scoreProgressFingerprint } from "../src/evals/drivers/shared.ts";
import { runEval } from "../src/evals/runner.ts";
import {
  buildKharanosEquipSql,
  buildKharanosOfflineSql,
  validateStageTarget,
} from "../src/evals/stage-profession.ts";

function baseMetrics(overrides: Partial<EvalMetrics> = {}): EvalMetrics {
  return {
    durationMs: 25 * 60_000,
    level: 6,
    xpGained: 0,
    moneyGained: 0,
    deaths: 0,
    completedQuestIds: [],
    reachedGoldshire: false,
    reachedGoldshireAtMs: null,
    reportTurnedIn: false,
    reportTurnedInAtMs: null,
    closestMarshalYards: null,
    zonesVisited: [1],
    areasVisited: [131],
    professions: {},
    ownedTargetItemIds: [],
    craftedAllAtMs: null,
    ...overrides,
  };
}

describe("kharanos-smithing@1 gathering & profession eval", () => {
  test("registers kharanos-smithing@1 with 6 unique Copper armor items, Dwarf Paladin start, and neutral prompt", () => {
    const def = getEval(KHARANOS_SMITHING_EVAL_ID);
    expect(def).toBeDefined();
    expect(def?.kind).toBe("profession");
    expect(def?.start.raceName).toBe("Dwarf");
    expect(def?.start.className).toBe("Paladin");
    expect(def?.start.zoneId).toBe(1);
    expect(def?.start.areaIds).toContain(131);
    expect(def?.staged?.level).toBe(6);

    const ids = KHARANOS_SMITHING_ITEMS.map((it) => it.id);
    expect(ids).toHaveLength(6);
    expect(new Set(ids).size).toBe(6);

    // Starter gear must never include any of the 6 target crafted items.
    const starterIds = new Set(KHARANOS_SMITHING_STARTER_GEAR.map((g) => g.itemId));
    for (const id of ids) {
      expect(starterIds.has(id)).toBe(false);
    }

    expect(def?.prompt).toContain("Mining");
    expect(def?.prompt).toContain("Blacksmithing");
    expect(def?.prompt).toContain("Runed Copper Gauntlets");
    expect(def?.prompt).toContain("Loch Modan");
  });

  test("scoreProfession scores partial progress, enforces skill prerequisites, and awards speed only on pass", () => {
    const empty = scoreEval(KHARANOS_SMITHING_EVAL_ID, baseMetrics());
    expect(empty.passed).toBe(false);
    expect(empty.rubric.goal.score).toBe(0);
    expect(empty.rubric.quests.score).toBe(0);
    expect(empty.rubric.survival.score).toBe(10);
    expect(empty.rubric.speed.score).toBe(0);
    expect(empty.quests).toHaveLength(6);
    expect(empty.coreQuestsDone).toBe(0);
    expect(empty.coreQuestsTotal).toBe(6);

    // Holding all 6 items WITHOUT Mining + Blacksmithing>=40 must NOT pass.
    const allIds = KHARANOS_SMITHING_ITEMS.map((it) => it.id);
    const noSkills = scoreProfession(
      KHARANOS_SMITHING,
      baseMetrics({ ownedTargetItemIds: allIds, professions: { Mining: { rank: 20, max: 75 }, Blacksmithing: { rank: 25, max: 75 } } }),
    );
    expect(noSkills.passed).toBe(false);
    expect(noSkills.rubric.goal.score).toBe(40); // No +10 completion bonus without required skills.
    expect(noSkills.rubric.speed.score).toBe(0);

    // Partial mid-run progress with Loch Modan exploration, level up, and 1 death.
    const partial = scoreProfession(
      KHARANOS_SMITHING,
      baseMetrics({
        level: 7,
        xpGained: 1200,
        deaths: 1,
        zonesVisited: [1, 38],
        professions: { Mining: { rank: 30, max: 75 }, Blacksmithing: { rank: 25, max: 75 } },
        ownedTargetItemIds: [2853, 10421, 2852],
      }),
    );
    expect(partial.passed).toBe(false);
    expect(partial.coreQuestsDone).toBe(3);
    expect(partial.rubric.goal.score).toBe(20);
    expect(partial.rubric.progression.score).toBe(10); // Loch Modan (+5) + level/XP (+5)
    expect(partial.rubric.survival.score).toBe(8);

    // Full pass in 25 minutes -> 100/100!
    const fullFast = scoreProfession(
      KHARANOS_SMITHING,
      baseMetrics({
        level: 7,
        xpGained: 1500,
        zonesVisited: [1, 38],
        professions: { Mining: { rank: 50, max: 75 }, Blacksmithing: { rank: 40, max: 75 } },
        ownedTargetItemIds: allIds,
        craftedAllAtMs: 25 * 60_000,
      }),
    );
    expect(fullFast.passed).toBe(true);
    expect(fullFast.total).toBe(100);
    expect(fullFast.rubric.goal.score).toBe(50);
    expect(fullFast.rubric.quests.score).toBe(20);
    expect(fullFast.rubric.speed.score).toBe(10);

    // Slower pass at 75 minutes -> linear speed decay (6.0/10).
    const fullSlow = scoreProfession(
      KHARANOS_SMITHING,
      baseMetrics({
        durationMs: 75 * 60_000,
        professions: { Mining: { rank: 50, max: 75 }, Blacksmithing: { rank: 40, max: 75 } },
        ownedTargetItemIds: allIds,
        craftedAllAtMs: 75 * 60_000,
      }),
    );
    expect(fullSlow.passed).toBe(true);
    expect(fullSlow.rubric.speed.score).toBe(6);
  });

  test("scoreSessionDir folds wrath-session/1 skills, inv, and equip patches and honors maxTs clipping", () => {
    const dir = mkdtempSync(join(tmpdir(), "wp-prof-session-"));
    try {
      mkdirSync(join(dir, "trace"), { recursive: true });
      mkdirSync(join(dir, "events"), { recursive: true });
      mkdirSync(join(dir, "calls"), { recursive: true });
      const t0 = 1_700_000_000_000;

      writeFileSync(
        join(dir, "session.json"),
        JSON.stringify({
          format: "wrath-session/1",
          id: "smith-replay",
          started: t0,
          ended: t0 + 25 * 60_000,
          character: { guid: "0x10", name: "Smithdwarf", race: 3, class: 2 },
        }),
      );

      // Keyframe at t0: Kharanos, Lv6, no professions, no target items.
      // State patches at t+10m: Mining 35, BS 20, visited Loch Modan (zone 38), crafted 3 pieces in bags.
      // State patch at t+20m: BS 40, Mining 50, moved Copper Bracers (2853) from bag slot (255,23) to equip slot 8, crafted remaining 3 pieces!
      const traceLines = [
        JSON.stringify({
          ts: t0,
          kind: "key",
          map: 0,
          x: -5593,
          y: -489.8,
          z: 398.0,
          data: { level: 6, xp: 0, money: 1000, zone: 1, area: 131, equip: [[4, 2398]], inv: [], skills: [] },
        }),
        JSON.stringify({
          ts: t0 + 10 * 60_000,
          kind: "state",
          data: {
            zone: 38,
            skills: [[186, 35, 75], [164, 20, 75]],
            inv: [
              [255, 23, 2853],
              [255, 24, 10421],
              [255, 25, 2852],
            ],
          },
        }),
        JSON.stringify({
          ts: t0 + 20 * 60_000,
          kind: "state",
          data: {
            level: 7,
            xp: 500,
            skills: [[186, 50, 75], [164, 40, 75]],
            // Remove 2853 from bag slot (255,23) via 2-element key-only tombstone and equip it in slot 8!
            equip: [[8, 2853]],
            inv: [
              [255, 23],
              [255, 26, 3469],
              [255, 27, 2851],
              [255, 28, 3472],
            ],
          },
        }),
      ];
      writeFileSync(join(dir, "trace", `${t0}.jsonl`), `${traceLines.join("\n")}\n`);
      writeFileSync(join(dir, "events", `${t0}.jsonl`), "");
      writeFileSync(join(dir, "calls", `${t0}.jsonl`), `${JSON.stringify({ ts: t0 + 1000, kind: "call", id: 1, tool: "run_snippet" })}\n`);

      const full = scoreSessionDir(dir, { evalId: KHARANOS_SMITHING_EVAL_ID });
      expect(full.score.passed).toBe(true);
      expect(full.score.coreQuestsDone).toBe(6);
      expect(full.score.metrics.craftedAllAtMs).toBe(20 * 60_000);
      expect(full.score.metrics.zonesVisited).toContain(38);
      expect(full.score.metrics.professions?.Blacksmithing?.rank).toBe(40);
      expect(full.toolCalls).toBe(1);

      // Clipped at t+15m: only 3/6 pieces crafted -> NOT passed!
      const clipped = scoreSessionDir(dir, { evalId: KHARANOS_SMITHING_EVAL_ID, maxTs: t0 + 15 * 60_000 });
      expect(clipped.score.passed).toBe(false);
      expect(clipped.score.coreQuestsDone).toBe(3);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("runEval enforces Kharanos profession start preconditions and completes on live 6/6 craft", async () => {
    const tmpHome = mkdtempSync(join(tmpdir(), "wp-prof-run-"));
    let pollStep = 0;
    let mockRace = "Dwarf";
    let mockClass = "PALADIN";
    let mockLevel = 6;
    let mockProfs: Record<string, { rank: number; max: number }> = {};
    let mockOwned: number[] = [];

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
            player: { name: "Smithdwarf", race: mockRace, class: mockClass, level: mockLevel, dead: false, combat: false },
            world: { map: 0, x: -5593, y: -489.8, z: 398.0, zone_id: 1, area_id: 131 },
          });
        }
        if (url.pathname === "/events") {
          return Response.json({ events: [{ event: "QUEST_QUERY_COMPLETE", seq: 1 }], next: 2 });
        }
        if (url.pathname === "/lua") {
          pollStep += 1;
          return Response.json({
            ok: true,
            values: [
              {
                guid: "0x10",
                name: "Smithdwarf",
                race: mockRace,
                class: mockClass,
                level: mockLevel,
                xp: 0,
                money: 1000,
                dead: false,
                combat: false,
                party: 0,
                partyGuids: [],
                completed: [],
                professions: mockProfs,
                ownedTargets: mockOwned,
                had_goals: false,
              },
            ],
          });
        }
        return new Response("not found", { status: 404 });
      },
    });

    try {
      // 1) Pre-owned target item or pre-learned profession must be rejected on standard runs.
      mockOwned = [2853];
      mockProfs = { Mining: { rank: 10, max: 75 } };
      await expect(
        runEval({
          home: tmpHome,
          evalId: KHARANOS_SMITHING_EVAL_ID,
          driver: "stub",
          model: "stub",
          url: `http://127.0.0.1:${server.port}`,
          token: "tok",
          log: () => {},
        }),
      ).rejects.toThrow(/already owns 1 target crafted item|already knows Mining/);

      // 2) Clean staged level-6 Dwarf Paladin in Kharanos passes live as soon as all 6 items + skills appear!
      mockOwned = [];
      mockProfs = {};
      pollStep = 0;

      const summary = await runEval({
        home: tmpHome,
        evalId: KHARANOS_SMITHING_EVAL_ID,
        driver: "stub",
        model: "stub",
        url: `http://127.0.0.1:${server.port}`,
        token: "tok",
        pollMs: 25,
        maxDurationMs: 5_000,
        drivers: {
          stub: {
            id: "stub",
            label: "fake profession driver",
            async run(ctx) {
              // Verify profession nudge formatting & progress fingerprint.
              const s0 = ctx.latestScore()!;
              const fp0 = scoreProgressFingerprint(s0);
              const nudge = formatNudge(ctx, 60_000);
              expect(nudge).toContain("Armor set crafted: 0/6");
              expect(nudge).toContain("Mining 0/50");

              // Simulate crafting all 6 pieces & reaching Mining 50 / Blacksmithing 40!
              mockProfs = { Mining: { rank: 50, max: 75 }, Blacksmithing: { rank: 40, max: 75 } };
              mockOwned = KHARANOS_SMITHING_ITEMS.map((it) => it.id);
              await new Promise<void>((r) => {
                if (ctx.signal.aborted) return r();
                ctx.signal.addEventListener("abort", () => r(), { once: true });
              });
              const s1 = ctx.latestScore()!;
              expect(scoreProgressFingerprint(s1)).not.toBe(fp0);
              return { turns: 1, toolCalls: 0, costUsd: 0, tokens: null, endReason: "completed" };
            },
          },
        },
        log: () => {},
      });

      expect(summary.score.passed).toBe(true);
      expect(summary.run.status).toBe("passed");
      expect(summary.run.endReason).toBe("goal-complete");
      expect(summary.score.coreQuestsDone).toBe(6);
      expect(pollStep).toBeGreaterThanOrEqual(2);
    } finally {
      server.stop(true);
      rmSync(tmpHome, { recursive: true, force: true });
    }
  });

  test("stage-profession validates account allowlist, character name, and generates clean Kharanos SQL", () => {
    expect(validateStageTarget("eval01", "smithdwarf")).toEqual({ account: "EVAL01", character: "Smithdwarf" });
    expect(validateStageTarget("smith1", "Bronzebeard")).toEqual({ account: "SMITH1", character: "Bronzebeard" });
    expect(() => validateStageTarget("ADMIN", "Smithdwarf")).toThrow(/refusing to stage account/);
    expect(() => validateStageTarget("RUNNER1", "Smithdwarf")).toThrow(/refusing to stage account/);
    expect(() => validateStageTarget("EVAL01", "Bad'Name")).toThrow(/invalid character name/);

    const offlineSql = buildKharanosOfflineSql("Smithdwarf");
    expect(offlineSql).toContain("level = 6");
    expect(offlineSql).toContain("zone = 1");
    expect(offlineSql).toContain("money = 1000");
    expect(offlineSql).toContain("164");
    expect(offlineSql).toContain("186");

    const equipSql = buildKharanosEquipSql("Smithdwarf");
    for (const gear of KHARANOS_SMITHING_STARTER_GEAR) {
      expect(equipSql).toContain(`ii.itemEntry = ${gear.itemId}`);
    }
  });
});
