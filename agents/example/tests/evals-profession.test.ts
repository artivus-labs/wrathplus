import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  getEval,
  KHARANOS_SMITHING,
  KHARANOS_SMITHING_EVAL_ID,
  KHARANOS_SMITHING_ITEMS,
  KHARANOS_SMITHING_START_COPPER,
  KHARANOS_SMITHING_STARTER_BAGS,
  KHARANOS_SMITHING_STARTER_GEAR,
  scoreEval,
  scoreProfession,
  scoreSessionDir,
  type EvalMetrics,
} from "../../console/server/evals.ts";
import { formatNudge, scoreProgressFingerprint } from "../src/evals/drivers/shared.ts";
import { buildPollLua, runEval } from "../src/evals/runner.ts";
import {
  buildKharanosEquipSql,
  buildKharanosOfflineSql,
  KHARANOS_PALADIN_SPELLS,
  stageProfessionEval,
  validateStageTarget,
  verifyStagedInventoryRows,
  verifyStagedSpellRows,
  type StageTargetRow,
} from "../src/evals/stage-profession.ts";
import { buildSampleLua, SessionSampler } from "../../mcp/src/session/sampler.ts";
import { SessionWriter } from "../../mcp/src/session/writer.ts";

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

function cleanStarterEquip(): { slot: number; id: number }[] {
  return KHARANOS_SMITHING_STARTER_GEAR.map((g) => ({ slot: g.equipSlot, id: g.itemId }));
}

function cleanStarterBagSlots(): { slot: number; id: number }[] {
  return KHARANOS_SMITHING_STARTER_BAGS.map((id, idx) => ({ slot: 19 + idx, id }));
}

function stagedInventoryRowsSqlOutput(overrides?: { omitSlot?: number; extraBagItem?: number }): string {
  const lines: string[] = [];
  for (const g of KHARANOS_SMITHING_STARTER_GEAR) {
    if (overrides?.omitSlot === g.equipSlot) continue;
    lines.push(`0\t${g.equipSlot}\t${g.itemId}`);
  }
  KHARANOS_SMITHING_STARTER_BAGS.forEach((id, idx) => {
    const slot = 19 + idx;
    if (overrides?.omitSlot === slot) return;
    lines.push(`0\t${slot}\t${id}`);
  });
  lines.push(`0\t23\t6948`); // Hearthstone
  if (overrides?.extraBagItem !== undefined) {
    lines.push(`0\t24\t${overrides.extraBagItem}`);
  }
  return lines.join("\n");
}

function makeFakeWrathbenchEnvDir(entries: Record<string, string>): string {
  const dir = mkdtempSync(join(tmpdir(), "wp-stage-env-"));
  const body = Object.entries(entries)
    .map(([k, v]) => `${k}=${v}`)
    .join("\n");
  writeFileSync(join(dir, ".env"), `${body}\n`);
  return dir;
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
    expect(def?.profession?.startCopper).toBe(KHARANOS_SMITHING_START_COPPER);
    expect(def?.profession?.startEquip).toHaveLength(8);
    expect(def?.profession?.startBagItemIds).toEqual([4496, 4496]);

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

  test("scoreProfession scores partial progress, enforces skill prerequisites, and labels progress as held", () => {
    const empty = scoreEval(KHARANOS_SMITHING_EVAL_ID, baseMetrics());
    expect(empty.passed).toBe(false);
    expect(empty.rubric.goal.score).toBe(0);
    expect(empty.rubric.goal.detail).toContain("0/6 held");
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
    expect(noSkills.rubric.goal.score).toBe(40);
    expect(noSkills.rubric.goal.detail).toContain("6/6 pieces held");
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
    expect(partial.rubric.progression.score).toBe(10);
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
    expect(fullFast.rubric.goal.detail).toContain("all 6/6 pieces held");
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

      // Clipped at t+15m: only 3/6 pieces held -> NOT passed!
      const clipped = scoreSessionDir(dir, { evalId: KHARANOS_SMITHING_EVAL_ID, maxTs: t0 + 15 * 60_000 });
      expect(clipped.score.passed).toBe(false);
      expect(clipped.score.coreQuestsDone).toBe(3);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("buildPollLua and buildSampleLua use slot-based ownership (no GetItemCount) and expand/restore collapsed skill headers", () => {
    const targetIds = KHARANOS_SMITHING_ITEMS.map((it) => it.id);
    const lua = buildPollLua(true, true, targetIds, true);
    // Must never use GetItemCount (which excludes 0-durability broken items in WrathPlus UI Lua).
    expect(lua).not.toContain("GetItemCount");
    expect(lua).toContain("GetInventoryItemID");
    expect(lua).toContain("GetInventoryItemLink");
    expect(lua).toContain("GetContainerNumSlots");
    expect(lua).toContain("GetContainerItemID");
    expect(lua).toContain("GetContainerItemLink");
    expect(lua).toContain("completedOk");
    expect(lua).toContain("skillsOk");
    expect(lua).toContain("inventoryOk");
    expect(lua).toContain("equipItems");
    expect(lua).toContain("bagSlots");
    expect(lua).toContain("bagItems");
    expect(lua).toContain("ExpandSkillHeader");
    expect(lua).toContain("CollapseSkillHeader");

    // Sampler Lua must also expand/read/restore collapsed skill headers and avoid overwriting on incomplete reads.
    const sampleLua = buildSampleLua(false);
    expect(sampleLua).toContain("ExpandSkillHeader");
    expect(sampleLua).toContain("CollapseSkillHeader");
    expect(sampleLua).toContain("stillCollapsed");
  });

  test("post-confirmation HTTP 503 never certifies stale quest history and driver never starts", async () => {
    const tmpHome = mkdtempSync(join(tmpdir(), "wp-prof-503-"));
    let luaCalls = 0;
    let failRefreshCount = 999; // First test: all post-confirmation refreshes 503 until timeout.
    let postConfirmCompleted: number[] | null = [11];
    let postConfirmCompletedOk: boolean | null = true;
    let driverStarted = false;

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
            player: { name: "Smithdwarf", race: "Dwarf", class: "PALADIN", level: 6, dead: false, combat: false },
            world: { map: 0, x: -5593, y: -489.8, z: 398.0, zone_id: 1, area_id: 131 },
          });
        }
        if (url.pathname === "/events") {
          return Response.json({ events: [{ event: "QUEST_QUERY_COMPLETE", seq: 1 }], next: 2 });
        }
        if (url.pathname === "/lua") {
          luaCalls += 1;
          if (luaCalls === 1) {
            // Initial pre-confirmation poll has stale empty completed list.
            return Response.json({
              ok: true,
              values: [
                {
                  guid: "0x10",
                  name: "Smithdwarf",
                  race: "Dwarf",
                  class: "PALADIN",
                  level: 6,
                  xp: 0,
                  money: KHARANOS_SMITHING_START_COPPER,
                  dead: false,
                  combat: false,
                  party: 0,
                  partyGuids: [],
                  completedOk: true,
                  completed: [],
                  skillsOk: true,
                  professions: {},
                  inventoryOk: true,
                  ownedTargets: [],
                  equipItems: cleanStarterEquip(),
                  bagSlots: cleanStarterBagSlots(),
                  bagItems: [{ bag: 0, slot: 1, id: 6948 }],
                  had_goals: false,
                },
              ],
            });
          }
          if (luaCalls - 1 <= failRefreshCount) {
            return new Response("upstream busy", { status: 503 });
          }
          return Response.json({
            ok: true,
            values: [
              {
                guid: "0x10",
                name: "Smithdwarf",
                race: "Dwarf",
                class: "PALADIN",
                level: 6,
                xp: 0,
                money: KHARANOS_SMITHING_START_COPPER,
                dead: false,
                combat: false,
                party: 0,
                partyGuids: [],
                completedOk: postConfirmCompletedOk,
                completed: postConfirmCompleted,
                skillsOk: true,
                professions: {},
                inventoryOk: true,
                ownedTargets: [],
                equipItems: cleanStarterEquip(),
                bagSlots: cleanStarterBagSlots(),
                bagItems: [{ bag: 0, slot: 1, id: 6948 }],
                had_goals: false,
              },
            ],
          });
        }
        return new Response("not found", { status: 404 });
      },
    });

    const spyDriver = {
      stub: {
        id: "stub",
        label: "spy",
        async run() {
          driverStarted = true;
          return { turns: 1, toolCalls: 0, costUsd: 0, tokens: null, endReason: "stub-complete" };
        },
      },
    };

    try {
      // 1) Persistent 503 on post-confirmation refresh -> rejects standard startup, driver NEVER starts!
      luaCalls = 0;
      failRefreshCount = 999;
      driverStarted = false;
      await expect(
        runEval({
          home: tmpHome,
          evalId: KHARANOS_SMITHING_EVAL_ID,
          driver: "stub",
          model: "stub",
          drivers: spyDriver,
          url: `http://127.0.0.1:${server.port}`,
          token: "tok",
          questConfirmTimeoutMs: 160,
          log: () => {},
        }),
      ).rejects.toThrow(/QUEST_QUERY_COMPLETE/);
      expect(driverStarted).toBe(false);
      expect(luaCalls).toBeGreaterThanOrEqual(2);

      // 2) Transient 503 followed by refresh returning historical quest [11] -> retries, sees [11], rejects!
      luaCalls = 0;
      failRefreshCount = 1;
      postConfirmCompleted = [11];
      postConfirmCompletedOk = true;
      driverStarted = false;
      await expect(
        runEval({
          home: tmpHome,
          evalId: KHARANOS_SMITHING_EVAL_ID,
          driver: "stub",
          model: "stub",
          drivers: spyDriver,
          url: `http://127.0.0.1:${server.port}`,
          token: "tok",
          questConfirmTimeoutMs: 500,
          log: () => {},
        }),
      ).rejects.toThrow(/already has 1 completed quest\(s\) \[11\]/);
      expect(driverStarted).toBe(false);
      expect(luaCalls).toBeGreaterThanOrEqual(3);

      // 3) Unavailable/invalid GetQuestsCompleted (`completedOk: false, completed: null`) -> never synthesized as empty!
      luaCalls = 0;
      failRefreshCount = 0;
      postConfirmCompleted = null;
      postConfirmCompletedOk = false;
      driverStarted = false;
      await expect(
        runEval({
          home: tmpHome,
          evalId: KHARANOS_SMITHING_EVAL_ID,
          driver: "stub",
          model: "stub",
          drivers: spyDriver,
          url: `http://127.0.0.1:${server.port}`,
          token: "tok",
          questConfirmTimeoutMs: 160,
          log: () => {},
        }),
      ).rejects.toThrow(/QUEST_QUERY_COMPLETE|initial quest history/);
      expect(driverStarted).toBe(false);
    } finally {
      server.stop(true);
      rmSync(tmpHome, { recursive: true, force: true });
    }
  });

  test("collapsed Professions header mid-run never erases earned skills in live scoring or wrath-session/1 replay", async () => {
    // 1) Replay path via SessionSampler + SessionWriter: tick 1 records Mining 50 / BS 40,
    //    tick 2 has skills=null (simulating an unreadable collapsed header) -> ranks must persist in replay!
    const sessionDir = mkdtempSync(join(tmpdir(), "wp-collapsed-replay-"));
    try {
      let tick = 0;
      const writer = new SessionWriter({ dir: sessionDir });
      const sampler = new SessionSampler({
        writer,
        now: () => 1_700_000_000_000 + tick * 60_000,
        port: {
          async status() {
            return {
              in_world: true,
              player: { name: "Smithdwarf", race: "Dwarf", class: "PALADIN", level: 6, health: 250, health_max: 250 },
              world: { map: 0, x: -5593, y: -489.8, z: 398, facing: 0, zone_id: 1, area_id: 131 },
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
                  name: "Smithdwarf",
                  race: "Dwarf",
                  class: "PALADIN",
                  level: 6,
                  xp: 0,
                  money: 1000,
                  completed: [],
                  equip: [[9, 3472]],
                  inv: [
                    [255, 23, 2853],
                    [255, 24, 10421],
                    [255, 25, 2852],
                    [255, 26, 3469],
                    [255, 27, 2851],
                  ],
                  // Tick 1: expanded full skill list; Tick 2: collapsed header couldn't be expanded -> nil (must NOT tombstone!).
                  skills: tick === 1 ? [[186, 50, 75], [164, 40, 75]] : null,
                },
              ],
            };
          },
        },
      });

      expect(await sampler.tick()).toBe(true);
      expect(await sampler.tick()).toBe(true);
      writer.close();

      const scored = scoreSessionDir(sessionDir, { evalId: KHARANOS_SMITHING_EVAL_ID });
      expect(scored.score.passed).toBe(true);
      expect(scored.score.metrics.professions?.Mining?.rank).toBe(50);
      expect(scored.score.metrics.professions?.Blacksmithing?.rank).toBe(40);
    } finally {
      rmSync(sessionDir, { recursive: true, force: true });
    }

    // 2) Live runEval path: mid-run poll with skillsOk=false (unreadable folded header) must NOT erase learned ranks!
    const tmpHome = mkdtempSync(join(tmpdir(), "wp-collapsed-live-"));
    let liveSkillsOk = true;
    let liveProfs: Record<string, { rank: number; max: number }> | null = {};
    let liveOwned: number[] = [];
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
            player: { name: "Smithdwarf", race: "Dwarf", class: "PALADIN", level: 6, dead: false, combat: false },
            world: { map: 0, x: -5593, y: -489.8, z: 398.0, zone_id: 1, area_id: 131 },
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
                name: "Smithdwarf",
                race: "Dwarf",
                class: "PALADIN",
                level: 6,
                xp: 0,
                money: KHARANOS_SMITHING_START_COPPER,
                dead: false,
                combat: false,
                party: 0,
                partyGuids: [],
                completedOk: true,
                completed: [],
                skillsOk: liveSkillsOk,
                professions: liveProfs,
                inventoryOk: true,
                ownedTargets: liveOwned,
                equipItems: cleanStarterEquip(),
                bagSlots: cleanStarterBagSlots(),
                bagItems: [{ bag: 0, slot: 1, id: 6948 }],
                had_goals: false,
              },
            ],
          });
        }
        return new Response("not found", { status: 404 });
      },
    });
    try {
      const summary = await runEval({
        home: tmpHome,
        evalId: KHARANOS_SMITHING_EVAL_ID,
        driver: "stub",
        model: "stub",
        url: `http://127.0.0.1:${server.port}`,
        token: "tok",
        pollMs: 20,
        maxDurationMs: 5_000,
        log: () => {},
        drivers: {
          stub: {
            id: "stub",
            label: "mid-run fold driver",
            async run(ctx) {
              // Step 1: earn Mining 50 & Blacksmithing 40.
              liveProfs = { Mining: { rank: 50, max: 75 }, Blacksmithing: { rank: 40, max: 75 } };
              await Bun.sleep(60);
              expect(ctx.latestScore()?.metrics.professions?.Blacksmithing?.rank).toBe(40);
              // Step 2: fold Professions header without expand -> incomplete snapshot must keep earned ranks!
              liveSkillsOk = false;
              liveProfs = null;
              await Bun.sleep(60);
              expect(ctx.latestScore()?.metrics.professions?.Mining?.rank).toBe(50);
              expect(ctx.latestScore()?.metrics.professions?.Blacksmithing?.rank).toBe(40);
              // Step 3: acquire all 6 pieces while header is still folded -> still passes because ranks were preserved!
              liveOwned = KHARANOS_SMITHING_ITEMS.map((it) => it.id);
              await new Promise<void>((r) => {
                if (ctx.signal.aborted) return r();
                ctx.signal.addEventListener("abort", () => r(), { once: true });
              });
              return { turns: 1, toolCalls: 0, costUsd: 0, tokens: null, endReason: "completed" };
            },
          },
        },
      });
      expect(summary.score.passed).toBe(true);
      expect(summary.score.metrics.professions?.Mining?.rank).toBe(50);
      expect(summary.score.metrics.professions?.Blacksmithing?.rank).toBe(40);
    } finally {
      server.stop(true);
      rmSync(tmpHome, { recursive: true, force: true });
    }
  });

  test("runEval rejects nonstandard starts, fails closed on missing evidence, allows --allow-existing, and passes on broken equipped 6th item", async () => {
    const tmpHome = mkdtempSync(join(tmpdir(), "wp-prof-run-"));
    let pollStep = 0;
    let mockRace = "Dwarf";
    let mockClass = "PALADIN";
    let mockLevel = 6;
    let mockXp: number | undefined = 0;
    let mockMoney: number | undefined = KHARANOS_SMITHING_START_COPPER;
    let mockZoneId: number | null = 1;
    let mockAreaId: number | null = 131;
    let mockSendQuestConfirm = true;
    let mockCompleted: number[] | Record<string, never> = [];
    let mockSkillsOk: boolean | undefined = true;
    let mockProfs: Record<string, { rank: number; max: number }> | null = {};
    let mockInventoryOk: boolean | undefined = true;
    let mockOwned: number[] | Record<string, never> | null = [];
    let mockEquipItems: { slot: number; id: number }[] | Record<string, never> | null = cleanStarterEquip();
    let mockBagSlots: { slot: number; id: number }[] | Record<string, never> | null = cleanStarterBagSlots();
    let mockBagItems: { bag: number; slot: number; id: number }[] | Record<string, never> | null = [
      { bag: 0, slot: 1, id: 6948 },
    ];

    const resetClean = () => {
      pollStep = 0;
      mockRace = "Dwarf";
      mockClass = "PALADIN";
      mockLevel = 6;
      mockXp = 0;
      mockMoney = KHARANOS_SMITHING_START_COPPER;
      mockZoneId = 1;
      mockAreaId = 131;
      mockSendQuestConfirm = true;
      mockCompleted = [];
      mockSkillsOk = true;
      mockProfs = {};
      mockInventoryOk = true;
      mockOwned = [];
      mockEquipItems = cleanStarterEquip();
      mockBagSlots = cleanStarterBagSlots();
      mockBagItems = [{ bag: 0, slot: 1, id: 6948 }];
    };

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
            world: { map: 0, x: -5593, y: -489.8, z: 398.0, zone_id: mockZoneId, area_id: mockAreaId },
          });
        }
        if (url.pathname === "/events") {
          return Response.json({
            events: mockSendQuestConfirm ? [{ event: "QUEST_QUERY_COMPLETE", seq: 1 }] : [],
            next: 2,
          });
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
                xp: mockXp,
                money: mockMoney,
                dead: false,
                combat: false,
                party: 0,
                partyGuids: [],
                completed: mockCompleted,
                skillsOk: mockSkillsOk,
                professions: mockProfs,
                inventoryOk: mockInventoryOk,
                ownedTargets: mockOwned,
                equipItems: mockEquipItems,
                bagSlots: mockBagSlots,
                bagItems: mockBagItems,
                had_goals: false,
              },
            ],
          });
        }
        return new Response("not found", { status: 404 });
      },
    });

    const baseOpts = () => ({
      home: tmpHome,
      evalId: KHARANOS_SMITHING_EVAL_ID,
      driver: "stub",
      model: "stub",
      url: `http://127.0.0.1:${server.port}`,
      token: "tok",
      questConfirmTimeoutMs: 80,
      log: () => {},
    });

    try {
      // 1) Non-standard wealth (10,000,000 copper), XP (1,200), and completed quest MUST be rejected.
      resetClean();
      mockMoney = 10_000_000;
      mockXp = 1_200;
      mockCompleted = [179];
      await expect(runEval(baseOpts())).rejects.toThrow(
        /starting XP is 1200.*starting money is 10000000 copper.*already has 1 completed quest/,
      );

      // 2) Missing skill or inventory evidence MUST fail closed (never treated as clean!).
      resetClean();
      mockSkillsOk = false;
      mockProfs = null;
      mockInventoryOk = false;
      mockOwned = null;
      await expect(runEval(baseOpts())).rejects.toThrow(
        /initial profession skill evidence is missing.*initial inventory\/equipment evidence is missing/,
      );

      // 3) Preloaded materials/tools in bags (e.g. Copper Bar 2840, Mining Pick 2901) or wrong starter gear MUST be rejected.
      resetClean();
      mockBagItems = [
        { bag: 0, slot: 1, id: 6948 },
        { bag: 0, slot: 2, id: 2840 },
        { bag: 0, slot: 3, id: 2901 },
      ];
      mockEquipItems = cleanStarterEquip().filter((e) => e.slot !== 16); // missing Round Buckler
      await expect(runEval(baseOpts())).rejects.toThrow(
        /equipment slot 16 has empty.*unexpected preloaded item\(s\) \[2840, 2901\]/,
      );

      // 4) Unconfirmed quest history or wrong zone/area MUST be rejected on standard runs.
      resetClean();
      mockSendQuestConfirm = false;
      mockZoneId = 38;
      mockAreaId = 144;
      await expect(runEval(baseOpts())).rejects.toThrow(
        /QUEST_QUERY_COMPLETE.*starting zone_id is 38.*starting area_id is 144/,
      );

      // 5) Pre-owned target item (even a broken equipped piece in slot 9!) or pre-learned profession MUST be rejected.
      resetClean();
      mockOwned = [3472];
      mockEquipItems = cleanStarterEquip().map((e) => (e.slot === 9 ? { slot: 9, id: 3472 } : e));
      mockProfs = { Mining: { rank: 10, max: 75 } };
      await expect(runEval(baseOpts())).rejects.toThrow(/already knows Mining.*already owns 1 target crafted item/);

      // 6) `--allow-existing` escape hatch permits non-standard debug runs and marks standard=false.
      resetClean();
      mockMoney = 10_000_000;
      mockXp = 1_200;
      const debugSummary = await runEval({
        ...baseOpts(),
        allowExisting: true,
        pollMs: 25,
        maxDurationMs: 2_000,
      });
      expect(debugSummary.run.standard).toBe(false);

      // 7) Clean staged start (including Lua `{}` empty tables!) passes as standard=true and completes
      //    when all 6 target items are held — including a broken equipped 6th piece (Runed Copper Gauntlets in slot 9).
      resetClean();
      mockCompleted = {};
      mockOwned = {};

      const summary = await runEval({
        ...baseOpts(),
        pollMs: 25,
        maxDurationMs: 5_000,
        drivers: {
          stub: {
            id: "stub",
            label: "fake profession driver",
            async run(ctx) {
              const s0 = ctx.latestScore()!;
              const fp0 = scoreProgressFingerprint(s0);
              const nudge = formatNudge(ctx, 60_000);
              expect(nudge).toContain("Armor set held: 0/6");
              expect(nudge).toContain("Mining 0/50");

              // Simulate reaching Mining 50 / Blacksmithing 40 and holding 5 pieces in bags + 6th piece (3472) equipped broken!
              mockProfs = { Mining: { rank: 50, max: 75 }, Blacksmithing: { rank: 40, max: 75 } };
              mockEquipItems = cleanStarterEquip().map((e) => (e.slot === 9 ? { slot: 9, id: 3472 } : e));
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
      });

      expect(summary.run.standard).toBe(true);
      expect(summary.score.passed).toBe(true);
      expect(summary.run.status).toBe("passed");
      expect(summary.run.endReason).toBe("goal-complete");
      expect(summary.score.coreQuestsDone).toBe(6);
      expect(pollStep).toBeGreaterThanOrEqual(2);

      // Verify identical replay scoring when 6th piece (3472) is equipped (slot 9, even if broken in-game).
      const replayDir = mkdtempSync(join(tmpdir(), "wp-broken-replay-"));
      try {
        mkdirSync(join(replayDir, "trace"), { recursive: true });
        mkdirSync(join(replayDir, "events"), { recursive: true });
        mkdirSync(join(replayDir, "calls"), { recursive: true });
        const t0 = 1_700_000_000_000;
        writeFileSync(
          join(replayDir, "session.json"),
          JSON.stringify({ format: "wrath-session/1", id: "broken-6th", started: t0, ended: t0 + 60_000 }),
        );
        writeFileSync(
          join(replayDir, "trace", `${t0}.jsonl`),
          `${JSON.stringify({
            ts: t0 + 30_000,
            kind: "key",
            map: 0,
            x: -5593,
            y: -489.8,
            z: 398.0,
            data: {
              level: 6,
              xp: 0,
              money: 1000,
              zone: 1,
              area: 131,
              skills: [[186, 50, 75], [164, 40, 75]],
              equip: [[9, 3472]], // Equipped Runed Copper Gauntlets (broken durability is not excluded by slot scan)
              inv: [
                [255, 23, 2853],
                [255, 24, 10421],
                [255, 25, 2852],
                [255, 26, 3469],
                [255, 27, 2851],
              ],
            },
          })}\n`,
        );
        writeFileSync(join(replayDir, "events", `${t0}.jsonl`), "");
        writeFileSync(join(replayDir, "calls", `${t0}.jsonl`), "");
        const replayed = scoreSessionDir(replayDir, { evalId: KHARANOS_SMITHING_EVAL_ID });
        expect(replayed.score.passed).toBe(true);
        expect(replayed.score.coreQuestsDone).toBe(6);
        expect(replayed.score.rubric.goal.score).toBe(50);
      } finally {
        rmSync(replayDir, { recursive: true, force: true });
      }
    } finally {
      server.stop(true);
      rmSync(tmpHome, { recursive: true, force: true });
    }
  });

  test("stage-profession SQL binds verified GUID/account in locked transactions and wipes/restores spellbook", () => {
    expect(validateStageTarget("eval01", "smithdwarf")).toEqual({ account: "EVAL01", character: "Smithdwarf" });
    expect(validateStageTarget("smith1", "Bronzebeard")).toEqual({ account: "SMITH1", character: "Bronzebeard" });
    expect(() => validateStageTarget("ADMIN", "Smithdwarf")).toThrow(/refusing to stage account/);
    expect(() => validateStageTarget("RUNNER1", "Smithdwarf")).toThrow(/refusing to stage account/);
    expect(() => validateStageTarget("EVAL01", "Bad'Name")).toThrow(/invalid character name/);

    const target: StageTargetRow = { guid: 51, accountId: 3, characterName: "Smithdwarf" };
    const offlineSql = buildKharanosOfflineSql(target);
    expect(offlineSql).toContain("START TRANSACTION;");
    expect(offlineSql).toContain(
      "WHERE guid = 51 AND account = 3 AND name = 'Smithdwarf' AND race = 3 AND class = 2 AND online = 0 FOR UPDATE",
    );
    expect(offlineSql).toContain("STAGE_TARGET_MISMATCH");
    expect(offlineSql).toContain("DELETE FROM character_spell WHERE guid = @g;");
    expect(offlineSql).toContain("DELETE FROM character_talent WHERE guid = @g;");
    expect(offlineSql).toContain("DELETE FROM character_spell_cooldown WHERE guid = @g;");
    expect(offlineSql).toContain("level = 6");
    expect(offlineSql).toContain("zone = 1");
    expect(offlineSql).toContain("money = 1000");
    expect(offlineSql).toContain("COMMIT;");
    for (const spellId of KHARANOS_PALADIN_SPELLS) {
      expect(offlineSql).toContain(`VALUES (@g, ${spellId}, 1)`);
    }

    const equipSql = buildKharanosEquipSql(target);
    expect(equipSql).toContain("START TRANSACTION;");
    expect(equipSql).toContain(
      "WHERE guid = 51 AND account = 3 AND name = 'Smithdwarf' AND race = 3 AND class = 2 AND online = 0 FOR UPDATE",
    );
    expect(equipSql).toContain("STAGE_TARGET_MISMATCH");
    expect(equipSql).toContain("COMMIT;");
    for (const gear of KHARANOS_SMITHING_STARTER_GEAR) {
      expect(equipSql).toContain(`ii.itemEntry = ${gear.itemId}`);
    }

    // verifyStagedInventoryRows accepts exact 8 gear + 2 pouches + Hearthstone and rejects partial/extra kits.
    expect(() => verifyStagedInventoryRows(stagedInventoryRowsSqlOutput())).not.toThrow();
    expect(() => verifyStagedInventoryRows(stagedInventoryRowsSqlOutput({ omitSlot: 16 }))).toThrow(
      /missing Round Buckler/,
    );
    expect(() => verifyStagedInventoryRows(stagedInventoryRowsSqlOutput({ omitSlot: 20 }))).toThrow(
      /missing Small Brown Pouch \(bag slot 20\)/,
    );
    expect(() => verifyStagedInventoryRows(stagedInventoryRowsSqlOutput({ extraBagItem: 2840 }))).toThrow(
      /unexpected non-hearthstone item 2840/,
    );

    // verifyStagedSpellRows accepts exact 7 Lv6 Paladin spells and rejects leftover profession/recipe spells.
    expect(() => verifyStagedSpellRows(KHARANOS_PALADIN_SPELLS.join("\n"))).not.toThrow();
    expect(() => verifyStagedSpellRows([...KHARANOS_PALADIN_SPELLS, 2018].join("\n"))).toThrow(
      /unexpected spells \[2018\]/,
    );
    expect(() => verifyStagedSpellRows(KHARANOS_PALADIN_SPELLS.slice(1).join("\n"))).toThrow(
      /missing spells \[465\]/,
    );
  });

  test("stageProfessionEval preflights all dependencies with zero DB writes, fails on partial grant & changed/online target, and restages trained characters cleanly", async () => {
    // 1) Missing SDK -> fails BEFORE any mysql call (zero writes!).
    const envDirFull = makeFakeWrathbenchEnvDir({
      WRATHBENCH_DB_ROOT_PASSWORD: "dbp",
      WRATHBENCH_MODULE_SECRET: "sec",
      WRATHBENCH_STAGER_PASSWORD: "soap",
    });
    const envDirNoSoap = makeFakeWrathbenchEnvDir({
      WRATHBENCH_DB_ROOT_PASSWORD: "dbp",
      WRATHBENCH_MODULE_SECRET: "sec",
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
      const sqlWrites: string[] = [];
      await expect(
        stageProfessionEval({
          evalId: KHARANOS_SMITHING_EVAL_ID,
          account: "EVAL01",
          character: "Smithdwarf",
          wrathbenchDir: envDirFull,
          log: () => {},
          deps: {
            existsSync: () => false,
            execMysql: async (_c, _p, sql) => {
              sqlWrites.push(sql);
              return "";
            },
          },
        }),
      ).rejects.toThrow(/WrathBench SDK not found/);
      expect(sqlWrites).toHaveLength(0);

      // 2) Missing SOAP password -> fails BEFORE any mysql call (zero writes!).
      await expect(
        stageProfessionEval({
          evalId: KHARANOS_SMITHING_EVAL_ID,
          account: "EVAL01",
          character: "Smithdwarf",
          wrathbenchDir: envDirNoSoap,
          log: () => {},
          deps: {
            existsSync: () => true,
            execMysql: async (_c, _p, sql) => {
              sqlWrites.push(sql);
              return "";
            },
          },
        }),
      ).rejects.toThrow(/WRATHBENCH_STAGER_PASSWORD/);
      expect(sqlWrites).toHaveLength(0);

      // 3) Failing SOAP preflight -> only read-only target SELECT ran, ZERO DELETE/UPDATE/INSERT!
      const preflightQueries: string[] = [];
      await expect(
        stageProfessionEval({
          evalId: KHARANOS_SMITHING_EVAL_ID,
          account: "EVAL01",
          character: "Smithdwarf",
          wrathbenchDir: envDirFull,
          log: () => {},
          deps: {
            existsSync: () => true,
            execMysql: async (_c, _p, sql) => {
              preflightQueries.push(sql);
              return "51\t3\t3\t2\t0\tEVAL01";
            },
            soapCommand: async () => {
              throw new Error("SOAP auth failed (401)");
            },
          },
        }),
      ).rejects.toThrow(/SOAP auth failed/);
      expect(preflightQueries).toHaveLength(1);
      expect(preflightQueries[0]).not.toMatch(/\b(DELETE|UPDATE|INSERT)\b/i);

      // 4) Changed / online target between preflight and write -> aborts at transactional guard before SOAP grant!
      const soapCallsOnRace: string[] = [];
      let closedOnRace = false;
      await expect(
        stageProfessionEval({
          evalId: KHARANOS_SMITHING_EVAL_ID,
          account: "EVAL01",
          character: "Smithdwarf",
          wrathbenchDir: envDirFull,
          log: () => {},
          deps: {
            existsSync: () => true,
            sleep: async () => {},
            execMysql: async (_c, _p, sql) => {
              if (sql.includes("FROM acore_characters.characters c JOIN")) {
                return "51\t3\t3\t2\t0\tEVAL01";
              }
              // Simulate character logging in / being renamed before locked transaction executes.
              if (sql.includes("STAGE_TARGET_MISMATCH")) {
                throw new Error("mysql failed (exit 1): ERROR 3141 (22032): Invalid JSON text");
              }
              return "0";
            },
            soapCommand: async (_u, _usr, _pw, cmd) => {
              soapCallsOnRace.push(cmd);
              return "<ok/>";
            },
            loadSdk: async () => ({
              connect: async () => ({
                createSession: async () => {
                  throw new Error("should never open session after rolled-back reset");
                },
                logout: async () => {},
                close: () => {
                  closedOnRace = true;
                },
              }),
            }),
          },
        }),
      ).rejects.toThrow(/ERROR 3141/);
      expect(soapCallsOnRace).toEqual([".server info"]);
      expect(closedOnRace).toBe(true);

      // 5) Partial SOAP grant (only 7/8 gear items present in final DB check) -> fails verification instead of returning ready!
      await expect(
        stageProfessionEval({
          evalId: KHARANOS_SMITHING_EVAL_ID,
          account: "EVAL01",
          character: "Smithdwarf",
          wrathbenchDir: envDirFull,
          log: () => {},
          deps: {
            existsSync: () => true,
            sleep: async () => {},
            execMysql: async (_c, _p, sql) => {
              if (sql.includes("FROM acore_characters.characters c JOIN")) return "51\t3\t3\t2\t0\tEVAL01";
              if (sql.includes("SELECT ci.bag, ci.slot, ii.itemEntry")) {
                return stagedInventoryRowsSqlOutput({ omitSlot: 16 });
              }
              return "0";
            },
            soapCommand: async () => "<ok/>",
            loadSdk: async () => ({
              connect: async () => ({
                createSession: async () => {},
                logout: async () => {},
                close: () => {},
              }),
            }),
          },
        }),
      ).rejects.toThrow(/post-stage inventory verification failed.*missing Round Buckler/);

      // 6) Restaging a previously trained character succeeds, wipes character_spell, grants all 10 items, and verifies all slots!
      const executedSql: string[] = [];
      const executedSoap: string[] = [];
      const res = await stageProfessionEval({
        evalId: KHARANOS_SMITHING_EVAL_ID,
        account: "EVAL01",
        character: "Smithdwarf",
        wrathbenchDir: envDirFull,
        log: () => {},
        deps: {
          existsSync: () => true,
          sleep: async () => {},
          execMysql: async (_c, _p, sql) => {
            executedSql.push(sql);
            if (sql.includes("FROM acore_characters.characters c JOIN")) return "51\t3\t3\t2\t0\tEVAL01";
            if (sql.includes("SELECT ci.bag, ci.slot, ii.itemEntry")) return stagedInventoryRowsSqlOutput();
            if (sql.includes("SELECT spell FROM acore_characters.character_spell")) {
              return KHARANOS_PALADIN_SPELLS.join("\n");
            }
            return "0";
          },
          soapCommand: async (_u, _usr, _pw, cmd) => {
            executedSoap.push(cmd);
            return "<ok/>";
          },
          loadSdk: async () => ({
            connect: async () => ({
              createSession: async () => {},
              logout: async () => {},
              close: () => {},
            }),
          }),
        },
      });
      expect(res).toEqual({ account: "EVAL01", character: "Smithdwarf", guid: 51 });
      expect(executedSql.some((s) => s.includes("DELETE FROM character_spell WHERE guid = @g;"))).toBe(true);
      expect(executedSql.some((s) => s.includes("WHERE guid = 51 LIMIT 1"))).toBe(true);
      expect(executedSoap).toHaveLength(1 + KHARANOS_SMITHING_STARTER_GEAR.length + KHARANOS_SMITHING_STARTER_BAGS.length);
    } finally {
      if (savedEnv.db !== undefined) process.env.WRATHBENCH_DB_ROOT_PASSWORD = savedEnv.db;
      if (savedEnv.sec !== undefined) process.env.WRATHBENCH_MODULE_SECRET = savedEnv.sec;
      if (savedEnv.soap !== undefined) process.env.WRATHBENCH_STAGER_PASSWORD = savedEnv.soap;
      if (savedEnv.soapAlt !== undefined) process.env.WRATHBENCH_SOAP_PASSWORD = savedEnv.soapAlt;
      rmSync(envDirFull, { recursive: true, force: true });
      rmSync(envDirNoSoap, { recursive: true, force: true });
    }
  });
});
