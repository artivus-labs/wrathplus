import { A } from "@solidjs/router";
import { createMemo, createSignal, For, onCleanup, onMount, Show } from "solid-js";
import { type Group, type Sort, type SortKey, type Totals } from "../lib/fleet";
import { BADGE, classColor, compact, model, race, since, SPEND } from "../lib/format";
import type { AgentSummary, SpendPeriod } from "../lib/types";
import { StateBadge } from "./Bits";
import { Icon } from "./Icon";

const ROW = 40;
/** An unmeasured value: the harness has not reported it (yet). */
const DASH = "–";
const money = (v: number | null) => (v == null ? DASH : `$${v.toFixed(2)}`);
const COLS: { key: SortKey; label: string; cls?: string; title?: string }[] = [
  { key: "state", label: "State" },
  { key: "name", label: "Character" },
  { key: "group", label: "Group" },
  { key: "zone", label: "Zone" },
  { key: "health", label: "Health", cls: "r" },
  { key: "xp", label: "XP/h", cls: "r" },
  { key: "deaths", label: "Deaths", cls: "r" },
  { key: "quests", label: "Quests", cls: "r" },
  { key: "spend", label: "Spend", cls: "r" },
  { key: "model", label: "Model" },
  { key: "seen", label: "Seen", cls: "r" },
];

type Item = { kind: "group"; g: Group } | { kind: "row"; a: AgentSummary };

/**
 * The dense fleet view: a virtualised grid (only the rows in view are in the DOM), sortable by any
 * column (shift-click adds a further key), with collapsible group headers carrying their totals and
 * a sticky overall total.
 */
export function FleetTable(p: {
  groups: Group[]; grouped: boolean; sorts: Sort[]; onSort: (k: SortKey, add: boolean) => void; total: Totals; period: SpendPeriod;
  hovered: string | null; onHover: (id: string | null) => void; now: number; showGroupCol: boolean;
}) {
  const [collapsed, setCollapsed] = createSignal<Set<string>>(new Set());
  const items = createMemo<Item[]>(() => p.groups.flatMap((g) => [
    ...(p.grouped ? [{ kind: "group" as const, g }] : []),
    ...(collapsed().has(g.key) ? [] : g.agents.map((a) => ({ kind: "row" as const, a }))),
  ]));
  let box!: HTMLDivElement;
  const [top, setTop] = createSignal(0);
  const [height, setHeight] = createSignal(600);
  onMount(() => {
    const ro = new ResizeObserver(() => setHeight(box.clientHeight));
    ro.observe(box);
    onCleanup(() => ro.disconnect());
  });
  const first = () => Math.max(0, Math.floor(top() / ROW) - 6);
  const last = () => Math.min(items().length, Math.ceil((top() + height()) / ROW) + 6);
  const visible = () => items().slice(first(), last());
  const toggle = (k: string) => { const s = new Set(collapsed()); s.has(k) ? s.delete(k) : s.add(k); setCollapsed(s); };
  const cols = () => COLS.filter((c) => c.key !== "group" || p.showGroupCol);
  const sortAt = (k: SortKey) => p.sorts.findIndex((s) => s.key === k);

  return (
    <div class="fleet" classList={{ "no-group-col": !p.showGroupCol }} role="table" aria-rowcount={items().length}>
      <div class="fleet-row fleet-head" role="row">
        <For each={cols()}>{(c) => {
          const at = () => sortAt(c.key);
          return (
            <button role="columnheader" class={`cell c-${c.key} ${c.cls ?? ""}`} classList={{ sorted: at() >= 0 }}
              aria-sort={at() === 0 ? (p.sorts[0]!.dir === 1 ? "ascending" : "descending") : "none"}
              title="Click to sort; shift-click to add as a further sort key" onClick={(e) => p.onSort(c.key, e.shiftKey)}>
              <span title={c.key === "spend" ? SPEND[p.period].hint : undefined}>{c.label}</span><Show when={c.key === "spend" && p.period !== "session"}><span class="col-note">{SPEND[p.period].short}</span></Show>
              <Show when={at() >= 0}><span class="sort-mark">{p.sorts[at()]!.dir === 1 ? "▲" : "▼"}<Show when={p.sorts.length > 1}><sub>{at() + 1}</sub></Show></span></Show>
            </button>
          );
        }}</For>
      </div>
      <div class="fleet-body" ref={box} onScroll={(e) => setTop(e.currentTarget.scrollTop)}>
        <div style={{ height: `${items().length * ROW}px`, position: "relative" }}>
          <div style={{ transform: `translateY(${first() * ROW}px)` }}>
            <For each={visible()}>{(it) => it.kind === "group"
              ? <GroupRow g={it.g} open={!collapsed().has(it.g.key)} onToggle={() => toggle(it.g.key)} showGroupCol={p.showGroupCol} />
              : <AgentRow a={it.a} period={p.period} hot={p.hovered === it.a.id} onHover={p.onHover} now={p.now} showGroupCol={p.showGroupCol} />}
            </For>
          </div>
        </div>
      </div>
      <div class="fleet-row fleet-total" role="row">
        <span class="cell c-state"><b>{p.total.count}</b>&nbsp;agents</span>
        <span class="cell c-name"><StateCounts t={p.total} /></span>
        <Show when={p.showGroupCol}><span class="cell c-group" /></Show>
        <span class="cell c-zone" />
        <span class="cell c-health r" />
        <span class="cell c-xp r num">{p.total.xp == null ? DASH : compact(p.total.xp)}</span>
        <span class="cell c-deaths r num">{p.total.deaths ?? DASH}</span>
        <span class="cell c-quests r num">{p.total.quests ?? DASH}</span>
        <span class="cell c-spend r num">{money(p.total.spend)}</span>
        <span class="cell c-model" /><span class="cell c-seen r" />
      </div>
    </div>
  );
}

export function StateCounts(p: { t: Totals }) {
  return (
    <span class="state-counts">
      <Show when={p.t.playing}><span class="tone-ok" title="Playing"><i />{p.t.playing}</span></Show>
      <Show when={p.t.combat}><span class="tone-warn" title="In combat"><i />{p.t.combat}</span></Show>
      <Show when={p.t.dead}><span class="tone-err" title="Dead"><i />{p.t.dead}</span></Show>
      <Show when={p.t.stale}><span class="tone-stale" title="Stale"><i />{p.t.stale}</span></Show>
      <Show when={p.t.offline}><span class="tone-off" title="Offline"><i />{p.t.offline}</span></Show>
    </span>
  );
}

function GroupRow(p: { g: Group; open: boolean; onToggle: () => void; showGroupCol: boolean }) {
  const t = () => p.g.totals;
  return (
    <div class="fleet-row fleet-group" role="row" onClick={p.onToggle}>
      <span class="cell c-state"><Icon name="chevron" size={14} class={p.open ? "rot" : ""} /></span>
      <span class="cell c-name group-name"><b>{p.g.label}</b><span class="dim">{t().count}</span><StateCounts t={t()} /></span>
      <Show when={p.showGroupCol}><span class="cell c-group" /></Show>
      <span class="cell c-zone" /><span class="cell c-health r" />
      <span class="cell c-xp r num">{t().xp == null ? DASH : compact(t().xp!)}</span>
      <span class="cell c-deaths r num">{t().deaths ?? DASH}</span>
      <span class="cell c-quests r num">{t().quests ?? DASH}</span>
      <span class="cell c-spend r num">{money(t().spend)}</span>
      <span class="cell c-model" /><span class="cell c-seen r" />
    </div>
  );
}

function AgentRow(p: { a: AgentSummary; period: SpendPeriod; hot: boolean; onHover: (id: string | null) => void; now: number; showGroupCol: boolean }) {
  const pl = () => p.a.status?.player ?? null;
  const hp = () => (pl() ? Math.round((100 * pl()!.health) / Math.max(1, pl()!.health_max)) : null);
  return (
    <A href={`/agents/${encodeURIComponent(p.a.id)}`} class={`fleet-row fleet-agent state-${p.a.badge}`} classList={{ hot: p.hot }} role="row"
      onMouseEnter={() => p.onHover(p.a.id)} onMouseLeave={() => p.onHover(null)}>
      <span class="cell c-state"><StateBadge badge={p.a.badge} /></span>
      <span class="cell c-name">
        <i class="cls-dot" style={{ background: classColor(pl()?.class) }} />
        <b>{pl()?.name ?? p.a.name}</b>
        <span class="dim">{pl() ? `${pl()!.level} ${race(pl()!.race)} ${pl()!.class_name}` : BADGE[p.a.badge].label}</span>
      </span>
      <Show when={p.showGroupCol}><span class="cell c-group dim">{p.a.group ?? "–"}</span></Show>
      <span class="cell c-zone">{pl() ? <>{pl()!.subzone || pl()!.zone}<Show when={pl()!.subzone}><span class="dim"> · {pl()!.zone}</span></Show></> : <span class="dim">–</span>}</span>
      <span class="cell c-health r">
        <Show when={hp() != null} fallback={<span class="dim">–</span>}>
          <span class="hp-mini"><i style={{ width: `${hp()}%` }} classList={{ low: hp()! < 35 }} /></span><span class="num">{hp()}%</span>
        </Show>
      </span>
      <span class="cell c-xp r num">{p.a.session.xpPerHour ? compact(p.a.session.xpPerHour) : DASH}</span>
      <span class="cell c-deaths r num" classList={{ bad: (p.a.session.deaths ?? 0) > 0 }}>{p.a.session.deaths ?? DASH}</span>
      <span class="cell c-quests r num">{p.a.session.quests ?? DASH}</span>
      <span class="cell c-spend r num">{money(p.a.session.spend[p.period])}</span>
      <span class="cell c-model dim" title={p.a.harness.model ?? ""}>{model(p.a.harness.model)}</span>
      <span class="cell c-seen r dim">{since(p.a.seen, p.now)}</span>
    </A>
  );
}
