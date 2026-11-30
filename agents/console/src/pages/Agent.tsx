import { A, useParams } from "@solidjs/router";
import { createResource, createSignal, onCleanup, Show } from "solid-js";
import { Meter, powerKind, Sigil, StateBadge } from "../components/Bits";
import { Icon } from "../components/Icon";
import { api } from "../lib/api";
import { ago, compact, duration, HARNESS, model, race } from "../lib/format";
import type { AgentSummary } from "../lib/types";

const REFRESH_MS = 1000;

export default function Agent() {
  const params = useParams();
  const [agent, { refetch }] = createResource(() => params.id, api.agent);
  const [now, setNow] = createSignal(Date.now());
  const tick = setInterval(() => { setNow(Date.now()); refetch(); }, REFRESH_MS);
  onCleanup(() => clearInterval(tick));

  return (
    <div class="page detail">
      <nav class="crumbs"><A href="/"><Icon name="back" size={14} />Agents</A><span class="dim">/</span><span>{agent.latest?.name ?? params.id}</span></nav>
      <Show when={agent.error && !agent.latest}><div class="banner err">No agent called “{params.id}”. <A href="/">Back to all agents</A></div></Show>
      <Show when={agent.latest}>{(a) => <Detail a={a()} now={now()} />}</Show>
    </div>
  );
}

function Detail(p: { a: AgentSummary; now: number }) {
  const pl = () => p.a.status?.player ?? null;
  const dim = () => p.a.badge === "offline" || p.a.badge === "stale";
  return (
    <>
      <Show when={p.a.badge === "stale"}>
        <div class="banner stale"><Icon name="clock" />The client is up but has not answered for {ago(p.a.seen, p.now).replace(" ago", "")}. Below is its last known state.</div>
      </Show>
      <Show when={p.a.badge === "offline"}>
        <div class="banner off"><Icon name="unplug" />No client is answering for this agent{p.a.seen ? `; last seen ${ago(p.a.seen, p.now)}` : ""}. Start it with <code>bun run agent run {p.a.name}</code> or from the launcher.</div>
      </Show>

      <header class="hero">
        <Sigil cls={pl()?.class} name={pl()?.name ?? p.a.name} size={64} muted={dim()} />
        <div class="hero-title">
          <div class="hero-row"><h1 class="display">{pl()?.name ?? p.a.name}</h1><StateBadge badge={p.a.badge} size="md" /></div>
          <p class="sub">
            <Show when={pl()} fallback={<span>{p.a.status ? `${p.a.status.state} · no character in the world` : "Never answered"}</span>}>
              Level {pl()!.level} {race(pl()!.race)} {pl()!.class_name}
              <span class="sep" /><Icon name="pin" size={14} /> {pl()!.subzone ? `${pl()!.subzone}, ` : ""}{pl()!.zone}
              <Show when={pl()!.map_x != null}><span class="dim num"> {(pl()!.map_x! * 100).toFixed(1)}, {(pl()!.map_y! * 100).toFixed(1)}</span></Show>
            </Show>
          </p>
          <p class="meta">
            <span>Agent <b>{p.a.name}</b> · <code>{p.a.account}</code> · port <code>{p.a.port}</code></span>
            <span class="sep" />
            <span>{HARNESS[p.a.harness.kind]}{p.a.harness.model ? ` · ${model(p.a.harness.model)}` : ""}</span>
            <Show when={p.a.harness.started}><span class="sep" /><span>up {duration(p.a.harness.started, p.now)}</span></Show>
          </p>
        </div>
      </header>

      <section class="strip" classList={{ "last-known": dim() }}>
        <div class="tile">
          <Show when={pl()} fallback={<><span class="tile-k">Health</span><span class="tile-v dim">–</span></>}>
            <Meter kind="hp" label="Health" value={pl()!.health} max={pl()!.health_max} />
            <Meter kind={powerKind(pl()!.class).kind} label={powerKind(pl()!.class).label} value={pl()!.power} max={pl()!.power_max} />
          </Show>
        </div>
        <div class="tile"><span class="tile-k"><Icon name="target" size={13} />Target</span><span class="tile-v">{pl()?.target ?? <span class="dim">None</span>}</span><span class="tile-s">{pl()?.combat ? "In combat" : "Not fighting"}</span></div>
        <div class="tile"><span class="tile-k">XP per hour</span><span class="tile-v num">{p.a.session.xpPerHour ? compact(p.a.session.xpPerHour) : "–"}</span><span class="tile-s">this session</span></div>
        <div class="tile"><span class="tile-k">Deaths · quests</span><span class="tile-v num">{p.a.session.deaths ?? "–"}<span class="dim"> · </span>{p.a.session.quests ?? "–"}</span><span class="tile-s">this session</span></div>
        <div class="tile"><span class="tile-k">Spend</span><span class="tile-v num">{p.a.session.cost == null ? "–" : `$${p.a.session.cost.toFixed(2)}`}</span><span class="tile-s">{p.a.seen ? `answered ${ago(p.a.seen, p.now)}` : "never answered"}</span></div>
      </section>

      <div class="ov">
        <div class="ov-main"><Frame a={p.a} /></div>
        <div class="ov-side">
          <section class="panel">
            <header class="panel-head"><h2>Planner</h2><Show when={p.a.last}><span class="dim small">{ago(p.a.last!.at, p.now)}</span></Show></header>
            <Show when={p.a.last} fallback={<p class="empty-line">{p.a.harness.kind === "none" ? "No harness is driving this client." : "The planner has not said anything yet."}</p>}>
              <p class="now-line">{p.a.last!.text}</p>
            </Show>
            <Show when={p.a.harness.goal}><p class="goal"><span class="dim">Goal</span> {p.a.harness.goal}</p></Show>
          </section>
        </div>
      </div>
    </>
  );
}

/**
 * What the agent sees: the client's JPEG screenshots through the console server, three requests in
 * flight as the client's own /view does (each capture waits a few frames for its readback), only a
 * newer frame replacing the one shown.
 */
function Frame(p: { a: AgentSummary }) {
  const IN_FLIGHT = 3;
  const [src, setSrc] = createSignal<string | null>(null);
  const [scale, setScale] = createSignal(0.5);
  const [fps, setFps] = createSignal(0);
  const live = () => p.a.badge !== "offline" && p.a.badge !== "stale" && !!p.a.status;
  let stopped = false, nextSeq = 0, shownSeq = 0, times: number[] = [];
  onCleanup(() => { stopped = true; const s = src(); if (s) URL.revokeObjectURL(s); });
  const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
  async function loop() {
    while (!stopped) {
      const started = performance.now();
      if (!live()) { await sleep(1000); continue; }
      const seq = ++nextSeq;
      try {
        const r = await fetch(api.frame(p.a.id, scale()));
        if (r.ok && seq > shownSeq) {
          shownSeq = seq;
          const old = src();
          setSrc(URL.createObjectURL(await r.blob()));
          if (old) URL.revokeObjectURL(old);
          times = [...times, performance.now()].filter((t) => t > performance.now() - 3000);
          setFps(times.length / 3);
        }
      } catch {
        await sleep(1000);
      }
      await sleep(Math.max(0, 100 - (performance.now() - started)));
    }
  }
  for (let i = 0; i < IN_FLIGHT; i++) void loop();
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
        <span class="spacer" />
        <Show when={live() && src()}>
          <span class="hud-chip num">{fps().toFixed(1)} fps</span>
          <button class="hud-chip" onClick={() => setScale(scale() === 1 ? 0.5 : 1)} title="Full resolution is heavier on the client">{scale() === 1 ? "Full res" : "Half res"}</button>
        </Show>
      </div>
    </section>
  );
}
