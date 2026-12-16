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

describe("deadmines@1 definition and scorer", () => {
  test("is registered in EVALS with all 8 WrathBench boss entries and 5 party members", () => {
    expect(getEval(DEADMINES_EVAL_ID)).toBe(DEADMINES);
    expect(DEADMINES_BOSSES.map((b) => b.entry)).toEqual([644, 643, 642, 1763, 646, 647, 639, 645]);
    expect(DEADMINES_MEMBERS.map((m) => m.account)).toEqual(["PARTY1", "PARTY2", "PARTY3", "PARTY4", "PARTY5"]);
    const tankPrompt = buildDeadminesPrompt(DEADMINES_MEMBERS[0]);
    expect(tankPrompt).toContain("Tankpartyb");
    expect(tankPrompt).toContain("TANK");
    expect(tankPrompt).toContain("Edwin VanCleef");
  });

  test("creatureEntryFromGuid extracts 24-bit entry for 3.3.5a creatures and vehicles only", () => {
    // Entry 639 (0x27F) = Edwin VanCleef; (0xF130n << 48n) | (639n << 24n) | 1n
    expect(creatureEntryFromGuid("0xF13000027F000001")).toBe(639);
    // Vehicle high16 0xF150 (e.g. Sneed's Shredder 642 = 0x282)
    expect(creatureEntryFromGuid("0xF150000282000005")).toBe(642);
    // Player GUID (high16 0x0000) returns null
    expect(creatureEntryFromGuid("0x0000000000000004")).toBeNull();
    // Invalid / non-hex returns null
    expect(creatureEntryFromGuid("not-a-guid")).toBeNull();
    expect(creatureEntryFromGuid(null)).toBeNull();
  });

  test("scores full Deadmines clear, partial progress, Cookie bonus, and deaths deterministically", () => {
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

  test("scoreSessionDir scores wrath-session/1 Deadmines kill events offline", () => {
    const dir = makeTmp();
    const t0 = 1_796_100_000_000;
    const stem = String(Math.floor(t0 / 300_000) * 300_000).padStart(13, "0");
    mkdirSync(join(dir, "trace"), { recursive: true });
    mkdirSync(join(dir, "events"), { recursive: true });
    writeFileSync(
      join(dir, "session.json"),
      JSON.stringify({
        format: "wrath-session/1",
        id: "deadmines0123456",
        character: { guid: "0x4", name: "Tankpartyb", race: 1, class: 1 },
        stack: { version: "wrathplus-0.2.0" },
        module: null,
        started: t0,
        opened: t0,
        ended: t0 + 40 * 60_000,
      }),
    );
    writeFileSync(
      join(dir, "trace", `${stem}.jsonl`),
      [
        { ts: t0, kind: "key", map: 0, x: -11201.9, y: 1676.0, z: 25.6, o: 2.1, data: { level: 20, xp: 0, money: 30000 } },
        { ts: t0 + 60_000, kind: "pos", map: 36, x: -16.0, y: -383.0, z: 62.0, o: 0 },
        { ts: t0 + 40 * 60_000, kind: "state", data: { level: 20, xp: 7500 } },
      ].map((r) => JSON.stringify(r)).join("\n") + "\n",
    );
    writeFileSync(
      join(dir, "events", `${stem}.jsonl`),
      [
        { ts: t0 + 5 * 60_000, kind: "kill", entry: 644 },
        { ts: t0 + 15 * 60_000, kind: "kill", entry: 646 },
        { ts: t0 + 40 * 60_000, kind: "kill", entry: 639 },
      ].map((r) => JSON.stringify(r)).join("\n") + "\n",
    );

    const { score, character } = scoreSessionDir(dir, { evalId: DEADMINES_EVAL_ID });
    expect(character?.name).toBe("Tankpartyb");
    expect(score.evalId).toBe(DEADMINES_EVAL_ID);
    expect(score.passed).toBe(true);
    expect(score.metrics.enteredInstance).toBe(true);
    expect(score.metrics.killedBossEntries).toEqual([639, 644, 646]);
    expect(score.rubric.goal.score).toBe(35);
    expect(score.rubric.quests.score).toBe(10);
    expect(score.rubric.speed.score).toBe(10);
  });
});
