// The map maths without a browser: the projection against the exporter's own formula (a synthetic
// index; no game file), which map a position is drawn on, the view's limits, and clustering.
import { expect, test } from "bun:test";
import { artBox, artFraction, continentOf, continents, contains, type MapArea, type MapIndex, paintedArt, ZONE_ART_ZOOM, zoneOf } from "../src/lib/map/atlas";
import { cluster, clusterName, ringStops } from "../src/lib/map/cluster";
import { clampView, fitTo, headingOnScreen, hitTest, posesMoved, project, zoomAt } from "../src/lib/map/mapview";
import { pixelToWorld, worldToPixel } from "../src/lib/map/worldmap";

const row = (over: Partial<MapArea>): MapArea => ({
  id: 1, name: "Testland", map: 0, area: 0, kind: "continent", continent: "Testland",
  left: 4000, right: -2000, top: 3000, bottom: -1000, image: "Testland.png", source: "aa", ...over,
});
// An invented continent and two zones on map 0, a zone without art, an instance row of zeros, and a
// second continent on map 1.
const INDEX: MapIndex = {
  version: 1, width: 1002, height: 668,
  maps: [
    row({}),
    row({ id: 2, name: "Greenvale", kind: "zone", area: 12, left: 1000, right: -500, top: 2000, bottom: 1000, image: "Greenvale.png" }),
    row({ id: 3, name: "Smallglade", kind: "zone", area: 40, left: 400, right: 0, top: 1800, bottom: 1500, image: "Smallglade.png" }),
    row({ id: 4, name: "Nopaint", kind: "zone", area: 41, left: 3000, right: 2000, top: 0, bottom: -500, image: null, source: null }),
    row({ id: 5, name: "Hollow", kind: "zone", area: 99, map: 33, continent: null, left: 0, right: 0, top: 0, bottom: 0, image: null }),
    row({ id: 6, name: "Farshore", map: 1, continent: "Farshore", image: "Farshore.png" }),
  ],
};

test("art laid over its world rect puts every world point where the exporter's formula does", () => {
  for (const a of INDEX.maps.filter((m) => m.image)) {
    const box = artBox(a);
    for (const [x, y] of [[a.top, a.left], [a.bottom, a.right], [(a.top + a.bottom) / 2, (a.left + a.right) / 3], [a.top - 7.25, a.right + 13.5]] as const) {
      // The exporter: ((left − y) / (left − right) × width, (top − x) / (top − bottom) × height).
      const want = { u: (a.left - y) / (a.left - a.right), v: (a.top - x) / (a.top - a.bottom) };
      const p = worldToPixel(x, y);
      expect((p.px - box.x0) / (box.x1 - box.x0)).toBeCloseTo(want.u, 9);
      expect((p.py - box.y0) / (box.y1 - box.y0)).toBeCloseTo(want.v, 9);
      expect(artFraction(a, x, y).u).toBeCloseTo(want.u, 12);
    }
  }
  // The art's aspect survives: world yards are square in world pixels.
  const b = artBox(INDEX.maps[0]!);
  expect((b.x1 - b.x0) / (b.y1 - b.y0)).toBeCloseTo(6000 / 4000, 9);
});

test("world pixels round-trip, and the view's projection is one affine map", () => {
  const p = worldToPixel(-8913.2, 554.7);
  const w = pixelToWorld(p.px, p.py);
  expect(w.x).toBeCloseTo(-8913.2, 6);
  expect(w.y).toBeCloseTo(554.7, 6);
  const v = { scale: 0.25, ox: -40, oy: 12 };
  expect(project(v, -8913.2, 554.7)).toEqual({ sx: p.px * 0.25 - 40, sy: p.py * 0.25 + 12 });
  // Zooming about a point keeps the world point under it.
  const z = zoomAt(v, 100, 80, 3);
  const before = { x: (100 - v.ox) / v.scale, y: (80 - v.oy) / v.scale };
  expect((100 - z.ox) / z.scale).toBeCloseTo(before.x, 9);
  expect((80 - z.oy) / z.scale).toBeCloseTo(before.y, 9);
});

test("facing points the wedge the game's way: 0 is north (up), a quarter turn is west (left)", () => {
  const v = { scale: 1, ox: 0, oy: 0 };
  const north = headingOnScreen(v, 100, 100, 0);
  expect(north.dx).toBeCloseTo(0, 9);
  expect(north.dy).toBeCloseTo(-1, 9);
  const west = headingOnScreen(v, 100, 100, Math.PI / 2);
  expect(west.dx).toBeCloseTo(-1, 9);
  expect(west.dy).toBeCloseTo(0, 9);
});

test("the continent a position is drawn on, and its zone: by zone id, else the smallest holding it", () => {
  expect(continents(INDEX).map((c) => [c.map, c.label])).toEqual([[0, "Eastern Kingdoms"], [1, "Kalimdor"]]);
  const inGreen = { map: 0, x: 1500, y: 0, zone_id: 12 };
  expect(continentOf(INDEX, inGreen)?.map).toBe(0);
  expect(zoneOf(INDEX, inGreen)?.name).toBe("Greenvale");
  // No zone id (or one without art): the smallest zone with art whose rect holds it.
  expect(zoneOf(INDEX, { map: 0, x: 1600, y: 200, zone_id: null })?.name).toBe("Smallglade");
  expect(zoneOf(INDEX, { map: 0, x: -200, y: 2500, zone_id: 41 })).toBeNull();
  // Off the continent's art, or on a map without one (an instance): not on a map.
  expect(continentOf(INDEX, { map: 0, x: 9000, y: 0 })).toBeNull();
  expect(continentOf(INDEX, { map: 33, x: 0, y: 0 })).toBeNull();
  expect(contains(INDEX.maps[4]!, 0, 0)).toBe(false);
  expect(continentOf(null, inGreen)).toBeNull();
});

test("zone art joins the continent's past 5x, fading in; the agent page's zone always shows", () => {
  const src = paintedArt(INDEX, () => ({ show: new Set(["Greenvale"]), always: new Set(["Smallglade"]) }));
  const names = (zoom: number) => src.layers(0, { scale: 1 }, zoom).map((l) => [l.key, Math.round(l.alpha * 100) / 100]);
  expect(names(1)).toEqual([["Testland", 1], ["Smallglade", 1]]);
  expect(names(ZONE_ART_ZOOM * 0.9)).toEqual([["Testland", 1], ["Greenvale", 0.5], ["Smallglade", 1]]);
  expect(names(ZONE_ART_ZOOM)).toEqual([["Testland", 1], ["Greenvale", 1], ["Smallglade", 1]]);
  expect(src.layers(0, { scale: 1 }, 1)[0]!.src).toBe("/api/maps/art/Testland.png?v=aa");
});

test("the view keeps the art covering the stage: no zooming out past it, no panning off it", () => {
  const box = artBox(INDEX.maps[0]!);
  const screen = { w: 400, h: 300 };
  const fill = fitTo(screen, box, true);
  // Zoomed out too far: back to filling the stage.
  expect(clampView({ ...fill, scale: fill.scale / 4 }, screen, box).scale).toBeCloseTo(fill.scale, 9);
  // Panned off the left edge: pulled back so the art's left edge is at the stage's.
  const panned = clampView({ ...fill, scale: fill.scale * 2, ox: 5000 }, screen, box);
  expect(box.x0 * panned.scale + panned.ox).toBeCloseTo(0, 9);
  const top = clampView({ ...fill, scale: fill.scale * 2, oy: -1e7 }, screen, box);
  expect(box.y1 * top.scale + top.oy).toBeCloseTo(300, 9);
});

test("markers closer than 30 px cluster; far ones and the deepest zoom stay alone", () => {
  const pts = [
    { id: "a", sx: 100, sy: 100 }, { id: "b", sx: 110, sy: 104 }, { id: "c", sx: 125, sy: 100 },
    { id: "d", sx: 300, sy: 100 }, { id: "e", sx: 300, sy: 100 },
  ];
  const groups = cluster(pts);
  expect(groups.map((g) => g.members.map((m) => m.id))).toEqual([["a", "b", "c"], ["d", "e"]]);
  expect(groups[0]!.sx).toBeCloseTo((100 + 110 + 125) / 3, 9);
  expect(cluster(pts, 0).length).toBe(5);
  expect(cluster([]).length).toBe(0);
});

test("a cluster's ring is its state mix, and its name its members' group, else their place", () => {
  expect(ringStops(["world", "world", "dead", "combat"])).toBe("conic-gradient(var(--ok) 0deg 180deg, var(--warn) 180deg 270deg, var(--err) 270deg 360deg)");
  expect(ringStops([])).toBe("conic-gradient(var(--off) 0deg 360deg)");
  expect(clusterName(["Raid r3", "Raid r3", null], ["Blackrock"])).toBe("Raid r3");
  expect(clusterName([null, null], ["Brill", "Brill", "Undercity"])).toBe("Brill");
  expect(clusterName([], [])).toBe("Agents");
});

test("hit testing finds the nearest within reach; marks redraw only when one moved half a pixel", () => {
  const v = { scale: 1, ox: 0, oy: 0 };
  const units = [{ x: 0, y: 0, id: 1 }, { x: 0, y: -10, id: 2 }];
  const at = project(v, 0, 0);
  expect(hitTest(v, units, at.sx + 2, at.sy, 8)?.id).toBe(1);
  expect(hitTest(v, units, at.sx + 50, at.sy, 8)).toBeNull();
  const a = new Map([["self", { sx: 10, sy: 10, o: 0 }]]);
  expect(posesMoved(a, new Map([["self", { sx: 10.2, sy: 10, o: 0 }]]))).toBe(false);
  expect(posesMoved(a, new Map([["self", { sx: 10.6, sy: 10, o: 0 }]]))).toBe(true);
  expect(posesMoved(a, new Map([["self", { sx: 10, sy: 10, o: 0.2 }]]))).toBe(true);
  expect(posesMoved(a, new Map())).toBe(true);
});
