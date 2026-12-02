// The map art cache as the page sees it (`GET /api/maps`), shared by the world map and the zone map:
// one request per page, polled while an export runs, and the panel that says why there is no map
// art and offers to export it.

import { createResource, createSignal, onCleanup, Show } from "solid-js";
import { api } from "../lib/api";
import type { MapsAnswer } from "../lib/types";
import { Icon } from "./Icon";

/** The cache's answer, refetched every 2 s while an export runs. */
export function useMaps() {
  const [maps, { refetch, mutate }] = createResource(api.maps);
  const timer = setInterval(() => { if (maps.latest?.export.running) refetch(); }, 2000);
  onCleanup(() => clearInterval(timer));
  return { maps, refetch, mutate };
}

/** Why there is no map, and the way to get one: Export maps (the client's `maps export`). */
export function MapMissing(p: { maps: MapsAnswer; onChange: (m: MapsAnswer) => void }) {
  const [error, setError] = createSignal<string | null>(null);
  const start = async () => {
    setError(null);
    try {
      p.onChange(await api.exportMaps());
    } catch (e) {
      setError((e as Error).message);
    }
  };
  const last = () => p.maps.export.last;
  return (
    <div class="map-missing">
      <Icon name="map" size={22} />
      <Show when={!p.maps.export.running} fallback={<p><b>Exporting the map art…</b> It reads your own install, once; usually under a minute.</p>}>
        <p>{p.maps.problem ?? "No map art."} The maps are drawn from your own install's world map art, exported once into a local cache.</p>
        <Show when={last() && !last()!.ok}><pre class="map-error">{last()!.message}</pre></Show>
        <Show when={p.maps.canExport} fallback={<p class="dim small">{p.maps.exportHint} Or run <code>wrathplus maps export --out {p.maps.cache}</code>.</p>}>
          <button class="btn small primary" onClick={start}><Icon name="map" size={14} />Export maps</button>
        </Show>
        <Show when={error()}><p class="bad small">{error()}</p></Show>
      </Show>
      <p class="dim small">Cache: <code>{p.maps.cache}</code>{p.maps.from === "env" ? " (WRATHPLUS_MAP_CACHE)" : ""}. Never shared or committed.</p>
    </div>
  );
}
