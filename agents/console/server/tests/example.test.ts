import { expect, test } from "bun:test";
import { appendFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { dayOf } from "../events.ts";
import { ExampleAdapter, normalise } from "../example.ts";
import { exampleNotes, iso, jsonl, judgeWith, sample } from "./fixtures.ts";

const HOUR = 3_600_000;
const now = Date.now();
const kinds = (a: ExampleAdapter) => a.events.map((e) => `${e.kind}:${e.text}`);

test("a planner record splits into its thinking, words and tool calls; tool results are left out", () => {
  expect(normalise("planner", "(thinking) Check the vendor first.\nWalking to the vendor.\n→ walk {\"x\":1}")).toEqual([
    { kind: "thinking", text: "Check the vendor first." },
    { kind: "planner", text: "Walking to the vendor." },
    { kind: "tool", text: "walk {\"x\":1}" },
  ]);
  expect(normalise("planner", "Two lines\nof words.")).toEqual([{ kind: "planner", text: "Two lines\nof words." }]);
  expect(normalise("result", "ok (3ms)")).toEqual([]);
  expect(normalise("turn end", "[done after 2 turns, $0.40 equivalent]")).toEqual([{ kind: "turn", text: "done after 2 turns, $0.40 equivalent" }]);
});

test("game events are one per line, deaths, levels and quests told apart; status tails are dropped", () => {
  const text = "Game events:\n- You died.\n- You reached level 6. New class skills may be waiting.\n- A quest turn-in window is open.\n- Rested: health is full.\n\n[Now: level 6, health 10/90]";
  expect(normalise("events", text).map((e) => e.kind)).toEqual(["death", "level", "quest", "event"]);
  expect(normalise("wake-up", "Wake-up you asked for (check the walk): 60s passed.\n[with a screenshot]\n\n[Now: level 6]"))
    .toEqual([{ kind: "wake", text: "Wake-up you asked for (check the walk): 60s passed." }]);
  expect(normalise("fast loop", "The goal action failed twice.")[0]).toEqual({ kind: "wake", text: "Fast loop: The goal action failed twice." });
  expect(normalise("compaction", "Compacted.")[0]!.kind).toBe("note");
});

test("sessions are read in order, spend comes from each turn's running cost, and new lines arrive on the next poll", () => {
  const { notes, record } = exampleNotes();
  const old = "2026-01-01T00-00-00-000Z-aaaaaaaa.jsonl";
  const cur = "2026-01-02T00-00-00-000Z-bbbbbbbb.jsonl";
  // An earlier session two days ago that cost $3 in all.
  record(old, "aaaaaaaa-1", now - 48 * HOUR, "goal", "Level up.");
  record(old, "aaaaaaaa-1", now - 48 * HOUR + 1, "turn end", "[done after 4 turns, $1.00 equivalent]");
  record(old, "aaaaaaaa-1", now - 47 * HOUR, "turn end", "[done after 2 turns, $3.00 equivalent]");
  // This session: $0.50, then $1.25 running.
  record(cur, "bbbbbbbb-2", now - 2 * HOUR, "planner", "(thinking) Where now?\nHeading north.\n→ walk {}");
  record(cur, "bbbbbbbb-2", now - 2 * HOUR + 10, "result", "ok");
  record(cur, "bbbbbbbb-2", now - 2 * HOUR + 20, "turn end", "[done after 3 turns, $0.50 equivalent]");
  const a = new ExampleAdapter("AGENTT", notes);
  a.poll();
  expect(kinds(a)).toEqual([
    "note:Goal: Level up.", "turn:done after 4 turns, $1.00 equivalent", "turn:done after 2 turns, $3.00 equivalent",
    "thinking:Where now?", "planner:Heading north.", "tool:walk {}", "turn:done after 3 turns, $0.50 equivalent",
  ]);
  expect(a.events.map((e) => e.seq)).toEqual([1, 2, 3, 4, 5, 6, 7]);
  let m = a.metrics(new Date(now));
  expect(m.session).toEqual({ id: "bbbbbbbb-2", started: iso(now - 2 * HOUR) });
  expect(m.spend).toEqual({ session: 0.5, lifetime: 3.5, today: dayOf(now - 2 * HOUR) === dayOf(now) ? 0.5 : 0 });
  expect(m.turns).toBe(1);
  // The goal last given to a session, its "Your goal:" lead-in dropped.
  expect(a.notes().goal).toEqual({ at: iso(now - 48 * HOUR), text: "Level up." });

  record(cur, "bbbbbbbb-2", now - HOUR, "events", "Game events:\n- You died.");
  record(cur, "bbbbbbbb-2", now - HOUR + 5, "turn end", "[done after 1 turns, $1.25 equivalent]");
  a.poll();
  expect(a.events.at(-2)).toMatchObject({ kind: "death", text: "You died.", seq: 8 });
  m = a.metrics(new Date(now));
  expect(m.spend.session).toBe(1.25);
  expect(m.spend.lifetime).toBe(4.25);
  expect(m.turns).toBe(2);
  // No scorecard, no reflections: deaths and quests come from the log, and XP/h is unknown.
  expect(m).toMatchObject({ xpPerHour: null, deaths: 1, quests: 0, measuredBy: "log" });
});

test("XP/h, deaths and quests come from the scorecard's samples when there are any, else the reflections", () => {
  const { notes, record } = exampleNotes();
  const start = now - HOUR;
  record("s.jsonl", "cccccccc", start, "planner", "Off we go.");
  jsonl(join(notes, "reflections.jsonl"), [
    { at: iso(start - HOUR), score: { session_xp_per_hour: 1, session_deaths: 9, session_quests_done: 9 } },
    { at: iso(start + 30 * 60_000), score: { session_xp_per_hour: 640, session_deaths: 1, session_quests_done: 2, xp_per_hour: 500 } },
  ]);
  const reflected = new ExampleAdapter("AGENTT", notes);
  reflected.poll();
  expect(reflected.metrics()).toMatchObject({ xpPerHour: 640, deaths: 1, quests: 2, measuredBy: "reflections" });
  expect(reflected.notes().scores.at(-1)).toMatchObject({ xp_per_hour: 500 });

  // Samples every 30 s for 30 min: 600 XP, a death, a quest handed in (gone from the log, complete).
  const samples = Array.from({ length: 61 }, (_, i) => sample(start + i * 30_000, {
    xp: i * 10, deaths: i === 20 ? 1 : 0, quests: i < 40 ? { "11": true } : {},
  }));
  const scored = new ExampleAdapter("AGENTT", notes, judgeWith([sample(start - HOUR, { xp: 0 }), ...samples]));
  scored.poll();
  const m = scored.metrics();
  expect(m.measuredBy).toBe("scorecard");
  expect(m.xpPerHour).toBeCloseTo(1200, 5);
  expect(m.deaths).toBe(1);
  expect(m.quests).toBe(1);
});

test("to-dos and rules are read from the notes as they are now", () => {
  const { notes, record } = exampleNotes();
  record("s.jsonl", "dddddddd", now, "planner", "Hello.");
  writeFileSync(join(notes, "todo.json"), JSON.stringify([{ id: 1, text: "Train at level 10", status: "in_progress" }, { id: 2, text: "Learn Cooking" }]));
  writeFileSync(join(notes, "rules.json"), JSON.stringify([
    { id: 1, rule: "Stay out of the caves", why: "two deaths", set_at: "2026-01-01T00:00:00.000Z" },
    { id: 2, rule: "Skip the far camp", why: "elites", set_at: "2026-01-02T00:00:00.000Z", dropped: { at: "x", why: "y" } },
  ]));
  const a = new ExampleAdapter("AGENTT", notes);
  a.poll();
  const n = a.notes();
  expect(n.todos).toEqual([{ text: "Train at level 10", status: "in_progress" }, { text: "Learn Cooking", status: "pending" }]);
  expect(n.rules.map((r) => [r.id, r.dropped])).toEqual([["1", false], ["2", true]]);
  expect(n.rules[0]!.at).toBe("2026-01-01T00:00:00.000Z");
  // A half-written line is skipped until it is whole.
  appendFileSync(join(notes, "sessions", "s.jsonl"), '{"at":"2026-01-01T00:00:00.000Z","kind":"plan');
  a.poll();
  expect(a.events).toHaveLength(1);
  appendFileSync(join(notes, "sessions", "s.jsonl"), 'ner","text":"Done."}\n');
  a.poll();
  expect(a.events.at(-1)?.text).toBe("Done.");
});
