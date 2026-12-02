// The console server's map routes end to end: a synthetic map cache in a scratch state home, a fake
// control port answering /status (with `world`) and /nearby only with the right token, a client
// built before /nearby (404), and a fake exporter behind the guarded POST.
import { afterAll, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { serveDashboard } from "../src/dashboard.ts";
import { mapExportCommand } from "../src/manager.ts";

// The cache here is the scratch state home's, whatever the developer's shell names.
delete process.env.WRATHPLUS_MAP_CACHE;

const TOKEN = "fake-token-for-the-map-test";
const WORLD = { map: 0, x: 1500, y: 0, z: 10, facing: 1.5, area_id: 12, zone_id: 12 };
const STATUS = { state: "InWorld", in_world: true, player: { name: "Testa", level: 7, dead: false, combat: false }, world: WORLD };
const NEARBY = { me: WORLD, yards: 80, total: 1, truncated: false, cinematic: false,
  objects: [{ guid: "0xF1", kind: "unit", name: "Invented Wolf", level: 5, x: 1510, y: 5, z: 10, distance: 11, reaction: "hostile" }] };

const fake = (nearby: boolean) => Bun.serve({
  port: 0,
  hostname: "127.0.0.1",
  fetch(request) {
    if (request.headers.get("Authorization") !== `Bearer ${TOKEN}`) return new Response("no", { status: 401 });
    const url = new URL(request.url);
    if (url.pathname === "/status") return Response.json(nearby ? STATUS : { ...STATUS, world: undefined });
    if (url.pathname === "/nearby" && nearby) return Response.json({ ...NEARBY, yards: Number(url.searchParams.get("yards")) });
    return new Response("not found", { status: 404 });
  },
});
const client = fake(true);
const old = fake(false);

const home = mkdtempSync(join(tmpdir(), "wp-console-maps-"));
for (const account of ["AGENTNEW", "AGENTOLD"]) {
  mkdirSync(join(home, "agents", account), { recursive: true });
  writeFileSync(join(home, "agents", account, "token"), TOKEN);
}
writeFileSync(join(home, "agents", "agents.json"), JSON.stringify([
  { name: "New", account: "AGENTNEW", port: client.port }, { name: "Old", account: "AGENTOLD", port: old.port },
]));
const cache = join(home, "cache", "maps");
mkdirSync(cache, { recursive: true });
const AREA = { id: 2, name: "Greenvale", map: 0, area: 12, kind: "zone", continent: null, left: 1000, right: -500, top: 2000, bottom: 1000, image: "Greenvale.png", source: "ab" };
writeFileSync(join(cache, "worldmaparea.json"), JSON.stringify({ version: 1, width: 1002, height: 668, maps: [AREA] }));
writeFileSync(join(cache, "Greenvale.png"), new Uint8Array([0x89, 0x50, 0x4e, 0x47]));

const dist = mkdtempSync(join(tmpdir(), "wp-console-maps-dist-"));
writeFileSync(join(dist, "index.html"), "<!doctype html><head><title>console</title></head>");
const exports: string[][] = [];
const server = serveDashboard(0, {
  home, dist,
  mapExport: () => ({ command: ["/fake/wrathplus"], env: { WOW_DATA: "/fake/Data" } }),
  mapRunner: async (command) => { exports.push(command); return { code: 0, out: "maps: 1 written" }; },
});
const base = `http://127.0.0.1:${server.port}`;
afterAll(() => { server.stop(true); client.stop(true); old.stop(true); });

test("an agent's place comes through /status's world, verbatim", async () => {
  const agents = (await (await fetch(`${base}/api/agents`)).json()) as { id: string; status: { world?: unknown } }[];
  expect(agents.find((a) => a.id === "AGENTNEW")!.status.world).toEqual(WORLD);
  expect("world" in agents.find((a) => a.id === "AGENTOLD")!.status).toBe(false);
});

test("the map cache and its art are served from the state home's cache", async () => {
  const maps = (await (await fetch(`${base}/api/maps`)).json()) as { cache: string; index: { maps: { name: string }[] } };
  expect(maps.cache).toBe(cache);
  expect(maps.index.maps.map((m: { name: string }) => m.name)).toEqual(["Greenvale"]);
  const png = await fetch(`${base}/api/maps/art/Greenvale.png?v=ab`);
  expect(png.status).toBe(200);
  expect(png.headers.get("Content-Type")).toBe("image/png");
  expect((await fetch(`${base}/api/maps/art/..%2Fagents%2FAGENTNEW%2Ftoken`)).status).toBe(404);
});

test("nearby units come through the server with the token added there; an old client says so", async () => {
  const response = await fetch(`${base}/api/agents/AGENTNEW/nearby?yards=80`);
  const body = await response.text();
  expect(body).not.toContain(TOKEN);
  expect(JSON.parse(body)).toEqual({
    state: "ok", me: { map: 0, x: 1500, y: 0 }, yards: 80, total: 1, truncated: false, error: null,
    units: [{ guid: "0xF1", kind: "unit", name: "Invented Wolf", level: 5, x: 1510, y: 5, reaction: "hostile", dead: false, combat: false, quest: null, npc: [], critter: false }],
  });
  expect(((await (await fetch(`${base}/api/agents/AGENTOLD/nearby`)).json()) as { state: string }).state).toBe("unsupported");
  expect((await fetch(`${base}/api/agents/NOBODY/nearby`)).status).toBe(404);
});

test("exporting maps is a change: the console's token, origin and JSON, then the exporter into the cache", async () => {
  expect((await fetch(`${base}/api/maps/export`, { method: "POST" })).status).toBe(403);
  const page = await (await fetch(`${base}/`)).text();
  const consoleToken = /name="console-token" content="([0-9a-f]+)"/.exec(page)![1]!;
  const headers = { Origin: base, "X-Console-Token": consoleToken, "Content-Type": "application/json" };
  expect((await fetch(`${base}/api/maps/export`, { method: "POST", headers: { ...headers, Origin: "http://evil.example" }, body: "{}" })).status).toBe(403);
  const started = await fetch(`${base}/api/maps/export`, { method: "POST", headers, body: "{}" });
  expect(started.status).toBe(202);
  expect(((await started.json()) as { export: { running: boolean } }).export.running).toBe(true);
  expect(exports).toEqual([["/fake/wrathplus", "maps", "export", "--out", cache]]);
  expect((await fetch(`${base}/api/maps/export`, { method: "PUT", headers, body: "{}" })).status).toBe(405);
});

test("the exporter is the client the Manager would launch, on the install it would use", () => {
  const bin = join(home, "wrathplus");
  writeFileSync(bin, "#!/bin/sh\n", { mode: 0o755 });
  expect(mapExportCommand(home, { WRATHPLUS_CLIENT: bin, WOW_DATA: "/games/Data" })).toEqual({
    command: [bin], env: { WOW_DATA: "/games/Data", WOW_CLIENT_PROFILE: "wrath", WOW_LOCALE: "enUS" },
  });
  writeFileSync(join(home, "manager.json"), JSON.stringify({ data: "/managed/Data", locale: "frFR", repo: home, target: join(home, "target") }));
  expect(mapExportCommand(home, { WRATHPLUS_CLIENT: bin })).toMatchObject({ env: { WOW_DATA: "/managed/Data", WOW_LOCALE: "frFR" } });
  expect(mapExportCommand(home, {})).toMatchObject({ error: expect.stringContaining("No client to export with") });
});
