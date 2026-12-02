import { A } from "@solidjs/router";
import { createEffect, createSignal, For, type JSX, on, onCleanup, Show } from "solid-js";
import { api } from "../lib/api";
import { ago, clock, KIND, LOG_KINDS, MONO } from "../lib/format";
import { eventCount, type FollowState, LogFollower } from "../lib/logfeed";
import type { AgentSummary, LogEvent, LogKind } from "../lib/types";
import { Icon } from "./Icon";

const POLL_MS = 2000;

/** `text` with every case-insensitive occurrence of `needle` marked. */
export function marked(text: string, needle: string): JSX.Element {
  const n = needle.trim().toLowerCase();
  if (!n) return text;
  const lower = text.toLowerCase();
  const parts: JSX.Element[] = [];
  let at = 0;
  for (let i = lower.indexOf(n); i >= 0; i = lower.indexOf(n, at)) {
    parts.push(text.slice(at, i), <mark>{text.slice(i, i + n.length)}</mark>);
    at = i + n.length;
  }
  parts.push(text.slice(at));
  return <>{parts}</>;
}

/** A folded run's count: "×47", with when it began. */
export function Repeats(p: { l: LogEvent }) {
  return (
    <Show when={(p.l.count ?? 1) > 1}>
      <span class="repeats num" title={`${p.l.count} times in a row${p.l.first ? `, from ${new Date(p.l.first).toLocaleString()}` : ""}`}>×{p.l.count}</span>
    </Show>
  );
}

/** Recent activity: the newest few lines, without thinking, turn ends or notes. */
export function Timeline(p: { id: string; now: number; onAll: () => void }) {
  const KINDS: LogKind[] = ["planner", "tool", "wake", "death", "level", "quest"];
  const [lines, setLines] = createSignal<LogEvent[] | null>(null);
  const load = () => api.log(p.id, { kinds: KINDS, limit: 7 }).then((r) => setLines(r.events)).catch(() => {});
  void load();
  const timer = setInterval(load, POLL_MS);
  onCleanup(() => clearInterval(timer));
  return (
    <section class="panel">
      <header class="panel-head"><h2>Recent activity</h2><button class="linkish" onClick={p.onAll}>Full planner log<Icon name="chevron" size={14} /></button></header>
      <Show when={lines()?.length} fallback={<p class="empty-line">{lines() ? "Nothing logged yet. With no harness logs, only the game shows here." : "Loading…"}</p>}>
        <ol class="timeline">
          <For each={lines()!}>{(l) => (
            <li class={`tl tl-${KIND[l.kind].tone}`} classList={{ mono: MONO.includes(l.kind) }}>
              <span class="tl-icon"><Icon name={KIND[l.kind].icon} size={13} /></span>
              <div class="tl-body">
                <span class="tl-meta"><b>{KIND[l.kind].label}</b><time title={l.at}>{ago(l.at, p.now)}</time></span>
                <p>{l.text}<Repeats l={l} /></p>
              </div>
            </li>
          )}</For>
        </ol>
      </Show>
    </section>
  );
}

function stored<T>(key: string, fallback: T): T {
  try {
    const v = localStorage.getItem(`console.${key}`);
    return v ? (JSON.parse(v) as T) : fallback;
  } catch {
    return fallback;
  }
}

/**
 * The planner log: the harness's lines, newest first, searched and filtered by kind on the server
 * (which keeps the newest few thousand per agent), paged back with "Older", and polled for what is
 * new with the newest seq seen.
 */
export function PlannerLog(p: { id: string }) {
  const PAGE = 100;
  const [q, setQ] = createSignal("");
  const [typed, setTyped] = createSignal("");
  const [off, setOff] = createSignal<Set<LogKind>>(new Set(stored<LogKind[]>("log.off", ["thinking"])));
  const [state, setState] = createSignal<FollowState | null>(null);
  const [busy, setBusy] = createSignal(false);
  const kinds = () => LOG_KINDS.filter((k) => !off().has(k));
  const lines = () => state()?.lines ?? [];
  const meta = state;
  const follower = new LogFollower((query) => api.log(p.id, query), () => ({ q: q(), kinds: kinds() }), PAGE, setState);

  // A search runs once typing pauses.
  let debounce: ReturnType<typeof setTimeout> | undefined;
  createEffect(on(typed, (t) => { clearTimeout(debounce); debounce = setTimeout(() => setQ(t), 250); }, { defer: true }));

  async function load() {
    setBusy(true);
    // A failed load (the server restarting) is retried by the next poll's reload.
    await follower.load().catch(() => {});
    setBusy(false);
  }
  const older = () => follower.older().catch(() => {});
  const poll = () => (follower.state ? follower.poll() : follower.load()).catch(() => {});
  createEffect(on([q, off, () => p.id], () => void load()));
  const timer = setInterval(poll, POLL_MS);
  onCleanup(() => { clearInterval(timer); clearTimeout(debounce); });

  const toggle = (k: LogKind) => {
    const s = new Set(off());
    if (s.has(k)) s.delete(k); else s.add(k);
    setOff(s);
    localStorage.setItem("console.log.off", JSON.stringify([...s]));
  };

  return (
    <section class="panel log-panel">
      <div class="toolbar tight">
        <label class="search">
          <Icon name="search" />
          <input type="search" placeholder="Search the log…" value={typed()} onInput={(e) => setTyped(e.currentTarget.value)} aria-label="Search the log" />
        </label>
        <div class="chips" role="group" aria-label="Kinds of line">
          <For each={LOG_KINDS}>{(k) => (
            <button class={`chip toggle tl-${KIND[k].tone}`} classList={{ on: !off().has(k) }} aria-pressed={!off().has(k)} onClick={() => toggle(k)}>
              <Icon name={KIND[k].icon} size={13} />{KIND[k].label}
            </button>
          )}</For>
        </div>
        <span class="spacer" />
        <Show when={meta()}>{(m) => (
          <span class="dim small log-count" title={m().since ? `The server keeps ${m().kept} lines, from ${new Date(m().since!).toLocaleString()}; older ones are in the files` : ""}>
            {eventCount(lines())} of {m().matched}{m().session ? ` · session ${m().session!.slice(0, 8)}` : ""}
          </span>
        )}</Show>
      </div>
      <Show when={meta()?.harness !== null} fallback={<p class="empty-line pad">No harness logs for this agent. Its harness's log paths come from the agent's record; the example harness's notes are found in the agent's folder.</p>}>
        <Show when={meta()?.gap}>
          <p class="dim small log-end">More lines arrived than the console keeps while this page was away; some in between are only in the harness's files.</p>
        </Show>
        <ol class="log" aria-busy={busy()}>
          <For each={lines()} fallback={<li class="empty-line pad">{busy() ? "Loading…" : "Nothing matches."}</li>}>
            {(l) => (
              <li class={`log-row tl-${KIND[l.kind].tone}`}>
                <time class="num" title={l.at}>{clock(l.at)}</time>
                <span class="log-kind"><Icon name={KIND[l.kind].icon} size={13} />{KIND[l.kind].label}</span>
                <p classList={{ mono: MONO.includes(l.kind) }}>{marked(l.text, q())}<Repeats l={l} /></p>
              </li>
            )}
          </For>
        </ol>
        <Show when={meta()?.before}>
          <div class="log-more"><button class="btn ghost small" onClick={() => void older()}>Older lines</button></div>
        </Show>
        <Show when={meta() && !meta()!.before && lines().length >= PAGE}>
          <p class="dim small log-end">The start of what the console keeps{meta()!.since ? ` (from ${new Date(meta()!.since!).toLocaleString()})` : ""}; older lines are in the harness's files.</p>
        </Show>
      </Show>
    </section>
  );
}

/** Across agents: the newest planner lines and notable events; deaths in red. */
export function Feed(p: { agents: AgentSummary[]; now: number; onHover: (id: string | null) => void }) {
  const [lines, setLines] = createSignal<LogEvent[] | null>(null);
  const load = () => api.feed(12).then(setLines).catch(() => {});
  void load();
  const timer = setInterval(load, 5000);
  onCleanup(() => clearInterval(timer));
  const who = (id: string) => {
    const a = p.agents.find((x) => x.id === id);
    return a?.status?.player?.name ?? a?.name ?? id;
  };
  const what = (l: LogEvent) => (l.kind === "death" ? "died" : l.kind === "level" ? l.text.replace(/^You reached (level \d+).*$/s, "reached $1") : l.text);
  return (
    <section class="panel">
      <header class="panel-head"><h2>Across agents</h2><span class="dim small">newest first</span></header>
      <Show when={lines()?.length} fallback={<p class="empty-line">{lines() ? "No planner lines or events yet." : "Loading…"}</p>}>
        <ol class="feed">
          <For each={lines()!}>{(l) => (
            <li class={`tl-${KIND[l.kind].tone}`} classList={{ alert: l.kind === "death" }} onMouseEnter={() => p.onHover(l.agent)} onMouseLeave={() => p.onHover(null)}>
              <span class="tl-icon"><Icon name={KIND[l.kind].icon} size={12} /></span>
              <A href={`/agents/${encodeURIComponent(l.agent)}?tab=log`} class="what"><span class="who">{who(l.agent)}</span>{what(l)}<Repeats l={l} /></A>
              <time title={l.at}>{ago(l.at, p.now).replace(" ago", "")}</time>
            </li>
          )}</For>
        </ol>
      </Show>
    </section>
  );
}
