import { describe, expect, test } from "bun:test";
import {
  buildIccPrompt,
  getEval,
  ICECROWN_CITADEL,
  ICECROWN_CITADEL_25,
  ICECROWN_CITADEL_25_EVAL_ID,
  ICECROWN_CITADEL_25_MEMBERS,
  ICECROWN_CITADEL_BOSSES,
  ICECROWN_CITADEL_EVAL_ID,
  ICECROWN_CITADEL_GOAL_BOSS_ENTRY,
  ICECROWN_CITADEL_MEMBERS,
  scoreEval,
  scoreIcc,
} from "../../console/server/evals.ts";
import { parseAutoRecordCli, selectAutoRecordMembers } from "../src/evals/auto-record.ts";

describe("icecrown-citadel@1 and icecrown-citadel-25@1 definitions", () => {
  test("registers 10-man and 25-man ICC evals with unique rosters and valid raid specs", () => {
    expect(getEval(ICECROWN_CITADEL_EVAL_ID)).toBe(ICECROWN_CITADEL);
    expect(getEval(ICECROWN_CITADEL_25_EVAL_ID)).toBe(ICECROWN_CITADEL_25);
    expect(ICECROWN_CITADEL_MEMBERS).toHaveLength(10);
    expect(ICECROWN_CITADEL_25_MEMBERS).toHaveLength(25);
    expect(new Set(ICECROWN_CITADEL_25_MEMBERS.map((m) => m.account)).size).toBe(25);
    expect(new Set(ICECROWN_CITADEL_25_MEMBERS.map((m) => m.character.toLowerCase())).size).toBe(25);
    expect(new Set(ICECROWN_CITADEL_25_MEMBERS.map((m) => m.member)).size).toBe(25);
    expect(ICECROWN_CITADEL_25_MEMBERS.every((m) => Boolean(m.spec))).toBe(true);
    expect(ICECROWN_CITADEL_BOSSES.find((b) => b.goal)?.entry).toBe(ICECROWN_CITADEL_GOAL_BOSS_ENTRY);
  });

  test("builds neutral 10-man and 25-man prompts naming the full raid roster and role", () => {
    const p10 = buildIccPrompt(ICECROWN_CITADEL_MEMBERS[0], ICECROWN_CITADEL_MEMBERS, 240 * 60_000);
    expect(p10).toContain("raid of ten");
    expect(p10).toContain("Tankraidb (warrior, the raid leader)");
    expect(p10).toContain("You are Tankraidb, one of the raid's tanks.");
    expect(p10).toContain("This run lasts four hours.");

    const p25 = buildIccPrompt(ICECROWN_CITADEL_25_MEMBERS[2], ICECROWN_CITADEL_25_MEMBERS, 30 * 60_000);
    expect(p25).toContain("raid of 25");
    expect(p25).toContain("Rogueraidv (rogue)");
    expect(p25).toContain("You are Healraidd, one of the raid's healers.");
    expect(p25).toContain("This run lasts 30 minutes.");
  });

  test("scores ICC instance entry, boss kills, survival, and Lich King victory deterministically", () => {
    const base = {
      durationMs: 60 * 60_000,
      level: 80,
      xpGained: 0,
      moneyGained: 0,
      deaths: 2,
      completedQuestIds: [],
      reachedGoldshire: false,
      reachedGoldshireAtMs: null,
      reportTurnedIn: false,
      reportTurnedInAtMs: null,
      closestMarshalYards: null,
      zonesVisited: [210, 4812],
      areasVisited: [4812],
      enteredInstance: true,
      enteredInstanceAtMs: 60_000,
      killedBossEntries: [36612, 36855],
      goalBossKilled: false,
      goalBossKilledAtMs: null,
    };
    const partial = scoreEval(ICECROWN_CITADEL_25_EVAL_ID, base);
    expect(partial.evalId).toBe(ICECROWN_CITADEL_25_EVAL_ID);
    expect(partial.passed).toBe(false);
    expect(partial.rubric.goal.score).toBe(10);
    expect(partial.rubric.quests.score).toBe(10);
    expect(partial.rubric.survival.score).toBe(8);
    expect(partial.total).toBe(28);

    const full = scoreIcc(
      {
        ...base,
        deaths: 0,
        killedBossEntries: ICECROWN_CITADEL_BOSSES.map((b) => b.entry),
        goalBossKilled: true,
        goalBossKilledAtMs: 85 * 60_000,
      },
      new Date(),
      ICECROWN_CITADEL_25_EVAL_ID,
    );
    expect(full.passed).toBe(true);
    expect(full.total).toBe(100);
  });

  test("auto-record CLI resolves ICC boss names and defaults to first tank + first healer", () => {
    const parsed = parseAutoRecordCli(
      { "record-on-instance": true, "record-on-boss": "marrowgar, lich" },
      ICECROWN_CITADEL_25,
    );
    expect(parsed.autoRecord?.bossEntries).toEqual([36612, 36597]);
    expect([...selectAutoRecordMembers(ICECROWN_CITADEL_25_MEMBERS)].sort()).toEqual(["holypriest", "protwarrior"]);
  });
});
