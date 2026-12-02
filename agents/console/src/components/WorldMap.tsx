// The landing's world map (DESIGN.md 2.1): continent tabs with counts, every agent placed from its
// client's `/status.world` on the painted art, markers in their state's colour. Markers closer than
// 30 px cluster into a ring of their state mix with the count inside; clicking one zooms to it and
// selects its agents (the table filters to them). Zooming in splits clusters, past 5× each zone with
// agents gets its own art, and at the deepest zoom nothing merges. Hovering a row or card lights its
// marker (or the cluster holding it), and hovering a marker lights its row.

import { useNavigate } from "@solidjs/router";
import { createMemo, createSignal, For, Index, Show } from "solid-js";
import { totals } from "../lib/fleet";
import { BADGE } from "../lib/format";
import { artBox, continentOf, continents, inset, paintedArt, zoneOf } from "../lib/map/atlas";
import { cluster, CLUSTER_PX, clusterName, ringSize, ringStops } from "../lib/map/cluster";
import { type Box, centreOn, fitTo, MAX_SCALE } from "../lib/map/mapview";
import { worldToPixel } from "../lib/map/worldmap";
import type { AgentSummary } from "../lib/types";
import { StateCounts } from "./FleetTable";
import { Icon } from "./Icon";
import { MapCanvas, type MapControl } from "./MapCanvas";
import { MapMissing, useMaps } from "./MapCache";

/** With more single markers than this on screen, they are dots that label on hover. */
const LABELS_UP_TO = 10;

interface Placed { id: string; a: AgentSummary; px: number; py: number }

export function WorldMap(p: {
  agents: AgentSummary[];
  hovered: string | null; onHover: (id: string | null) => void;
  selection: Set<string> | null; onSelect: (ids: string[] | null, label?: string) => void;
}) {
  const navigate = useNavigate();
  const { maps, mutate } = useMaps();
  const index = () => maps.latest?.index ?? null;
  const conts = createMemo(() => continents(index()));
  const placed = createMemo(() => p.agents.flatMap((a) => {
    const w = a.status?.world;
    const c = continentOf(index(), w);
    if (!w || !c) return [];
    const px = worldToPixel(w.x, w.y);
    return [{ a, map: c.map, zone: zoneOf(index(), w)?.name ?? null, placed: { id: a.id, a, px: px.px, py: px.py } }];
  }));
  const count = (map: number) => placed().filter((x) => x.map === map).length;
  const [chosen, setChosen] = createSignal<number | null>(Number(localStorage.getItem("console.mapContinent") ?? NaN));
  const cont = createMemo(() => {
    const list = conts();
    const pick = list.find((c) => c.map === chosen());
    if (pick) return pick;
    return [...list].sort((x, y) => count(y.map) - count(x.map))[0] ?? null;
  });
  const choose = (map: number) => { setChosen(map); localStorage.setItem("console.mapContinent", String(map)); p.onSelect(null); };
  const here = createMemo(() => placed().filter((x) => x.map === cont()?.map));
  const elsewhere = () => p.agents.filter((a) => !placed().some((x) => x.a.id === a.id));
  const unsupported = () => p.agents.filter((a) => a.status && !("world" in a.status)).length;
  const zones = () => ({ show: new Set(here().flatMap((x) => (x.zone ? [x.zone] : []))) });
  const ground = createMemo(() => paintedArt(index(), zones));
  const groundRev = createMemo(() => [...zones().show].sort().join(","));
  const [zoom, setZoom] = createSignal(1);
  let control: MapControl | undefined;

  const homeBox = (): Box => inset(artBox(cont()!.area), 0.024, 0.032);
  const reset = () => { control?.fit(homeBox(), true); p.onSelect(null); };

  return (
    <section class="panel map-panel world-map">
      <Show when={index() && conts().length} fallback={
        <Show when={maps.latest}>{(m) => <MapMissing maps={m()} onChange={mutate} />}</Show>
      }>
        <header class="map-tabs" role="tablist" aria-label="Continent">
          <For each={conts()}>{(c) => (
            <button role="tab" class="map-tab" classList={{ on: cont()?.map === c.map }} aria-selected={cont()?.map === c.map} onClick={() => choose(c.map)}>
              {c.label}<Show when={count(c.map)}><span class="count">{count(c.map)}</span></Show>
            </button>
          )}</For>
        </header>
        <Show when={cont()} keyed>{(c) => (
          <MapCanvas map={c.map} ground={ground()} groundRev={groundRev()} home={homeBox()} bounds={artBox(c.area)} label={`${c.label} map`}
            control={(k) => (control = k)} onView={(_, z) => setZoom(z)}>
            {(view, screen) => {
              // Clusters depend on the scale only (in world pixels), so a pan just moves them.
              const groups = createMemo(() => {
                const s = view().scale;
                const deepest = s >= MAX_SCALE * 0.999;
                const pts = here().map((x) => ({ ...x.placed, sx: x.placed.px * s, sy: x.placed.py * s }));
                return cluster(pts, deepest ? 0 : CLUSTER_PX);
              });
              const singles = () => groups().filter((g) => g.members.length === 1).length;
              const hot = (ids: string[]) => !!p.hovered && ids.includes(p.hovered);
              const picked = (ids: string[]) => !!p.selection && ids.every((id) => p.selection!.has(id));
              const zoomTo = (ms: Placed[]) => {
                const xs = ms.map((m) => m.px), ys = ms.map((m) => m.py);
                const box = { x0: Math.min(...xs), y0: Math.min(...ys), x1: Math.max(...xs), y1: Math.max(...ys) };
                const pad = Math.max(box.x1 - box.x0, box.y1 - box.y0, 40 / view().scale) * 0.6;
                const fit = fitTo(screen(), { x0: box.x0 - pad, y0: box.y0 - pad, x1: box.x1 + pad, y1: box.y1 + pad }, false, MAX_SCALE);
                // Always at least twice as close, so a click on a ring always splits something.
                control?.set(fit.scale >= view().scale * 2 ? fit : centreOn(screen(), (box.x0 + box.x1) / 2, (box.y0 + box.y1) / 2, view().scale * 2));
              };
              return (
                <Index each={groups()}>{(g) => {
                  const ms = () => g().members as Placed[];
                  const ids = () => ms().map((m) => m.id);
                  const pos = () => ({ transform: `translate(${g().sx + view().ox}px, ${g().sy + view().oy}px)` });
                  return (
                    <Show when={ms().length > 1} fallback={<Marker x={ms()[0]!} pos={pos()} flip={g().sx + view().ox > screen().w - 170} hot={hot(ids())} faded={!!p.hovered && !hot(ids())} picked={picked(ids())}
                      label={singles() <= LABELS_UP_TO} onHover={p.onHover} onOpen={(id) => navigate(`/agents/${encodeURIComponent(id)}`)} />}>
                      <button class="map-hit wm-cluster" classList={{ hot: hot(ids()), picked: picked(ids()), flip: g().sx + view().ox > screen().w - 190 }}
                        style={{ ...pos(), "--ring": ringStops(ms().map((m) => m.a.badge)), "--size": `${ringSize(ms().length)}px` }}
                        onMouseEnter={() => p.onHover(null)}
                        onClick={() => { zoomTo(ms()); p.onSelect(ids(), `${ms().length} on the map · ${name(ms())}`); }}
                        aria-label={`${ms().length} agents, ${name(ms())}: zoom in and select them`}>
                        <span class="wm-n">{ms().length}</span>
                        <span class="wm-tip" role="presentation"><b>{name(ms())}</b><StateCounts t={totals(ms().map((m) => m.a))} /><small>Click to zoom in and select</small></span>
                      </button>
                    </Show>
                  );
                }}</Index>
              );
            }}
          </MapCanvas>
        )}</Show>
        <footer class="map-foot">
          <Show when={zoom() > 1.05 || p.selection}>
            <button class="btn small ghost" onClick={reset}><Icon name="expand" size={13} />Whole continent</button>
          </Show>
          <Show when={here().length === 0}><span class="dim">No agents on {cont()?.label}.</span></Show>
          <Show when={elsewhere().length}>
            <span class="dim" title={elsewhere().map((a) => a.status?.player?.name ?? a.name).join(", ")}>
              Not on a map: {elsewhere().length <= 3 ? elsewhere().map((a) => a.status?.player?.name ?? a.name).join(", ") : `${elsewhere().length} agents`}
            </span>
          </Show>
          <Show when={unsupported()}><span class="dim small">{unsupported()} {unsupported() === 1 ? "client predates" : "clients predate"} position reports: update {unsupported() === 1 ? "it" : "them"} to place {unsupported() === 1 ? "it" : "them"}.</span></Show>
          <span class="spacer" />
          <span class="legend"><span><i class="lg tone-ok" />playing</span><span><i class="lg tone-warn" />combat</span><span><i class="lg tone-err" />dead</span><span><i class="lg tone-stale" />stale</span></span>
        </footer>
      </Show>
    </section>
  );
}

function name(ms: Placed[]): string {
  return clusterName(ms.map((m) => m.a.group), ms.map((m) => m.a.status?.player?.subzone || m.a.status?.player?.zone));
}

function Marker(p: { x: Placed; pos: { transform: string }; flip: boolean; hot: boolean; faded: boolean; picked: boolean; label: boolean; onHover: (id: string | null) => void; onOpen: (id: string) => void }) {
  const a = () => p.x.a;
  const pl = () => a().status?.player;
  const dim = () => a().badge === "stale" || a().badge === "offline";
  return (
    <button class={`map-hit wm-marker tone-${BADGE[a().badge].tone}`} classList={{ hot: p.hot, faded: p.faded, picked: p.picked, dim: dim(), flip: p.flip, "no-label": !p.label && !p.hot }}
      style={p.pos} onMouseEnter={() => p.onHover(a().id)} onMouseLeave={() => p.onHover(null)} onFocus={() => p.onHover(a().id)} onBlur={() => p.onHover(null)}
      onClick={() => p.onOpen(a().id)} aria-label={`${pl()?.name ?? a().name}, ${BADGE[a().badge].label}, ${pl()?.subzone || pl()?.zone || ""}`}>
      <span class="wm-dot" />
      <span class="wm-label"><b>{pl()?.name ?? a().name}</b><span>{pl()?.level} · {pl()?.subzone || pl()?.zone}</span></span>
    </button>
  );
}
