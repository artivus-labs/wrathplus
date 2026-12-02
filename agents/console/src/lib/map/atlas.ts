// The exported map index (`GET /api/maps`, agents/console/server/maps.ts) as places: which continent
// and zone a world position is on, each map's art laid over its world rect in world pixels
// (`worldmap.ts`), and the layers the ground draws. Pure, so it is tested without a browser.
//
// The exporter's contract (DESIGN.md 4.6): `left`/`right` are world y and `top`/`bottom` world x at
// the art's edges, so a world point (x, y) is at art pixel
// ((left − y) / (left − right) × width, (top − x) / (top − bottom) × height). Laying the art over
// the world rect from `worldToPixel(top, left)` to `worldToPixel(bottom, right)` puts every world
// point where that formula does (tests/map.test.ts holds the two to each other).

import type { MapArea, MapIndex } from "../../../server/maps";
import type { Box } from "./mapview";
import { worldToPixel } from "./worldmap";

export type { MapArea, MapIndex };

/** Where an agent is, as `/status.world` gives it. */
export interface WorldPos { map: number; x: number; y: number; z?: number; facing?: number | null; area_id?: number | null; zone_id?: number | null }

/** The continents' names as players know them, by map id; the art name elsewhere. */
const CONTINENT_LABEL: Record<number, string> = { 0: "Eastern Kingdoms", 1: "Kalimdor", 530: "Outland", 571: "Northrend" };
/** Map ids in the tab order players expect. */
const CONTINENT_ORDER = [0, 1, 530, 571];

/** Does a row have a usable rect (instance rows and some cities are all zeros)? */
export function hasRect(a: MapArea): boolean {
  return a.left !== a.right && a.top !== a.bottom && [a.left, a.right, a.top, a.bottom].every(Number.isFinite);
}

/** A world point's place in a row's art, 0..1 each way (outside the art below 0 or above 1). */
export function artFraction(a: MapArea, x: number, y: number): { u: number; v: number } {
  return { u: (a.left - y) / (a.left - a.right), v: (a.top - x) / (a.top - a.bottom) };
}

export function contains(a: MapArea, x: number, y: number): boolean {
  if (!hasRect(a)) return false;
  const { u, v } = artFraction(a, x, y);
  return u >= 0 && u <= 1 && v >= 0 && v <= 1;
}

/** A row's art rect in world pixels. */
export function artBox(a: MapArea): Box {
  const tl = worldToPixel(a.top, a.left);
  const br = worldToPixel(a.bottom, a.right);
  return { x0: Math.min(tl.px, br.px), y0: Math.min(tl.py, br.py), x1: Math.max(tl.px, br.px), y1: Math.max(tl.py, br.py) };
}

/** A box shrunk by a fraction of its size on each side (the parchment edge of continent art). */
export function inset(b: Box, fx: number, fy = fx): Box {
  const dx = (b.x1 - b.x0) * fx, dy = (b.y1 - b.y0) * fy;
  return { x0: b.x0 + dx, y0: b.y0 + dy, x1: b.x1 - dx, y1: b.y1 - dy };
}

export interface Continent { map: number; area: MapArea; label: string }

/** The continents with art, in the order players expect, then any others by map id. */
export function continents(index: MapIndex | null): Continent[] {
  const rows = (index?.maps ?? []).filter((a) => a.kind === "continent" && a.image && hasRect(a));
  const seen = new Set<number>();
  return rows
    .filter((a) => !seen.has(a.map) && seen.add(a.map))
    .map((a) => ({ map: a.map, area: a, label: CONTINENT_LABEL[a.map] ?? a.name }))
    .sort((p, q) => {
      const i = CONTINENT_ORDER.indexOf(p.map), j = CONTINENT_ORDER.indexOf(q.map);
      return (i < 0 ? 99 : i) - (j < 0 ? 99 : j) || p.map - q.map;
    });
}

/** The continent a position is drawn on: its map's continent, when the art covers it (the blood
 *  elf and draenei lands are on Outland's map id but off its art, and instances have none). */
export function continentOf(index: MapIndex | null, w: WorldPos | null | undefined): Continent | null {
  if (!w) return null;
  const c = continents(index).find((k) => k.map === w.map);
  return c && contains(c.area, w.x, w.y) ? c : null;
}

/**
 * The zone map for a position: the row for its `zone_id` on its map when that has art; else the
 * smallest zone with art on the map whose rect holds it; else null (the caller falls back to the
 * continent).
 */
export function zoneOf(index: MapIndex | null, w: WorldPos | null | undefined): MapArea | null {
  if (!w || !index) return null;
  const zones = index.maps.filter((a) => a.kind === "zone" && a.map === w.map && a.image && hasRect(a));
  const named = w.zone_id != null ? zones.find((a) => a.area === w.zone_id) : undefined;
  if (named) return named;
  const area = (a: MapArea) => Math.abs((a.left - a.right) * (a.top - a.bottom));
  return zones.filter((a) => contains(a, w.x, w.y)).sort((a, b) => area(a) - area(b))[0] ?? null;
}

/** One image the ground draws: which art, over which world-pixel box, how strongly, and whether
 *  its edges fade into what is under it. */
export interface GroundLayer { key: string; src: string; box: Box; alpha: number; feather: boolean }

/**
 * Where the ground's images come from. The painted art is the one source now; a minimap tile source
 * (WrathBench's `minimap/`) would add its tiles on the same world-pixel grid through this interface.
 */
export interface GroundSource {
  layers(map: number, view: { scale: number }, zoom: number): GroundLayer[];
}

/** The URL of a row's art: the fingerprint in it, so a new export is a new URL. */
export function artUrl(a: MapArea): string {
  return `/api/maps/art/${encodeURIComponent(a.image ?? `${a.name}.png`)}${a.source ? `?v=${a.source}` : ""}`;
}

/** Past this much zoom over the continent fit, zones get their own art (DESIGN.md 2.1). */
export const ZONE_ART_ZOOM = 5;

/**
 * The painted art: the continent, and over it the zones in `zones` (by art name) once the view is
 * `ZONE_ART_ZOOM` times the continent fit or closer, fading in over the first half step so the
 * swap is not a jump. `always` zones show at any zoom (the agent page's own zone).
 */
export function paintedArt(index: MapIndex | null, zones: () => { show: Set<string>; always?: Set<string> }): GroundSource {
  return {
    layers(map, _view, zoom) {
      const cont = continents(index).find((c) => c.map === map);
      const out: GroundLayer[] = [];
      if (cont) out.push({ key: cont.area.name, src: artUrl(cont.area), box: artBox(cont.area), alpha: 1, feather: false });
      const want = zones();
      const fade = Math.max(0, Math.min(1, (zoom - ZONE_ART_ZOOM * 0.8) / (ZONE_ART_ZOOM * 0.2)));
      for (const a of index?.maps ?? []) {
        if (a.kind !== "zone" || a.map !== map || !a.image || !hasRect(a)) continue;
        const always = want.always?.has(a.name) ?? false;
        if (!always && !(want.show.has(a.name) && fade > 0)) continue;
        out.push({ key: a.name, src: artUrl(a), box: artBox(a), alpha: always ? 1 : fade, feather: true });
      }
      return out;
    },
  };
}
