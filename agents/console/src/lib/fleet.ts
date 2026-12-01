// Sorting, filtering, grouping and totals for the fleet: pure functions, shared by the table, the
// cards and the map so all three always agree on what is shown.
import { ATTENTION, BADGE, model } from "./format";
import type { AgentSummary, Badge, SpendPeriod } from "./types";

export type Filter = "all" | "playing" | "attention" | "offline";
export type SortKey = "state" | "name" | "level" | "group" | "zone" | "health" | "xp" | "deaths" | "quests" | "spend" | "model" | "seen";
export interface Sort { key: SortKey; dir: 1 | -1 }
export type GroupBy = "none" | "group" | "harness" | "model" | "state" | "zone";

const STATE_ORDER: Record<Badge, number> = { dead: 0, stale: 1, combat: 2, login: 3, world: 4, offline: 5 };
const PLAYING: Badge[] = ["world", "combat"];

export const isPlaying = (a: AgentSummary) => PLAYING.includes(a.badge);
export const needsAttention = (a: AgentSummary) => ATTENTION.includes(a.badge);

export function matches(a: AgentSummary, filter: Filter, query: string, selection: Set<string> | null): boolean {
  if (selection && !selection.has(a.id)) return false;
  if (filter === "playing" && !isPlaying(a)) return false;
  if (filter === "attention" && !needsAttention(a)) return false;
  if (filter === "offline" && a.badge !== "offline") return false;
  const q = query.trim().toLowerCase();
  if (!q) return true;
  const p = a.status?.player;
  return [a.name, a.account, a.group, p?.name, p?.zone, p?.subzone, p?.class_name, p?.race, a.harness.model, a.harness.kind]
    .some((s) => s?.toLowerCase().includes(q));
}

function value(a: AgentSummary, key: SortKey, period: SpendPeriod): number | string {
  const p = a.status?.player;
  switch (key) {
    case "state": return STATE_ORDER[a.badge];
    case "name": return (p?.name ?? a.name).toLowerCase();
    case "level": return p?.level ?? -1;
    case "group": return a.group ?? "";
    case "zone": return `${p?.zone ?? "~"} ${p?.subzone ?? ""}`;
    case "health": return p ? p.health / Math.max(1, p.health_max) : 2;
    case "xp": return a.session.xpPerHour ?? -1;
    case "deaths": return a.session.deaths ?? -1;
    case "quests": return a.session.quests ?? -1;
    case "spend": return a.session.spend[period] ?? -1;
    case "model": return model(a.harness.model);
    case "seen": return a.seen ? -Date.parse(a.seen) : Infinity;
  }
}

/** Multi-key sort: the first key decides, later keys break ties; name last for stability. Spend
 *  sorts by the period shown (this session, today or all time). */
export function sortAgents(list: AgentSummary[], sorts: Sort[], period: SpendPeriod = "session"): AgentSummary[] {
  const keys = [...sorts, { key: "name" as const, dir: 1 as const }];
  return [...list].sort((x, y) => {
    for (const s of keys) {
      const a = value(x, s.key, period), b = value(y, s.key, period);
      if (a < b) return -s.dir;
      if (a > b) return s.dir;
    }
    return 0;
  });
}

/** Clicking a column: plain click sorts by it alone (toggling direction); shift adds or flips it as
 *  a further key; numbers start descending (biggest spend first), text ascending. */
export function nextSorts(sorts: Sort[], key: SortKey, add: boolean): Sort[] {
  const start: 1 | -1 = ["level", "xp", "deaths", "quests", "spend"].includes(key) ? -1 : 1;
  const at = sorts.findIndex((s) => s.key === key);
  if (!add) return [{ key, dir: at === 0 && sorts.length === 1 ? (-sorts[0]!.dir as 1 | -1) : start }];
  if (at < 0) return [...sorts, { key, dir: start }];
  return sorts.map((s, i) => (i === at ? { key, dir: (-s.dir) as 1 | -1 } : s));
}

/** Counts by state, and sums of what the harnesses measured: null while no agent in the list has
 *  reported a value (unmeasured is not zero). XP/h sums the agents that are playing; spend is for
 *  the period shown. */
export interface Totals { count: number; playing: number; combat: number; dead: number; stale: number; offline: number; xp: number | null; deaths: number | null; quests: number | null; spend: number | null }
const add = (sum: number | null, v: number | null) => (v == null ? sum : (sum ?? 0) + v);
export function totals(list: AgentSummary[], period: SpendPeriod = "session"): Totals {
  const t: Totals = { count: 0, playing: 0, combat: 0, dead: 0, stale: 0, offline: 0, xp: null, deaths: null, quests: null, spend: null };
  for (const a of list) {
    t.count++;
    if (isPlaying(a)) { t.playing++; t.xp = add(t.xp, a.session.xpPerHour); }
    if (a.badge === "combat") t.combat++;
    if (a.badge === "dead") t.dead++;
    if (a.badge === "stale") t.stale++;
    if (a.badge === "offline") t.offline++;
    t.deaths = add(t.deaths, a.session.deaths);
    t.quests = add(t.quests, a.session.quests);
    t.spend = add(t.spend, a.session.spend[period]);
  }
  return t;
}

export interface Group { key: string; label: string; agents: AgentSummary[]; totals: Totals }
export function groupAgents(list: AgentSummary[], by: GroupBy, period: SpendPeriod = "session"): Group[] {
  if (by === "none") return [{ key: "all", label: "All agents", agents: list, totals: totals(list, period) }];
  const label = (a: AgentSummary): string => {
    switch (by) {
      case "group": return a.group ?? "Ungrouped";
      case "harness": return a.harness.kind === "none" ? "No harness" : `${a.harness.kind} harness`;
      case "model": return a.harness.model ? model(a.harness.model) : "Manual";
      case "state": return BADGE[a.badge].label;
      case "zone": return a.status?.player?.zone ?? "Not in the world";
    }
  };
  const map = new Map<string, AgentSummary[]>();
  for (const a of list) {
    const k = label(a);
    map.set(k, [...(map.get(k) ?? []), a]);
  }
  // Groups in the order their first member appears, so the sort still reads top to bottom.
  return [...map.entries()].map(([k, agents]) => ({ key: k, label: k, agents, totals: totals(agents, period) }));
}
