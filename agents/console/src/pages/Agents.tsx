import { useNavigate } from "@solidjs/router";
import { createEffect, createMemo, createResource, createSignal, For, onCleanup, Show } from "solid-js";
import { AgentCard } from "../components/AgentCard";
import { AgentForm, AttachForm } from "../components/AgentForm";
import { FleetTable, StateCounts } from "../components/FleetTable";
import { Icon } from "../components/Icon";
import { Feed } from "../components/Log";
import { WorldMap } from "../components/WorldMap";
import { api } from "../lib/api";
import { type Filter, type GroupBy, groupAgents, isPlaying, matches, needsAttention, nextSorts, type Sort, type SortKey, sortAgents, totals } from "../lib/fleet";
import { compact, money, SPEND, SPEND_PERIODS } from "../lib/format";
import type { SpendPeriod } from "../lib/types";

/** Above this many agents the landing opens on the dense rows view, unless the user chose. */
export const CARDS_UP_TO = 12;
const REFRESH_MS = 2000;

function stored<T>(key: string, fallback: T): T {
  try {
    const v = localStorage.getItem(`console.${key}`);
    return v ? (JSON.parse(v) as T) : fallback;
  } catch {
    return fallback;
  }
}
const store = (key: string, v: unknown) => localStorage.setItem(`console.${key}`, JSON.stringify(v));

const FILTERS: [Filter, string][] = [["all", "All"], ["playing", "Playing"], ["attention", "Attention"], ["offline", "Offline"]];
const CARD_SORTS: [SortKey, string][] = [["state", "Needs attention first"], ["name", "Name"], ["level", "Level"], ["xp", "XP per hour"], ["spend", "Spend"], ["deaths", "Deaths"], ["seen", "Last seen"]];

export default function Agents() {
  const [agents, { refetch }] = createResource(api.agents);
  const [harnesses] = createResource(api.harnesses);
  const [drawer, setDrawer] = createSignal<"new" | "attach" | null>(null);
  const navigate = useNavigate();
  const made = (id: string) => { setDrawer(null); navigate(`/agents/${encodeURIComponent(id)}?tab=settings`); };
  const [now, setNow] = createSignal(Date.now());
  const tick = setInterval(() => setNow(Date.now()), 1000);
  const poll = setInterval(() => refetch(), REFRESH_MS);
  onCleanup(() => { clearInterval(tick); clearInterval(poll); });

  const [query, setQuery] = createSignal("");
  const [filter, setFilter] = createSignal<Filter>("all");
  const [sorts, setSorts] = createSignal<Sort[]>(stored("sorts", [{ key: "state", dir: 1 }]));
  const [groupBy, setGroupBy] = createSignal<GroupBy>(stored("groupBy", "none"));
  const [chosenView, setChosenView] = createSignal<"cards" | "rows" | null>(stored("view", null));
  const [hovered, setHovered] = createSignal<string | null>(null);
  const [period, setPeriod] = createSignal<SpendPeriod>(stored("spend", "session"));
  // The map's selection (a clicked cluster): the table and cards show only its agents until cleared.
  const [selection, setSelection] = createSignal<{ ids: Set<string>; label: string } | null>(null);
  const select = (ids: string[] | null, label?: string) => setSelection(ids ? { ids: new Set(ids), label: label ?? `${ids.length} on the map` } : null);
  // Narrow screens show the list or the map, not both.
  const [mobileMap, setMobileMap] = createSignal(false);
  createEffect(() => store("sorts", sorts()));
  createEffect(() => store("groupBy", groupBy()));
  createEffect(() => store("spend", period()));

  // `agents.latest` keeps the last list on screen while a refresh is in flight.
  const all = () => agents.latest ?? [];
  const view = () => chosenView() ?? (all().length > CARDS_UP_TO ? "rows" : "cards");
  const chooseView = (v: "cards" | "rows") => { setChosenView(v); store("view", v); };
  const counts = createMemo(() => ({
    all: all().length,
    playing: all().filter(isPlaying).length,
    attention: all().filter(needsAttention).length,
    offline: all().filter((a) => a.badge === "offline").length,
  }));
  const shown = createMemo(() => sortAgents(all().filter((a) => matches(a, filter(), query(), selection()?.ids ?? null)), sorts(), period()));
  const groups = createMemo(() => groupAgents(shown(), groupBy(), period()));
  const overall = createMemo(() => totals(all(), period()));

  return (
    <div class="page landing" classList={{ dense: view() === "rows" }}>
      <header class="page-head">
        <div>
          <p class="eyebrow">WrathPlus agents</p>
          <h1 class="display">Agents</h1>
        </div>
        <Show when={all().length}>
          <dl class="kpis">
            <div><dt>Playing</dt><dd class="num">{counts().playing}<span class="dim">/{counts().all}</span></dd></div>
            <div classList={{ alert: counts().attention > 0 }}><dt>Need attention</dt><dd class="num">{counts().attention}</dd></div>
            <div><dt>XP per hour, all</dt><dd class="num">{overall().xp == null ? "–" : compact(overall().xp!)}</dd></div>
            <div><dt>Deaths</dt><dd class="num">{overall().deaths ?? "–"}</dd></div>
            <div title={SPEND[period()].hint}><dt>Spend, {SPEND[period()].short}</dt><dd class="num">{money(overall().spend)}</dd></div>
          </dl>
          <div class="head-actions">
            <button class="btn ghost" onClick={() => setDrawer("attach")}><Icon name="link" size={15} />Attach</button>
            <button class="btn primary" onClick={() => setDrawer("new")}><Icon name="plus" size={15} />New agent</button>
          </div>
        </Show>
      </header>

      <Show when={agents.error}><div class="banner err">The console server did not answer: {String(agents.error)}</div></Show>

      <Show when={!agents.loading && !agents.error && all().length === 0}>
        <section class="empty">
          <div class="empty-art" aria-hidden="true"><span /><span /><span /></div>
          <h2 class="display">No agents yet</h2>
          <p>An agent is a realm account with its own headless client, played by a harness and a model you choose. Agents made in the launcher, with <code>bun run agent add</code> or by an eval run show up here too.</p>
          <div class="empty-actions">
            <button class="btn primary" onClick={() => setDrawer("new")}><Icon name="plus" size={15} />Create your first agent</button>
            <button class="btn ghost" onClick={() => setDrawer("attach")}><Icon name="link" size={15} />Attach a running client</button>
          </div>
        </section>
      </Show>

      <Show when={all().length}>
        <div class="toolbar">
          <label class="search">
            <Icon name="search" />
            <input type="search" placeholder="Search agents, zones, models…" value={query()} onInput={(e) => setQuery(e.currentTarget.value)} />
          </label>
          <div class="segmented" role="radiogroup" aria-label="Filter">
            <For each={FILTERS}>{([k, label]) => (
              <button role="radio" aria-checked={filter() === k} classList={{ on: filter() === k, alert: k === "attention" && counts().attention > 0 }} onClick={() => setFilter(k)}>
                {label}<span class="count">{counts()[k]}</span>
              </button>
            )}</For>
          </div>
          <label class="select">
            <span class="dim">Group</span>
            <select value={groupBy()} onChange={(e) => setGroupBy(e.currentTarget.value as GroupBy)}>
              <option value="none">None</option>
              <option value="group">Run / raid / party</option>
              <option value="harness">Harness</option>
              <option value="model">Model</option>
              <option value="state">State</option>
              <option value="zone">Zone</option>
            </select>
          </label>
          <label class="select" title="The spend shown in the column, the totals and the cards">
            <span class="dim">Spend</span>
            <select value={period()} onChange={(e) => setPeriod(e.currentTarget.value as SpendPeriod)}>
              <For each={SPEND_PERIODS}>{(k) => <option value={k} title={SPEND[k].hint}>{SPEND[k].label}</option>}</For>
            </select>
          </label>
          <Show when={view() === "cards"}>
            <label class="select">
              <span class="dim">Sort</span>
              <select value={sorts()[0]!.key} onChange={(e) => setSorts(nextSorts([], e.currentTarget.value as SortKey, false))}>
                <For each={CARD_SORTS}>{([k, label]) => <option value={k}>{label}</option>}</For>
              </select>
            </label>
          </Show>
          <Show when={selection()}>{(s) => (
            <span class="chip sel-chip"><Icon name="map" size={13} />{s().label}
              <button class="chip-x" aria-label="Clear the map selection" onClick={() => setSelection(null)}><Icon name="x" size={12} /></button></span>
          )}</Show>
          <span class="spacer" />
          <button class="btn ghost only-narrow" onClick={() => setMobileMap(!mobileMap())}><Icon name={mobileMap() ? "list" : "map"} size={15} />{mobileMap() ? "List" : "Map"}</button>
          <div class="segmented icons" aria-label="View">
            <button classList={{ on: view() === "cards" }} onClick={() => chooseView("cards")} aria-label="Cards" title="Cards"><Icon name="grid" /></button>
            <button classList={{ on: view() === "rows" }} onClick={() => chooseView("rows")} aria-label="Rows" title="Rows"><Icon name="list" /></button>
          </div>
        </div>

        <div class="overview" classList={{ "show-map": mobileMap() }}>
        <div class="overview-list">
        <Show when={shown().length} fallback={<div class="none"><p>No agents match.</p><button class="linkish" onClick={() => { setQuery(""); setFilter("all"); setSelection(null); }}>Clear filters</button></div>}>
          <Show when={view() === "cards"} fallback={
            <FleetTable groups={groups()} grouped={groupBy() !== "none"} sorts={sorts()} onSort={(k, add) => setSorts(nextSorts(sorts(), k, add))}
              total={totals(shown(), period())} period={period()} hovered={hovered()} onHover={setHovered} now={now()} showGroupCol={groupBy() !== "group" && all().some((a) => a.group)} />
          }>
            <For each={groups()}>{(g) => (
              <section class="card-group">
                <Show when={groupBy() !== "none"}>
                  <header class="card-group-head">
                    <h2>{g.label}</h2><span class="dim">{g.totals.count}</span><StateCounts t={g.totals} />
                    <span class="spacer" />
                    <Show when={g.totals.xp != null}><span class="num">{compact(g.totals.xp!)} <span class="dim">XP/h</span></span></Show>
                    <Show when={g.totals.deaths != null}><span class="num" classList={{ bad: g.totals.deaths! > 0 }}>{g.totals.deaths} <span class="dim">deaths</span></span></Show>
                    <Show when={g.totals.spend != null}><span class="num">{money(g.totals.spend)} <span class="dim">{SPEND[period()].short}</span></span></Show>
                  </header>
                </Show>
                <div class="cards">
                  <For each={g.agents}>{(a) => <AgentCard agent={a} period={period()} now={now()} hot={hovered() === a.id} onHover={setHovered} />}</For>
                </div>
              </section>
            )}</For>
          </Show>
        </Show>
        </div>
        <aside class="overview-side">
          <WorldMap agents={all()} hovered={hovered()} onHover={setHovered} selection={selection()?.ids ?? null} onSelect={select} />
          <Feed agents={all()} now={now()} onHover={setHovered} />
        </aside>
        </div>
      </Show>

      <Show when={drawer() === "new"}><AgentForm harnesses={harnesses() ?? []} onClose={() => setDrawer(null)} onDone={made} /></Show>
      <Show when={drawer() === "attach"}><AttachForm harnesses={harnesses() ?? []} onClose={() => setDrawer(null)} onDone={made} /></Show>
    </div>
  );
}
