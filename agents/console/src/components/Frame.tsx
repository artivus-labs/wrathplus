import { createEffect, createMemo, createSignal, on, onCleanup, Show } from "solid-js";
import { boundaryOf, type FrameMeta, partsOf } from "../../server/mjpeg";
import { api } from "../lib/api";
import type { AgentSummary, Recordings } from "../lib/types";
import { Icon } from "./Icon";

const sleep = (ms: number, signal: AbortSignal) =>
  new Promise<void>((resolve) => {
    const timer = setTimeout(resolve, ms);
    signal.addEventListener("abort", () => { clearTimeout(timer); resolve(); }, { once: true });
  });

const clock = (seconds: number) => `${Math.floor(seconds / 60)}:${String(Math.floor(seconds % 60)).padStart(2, "0")}`;

/**
 * What the agent sees, live: the client's MJPEG stream through the console server, one frame
 * shown as each arrives. A client without a stream (built before it) is polled for screenshots
 * instead, three requests in flight. The rate shown is frames this page actually showed over the
 * last 2 s, the size the frames' own; the Record chip records the agent (recordings.ts).
 */
export function Frame(p: { a: AgentSummary; rec: Recordings | undefined; now: number; onRecord: () => void; onStop: () => void }) {
  const [src, setSrc] = createSignal<string | null>(null);
  const [scale, setScale] = createSignal(1);
  const [fps, setFps] = createSignal(0);
  const [size, setSize] = createSignal<string | null>(null);
  const [polling, setPolling] = createSignal(false);
  const live = () => p.a.badge !== "offline" && p.a.badge !== "stale" && !!p.a.status;
  let times: number[] = [];
  onCleanup(() => { const s = src(); if (s) URL.revokeObjectURL(s); });

  function show(blob: Blob, meta: FrameMeta | null) {
    const old = src();
    setSrc(URL.createObjectURL(blob));
    if (old) URL.revokeObjectURL(old);
    const now = performance.now();
    times = [...times, now].filter((t) => t > now - 2000);
    setFps(times.length / 2);
    if (meta?.width && meta.height) setSize(`${meta.width}×${meta.height}`);
  }

  async function stream(signal: AbortSignal) {
    while (!signal.aborted) {
      if (!live()) { await sleep(1000, signal); continue; }
      try {
        const r = await fetch(api.stream(p.a.id, scale()), { signal });
        const boundary = boundaryOf(r.headers.get("Content-Type"));
        if (r.status === 404 && ((await r.json().catch(() => ({}))) as { fallback?: boolean }).fallback) {
          setPolling(true);
          return;
        }
        if (!r.ok || !boundary || !r.body) { await sleep(2000, signal); continue; }
        for await (const part of partsOf(r.body, boundary)) show(new Blob([part.jpeg as Uint8Array<ArrayBuffer>], { type: "image/jpeg" }), part.meta);
      } catch {
        await sleep(1000, signal);
      }
    }
  }

  async function poll(signal: AbortSignal) {
    let nextSeq = 0, shownSeq = 0;
    const loop = async () => {
      while (!signal.aborted) {
        const started = performance.now();
        if (!live()) { await sleep(1000, signal); continue; }
        const seq = ++nextSeq;
        try {
          const r = await fetch(api.frame(p.a.id, scale()), { signal });
          if (r.ok && seq > shownSeq) {
            shownSeq = seq;
            let meta: FrameMeta | null = null;
            try { meta = JSON.parse(r.headers.get("X-Agent-Frame") ?? "null") as FrameMeta | null; } catch { meta = null; }
            show(await r.blob(), meta);
          }
        } catch {
          await sleep(1000, signal);
        }
        await sleep(Math.max(0, 100 - (performance.now() - started)), signal);
      }
    };
    await Promise.all([loop(), loop(), loop()]);
  }

  // The agent is a new object every refresh: only a new id restarts the stream.
  const id = createMemo(() => p.a.id);
  createEffect(on([id, scale, polling], () => {
    const abort = new AbortController();
    times = [];
    void (polling() ? poll(abort.signal) : stream(abort.signal));
    onCleanup(() => abort.abort());
  }));

  const rec = () => p.rec?.active ?? null;
  const elapsed = () => (rec() ? Math.max(0, (p.now - Date.parse(rec()!.started)) / 1000) : 0);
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
        <Show when={live() && p.rec?.ffmpeg}>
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
