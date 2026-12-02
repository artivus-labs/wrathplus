// Every adapter input replaced, truncated or removed: re-reading identical records never changes a
// total, and dropping a file takes exactly its own share out.

import { expect, test } from "bun:test";
import { readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { ExampleAdapter } from "../example.ts";
import { OmpAdapter } from "../omp.ts";
import { exampleNotes, iso, jsonl, ompState } from "./fixtures.ts";

const HOUR = 3_600_000;
const now = Date.now();

/** The same bytes under a new inode, as an editor's save or a log rotation writes them. */
function replace(path: string, text = readFileSync(path, "utf8")): void {
  writeFileSync(`${path}.new`, text);
  renameSync(`${path}.new`, path);
}

function omp() {
  const o = ompState();
  o.log(now - 2 * HOUR, "omp ready: session s1 (0 messages), model m/x");
  o.log(now - 2 * HOUR + 1, "says: Off to the hill.");
  o.log(now - 2 * HOUR + 2, "event PLAYER_DEAD (urgent)");
  o.log(now - 2 * HOUR + 3, "turn ended: completed (3 s)");
  o.call(now - 2 * HOUR + 4, "s1", 2);
  const a = new OmpAdapter("AGENTO", OmpAdapter.pathsIn(o.state));
  a.poll();
  return { o, a, log: join(o.state, "launcher.log"), usage: join(o.state, "usage.jsonl") };
}

const numbers = (a: OmpAdapter | ExampleAdapter) => {
  const m = a.metrics(new Date(now));
  return { spend: m.spend, turns: m.turns, deaths: m.deaths, quests: m.quests, xp: m.xpPerHour, events: a.events.map((e) => `${e.kind}:${e.text}`) };
};

test("OMP: usage.jsonl replaced with the same records spends nothing more; truncated, it spends nothing", () => {
  const { a, usage } = omp();
  const before = numbers(a);
  expect(before.spend).toEqual({ session: 2, lifetime: 2, today: expect.any(Number) });
  replace(usage);
  a.poll();
  expect(numbers(a)).toEqual(before);
  writeFileSync(usage, "");
  a.poll();
  expect(numbers(a).spend).toMatchObject({ session: 0, lifetime: 0, today: 0 });
  replace(usage, `${JSON.stringify({ ts: iso(now - 2 * HOUR + 4), kind: "assistant", session: "s1", cost: 2 })}\n`);
  a.poll();
  expect(numbers(a)).toEqual(before);
  rmSync(usage);
  a.poll();
  expect(numbers(a).spend.lifetime).toBe(0);
});

test("OMP: the launcher log replaced with the same lines counts no turn or death twice, and keeps one copy of each line", () => {
  const { a, log } = omp();
  const before = numbers(a);
  const epoch = a.epoch;
  expect(before).toMatchObject({ turns: 1, deaths: 1 });
  replace(log);
  a.poll();
  expect(numbers(a)).toEqual(before);
  expect(a.epoch).toBeGreaterThan(epoch);
  // Rewritten in place, same inode, different first line: also a new generation.
  writeFileSync(log, readFileSync(log, "utf8").replace("Off to the hill.", "Off to the farm."));
  a.poll();
  expect(numbers(a).events.filter((e) => e.startsWith("planner:"))).toEqual(["planner:Off to the farm."]);
  expect(numbers(a)).toMatchObject({ turns: 1, deaths: 1 });
  writeFileSync(log, "");
  a.poll();
  expect(numbers(a)).toMatchObject({ turns: 0, deaths: 0, events: [] });
  // The same bytes written again in place (same inode, same size): nothing new, nothing doubled.
  const o2 = omp();
  writeFileSync(o2.log, readFileSync(o2.log, "utf8"));
  o2.a.poll();
  expect(numbers(o2.a)).toEqual(numbers(omp().a));
});

function example() {
  const { notes, record } = exampleNotes();
  record("a.jsonl", "sa", now - 30 * HOUR, "turn end", "[done after 1 turns, $1.00 equivalent]");
  record("b.jsonl", "sb", now - HOUR, "planner", "Hunting.");
  record("b.jsonl", "sb", now - HOUR + 1, "events", "Game events:\n- You died.\n- A quest turn-in window is open.");
  record("b.jsonl", "sb", now - HOUR + 2, "turn end", "[done after 2 turns, $0.40 equivalent]");
  const a = new ExampleAdapter("AGENTE", notes);
  a.poll();
  return { a, notes, sessions: join(notes, "sessions") };
}

test("example: a session file replaced with the same records changes no spend, death or turn; removed, it takes its share", () => {
  const { a, sessions } = example();
  const before = numbers(a);
  expect(before).toMatchObject({ turns: 1, deaths: 1, quests: 1, spend: { session: 0.4, lifetime: 1.4 } });
  replace(join(sessions, "b.jsonl"));
  replace(join(sessions, "a.jsonl"));
  a.poll();
  expect(numbers(a).spend).toEqual(before.spend);
  expect(numbers(a)).toMatchObject({ turns: 1, deaths: 1, quests: 1 });
  expect(numbers(a).events.sort()).toEqual([...before.events].sort());
  writeFileSync(join(sessions, "b.jsonl"), "");
  a.poll();
  // The newest session is the one left; b's events and spend are gone.
  expect(numbers(a)).toMatchObject({ turns: 1, spend: { session: 1, lifetime: 1 }, events: ["turn:done after 1 turns, $1.00 equivalent"] });
  rmSync(join(sessions, "b.jsonl"));
  rmSync(join(sessions, "a.jsonl"));
  a.poll();
  expect(numbers(a)).toMatchObject({ spend: { session: null, lifetime: null }, events: [] });
});

test("example: reflections replaced with the same windows read the same; truncated, the numbers fall back to the log", () => {
  const { a, notes } = example();
  const path = join(notes, "reflections.jsonl");
  jsonl(path, [{ at: iso(now - HOUR + 5), score: { session_xp_per_hour: 300, session_deaths: 1, session_quests_done: 1 } }]);
  a.poll();
  const before = numbers(a);
  expect(before).toMatchObject({ xp: 300, deaths: 1, quests: 1 });
  expect(a.notes().scores).toHaveLength(1);
  replace(path);
  a.poll();
  expect(numbers(a)).toEqual(before);
  expect(a.notes().scores).toHaveLength(1);
  writeFileSync(path, "");
  a.poll();
  expect(a.notes().scores).toHaveLength(0);
  expect(a.metrics().measuredBy).toBe("log");
});
