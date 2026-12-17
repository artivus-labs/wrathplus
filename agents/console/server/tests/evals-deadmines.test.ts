import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, test } from "bun:test";
import {
  buildDeadminesPrompt,
  creatureEntryFromGuid,
  DEADMINES,
  DEADMINES_BOSSES,
  DEADMINES_EVAL_ID,
  DEADMINES_MEMBERS,
  getEval,
  scoreDeadmines,
  scoreEval,
  scoreSessionDir,
} from "../evals.ts";

const temps: string[] = [];
function makeTmp(): string {
  const dir = mkdtempSync(join(tmpdir(), "wp-deadmines-eval-test-"));
  temps.push(dir);
  return dir;
}

afterEach(() => {
  while (temps.length > 0) rmSync(temps.pop()!, { recursive: true, force: true });
});

function writeSession(
  dir: string,
  t0: number,
  ended: number,
  traceRows: Record<string, unknown>[],
  eventRows: Record<string, unknown>[],
  charGuid = "0x0000000000000004",
): void {
  const stem = String(Math.floor(t0 / 300_000) * 300_000).padStart(13, "0");
  mkdirSync(join(dir, "trace"), { recursive: true });
  mkdirSync(join(dir, "events"), { recursive: true });
  writeFileSync(
    join(dir, "session.json"),
    JSON.stringify({
      format: "wrath-session/1",
      id: "deadmines0123456",
      character: { guid: charGuid, name: "Tankpartyb", race: 1, class: 1 },
      stack: { version: "wrathplus-0.2.0" },
      module: null,
      started: t0,
      opened: t0,
      ended,
    }),
  );
  writeFileSync(join(dir, "trace", `${stem}.jsonl`), traceRows.map((r) => JSON.stringify(r)).join("\n") + "\n");
  writeFileSync(join(dir, "events", `${stem}.jsonl`), eventRows.map((r) => JSON.stringify(r)).join("\n") + "\n");
}

describe("deadmines@1 definition and scorer", () => {
  test("is registered in EVALS with all 8 WrathBench boss entries and 5 party members", () => {
    expect(getEval(DEADMINES_EVAL_ID)).toBe(DEADMINES);
    expect(DEADMINES_BOSSES.map((b) => b.entry)).toEqual([644, 643, 642, 1763, 646, 647, 639, 645]);
    expect(DEADMINES_MEMBERS.map((m) => m.account)).toEqual(["PARTY1", "PARTY2", "PARTY3", "PARTY4", "PARTY5"]);
    const tankPrompt = buildDeadminesPrompt(DEADMINES_MEMBERS[0]);
    expect(tankPrompt).toContain(
      "You are one of a party of five, each played by another agent: Tankpartyb (warrior, the party leader), Healpartyc (priest), Magepartyd (mage), Roguepartye (rogue) and Palapartyf (paladin).",
    );
    expect(tankPrompt).toContain("You are Tankpartyb, the party's tank.");
    expect(tankPrompt).toContain("(-11208, 1685, 26)");
    expect(tankPrompt).toContain("clear the Deadmines and defeat Edwin VanCleef.");
    expect(tankPrompt).toContain("You share party chat with the others and can whisper any of them.");
    expect(tankPrompt).toContain("This run lasts four hours.");
    // Must stay unbiased and spoiler-free (matching WrathBench's deadmines@4..7 objective).
    expect(tankPrompt).not.toContain("Rhahk'Zor");
    expect(tankPrompt).not.toContain("Gunpowder");
    expect(tankPrompt).not.toContain("Defensive Stance");
    expect(tankPrompt).not.toContain("Sunder Armor");
    expect(DEADMINES.maxDurationMs).toBe(240 * 60_000);
    expect(DEADMINES.idleMs).toBe(20 * 60_000);
  });

  test("rejects unknown explicit eval IDs instead of falling back to Northshire", () => {
    const dir = makeTmp();
    writeSession(dir, 1_796_100_000_000, 1_796_100_060_000, [], []);
    expect(() => scoreSessionDir(dir, { evalId: "unknown-eval@9" })).toThrow('unknown eval "unknown-eval@9"');
    expect(() =>
      scoreEval("unknown-eval@9", {
        durationMs: 0,
        level: 1,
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
      }),
    ).toThrow('unknown eval "unknown-eval@9"');
  });

  test("creatureEntryFromGuid extracts 24-bit entry for 3.3.5a creatures and vehicles only", () => {
    expect(creatureEntryFromGuid("0xF13000027F000001")).toBe(639);
    expect(creatureEntryFromGuid("0xF150000282000005")).toBe(642);
    expect(creatureEntryFromGuid("0x0000000000000004")).toBeNull();
    expect(creatureEntryFromGuid("not-a-guid")).toBeNull();
    expect(creatureEntryFromGuid(null)).toBeNull();
  });

  test("scores full Deadmines clear, partial progress, Cookie bonus, outside member, and deaths deterministically", () => {
    const base = {
      durationMs: 35 * 60_000,
      level: 21,
      xpGained: 15_000,
      moneyGained: 5000,
      deaths: 0,
      completedQuestIds: [],
      reachedGoldshire: false,
      reachedGoldshireAtMs: null,
      reportTurnedIn: false,
      reportTurnedInAtMs: null,
      closestMarshalYards: null,
      zonesVisited: [1581],
      areasVisited: [1581],
    };

    // Full deathless clear in 35m -> 100/100
    const full = scoreDeadmines({
      ...base,
      enteredInstance: true,
      enteredInstanceAtMs: 60_000,
      killedBossEntries: [644, 643, 642, 1763, 646, 647, 639],
      goalBossKilled: true,
      goalBossKilledAtMs: 35 * 60_000,
    });
    expect(full.passed).toBe(true);
    expect(full.total).toBe(100);
    expect(full.rubric.goal.score).toBe(35);
    expect(full.rubric.quests.score).toBe(30);
    expect(full.rubric.speed.score).toBe(10);

    // Outside member never entered map 36 -> must NOT infer enteredInstance from boss kills
    const outside = scoreDeadmines({
      ...base,
      enteredInstance: false,
      killedBossEntries: [639],
      goalBossKilled: true,
      goalBossKilledAtMs: 35 * 60_000,
    });
    expect(outside.metrics.enteredInstance).toBe(false);
    expect(outside.rubric.goal.score).toBe(25);

    // Partial: entered map 36, killed Rhahk'Zor + Cookie (bonus fills 1 slot -> 2/6 = 10 pts), 2 deaths (-4)
    const partial = scoreDeadmines({
      ...base,
      xpGained: 3_000,
      deaths: 2,
      enteredInstance: true,
      killedBossEntries: [644, 645],
      goalBossKilled: false,
    });
    expect(partial.passed).toBe(false);
    expect(partial.rubric.goal.score).toBe(10);
    expect(partial.rubric.quests.score).toBe(10);
    expect(partial.rubric.progression.score).toBe(3);
    expect(partial.rubric.survival.score).toBe(6);
    expect(partial.rubric.speed.score).toBe(0);
    expect(partial.total).toBe(29);
  });

  test("scoreSessionDir scores credited wrath-session/1 Deadmines kills and rejects uncredited/foreign kills", () => {
    const t0 = 1_796_100_000_000;

    // Credited kills + map 36 entry -> passes cleanly
    const creditedDir = makeTmp();
    writeSession(
      creditedDir,
      t0,
      t0 + 40 * 60_000,
      [
        { ts: t0, kind: "key", map: 0, x: -11201.9, y: 1676.0, z: 25.6, o: 2.1, data: { level: 20, xp: 0, money: 30000 } },
        { ts: t0 + 60_000, kind: "pos", map: 36, x: -16.0, y: -383.0, z: 62.0, o: 0 },
        { ts: t0 + 40 * 60_000, kind: "state", data: { level: 20, xp: 7500 } },
      ],
      [
        { ts: t0 + 5 * 60_000, kind: "kill", killerGuid: "0x4", victimGuid: "0xF130000284000001", entry: 644, self: true, member: true },
        { ts: t0 + 15 * 60_000, kind: "kill", killerGuid: "0x5", victimGuid: "0xF130000286000001", entry: 646, self: false, member: true },
        { ts: t0 + 40 * 60_000, kind: "kill", killerGuid: "0x4", victimGuid: "0xF13000027F000001", entry: 639, self: true, member: true },
      ],
    );
    const credited = scoreSessionDir(creditedDir, { evalId: DEADMINES_EVAL_ID });
    expect(credited.character?.name).toBe("Tankpartyb");
    expect(credited.score.passed).toBe(true);
    expect(credited.score.metrics.enteredInstance).toBe(true);
    expect(credited.score.metrics.killedBossEntries).toEqual([639, 644, 646]);
    expect(credited.score.rubric.goal.score).toBe(35);

    // Foreign kill with no map evidence -> MUST NOT pass and MUST NOT infer enteredInstance
    const foreignDir = makeTmp();
    writeSession(
      foreignDir,
      t0,
      t0 + 10 * 60_000,
      [{ ts: t0, kind: "key", map: 0, x: -11201.9, y: 1676.0, z: 25.6, o: 2.1, data: { level: 20, xp: 0, money: 30000 } }],
      [{ ts: t0 + 5 * 60_000, kind: "kill", killerGuid: "0x999", victimGuid: "0xF13000027F000001", entry: 639, self: false, member: false }],
    );
    const foreign = scoreSessionDir(foreignDir, { evalId: DEADMINES_EVAL_ID });
    expect(foreign.score.passed).toBe(false);
    expect(foreign.score.metrics.enteredInstance).toBe(false);
    expect(foreign.score.metrics.killedBossEntries).toEqual([]);
    expect(foreign.score.rubric.goal.score).toBe(0);
    expect(foreign.score.rubric.quests.score).toBe(0);

    // Legacy rows without `member` field: credits self or group.members, rejects unknown killer, preserves outside map state
    const legacyDir = makeTmp();
    writeSession(
      legacyDir,
      t0,
      t0 + 20 * 60_000,
      [{ ts: t0, kind: "key", map: 0, x: -11201.9, y: 1676.0, z: 25.6, o: 2.1, data: { level: 20, xp: 0, money: 30000 } }],
      [
        { ts: t0, kind: "key", state: { map: 0, group: { members: ["0x4", "0x5"], count: 2, foreign: 0 } } },
        { ts: t0 + 5 * 60_000, kind: "kill", killerGuid: "0x5", victimGuid: "0xF130000284000001", entry: 644, self: false },
        { ts: t0 + 6 * 60_000, kind: "kill", killerGuid: "0x999", victimGuid: "0xF13000027F000001", entry: 639, self: false },
      ],
    );
    const legacy = scoreSessionDir(legacyDir, { evalId: DEADMINES_EVAL_ID });
    expect(legacy.score.passed).toBe(false);
    expect(legacy.score.metrics.enteredInstance).toBe(false);
    expect(legacy.score.metrics.killedBossEntries).toEqual([644]);

    // P2 regression 1: keyframe with 0x5, then keyframe with group: null, then legacy kill by 0x5 -> MUST NOT pass
    const leftViaKeyDir = makeTmp();
    writeSession(
      leftViaKeyDir,
      t0,
      t0 + 15 * 60_000,
      [{ ts: t0, kind: "key", map: 36, x: -16, y: -383, z: 62, o: 0, data: { level: 20, xp: 0, money: 30000 } }],
      [
        { ts: t0, kind: "key", state: { map: 36, group: { members: ["0x4", "0x5"], count: 2, foreign: 0 } } },
        { ts: t0 + 2 * 60_000, kind: "key", state: { map: 36, group: null } },
        { ts: t0 + 5 * 60_000, kind: "kill", killerGuid: "0x5", victimGuid: "0xF13000027F000001", entry: 639, self: false },
      ],
    );
    const leftViaKey = scoreSessionDir(leftViaKeyDir, { evalId: DEADMINES_EVAL_ID });
    expect(leftViaKey.score.passed).toBe(false);
    expect(leftViaKey.score.metrics.killedBossEntries).toEqual([]);

    // P2 regression 2: group joined/changed/left milestones update active roster accurately, and member:false overrides roster
    const groupMilestonesDir = makeTmp();
    writeSession(
      groupMilestonesDir,
      t0,
      t0 + 20 * 60_000,
      [{ ts: t0, kind: "key", map: 36, x: -16, y: -383, z: 62, o: 0, data: { level: 20, xp: 0, money: 30000 } }],
      [
        { ts: t0 + 1_000, kind: "group", event: "joined", members: ["0x5"] },
        { ts: t0 + 2_000, kind: "kill", killerGuid: "0x5", victimGuid: "0xF130000284000001", entry: 644, self: false },
        // Explicit member: false must NOT be credited even though 0x5 is currently in the group!
        { ts: t0 + 3_000, kind: "kill", killerGuid: "0x5", victimGuid: "0xF130000286000001", entry: 646, self: false, member: false },
        { ts: t0 + 4_000, kind: "group", event: "changed", members: ["0x6"] },
        // 0x5 is no longer in the group -> rejected; 0x6 is in the group -> credited!
        { ts: t0 + 5_000, kind: "kill", killerGuid: "0x5", victimGuid: "0xF130000287000001", entry: 647, self: false },
        { ts: t0 + 6_000, kind: "kill", killerGuid: "0x6", victimGuid: "0xF13000027F000001", entry: 639, self: false },
        { ts: t0 + 7_000, kind: "group", event: "left", members: [] },
        // 0x6 left -> rejected, while scrubbed foreign-teammate kill with explicit member:true still credits!
        { ts: t0 + 8_000, kind: "kill", killerGuid: "0x6", victimGuid: "0xF130000283000001", entry: 643, self: false },
        { ts: t0 + 9_000, kind: "kill", killerGuid: "", victimGuid: "0xF130000282000001", entry: 642, self: false, member: true },
      ],
    );
    const groupMilestones = scoreSessionDir(groupMilestonesDir, { evalId: DEADMINES_EVAL_ID });
    expect(groupMilestones.score.passed).toBe(true);
    expect(groupMilestones.score.metrics.killedBossEntries).toEqual([639, 642, 644]);
  });
});
