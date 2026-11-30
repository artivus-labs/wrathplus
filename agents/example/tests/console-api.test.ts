import { afterAll, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readConfig } from "../src/agent-config.ts";
import { attachedId, harnessOf } from "../src/console-api.ts";
import { serveDashboard } from "../src/dashboard.ts";

// The launcher's CLI is the fake in fake-manager.ts; the one "client" is a fake control port that
// answers with the attached client's token, so the server's reads and its guards can be seen.
const ATTACHED_TOKEN = "attached-token-never-shown";
const IN_WORLD = { state: "InWorld", in_world: true, player: { name: "Testa", level: 7, dead: false, combat: false } };
const client = Bun.serve({
  port: 0,
  hostname: "127.0.0.1",
  fetch(request) {
    const ok = [ATTACHED_TOKEN, "FAKETOKEN0123456789ABCDEFGHJKLMN"].some((t) => request.headers.get("Authorization") === `Bearer ${t}`);
    if (!ok) return new Response("no", { status: 401 });
    return new URL(request.url).pathname === "/status" ? Response.json(IN_WORLD) : new Response("not found", { status: 404 });
  },
});

const repo = mkdtempSync(join(tmpdir(), "wp-console-api-"));
const home = join(repo, "wrathplus-config");
mkdirSync(join(home, "agents"), { recursive: true });
const log = join(repo, "calls.jsonl");
process.env.FAKE_MANAGER_LOG = log;
const tokenFile = join(repo, "attached-token");
writeFileSync(tokenFile, ATTACHED_TOKEN + "\n");

const dist = mkdtempSync(join(tmpdir(), "wp-console-api-dist-"));
writeFileSync(join(dist, "index.html"), "<!doctype html><html><head><title>console</title></head><body></body></html>");

const server = serveDashboard(0, { home, dist, manager: [process.execPath, join(import.meta.dir, "fake-manager.ts")] });
const base = `http://127.0.0.1:${server.port}`;
afterAll(() => { server.stop(true); client.stop(true); delete process.env.FAKE_MANAGER_LOG; });

const page = await (await fetch(`${base}/`)).text();
const consoleToken = /name="console-token" content="([0-9a-f]+)"/.exec(page)![1]!;
const headers = { Origin: base, "X-Console-Token": consoleToken, "Content-Type": "application/json" };
const send = (method: string, path: string, body?: unknown, extra: Record<string, string> = {}) =>
  fetch(`${base}${path}`, { method, headers: { ...headers, ...extra }, body: body === undefined ? undefined : JSON.stringify(body) });
const calls = () => readFileSync(log, "utf8").trim().split("\n").map((l) => JSON.parse(l) as string[]);
const list = async () => (await (await fetch(`${base}/api/agents`)).json()) as Record<string, any>[];

test("changes need the console's page: its token, its origin, JSON, and this host", async () => {
  const agent = { name: "Scout", harness: { kind: "none" } };
  expect((await send("POST", "/api/agents", agent, { Origin: "http://evil.example" })).status).toBe(403);
  expect((await send("POST", "/api/agents", agent, { "X-Console-Token": "0".repeat(48) })).status).toBe(403);
  expect((await send("POST", "/api/agents", agent, { "X-Console-Token": "" })).status).toBe(403);
  expect((await send("POST", "/api/agents", agent, { "Content-Type": "application/x-www-form-urlencoded" })).status).toBe(415);
  expect((await send("POST", "/api/agents", agent, { "Content-Type": "text/plain" })).status).toBe(415);
  expect((await fetch(`${base}/api/agents`, { headers: { Host: "attacker.example" } })).status).toBe(421);
  expect(existsSync(log)).toBe(false);
});

test("a new agent is made by the launcher's CLI, then its settings are written to agent.json", async () => {
  expect((await send("POST", "/api/agents", { name: "x!", harness: { kind: "none" } })).status).toBe(400);
  expect((await send("POST", "/api/agents", { name: "Scout", harness: { kind: "bogus" } })).status).toBe(400);
  expect((await send("POST", "/api/agents", { name: "Scout", port: 80, harness: { kind: "none" } })).status).toBe(400);
  expect(existsSync(log)).toBe(false);

  const made = await send("POST", "/api/agents", { name: "Scout", harness: { kind: "example", model: "claude-sonnet-5-5", goal: "Quest." } });
  expect(made.status).toBe(201);
  const text = await made.text();
  expect(text).not.toContain("FAKETOKEN");
  expect(JSON.parse(text)).toEqual({ id: "AGENTSCOUT", name: "Scout", account: "AGENTSCOUT", port: 17950 });
  expect(calls()[0]).toEqual(["agents", "add", "Scout", "--repo", repo]);
  expect(readConfig(home, "AGENTSCOUT")).toEqual({ name: "Scout", harness: { kind: "example", model: "claude-sonnet-5-5", goal: "Quest." } });

  // The CLI's refusal comes back as it said it.
  const again = await send("POST", "/api/agents", { name: "scout", harness: { kind: "none" } });
  expect(again.status).toBe(422);
  expect(((await again.json()) as { error: string }).error).toContain("already uses the account");

  const body = JSON.stringify(await list());
  expect(body).not.toContain("FAKETOKEN");
  const scout = (await list()).find((a) => a.id === "AGENTSCOUT")!;
  expect(scout.source).toBe("launcher");
  expect(scout.settings).toEqual({ kind: "example", model: "claude-sonnet-5-5", goal: "Quest." });
  expect(scout.harness.kind).toBe("example");
  expect(scout.folder).toBe(join(home, "agents", "AGENTSCOUT"));
});

test("editing writes agent.json, keeping what it does not know; a run's member is edited in the run", async () => {
  writeFileSync(join(home, "agents", "AGENTSCOUT", "agent.json"), JSON.stringify({ name: "Scout", harness: { kind: "example", model: "m", goal: null, options: { fast: true } }, notes: "keep me" }));
  const edited = await send("PUT", "/api/agents/AGENTSCOUT", { harness: { kind: "omp", model: "anthropic/claude-sonnet-5-5", goal: "  Level up.  " } });
  expect(edited.status).toBe(200);
  expect(readConfig(home, "AGENTSCOUT")).toEqual({
    name: "Scout", notes: "keep me", harness: { kind: "omp", model: "anthropic/claude-sonnet-5-5", goal: "Level up.", options: { fast: true } },
  });
  expect((await send("PUT", "/api/agents/NOBODY", { harness: { kind: "none" } })).status).toBe(404);
  expect((await send("PUT", "/api/agents/AGENTSCOUT", { harness: { kind: "example", model: "bad model id" } })).status).toBe(400);

  mkdirSync(join(home, "runs"), { recursive: true });
  writeFileSync(join(home, "runs", "raid-r3.json"), JSON.stringify({ label: "Raid eval r3", kind: "eval", members: ["AGENTSCOUT"] }));
  const refused = await send("PUT", "/api/agents/AGENTSCOUT", { harness: { kind: "none" } });
  expect(refused.status).toBe(409);
  expect(((await refused.json()) as { error: string }).error).toContain("runs/raid-r3.json");
  const scout = (await list()).find((a) => a.id === "AGENTSCOUT")!;
  expect(scout.group).toBe("Raid eval r3");
  expect(scout.run).toEqual({ id: "raid-r3", label: "Raid eval r3" });
});

test("a running agent is not removed; a stopped one is, its files only when asked", async () => {
  // Point Scout at the fake client: it answers, so it is running.
  const registry = join(home, "agents", "agents.json");
  const agents = JSON.parse(readFileSync(registry, "utf8")) as { port: number }[];
  agents[0]!.port = client.port!;
  writeFileSync(registry, JSON.stringify(agents));
  const busy = await send("DELETE", "/api/agents/AGENTSCOUT", { deleteFiles: true });
  expect(busy.status).toBe(409);
  expect(((await busy.json()) as { error: string }).error).toContain("stop it first");

  expect((await send("POST", "/api/agents", { name: "Gone", harness: { kind: "none" } })).status).toBe(201);
  expect((await send("DELETE", "/api/agents/AGENTGONE", { deleteFiles: true })).status).toBe(200);
  expect(calls().at(-1)).toEqual(["agents", "remove", "AGENTGONE", "--delete-files", "--repo", repo]);
  expect(existsSync(join(home, "agents", "AGENTGONE"))).toBe(false);
  expect((await send("POST", "/api/agents", { name: "Kept", harness: { kind: "none" } })).status).toBe(201);
  expect((await send("DELETE", "/api/agents/AGENTKEPT", {})).status).toBe(200);
  expect(calls().at(-1)).toEqual(["agents", "remove", "AGENTKEPT", "--repo", repo]);
  expect(existsSync(join(home, "agents", "AGENTKEPT", "token"))).toBe(true);
});

test("attached clients: read with their token file, never shown it; edited and forgotten here only", async () => {
  const good = { name: "Fizzwick", url: `http://127.0.0.1:${client.port}`, tokenFile, logs: { kind: "omp", paths: ["/tmp/agent.log"] } };
  for (const bad of [
    { ...good, url: "http://example.com:17981" },
    { ...good, url: `http://127.0.0.1:${client.port}/view?token=x` },
    { ...good, tokenFile: "relative/token" },
    { ...good, tokenFile: join(repo, "missing") },
    { ...good, tokenFile: log },
    { ...good, logs: { kind: "omp", paths: ["relative.log"] } },
    { ...good, name: "" },
  ]) {
    expect((await send("POST", "/api/attached", bad)).status).toBe(400);
  }
  const made = await send("POST", "/api/attached", good);
  expect(made.status).toBe(201);
  const { id } = (await made.json()) as { id: string };
  expect(id).toBe("fizzwick");

  const body = JSON.stringify(await list());
  expect(body).not.toContain(ATTACHED_TOKEN);
  const fizz = (await list()).find((a) => a.id === "fizzwick")!;
  expect(fizz).toMatchObject({ source: "attached", account: null, badge: "world", attached: { tokenFile, logs: good.logs } });
  expect(fizz.status).toEqual(IN_WORLD);

  expect((await send("PUT", "/api/attached/fizzwick", { ...good, name: "Fizz" })).status).toBe(200);
  expect((await list()).find((a) => a.id === "fizzwick")!.name).toBe("Fizz");
  expect((await send("DELETE", "/api/attached/fizzwick", {})).status).toBe(200);
  expect((await list()).some((a) => a.id === "fizzwick")).toBe(false);
  expect(existsSync(tokenFile)).toBe(true);
  // The launcher was never asked about an attached client.
  expect(calls().every((c) => !c.includes("Fizzwick") && !c.includes("fizzwick"))).toBe(true);
});

test("ids and harness choices are checked", () => {
  expect(attachedId("Fizz Wick", [])).toBe("fizz-wick");
  expect(attachedId("Fizz", ["fizz", "FIZZ-2"])).toBe("fizz-3");
  expect(attachedId("1234", [])).toBe("client-1234");
  expect(harnessOf({ kind: "none", model: "x", goal: "y" })).toEqual({ kind: "none", model: null, goal: null });
  expect(harnessOf({ kind: "example", model: "", goal: " " })).toEqual({ kind: "example", model: null, goal: null });
  expect(() => harnessOf({ kind: "example", goal: "x".repeat(2001) })).toThrow("Goal");
});
