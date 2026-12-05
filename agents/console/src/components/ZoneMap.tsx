// The unit and heading drawing (`drawMarks`, `drawSelf`) is adapted from WrathBench
// (https://github.com/Shard/WrathBench, af4f754), `dashboard/src/pages/MapPage.tsx`'s `drawNearby`
// and `drawHeading`. MIT License, Copyright (c) 2026 Mark Beukers; the full notice is in
// third_party/wrathbench/LICENSE, the changes in third_party/wrathbench/WRATHPLUS.md.
//
// The agent page's map (DESIGN.md 2.2): the zone under the player (its `/status.world` zone, else
// the zone whose art holds it, else the continent), the agent with its facing, what its client sees
// around it (`/nearby`: other console agents ringed in gold, players, and NPCs by reaction), and the
// other console agents on the same map. Drag, wheel and the buttons zoom and pan; the view follows
// the agent only when it walks out of the middle of the map. Units and the heading are drawn on the
// marks canvas (WrathBench's `drawNearby`/`drawHeading`, adapted); agents are buttons over it.

import { useNavigate } from "@solidjs/router";
import { createEffect, createMemo, createResource, createSignal, For, on, onCleanup, Show, untrack } from "solid-js";
import { BADGE, classColor } from "../lib/format";
import { artBox, continentOf, paintedArt, zoneOf } from "../lib/map/atlas";
import { centreOn, type DrawnPose, fitTo, headingOnScreen, hitTest, nearbyNamesShown, project, type Screen, type View } from "../lib/map/mapview";
import { type MarksDrawn, marksDue, marksKey, NearbyFeed } from "../lib/map/nearbyfeed";
import { TILE_PX, TILE_SIZE, worldToPixel } from "../lib/map/worldmap";
import { api } from "../lib/api";
import type { AgentSummary, NearbyAnswer, NearbyUnit } from "../lib/types";
import { Icon } from "./Icon";
import { MapCanvas, type MapControl } from "./MapCanvas";
import { MapMissing, useMaps } from "./MapCache";

const NEARBY_MS = 2000;
const OTHERS_MS = 5000;
const YARDS = 120;
/** At first, centred on the agent: close enough that the nearby radius spans about a third of the
 *  map (`NEAR_SHARE` of its height), but never closer than `START_MAX` (the art turns to blur) nor
 *  further out than the zone filling the map `START_ZOOM` times over. */
const START_ZOOM = 2.5;
const NEAR_SHARE = 0.6;
const START_MAX = 1.1;

type UnitClass = "player" | "hostile" | "neutral" | "friendly" | "dead" | "critter";
const UNIT_COLOR: Record<UnitClass, string> = {
  player: "#7aa2f7", hostile: "#f7768e", neutral: "#e0af68", friendly: "#9ece6a", dead: "#858f9e", critter: "#5b6472",
};
export function unitClass(u: NearbyUnit): UnitClass {
  if (u.dead) return "dead";
  if (u.kind === "player") return "player";
  if (u.critter) return "critter";
  return u.reaction ?? "neutral";
}
const QUEST_MARK: Record<string, string> = { available: "!", reward: "?", incomplete: "?", available_low: "!" };

export function ZoneMap(p: {
  a: Pick<AgentSummary, "id" | "name" | "badge" | "status">;
  nearby?: (id: string, yards: number) => Promise<NearbyAnswer>;
  showOthers?: boolean;
}) {
  const navigate = useNavigate();
  const { maps, mutate } = useMaps();
  const index = () => maps.latest?.index ?? null;
  const status = () => p.a.status;
  const world = () => status()?.world ?? null;
  const zone = createMemo(() => zoneOf(index(), world()));
  const cont = createMemo(() => continentOf(index(), world()));
  const area = () => zone() ?? cont()?.area ?? null;
  const live = () => p.a.badge !== "offline" && p.a.badge !== "stale";
  const fetchNearby = () => p.nearby ?? api.nearby;
  const showOthers = () => p.showOthers ?? true;

  // The other agents, for those on the same map; and what the client sees around it.
  const [others, { refetch: refetchOthers }] = createResource(showOthers, (on) => (on ? api.agents() : Promise.resolve([])));
  // `/nearby` belongs to the agent and the map it was asked on (`NearbyFeed`): a switch drops what
  // is held, and an answer to a request from before the switch, or from somewhere else, is ignored.
  const feed = new NearbyFeed();
  const [near, setNear] = createSignal<NearbyAnswer | null>(null);
  const [hoverUnit, setHoverUnit] = createSignal<NearbyUnit | null>(null);
  const forget = () => { setNear(null); setHoverUnit(null); };
  createEffect(() => {
    const w = world();
    if (feed.switchTo(w ? { agent: p.a.id, map: w.map } : null)) forget();
  });
  createEffect(() => { if (!live()) { feed.clear(); forget(); } });
  createEffect(on(() => p.a.id, () => centre(), { defer: true }));
  let inFlight: number | null = null;
  const ask = async () => {
    const ticket = feed.begin();
    if (!ticket || document.hidden || !live() || inFlight === ticket.generation) return;
    inFlight = ticket.generation;
    try {
      const answer = await fetchNearby()(ticket.identity.agent, YARDS);
      if (feed.land(ticket, answer, untrack(world))) {
        setNear(answer);
        setHoverUnit((h) => (h && answer.units.find((u) => u.guid === h.guid)) || null);
      }
    } catch {
      // The console server did not answer; the next poll tries again.
    } finally {
      if (inFlight === ticket.generation) inFlight = null;
    }
  };
  queueMicrotask(() => void ask());
  const timers = [setInterval(ask, NEARBY_MS), ...(showOthers() ? [setInterval(() => refetchOthers(), OTHERS_MS)] : [])];
  onCleanup(() => timers.forEach(clearInterval));

  const agentNames = createMemo(() => new Set((others.latest ?? []).map((o) => o.status?.player?.name).filter((n): n is string => !!n)));
  const mates = createMemo(() => (showOthers() ? (others.latest ?? []).filter((o) => o.id !== p.a.id && o.status?.world && o.status.world.map === world()?.map) : []));
  const units = createMemo(() => (near()?.state === "ok" ? near()!.units : []).filter((u) => !(u.kind === "player" && agentNames().has(u.name ?? ""))));

  const [marksRev, setMarksRev] = createSignal(0);
  const [ctl, setCtl] = createSignal<MapControl>();
  // Redraw the marks when a unit's look changed or a mark moved enough to show (`marksDue`).
  let lastDrawn: MarksDrawn | null = null;
  const poses = (v: View) => {
    const m = new Map<string, DrawnPose>();
    const w = world();
    if (w) m.set("self", { ...project(v, w.x, w.y), o: w.facing });
    for (const u of units()) m.set(`${u.guid}:${unitClass(u)}`, { ...project(v, u.x, u.y), o: null });
    return m;
  };
  const drawnFor = (v: View): MarksDrawn => ({ key: marksKey(units(), unitClass), poses: poses(v) });
  createEffect(on([units, world, ctl], () => {
    const c = ctl();
    if (c && marksDue(lastDrawn, drawnFor(untrack(c.view)))) setMarksRev((r) => r + 1);
  }));
  const centre = () => {
    const w = world(), c = ctl();
    if (!w || !c) return;
    const px = worldToPixel(w.x, w.y);
    c.set(centreOn(c.screen(), px.px, px.py, c.view().scale));
  };
  // Follow the agent only when it walks out of the middle of the map (not when the view moves).
  createEffect(on(world, (w) => {
    const c = untrack(ctl);
    if (!w || !c) return;
    const s = c.screen(), q = project(untrack(c.view), w.x, w.y);
    if (q.sx < s.w * 0.15 || q.sx > s.w * 0.85 || q.sy < s.h * 0.15 || q.sy > s.h * 0.85) centre();
  }));

  function drawMarks(ctx: CanvasRenderingContext2D, v: View, s: Screen) {
    lastDrawn = drawnFor(v);
    const shown = units().map((u) => ({ u, ...project(v, u.x, u.y) })).filter((d) => d.sx > -20 && d.sy > -20 && d.sx < s.w + 20 && d.sy < s.h + 20);
    const r = 3;
    for (const cls of ["critter", "friendly", "neutral", "player", "hostile"] as const) {
      ctx.beginPath();
      for (const d of shown) if (unitClass(d.u) === cls) { ctx.moveTo(d.sx + r, d.sy); ctx.arc(d.sx, d.sy, cls === "critter" ? 2 : r, 0, Math.PI * 2); }
      ctx.fillStyle = UNIT_COLOR[cls];
      ctx.fill();
    }
    ctx.beginPath();
    for (const d of shown) if (d.u.dead) { ctx.moveTo(d.sx + r, d.sy); ctx.arc(d.sx, d.sy, r, 0, Math.PI * 2); }
    ctx.lineWidth = 1;
    ctx.strokeStyle = UNIT_COLOR.dead;
    ctx.stroke();
    ctx.font = "600 11px Inter Variable, ui-sans-serif, sans-serif";
    ctx.textAlign = "center";
    ctx.fillStyle = "#e0af68";
    for (const d of shown) if (d.u.quest && QUEST_MARK[d.u.quest]) ctx.fillText(QUEST_MARK[d.u.quest]!, d.sx, d.sy - r - 3);
    if (nearbyNamesShown(v.scale)) drawNames(ctx, shown);
    const w = world();
    if (w) drawSelf(ctx, v, w.x, w.y, w.facing);
  }

  /** Names beside the dots, players first, none overlapping another (greedy, at most 40). */
  function drawNames(ctx: CanvasRenderingContext2D, shown: { u: NearbyUnit; sx: number; sy: number }[]) {
    ctx.font = "11px Inter Variable, ui-sans-serif, sans-serif";
    ctx.textAlign = "left";
    ctx.textBaseline = "middle";
    const taken: { x: number; y: number; w: number; h: number }[] = [];
    const rank = (u: NearbyUnit) => (u.kind === "player" ? 0 : u.quest ? 1 : u.reaction === "hostile" ? 2 : 3);
    for (const d of [...shown].sort((a, b) => rank(a.u) - rank(b.u)).slice(0, 80)) {
      if (!d.u.name || unitClass(d.u) === "critter" || taken.length >= 40) continue;
      const box = { x: d.sx + 6, y: d.sy - 7, w: ctx.measureText(d.u.name).width + 6, h: 14 };
      if (taken.some((t) => t.x < box.x + box.w && box.x < t.x + t.w && t.y < box.y + box.h && box.y < t.y + t.h)) continue;
      taken.push(box);
      ctx.fillStyle = "rgba(15,18,22,0.72)";
      ctx.fillRect(box.x, box.y, box.w, box.h);
      ctx.fillStyle = "#e4e8ee";
      ctx.fillText(d.u.name, box.x + 3, box.y + 7.5);
    }
  }

  /** The agent: its class colour ringed in white, with a wedge pointing where it faces. */
  function drawSelf(ctx: CanvasRenderingContext2D, v: View, x: number, y: number, facing: number) {
    const q = project(v, x, y);
    const R = 7;
    const d = headingOnScreen(v, x, y, facing);
    if (d.dx !== 0 || d.dy !== 0) {
      const tip = R + 9, base = R + 1, half = 5;
      ctx.beginPath();
      ctx.moveTo(q.sx + d.dx * tip, q.sy + d.dy * tip);
      ctx.lineTo(q.sx + d.dx * base - d.dy * half, q.sy + d.dy * base + d.dx * half);
      ctx.lineTo(q.sx + d.dx * base + d.dy * half, q.sy + d.dy * base - d.dx * half);
      ctx.closePath();
      ctx.fillStyle = "#e4e8ee";
      ctx.fill();
    }
    ctx.globalAlpha = live() ? 1 : 0.5;
    ctx.beginPath();
    ctx.arc(q.sx, q.sy, R, 0, Math.PI * 2);
    ctx.fillStyle = classColor(status()?.player?.class);
    ctx.fill();
    ctx.lineWidth = 2;
    ctx.strokeStyle = "#e4e8ee";
    ctx.stroke();
    ctx.globalAlpha = 1;
  }

  const why = () => {
    if (!status()) return "No position known: the client has not answered the console.";
    if (!("world" in status()!)) return "This client does not report its position (it was built before the console's map reads): update it to see the map.";
    if (!world()) return p.a.badge === "login" ? "Not in the world yet." : "No position known.";
    return null;
  };

  return (
    <section class="panel map-panel zone-map">
      <header class="panel-head">
        <h2>{status()?.player?.zone || zone()?.name || "Map"}</h2>
        <span class="dim small">{cont()?.label ?? (world() ? `map ${world()!.map}` : "")}</span>
      </header>
      <Show when={!why()} fallback={<div class="map-none"><Icon name="map" size={22} /><span>{why()}</span></div>}>
        <Show when={index()} fallback={<Show when={maps.latest}>{(m) => <MapMissing maps={m()} onChange={mutate} />}</Show>}>
          <Show when={area()} keyed fallback={<div class="map-none"><Icon name="map" size={22} /><span>No map art for this place (map {world()!.map}, an instance or a map without art).</span></div>}>
            {(a) => (
              <div class="zone-stage">
                <MapCanvas map={a.map} label={`${a.name} map`} marksRev={marksRev()}
                  ground={paintedArt(index(), () => ({ show: new Set(), always: new Set([a.name]) }))}
                  home={artBox(a)} bounds={cont() ? artBox(cont()!.area) : artBox(a)}
                  initial={(s) => {
                    const w = world()!, px = worldToPixel(w.x, w.y);
                    const near = (NEAR_SHARE * s.h) / ((YARDS * TILE_PX) / TILE_SIZE);
                    return centreOn(s, px.px, px.py, Math.max(fitTo(s, artBox(a), true).scale * START_ZOOM, Math.min(START_MAX, near)));
                  }}
                  control={setCtl}
                  onPointer={(at) => setHoverUnit(at && ctl() ? hitTest(ctl()!.view(), units(), at.sx, at.sy, 8) : null)}
                  drawMarks={drawMarks}>
                  {(view) => (
                    <>
                      <Show when={world()}>{(w) => (
                        <span class="zm-self-label" style={{ transform: `translate(${project(view(), w().x, w().y).sx}px, ${project(view(), w().x, w().y).sy}px)` }}>
                          {status()?.player?.name ?? p.a.name}
                        </span>
                      )}</Show>
                      <For each={mates()}>{(o) => {
                        const at = () => project(view(), o.status!.world!.x, o.status!.world!.y);
                        return (
                          <button class={`map-hit zm-agent tone-${BADGE[o.badge].tone}`} style={{ transform: `translate(${at().sx}px, ${at().sy}px)` }}
                            onClick={() => navigate(`/agents/${encodeURIComponent(o.id)}`)} aria-label={`${o.status?.player?.name ?? o.name}, another agent`}>
                            <span class="zm-diamond" /><em>{o.status?.player?.name ?? o.name}</em>
                          </button>
                        );
                      }}</For>
                      <Show when={hoverUnit()}>{(u) => (
                        <span class="zm-tip" style={{ transform: `translate(${project(view(), u().x, u().y).sx}px, ${project(view(), u().x, u().y).sy}px)` }}>
                          <b>{u().name ?? "Unknown"}</b>{u().level != null ? ` ${u().level}` : ""}
                          <span class="dim"> · {u().kind === "player" ? "player" : u().dead ? "dead" : u().reaction ?? "unit"}{u().npc.length ? ` · ${u().npc.join(", ")}` : ""}</span>
                        </span>
                      )}</Show>
                    </>
                  )}
                </MapCanvas>
                <div class="zone-tools">
                  <button onClick={() => ctl()?.zoomBy(1.5)} aria-label="Zoom in" title="Zoom in"><Icon name="plus" size={14} /></button>
                  <button onClick={() => ctl()?.zoomBy(1 / 1.5)} aria-label="Zoom out" title="Zoom out"><Icon name="minus" size={14} /></button>
                  <button onClick={centre} aria-label="Centre on the agent" title="Centre on the agent"><Icon name="locate" size={14} /></button>
                  <button onClick={() => ctl()?.fit(artBox(a))} aria-label="Whole zone" title="Whole zone"><Icon name="expand" size={14} /></button>
                </div>
              </div>
            )}
          </Show>
          <footer class="zone-foot">
            <span class="legend">
              <span><i class="lg lg-self" />You</span><span><i class="lg lg-agent" />Agents</span><span><i class="lg lg-player" />Players</span>
              <span><i class="lg tone-ok" />Friendly</span><span><i class="lg tone-warn" />Neutral</span><span><i class="lg tone-err" />Hostile</span>
            </span>
            <span class="dim small">
              <Show when={near()} fallback={live() ? "Asking what is nearby…" : "Nearby units show while the client answers."}>{(n) => (
                n().state === "ok" ? `${n().total} within ${n().yards ?? YARDS} yd${n().truncated ? ", nearest shown" : ""}`
                  : n().state === "unsupported" ? "This client has no /nearby (built before it): only agents are shown."
                  : `Nearby: ${n().error ?? "no answer"}`
              )}</Show>
            </span>
          </footer>
        </Show>
      </Show>
    </section>
  );
}
