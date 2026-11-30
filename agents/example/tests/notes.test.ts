import { expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Notes, notesServer, sharedRule } from "../src/notes.ts";
import { connect } from "./mcp.ts";

const scratch = () => mkdtempSync(join(tmpdir(), "wp-notes-"));

test("memory and to-dos persist in the agent's folder", () => {
  const home = scratch();
  const notes = new Notes(home);
  expect(notes.memory()).toBe("");
  notes.appendMemory("Kobold Vermin are at the camp north-east of the abbey.");
  notes.appendMemory("UnitReaction-style values come back as strings.");
  expect(new Notes(home).memory()).toBe(
    "Kobold Vermin are at the camp north-east of the abbey.\nUnitReaction-style values come back as strings.\n",
  );
  expect(notes.writeMemory("x".repeat(30_000))).toContain("Not saved");
  notes.writeTodos([
    { text: "Hand in A Threat Within", status: "done" },
    { text: "Kill 8 kobolds", status: "in_progress", note: "3/8" },
  ]);
  expect(new Notes(home).todos().map((t) => [t.id, t.status])).toEqual([
    [1, "done"],
    [2, "in_progress"],
  ]);
  rmSync(home, { recursive: true });
});

test("sessions are logged and searchable, and the next session is briefed from the last", () => {
  const home = scratch();
  const first = new Notes(home);
  first.begin("11111111-aaaa");
  first.record("planner", "Walking to Marshal McBride at -8902, -162.");
  first.record("result", "Quest log: Kobold Camp Cleanup 8/8");
  expect(first.search("mcbride")).toContain("Marshal McBride at -8902");
  expect(first.search("no such words")).toContain("No matches");
  const second = new Notes(home);
  second.writeTodos([{ text: "Find the next quest", status: "pending" }]);
  const briefing = second.briefing();
  expect(briefing).toContain("MEMORY.md is empty");
  expect(briefing).toContain("1. [pending] Find the next quest");
  expect(briefing).toContain("Kobold Camp Cleanup 8/8");
  // Once the second session logs, the briefing still shows the first one as "last".
  Bun.sleepSync(5);
  second.begin("22222222-bbbb");
  second.record("planner", "New session.");
  expect(second.lastSession()).toContain("Walking to Marshal McBride");
  rmSync(home, { recursive: true });
});

test("rules the agent sets itself round-trip with why, when and what carries them out", async () => {
  const home = scratch();
  const notes = new Notes(home);
  const set = new Date("2026-11-26T14:10:00Z");
  const first = notes.setRule(
    { rule: "no walk south of y -1000", why: "2 deaths on the Rockjaw road", enforced_by: "paladin.zonehold (zone_fit forced ok)" },
    set,
  );
  expect(typeof first === "object" && first.id).toBe(1);
  expect(new Notes(home).rules()).toEqual([
    { id: 1, rule: "no walk south of y -1000", why: "2 deaths on the Rockjaw road", set_at: set.toISOString(), enforced_by: "paladin.zonehold (zone_fit forced ok)" },
  ]);
  expect(sharedRule(notes.rules()[0]!)).toEqual({
    id: "1",
    rule: "no walk south of y -1000",
    why: "2 deaths on the Rockjaw road",
    // No `since`: its cost counts from the record, and says so.
    recorded: "2026-11-26 14:10Z",
    recordedAt: set.getTime(),
    where: "paladin.zonehold (zone_fit forced ok)",
  });
  expect(notes.keepRule(1, "Rockjaw still kills at level 14", new Date("2026-11-28T08:00:00Z"))).toContain("Kept rule #1");
  expect(sharedRule(notes.rules()[0]!).keeps).toEqual([
    { at: "2026-11-28 08:00Z", atMs: Date.UTC(2026, 10, 28, 8), because: "Rockjaw still kills at level 14" },
  ]);
  expect(notes.keepRule(9, "x")).toContain("No rule #9");
  // A revision drops the old rule and records the new one; a drop keeps the history.
  const revised = notes.setRule({ rule: "no walk south of y -1300", why: "the deaths were at y -1150", replaces: 1 });
  expect(typeof revised === "object" && revised.replaces).toBe(1);
  expect(notes.rules().map((r) => r.id)).toEqual([2]);
  expect(notes.setRule({ rule: "x", why: "y", replaces: 1 })).toContain("No rule #1 in force");
  expect(notes.dropRule(2, "Loch Modan reached by the tram")).toBe("Dropped rule #2: no walk south of y -1300.");
  expect(notes.rules()).toEqual([]);
  expect(notes.ruleRecords().map((r) => [r.id, r.dropped?.why])).toEqual([
    [1, "revised as: no walk south of y -1300"],
    [2, "Loch Modan reached by the tram"],
  ]);
  expect(notes.describeRules()).toBe("No rules recorded.");
  // Through the planner's tools, and in the briefing.
  const call = await connect(notesServer(notes));
  expect((await call("rule_set", { rule: "skip Rockjaw quests", why: "objectives in the camp", enforced_by: "paladin.skipquest" })).text).toBe(
    "Rule #3 recorded: skip Rockjaw quests.",
  );
  expect((await call("rules")).text).toMatch(/^#3 skip Rockjaw quests \(recorded .*Z; why: objectives in the camp; in paladin.skipquest\)$/);
  expect((await call("rule_keep", { id: 3, because: "still lethal" })).text).toContain("Kept rule #3");
  expect(notes.briefing()).toContain("Rules you set yourself");
  expect((await call("rule_drop", { id: 3, why: "done" })).text).toBe("Dropped rule #3: skip Rockjaw quests. Undo what carries it out too: paladin.skipquest.");
  rmSync(home, { recursive: true });
});

test("a rule made before it was recorded keeps when it was made (since), apart from the record", async () => {
  const home = scratch();
  const notes = new Notes(home);
  const recorded = new Date("2026-11-28T01:22:10.223Z");
  // Bad dates and future dates are refused, and nothing is written.
  expect(notes.setRule({ rule: "x", why: "y", since: "Nov 25" }, recorded)).toContain('since "Nov 25" is not a date');
  expect(notes.setRule({ rule: "x", why: "y", since: "2026-12-01" }, recorded)).toContain("is in the future");
  expect(notes.ruleRecords()).toEqual([]);
  const r = notes.setRule({ rule: "no walk south of y -1000", why: "2 deaths at Rockjaw (Nov 25)", since: " 2026-11-25T19:00Z " }, recorded);
  expect(r).toEqual({ id: 1, rule: "no walk south of y -1000", why: "2 deaths at Rockjaw (Nov 25)", set_at: recorded.toISOString(), since: "2026-11-25T19:00Z" });
  expect(sharedRule(notes.rules()[0]!)).toEqual({
    id: "1",
    rule: "no walk south of y -1000",
    why: "2 deaths at Rockjaw (Nov 25)",
    set: "2026-11-25T19:00Z",
    setAt: Date.UTC(2026, 10, 25, 19),
    recorded: "2026-11-28 01:22Z",
    recordedAt: recorded.getTime(),
  });
  expect(notes.describeRules()).toBe("#1 no walk south of y -1000 (set 2026-11-25T19:00Z; recorded 2026-11-28 01:22Z; why: 2 deaths at Rockjaw (Nov 25))");
  // An older record (no since) still reads, its cost from the record.
  writeFileSync(
    join(home, "rules.json"),
    JSON.stringify([{ id: 1, rule: "old", why: "w", set_at: "2026-11-27T12:00:00.000Z" }]),
  );
  expect(sharedRule(new Notes(home).rules()[0]!)).toMatchObject({ recordedAt: Date.UTC(2026, 10, 27, 12) });
  expect(sharedRule(new Notes(home).rules()[0]!).setAt).toBeUndefined();
  // Through the tool, local date and time.
  const call = await connect(notesServer(notes));
  expect((await call("rule_set", { rule: "skip Redridge", why: "whelps", since: "2026-11-27 16:25", replaces: 1 })).text).toBe(
    "Rule #2 recorded: skip Redridge (made 2026-11-27 16:25).",
  );
  expect(sharedRule(notes.rules()[0]!).setAt).toBe(new Date(2026, 10, 27, 16, 25).getTime());
  rmSync(home, { recursive: true });
});

test("keeps are a history: each rule_keep appends, with what would make the agent drop the rule, and a revision carries them", async () => {
  const home = scratch();
  const notes = new Notes(home);
  notes.setRule({ rule: "no walk south of y -1000", why: "2 deaths on the road" }, new Date("2026-11-28T01:22:00Z"));
  expect(notes.keepRule(1, "the road kills", new Date("2026-11-28T02:00:00Z"))).toBe(
    "Kept rule #1: no walk south of y -1000 (because the road kills). Kept once so far, revisions included.",
  );
  expect(notes.keepRule(1, "still level 14", new Date("2026-11-28T02:30:00Z"), " I reach level 16 ")).toContain("Kept 2 times so far");
  expect(notes.rules()[0]!.keeps).toEqual([
    { at: "2026-11-28T02:00:00.000Z", because: "the road kills" },
    { at: "2026-11-28T02:30:00.000Z", because: "still level 14", drop_if: "I reach level 16" },
  ]);
  // A revision is a new record; the keeps of the chain are its keeps, and its cost counts from the first.
  notes.setRule({ rule: "no walk south of y -1100", why: "same road", replaces: 1 }, new Date("2026-11-28T05:00:00Z"));
  const call = await connect(notesServer(notes));
  expect((await call("rule_keep", { id: 2, because: "a third reason", drop_if: "a group forms" })).text).toContain("Kept 3 times so far");
  const [shared] = notes.sharedRules();
  expect(shared!.lineage).toEqual({ rootId: "1", first: "2026-11-28 01:22Z", firstAt: Date.UTC(2026, 10, 28, 1, 22), revisedAt: [Date.UTC(2026, 10, 28, 5)] });
  expect(shared!.keeps?.map((k) => [k.because, k.dropIf])).toEqual([
    ["the road kills", undefined],
    ["still level 14", "I reach level 16"],
    ["a third reason", "a group forms"],
  ]);
  expect(notes.describeRules()).toMatch(
    /^#2 no walk south of y -1100 \(first set 2026-11-28 01:22Z as #1, revised once; recorded 2026-11-28 05:00Z; why: same road\) · kept 3 times, last .*Z because a third reason \(drop if: a group forms\)$/,
  );
  // Without every record, a record stands alone.
  expect(sharedRule(notes.rules()[0]!).lineage).toBeUndefined();
  // An older file's single `kept` reads as one keep, and the next keep appends to it.
  writeFileSync(join(home, "rules.json"), JSON.stringify([{ id: 1, rule: "old", why: "w", set_at: "2026-11-27T12:00:00.000Z", kept: { at: "2026-11-27T13:00:00.000Z", because: "legacy" } }]));
  expect(new Notes(home).keepRule(1, "new", new Date("2026-11-27T14:00:00Z"))).toContain("Kept 2 times so far");
  expect(new Notes(home).rules()[0]).toEqual({
    id: 1,
    rule: "old",
    why: "w",
    set_at: "2026-11-27T12:00:00.000Z",
    keeps: [
      { at: "2026-11-27T13:00:00.000Z", because: "legacy" },
      { at: "2026-11-27T14:00:00.000Z", because: "new" },
    ],
  });
  rmSync(home, { recursive: true });
});
