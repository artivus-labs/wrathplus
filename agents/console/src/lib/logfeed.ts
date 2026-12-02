// Following an agent's log from the page: the first page, older pages on request, and every new
// matching line exactly once. New lines are fetched forward from the last seen seq (`after`), the
// earliest first, and drained page by page until the server says there are no more before the
// cursor moves, so a burst bigger than a page (or a tab that slept) skips nothing. Polls never
// overlap, and lines are kept unique by seq. Repeats come folded (one line with a count); a run
// that grows between polls comes back as its new events marked `joins`, and is added to the line
// already shown. A withdrawn file (`epoch` changed) or a restarted
// server (a new `incarnation`: its seqs number the lines afresh) loads afresh.

import type { LogEvent, LogKind, LogPage } from "./types";

export interface LogQuery { q?: string; kinds?: LogKind[]; before?: number; after?: number; limit?: number }

/** The log route's query string: an empty kinds list asks for nothing ("none"). */
export function logQuery(query: LogQuery): string {
  const p = new URLSearchParams();
  if (query.q) p.set("q", query.q);
  if (query.kinds) p.set("kinds", query.kinds.length ? query.kinds.join(",") : "none");
  for (const k of ["before", "after", "limit"] as const) if (query[k] !== undefined) p.set(k, String(query[k]));
  return p.toString();
}

/** `newer` (newest first) above `older`: a `joins` line at the bottom of `newer` is added to the
 *  top line of `older` (the same text), as one run. */
export function stack(newer: LogEvent[], older: LogEvent[]): LogEvent[] {
  const bottom = newer.at(-1);
  const top = older[0];
  if (!bottom?.joins || !top || top.kind !== bottom.kind || top.text !== bottom.text) {
    return bottom?.joins ? [...newer.slice(0, -1), withoutJoins(bottom), ...older] : [...newer, ...older];
  }
  const run: LogEvent = { ...withoutJoins(bottom), count: (top.count ?? 1) + (bottom.count ?? 1), from: top.from ?? top.seq, first: top.first ?? top.at };
  return [...newer.slice(0, -1), run, ...older.slice(1)];
}

function withoutJoins(l: LogEvent): LogEvent {
  const { joins: _, ...rest } = l;
  return rest;
}

/** The events a list of lines stands for. */
export const eventCount = (lines: LogEvent[]) => lines.reduce((n, l) => n + (l.count ?? 1), 0);

export type FetchPage = (query: LogQuery) => Promise<LogPage>;

export interface FollowState {
  /** Newest first. */
  lines: LogEvent[];
  before: number | null;
  /** The forward cursor: every matching line up to it is in `lines` (or older than the first page). */
  after: number;
  epoch: number;
  /** The server incarnation the seqs and cursors belong to. */
  incarnation: string;
  matched: number; kept: number; since: string | null;
  session: string | null; harness: string | null;
  /** Lines were dropped by the server (more arrived than it keeps) since the page last caught up. */
  gap: boolean;
}

export class LogFollower {
  state: FollowState | null = null;
  #chain: Promise<unknown> = Promise.resolve();
  #generation = 0;

  constructor(readonly fetchPage: FetchPage, readonly filter: () => Omit<LogQuery, "before" | "after" | "limit">, readonly pageSize = 100, readonly onChange: (s: FollowState | null) => void = () => {}) {}

  /** Run one step after the ones before it: loads, pages and polls never interleave. */
  #serial<T>(step: () => Promise<T>): Promise<T> {
    const next = this.#chain.then(step, step);
    this.#chain = next.catch(() => {});
    return next;
  }

  #set(s: FollowState | null): void {
    this.state = s;
    this.onChange(s);
  }

  /** The newest page for the current filter, replacing what is shown. */
  load(): Promise<void> {
    const mine = ++this.#generation;
    return this.#serial(async () => {
      if (mine !== this.#generation) return;
      const r = await this.fetchPage({ ...this.filter(), limit: this.pageSize });
      if (mine !== this.#generation) return;
      this.#set({
        lines: r.events, before: r.before, after: r.after, epoch: r.epoch, incarnation: r.incarnation, matched: r.matched, kept: r.kept, since: r.since,
        session: r.session?.id ?? null, harness: r.harness, gap: false,
      });
    });
  }

  /** The next older page, below what is shown. */
  older(): Promise<void> {
    const mine = this.#generation;
    return this.#serial(async () => {
      const s = this.state;
      if (!s?.before || mine !== this.#generation) return;
      const r = await this.fetchPage({ ...this.filter(), before: s.before, limit: this.pageSize });
      if (mine !== this.#generation || this.state !== s) return;
      // Another server's seqs: what is shown cannot be paged from; start over.
      if (r.incarnation !== s.incarnation || r.epoch !== s.epoch) {
        this.#generation++;
        return void (await this.#reload());
      }
      const seen = new Set(s.lines.map((l) => l.seq));
      this.#set({ ...s, lines: [...s.lines, ...r.events.filter((l) => !seen.has(l.seq))], before: r.before });
    });
  }

  /** Everything new since the cursor, drained page by page. */
  poll(): Promise<void> {
    const mine = this.#generation;
    return this.#serial(async () => {
      let s = this.state;
      if (!s || mine !== this.#generation) return;
      const seen = new Set(s.lines.map((l) => l.seq));
      let fresh: LogEvent[] = [];
      let cursor = s.after;
      let gap = s.gap;
      for (;;) {
        const r = await this.fetchPage({ ...this.filter(), after: cursor, limit: this.pageSize });
        if (mine !== this.#generation) return;
        if (r.epoch !== s.epoch || r.incarnation !== s.incarnation) {
          // Lines already shown were withdrawn, or the server restarted: start over.
          this.#generation++;
          return void (await this.#reload());
        }
        // Each page is newest first and older than the next one. A first page that joins the shown
        // top line keeps its mark until it meets it; a later page joins the page before.
        const got = r.events.filter((l) => !seen.has(l.seq));
        fresh = fresh.length ? stack(got, fresh) : got;
        for (const l of r.events) seen.add(l.seq);
        gap ||= r.gap;
        cursor = r.after;
        s = { ...s, matched: r.matched, kept: r.kept, since: r.since };
        if (!r.more) break;
      }
      this.#set({ ...s, lines: stack(fresh, s.lines), after: cursor, gap });
    });
  }

  async #reload(): Promise<void> {
    const r = await this.fetchPage({ ...this.filter(), limit: this.pageSize });
    this.#set({
      lines: r.events, before: r.before, after: r.after, epoch: r.epoch, incarnation: r.incarnation, matched: r.matched, kept: r.kept, since: r.since,
      session: r.session?.id ?? null, harness: r.harness, gap: false,
    });
  }
}
