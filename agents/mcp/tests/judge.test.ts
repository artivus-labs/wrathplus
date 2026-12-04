import { describe, expect, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { AgentClient } from "../src/client.ts";
import { armOf, DEFAULT_CONFIG, decide, Judge, type JudgeConfig, loadConfig, openTrials, trials, type WindowRecord } from "../src/judge.ts";
import { judgeDir } from "../src/monitor.ts";
import { characterKey, type Rates, type Sample, SampleStore } from "../src/scorecard.ts";
import { buildTools } from "../src/tools.ts";
import { FakePort, sample, scratch } from "./fixtures.ts";

const STEP = 30_000;
const MODULE = "grind.loop";
const CHAMPION = "-- pull everything\nreturn {}";
const CANDIDATE = "-- pull one at a time\nreturn {}";

/** Short windows for tests: 2 minutes, no settling, 2 pairs (+1 spare), 2 needed. */
const FAST: Partial<JudgeConfig> = { window_minutes: 2, settle_seconds: 0, pairs: 2, extra_pairs: 1, min_valid_pairs: 2 };

/** A world that plays whichever version of the module the client holds: `play` says what one
 *  30-second step does to the character under each. Samples go in the store, then the judge ticks. */
class World {
  dir = scratch();
  store = new SampleStore(join(this.dir, "characters"));
  port = new FakePort();
  now = 1_000_000_000;
  clientTime = 100;
  last: Sample | undefined;
  state = sample(0);
  judge: Judge;
  /** Changes per step, by which version is loaded (the module's source, or undefined for none). */
  play: (source: string | undefined, step: number) => Partial<Sample> = () => ({});
  steps = 0;

  constructor(config: Partial<JudgeConfig> = FAST) {
    writeFileSync(join(this.dir, "judge.json"), JSON.stringify(config));
    this.judge = new Judge({ dir: this.dir, port: this.port, store: this.store, latest: () => this.last, maxGapMs: 90_000, now: () => this.now });
  }

  async step(): Promise<void> {
    this.now += STEP;
    this.clientTime += STEP / 1000;
    this.steps++;
    const change = this.play(this.port.files.get(MODULE), this.steps);
    this.state = { ...this.state, ...change, at: this.now, client_time: change.client_time ?? this.clientTime };
    this.clientTime = this.state.client_time;
    this.store.add(this.state);
    this.last = this.state;
    await this.judge.tick();
  }

  async run(steps: number): Promise<void> {
    for (let i = 0; i < steps; i++) await this.step();
  }

  ledger() {
    return trials(this.judge.ledger.entries());
  }
}

/** XP per step: 100 under the champion, `fast` under the candidate. */
const xpRate = (fast: number) => (w: World) => (source: string | undefined) => ({
  xp: w.state.xp + (source === CANDIDATE ? fast : 100),
});

describe("trials", () => {
  test("windows alternate champion and candidate, ABBA", () => {
    expect([0, 1, 2, 3, 4, 5].map((w) => armOf(w))).toEqual([
      { pair: 0, arm: "champion" },
      { pair: 0, arm: "candidate" },
      { pair: 1, arm: "candidate" },
      { pair: 1, arm: "champion" },
      { pair: 2, arm: "champion" },
      { pair: 2, arm: "candidate" },
    ]);
  });

  test("a candidate that levels faster and costs nothing is promoted and left loaded", async () => {
    const w = new World();
    w.port.files.set(MODULE, CHAMPION);
    w.play = xpRate(200)(w);
    const proposed = w.judge.propose(MODULE, CANDIDATE, "pull one at a time: same safety, more xp");
    expect(proposed).toEqual({ trial: 1, version: 1, ahead: 0 });
    // Proposing loads nothing.
    expect(w.port.files.get(MODULE)).toBe(CHAMPION);
    await w.run(4 * 5);
    const [trial] = w.ledger();
    expect(trial).toMatchObject({ trial: 1, module: MODULE, status: "promoted", claim: "pull one at a time: same safety, more xp", champion: 2, candidate: 1, valid_pairs: 2 });
    expect((trial!.windows as { arm: string }[]).map((x) => x.arm)).toEqual(["champion", "candidate", "candidate", "champion"]);
    const xp = (trial!.objectives as { objective: string; outcome: string; delta: number; relative: number }[]).find((o) => o.objective === "xp_per_hour")!;
    expect(xp.outcome).toBe("improved");
    expect(xp.relative).toBeCloseTo(1, 1);
    expect(w.port.files.get(MODULE)).toBe(CANDIDATE);
    expect(w.judge.ledger.champion(MODULE)).toBe(1);
    // Each swap hands teardown + reload to AgentReload once (no redundant pre-stop chunk).
    expect(w.port.lua_calls.filter((c) => c.includes("AgentReload")).length).toBe(5);
    expect(w.port.lua_calls.filter((c) => c.includes("m.stop")).length).toBe(0);
  });

  test("each loaded module instance is stopped once across judge swaps and version-zero removals", async () => {
    // Models env.rs's __wp_loaded + AgentReload + AgentUnload faithfully, including counting any
    // explicit m.stop call on the cached instance so a double-stop fails immediately.
    class LifecyclePort extends FakePort {
      nextId = 0;
      loaded = new Map<string, number>();
      stops = new Map<number, number>();

      seed(name: string, source: string) {
        this.files.set(name, source);
        const id = ++this.nextId;
        this.loaded.set(name, id);
        this.stops.set(id, 0);
      }

      override async lua(code: string): Promise<unknown> {
        this.lua_calls.push(code);
        const stopDirect = /__wp_loaded\[(?:"([^"]+)")\].*m\.stop/.exec(code)?.[1];
        if (stopDirect) {
          const id = this.loaded.get(stopDirect);
          if (id !== undefined) this.stops.set(id, (this.stops.get(id) ?? 0) + 1);
        }
        const reload = /AgentReload\("([^"]+)"\)/.exec(code)?.[1];
        if (reload) {
          const prev = this.loaded.get(reload);
          if (prev !== undefined) {
            this.stops.set(prev, (this.stops.get(prev) ?? 0) + 1);
            this.loaded.delete(reload);
          }
          if (this.failLoad.has(this.files.get(reload) ?? "")) {
            return { ok: false, error: "syntax error near 'end'" };
          }
          const id = ++this.nextId;
          this.loaded.set(reload, id);
          this.stops.set(id, 0);
          return { ok: true, values: [true] };
        }
        const unload = /AgentUnload\("([^"]+)"\)/.exec(code)?.[1];
        if (unload) {
          const prev = this.loaded.get(unload);
          if (prev !== undefined) {
            this.stops.set(prev, (this.stops.get(prev) ?? 0) + 1);
            this.loaded.delete(unload);
          }
          return { ok: true, values: [true] };
        }
        return { ok: true, values: [true] };
      }
    }

    // 1) Existing champion: initial instance + 4 ABBA windows + promoted instance = 6 instances;
    //    first 5 retired exactly once each, active 6th has 0 stops.
    const w1 = new World();
    const p1 = new LifecyclePort();
    p1.seed(MODULE, CHAMPION);
    w1.port = p1;
    w1.judge = new Judge({ dir: w1.dir, port: p1, store: w1.store, latest: () => w1.last, maxGapMs: 90_000, now: () => w1.now });
    w1.play = xpRate(200)(w1);
    w1.judge.propose(MODULE, CANDIDATE, "single stop per swap");
    await w1.run(20);
    expect([...p1.stops.entries()]).toEqual([
      [1, 1],
      [2, 1],
      [3, 1],
      [4, 1],
      [5, 1],
      [6, 0],
    ]);

    // 2) Version-zero (new module): champion windows remove and AgentUnload the candidate once.
    const w2 = new World();
    const p2 = new LifecyclePort();
    w2.port = p2;
    w2.judge = new Judge({ dir: w2.dir, port: p2, store: w2.store, latest: () => w2.last, maxGapMs: 90_000, now: () => w2.now });
    w2.play = xpRate(200)(w2);
    w2.judge.propose(MODULE, CANDIDATE, "new helper stopped on version-zero windows");
    await w2.run(20);
    // Windows: v0 (absent) -> cand (#1) -> cand (#2, stops #1) -> v0 (AgentUnload stops #2) -> promoted cand (#3).
    expect([...p2.stops.entries()]).toEqual([
      [1, 1],
      [2, 1],
      [3, 0],
    ]);
    expect(p2.loaded.get(MODULE)).toBe(3);
  });

  test("a throwing stop() during AgentUnload or AgentReload aborts the trial and pauses until VM reset", async () => {
    class FailingStopPort extends FakePort {
      loaded = new Map<string, string>();
      /** Source strings whose stop() throws when unloaded or reloaded. */
      throwOnStop = new Set<string>();

      override async lua(code: string): Promise<unknown> {
        this.lua_calls.push(code);
        const unload = /AgentUnload\("([^"]+)"\)/.exec(code)?.[1];
        if (unload) {
          const prev = this.loaded.get(unload);
          this.loaded.delete(unload);
          if (prev !== undefined && this.throwOnStop.has(prev)) {
            return { ok: true, values: ["stop_error", "stop boom"] };
          }
          return { ok: true, values: ["ok"] };
        }
        const reload = /AgentReload\("([^"]+)"\)/.exec(code)?.[1];
        if (reload) {
          const prev = this.loaded.get(reload);
          this.loaded.delete(reload);
          const next = this.files.get(reload);
          if (next !== undefined) this.loaded.set(reload, next);
          if (prev !== undefined && this.throwOnStop.has(prev)) {
            return { ok: true, values: ["stop_error", "stop boom"] };
          }
          return { ok: true, values: ["ok"] };
        }
        return { ok: true, values: ["ok"] };
      }
    }

    // 1) Version-zero removal (AgentUnload): candidate's stop() throws on the swap back to the
    //    absent champion (window 3). Only allow stop() to throw once window 2 finishes so we
    //    specifically hit AgentUnload; the trial aborts without opening/scoring window 3, and a
    //    queued trial stays paused until ui_reloaded restores VM isolation.
    const w1 = new World();
    const p1 = new FailingStopPort();
    w1.port = p1;
    w1.judge = new Judge({ dir: w1.dir, port: p1, store: w1.store, latest: () => w1.last, maxGapMs: 90_000, now: () => w1.now });
    const LEAKY = "-- candidate with broken stop\nreturn { stop = function() error('stop boom') end }";
    const CLEAN = "-- fixed candidate\nreturn { stop = function() end }";
    let reloadUiStep = -1;
    w1.play = (source, step) => {
      // Enable stop failure right before the swap from candidate (window 2) to v0 champion (window 3).
      if (step === 15) p1.throwOnStop.add(LEAKY);
      return {
        xp: w1.state.xp + (source === CLEAN ? 200 : 100),
        ui_reloaded: step === reloadUiStep,
      };
    };
    w1.judge.propose(MODULE, LEAKY, "broken stop candidate");
    w1.judge.propose(MODULE, CLEAN, "follow-up after VM reset");
    // Run through window 0 (v0), window 1 (cand), window 2 (cand), and the swap into window 3 (v0).
    await w1.run(17);
    const [t1] = w1.ledger();
    expect(t1!.status).toBe("aborted");
    expect((t1!.windows as unknown[]).length).toBe(3);
    expect((t1!.reasons as string[])[0]).toContain("stopping grind.loop failed (stop boom)");
    expect((t1!.reasons as string[])[0]).toContain("callbacks or frames it registered may still be running");
    expect(w1.port.files.has(MODULE)).toBe(false);
    expect(w1.judge.status().contaminated?.module).toBe(MODULE);
    // Queued trial #2 must not start while contaminated.
    await w1.run(4);
    expect(w1.ledger()[1]!.status).toBe("queued");
    expect(w1.judge.status().running).toBeNull();
    // A UI reload restores VM isolation and lets trial #2 run to completion.
    reloadUiStep = w1.steps + 1;
    p1.loaded.clear();
    await w1.run(22);
    expect(w1.judge.status().contaminated).toBeUndefined();
    expect(w1.ledger()[1]!.status).toBe("promoted");
    expect(w1.port.files.get(MODULE)).toBe(CLEAN);

    // 2) Reload swap (AgentReload): existing champion's stop() throws when switching to candidate.
    //    Trial aborts without scoring candidate, champion file is restored on disk, and queued
    //    trial waits until a client restart (client_time drop) restores isolation.
    const w2 = new World();
    const p2 = new FailingStopPort();
    p2.files.set(MODULE, CHAMPION);
    p2.loaded.set(MODULE, CHAMPION);
    w2.port = p2;
    w2.judge = new Judge({ dir: w2.dir, port: p2, store: w2.store, latest: () => w2.last, maxGapMs: 90_000, now: () => w2.now });
    let restartStep = -1;
    w2.play = (source, step) => {
      // Enable stop failure right before swapping from champion (window 0) to candidate (window 1).
      if (step === 5) p2.throwOnStop.add(CHAMPION);
      return {
        xp: w2.state.xp + (source === CLEAN ? 200 : 100),
        ...(step === restartStep ? { client_time: 1 } : {}),
      };
    };
    w2.judge.propose(MODULE, CANDIDATE, "swap from broken champion");
    w2.judge.propose(MODULE, CLEAN, "after client restart");
    await w2.run(7);
    expect(w2.ledger()[0]!.status).toBe("aborted");
    expect((w2.ledger()[0]!.windows as unknown[]).length).toBe(1);
    expect((w2.ledger()[0]!.reasons as string[])[0]).toContain("stop boom");
    expect(w2.port.files.get(MODULE)).toBe(CHAMPION);
    expect(w2.judge.status().contaminated?.module).toBe(MODULE);
    await w2.run(4);
    expect(w2.ledger()[1]!.status).toBe("queued");
    // Client restart (client_time drops back to 1) clears contamination and runs trial #2.
    p2.throwOnStop.clear();
    p2.loaded.clear();
    restartStep = w2.steps + 1;
    await w2.run(22);
    expect(w2.judge.status().contaminated).toBeUndefined();
    expect(w2.ledger()[1]!.status).toBe("promoted");
  });

  test("VM contamination quarantine survives an MCP/Judge restart and clears only after a real VM reset", async () => {
    class RestartStopPort extends FakePort {
      loaded = new Map<string, string>();
      throwOnStop = new Set<string>();
      override async lua(code: string): Promise<unknown> {
        this.lua_calls.push(code);
        const reload = /AgentReload\("([^"]+)"\)/.exec(code)?.[1];
        if (reload) {
          const prev = this.loaded.get(reload);
          this.loaded.delete(reload);
          const next = this.files.get(reload);
          if (next !== undefined) this.loaded.set(reload, next);
          if (prev !== undefined && this.throwOnStop.has(prev)) {
            return { ok: true, values: ["stop_error", "stop boom"] };
          }
          return { ok: true, values: ["ok"] };
        }
        return { ok: true, values: ["ok"] };
      }
    }

    const w = new World();
    const port = new RestartStopPort();
    port.files.set(MODULE, CHAMPION);
    port.loaded.set(MODULE, CHAMPION);
    port.throwOnStop.add(CHAMPION);
    w.port = port;
    w.judge = new Judge({ dir: w.dir, port, store: w.store, latest: () => w.last, maxGapMs: 90_000, now: () => w.now });
    const CLEAN = "-- clean after vm reset\nreturn { stop = function() end }";
    let reloadUiStep = -1;
    w.play = (source, step) => ({
      xp: w.state.xp + (source === CLEAN ? 200 : 100),
      ui_reloaded: step === reloadUiStep,
    });
    w.judge.propose(MODULE, CANDIDATE, "hits stop_error on first swap");
    w.judge.propose(MODULE, CLEAN, "queued behind contaminated trial");
    await w.step();
    expect(w.judge.status()).toMatchObject({ running: null, queued: [2], contaminated: { module: MODULE } });
    expect(w.ledger()[0]!.status).toBe("aborted");

    // Simulate an MCP/Judge process restart without resetting the game VM.
    const restarted = new Judge({ dir: w.dir, port, store: w.store, latest: () => w.last, maxGapMs: 90_000, now: () => w.now });
    await restarted.recover();
    expect(restarted.status()).toMatchObject({ running: null, queued: [2], contaminated: { module: MODULE } });
    w.judge = restarted;
    const callsBefore = port.lua_calls.length;

    // Ordinary samples (no ui_reloaded, monotonically increasing client_time) must keep quarantine active.
    await w.run(4);
    expect(w.judge.status()).toMatchObject({ running: null, queued: [2], contaminated: { module: MODULE } });
    expect(w.ledger()[1]!.status).toBe("queued");
    expect(port.lua_calls.length).toBe(callsBefore);

    // A genuine VM reset (ui_reloaded: true) clears quarantine, records isolation_restored, and runs trial #2.
    port.throwOnStop.clear();
    port.loaded.clear();
    reloadUiStep = w.steps + 1;
    await w.run(22);
    expect(w.judge.status().contaminated).toBeUndefined();
    expect(w.ledger()[1]!.status).toBe("promoted");
    expect(w.judge.ledger.entries().some((e) => e.kind === "isolation_restored")).toBe(true);

    // A subsequent restart after isolation_restored stays uncontaminated.
    const afterReset = new Judge({ dir: w.dir, port, store: w.store, latest: () => w.last, maxGapMs: 90_000, now: () => w.now });
    await afterReset.recover();
    expect(afterReset.status().contaminated).toBeUndefined();
  });

  test("a gain bought with a loss beyond tolerance is rolled back", async () => {
    const w = new World();
    w.port.files.set(MODULE, CHAMPION);
    w.play = (source) => ({ xp: w.state.xp + (source === CANDIDATE ? 200 : 100), idle: source === CANDIDATE });
    w.judge.propose(MODULE, CANDIDATE, "more xp");
    await w.run(20);
    const [trial] = w.ledger();
    expect(trial!.status).toBe("rolled_back");
    expect(trial!.reasons).toEqual(expect.arrayContaining([expect.stringMatching(/^improved: xp_per_hour/), expect.stringMatching(/^regressed: idle_share/)]));
    expect(w.port.files.get(MODULE)).toBe(CHAMPION);
    expect(w.judge.ledger.champion(MODULE)).toBe(2);
  });

  test("a gain inside the tolerance is no gain", async () => {
    const w = new World();
    w.port.files.set(MODULE, CHAMPION);
    w.play = xpRate(105)(w);
    w.judge.propose(MODULE, CANDIDATE, "slightly better");
    await w.run(20);
    const [trial] = w.ledger();
    expect(trial!.status).toBe("rolled_back");
    expect(trial!.reasons).toContain("no objective improved beyond its tolerance");
  });

  test("a restart voids its window, a spare pair replaces it, and the void is in the ledger", async () => {
    const w = new World();
    w.port.files.set(MODULE, CHAMPION);
    const xp = xpRate(200)(w);
    // The client restarts during the second window (the candidate's, pair 0).
    w.play = (source, step) => ({ ...xp(source), ...(step === 7 ? { client_time: 1 } : {}) });
    w.judge.propose(MODULE, CANDIDATE, "more xp");
    await w.run(30);
    const [trial] = w.ledger();
    const windows = trial!.windows as { pair: number; arm: string; void?: string }[];
    expect(windows.map((x) => [x.pair, x.arm, x.void ?? null])).toEqual([
      [0, "champion", null],
      [0, "candidate", "the client restarted"],
      [1, "candidate", null],
      [1, "champion", null],
      [2, "champion", null],
      [2, "candidate", null],
    ]);
    expect(trial).toMatchObject({ status: "promoted", valid_pairs: 2 });
  });

  test("a death is scored in its window, and reported: a bolder candidate with more xp is kept", async () => {
    const w = new World({ ...FAST, deaths_min_count: 1, extra_pairs: 0 });
    w.port.files.set(MODULE, CHAMPION);
    const xp = xpRate(200)(w);
    // The candidate dies once in each of its windows (steps 7-10 and 12-15).
    w.play = (source, step) => ({ ...xp(source), deaths: step === 8 || step === 13 ? 1 : 0 });
    w.judge.propose(MODULE, CANDIDATE, "more xp");
    await w.run(20);
    const [trial] = w.ledger();
    const windows = trial!.windows as { arm: string; void?: string }[];
    expect(windows.every((x) => x.void === undefined)).toBe(true);
    expect(trial!.valid_pairs).toBe(2);
    const deaths = (trial!.objectives as { objective: string; outcome: string }[]).find((o) => o.objective === "deaths_per_hour")!;
    expect(deaths.outcome).toBe("regressed");
    expect(trial!.reasons).toContainEqual(expect.stringMatching(/^regressed \(reported, not deciding\): deaths_per_hour/));
    expect(trial!.status).toBe("promoted");
    expect(w.port.files.get(MODULE)).toBe(CANDIDATE);
  });

  test("judge.json can make deaths/h decide again: then the same deaths veto the candidate", async () => {
    const w = new World({ ...FAST, deaths_min_count: 1, extra_pairs: 0, objectives: { deaths_per_hour: { report_only: false } } as unknown as JudgeConfig["objectives"] });
    w.port.files.set(MODULE, CHAMPION);
    const xp = xpRate(200)(w);
    w.play = (source, step) => ({ ...xp(source), deaths: step === 8 || step === 13 ? 1 : 0 });
    w.judge.propose(MODULE, CANDIDATE, "more xp");
    await w.run(20);
    const [trial] = w.ledger();
    expect(trial!.status).toBe("rolled_back");
    expect(w.port.files.get(MODULE)).toBe(CHAMPION);
  });

  test("void_on_death: a death voids its window for the rates but still counts against its arm", async () => {
    const w = new World({ ...FAST, void_on_death: true, deaths_min_count: 1, extra_pairs: 0 });
    w.port.files.set(MODULE, CHAMPION);
    const xp = xpRate(200)(w);
    // The candidate dies once in each of its windows (steps 7-10 and 12-15).
    w.play = (source, step) => ({ ...xp(source), deaths: step === 8 || step === 13 ? 1 : 0 });
    w.judge.propose(MODULE, CANDIDATE, "more xp");
    await w.run(20);
    const [trial] = w.ledger();
    const windows = trial!.windows as { arm: string; void?: string; died?: boolean }[];
    expect(windows.filter((x) => x.arm === "candidate").map((x) => [x.void, x.died])).toEqual([
      ["the character died", true],
      ["the character died", true],
    ]);
    expect(trial!.status).toBe("inconclusive");
    const deaths = (trial!.objectives as { objective: string; outcome: string; deltas: number[] }[]).find((o) => o.objective === "deaths_per_hour")!;
    expect(deaths.outcome).toBe("regressed");
    expect(deaths.deltas).toEqual([0, 2]);
    expect(w.port.files.get(MODULE)).toBe(CHAMPION);
  });

  test("a module saved by hand mid-trial stops the trial and is left alone", async () => {
    const w = new World();
    w.port.files.set(MODULE, CHAMPION);
    w.play = (source, step) => {
      if (step === 8) w.port.files.set(MODULE, "-- the planner's own edit");
      return xpRate(200)(w)(source);
    };
    w.judge.propose(MODULE, CANDIDATE, "more xp");
    await w.run(12);
    const [trial] = w.ledger();
    expect(trial!.status).toBe("aborted");
    expect((trial!.reasons as string[])[0]).toContain("was changed on the client during the candidate window");
    expect(w.port.files.get(MODULE)).toBe("-- the planner's own edit");
  });

  test("the agent may end a running trial early: what it keeps becomes the champion, and the ledger says why", async () => {
    const w = new World();
    w.port.files.set(MODULE, CHAMPION);
    w.play = xpRate(200)(w);
    w.judge.propose(MODULE, CANDIDATE, "more xp");
    // The champion window is scored; the candidate window is under way.
    await w.run(6);
    const [open] = openTrials(w.judge.ledger.entries());
    expect(open).toMatchObject({ trial: 1, module: MODULE, claim: "more xp", windows: 1, validPairs: 0, pairsNeeded: 2 });
    expect(open!.arms.champion).toEqual({ windows: 1, xpPerHour: 12_000, deaths: 0 });
    const ended = await w.judge.endEarly(1, "candidate", "stalled for 10 h; the hop cannot wait for the verdict");
    expect(ended).toMatchObject({ trial: 1, keep: "candidate", kept: 1, windows_scored: 1, valid_pairs: 0 });
    const [trial] = w.ledger();
    expect(trial).toMatchObject({ status: "ended_early", kept: 1, valid_pairs: 0 });
    expect(trial!.reasons).toEqual(["ended early by the agent: stalled for 10 h; the hop cannot wait for the verdict"]);
    expect(w.port.files.get(MODULE)).toBe(CANDIDATE);
    expect(w.judge.ledger.champion(MODULE)).toBe(1);
    expect(openTrials(w.judge.ledger.entries())).toEqual([]);
    // Nothing more is loaded or scored for it.
    await w.run(8);
    expect(w.port.files.get(MODULE)).toBe(CANDIDATE);
    expect(w.ledger()).toHaveLength(1);
  });

  test("an early end can keep the module as it stands, or withdraw a queued trial", async () => {
    const w = new World();
    w.port.files.set(MODULE, CHAMPION);
    w.judge.propose(MODULE, CANDIDATE, "more xp");
    w.judge.propose(MODULE, "-- second idea\nreturn {}", "fewer deaths");
    await w.run(2);
    w.port.files.set(MODULE, "-- the planner's own edit");
    expect(await w.judge.endEarly(1, "as_is", "my own fix")).toMatchObject({ kept: 4 });
    expect(w.port.files.get(MODULE)).toBe("-- the planner's own edit");
    expect(w.judge.ledger.champion(MODULE)).toBe(4);
    expect(await w.judge.endEarly(2, "candidate", "no longer needed")).toMatchObject({ trial: 2, withdrawn: true });
    expect(w.ledger().map((t) => [t.trial, t.status])).toEqual([[1, "ended_early"], [2, "ended_early"]]);
    expect((w.ledger()[1]!.reasons as string[])[0]).toBe("ended early by the agent: no longer needed (withdrawn before it started)");
    await expect(w.judge.endEarly(9, "champion", "x")).rejects.toThrow("trial 9 is neither running nor queued");
    // The end_trial tool is the same call.
    w.judge.propose(MODULE, CANDIDATE, "again");
    const end = buildTools(new AgentClient("http://127.0.0.1:9", "t".repeat(24)), {
      judging: () => ({ judge: w.judge, store: w.store, sampler: undefined as never, maxGapMs: 90_000 }),
    }).find((t) => t.name === "end_trial")!;
    const result = await end.run({ trial: 3, keep: "champion", reason: "stall" } as never);
    expect(JSON.parse((result.content[0] as { text: string }).text)).toMatchObject({ trial: 3, withdrawn: true });
  });

  test("a candidate that fails to load loses at once", async () => {
    const w = new World();
    w.port.files.set(MODULE, CHAMPION);
    w.port.failLoad.add(CANDIDATE);
    w.judge.propose(MODULE, CANDIDATE, "broken");
    await w.run(10);
    const [trial] = w.ledger();
    expect(trial!.status).toBe("rolled_back");
    expect((trial!.reasons as string[])[0]).toMatch(/^the candidate failed to load: .*syntax error/);
    expect(w.port.files.get(MODULE)).toBe(CHAMPION);
  });

  test("a new module's champion is its absence: removed in champion windows", async () => {
    const w = new World();
    w.play = xpRate(200)(w);
    w.judge.propose(MODULE, CANDIDATE, "a new helper");
    await w.step();
    expect(w.port.files.has(MODULE)).toBe(false);
    expect(w.port.lua_calls.at(-1)).toContain('AgentUnload("grind.loop")');
    await w.run(19);
    expect(w.ledger()[0]).toMatchObject({ status: "promoted", champion: 0 });
    expect(w.port.files.get(MODULE)).toBe(CANDIDATE);
  });

  test("nothing starts while the character is out of the world", async () => {
    const w = new World();
    w.port.files.set(MODULE, CHAMPION);
    w.judge.propose(MODULE, CANDIDATE, "x");
    await w.judge.tick();
    expect(w.ledger()[0]!.status).toBe("queued");
    expect(w.port.lua_calls).toEqual([]);
  });

  test("after a judge restart a running trial is abandoned with its champion back, and queued ones resume", async () => {
    const w = new World();
    w.port.files.set(MODULE, CHAMPION);
    w.play = xpRate(200)(w);
    w.judge.propose(MODULE, CANDIDATE, "first");
    w.judge.propose("other", "return 1", "second");
    await w.run(6);
    expect(w.port.files.get(MODULE)).toBe(CANDIDATE);
    const again = new Judge({ dir: w.dir, port: w.port, store: w.store, latest: () => w.last, maxGapMs: 90_000, now: () => w.now });
    await again.recover();
    expect(w.port.files.get(MODULE)).toBe(CHAMPION);
    const ledger = trials(again.ledger.entries());
    expect(ledger.map((t) => [t.trial, t.status])).toEqual([
      [1, "abandoned"],
      [2, "queued"],
    ]);
    expect(again.status().queued).toEqual([2]);
  });

  test("the ledger is append-only: every entry stays, in order", async () => {
    const w = new World();
    w.port.files.set(MODULE, CHAMPION);
    w.play = xpRate(200)(w);
    w.judge.propose(MODULE, CANDIDATE, "more xp");
    await w.run(20);
    expect(w.judge.ledger.entries().map((e) => e.kind)).toEqual(["proposed", "baseline", "started", "window", "window", "window", "window", "verdict"]);
    expect(w.judge.ledger.entries()[2]).toMatchObject({ character: characterKey("Agentsix", "Beta") });
  });
});

const rates = (over: Partial<Rates>): Rates => ({
  xp_per_hour: 1000,
  gold_per_hour: 0,
  quests_per_hour: 0,
  exploration_per_hour: 0,
  skill_per_hour: 0,
  deaths_per_hour: 0,
  idle_share: 0.1,
  needs_gap_per_hour: 0,
  ...over,
});

function windows(pairs: [Partial<Rates>, Partial<Rates>][]): WindowRecord[] {
  const counts = {} as WindowRecord["counts"];
  return pairs.flatMap(([a, b], pair) => [
    { pair, arm: "champion" as const, start: 0, end: 1, hours: 0.2, deaths: 0, rates: rates(a), counts },
    { pair, arm: "candidate" as const, start: 1, end: 2, hours: 0.2, deaths: 0, rates: rates(b), counts },
  ]);
}

describe("the Pareto rule", () => {
  const config = DEFAULT_CONFIG;

  test("a steady gain is promoted, with the effect size", () => {
    const v = decide(windows([[{}, { xp_per_hour: 1300 }], [{}, { xp_per_hour: 1250 }], [{}, { xp_per_hour: 1350 }]]), config);
    expect(v.verdict).toBe("promoted");
    const xp = v.objectives.find((o) => o.objective === "xp_per_hour")!;
    expect(xp).toMatchObject({ outcome: "improved", delta: 300, relative: 0.3, tolerance: 100, n: 3, deltas: [300, 250, 350] });
    expect(xp.t).toBeCloseTo(300 / (50 / Math.sqrt(3)), 2);
  });

  test("a mean gain buried in noise is neutral", () => {
    const v = decide(windows([[{}, { xp_per_hour: 2500 }], [{}, { xp_per_hour: 400 }], [{}, { xp_per_hour: 900 }]]), config);
    expect(v.objectives.find((o) => o.objective === "xp_per_hour")!.outcome).toBe("neutral");
    expect(v.verdict).toBe("rolled_back");
  });

  test("lower is better where it should be", () => {
    const v = decide(windows([[{ idle_share: 0.3 }, { idle_share: 0.05 }], [{ idle_share: 0.3 }, { idle_share: 0.0 }]]), config);
    expect(v.objectives.find((o) => o.objective === "idle_share")!.outcome).toBe("improved");
    expect(v.verdict).toBe("promoted");
  });

  test("gold/h is report-only by default (spending on training/repairs does not veto an XP gain) and idle_share tolerates small pauses", () => {
    expect(DEFAULT_CONFIG.objectives.gold_per_hour.report_only).toBe(true);
    const v = decide(
      windows([
        [{}, { xp_per_hour: 1400, gold_per_hour: -10_000, idle_share: 0.18 }],
        [{}, { xp_per_hour: 1450, gold_per_hour: -12_000, idle_share: 0.16 }],
      ]),
      config,
    );
    expect(v.objectives.find((o) => o.objective === "gold_per_hour")!.outcome).toBe("regressed");
    expect(v.objectives.find((o) => o.objective === "idle_share")!.outcome).toBe("neutral");
    expect(v.verdict).toBe("promoted");
    expect(v.reasons).toContainEqual(expect.stringMatching(/^regressed \(reported, not deciding\): gold_per_hour/));
  });

  test("deaths/h is report-only by default: it neither vetoes a gain nor promotes alone", () => {
    expect(DEFAULT_CONFIG.objectives.deaths_per_hour.report_only).toBe(true);
    const counted = (w: WindowRecord[], champ: number, cand: number) => w.map((x) => ({ ...x, deaths: x.arm === "champion" ? champ : cand }));
    const bolder = decide(counted(windows([[{}, { xp_per_hour: 1300 }], [{}, { xp_per_hour: 1300 }]]), 0, 3), config);
    expect(bolder.objectives.find((o) => o.objective === "deaths_per_hour")!.outcome).toBe("regressed");
    expect(bolder.verdict).toBe("promoted");
    const safer = decide(counted(windows([[{}, {}], [{}, {}]]), 3, 0), config);
    expect(safer.objectives.find((o) => o.objective === "deaths_per_hour")!.outcome).toBe("improved");
    expect(safer.verdict).toBe("rolled_back");
    expect(safer.reasons).toContain("no objective improved beyond its tolerance");
  });

  test("a judge.json that tunes deaths/h without saying report_only leaves it report-only; false says so", () => {
    const dir = scratch();
    writeFileSync(join(dir, "judge.json"), JSON.stringify({ objectives: { deaths_per_hour: { abs: 2 } } }));
    expect(loadConfig(dir).objectives.deaths_per_hour).toEqual({ better: "lower", abs: 2, rel: 0, report_only: true });
    writeFileSync(join(dir, "judge.json"), JSON.stringify({ objectives: { deaths_per_hour: { abs: 2, report_only: false } } }));
    expect(loadConfig(dir).objectives.deaths_per_hour.report_only).toBe(false);
  });

  test("xp/h and quests/h lead the objectives", () => {
    expect(Object.keys(DEFAULT_CONFIG.objectives).slice(0, 2)).toEqual(["xp_per_hour", "quests_per_hour"]);
  });

  test("too few valid pairs is inconclusive", () => {
    const w = windows([[{}, { xp_per_hour: 2000 }], [{}, { xp_per_hour: 2000 }]]);
    w[3]!.void = "the client restarted";
    const v = decide(w, config);
    expect(v.verdict).toBe("inconclusive");
    expect(v.reasons[0]).toBe("only 1 valid pair(s) of 2 needed");
  });

  test("judge.json overrides the defaults objective by objective", () => {
    const dir = scratch();
    writeFileSync(join(dir, "judge.json"), JSON.stringify({ window_minutes: 15, objectives: { xp_per_hour: { rel: 0.2 } } }));
    const c = loadConfig(dir);
    expect(c.window_minutes).toBe(15);
    expect(c.pairs).toBe(DEFAULT_CONFIG.pairs);
    expect(c.objectives.xp_per_hour).toEqual({ better: "higher", abs: 0, rel: 0.2 });
    expect(c.objectives.gold_per_hour).toEqual(DEFAULT_CONFIG.objectives.gold_per_hour);
  });
});

describe("isolation", () => {
  test("the judge's folder defaults beside the modules and may not be inside them", () => {
    expect(judgeDir("/home/wp/Agent/scripts")).toBe("/home/wp/Agent/judge");
    expect(judgeDir("/home/wp/Agent/scripts", "/srv/judge")).toBe("/srv/judge");
    expect(() => judgeDir("/home/wp/Agent/scripts", "/home/wp/Agent/scripts/judge")).toThrow(/inside the agent's modules folder/);
    expect(() => judgeDir("/home/wp/Agent/scripts", "/home/wp/Agent/scripts")).toThrow();
  });
});
