import { afterAll, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { badgeOf, lastSaid, needsBuild, serveDashboard, staticFile } from "../src/dashboard.ts";

const TOKEN = "fake-token-for-the-test";
const IN_WORLD = { state: "InWorld", in_world: true, player: { name: "Testa", level: 7, dead: false, combat: false } };

// `GET /quests` as crates/wrathplus-agent/src/console.rs (`quests_of`) answers it, with an invented quest.
const QUESTS = {
  count: 1,
  quests: [{ id: 101, title: "Invented Errand", level: 7, tag: null, group: 0, daily: false, header: "Test Vale", complete: false, failed: false,
    objectives: [{ text: "Parcels delivered: 1/3", type: "item", done: false }] }],
};

// A stand-in control port: answers /status, /screenshot and /quests only with the right bearer token.
const client = Bun.serve({
  port: 0,
  hostname: "127.0.0.1",
  fetch(request) {
    if (request.headers.get("Authorization") !== `Bearer ${TOKEN}`) return new Response("no", { status: 401 });
    const url = new URL(request.url);
    if (url.pathname === "/status") return Response.json(IN_WORLD);
    if (url.pathname === "/quests") return Response.json(QUESTS);
    if (url.pathname === "/screenshot") {
      return new Response(new Uint8Array([0xff, 0xd8, 0xff]), { headers: { "Content-Type": "image/jpeg", "X-Agent-Frame": `{"scale":${url.searchParams.get("scale")}}` } });
    }
    return new Response("not found", { status: 404 });
  },
});

// A port nothing listens on: bind one, then stop it.
const closed = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => new Response("") });
const closedPort = closed.port;
closed.stop(true);

const home = mkdtempSync(join(tmpdir(), "wp-console-"));
mkdirSync(join(home, "agents", "AGENTUP", "notes", "sessions"), { recursive: true });
mkdirSync(join(home, "agents", "AGENTDOWN"), { recursive: true });
writeFileSync(join(home, "agents", "agents.json"), JSON.stringify([
  { name: "Up", account: "AGENTUP", port: client.port },
  { name: "Down", account: "AGENTDOWN", port: closedPort },
]));
writeFileSync(join(home, "agents", "AGENTUP", "token"), TOKEN);
writeFileSync(join(home, "agents", "AGENTDOWN", "token"), TOKEN);
const said = (kind: string, text: string) => JSON.stringify({ at: "2026-11-30T05:00:00.000Z", session: "s", kind, text });
writeFileSync(join(home, "agents", "AGENTUP", "notes", "sessions", "a.jsonl"),
  [said("planner", "Heading to the trainer."), said("planner", "→ walk {}"), said("planner", "(thinking) hmm"), said("turn end", "[done after 2 turns, $0.30 equivalent]")].join("\n") + "\n");

const dist = mkdtempSync(join(tmpdir(), "wp-console-dist-"));
writeFileSync(join(dist, "index.html"), "<!doctype html><title>console</title>");
mkdirSync(join(dist, "assets"));
writeFileSync(join(dist, "assets", "app.js"), "console.log(1)");

const server = serveDashboard(0, { home, dist });
const base = `http://127.0.0.1:${server.port}`;
afterAll(() => { server.stop(true); client.stop(true); });

test("the agent list carries each client's status and state but never a token", async () => {
  const body = await (await fetch(`${base}/api/agents`)).text();
  expect(body).not.toContain(TOKEN);
  const agents = JSON.parse(body) as { id: string; badge: string; status: unknown; seen: string | null; last: { text: string } | null }[];
  const up = agents.find((a) => a.id === "AGENTUP")!;
  expect(up.badge).toBe("world");
  expect(up.status).toEqual(IN_WORLD);
  expect(up.seen).not.toBeNull();
  expect(up.last?.text).toBe("Heading to the trainer.");
  const down = agents.find((a) => a.id === "AGENTDOWN")!;
  expect(down.badge).toBe("offline");
  expect(down.status).toBeNull();
  expect(down.seen).toBeNull();
});

test("the harness's numbers and log come through the same server, from the agent's notes", async () => {
  const up = (await (await fetch(`${base}/api/agents/AGENTUP`)).json()) as { session: { spend: { session: number | null }; turns: number | null } };
  expect(up.session.spend.session).toBe(0.3);
  expect(up.session.turns).toBe(1);
  const log = (await (await fetch(`${base}/api/agents/AGENTUP/log?kinds=planner,tool`)).json()) as { harness: string; events: { kind: string; text: string }[] };
  expect(log.harness).toBe("example");
  expect(log.events.map((e) => [e.kind, e.text])).toEqual([["tool", "walk {}"], ["planner", "Heading to the trainer."]]);
  const metrics = (await (await fetch(`${base}/api/agents/AGENTDOWN/metrics`)).json()) as { harness: string | null; spend: { session: number | null } };
  expect(metrics).toMatchObject({ harness: null, spend: { session: null } });
  const feed = (await (await fetch(`${base}/api/feed`)).json()) as { agent: string; text: string }[];
  expect(feed.map((e) => [e.agent, e.text])).toEqual([["AGENTUP", "Heading to the trainer."]]);
  expect((await fetch(`${base}/api/agents/NOBODY/log`)).status).toBe(404);
});

test("one agent by account, and 404 for an unknown one", async () => {
  expect(((await (await fetch(`${base}/api/agents/AGENTUP`)).json()) as { name: string }).name).toBe("Up");
  expect((await fetch(`${base}/api/agents/NOBODY`)).status).toBe(404);
  expect((await fetch(`${base}/api/nothing`)).status).toBe(404);
});

test("frames come through the server with the client's frame header, the token added server-side", async () => {
  const response = await fetch(`${base}/api/agents/AGENTUP/frame?scale=0.5`);
  expect(response.status).toBe(200);
  expect(response.headers.get("Content-Type")).toBe("image/jpeg");
  expect(response.headers.get("X-Agent-Frame")).toBe('{"scale":0.5}');
  expect([...new Uint8Array(await response.arrayBuffer())]).toEqual([0xff, 0xd8, 0xff]);
  expect((await fetch(`${base}/api/agents/AGENTDOWN/frame`)).status).toBe(502);
});

test("the quest log comes through the server from the client's /quests, the token added server-side", async () => {
  const response = await fetch(`${base}/api/agents/AGENTUP/quests`);
  expect(response.status).toBe(200);
  const body = await response.text();
  expect(body).not.toContain(TOKEN);
  expect(JSON.parse(body)).toEqual({
    source: "client", at: null, count: 1, error: null,
    quests: [{ id: 101, title: "Invented Errand", level: 7, tag: null, daily: false, header: "Test Vale", complete: false, failed: false,
      objectives: [{ text: "Parcels delivered: 1/3", done: false }] }],
  });
  // No client and no scorecard: nothing to show, said plainly.
  expect(await (await fetch(`${base}/api/agents/AGENTDOWN/quests`)).json()).toEqual({ source: null, at: null, count: null, quests: [], error: null });
  expect((await fetch(`${base}/api/agents/NOBODY/quests`)).status).toBe(404);
});

test("the app's files are served, its routes fall back to index.html, and nothing outside dist", async () => {
  expect(await (await fetch(`${base}/assets/app.js`)).text()).toBe("console.log(1)");
  expect(await (await fetch(`${base}/agents/AGENTUP`)).text()).toContain("<title>console</title>");
  expect((await fetch(`${base}/assets/missing.js`)).status).toBe(404);
  expect(staticFile(dist, "/%2e%2e/secret")).toBeNull();
  // Changes need the console's own page (tests/console-api.test.ts); nothing else is writable.
  expect((await fetch(`${base}/api/agents`, { method: "POST" })).status).toBe(403);
  expect((await fetch(`${base}/api/elsewhere`, { method: "POST" })).status).toBe(405);
});

test("the state an agent shows: no client, not answering, not in the world, dead, fighting, playing", () => {
  expect(badgeOf({ ok: false, why: "refused" })).toBe("offline");
  expect(badgeOf({ ok: false, why: "timeout" })).toBe("stale");
  expect(badgeOf({ ok: false, why: "error" })).toBe("stale");
  expect(badgeOf({ ok: true, status: { state: "CharSelect", in_world: false, player: null } })).toBe("login");
  expect(badgeOf({ ok: true, status: { in_world: true, player: { dead: true, combat: true } } })).toBe("dead");
  expect(badgeOf({ ok: true, status: { in_world: true, player: { dead: false, combat: true } } })).toBe("combat");
  expect(badgeOf({ ok: true, status: IN_WORLD })).toBe("world");
});

test("what the planner last said skips its tool calls and thinking", () => {
  expect(lastSaid(join(home, "agents", "AGENTUP", "notes"))?.text).toBe("Heading to the trainer.");
});

test("the app is rebuilt when a source is newer than the build", () => {
  const app = mkdtempSync(join(tmpdir(), "wp-console-app-"));
  mkdirSync(join(app, "src"));
  writeFileSync(join(app, "src", "main.tsx"), "");
  writeFileSync(join(app, "index.html"), "");
  expect(needsBuild(app)).toBe(true);
  mkdirSync(join(app, "dist"));
  writeFileSync(join(app, "dist", "index.html"), "");
  const past = new Date(Date.now() - 60_000);
  utimesSync(join(app, "src", "main.tsx"), past, past);
  utimesSync(join(app, "index.html"), past, past);
  const built = new Date(Date.now() - 30_000);
  utimesSync(join(app, "dist", "index.html"), built, built);
  expect(needsBuild(app)).toBe(false);
  writeFileSync(join(app, "src", "main.tsx"), "changed");
  expect(needsBuild(app)).toBe(true);
});
