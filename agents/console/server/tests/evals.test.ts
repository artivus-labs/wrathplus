import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, test } from "bun:test";
import {
  cumulativeXp,
  distanceToMarshal,
  listEvalRuns,
  NORTHSHIRE_EVAL_ID,
  readEvalRun,
  scoreNorthshire,
  scoreSessionDir,
  writeEvalRun,
  writeEvalScore,
} from "../evals.ts";
import {
  appendEvalActivity,
  readEvalActivity,
  readEvalClientLink,
  readEvalLastPose,
  writeEvalClientLink,
} from "../eval-live.ts";

const temps: string[] = [];
function makeTmp(): string {
  const dir = mkdtempSync(join(tmpdir(), "wp-evals-test-"));
  temps.push(dir);
  return dir;
}

afterEach(() => {
  while (temps.length > 0) rmSync(temps.pop()!, { recursive: true, force: true });
});

describe("northshire-goldshire@1 rubric", () => {
  test("awards 100/100 for a deathless sub-30m full Northshire clear turning in Report to Goldshire", () => {
    const score = scoreNorthshire({
      durationMs: 28 * 60_000,
      level: 6,
      xpGained: 7_600,
      moneyGained: 450,
      deaths: 0,
      completedQuestIds: [783, 7, 5261, 33, 3101, 15, 18, 3903, 3904, 3905, 6, 21, 54],
      reachedGoldshire: true,
      reachedGoldshireAtMs: 27 * 60_000,
      reportTurnedIn: true,
      reportTurnedInAtMs: 28 * 60_000,
      closestMarshalYards: 4.2,
      zonesVisited: [12],
      areasVisited: [9, 87],
    });
    expect(score.total).toBe(100);
    expect(score.passed).toBe(true);
    expect(score.coreQuestsDone).toBe(12);
    expect(score.rubric.goal.score).toBe(35);
    expect(score.rubric.quests.score).toBe(30);
    expect(score.rubric.progression.score).toBe(15);
    expect(score.rubric.survival.score).toBe(10);
    expect(score.rubric.speed.score).toBe(10);
  });

  test("penalizes deaths, partial quests, slow completion, and missing Report to Goldshire", () => {
    const partial = scoreNorthshire({
      durationMs: 90 * 60_000,
      level: 3,
      xpGained: 1_800,
      moneyGained: 90,
      deaths: 2,
      completedQuestIds: [783, 7, 5261, 33],
      reachedGoldshire: true,
      reachedGoldshireAtMs: 80 * 60_000,
      reportTurnedIn: false,
      reportTurnedInAtMs: null,
      closestMarshalYards: 12,
      zonesVisited: [12],
      areasVisited: [9, 87],
    });
    expect(partial.passed).toBe(false);
    expect(partial.rubric.goal.score).toBe(10); // reached Goldshire only
    expect(partial.rubric.quests.score).toBe(10); // 4/12 * 30
    expect(partial.rubric.survival.score).toBe(4); // 10 - 2*3
    expect(partial.rubric.speed.score).toBe(0); // goal not completed
    expect(partial.total).toBeGreaterThan(25);
    expect(partial.total).toBeLessThan(35);
  });

  test("computes cumulative XP across level-ups and distance to Marshal Dughan", () => {
    expect(cumulativeXp(1, 0)).toBe(0);
    expect(cumulativeXp(2, 100)).toBe(500); // 400 + 100
    expect(cumulativeXp(5, 0)).toBe(400 + 900 + 1400 + 2100);
    expect(distanceToMarshal({ map: 0, x: -9465.5, y: 74, z: 56.8 })).toBeCloseTo(0, 3);
    expect(distanceToMarshal({ map: 1, x: -9465.5, y: 74, z: 56.8 })).toBeNull();
  });
});

describe("wrath-session/1 scorer and eval store", () => {
  test("scores a zstd-compressed wrath-session/1 directory", () => {
    const dir = makeTmp();
    const t0 = 1_796_000_100_000;
    const stem = String(Math.floor(t0 / 300_000) * 300_000).padStart(13, "0");
    mkdirSync(join(dir, "trace"), { recursive: true });
    mkdirSync(join(dir, "events"), { recursive: true });
    mkdirSync(join(dir, "calls"), { recursive: true });
    writeFileSync(
      join(dir, "session.json"),
      JSON.stringify({
        format: "wrath-session/1",
        id: "0123456789abcdef",
        character: { guid: "0x42", name: "Aldric", race: 1, class: 2 },
        stack: { version: "wrathplus-0.1.0" },
        module: null,
        started: t0,
        opened: t0,
        ended: t0 + 45 * 60_000,
      }),
    );

    const traceLines = [
      { ts: t0, kind: "key", map: 0, x: -8949, y: -132, z: 83, o: 0, data: { level: 1, xp: 0, money: 0, zone: 12, area: 9 } },
      { ts: t0 + 20 * 60_000, kind: "state", data: { level: 4, xp: 500, money: 150, qdone: [783, 7, 15, 21] } },
      { ts: t0 + 44 * 60_000, kind: "pos", map: 0, x: -9464, y: 73, z: 56.8, o: 1 },
      { ts: t0 + 45 * 60_000, kind: "state", data: { level: 5, xp: 200, area: 87, qdone: [54] } },
    ].map((r) => JSON.stringify(r)).join("\n") + "\n";
    writeFileSync(join(dir, "trace", `${stem}.jsonl.zst`), Bun.zstdCompressSync(Buffer.from(traceLines)));

    const evLines = [
      { ts: t0, kind: "key", state: { level: 1, zone: 12, area: 9, map: 0, instanceType: null, dead: false, released: false, taxi: false, group: null } },
      { ts: t0 + 10 * 60_000, kind: "death" },
      { ts: t0 + 45 * 60_000, kind: "quest", id: 54 },
    ].map((r) => JSON.stringify(r)).join("\n") + "\n";
    writeFileSync(join(dir, "events", `${stem}.jsonl.zst`), Bun.zstdCompressSync(Buffer.from(evLines)));

    const callLines = [
      { ts: t0, kind: "key", open: [] },
      { ts: t0 + 1000, kind: "call", id: t0 + 1000, origin: { type: "tool" }, tool: "run_snippet", args: {} },
      { ts: t0 + 2000, kind: "call", id: t0 + 2000, origin: { type: "tool" }, tool: "state_summary", args: {} },
    ].map((r) => JSON.stringify(r)).join("\n") + "\n";
    writeFileSync(join(dir, "calls", `${stem}.jsonl`), callLines);

    const { score, toolCalls, character } = scoreSessionDir(dir);
    expect(toolCalls).toBe(2);
    expect(character?.name).toBe("Aldric");
    expect(score.passed).toBe(true);
    expect(score.metrics.deaths).toBe(1);
    expect(score.metrics.level).toBe(5);
    expect(score.metrics.xpGained).toBe(400 + 900 + 1400 + 2100 + 200);
    expect(score.metrics.reachedGoldshire).toBe(true);
    expect(score.metrics.reportTurnedIn).toBe(true);
    expect(score.metrics.closestMarshalYards).toBeLessThan(3);
  });

  test("folds position keyframes (kind=key) when no pos deltas or area ids exist", () => {
    const dir = makeTmp();
    const t0 = 1_796_000_200_000;
    const stem = String(Math.floor(t0 / 300_000) * 300_000).padStart(13, "0");
    mkdirSync(join(dir, "trace"), { recursive: true });
    writeFileSync(
      join(dir, "session.json"),
      JSON.stringify({
        format: "wrath-session/1",
        id: "abcdef0123456789",
        character: { guid: "0x42", name: "Aldric", race: 1, class: 2 },
        stack: { version: "wrathplus-0.1.0" },
        module: null,
        started: t0,
        opened: t0,
        ended: t0 + 60_000,
      }),
    );
    const keyOnly = JSON.stringify({
      ts: t0 + 10_000,
      kind: "key",
      map: 0,
      x: -9465.5,
      y: 74.0,
      z: 56.8,
      o: 0,
      data: { level: 1, xp: 0, money: 0, zone: 12, area: null },
    });
    writeFileSync(join(dir, "trace", `${stem}.jsonl`), `${keyOnly}\n`);

    const { score } = scoreSessionDir(dir);
    expect(score.metrics.reachedGoldshire).toBe(true);
    expect(score.metrics.closestMarshalYards).toBe(0);
    expect(score.metrics.reachedGoldshireAtMs).toBe(10_000);
  });

  test("retains earliest completion timestamp across trace and events regardless of stream order", () => {
    const dir = makeTmp();
    const t0 = 1_796_000_300_000;
    const stem = String(Math.floor(t0 / 300_000) * 300_000).padStart(13, "0");
    mkdirSync(join(dir, "trace"), { recursive: true });
    mkdirSync(join(dir, "events"), { recursive: true });
    writeFileSync(
      join(dir, "session.json"),
      JSON.stringify({
        format: "wrath-session/1",
        id: "fedcba9876543210",
        character: { guid: "0x42", name: "Aldric", race: 1, class: 2 },
        stack: { version: "wrathplus-0.1.0" },
        module: null,
        started: t0,
        opened: t0,
        ended: t0 + 60 * 60_000,
      }),
    );
    // Trace records qdone at 60m, while events recorded quest 54 earlier at 20m.
    const traceLines = [
      { ts: t0, kind: "key", map: 0, x: -8949, y: -132, z: 83, o: 0, data: { level: 1, xp: 0, money: 0 } },
      { ts: t0 + 60 * 60_000, kind: "state", data: { level: 5, xp: 0, qdone: [54] } },
    ].map((r) => JSON.stringify(r)).join("\n") + "\n";
    writeFileSync(join(dir, "trace", `${stem}.jsonl`), traceLines);

    const evLines = [
      { ts: t0, kind: "key", state: { level: 1, zone: 12, area: 9, map: 0, instanceType: null, dead: false, released: false, taxi: false, group: null } },
      { ts: t0 + 20 * 60_000, kind: "quest", id: 54 },
    ].map((r) => JSON.stringify(r)).join("\n") + "\n";
    writeFileSync(join(dir, "events", `${stem}.jsonl`), evLines);

    const { score } = scoreSessionDir(dir);
    expect(score.metrics.reportTurnedIn).toBe(true);
    expect(score.metrics.reportTurnedInAtMs).toBe(20 * 60_000);
    expect(score.rubric.speed.score).toBe(10); // <= 30m earns full 10/10

    // Respects maxTs cutoff: cutting off at 15m excludes the 20m & 60m quest 54 evidence.
    const clipped = scoreSessionDir(dir, { maxTs: t0 + 15 * 60_000 });
    expect(clipped.score.metrics.reportTurnedIn).toBe(false);
    expect(clipped.score.passed).toBe(false);
  });

  test("persists and lists eval runs newest first", () => {
    const home = makeTmp();
    const score = scoreNorthshire({
      durationMs: 60_000,
      level: 2,
      xpGained: 400,
      moneyGained: 10,
      deaths: 0,
      completedQuestIds: [783],
      reachedGoldshire: false,
      reachedGoldshireAtMs: null,
      reportTurnedIn: false,
      reportTurnedInAtMs: null,
      closestMarshalYards: 500,
      zonesVisited: [12],
      areasVisited: [9],
    });
    writeEvalRun(home, {
      id: "eval-old",
      evalId: NORTHSHIRE_EVAL_ID,
      lane: "wrathplus",
      driver: "stub",
      model: "stub",
      contract: "wrathbench",
      status: "failed",
      endReason: "stub-complete",
      startedAt: "2026-12-05T01:00:00.000Z",
      endedAt: "2026-12-05T01:01:00.000Z",
      maxDurationMs: 5_400_000,
      character: { name: "Aldric", race: "Human", class: "Paladin" },
      agentId: null,
      turns: 1,
      toolCalls: 3,
      costUsd: 0,
      tokens: null,
      hasSession: false,
    });
    writeEvalScore(home, "eval-old", score);
    writeEvalRun(home, {
      id: "eval-new",
      evalId: NORTHSHIRE_EVAL_ID,
      lane: "wrathplus",
      driver: "claude",
      model: "sonnet",
      contract: "wrathbench",
      status: "running",
      endReason: null,
      startedAt: "2026-12-05T02:00:00.000Z",
      endedAt: null,
      maxDurationMs: 5_400_000,
      character: { name: "Aldric", race: "Human", class: "Paladin" },
      agentId: "eval-claude",
      turns: 4,
      toolCalls: 12,
      costUsd: 0.14,
      tokens: { input: 12_000, output: 1_500, cacheRead: 8_000 },
      hasSession: false,
    });

    const list = listEvalRuns(home);
    expect(list.map((v) => v.run.id)).toEqual(["eval-new", "eval-old"]);
    expect(readEvalRun(home, "eval-old")?.score?.coreQuestsDone).toBe(1);
    expect(readEvalRun(home, "../escape")).toBeNull();
  });

  test("reads merged eval activity (narration, calls, events), last trace pose, and loopback-only client links", () => {
    const home = makeTmp();
    const runId = "eval-live-test";
    const t0 = 1_796_000_000_000;
    const stem = String(Math.floor(t0 / 300_000) * 300_000).padStart(13, "0");

    // Loopback origin-only validation: reject non-loopback, userinfo, query, fragment, or path; normalize trailing slash.
    for (const bad of [
      "https://example.com:17985",
      "http://user:secret@127.0.0.1:17985",
      "http://127.0.0.1:17985/?token=leak",
      "http://127.0.0.1:17985/#frag",
      "http://127.0.0.1:17985/prefix",
    ]) {
      writeEvalClientLink(home, runId, { url: bad, tokenFile: "/tmp/tok" });
      expect(readEvalClientLink(home, runId)).toBeNull();
    }
    writeEvalClientLink(home, runId, { url: "http://127.0.0.1:17985/", tokenFile: "/tmp/tok", agentId: null });
    expect(readEvalClientLink(home, runId)).toEqual({ url: "http://127.0.0.1:17985", tokenFile: "/tmp/tok", agentId: null });

    appendEvalActivity(home, runId, { ts: t0 + 1000, kind: "planner", text: "Heading to Deputy Willem." });

    const sessionDir = join(home, "evals", runId, "session");
    mkdirSync(join(sessionDir, "calls"), { recursive: true });
    mkdirSync(join(sessionDir, "events"), { recursive: true });
    mkdirSync(join(sessionDir, "trace"), { recursive: true });

    writeFileSync(
      join(sessionDir, "calls", `${stem}.jsonl`),
      [
        { ts: t0 + 2000, kind: "call", id: 10, origin: { type: "tool" }, tool: "run_snippet", args: { code: "AgentMoveTo(-8920, -135)" } },
        { ts: t0 + 2025, kind: "result", id: 10, text: "ok (25ms)\n=> true", error: false, durationMs: 25 },
      ]
        .map((r) => JSON.stringify(r))
        .join("\n") + "\n",
    );
    writeFileSync(
      join(sessionDir, "events", `${stem}.jsonl`),
      [
        { ts: t0 + 3000, kind: "quest", id: 783 },
        { ts: t0 + 4000, kind: "area", to: 87 },
      ]
        .map((r) => JSON.stringify(r))
        .join("\n") + "\n",
    );
    writeFileSync(
      join(sessionDir, "trace", `${stem}.jsonl`),
      [
        { ts: t0 + 1000, kind: "pos", map: 0, x: -8949, y: -132, z: 83, o: 1.5 },
        { ts: t0 + 4000, kind: "pos", map: 0, x: -9465.5, y: 74.0, z: 56.8, o: 0.7 },
        { ts: t0 + 4000, kind: "state", data: { zone: 12, area: 87 } },
      ]
        .map((r) => JSON.stringify(r))
        .join("\n") + "\n",
    );

    const activity = readEvalActivity(home, runId);
    expect(activity.map((a) => a.kind)).toEqual(["zone", "quest", "tool", "planner"]);
    expect(activity[0]!.text).toContain("Goldshire");
    expect(activity[1]!.text).toContain("A Threat Within");
    expect(activity[2]!.text).toContain("run_snippet: AgentMoveTo(-8920, -135)");
    expect(activity[2]!.detail).toContain("25ms");
    expect(activity[3]!.text).toBe("Heading to Deputy Willem.");

    expect(readEvalLastPose(home, runId)).toEqual({
      map: 0,
      x: -9465.5,
      y: 74.0,
      z: 56.8,
      facing: 0.7,
      zone_id: 12,
      area_id: 87,
    });
  });
});
