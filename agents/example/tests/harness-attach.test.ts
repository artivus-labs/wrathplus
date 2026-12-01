// The seam between the console's CRUD (#252) and its harness logs (#251): an example agent and an
// OMP agent attached through the real HTTP API (console token, Origin, JSON), then their logs and
// metrics read through the dashboard's own routes. No config file is written by hand: the log
// sources come only from what the Attach route stored, and switching one changes what is read.

import { afterAll, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { exampleNotes, ompState } from "../../console/server/tests/fixtures.ts";
import { serveDashboard } from "../src/dashboard.ts";

const HOUR = 3_600_000;
const now = Date.now();
const TOKEN = "harness-attach-token";

// One stand-in control port per attached client.
const clientPort = () =>
  Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch(request) {
      if (request.headers.get("Authorization") !== `Bearer ${TOKEN}`) return new Response("no", { status: 401 });
      return new URL(request.url).pathname === "/status"
        ? Response.json({ state: "InWorld", in_world: true, player: { name: "Testa", level: 9, dead: false, combat: false } })
        : new Response("not found", { status: 404 });
    },
  });
const exampleClient = clientPort();
const ompClient = clientPort();

const repo = mkdtempSync(join(tmpdir(), "wp-harness-attach-"));
const home = join(repo, "wrathplus-config");
mkdirSync(join(home, "agents"), { recursive: true });
const tokenFile = join(repo, "token");
writeFileSync(tokenFile, `${TOKEN}\n`);

// Synthetic logs: an example harness's notes, a second one (to switch to), and an OMP state folder.
const ex = exampleNotes();
ex.record("s.jsonl", "ex-session-1", now - HOUR, "planner", "(thinking) Which way?\nWalking to the mill.\n→ walk {}");
ex.record("s.jsonl", "ex-session-1", now - HOUR + 1000, "events", "Game events:\n- You died.");
ex.record("s.jsonl", "ex-session-1", now - HOUR + 2000, "turn end", "[done after 3 turns, $0.25 equivalent]");
const other = exampleNotes();
other.record("t.jsonl", "ex-session-2", now - HOUR, "planner", "Fishing at the pier.");
other.record("t.jsonl", "ex-session-2", now - HOUR + 1000, "turn end", "[done after 1 turns, $0.05 equivalent]");
const omp = ompState();
omp.log(now - 2 * HOUR, "omp ready: session omp-session-1 (0 messages), model anthropic/test-model-1");
omp.log(now - 2 * HOUR + 1000, "says: Grinding on the hill.");
omp.log(now - 2 * HOUR + 2000, "event PLAYER_LEVEL_UP (notable)");
omp.log(now - 2 * HOUR + 3000, "turn ended: completed (4 s)");
omp.call(now - 2 * HOUR + 4000, "omp-session-1", 0.75);

const dist = mkdtempSync(join(tmpdir(), "wp-harness-attach-dist-"));
writeFileSync(join(dist, "index.html"), "<!doctype html><html><head><title>console</title></head><body></body></html>");
// The launcher's CLI is never asked for an attached client; a command that fails says so if it is.
const server = serveDashboard(0, { home, dist, manager: [process.execPath, "-e", "process.exit(9)"] });
const base = `http://127.0.0.1:${server.port}`;
afterAll(() => { server.stop(true); exampleClient.stop(true); ompClient.stop(true); });

const consoleToken = /name="console-token" content="([0-9a-f]+)"/.exec(await (await fetch(`${base}/`)).text())![1]!;
const send = (method: string, path: string, body: unknown) =>
  fetch(`${base}${path}`, {
    method,
    headers: { Origin: base, "X-Console-Token": consoleToken, "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
const get = async <T,>(path: string) => {
  const r = await fetch(`${base}${path}`);
  expect(r.status).toBe(200);
  return (await r.json()) as T;
};
interface Page { harness: string | null; incarnation: string; events: { agent: string; kind: string; text: string }[] }
interface Metrics { harness: string | null; xpPerHour: number | null; deaths: number | null; turns: number | null; spend: { session: number | null; lifetime: number | null }; session: { id: string } | null }

test("attached through the HTTP API, each agent's logs and metrics come from the source it was given", async () => {
  const exampleMade = await send("POST", "/api/attached", {
    name: "Ex Agent", url: `http://127.0.0.1:${exampleClient.port}`, tokenFile, logs: { kind: "example", paths: { notes: ex.notes } },
  });
  expect(exampleMade.status).toBe(201);
  const exId = ((await exampleMade.json()) as { id: string }).id;
  const ompMade = await send("POST", "/api/attached", {
    name: "Omp Agent", url: `http://127.0.0.1:${ompClient.port}`, tokenFile, logs: { kind: "omp", paths: { state: omp.state } },
  });
  expect(ompMade.status).toBe(201);
  const ompId = ((await ompMade.json()) as { id: string }).id;

  // The list: both attached, their harness kinds and numbers from their own logs; no token.
  const listText = await (await fetch(`${base}/api/agents`)).text();
  expect(listText).not.toContain(TOKEN);
  const list = JSON.parse(listText) as Record<string, any>[];
  const exRow = list.find((a) => a.id === exId)!;
  const ompRow = list.find((a) => a.id === ompId)!;
  expect(exRow).toMatchObject({ source: "attached", logs: { kind: "example", paths: { notes: ex.notes } }, harness: { kind: "example" } });
  expect(exRow.session).toMatchObject({ deaths: 1, turns: 1, spend: { session: 0.25, lifetime: 0.25 } });
  expect(exRow.last.text).toBe("Walking to the mill.");
  expect(ompRow).toMatchObject({ source: "attached", logs: { kind: "omp", paths: { state: omp.state } }, harness: { kind: "omp", model: "anthropic/test-model-1" } });
  expect(ompRow.session).toMatchObject({ turns: 1, spend: { session: 0.75, lifetime: 0.75 } });

  // Each agent's log through the dashboard's log route: its own fixture's lines, nobody else's.
  const exLog = await get<Page>(`/api/agents/${exId}/log?kinds=planner,tool,death,turn`);
  expect(exLog.harness).toBe("example");
  expect(exLog.events.map((e) => `${e.agent} ${e.kind} ${e.text}`)).toEqual([
    `${exId} turn done after 3 turns, $0.25 equivalent`,
    `${exId} death You died.`,
    `${exId} tool walk {}`,
    `${exId} planner Walking to the mill.`,
  ]);
  const ompLog = await get<Page>(`/api/agents/${ompId}/log`);
  expect(ompLog.harness).toBe("omp");
  expect(ompLog.events.map((e) => e.text)).toContain("Grinding on the hill.");
  expect(ompLog.events.some((e) => e.text.includes("mill"))).toBe(false);
  expect(ompLog.incarnation).toBe(exLog.incarnation);

  // Each agent's metrics through the metrics route.
  expect(await get<Metrics>(`/api/agents/${exId}/metrics`)).toMatchObject({
    harness: "example", deaths: 1, turns: 1, spend: { session: 0.25, lifetime: 0.25 }, session: { id: "ex-session-1" },
  });
  expect(await get<Metrics>(`/api/agents/${ompId}/metrics`)).toMatchObject({
    harness: "omp", turns: 1, spend: { session: 0.75, lifetime: 0.75 }, session: { id: "omp-session-1" },
  });

  // The feed has both agents' notable lines.
  const feed = await get<{ agent: string; kind: string }[]>("/api/feed");
  expect(feed.map((e) => `${e.agent}:${e.kind}`).sort()).toEqual([`${exId}:death`, `${exId}:planner`, `${ompId}:level`, `${ompId}:planner`].sort());

  // Re-attached with other notes through PUT: the next read uses the new source.
  expect((await send("PUT", `/api/attached/${exId}`, {
    name: "Ex Agent", url: `http://127.0.0.1:${exampleClient.port}`, tokenFile, logs: { kind: "example", paths: { notes: other.notes } },
  })).status).toBe(200);
  const switched = await get<Page>(`/api/agents/${exId}/log?kinds=planner`);
  expect(switched.events.map((e) => e.text)).toEqual(["Fishing at the pier."]);
  expect(await get<Metrics>(`/api/agents/${exId}/metrics`)).toMatchObject({ deaths: 0, spend: { session: 0.05 }, session: { id: "ex-session-2" } });

  // Attached without logs: no harness logs at all (no fallback to a folder it does not have).
  expect((await send("PUT", `/api/attached/${ompId}`, { name: "Omp Agent", url: `http://127.0.0.1:${ompClient.port}`, tokenFile, logs: null })).status).toBe(200);
  expect(await get<Page>(`/api/agents/${ompId}/log`)).toMatchObject({ harness: null, events: [] });
  expect(await get<Metrics>(`/api/agents/${ompId}/metrics`)).toMatchObject({ harness: null, spend: { session: null } });
});
