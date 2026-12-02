// The map cache and the nearby reader on synthetic data: an invented index and a PNG of a few bytes
// (no game file), a fake exporter, and fake control-port answers.
import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MapCache, mapCacheDir, type MapsAnswer, parseIndex, type Runner } from "../maps.ts";
import { NearbyReader, unitsFromClient, yardsOf } from "../nearby.ts";

const AREA = { id: 1, name: "Testland", map: 0, area: 0, kind: "continent", continent: "Testland", left: 4000, right: -2000, top: 3000, bottom: -1000, image: "Testland.png", source: "aa" };
const INDEX = { version: 1, width: 1002, height: 668, maps: [AREA, { ...AREA, id: 2, name: "Bare", kind: "zone", area: 7, image: null, source: null }] };

function cache(index: unknown = INDEX): string {
  const home = mkdtempSync(join(tmpdir(), "wp-maps-"));
  const dir = join(home, "cache", "maps");
  mkdirSync(dir, { recursive: true });
  if (index) writeFileSync(join(dir, "worldmaparea.json"), JSON.stringify(index));
  writeFileSync(join(dir, "Testland.png"), new Uint8Array([0x89, 0x50, 0x4e, 0x47]));
  writeFileSync(join(home, "secret.png"), "not art");
  return home;
}
const how = () => ({ command: ["/bin/wrathplus"], env: { WOW_DATA: "/data" } });
const route = (m: MapCache, path: string) => m.route(new URL(`http://127.0.0.1${path}`));

test("the cache is the named folder, else cache/maps in the state home", () => {
  expect(mapCacheDir("/state", {})).toEqual({ dir: "/state/cache/maps", from: "state home" });
  expect(mapCacheDir("/state", { WRATHPLUS_MAP_CACHE: " " })).toEqual({ dir: "/state/cache/maps", from: "state home" });
  expect(mapCacheDir("/state", { WRATHPLUS_MAP_CACHE: "/shared/maps" })).toEqual({ dir: "/shared/maps", from: "env" });
});

test("an index is read row by row: rows that do not fit are left out, a wrong version is refused", () => {
  const parsed = parseIndex(JSON.stringify({ ...INDEX, maps: [...INDEX.maps, { ...AREA, name: "../up" }, { ...AREA, left: "x" }, { ...AREA, image: "Other.png" }] }));
  expect(parsed.maps.map((m) => m.name)).toEqual(["Testland", "Bare"]);
  expect(() => parseIndex(JSON.stringify({ ...INDEX, version: 2 }))).toThrow("index version 2");
  expect(() => parseIndex("{}")).toThrow();
});

test("the index and the art are served read-only, only by names the index lists with art", async () => {
  const home = cache();
  const maps = new MapCache(home, how, undefined, {});
  const answer = (await route(maps, "/api/maps")!.json()) as MapsAnswer;
  expect(answer.cache).toBe(join(home, "cache", "maps"));
  expect(answer.index?.maps.length).toBe(2);
  expect(answer.problem).toBeNull();
  expect(answer.canExport).toBe(true);
  const png = route(maps, "/api/maps/art/Testland.png?v=aa")!;
  expect(png.status).toBe(200);
  expect(png.headers.get("Content-Type")).toBe("image/png");
  expect(png.headers.get("Cache-Control")).toContain("immutable");
  expect([...new Uint8Array(await png.arrayBuffer())]).toEqual([0x89, 0x50, 0x4e, 0x47]);
  for (const bad of ["Bare.png", "Nowhere.png", "..%2Fsecret.png", "%2E%2E%2F%2E%2E%2Fsecret.png", "Testland.jpg"]) {
    expect(route(maps, `/api/maps/art/${bad}`)!.status).toBe(404);
  }
  expect(route(maps, "/api/agents")).toBeNull();
});

test("without an index the answer says why; an unreadable one too", () => {
  expect(new MapCache(cache(null), how, undefined, {}).answer().problem).toBe("The map art has not been exported yet.");
  const home = cache();
  writeFileSync(join(home, "cache", "maps", "worldmaparea.json"), "{ not json");
  expect(new MapCache(home, how, undefined, {}).answer().problem).toContain("could not be read");
  const none = new MapCache(home, () => ({ error: "No client to export with." }), undefined, {}).answer();
  expect([none.canExport, none.exportHint]).toEqual([false, "No client to export with."]);
});

test("an export runs the client into this cache, one at a time, and keeps its last word", async () => {
  const home = cache(null);
  const calls: { command: string[]; env: Record<string, string> }[] = [];
  let finish!: (r: { code: number; out: string }) => void;
  const runner: Runner = (command, env) => { calls.push({ command, env }); return new Promise((r) => (finish = r)); };
  const maps = new MapCache(home, how, runner, {});
  const first = maps.start();
  expect(first.started).toBe(true);
  expect(maps.start()).toEqual({ started: false, error: "An export is already running." });
  expect(maps.answer().export.running).toBe(true);
  const dir = join(home, "cache", "maps");
  expect(calls).toEqual([{ command: ["/bin/wrathplus", "maps", "export", "--out", dir], env: { WOW_DATA: "/data", WRATHPLUS_MAP_CACHE: dir } }]);
  writeFileSync(join(dir, "worldmaparea.json"), JSON.stringify(INDEX));
  finish({ code: 0, out: "maps: 1 written, 0 up to date, 1 without art, 0 failed, index written\n" });
  await first.done;
  const after = maps.answer();
  expect(after.export.running).toBe(false);
  expect(after.export.last).toMatchObject({ ok: true, message: "maps: 1 written, 0 up to date, 1 without art, 0 failed, index written" });
  expect(after.index?.maps.length).toBe(2);
  // A failure is kept with what the exporter said.
  const again = maps.start();
  finish({ code: 1, out: "wrathplus maps: no WoW install found\n" });
  await again.done;
  expect(maps.answer().export.last).toMatchObject({ ok: false, message: "wrathplus maps: no WoW install found" });
  expect(new MapCache(home, () => ({ error: "nope" }), runner, {}).start()).toEqual({ started: false, error: "nope" });
});

// `GET /nearby` as crates/wrathplus-agent/src/console.rs answers it, with invented units.
const NEARBY = {
  me: { map: 0, x: 1, y: 2, z: 3, facing: 0 }, yards: 120, total: 4, truncated: false, cinematic: false,
  objects: [
    { guid: "0xF1", kind: "unit", name: "Invented Wolf", level: 5, x: 10, y: 20, z: 0, distance: 9.5, reaction: "hostile", in_combat: true },
    { guid: "0x01", kind: "player", name: "Testa", level: 7, x: 11, y: 21, z: 0, distance: 3, reaction: "friendly", dead: true },
    { guid: "0xF2", kind: "unit", name: "Clerk", x: 12, y: 22, z: 0, distance: 4, reaction: "friendly", npc: ["vendor"], quest: "available", critter: true },
    { guid: "0xF3", kind: "gameobject", name: "Crate", x: 13, y: 23, z: 0, distance: 5 },
    { guid: "0xF4", kind: "unit", y: 5 },
  ],
};

test("the client's /nearby becomes units and players; game objects and unplaced rows are left out", () => {
  const read = unitsFromClient(NEARBY)!;
  expect([read.yards, read.total, read.truncated]).toEqual([120, 4, false]);
  // Where the client was when it looked, so the page can refuse an answer from another map.
  expect(read.me).toEqual({ map: 0, x: 1, y: 2 });
  expect(unitsFromClient({ ...NEARBY, me: null })!.me).toBeNull();
  expect(read.units).toEqual([
    { guid: "0xF1", kind: "unit", name: "Invented Wolf", level: 5, x: 10, y: 20, reaction: "hostile", dead: false, combat: true, quest: null, npc: [], critter: false },
    { guid: "0x01", kind: "player", name: "Testa", level: 7, x: 11, y: 21, reaction: "friendly", dead: true, combat: false, quest: null, npc: [], critter: false },
    { guid: "0xF2", kind: "unit", name: "Clerk", level: null, x: 12, y: 22, reaction: "friendly", dead: false, combat: false, quest: "available", npc: ["vendor"], critter: true },
  ]);
  expect(unitsFromClient({ error: "x" })).toBeNull();
  expect([yardsOf(null), yardsOf("50"), yardsOf("9000"), yardsOf("-3"), yardsOf("x")]).toEqual([120, 50, 500, 120, 120]);
});

test("a client without /nearby is believed for five minutes; no answer is offline, not unsupported", async () => {
  const reader = new NearbyReader();
  let asked = 0;
  const missing = () => { asked++; return Promise.resolve(new Response("not found", { status: 404 })); };
  expect((await reader.read("A", missing, 120, 0)).state).toBe("unsupported");
  expect((await reader.read("A", missing, 120, 60_000)).state).toBe("unsupported");
  expect(asked).toBe(1);
  await reader.read("A", missing, 120, 6 * 60_000);
  expect(asked).toBe(2);
  const ok = (path: string) => { expect(path).toBe("/nearby?yards=80"); return Promise.resolve(Response.json(NEARBY)); };
  expect((await reader.read("B", ok, 80)).units.length).toBe(3);
  expect(await reader.read("C", () => Promise.reject(new Error("refused")), 80)).toMatchObject({ state: "offline", error: "The client did not answer." });
  expect(await reader.read("D", () => null, 80)).toMatchObject({ state: "offline" });
  const busy = () => Promise.resolve(Response.json({ error: "the game loop is busy" }, { status: 503 }));
  expect(await reader.read("E", busy, 80)).toMatchObject({ state: "offline", error: "the game loop is busy" });
});
