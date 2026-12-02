// Adapted from WrathBench (https://github.com/Shard/WrathBench, af4f754), `dashboard/src/lib/mapview.ts`.
// MIT License, Copyright (c) 2026 Mark Beukers. The full notice is in
// third_party/wrathbench/LICENSE; what changed is recorded in third_party/wrathbench/WRATHPLUS.md.
// Kept, as written: the one-affine-transform view, `project`, zooming about a point, the pinch and
// the double tap, the hit test, the heading on screen, and the redraw keys (`layerDue`,
// `posesMoved`). Changed: the scale limits (painted art, not minimap tiles), `fitTo` takes a box
// (a continent's or a zone's art) rather than a feed, and `clampView` (ours) keeps the art in view.
// Dropped: the tile pyramid, routes, trails and run identity, which this console does not draw.

/**
 * The map's view maths, with no canvas and no DOM, so placement and hit testing are testable
 * without a browser. The view is one affine transform on both axes:
 *
 *     screen = worldPixel * scale + offset
 *
 * where a world pixel is `worldToPixel`'s (`worldmap.ts`): one space per map id.
 */

import { TILE_PX, TILE_SIZE, worldToPixel } from "./worldmap";

/** Whole Azeroth (about 19,500 world pixels) fits a phone at this; anything smaller is nothing. */
export const MIN_SCALE = 0.004;
/** Zone art is about 0.8 art pixels per world pixel: past 4 it is only blur. The deepest zoom. */
export const MAX_SCALE = 4;

export interface View { scale: number; ox: number; oy: number }
export interface Screen { w: number; h: number }
/** Anything with a world position. */
export interface Placeable { x: number; y: number }
/** A box in world pixels. */
export interface Box { x0: number; y0: number; x1: number; y1: number }

export function clampScale(s: number): number {
  return Math.min(MAX_SCALE, Math.max(MIN_SCALE, s));
}

/** World (x, y) → screen pixels under a view. */
export function project(view: View, x: number, y: number): { sx: number; sy: number } {
  const p = worldToPixel(x, y);
  return { sx: p.px * view.scale + view.ox, sy: p.py * view.scale + view.oy };
}

/** A view centred on a world-pixel point at a given scale. */
export function centreOn(screen: Screen, px: number, py: number, scale: number): View {
  const s = clampScale(scale);
  return { scale: s, ox: screen.w / 2 - px * s, oy: screen.h / 2 - py * s };
}

/**
 * A view that fits a box. `cover` fills the screen (cropping the longer side), else the whole box
 * shows. A box with no size (one point) gets `fallback` scale rather than a division by zero.
 */
export function fitTo(screen: Screen, box: Box, cover = false, fallback = 1): View {
  const bw = box.x1 - box.x0, bh = box.y1 - box.y0;
  const sx = screen.w / bw, sy = screen.h / bh;
  const ok = Number.isFinite(sx) && Number.isFinite(sy) && bw > 0 && bh > 0;
  const scale = ok ? (cover ? Math.max(sx, sy) : Math.min(sx, sy)) : fallback;
  return centreOn(screen, (box.x0 + box.x1) / 2, (box.y0 + box.y1) / 2, scale);
}

/**
 * Keep `box` covering the screen where it can: never zoomed out past the box, never panned off its
 * edge. Along an axis where the box is smaller than the screen, it is centred.
 */
export function clampView(view: View, screen: Screen, box: Box): View {
  const min = Math.min(MAX_SCALE, Math.max(screen.w / (box.x1 - box.x0), screen.h / (box.y1 - box.y0)));
  const scale = Number.isFinite(min) && view.scale < min ? min : view.scale;
  const k = scale / view.scale;
  const axis = (o: number, lo: number, hi: number, size: number) => {
    const a = lo * scale, b = hi * scale;
    if (b - a <= size) return size / 2 - (a + b) / 2;
    return Math.min(-a, Math.max(size - b, o));
  };
  const cx = screen.w / 2, cy = screen.h / 2;
  const ox = cx - (cx - view.ox) * k, oy = cy - (cy - view.oy) * k;
  return { scale, ox: axis(ox, box.x0, box.x1, screen.w), oy: axis(oy, box.y0, box.y1, screen.h) };
}

/** Zoom about a screen point, keeping the world point under it in place. */
export function zoomAt(view: View, sx: number, sy: number, factor: number): View {
  const next = clampScale(view.scale * factor);
  return { scale: next, ox: sx - (sx - view.ox) * (next / view.scale), oy: sy - (sy - view.oy) * (next / view.scale) };
}

/** One finger on screen, in canvas pixels. */
export interface Touch { x: number; y: number }

/**
 * A two-finger pinch, measured from where it started rather than frame by frame, so rounding never
 * accumulates: the view scales by how far the fingers have spread, and the world point that was
 * under their midpoint follows the midpoint, which is a pan when the spread does not change.
 */
export function pinchView(start: View, from: readonly [Touch, Touch], to: readonly [Touch, Touch]): View {
  const d0 = Math.hypot(from[1].x - from[0].x, from[1].y - from[0].y);
  const d1 = Math.hypot(to[1].x - to[0].x, to[1].y - to[0].y);
  const factor = d0 < 1 ? 1 : d1 / d0;
  const m0 = { x: (from[0].x + from[1].x) / 2, y: (from[0].y + from[1].y) / 2 };
  const m1 = { x: (to[0].x + to[1].x) / 2, y: (to[0].y + to[1].y) / 2 };
  const z = zoomAt(start, m0.x, m0.y, factor);
  return { scale: z.scale, ox: z.ox + (m1.x - m0.x), oy: z.oy + (m1.y - m0.y) };
}

/** How close in time and place a second tap must land to zoom in, as a phone map does. */
const DOUBLE_TAP_MS = 300;
const DOUBLE_TAP_PX = 30;

export function isDoubleTap(prev: (Touch & { t: number }) | null, now: Touch & { t: number }): boolean {
  return prev !== null && now.t - prev.t <= DOUBLE_TAP_MS && Math.hypot(now.x - prev.x, now.y - prev.y) <= DOUBLE_TAP_PX;
}

/** World yards that project to one screen pixel under a scale (both axes alike). */
export function worldPerPixel(scale: number): number {
  return TILE_SIZE / (TILE_PX * scale);
}

/** Names of nearby units show unhovered from about 2.5 screen pixels a yard. */
const NEARBY_NAME_PX_PER_YD = 2.5;
export function nearbyNamesShown(scale: number): boolean {
  return 1 / worldPerPixel(scale) >= NEARBY_NAME_PX_PER_YD;
}

/** The nearest placeable within `radius` screen pixels, or null. */
export function hitTest<T extends Placeable>(view: View, list: readonly T[], sx: number, sy: number, radius = 18): T | null {
  let best: T | null = null;
  let bestD = radius * radius;
  for (const item of list) {
    const p = project(view, item.x, item.y);
    const d = (p.sx - sx) * (p.sx - sx) + (p.sy - sy) * (p.sy - sy);
    if (d <= bestD) {
      bestD = d;
      best = item;
    }
  }
  return best;
}

/**
 * The screen direction a world facing points in, as a unit vector. Projected rather than read as a
 * canvas angle, because the world's axes are not the screen's: +x is north and up the screen, +y is
 * west and to its left.
 */
export function headingOnScreen(view: View, x: number, y: number, o: number): { dx: number; dy: number } {
  const a = project(view, x, y);
  const b = project(view, x + Math.cos(o), y + Math.sin(o));
  const dx = b.sx - a.sx, dy = b.sy - a.sy;
  const len = Math.hypot(dx, dy);
  return len === 0 ? { dx: 0, dy: 0 } : { dx: dx / len, dy: dy / len };
}

/*
 * When the map redraws. The map keeps two canvases: the ground (the painted art) and, over it, the
 * marks (the nearby units and the heading). Each is redrawn only when what it shows has changed,
 * which keeps a still map from costing a frame sixty times a second.
 */

/** What one layer was last drawn for: the view, the stage, the map, and a revision its own events
 *  bump (an image landing, a resize). */
export interface LayerKey { scale: number; ox: number; oy: number; w: number; h: number; map: number; rev: number }

/** Whether a layer drawn for `last` has to be drawn again for `next`. */
export function layerDue(last: LayerKey | null, next: LayerKey): boolean {
  return (
    last === null || last.scale !== next.scale || last.ox !== next.ox || last.oy !== next.oy ||
    last.w !== next.w || last.h !== next.h || last.map !== next.map || last.rev !== next.rev
  );
}

/**
 * How far a mark has to move on screen, from where it was last drawn, before the map redraws for
 * it. Canvas antialiasing renders a half-pixel step as a shade, not a jump.
 */
export const MOVE_PX = 0.5;
/** How far from a marker's centre its heading reaches: a turn moves the tip by angle × this. */
const HEADING_REACH_PX = 16;

/** A mark as last drawn: where on screen, facing where. */
export interface DrawnPose { sx: number; sy: number; o: number | null }

function poseMoved(prev: DrawnPose, next: DrawnPose, px = MOVE_PX): boolean {
  if ((prev.o === null) !== (next.o === null)) return true;
  if (Math.hypot(next.sx - prev.sx, next.sy - prev.sy) >= px) return true;
  if (prev.o === null || next.o === null) return false;
  const turn = Math.abs(Math.atan2(Math.sin(next.o - prev.o), Math.cos(next.o - prev.o)));
  return turn * HEADING_REACH_PX >= px;
}

/** Whether the marks have changed enough since they were last drawn: one moved, came or went. */
export function posesMoved(prev: ReadonlyMap<string, DrawnPose>, next: ReadonlyMap<string, DrawnPose>, px = MOVE_PX): boolean {
  if (prev.size !== next.size) return true;
  for (const [id, pose] of next) {
    const was = prev.get(id);
    if (was === undefined || poseMoved(was, pose, px)) return true;
  }
  return false;
}
