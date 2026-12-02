// Repeated lines folded into one: a run of identical events written one after another is one line
// with a count, in every view (log pages both ways, the feed), and a run that grows between two
// polls is added to the line already shown rather than shown twice.

import { expect, test } from "bun:test";
import { eventCount, LogFollower, logQuery } from "../../src/lib/logfeed.ts";
import type { LogPage } from "../../src/lib/types.ts";
import { feed, type LogEvent, page } from "../events.ts";
import { HarnessLogs } from "../harness.ts";
import { ompState, temp } from "./fixtures.ts";

const ev = (seq: number, text: string, kind: LogEvent["kind"] = "event"): LogEvent => ({ agent: "A", seq, at: new Date(Date.UTC(2026, 0, 1, 0, 0, seq)).toISOString(), kind, text });
const BLOCKED = "AGENT_TEST_BLOCKED (repeat)";

test("a run of identical events is one line: newest seq and time, its count, and its oldest seq as the next cursor", () => {
  // 1 said, 2-6 blocked, 7 said, 8-9 blocked, 10 a different event.
  const events = [ev(1, "Walking.", "planner"), ...[2, 3, 4, 5, 6].map((s) => ev(s, BLOCKED)), ev(7, "Still walking.", "planner"), ev(8, BLOCKED), ev(9, BLOCKED), ev(10, "OTHER_EVENT")];
  const p = page(events, {});
  expect(p.events.map((l) => [l.seq, l.count ?? 1])).toEqual([[10, 1], [9, 2], [7, 1], [6, 5], [1, 1]]);
  expect(p.events[3]).toMatchObject({ from: 2, first: events[1]!.at, at: events[5]!.at });
  expect(p.matched).toBe(10);
  // Paging back counts lines: two lines, then the rest from the oldest event of the last run.
  const p1 = page(events, { limit: 2 });
  expect(p1.events.map((l) => l.seq)).toEqual([10, 9]);
  expect(p1.before).toBe(8);
  const p2 = page(events, { limit: 2, before: p1.before! });
  expect(p2.events.map((l) => [l.seq, l.count ?? 1])).toEqual([[7, 1], [6, 5]]);
  expect(page(events, { limit: 2, before: p2.before! }).events.map((l) => l.seq)).toEqual([1]);
  // A filter sees the runs whole (a run is all of one kind and text) and never joins across lines
  // it hides: 2-6 and 8-9 stay two lines.
  expect(page(events, { kinds: ["event"] }).events.map((l) => [l.seq, l.count ?? 1])).toEqual([[10, 1], [9, 2], [6, 5]]);
  // Forward from the middle of a run: the rest of it, marked as joining what the reader has.
  const f = page(events, { after: 4 });
  expect(f.events.map((l) => [l.seq, l.count ?? 1, !!l.joins])).toEqual([[10, 1, false], [9, 2, false], [7, 1, false], [6, 2, true]]);
  expect(page(events, { after: 6 }).events.every((l) => !l.joins)).toBe(true);
});

test("the feed folds repeats per agent", () => {
  const a = [ev(1, "Hello.", "planner"), ev(2, "Hello.", "planner"), ev(3, "Hello.", "planner"), ev(4, "Bye.", "planner")];
  expect(feed([a]).map((l) => [l.text, l.count ?? 1])).toEqual([["Bye.", 1], ["Hello.", 3]]);
});

test("the follower adds a run that grew between polls to the line it shows, and keeps the count right", async () => {
  const o = ompState();
  const t0 = Date.now() - 3_600_000;
  let n = 0;
  const line = (body: string) => o.log(t0 + n++ * 10, body);
  line("says: Heading out.");
  for (let i = 0; i < 40; i++) line(`event ${BLOCKED}`);
  const logs = new HarnessLogs(temp("home"));
  const agents = () => [{ account: "AGENTO", name: "O", logs: { kind: "omp", paths: { state: o.state } } }];
  const fetchPage = async (query: Parameters<typeof logQuery>[0]) =>
    (await logs.route(new URL(`http://x/api/agents/AGENTO/log?${logQuery(query)}`), agents)!.json()) as LogPage;
  const f = new LogFollower(fetchPage, () => ({}), 100);
  await f.load();
  expect(f.state!.lines.map((l) => [l.text, l.count ?? 1])).toEqual([[BLOCKED, 40], ["Heading out.", 1]]);
  for (let i = 0; i < 7; i++) line(`event ${BLOCKED}`);
  await Bun.sleep(1100);
  await f.poll();
  expect(f.state!.lines.map((l) => [l.text, l.count ?? 1])).toEqual([[BLOCKED, 47], ["Heading out.", 1]]);
  expect(f.state!.lines[0]).toMatchObject({ from: 2 });
  expect(f.state!.lines[0]!.joins).toBeUndefined();
  line("says: Done.");
  line(`event ${BLOCKED}`);
  await Bun.sleep(1100);
  await f.poll();
  expect(f.state!.lines.map((l) => [l.text, l.count ?? 1])).toEqual([[BLOCKED, 1], ["Done.", 1], [BLOCKED, 47], ["Heading out.", 1]]);
  expect(eventCount(f.state!.lines)).toBe(50);
  // A fresh load agrees with what polling built.
  const g = new LogFollower(fetchPage, () => ({}), 100);
  await g.load();
  expect(g.state!.lines.map((l) => [l.seq, l.count ?? 1])).toEqual(f.state!.lines.map((l) => [l.seq, l.count ?? 1]));
});
