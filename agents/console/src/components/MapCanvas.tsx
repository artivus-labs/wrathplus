// Adapted from WrathBench (https://github.com/Shard/WrathBench, af4f754), `dashboard/src/pages/MapPage.tsx`.
// MIT License, Copyright (c) 2026 Mark Beukers. The full notice is in
// third_party/wrathbench/LICENSE; what changed is recorded in third_party/wrathbench/WRATHPLUS.md.
//
// The map surface both maps share, after WrathBench's map page: two
// stacked canvases, each redrawn only when what it shows has changed. The ground (the painted art,
// from a `GroundSource`) redraws when the view, the stage, the map or an image landing changes it
// (`layerDue`); the marks (the caller's `drawMarks`) when the view or `marksRev` changes. Over both,
// DOM markers placed with `project`, so they stay buttons: focusable, labelled, hoverable.
// Drag to pan, wheel or pinch to zoom, double-click or double-tap to zoom in.

import { createEffect, createSignal, type JSX, onCleanup, onMount } from "solid-js";
import { type Box, clampView, fitTo, isDoubleTap, type LayerKey, layerDue, pinchView, type Screen, type Touch, type View, zoomAt } from "../lib/map/mapview";
import { type ArtEntry, browserArt } from "../lib/map/artcache";
import type { GroundLayer, GroundSource } from "../lib/map/atlas";

/** What a parent can do to the view. */
export interface MapControl {
  view: () => View;
  screen: () => Screen;
  set: (v: View) => void;
  fit: (box: Box, cover?: boolean) => void;
  zoomBy: (factor: number) => void;
}

/** Images by URL, shared by every map on the page (a few dozen at most: one per map with art);
 *  each map is told when one it asked for lands or fails, and failures are retried (`artcache.ts`). */
const ART = browserArt();

/** The image with its edges faded out (8% of each side), so zone art blends into the continent's. */
function feathered(a: ArtEntry<HTMLImageElement>): HTMLCanvasElement {
  if (a.derived) return a.derived as HTMLCanvasElement;
  const img = a.image!;
  const c = document.createElement("canvas");
  c.width = img.naturalWidth;
  c.height = img.naturalHeight;
  const ctx = c.getContext("2d")!;
  ctx.drawImage(img, 0, 0);
  ctx.globalCompositeOperation = "destination-in";
  for (const horizontal of [true, false]) {
    const len = horizontal ? c.width : c.height;
    const g = horizontal ? ctx.createLinearGradient(0, 0, len, 0) : ctx.createLinearGradient(0, 0, 0, len);
    g.addColorStop(0, "rgba(0,0,0,0)");
    g.addColorStop(0.08, "rgba(0,0,0,1)");
    g.addColorStop(0.92, "rgba(0,0,0,1)");
    g.addColorStop(1, "rgba(0,0,0,0)");
    ctx.fillStyle = g;
    ctx.fillRect(0, 0, c.width, c.height);
  }
  a.derived = c;
  return c;
}

export function MapCanvas(p: {
  map: number;
  ground: GroundSource;
  /** The box "zoom 1" means (a continent's or a zone's art) and the box the view is kept inside. */
  home: Box;
  bounds: Box;
  /** The first view, once the stage has a size; else the home box, filled. */
  initial?: (screen: Screen) => View;
  /** Called with the control once mounted. */
  control?: (c: MapControl) => void;
  drawMarks?: (ctx: CanvasRenderingContext2D, view: View, screen: Screen) => void;
  /** Bump to redraw the marks. */
  marksRev?: number;
  /** Changes when the ground source would draw something else for the same view. */
  groundRev?: unknown;
  /** Pointer over the stage (not over a marker), in stage pixels; null when it leaves. */
  onPointer?: (at: { sx: number; sy: number } | null) => void;
  onView?: (v: View, zoom: number) => void;
  label: string;
  children?: (view: () => View, screen: () => Screen) => JSX.Element;
}) {
  let host!: HTMLDivElement, groundEl!: HTMLCanvasElement, marksEl!: HTMLCanvasElement;
  const [screen, setScreen] = createSignal<Screen>({ w: 0, h: 0 });
  const [view, setRawView] = createSignal<View>({ scale: 1, ox: 0, oy: 0 });
  const [rev, setRev] = createSignal(0);
  let started = false;
  const homeScale = () => fitTo(screen(), p.home, true).scale;
  const setView = (v: View) => setRawView(clampView(v, screen(), p.bounds));

  const control: MapControl = {
    view, screen, set: setView,
    fit: (box, cover = false) => setView(fitTo(screen(), box, cover)),
    zoomBy: (f) => setView(zoomAt(view(), screen().w / 2, screen().h / 2, f)),
  };

  onMount(() => {
    const ro = new ResizeObserver(() => {
      const s = { w: host.clientWidth, h: host.clientHeight };
      if (s.w === 0 || s.h === 0) return;
      setScreen(s);
      if (!started) {
        started = true;
        setView(p.initial ? p.initial(s) : fitTo(s, p.home, true));
      } else setView(view());
    });
    ro.observe(host);
    // Not through Solid's delegation: the wheel must be able to stop the page scrolling, and a drag
    // that ends over a marker must not click it (capture runs before the marker's own handler).
    host.addEventListener("wheel", onWheel, { passive: false });
    host.addEventListener("click", onClickCapture, true);
    onCleanup(() => { ro.disconnect(); host.removeEventListener("wheel", onWheel); host.removeEventListener("click", onClickCapture, true); });
    p.control?.(control);
  });

  createEffect(() => p.onView?.(view(), view().scale / Math.max(1e-9, homeScale())));

  // One frame at most per change; each canvas draws only when its key says so.
  let lastGround: LayerKey | null = null;
  let frame = 0;
  const schedule = () => { if (!frame) frame = requestAnimationFrame(draw); };
  onCleanup(() => cancelAnimationFrame(frame));

  function sized(c: HTMLCanvasElement, s: Screen): CanvasRenderingContext2D {
    const dpr = window.devicePixelRatio || 1;
    const w = Math.round(s.w * dpr), h = Math.round(s.h * dpr);
    if (c.width !== w || c.height !== h) { c.width = w; c.height = h; }
    const ctx = c.getContext("2d")!;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    return ctx;
  }

  // Every image this map asked for tells it when it lands, fails or lands on a retry.
  const wanted = new Set<string>();
  const landed = () => setRev((r) => r + 1);
  onCleanup(() => { for (const src of wanted) ART.release(src, landed); });
  function art(layer: GroundLayer): HTMLImageElement | HTMLCanvasElement | null {
    wanted.add(layer.src);
    const a = ART.get(layer.src, landed);
    if (a.state !== "ok") return null;
    return layer.feather ? feathered(a) : a.image;
  }

  function draw() {
    frame = 0;
    const s = screen(), v = view();
    if (s.w === 0) return;
    const key: LayerKey = { ...v, ...s, map: p.map, rev: rev() };
    if (layerDue(lastGround, key)) {
      lastGround = key;
      const ctx = sized(groundEl, s);
      ctx.clearRect(0, 0, s.w, s.h);
      ctx.imageSmoothingQuality = "high";
      const zoom = v.scale / Math.max(1e-9, homeScale());
      for (const layer of p.ground.layers(p.map, v, zoom)) {
        const img = art(layer);
        if (!img || layer.alpha <= 0.02) continue;
        ctx.globalAlpha = layer.alpha >= 0.98 ? 1 : layer.alpha;
        const b = layer.box;
        ctx.drawImage(img, b.x0 * v.scale + v.ox, b.y0 * v.scale + v.oy, (b.x1 - b.x0) * v.scale, (b.y1 - b.y0) * v.scale);
      }
      ctx.globalAlpha = 1;
    }
    const mctx = sized(marksEl, s);
    mctx.clearRect(0, 0, s.w, s.h);
    p.drawMarks?.(mctx, v, s);
  }

  createEffect(() => { view(); screen(); rev(); void p.map; void p.marksRev; schedule(); });
  createEffect(() => { void p.ground; void p.groundRev; setRev((r) => r + 1); });

  // Pointers: one drags, two pinch; measured from where the gesture started.
  const down = new Map<number, Touch>();
  let gesture: { view: View; from: Touch[] } | null = null;
  let moved = 0;
  let lastTap: (Touch & { t: number }) | null = null;
  const at = (e: PointerEvent | WheelEvent | MouseEvent): Touch => {
    const r = host.getBoundingClientRect();
    return { x: e.clientX - r.left, y: e.clientY - r.top };
  };
  const begin = () => { gesture = { view: view(), from: [...down.values()] }; };
  const onDown = (e: PointerEvent) => {
    if (e.button !== 0) return;
    down.set(e.pointerId, at(e));
    moved = 0;
    begin();
  };
  const onMove = (e: PointerEvent) => {
    const t = at(e);
    if (!down.has(e.pointerId)) {
      if ((e.target as HTMLElement).closest?.(".map-hit")) p.onPointer?.(null);
      else p.onPointer?.({ sx: t.x, sy: t.y });
      return;
    }
    down.set(e.pointerId, t);
    if (!gesture) return;
    const now = [...down.values()];
    if (now.length >= 2 && gesture.from.length >= 2) {
      setView(pinchView(gesture.view, [gesture.from[0]!, gesture.from[1]!], [now[0]!, now[1]!]));
      moved += 10;
    } else if (now.length === 1 && gesture.from.length === 1) {
      const dx = now[0]!.x - gesture.from[0]!.x, dy = now[0]!.y - gesture.from[0]!.y;
      moved = Math.max(moved, Math.hypot(dx, dy));
      if (moved > 3) {
        // Captured only once it is a drag, so a press on a marker still clicks it.
        if (!host.hasPointerCapture(e.pointerId)) host.setPointerCapture(e.pointerId);
        setView({ ...gesture.view, ox: gesture.view.ox + dx, oy: gesture.view.oy + dy });
      }
    }
  };
  const onUp = (e: PointerEvent) => {
    const t = at(e);
    down.delete(e.pointerId);
    if (down.size > 0) begin();
    else gesture = null;
    if (e.pointerType === "touch" && moved < 4) {
      const tap = { ...t, t: performance.now() };
      if (isDoubleTap(lastTap, tap)) { setView(zoomAt(view(), t.x, t.y, 2)); lastTap = null; } else lastTap = tap;
    }
  };
  // A drag that ends over a marker is not a click on it.
  const onClickCapture = (e: MouseEvent) => { if (moved > 3) { e.stopPropagation(); e.preventDefault(); moved = 0; } };
  const onWheel = (e: WheelEvent) => {
    e.preventDefault();
    const t = at(e);
    setView(zoomAt(view(), t.x, t.y, Math.exp(-e.deltaY * (e.deltaMode === 1 ? 0.05 : 0.0018))));
  };
  const onDbl = (e: MouseEvent) => {
    if ((e.target as HTMLElement).closest?.(".map-hit")) return;
    const t = at(e);
    setView(zoomAt(view(), t.x, t.y, e.shiftKey ? 0.5 : 2));
  };
  const onKey = (e: KeyboardEvent) => {
    const step = 60;
    const v = view();
    const moves: Record<string, () => View> = {
      "+": () => zoomAt(v, screen().w / 2, screen().h / 2, 1.5), "=": () => zoomAt(v, screen().w / 2, screen().h / 2, 1.5),
      "-": () => zoomAt(v, screen().w / 2, screen().h / 2, 1 / 1.5),
      ArrowLeft: () => ({ ...v, ox: v.ox + step }), ArrowRight: () => ({ ...v, ox: v.ox - step }),
      ArrowUp: () => ({ ...v, oy: v.oy + step }), ArrowDown: () => ({ ...v, oy: v.oy - step }),
    };
    const go = moves[e.key];
    if (go && e.target === host) { e.preventDefault(); setView(go()); }
  };

  return (
    <div class="map-stage" ref={host} tabindex="0" role="application" aria-label={`${p.label}: drag to pan, wheel or +/− to zoom`}
      onPointerDown={onDown} onPointerMove={onMove} onPointerUp={onUp} onPointerCancel={onUp}
      onPointerLeave={() => p.onPointer?.(null)} onDblClick={onDbl} onKeyDown={onKey}>
      <canvas class="map-ground" ref={groundEl} aria-hidden="true" />
      <div class="map-vignette" aria-hidden="true" />
      <canvas class="map-marks" ref={marksEl} aria-hidden="true" />
      <div class="map-dom">{p.children?.(view, screen)}</div>
    </div>
  );
}
