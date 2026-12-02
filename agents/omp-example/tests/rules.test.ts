import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Sample } from "../../mcp/src/scorecard.ts";
import { sample } from "../../mcp/tests/fixtures.ts";
import { openTrials, parseLedger } from "../../mcp/src/judge.ts";
import { EMPTY_QUEST_LOG, OVERRIDES_HEAD } from "../../mcp/src/hygiene.ts";
import { HOLD_OFFS, type Rule, TRIAL_QUESTION } from "../../mcp/src/rules.ts";
import { holdOf, KEEP, lastKeep, NO_RULES, OLDER_THAN_RECORD, readRules, Reviewer } from "../src/rules.ts";
import { wakeMessage } from "../src/wake.ts";

const MIN = 60_000;
const T0 = Date.UTC(2026, 10, 27, 12);

/** Samples every 30 s from `from` for `minutes`, the experience rising by `xp` in all. */
function play(from: number, minutes: number, xp = 0, start = 0): Sample[] {
  const n = minutes * 2;
  return Array.from({ length: n + 1 }, (_, i) => sample(from + i * 30_000, { xp: start + Math.round((xp * i) / n) }));
}

test("rules come from module headers and notes/rules.md, each with what it has cost since it was set", () => {
  const home = mkdtempSync(join(tmpdir(), "wp-omp-rules-"));
  const scripts = join(home, "scripts");
  mkdirSync(join(scripts, "zone"), { recursive: true });
  writeFileSync(
    join(scripts, "zone", "exclude.lua"),
    "-- zone.exclude: drops zones from Goals.zones()\n-- rule: skip Redridge Mountains | why: 5 deaths in 2 h to Black Dragon Whelps | set: 2026-11-27T12:00Z\nlocal M = {}\nreturn M\n",
  );
  mkdirSync(join(home, "work", "notes"), { recursive: true });
  writeFileSync(join(home, "work", "notes", "rules.md"), "# My rules\n- rule: no Deeprun Tram after a death | why: the corpse run\n");
  const rules = readRules(scripts, join(home, "work"));
  expect(rules.map((r) => [r.where, r.rule])).toEqual([
    ["zone.exclude", "skip Redridge Mountains"],
    ["notes/rules.md", "no Deeprun Tram after a death"],
  ]);
  expect(readRules(undefined, join(home, "nowhere"))).toEqual([]);
  const reviewer = new Reviewer({}, T0 + 60 * MIN);
  const review = reviewer.review(play(T0, 90, 0, 500), rules, T0 + 90 * MIN);
  expect(review.rules).toEqual([
    'rule "skip Redridge Mountains" (set 2026-11-27T12:00Z; why: 5 deaths in 2 h to Black Dragon Whelps; in zone.exclude) · since: 0 XP over 1.5 h, 0 quests, 0 deaths, 0 new places',
    'rule "no Deeprun Tram after a death" (why: the corpse run; in notes/rules.md) · since: not known (no set date)',
  ]);
  expect(review.decision).toBeUndefined();
  rmSync(home, { recursive: true });
});

test("three check-ins in a row with no experience ask for a decision; a window out of the world does not count", () => {
  const rule = { rule: "skip Westfall", set: "2026-11-27T12:00Z", setAt: T0 };
  const reviewer = new Reviewer({}, T0);
  let samples = play(T0, 20, 0, 100);
  expect(reviewer.review(samples, [rule], T0 + 20 * MIN).decision).toBeUndefined();
  samples = [...samples, ...play(T0 + 20 * MIN, 20, 0, 100)];
  expect(reviewer.review(samples, [rule], T0 + 40 * MIN).decision).toBeUndefined();
  // Out of the world for this check-in: no samples, so it neither counts nor ends the run.
  expect(reviewer.review(samples, [rule], T0 + 60 * MIN).decision).toBeUndefined();
  samples = [...samples, ...play(T0 + 60 * MIN, 20, 0, 100)];
  const review = reviewer.review(samples, [rule], T0 + 80 * MIN);
  expect(review.decision).toStartWith("STALL: no experience in your last 3 check-ins (1.0 h).");
  expect(review.decision).toContain("revise or drop one of your own rules listed above");
  expect(review.decision).toContain(KEEP);
  expect(review.decision).not.toContain(NO_RULES);
  // Experience ends it.
  samples = [...samples, ...play(T0 + 80 * MIN, 20, 400, 100)];
  expect(reviewer.review(samples, [rule], T0 + 100 * MIN).decision).toBeUndefined();
});

test("a stall with no rules says how to record one; the quest span is its own threshold", () => {
  const reviewer = new Reviewer({ xpWindows: 0, questHours: 0.5 }, T0);
  const samples = play(T0, 40, 2000);
  const review = reviewer.review(samples, [], T0 + 40 * MIN);
  expect(review.decision).toStartWith("STALL: no quest handed in for 40 min.");
  expect(review.decision).toEndWith(NO_RULES);
});

test("the review rides on check-ins and reflections only; a reflection passes it to the reflector", () => {
  const review = { rules: ['rule "skip Redridge" · since: 0 XP over 2.0 h, 0 quests, 0 deaths'], decision: "STALL: no experience in your last 3 check-ins (1.0 h). Decide." };
  const checkin = wakeMessage("checkin", [], "s", 20, [], review);
  expect(checkin).toContain('Rules you set yourself, and what has happened since each was set:\n- rule "skip Redridge"');
  expect(checkin).toContain("\n\nSTALL: no experience");
  expect(checkin).not.toContain("Give the reflector");
  expect(wakeMessage("reflect", [], "s", 20, [], review)).toContain("Give the reflector the rules, the overrides and any stall above in its task.");
  expect(wakeMessage("events", ["You died."], "s", 20, [], review)).not.toContain("Rules you set yourself");
  expect(wakeMessage("checkin", [], "s", 20, [], { rules: [] })).not.toContain("Rules you set yourself");
});

test("a rule line counts from set: (when made), else from recorded:, and a stall says how to give set:", () => {
  // Made at T0, written down an hour later: the cost covers both hours.
  const made = { rule: "skip Westfall", set: "2026-11-27T12:00Z", setAt: T0, recorded: "2026-11-27T13:00Z", recordedAt: T0 + 60 * MIN };
  const only = { rule: "skip Duskwood", recorded: "2026-11-27T13:00Z", recordedAt: T0 + 60 * MIN };
  const reviewer = new Reviewer({ xpWindows: 1 }, T0 + 100 * MIN);
  const review = reviewer.review(play(T0, 120, 0, 100), [made, only], T0 + 120 * MIN);
  expect(review.rules).toEqual([
    'rule "skip Westfall" (set 2026-11-27T12:00Z) · since: 0 XP over 2.0 h, 0 quests, 0 deaths, 0 new places',
    'rule "skip Duskwood" (recorded 2026-11-27T13:00Z) · since recorded: 0 XP over 1.0 h, 0 quests, 0 deaths, 0 new places',
  ]);
  expect(review.note).toBe(OLDER_THAN_RECORD);
  const message = wakeMessage("checkin", [], "s", 20, [], review);
  expect(message).toContain(`since recorded: 0 XP over 1.0 h, 0 quests, 0 deaths, 0 new places\n${OLDER_THAN_RECORD}\n\n${EMPTY_QUEST_LOG}\n\nSTALL:`);
  // No stall: no note; no record-only rule: no note.
  expect(new Reviewer({}, T0 + 100 * MIN).review(play(T0, 120, 0, 100), [only], T0 + 120 * MIN).note).toBeUndefined();
  expect(new Reviewer({ xpWindows: 1 }, T0 + 100 * MIN).review(play(T0, 120, 0, 100), [made], T0 + 120 * MIN).note).toBeUndefined();
});

test("the stall's decision expects a change and asks a keep for an argument; a rule kept during the stall is shown back", () => {
  const before = { rule: "skip Westfall", set: "2026-11-27T11:00Z", setAt: T0 - 60 * MIN, kept: { at: "2026-11-27T11:30Z", because: "the road kills" } };
  const during = { rule: "skip Duskwood", set: "2026-11-27T11:00Z", setAt: T0 - 60 * MIN, kept: { at: "2026-11-27T12:30Z", because: "worgen packs" } };
  const stalled = (rules: Rule[]) => {
    const reviewer = new Reviewer({ xpWindows: 2 }, T0);
    let samples = play(T0, 20, 0, 100);
    reviewer.review(samples, rules, T0 + 20 * MIN);
    samples = [...samples, ...play(T0 + 20 * MIN, 20, 0, 100)];
    return reviewer.review(samples, rules, T0 + 40 * MIN).decision!;
  };
  const decision = stalled([before]);
  expect(decision).toContain("the expected answer is one concrete change that could end the stall: make it now, and name it.");
  expect(decision).toContain("If your own rules are the cause, changing them is the concrete change");
  expect(decision).toContain(`Keeping things as they are is the exception, and it takes an argument: ${KEEP}.`);
  // Kept before this stall began: no history block.
  expect(decision).not.toContain("strongest case");
  // Kept during it (its `kept:` field, the only keep this harness has): shown, and argued against first.
  const again = stalled([before, during]);
  expect(again).toContain('Rules you have kept since this stall began (2026-11-27 12:00Z):\n- "skip Duskwood": kept during this stall. Your last reason: "worgen packs" (2026-11-27T12:30Z).');
  expect(again).toContain("write the strongest case for dropping or loosening it");
  expect(again).not.toContain("skip Westfall");
});

test("a stall lists the trials under way and the runner's hold, and asks whether waiting beats ending the stall", () => {
  const line = (e: object) => JSON.stringify(e);
  const at = (m: number) => new Date(T0 + m * MIN).toISOString();
  const window = (pair: number, arm: string, xp: number, deaths = 0) =>
    line({ kind: "window", at: at(0), trial: 7, pair, arm, start: 0, end: 0, hours: 0.2, deaths, rates: { xp_per_hour: xp }, counts: {} });
  const ledger = parseLedger(
    [
      line({ kind: "proposed", at: at(-200), trial: 6, module: "grind.loop", version: 1, claim: "x" }),
      line({ kind: "started", at: at(-200), trial: 6, module: "grind.loop", champion: 0, candidate: 1, character: "c", config: { pairs: 3 } }),
      line({ kind: "verdict", at: at(-150), trial: 6, module: "grind.loop", champion: 0, candidate: 1, verdict: "rolled_back" }),
      line({ kind: "proposed", at: at(-90), trial: 7, module: "move.hop", version: 2, claim: "hop to the next zone" }),
      line({ kind: "started", at: at(-80), trial: 7, module: "move.hop", champion: 1, candidate: 2, character: "c", config: { pairs: 3 } }),
      window(0, "champion", 700, 1),
      window(0, "candidate", 1150),
      window(1, "candidate", 1100),
      "{torn",
    ].join("\n"),
  );
  const trials = openTrials(ledger);
  expect(trials.map((t) => t.trial)).toEqual([7]);
  const reviewer = new Reviewer({ xpWindows: 1 }, T0);
  const seen = { trials, hold: holdOf({ ok: true, values: [{ reason: "resting after a death", waited: 300, remaining: 900 }] }), lastKeep: lastKeep("# Journal\n- 2026-11-27 11:00 keep: because the hop needs a clean run\n- later: walked\n") };
  const review = reviewer.review(play(T0, 20, 0, 100), [], T0 + 20 * MIN, seen);
  const message = wakeMessage("checkin", [], "Fizz, level 23 mage, Westfall.", 20, [], review);
  expect(message).toContain(
    'What this stall is waiting on:\n- trial 7 on move.hop ("hop to the next zone"): running 1.7 h, 3 windows scored, 1 of 3 valid pairs; so far champion 700 XP/h, 1 death over 1 window; candidate 1,125 XP/h, 0 deaths over 2 windows.\n- the goal runner is on hold "resting after a death", held 5 min, 15 min left.',
  );
  expect(message).toContain(`left.\n${TRIAL_QUESTION}\n${HOLD_OFFS}\n`);
  expect(TRIAL_QUESTION).toContain("A stall outranks an unfinished trial: you may end it early");
  expect(message).toContain('Last stall review you said: "2026-11-27 11:00 keep: because the hop needs a clean run".');
  expect(holdOf({ ok: true, values: [] })).toBeUndefined();
  // A hold and no trial: no trial question; the hold-offs line rides on every stall.
  const held = new Reviewer({ xpWindows: 1 }, T0).review(play(T0, 20, 0, 100), [], T0 + 20 * MIN, { hold: seen.hold }).decision!;
  expect(held).toContain("- the goal runner is on hold");
  expect(held).not.toContain(TRIAL_QUESTION);
  expect(new Reviewer({ xpWindows: 1 }, T0).review(play(T0, 20, 0, 100), [], T0 + 20 * MIN).decision).toContain(HOLD_OFFS);
  // No stall: nothing about trials.
  expect(new Reviewer({}, T0).review(play(T0, 20, 0, 100), [], T0 + 20 * MIN, seen).decision).toBeUndefined();
  if (process.env.SHOW_STALL) console.log(message);
});
test("a review lists the overrides it is given; at a stall an empty quest log is said plainly, a full one is not", () => {
  const overrides = ["quests.gate: replaces global AcceptQuest; no rule line; unchanged for 3.0 d"];
  const quiet = new Reviewer({}, T0).review(play(T0, 20, 400), [], T0 + 20 * MIN, { overrides });
  expect(quiet.overrides).toEqual(overrides);
  expect(quiet.questLog).toBeUndefined();
  const message = wakeMessage("reflect", [], "s", 20, [], quiet);
  expect(message).toContain(`\n\n${OVERRIDES_HEAD}\n- quests.gate: replaces global AcceptQuest`);
  expect(message).toContain("Give the reflector the rules, the overrides and any stall above");
  expect(wakeMessage("events", [], "s", 20, [], quiet)).not.toContain(OVERRIDES_HEAD);
  // Stalled with nothing in the log: said before the stall's decision.
  const empty = new Reviewer({ xpWindows: 1 }, T0).review(play(T0, 20, 0, 100), [], T0 + 20 * MIN);
  expect(empty.questLog).toBe(EMPTY_QUEST_LOG);
  expect(EMPTY_QUEST_LOG).toStartWith("Your quest log is empty: quests are your main progress.");
  expect(wakeMessage("checkin", [], "s", 20, [], empty)).toContain(`${EMPTY_QUEST_LOG}\n\nSTALL:`);
  // Stalled with a quest in the log: nothing said about it.
  const held = play(T0, 20, 0, 100).map((x) => ({ ...x, quests: { "176": false } }));
  expect(new Reviewer({ xpWindows: 1 }, T0).review(held, [], T0 + 20 * MIN).questLog).toBeUndefined();
});
