import { createEffect, createMemo, createSignal, on, onCleanup, Show } from "solid-js";
import type { FrameMeta } from "../../server/mjpeg";
import { api } from "../lib/api";
import { type FeedUrls, LiveFeed } from "../lib/live";
import type { AgentSummary, Recordings } from "../lib/types";
import { Icon } from "./Icon";

const clock = (seconds: number) => `${Math.floor(seconds / 60)}:${String(Math.floor(seconds % 60)).padStart(2, "0")}`;

/**
 * What the agent sees, live (lib/live.ts): the client's MJPEG stream through the console server,
 * one frame shown as each arrives, or for a client without a stream its screenshots polled. The
 * rate shown is frames this page actually showed over the last 2 s, the size the frames' own;
 * both, and the image, start afresh for each agent. The Record chip records it (recordings.ts).
 */
export function Frame(p: {
  a: Pick<AgentSummary, "id" | "badge" | "status">;
  urls?: FeedUrls;
  rec?: Recordings | undefined;
  now?: number;
  onRecord?: () => void;
  onStop?: () => void;
}) {
  const [src, setSrc] = createSignal<string | null>(null);
  const [scale, setScale] = createSignal(1);
  const [fps, setFps] = createSignal(0);
  const [size, setSize] = createSignal<string | null>(null);
  const [polling, setPolling] = createSignal(false);
  const live = () => p.a.badge !== "offline" && p.a.badge !== "stale" && !!p.a.status;
  let times: number[] = [];

  function show(blob: Blob, meta: FrameMeta | null) {
    const old = src();
    setSrc(URL.createObjectURL(blob));
    if (old) URL.revokeObjectURL(old);
    const now = performance.now();
    times = [...times, now].filter((t) => t > now - 2000);
    setFps(times.length / 2);
    if (meta?.width && meta.height) setSize(`${meta.width}×${meta.height}`);
  }
  const feed = new LiveFeed(p.urls ?? api, { live, frame: show, mode: (m) => setPolling(m === "polled") });
  onCleanup(() => { feed.stop(); const s = src(); if (s) URL.revokeObjectURL(s); });

  // The agent is a new object every refresh: only a new id (or size) restarts the feed.
  const id = createMemo(() => p.a.id);
  createEffect(on(id, () => {
    // Another agent: nothing of the last one's frame, size or rate is shown as this one's.
    const s = src();
    if (s) URL.revokeObjectURL(s);
    setSrc(null); setSize(null); setFps(0); setPolling(false);
    times = [];
  }));
  createEffect(on([id, scale], () => feed.start(id(), scale())));

  const rec = () => p.rec?.active ?? null;
  const elapsed = () => (rec() && p.now ? Math.max(0, (p.now - Date.parse(rec()!.started)) / 1000) : 0);
  return (
    <section class="frame" classList={{ stale: !live() }}>
      <Show when={src()} fallback={
        <div class="frame-empty">
          <Icon name={p.a.badge === "offline" ? "unplug" : p.a.badge === "login" ? "door" : "eye"} size={28} />
          <b>{p.a.badge === "offline" ? "Client not running" : p.a.badge === "stale" ? "Client not answering" : "Waiting for a frame"}</b>
        </div>
      }>
        <img src={src()!} alt="What the agent sees" />
      </Show>
      <div class="frame-hud">
        <span class="live-chip" classList={{ off: !live() }}><i />{live() ? "Live" : p.a.badge === "stale" ? "Frozen" : "Offline"}</span>
        <Show when={live() && p.rec?.ffmpeg && p.onRecord && p.onStop}>
          <Show when={rec()} fallback={
            <button class="hud-chip" onClick={p.onRecord} title={`Record an MP4 of up to ${clock(p.rec!.maxSeconds)}`}><Icon name="rec" size={13} />Record</button>
          }>
            <button class="hud-chip rec-on" onClick={p.onStop} title="Stop and keep the clip"><Icon name="stop" size={12} />{clock(elapsed())} / {clock(rec()!.seconds)}</button>
          </Show>
        </Show>
        <span class="spacer" />
        <Show when={live() && src()}>
          <span class="hud-chip num" title={polling() ? "This client has no stream: screenshots are polled" : "Frames shown in the last 2 s"}>{fps().toFixed(1)} fps{polling() ? " · polled" : ""}</span>
          <Show when={size()}><span class="hud-chip num">{size()}</span></Show>
          <button class="hud-chip" onClick={() => setScale(scale() === 1 ? 0.5 : 1)} title="Full resolution costs the client more to encode">{scale() === 1 ? "Full res" : "Half res"}</button>
        </Show>
      </div>
    </section>
  );
}
