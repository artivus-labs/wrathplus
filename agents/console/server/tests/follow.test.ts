// The page's log follower against the real route: a burst bigger than a page between two polls,
// with and without a search, reaches the page exactly once, in order, without a reload.

import { expect, test } from "bun:test";
import { LogFollower, logQuery } from "../../src/lib/logfeed.ts";
import type { LogKind, LogPage } from "../../src/lib/types.ts";
import { page } from "../events.ts";
import { HarnessLogs } from "../harness.ts";
import { ompState, temp } from "./fixtures.ts";

function setup() {
  const o = ompState();
  const t0 = Date.now() - 3_600_000;
  let n = 0;
  const say = (text: string) => o.log(t0 + n++ * 10, `says: ${text}`);
  for (let i = 0; i < 30; i++) say(`early ${i}`);
  const logs = new HarnessLogs(temp("home"));
  const agents = () => [{ account: "AGENTO", name: "O", logs: { kind: "omp", paths: { state: o.state } } }];
  let calls = 0;
  const fetchPage = async (query: Parameters<typeof logQuery>[0]) => {
    calls++;
    const r = logs.route(new URL(`http://x/api/agents/AGENTO/log?${logQuery(query)}`), agents)!;
    return (await r.json()) as LogPage;
  };
  return { o, say, fetchPage, logs, agents, calls: () => calls };
}

const texts = (f: LogFollower) => f.state!.lines.map((l) => l.text);

test("250 new lines between two polls all arrive, once each, newest first", async () => {
  const s = setup();
  const f = new LogFollower(s.fetchPage, () => ({}), 100);
  await f.load();
  expect(texts(f)).toHaveLength(30);
  for (let i = 0; i < 250; i++) s.say(`burst ${i}`);
  // The server reads files at most once a second; the next poll after that sees them all.
  await Bun.sleep(1100);
  await f.poll();
  const shown = texts(f);
  expect(shown).toHaveLength(280);
  expect(new Set(shown).size).toBe(280);
  expect(shown.slice(0, 250)).toEqual(Array.from({ length: 250 }, (_, i) => `burst ${249 - i}`));
  expect(f.state!.lines.map((l) => l.seq)).toEqual([...f.state!.lines.map((l) => l.seq)].sort((a, b) => b - a));
  // Caught up: a poll with nothing new adds nothing.
  await f.poll();
  expect(texts(f)).toHaveLength(280);
});

test("with a search active, every matching new line arrives once, and none that do not match", async () => {
  const s = setup();
  const f = new LogFollower(s.fetchPage, () => ({ q: "even", kinds: ["planner"] as LogKind[] }), 100);
  await f.load();
  expect(texts(f)).toEqual([]);
  for (let i = 0; i < 400; i++) s.say(i % 2 ? `odd ${i}` : `even ${i}`);
  await Bun.sleep(1100);
  // Two polls at once (a timer and a tab waking) run one after the other, not side by side.
  await Promise.all([f.poll(), f.poll()]);
  const shown = texts(f);
  expect(shown).toHaveLength(200);
  expect(new Set(shown).size).toBe(200);
  expect(shown.every((t) => t.startsWith("even"))).toBe(true);
  expect(shown.at(-1)).toBe("even 0");
  expect(shown[0]).toBe("even 398");
});

test("older pages and polling never repeat a line between them", async () => {
  const s = setup();
  for (let i = 0; i < 150; i++) s.say(`more ${i}`);
  const f = new LogFollower(s.fetchPage, () => ({}), 50);
  await f.load();
  await f.older();
  for (let i = 0; i < 120; i++) s.say(`late ${i}`);
  await Bun.sleep(1100);
  await f.poll();
  await f.older();
  await f.older();
  const shown = texts(f);
  expect(shown).toHaveLength(300);
  expect(new Set(shown).size).toBe(300);
  expect(f.state!.before).toBeNull();
});

test("a replaced log (lines withdrawn) makes the follower load afresh instead of showing both copies", async () => {
  const s = setup();
  const f = new LogFollower(s.fetchPage, () => ({}), 100);
  await f.load();
  const { readFileSync, renameSync, writeFileSync } = await import("node:fs");
  const path = `${s.o.state}/launcher.log`;
  writeFileSync(`${path}.new`, readFileSync(path, "utf8"));
  renameSync(`${path}.new`, path);
  await Bun.sleep(1100);
  await f.poll();
  expect(texts(f)).toHaveLength(30);
  expect(new Set(texts(f)).size).toBe(30);
});

test("forward pages from the server: the earliest newer lines first, with a cursor to continue", () => {
  const ev = (seq: number, text: string) => ({ agent: "A", seq, at: "2026-01-01T00:00:00.000Z", kind: "planner" as const, text });
  const events = Array.from({ length: 10 }, (_, i) => ev(i + 1, i % 3 ? "x" : "hit"));
  const p1 = page(events, { after: 0, q: "hit", limit: 2 });
  expect(p1.events.map((e) => e.seq)).toEqual([4, 1]);
  expect(p1).toMatchObject({ more: true, after: 4 });
  const p2 = page(events, { after: p1.after, q: "hit", limit: 2 });
  expect(p2.events.map((e) => e.seq)).toEqual([10, 7]);
  expect(p2).toMatchObject({ more: false, after: 10 });
  expect(page(events, { after: 10 })).toMatchObject({ events: [], more: false, after: 10 });
  expect(page(events, { after: 2 }, { trimmed: 5 }).gap).toBe(true);
});

test("a restarted server (a new incarnation) that numbers the same lines to an equal or larger range is noticed", async () => {
  const s = setup();
  let server = s.logs;
  const fetchPage = async (query: Parameters<typeof logQuery>[0]) =>
    (await server.route(new URL(`http://x/api/agents/AGENTO/log?${logQuery(query)}`), s.agents)!.json()) as LogPage;
  const f = new LogFollower(fetchPage, () => ({}), 100);
  await f.load();
  const first = f.state!;
  expect(first.lines).toHaveLength(30);
  // While the server was down the log was rotated: the new server numbers 40 other lines 1-40, a
  // range past the old cursor (30), so the newest seq alone would not show it restarted, and
  // "after 30" would mean the new file's last 10 lines beside 30 stale ones.
  const { renameSync, writeFileSync } = await import("node:fs");
  const t = Date.now();
  const rotated = Array.from({ length: 40 }, (_, i) => `${new Date(t + i).toISOString()} says: rotated ${i}`).join("\n");
  writeFileSync(`${s.o.state}/launcher.log.new`, `${rotated}\n`);
  renameSync(`${s.o.state}/launcher.log.new`, `${s.o.state}/launcher.log`);
  server = new HarnessLogs(temp("home"));
  expect(server.incarnation).not.toBe(first.incarnation);
  await f.poll();
  const shown = texts(f);
  expect(f.state!.incarnation).toBe(server.incarnation);
  expect(shown).toHaveLength(40);
  expect(shown.every((l) => l.startsWith("rotated"))).toBe(true);
  expect(shown[0]).toBe("rotated 39");
  // An older page asked of the new server from the old cursor is refused the same way.
  const g = new LogFollower(fetchPage, () => ({}), 10);
  await g.load();
  const was = g.state!.incarnation;
  server = new HarnessLogs(temp("home"));
  await g.older();
  expect(g.state!.incarnation).not.toBe(was);
  expect(new Set(g.state!.lines.map((l) => l.text)).size).toBe(g.state!.lines.length);
});
