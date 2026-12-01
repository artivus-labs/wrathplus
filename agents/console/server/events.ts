// What every harness log becomes: one event shape and one metrics shape, whatever wrote them
// (agents/console/README.md, "Harness logs"). Each harness has an adapter (`example.ts`, `omp.ts`)
// that tails its files and keeps only the newest events, so memory stays bounded however long the
// logs grow.

import type { LogSource } from "./log-source.ts";

export const KINDS = ["planner", "thinking", "tool", "wake", "event", "turn", "death", "level", "quest", "note"] as const;
export type LogKind = (typeof KINDS)[number];

export interface LogEvent {
  /** The agent's id (its account) in the console. */
  agent: string;
  /** Increasing per agent, in the order the lines were written: the paging cursor. */
  seq: number;
  at: string;
  kind: LogKind;
  text: string;
}

/** Spend in USD as the harness records it: its current session; "lifetime", every call recorded
 *  in the log files as they are now (a file deleted or replaced takes its records with it); and
 *  since local midnight. null where the harness records none. */
export interface Spend { session: number | null; lifetime: number | null; today: number | null }

export interface Metrics {
  xpPerHour: number | null;
  deaths: number | null;
  quests: number | null;
  spend: Spend;
  /** The planner's turns this session. */
  turns: number | null;
  /** The harness's own session: its id and when it began. */
  session: { id: string; started: string } | null;
  /** Where the XP, deaths and quests come from: the shared scorecard's samples, the harness's own
   *  reflection windows, or its log alone. */
  measuredBy: "scorecard" | "reflections" | "log" | null;
}

export type { LogSource } from "./log-source.ts";

/** The harness's notes the console can show: to-dos, rules, plan and journal, score windows. */
export interface HarnessNotes {
  todos: { text: string; status: string }[];
  rules: { id: string; rule: string; why: string; at: string | null; dropped: boolean }[];
  plan: string | null;
  journal: string | null;
  scores: Record<string, unknown>[];
}

/** The longest text kept per event; the files keep the rest. */
export const TEXT_MAX = 2000;
/** Events kept per agent. */
export const KEEP = 5000;

export const emptyMetrics = (): Metrics => ({
  xpPerHour: null, deaths: null, quests: null, spend: { session: null, lifetime: null, today: null }, turns: null, session: null, measuredBy: null,
});

/** A local calendar day, for spend "today". */
export const dayOf = (at: string | number | Date): string => {
  const d = new Date(at);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
};

/** What every adapter shares: the bounded event list, the cursor, and dropping what a file that
 *  was replaced had contributed. */
export abstract class Adapter {
  abstract readonly kind: LogSource["kind"];
  #events: LogEvent[] = [];
  /** Which file (and generation) each event came from, kept off the event itself. */
  #from = new WeakMap<LogEvent, string>();
  #seq = 0;
  #trimmed = 0;
  #epoch = 0;
  #polled = 0;

  constructor(readonly agent: string, readonly keep = KEEP) {}

  /** The newest events, oldest first. */
  get events(): readonly LogEvent[] {
    return this.#events;
  }

  /** Changes whenever events already handed out are withdrawn (a file was replaced): a reader
   *  holding older events should load afresh. */
  get epoch(): number {
    return this.#epoch;
  }

  /** The highest seq dropped to keep the list bounded: a reader that last saw an older one missed
   *  some lines. */
  get trimmed(): number {
    return this.#trimmed;
  }

  protected push(at: string, kind: LogKind, text: string, from: string): LogEvent | null {
    const t = text.trim();
    if (!t || !at) return null;
    const event = { agent: this.agent, seq: ++this.#seq, at, kind, text: t.length > TEXT_MAX ? `${t.slice(0, TEXT_MAX - 1)}…` : t };
    this.#events.push(event);
    this.#from.set(event, from);
    // Trim in batches, so a long backlog is not shifted one event at a time.
    if (this.#events.length > this.keep * 1.25) {
      const cut = this.#events.length - this.keep;
      this.#trimmed = this.#events[cut - 1]!.seq;
      this.#events = this.#events.slice(cut);
    }
    return event;
  }

  /** Withdraw every event a file contributed (it was replaced, truncated or removed). */
  protected drop(from: string): void {
    const kept = this.#events.filter((e) => this.#from.get(e) !== from);
    if (kept.length !== this.#events.length) this.#epoch++;
    this.#events = kept;
  }

  /** Read what the files gained, at most once per `minMs`. */
  refresh(now = Date.now(), minMs = 1000): this {
    if (now - this.#polled >= minMs) {
      this.#polled = now;
      this.poll();
    }
    return this;
  }

  abstract poll(): void;
  abstract metrics(now?: Date): Metrics;
  abstract notes(): HarnessNotes;
  /** The model the harness says it runs, when its log says. */
  abstract model(): string | null;
}

export interface PageQuery { q?: string; kinds?: LogKind[]; before?: number; after?: number; limit?: number }
export interface Page {
  /** Newest first. */
  events: LogEvent[];
  /** The cursor for the next older page, or null at the oldest kept event. */
  before: number | null;
  /** The cursor to ask `after` next time. With `after`, the page holds the EARLIEST matching events
   *  newer than it (up to the limit) and this is the newest of them while `more` is true; once
   *  caught up it is `latest`. */
  after: number;
  /** More matching events newer than `after` wait: ask again before showing the page as current. */
  more: boolean;
  /** The newest event's seq. */
  latest: number;
  /** Bumped when events already served were withdrawn (a file was replaced): load afresh. */
  epoch: number;
  /** Lines between the asked `after` and the oldest kept event were dropped to bound memory. */
  gap: boolean;
  /** How many kept events match, and how many are kept; the oldest kept event's time. */
  matched: number;
  kept: number;
  since: string | null;
}

export const parseKinds = (s: string | null): LogKind[] | undefined => {
  if (!s) return undefined;
  const set = s.split(",").map((k) => k.trim()).filter((k): k is LogKind => (KINDS as readonly string[]).includes(k));
  return set;
};

/**
 * One page of an agent's events matching `q` (case-insensitive) and `kinds`, newest first:
 * - by default the newest `limit`;
 * - with `before`, the newest older than it (paging back);
 * - with `after`, the EARLIEST newer than it (paging forward: `more` says whether to ask again
 *   from `after`, so nothing between two polls is ever skipped).
 */
export function page(events: readonly LogEvent[], query: PageQuery, state: { epoch?: number; trimmed?: number } = {}): Page {
  const needle = query.q?.trim().toLowerCase() ?? "";
  const kinds = query.kinds ? new Set(query.kinds) : null;
  const limit = Math.min(500, Math.max(1, query.limit ?? 100));
  const match = (e: LogEvent) => (!kinds || kinds.has(e.kind)) && (!needle || e.text.toLowerCase().includes(needle));
  const latest = events.at(-1)?.seq ?? 0;
  let matched = 0;
  for (const e of events) if (match(e)) matched++;
  const base = { latest, epoch: state.epoch ?? 0, matched, kept: events.length, since: events[0]?.at ?? null };
  if (query.after !== undefined) {
    const after = query.after;
    const out: LogEvent[] = [];
    let more = false;
    for (const e of events) {
      if (e.seq <= after || !match(e)) continue;
      if (out.length < limit) out.push(e);
      else { more = true; break; }
    }
    return { ...base, events: out.reverse(), before: null, after: more ? out[0]!.seq : Math.max(after, latest), more, gap: after < (state.trimmed ?? 0) };
  }
  const out: LogEvent[] = [];
  let older = false;
  for (let i = events.length - 1; i >= 0; i--) {
    const e = events[i]!;
    if (!match(e) || (query.before !== undefined && e.seq >= query.before)) continue;
    if (out.length < limit) out.push(e);
    else { older = true; break; }
  }
  return { ...base, events: out, before: older ? out.at(-1)!.seq : null, after: latest, more: false, gap: false };
}

/** A notable event for the feed across agents: what the planner said, deaths, levels, quests. */
export const notable = (e: LogEvent) => e.kind === "planner" || e.kind === "death" || e.kind === "level" || e.kind === "quest";

/** The newest notable events across agents; deaths in the last half hour first. */
export function feed(all: (readonly LogEvent[])[], limit = 30, now = Date.now()): LogEvent[] {
  const picked: LogEvent[] = [];
  for (const events of all) {
    let n = 0;
    for (let i = events.length - 1; i >= 0 && n < limit; i--) {
      if (notable(events[i]!)) { picked.push(events[i]!); n++; }
    }
  }
  const recentDeath = (e: LogEvent) => e.kind === "death" && now - Date.parse(e.at) < 30 * 60_000;
  return picked
    .sort((a, b) => Number(recentDeath(b)) - Number(recentDeath(a)) || b.at.localeCompare(a.at))
    .slice(0, limit);
}

/** Metrics as served: whole XP per hour, spend to a hundredth of a cent. */
export function rounded(m: Metrics): Metrics {
  const r = (v: number | null) => (v == null ? null : Math.round(v * 10_000) / 10_000);
  return {
    ...m,
    xpPerHour: m.xpPerHour == null ? null : Math.round(m.xpPerHour),
    spend: { session: r(m.spend.session), lifetime: r(m.spend.lifetime), today: r(m.spend.today) },
  };
}
