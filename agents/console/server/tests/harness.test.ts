import { expect, test } from "bun:test";
import { appendFileSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { feed, type LogEvent, page } from "../events.ts";
import { HarnessLogs, sourceOf } from "../harness.ts";
import { checkLogSource, logSourceOf } from "../log-source.ts";
import { Tail } from "../tail.ts";
import { exampleNotes, iso, ompState, temp } from "./fixtures.ts";

const ev = (seq: number, kind: LogEvent["kind"], text: string, at = iso(Date.parse("2026-01-01T00:00:00Z") + seq * 1000), agent = "A"): LogEvent => ({ agent, seq, at, kind, text });

test("a tail hands over only complete new lines, waits for a split character, and starts over when the file is replaced", () => {
  const dir = temp("tail");
  const path = join(dir, "log");
  const tail = new Tail(path);
  const got: string[] = [];
  expect(tail.read((l) => got.push(l))).toBe(false);
  writeFileSync(path, "one\ntw");
  tail.read((l) => got.push(l));
  expect(got).toEqual(["one"]);
  const bytes = Buffer.from("o\ncafé\n");
  appendFileSync(path, bytes.subarray(0, bytes.length - 2));
  tail.read((l) => got.push(l));
  appendFileSync(path, bytes.subarray(bytes.length - 2));
  tail.read((l) => got.push(l));
  expect(got).toEqual(["one", "two", "café"]);
  let resets = 0;
  writeFileSync(path, "new\n");
  tail.read((l) => got.push(l), () => resets++);
  expect(resets).toBe(1);
  expect(got.at(-1)).toBe("new");
});

test("a page is newest first, filtered by text and kind, and pages back and forward by seq", () => {
  const events = [ev(1, "planner", "Walking to the Inn"), ev(2, "tool", "walk {}"), ev(3, "planner", "At the inn."), ev(4, "death", "You died."), ev(5, "planner", "Back to the INN")];
  expect(page(events, {}).events.map((e) => e.seq)).toEqual([5, 4, 3, 2, 1]);
  const inn = page(events, { q: "inn", kinds: ["planner"], limit: 2 });
  expect(inn.events.map((e) => e.seq)).toEqual([5, 3]);
  expect(inn).toMatchObject({ before: 3, latest: 5, matched: 3, kept: 5 });
  expect(page(events, { q: "inn", kinds: ["planner"], limit: 2, before: inn.before! })).toMatchObject({ before: null });
  expect(page(events, { q: "inn", kinds: ["planner"], limit: 2, before: 3 }).events.map((e) => e.seq)).toEqual([1]);
  expect(page(events, { after: 3 }).events.map((e) => e.seq)).toEqual([5, 4]);
  expect(page(events, { kinds: [] }).events).toEqual([]);
});

test("the feed takes planner lines and notable events from every agent, newest first, a recent death on top", () => {
  const now = Date.parse("2026-01-01T01:00:00Z");
  const a = [ev(1, "planner", "a1", iso(now - 50 * 60_000), "A"), ev(2, "death", "You died.", iso(now - 20 * 60_000), "A"), ev(3, "tool", "x", iso(now - 60_000), "A")];
  const b = [ev(1, "planner", "b1", iso(now - 10 * 60_000), "B"), ev(2, "thinking", "hm", iso(now - 5_000), "B"), ev(3, "level", "PLAYER_LEVEL_UP", iso(now - 5 * 60_000), "B")];
  expect(feed([a, b], 10, now).map((e) => `${e.agent}:${e.text}`)).toEqual(["A:You died.", "B:PLAYER_LEVEL_UP", "B:b1", "A:a1"]);
  expect(feed([a, b], 2, now)).toHaveLength(2);
});

test("an agent's log paths: its target's logs, else a launcher agent's example notes in its folder", () => {
  const home = temp("home");
  const dir = join(home, "agents", "AGENTX");
  mkdirSync(join(dir, "notes", "sessions"), { recursive: true });
  expect(sourceOf(home, { account: "AGENTX", name: "X" })).toEqual({ source: { kind: "example", paths: { notes: join(dir, "notes") } }, declared: false });
  const record = { account: "AGENTX", name: "X", logs: { kind: "omp", paths: { state: "/srv/x" } } };
  expect(sourceOf(home, record)).toEqual({ source: { kind: "omp", paths: { state: "/srv/x" } }, declared: true });
  // Logs that name no usable source fall back to the notes; an attached client has no folder.
  expect(sourceOf(home, { account: "AGENTX", name: "X", logs: { kind: "omp", paths: {} } })?.source.kind).toBe("example");
  expect(sourceOf(home, { account: "AGENTX", name: "X", attached: {} })).toBeNull();
  expect(sourceOf(home, { account: "NOBODY", name: "N", logs: { kind: "shell" } })).toBeNull();
});

test("the log-source contract as the adapters read it: named paths, each kind with what it needs", () => {
  expect(logSourceOf({ kind: "omp", paths: { state: "/s", judge: "" } })).toEqual({ kind: "omp", paths: { state: "/s" } });
  expect(logSourceOf({ kind: "omp", paths: { log: "/l", usage: "/u" } })).toEqual({ kind: "omp", paths: { log: "/l", usage: "/u" } });
  expect(logSourceOf({ kind: "example", paths: { notes: "/n", judge: "/j" } })).toEqual({ kind: "example", paths: { notes: "/n", judge: "/j" } });
  // A list of paths (no names), a kind without what it needs, or no kind is no source.
  expect(logSourceOf({ kind: "example", paths: ["/n"] })).toBeNull();
  expect(logSourceOf({ kind: "example", paths: { state: "/s" } })).toBeNull();
  expect(logSourceOf({ kind: "omp", paths: { usage: "/u" } })).toBeNull();
  expect(logSourceOf({ kind: "none", paths: {} })).toBeNull();
  expect(logSourceOf(null)).toBeNull();
  // Writes are stricter: only the kind's fields, full paths.
  expect(checkLogSource({ kind: "example", paths: { notes: "/n", log: "/l" } })).toMatchObject({ ok: false });
  expect(checkLogSource({ kind: "omp", paths: { state: "relative" } })).toMatchObject({ ok: false });
});

test("the routes: a page of the log, the numbers, the notes and the feed; unknown agents are 404", async () => {
  const { notes, record } = exampleNotes();
  const o = ompState();
  const now = Date.now();
  record("s.jsonl", "s1", now - 2000, "planner", "Looking for boars.");
  record("s.jsonl", "s1", now - 1000, "turn end", "[done after 1 turns, $0.10 equivalent]");
  o.log(now - 3000, "omp ready: session t1 (0 messages), model m/y");
  o.log(now - 500, "event PLAYER_DEAD (urgent)");
  o.call(now - 400, "t1", 0.2);
  const agents = [
    { account: "AGENTE", name: "E", logs: { kind: "example", paths: { notes } } },
    { account: "AGENTO", name: "O", logs: { kind: "omp", paths: { state: o.state } } },
    { account: "AGENTN", name: "N" },
  ];
  const logs = new HarnessLogs(temp("home"));
  const get = async (path: string) => {
    const r = logs.route(new URL(`http://x${path}`), () => agents);
    return r ? { status: r.status, body: (await r.json()) as Record<string, unknown> } : null;
  };
  expect(await get("/api/agents")).toBeNull();
  const log = (await get("/api/agents/AGENTE/log?q=boar&kinds=planner,turn"))!;
  expect(log.body).toMatchObject({ harness: "example", matched: 1, session: { id: "s1" } });
  expect((log.body.events as LogEvent[])[0]).toMatchObject({ agent: "AGENTE", kind: "planner", text: "Looking for boars." });
  expect(((await get("/api/agents/AGENTE/log?kinds=none"))!.body.events as unknown[]).length).toBe(0);
  expect((await get("/api/agents/AGENTO/metrics"))!.body).toMatchObject({ harness: "omp", deaths: 1, spend: { session: 0.2, lifetime: 0.2 } });
  expect((await get("/api/agents/AGENTN/log"))!.body).toMatchObject({ harness: null, events: [], latest: 0 });
  expect((await get("/api/agents/AGENTN/notes"))!.body).toMatchObject({ harness: null, todos: [] });
  expect((await get("/api/agents/NOBODY/log"))!.status).toBe(404);
  const feedBody = (await get("/api/feed"))!.body as unknown as LogEvent[];
  expect(feedBody.map((e) => `${e.agent}:${e.kind}`)).toEqual(["AGENTO:death", "AGENTE:planner"]);
  const view = logs.view(agents[1]!)!;
  expect(view).toMatchObject({ kind: "omp", declared: true, model: "anthropic/test-model-1", last: null });
  expect(logs.view(agents[0]!)!.last?.text).toBe("Looking for boars.");
  expect(logs.view(agents[2]!)).toBeNull();
});
