import { A, useNavigate, useParams, useSearchParams } from "@solidjs/router";
import { createResource, createSignal, For, Match, onCleanup, Show, Switch } from "solid-js";
import { AgentForm, AttachForm, ConfirmRemove } from "../components/AgentForm";
import { Meter, powerKind, Sigil, StateBadge } from "../components/Bits";
import { Icon } from "../components/Icon";
import { PlannerLog, Timeline } from "../components/Log";
import { QuestsPlan, Rules } from "../components/Notes";
import { ZoneMap } from "../components/ZoneMap";
import { api } from "../lib/api";
import { LOG_LABELS } from "../../server/log-source";
import { ago, compact, duration, HARNESS, model, money, race, SPEND } from "../lib/format";
import type { AgentSummary } from "../lib/types";

const REFRESH_MS = 1000;
type Tab = "overview" | "log" | "quests" | "rules" | "settings";
const TABS: [Tab, string, string][] = [
  ["overview", "Overview", "eye"], ["log", "Planner log", "brain"], ["quests", "Quests & plan", "scroll"], ["rules", "Rules", "flag"], ["settings", "Settings", "edit"],
];

export default function Agent() {
  const params = useParams();
  const [agent, { refetch }] = createResource(() => params.id, api.agent);
  const [now, setNow] = createSignal(Date.now());
  const tick = setInterval(() => { setNow(Date.now()); refetch(); }, REFRESH_MS);
  onCleanup(() => clearInterval(tick));
  const [harnesses] = createResource(api.harnesses);
  const [search, setSearch] = useSearchParams();
  const tab = (): Tab => TABS.find(([k]) => k === search.tab)?.[0] ?? "overview";
  const [editing, setEditing] = createSignal(false);
  const [removing, setRemoving] = createSignal(false);
  const navigate = useNavigate();

  return (
    <div class="page detail">
      <nav class="crumbs"><A href="/"><Icon name="back" size={14} />Agents</A><span class="dim">/</span><span>{agent.latest?.name ?? params.id}</span></nav>
      <Show when={agent.error && !agent.latest}><div class="banner err">No agent called “{params.id}”. <A href="/">Back to all agents</A></div></Show>
      <Show when={agent.latest}>{(a) => (
        <>
          <Detail a={a()} now={now()} tab={tab()} onTab={(t) => setSearch({ tab: t === "overview" ? undefined : t })}
            onEdit={() => setEditing(true)} onRemove={() => setRemoving(true)} />
          <Show when={editing()}>
            <Show when={a().source === "attached"} fallback={
              <AgentForm agent={a()} harnesses={harnesses() ?? []} onClose={() => setEditing(false)} onDone={() => { setEditing(false); refetch(); }} />
            }>
              <AttachForm agent={a()} harnesses={harnesses() ?? []} onClose={() => setEditing(false)} onDone={() => { setEditing(false); refetch(); }} />
            </Show>
          </Show>
          <Show when={removing()}><ConfirmRemove agent={a()} onClose={() => setRemoving(false)} onDone={() => navigate("/")} /></Show>
        </>
      )}</Show>
    </div>
  );
}

function Detail(p: { a: AgentSummary; now: number; tab: Tab; onTab: (t: Tab) => void; onEdit: () => void; onRemove: () => void }) {
  const pl = () => p.a.status?.player ?? null;
  const s = () => p.a.session;
  const dim = () => p.a.badge === "offline" || p.a.badge === "stale";
  return (
    <>
      <Show when={p.a.badge === "stale"}>
        <div class="banner stale"><Icon name="clock" /><Show when={p.a.seen} fallback={<>The client's port is up but it has not answered the console.</>}>The client is up but has not answered for {ago(p.a.seen, p.now).replace(" ago", "")}. Below is its last known state.</Show></div>
      </Show>
      <Show when={p.a.badge === "offline"}>
        <div class="banner off"><Icon name="unplug" />No client is answering for this agent{p.a.seen ? `; last seen ${ago(p.a.seen, p.now)}` : ""}.
          <Show when={p.a.source === "launcher"} fallback={<> Start it where it was started; the console only watches it.</>}> Start it with <code>bun run agent run {p.a.name}</code> or from the launcher.</Show></div>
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
            <Show when={p.a.account} fallback={<span>Attached client <b>{p.a.name}</b> · <code>{p.a.url}</code></span>}>
              <span>Agent <b>{p.a.name}</b> · <code>{p.a.account}</code> · port <code>{p.a.port}</code></span>
            </Show>
            <Show when={p.a.run}><span class="sep" /><span>Run <b>{p.a.run!.label}</b></span></Show>
            <span class="sep" />
            <span>{HARNESS[p.a.harness.kind]}{p.a.harness.model ? ` · ${model(p.a.harness.model)}` : ""}</span>
            <Show when={p.a.harness.started}><span class="sep" /><span>up {duration(p.a.harness.started, p.now)}</span></Show>
          </p>
        </div>
        <div class="hero-actions">
          <button class="btn ghost" onClick={p.onEdit}><Icon name="edit" size={15} />Edit</button>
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
        <div class="tile"><span class="tile-k">Deaths · quests</span><span class="tile-v num"><span classList={{ bad: (s().deaths ?? 0) > 0 }}>{s().deaths ?? "–"}</span><span class="dim"> · </span>{s().quests ?? "–"}</span><span class="tile-s">this session</span></div>
        <div class="tile">
          <span class="tile-k">Spend</span>
          <span class="tile-v num">{money(s().spend.session)}</span>
          <span class="tile-s">
            {s().turns != null ? `${s().turns} planner turns` : "this session"}
            <Show when={s().spend.today != null}> · <span title={SPEND.today.hint}>{money(s().spend.today)} today</span> · <span title={SPEND.lifetime.hint}>{money(s().spend.lifetime)} all time</span></Show>
          </span>
        </div>
      </section>

      <nav class="tabs" role="tablist">
        <For each={TABS}>{([k, label, icon]) => (
          <button role="tab" aria-selected={p.tab === k} classList={{ on: p.tab === k }} onClick={() => p.onTab(k)}><Icon name={icon} size={15} />{label}</button>
        )}</For>
      </nav>

      <Switch>
        <Match when={p.tab === "settings"}><Settings a={p.a} onEdit={p.onEdit} onRemove={p.onRemove} /></Match>
        <Match when={p.tab === "log"}><PlannerLog id={p.a.id} /></Match>
        <Match when={p.tab === "quests"}><QuestsPlan a={p.a} now={p.now} /></Match>
        <Match when={p.tab === "rules"}><Rules a={p.a} now={p.now} /></Match>
        <Match when={p.tab === "overview"}><Overview a={p.a} now={p.now} onLog={() => p.onTab("log")} /></Match>
      </Switch>
    </>
  );
}

function Overview(p: { a: AgentSummary; now: number; onLog: () => void }) {
  return (
    <>
      <div class="ov">
        <div class="ov-main"><Frame a={p.a} /><Timeline id={p.a.id} now={p.now} onAll={p.onLog} /></div>
        <div class="ov-side">
          <ZoneMap a={p.a} />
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

const FROM: Record<string, string> = { run: "from the run", agent: "", flag: "", default: "harness default" };
function From(p: { from?: string }) {
  return <Show when={p.from && FROM[p.from]}><span class="dim small"> · {FROM[p.from!]}</span></Show>;
}

/** The agent's settings as it launches with them (run template, agent.json, defaults: the same
 *  resolver the launcher uses), or the attached record; and Remove. */
function Settings(p: { a: AgentSummary; onEdit: () => void; onRemove: () => void }) {
  const s = () => p.a.effective;
  const logs = () => (p.a.logs ? Object.entries(p.a.logs.paths) as [keyof typeof LOG_LABELS, string][] : []);
  const attached = () => p.a.source === "attached";
  return (
    <div class="two">
      <section class="panel">
        <header class="panel-head"><h2>{attached() ? "Attached client" : "Agent"}</h2><button class="btn small ghost" onClick={p.onEdit}><Icon name="edit" size={14} />Edit</button></header>
        <dl class="facts">
          <dt>Name</dt><dd>{p.a.name}</dd>
          <Show when={!attached()} fallback={
            <>
              <dt>Control port</dt><dd><code>{p.a.url}</code> · token read server-side</dd>
              <dt>Token file</dt><dd><code>{p.a.attached!.tokenFile}</code></dd>
              <dt>Harness</dt><dd>{HARNESS[p.a.logs?.kind ?? "none"]}</dd>
            </>
          }>
            <dt>Account</dt><dd><code>{p.a.account}</code> on WrathPlus Local</dd>
            <dt>Control port</dt><dd><code>127.0.0.1:{p.a.port}</code> · token kept server-side</dd>
            <Show when={p.a.run}><dt>Run</dt><dd>{p.a.run!.label} · <code>runs/{p.a.run!.id}.json</code></dd></Show>
            <dt>Harness</dt><dd>{HARNESS[s()?.kind ?? "none"]}<From from={s()?.from.kind} /></dd>
            <dt>Model</dt><dd>{s()?.model ?? "–"}<Show when={s()?.model}><From from={s()?.from.model} /></Show></dd>
            <dt>Goal</dt><dd>{s()?.goal || "–"}<Show when={s()?.goal}><From from={s()?.from.goal} /></Show></dd>
            <dt>Folder</dt><dd><code>{p.a.folder}</code></dd>
          </Show>
          <For each={logs()}>{([f, path]) => <><dt>{LOG_LABELS[f]}</dt><dd><code>{path}</code></dd></>}</For>
          <dt>Contract</dt><dd>{p.a.status?.contract ?? "none"}</dd>
          <dt>Navigation</dt><dd>{p.a.status?.nav?.source ?? "–"}</dd>
        </dl>
      </section>
      <section class="panel danger-zone">
        <header class="panel-head"><h2>{attached() ? "Forget" : "Remove"}</h2></header>
        <p class="dim">{attached()
          ? "Stops showing this client in the console. The client, its token file and its logs are not touched."
          : "Takes the agent out of the console and the launcher. You choose whether its notes and logs go too."}</p>
        <button class="btn danger" onClick={p.onRemove}><Icon name="trash" size={14} />{attached() ? "Forget client…" : "Remove agent…"}</button>
      </section>
    </div>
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
