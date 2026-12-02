import { describe, expect, test } from "bun:test";
import { mkdirSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  costFromSamples,
  costStart,
  costText,
  decisionRequest,
  fromRecordOnly,
  keptAgainLine,
  lineageOf,
  revisionChain,
  type RuleStep,
  STRONGEST_CASE,
  latestSamplesFile,
  parseRuleLine,
  parseWhen,
  readSamples,
  ruleLine,
  rulesInFolder,
  rulesInModule,
  rulesInNotes,
  StallWatch,
  stallText,
  trialLine,
  waitingLines,
} from "../src/rules.ts";
import { sample, scratch } from "./fixtures.ts";

const HOUR = 3_600_000;

describe("rule lines", () => {
  test("a module header line round-trips its fields", () => {
    const rule = parseRuleLine(
      "-- rule: skip Redridge Mountains | why: 5 deaths in 2 h to Black Dragon Whelps | set: 2026-11-27 16:25 | applies: Redridge | kept: 2026-11-28 08:00 because no gear yet",
      "zone.exclude",
    );
    expect(rule).toEqual({
      rule: "skip Redridge Mountains",
      why: "5 deaths in 2 h to Black Dragon Whelps",
      set: "2026-11-27 16:25",
      setAt: parseWhen("2026-11-27 16:25")!,
      applies: "Redridge",
      kept: { at: "2026-11-28 08:00", because: "no gear yet" },
      where: "zone.exclude",
    });
    expect(parseRuleLine("- rule: keep north of y -1000")).toEqual({ rule: "keep north of y -1000" });
    expect(parseRuleLine("-- zone.exclude: Goals.zones() lists the zones")).toBeUndefined();
    expect(parseRuleLine("rule:   ")).toBeUndefined();
  });

  test("dates parse with or without a time or a zone", () => {
    expect(parseWhen("2026-11-26T14:10Z")).toBe(Date.UTC(2026, 10, 26, 14, 10));
    expect(parseWhen("2026-11-26 14:10 UTC")).toBe(Date.UTC(2026, 10, 26, 14, 10));
    expect(parseWhen("2026-11-26 9:05")).toBe(new Date(2026, 10, 26, 9, 5).getTime());
    expect(parseWhen("2026-11-26")).toBe(new Date(2026, 10, 26).getTime());
    // Full ISO times (what rules.json keeps), with seconds, fractions and offsets.
    expect(parseWhen("2026-11-28T01:22:10.223Z")).toBe(Date.UTC(2026, 10, 28, 1, 22, 10, 223));
    expect(parseWhen("2026-11-25T19:00:00+10:00")).toBe(Date.UTC(2026, 10, 25, 9));
    expect(parseWhen("2026-11-25 19:00 +1000")).toBe(Date.UTC(2026, 10, 25, 9));
    expect(parseWhen("last Tuesday")).toBeUndefined();
    expect(parseWhen("Nov 25")).toBeUndefined();
    expect(parseWhen(undefined)).toBeUndefined();
  });

  test("set: is when the rule was made; recorded: when it was written", () => {
    const both = parseRuleLine("rule: no walk south of y -1000 | why: 2 deaths (Nov 25) | set: 2026-11-25 19:00Z | recorded: 2026-11-28 01:22Z")!;
    expect(both).toMatchObject({ set: "2026-11-25 19:00Z", recorded: "2026-11-28 01:22Z", recordedAt: Date.UTC(2026, 10, 28, 1, 22) });
    expect(costStart(both)).toBe(Date.UTC(2026, 10, 25, 19));
    expect(fromRecordOnly(both)).toBe(false);
    const recorded = parseRuleLine("rule: x | recorded: 2026-11-28 01:22Z")!;
    expect(costStart(recorded)).toBe(Date.UTC(2026, 10, 28, 1, 22));
    expect(fromRecordOnly(recorded)).toBe(true);
    expect(costStart({ rule: "x" })).toBeUndefined();
    // A `recorded:` field marks a module header line as the agent's own, as `why:` and `set:` do.
    expect(rulesInModule("-- rule: skip Redridge | recorded: 2026-11-28\n", "zone.exclude")).toHaveLength(1);
  });

  test("only the header comment of a module is read; notes are read throughout", () => {
    // A module describing its own logic as "Rule: condition -> action" is not a self-imposed rule.
    const source =
      "-- mob.avoid: refuses families that kill us\n-- Rule: out of combat, hp < 90% -> Professions.bandage('player').\n-- rule: no pulls on Rockjaw | why: 7 deaths | set: 2026-11-25\nlocal M = {}\n-- rule: not a header line | why: x\nreturn M\n";
    expect(rulesInModule(source, "mob.avoid").map((r) => r.rule)).toEqual(["no pulls on Rockjaw"]);
    const notes = "# Rules\n- rule: no Deeprun Tram at night | why: lag | set: 2026-11-20\nsome text\nrule: stay in Westfall | set: 2026-11-26\n";
    expect(rulesInNotes(notes, "notes/rules.md").map((r) => [r.rule, r.where])).toEqual([
      ["no Deeprun Tram at night", "notes/rules.md"],
      ["stay in Westfall", "notes/rules.md"],
    ]);
  });

  test("a modules folder is walked into dotted module names", () => {
    const dir = scratch();
    mkdirSync(join(dir, "zone"), { recursive: true });
    writeFileSync(join(dir, "zone", "exclude.lua"), "-- rule: skip Redridge | set: 2026-11-27\nreturn {}\n");
    writeFileSync(join(dir, "autoexec.lua"), "require('zone.exclude')\n");
    expect(rulesInFolder(dir).map((r) => [r.where, r.rule])).toEqual([["zone.exclude", "skip Redridge"]]);
    expect(rulesInFolder(join(dir, "missing"))).toEqual([]);
    rmSync(dir, { recursive: true });
  });
});

describe("cost", () => {
  test("the cost since a rule was set comes from the scorecard's samples", () => {
    const t0 = Date.UTC(2026, 10, 27, 12);
    const samples = [
      sample(t0 - HOUR, { xp: 0 }),
      sample(t0, { xp: 500 }),
      // Under the rule: an hour and a half, grey mobs, nothing gained.
      ...[1, 2, 3].map((i) => sample(t0 + (i * HOUR) / 2, { xp: 500 })),
    ];
    const cost = costFromSamples(samples, t0, 3 * HOUR)!;
    expect(cost).toEqual({ hours: 1.5, xp: 0, quests: 0, deaths: 0, places: 0 });
    expect(costText(cost)).toBe("0 XP over 1.5 h, 0 quests, 0 deaths, 0 new places");
    expect(costFromSamples(samples, t0 + 10 * HOUR, 3 * HOUR)).toBeUndefined();
  });

  test("the cost window starts when the rule was made, not when it was recorded", () => {
    const made = Date.UTC(2026, 10, 25, 19);
    // Five hours under the rule before it was written down, one after: all 0 XP.
    const samples = [sample(made - HOUR, { xp: 0 }), ...[0, 1, 2, 3, 4, 5, 6].map((i) => sample(made + i * HOUR, { xp: 500 }))];
    const rule = parseRuleLine(`rule: x | set: 2026-11-25 19:00Z | recorded: 2026-11-26 00:00Z`)!;
    expect(costFromSamples(samples, costStart(rule)!, 2 * HOUR)).toMatchObject({ hours: 6, xp: 0 });
    expect(costFromSamples(samples, rule.recordedAt!, 2 * HOUR)).toMatchObject({ hours: 1, xp: 0 });
  });

  test("a rule's line: what, when, why, where, and what it cost since", () => {
    const rule = parseRuleLine("rule: no walk south of y -1000 | why: 2 deaths on the Rockjaw road | set: 2026-11-26 14:10Z", "MEMORY.md")!;
    expect(ruleLine(rule, { hours: 9, xp: 0, quests: 0, deaths: 0 })).toBe(
      'rule "no walk south of y -1000" (set 2026-11-26 14:10Z; why: 2 deaths on the Rockjaw road; in MEMORY.md) · since: 0 XP over 9.0 h, 0 quests, 0 deaths',
    );
    expect(ruleLine({ rule: "x" }, undefined)).toBe('rule "x" · since: not known (no set date)');
    // Known only from its record: the line says the cost counts from there.
    const recorded = { rule: "no walk south of y -1000", recorded: "2026-11-28 01:22Z", recordedAt: 1 };
    expect(ruleLine(recorded, { hours: 6.6, xp: 0, quests: 0, deaths: 0 })).toBe(
      'rule "no walk south of y -1000" (recorded 2026-11-28 01:22Z) · since recorded: 0 XP over 6.6 h, 0 quests, 0 deaths',
    );
    expect(ruleLine(recorded, undefined)).toBe('rule "no walk south of y -1000" (recorded 2026-11-28 01:22Z) · since recorded: no measurements');
    // With when it was made, that is what is shown and counted from.
    expect(ruleLine({ ...recorded, set: "2026-11-25 19:00Z", setAt: 0 }, { hours: 61, xp: 0, quests: 0, deaths: 0 })).toBe(
      'rule "no walk south of y -1000" (set 2026-11-25 19:00Z) · since: 0 XP over 61.0 h, 0 quests, 0 deaths',
    );
    expect(ruleLine({ ...rule, id: "2", kept: { at: "11-28", because: "the road kills" } }, undefined)).toContain(
      '#2 rule "no walk south of y -1000"',
    );
    expect(ruleLine({ ...rule, kept: { because: "the road kills" } }, { hours: 0.5, xp: 1200, quests: 1, deaths: 1 })).toEndWith(
      "since: 1,200 XP over 30 min, 1 quest, 1 death · kept because the road kills",
    );
  });

  test("the samples file of the character sampled last", () => {
    const dir = scratch();
    for (const [name, age] of [["Beta-Old", 1000], ["Beta-New", 0]] as const) {
      mkdirSync(join(dir, "characters", name), { recursive: true });
      const path = join(dir, "characters", name, "samples.jsonl");
      writeFileSync(path, `${JSON.stringify(sample(1))}\nnot json\n`);
      const at = new Date(Date.now() - age * 1000);
      utimesSync(path, at, at);
    }
    const path = latestSamplesFile(dir)!;
    expect(path).toEndWith(join("Beta-New", "samples.jsonl"));
    expect(readSamples(path)).toHaveLength(1);
    expect(latestSamplesFile(join(dir, "none"))).toBeUndefined();
    rmSync(dir, { recursive: true });
  });
});

describe("stalls", () => {
  test("experience flat for three counted windows is a stall; any experience resets it", () => {
    const watch = new StallWatch();
    expect(watch.add({ minutes: 30, xp: 0, quests: 0 })).toBeUndefined();
    expect(watch.add({ minutes: 30, xp: 0, quests: 0 })).toBeUndefined();
    // A short window (a death's review) adds its minutes but is not a window of its own.
    expect(watch.add({ minutes: 5, xp: 0, quests: 0 })).toBeUndefined();
    // A window out of the world neither counts nor resets.
    expect(watch.add({ minutes: 30, xp: 0, quests: 0, counted: false })).toBeUndefined();
    const stall = watch.add({ minutes: 30, xp: 0, quests: 0 })!;
    expect(stall).toEqual({ xpWindows: 3, xpMinutes: 95, questMinutes: 95, xp: true, quests: false });
    expect(stallText(stall)).toBe("STALL: no experience in your last 3 reviews (1.6 h).");
    expect(watch.add({ minutes: 30, xp: 40, quests: 0 })).toBeUndefined();
  });

  test("no quest for the quest span is a stall of its own, while experience comes in", () => {
    const watch = new StallWatch({ questHours: 2 });
    for (let i = 0; i < 3; i++) expect(watch.add({ minutes: 30, xp: 900, quests: 0 })).toBeUndefined();
    const stall = watch.add({ minutes: 30, xp: 900, quests: 0 })!;
    expect(stall.quests).toBe(true);
    expect(stall.xp).toBe(false);
    expect(stallText(stall, "check-ins")).toBe("STALL: no quest handed in for 2.0 h.");
    expect(watch.add({ minutes: 30, xp: 900, quests: 1 })).toBeUndefined();
  });

  test("thresholds are configurable, and 0 turns one off", () => {
    const watch = new StallWatch({ xpWindows: 0, questHours: 0 });
    for (let i = 0; i < 20; i++) expect(watch.add({ minutes: 60, xp: 0, quests: 0 })).toBeUndefined();
    const quick = new StallWatch({ xpWindows: 1 });
    expect(quick.add({ minutes: 15, xp: 0, quests: 3 })?.xp).toBe(true);
  });

  test("the decision request names the stall, asks for a change or a reasoned keep, and suggests no change", () => {
    const stall = { xpWindows: 18, xpMinutes: 540, questMinutes: 540, xp: true, quests: true };
    const text = decisionRequest(stall, "rule_keep(id, because)", 1);
    expect(text).toStartWith("STALL: no experience in your last 18 reviews (9.0 h); no quest handed in for 9.0 h.");
    expect(text).toContain("revise or drop one of your own rules");
    expect(text).toContain("rule_keep(id, because)");
    expect(text).toContain('"No change" without a reason is not an answer.');
    expect(decisionRequest(stall, "x", 0)).not.toContain("your own rules");
  });
});

describe("lineage and keep history", () => {
  const H = 3_600_000;
  const T = Date.UTC(2026, 10, 28, 1, 22);
  const at = (ms: number) => `${new Date(ms).toISOString().slice(0, 16).replace("T", " ")}Z`;
  const step = (id: number, hours: number, extra: Partial<RuleStep> = {}): RuleStep => ({
    id: String(id),
    recorded: at(T + hours * H),
    recordedAt: T + hours * H,
    ...extra,
  });

  test("a revised rule's cost and age count from the first rule of its chain", () => {
    const steps = [step(1, 0), step(2, 7, { replaces: "1" }), step(3, 8), step(4, 30, { replaces: "2" })];
    const chain = revisionChain(steps, "4");
    expect(chain.map((s) => s.id)).toEqual(["1", "2", "4"]);
    const rule = { id: "4", rule: "no walk south of y -1000", recorded: at(T + 30 * H), recordedAt: T + 30 * H, ...lineageOf(chain) };
    expect(rule.lineage).toEqual({ rootId: "1", first: "2026-11-28 01:22Z", firstAt: T, revisedAt: [T + 7 * H, T + 30 * H] });
    expect(costStart(rule)).toBe(T);
    expect(fromRecordOnly(rule)).toBe(false);
    expect(ruleLine(rule, { hours: 36.1, xp: 0, quests: 0, deaths: 0 })).toBe(
      '#4 rule "no walk south of y -1000" (first set 2026-11-28 01:22Z as #1, revised 2 times) · since first set: 0 XP over 36.1 h, 0 quests, 0 deaths',
    );
    // A rule that revised nothing has no lineage, and counts from its own record.
    expect(lineageOf(revisionChain(steps, "3")).lineage).toBeUndefined();
    expect(revisionChain(steps, "9")).toEqual([]);
  });

  test("a since the agent gave wins where it is earlier than the first rule; later ones do not", () => {
    const early = [step(1, 0), step(2, 5, { replaces: "1", set: "2026-11-25 19:00Z", setAt: T - 54 * H })];
    expect(lineageOf(revisionChain(early, "2")).lineage).toMatchObject({ first: "2026-11-25 19:00Z", firstAt: T - 54 * H });
    const late = [step(1, 0), step(2, 5, { replaces: "1", set: "2026-11-30", setAt: T + 40 * H })];
    expect(lineageOf(revisionChain(late, "2")).lineage).toMatchObject({ first: "2026-11-28 01:22Z", firstAt: T });
  });

  test("a rule dropped for good ends its chain: one set again without replaces starts its own", () => {
    const steps = [step(1, 0), step(2, 2, { replaces: "1" }), step(3, 6)];
    expect(revisionChain(steps, "3").map((s) => s.id)).toEqual(["3"]);
    // A loop in the records does not hang.
    expect(revisionChain([step(1, 0, { replaces: "2" }), step(2, 1, { replaces: "1" })], "2").map((s) => s.id)).toEqual(["1", "2"]);
  });

  test("keeps are counted across the chain, and only those inside the stall count as kept again", () => {
    const keep = (hours: number, because: string, dropIf?: string) => ({ at: at(T + hours * H), atMs: T + hours * H, because, ...(dropIf ? { dropIf } : {}) });
    const steps = [
      step(1, 0, { keeps: [keep(1, "old reason")] }),
      step(2, 10, { replaces: "1", keeps: [keep(11, "first in the stall"), keep(12, "the road still kills", "I reach level 16")] }),
    ];
    const rule = { id: "2", rule: "no walk south of y -1000", ...lineageOf(revisionChain(steps, "2")) };
    expect(rule.keeps?.map((k) => k.because)).toEqual(["old reason", "first in the stall", "the road still kills"]);
    expect(ruleLine(rule, undefined)).toEndWith("· kept 3 times, last 2026-11-28 13:22Z because the road still kills (drop if: I reach level 16)");
    // The stall began at hour 9: the revision at 10 and the keeps at 11 and 12 fall inside it.
    expect(keptAgainLine(rule, T + 9 * H, T + 13 * H)).toBe(
      '- #2 "no walk south of y -1000": kept 2 times and rewritten 1 time during this stall, over 3.0 h. Your last reasons: "first in the stall" (2026-11-28 12:22Z); "the road still kills" (2026-11-28 13:22Z). You said you would drop it if: "I reach level 16". Is that true now?',
    );
    // Once in the stall is not "again and again".
    expect(keptAgainLine(rule, T + 11.5 * H, T + 13 * H)).toBeUndefined();
  });

  test("a stall knows when it began from the windows' times", () => {
    const watch = new StallWatch({ xpWindows: 2 });
    expect(watch.add({ minutes: 30, xp: 100, quests: 0, at: T })).toBeUndefined();
    watch.add({ minutes: 30, xp: 0, quests: 0, at: T + 0.5 * H });
    expect(watch.add({ minutes: 30, xp: 0, quests: 0, at: T + H })?.since).toBe(T);
    // Without times, no start.
    const bare = new StallWatch({ xpWindows: 1 });
    expect(bare.add({ minutes: 30, xp: 0, quests: 0 })?.since).toBeUndefined();
  });

  test("the decision asks for the strongest case against a rule kept again and again, only with history", () => {
    const stall = { xpWindows: 6, xpMinutes: 180, questMinutes: 180, xp: true, quests: false, since: T };
    const keeps = [1, 2].map((h) => ({ at: at(T + h * H), atMs: T + h * H, because: `reason ${h}` }));
    const rule = { id: "5", rule: "skip the ledge", keeps };
    const plain = decisionRequest(stall, "rule_keep(id, because, drop_if)", 1);
    expect(plain).toContain("the expected answer is one concrete change");
    expect(plain).toContain("If your own rules are the cause, changing them is the concrete change");
    expect(plain).toContain("Keeping things as they are is the exception, and it takes an argument: rule_keep(id, because, drop_if).");
    expect(plain).not.toContain(STRONGEST_CASE);
    const text = decisionRequest(stall, "rule_keep(id, because, drop_if)", 1, "reviews", { rules: [rule], now: T + 3 * H, lastSaid: "keep: because I will try the north road next review" });
    expect(text).toContain("Rules you have kept or rewritten again and again since this stall began (2026-11-28 01:22Z):");
    expect(text).toContain('- #5 "skip the ledge": kept 2 times during this stall, over 2.0 h. Your last reasons: "reason 1"');
    expect(text).toContain(STRONGEST_CASE);
    expect(text).toContain('Last stall review you said: "keep: because I will try the north road next review".');
    // History with nothing kept again: the reframed wording alone.
    expect(decisionRequest(stall, "x", 1, "reviews", { rules: [{ rule: "y" }], now: T })).toBe(decisionRequest(stall, "x", 1));
  });
});

test("a trial under way reads as one line, with its numbers once a window is scored; holds come apart from trials", () => {
  const T = Date.UTC(2026, 10, 27, 12);
  const arm = { windows: 0, xpPerHour: null, deaths: 0 };
  const t = { trial: 3, module: "move.hop", started: T, windows: 0, validPairs: 0, pairsNeeded: 3, arms: { champion: arm, candidate: arm } };
  expect(trialLine(t, T + 15 * 60_000)).toBe("trial 3 on move.hop: running 15 min, 0 windows scored, 0 of 3 valid pairs; no window scored yet.");
  const w = waitingLines([t], T + 15 * 60_000, { reason: "after a death" });
  expect(w.trials).toHaveLength(1);
  expect(w.holds).toEqual(['the goal runner is on hold "after a death".']);
  expect(waitingLines([], T)).toEqual({ trials: [], holds: [] });
});
