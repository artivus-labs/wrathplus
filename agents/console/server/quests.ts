// An agent's quest log for the Quests & plan tab. The client's control port answers `GET /quests`
// (crates/wrathplus-agent/src/console.rs, `quests_of`):
//
//   {count, quests: [{id, title, level, tag, group, daily, header, complete, failed,
//                     objectives: [{text, type, done}]}]}
//
// with a 200; a Lua error comes back as `{ok: false, error}` (also a 200; "the UI is loading" while
// the UI is not up), a stopped or slow game loop as a 503/504 `{error}`. A client built before the
// route answers 404: that is remembered for a while so it is not asked on every poll, then it is
// asked again (it may have been rebuilt). Without an answer the log comes from the scorecard's
// newest sample, which holds each quest's id and whether it is complete.

import type { Sample } from "../../mcp/src/scorecard.ts";

export interface QuestObjective { text: string; done: boolean }
export interface Quest {
  id: number | null;
  title: string | null;
  level: number | null;
  /** The quest's tag ("Elite", "Dungeon", ...), when it has one. */
  tag: string | null;
  daily: boolean;
  /** The quest log's header it sits under (a zone or a category). */
  header: string | null;
  complete: boolean;
  failed: boolean;
  objectives: QuestObjective[];
}

export interface QuestLog {
  /** `client`: the control port's `/quests`; `scorecard`: the newest sample (ids only); null: neither. */
  source: "client" | "scorecard" | null;
  /** When the scorecard's sample was taken (the client's answer is live). */
  at: string | null;
  /** The client's own count of quests in the log, when it answered. */
  count: number | null;
  quests: Quest[];
  /** What the client said instead of a quest log (a Lua error, the UI loading, the game loop busy). */
  error: string | null;
}

/** How long a 404 from `/quests` is believed before the client is asked again. */
export const MISSING_MS = 5 * 60_000;

const str = (v: unknown) => (typeof v === "string" && v ? v : null);
const num = (v: unknown) => (typeof v === "number" && Number.isFinite(v) ? v : null);

/** The client's `/quests` body as its count and quests, or null when it is not a quest log. */
export function questsFromClient(body: unknown): { count: number | null; quests: Quest[] } | null {
  const b = body as { count?: unknown; quests?: unknown } | null;
  if (!b || !Array.isArray(b.quests)) return null;
  const quests = b.quests.flatMap((q): Quest[] => {
    if (!q || typeof q !== "object") return [];
    const o = q as Record<string, unknown>;
    // An objective's text is nil in the game until its data is cached: such a line is left out.
    const objectives = Array.isArray(o.objectives)
      ? o.objectives.flatMap((x) => {
          const text = str((x as { text?: unknown } | null)?.text);
          return text ? [{ text, done: (x as { done?: unknown }).done === true }] : [];
        })
      : [];
    return [{
      id: num(o.id), title: str(o.title), level: num(o.level), tag: str(o.tag), daily: o.daily === true, header: str(o.header),
      complete: o.complete === true, failed: o.failed === true, objectives,
    }];
  });
  return { count: num(b.count), quests };
}

/** The newest sample's quests: ids and completion, in id order. */
export function questsFromSample(sample: Sample | undefined, error: string | null = null): QuestLog {
  if (!sample) return { source: null, at: null, count: null, quests: [], error };
  const quests = Object.entries(sample.quests ?? {})
    .map(([id, complete]): Quest => ({ id: Number(id), title: null, level: null, tag: null, daily: false, header: null, complete: complete === true, failed: false, objectives: [] }))
    .sort((a, b) => a.id! - b.id!);
  return { source: "scorecard", at: new Date(sample.at).toISOString(), count: quests.length, quests, error };
}

/** Asks a client for `path` (its token added by the caller); null when there is no client to ask. */
export type ClientGet = (path: string) => Promise<Response> | null;

export class QuestReader {
  /** Per agent: until when its client is believed not to have `/quests`. */
  #missing = new Map<string, number>();

  async read(agent: string, get: ClientGet, newest: () => Sample | undefined, now = Date.now()): Promise<QuestLog> {
    let error: string | null = null;
    if ((this.#missing.get(agent) ?? 0) <= now) {
      try {
        const asked = get("/quests");
        const r = asked ? await asked : null;
        if (r?.status === 404) this.#missing.set(agent, now + MISSING_MS);
        else if (r) {
          const body = (await r.json().catch(() => null)) as { error?: unknown } | null;
          const log = r.ok ? questsFromClient(body) : null;
          if (log) {
            this.#missing.delete(agent);
            return { source: "client", at: null, ...log, error: null };
          }
          error = str(body?.error) ?? `HTTP ${r.status}`;
        }
      } catch {
        // Not answering: the scorecard's last word stands in.
      }
    }
    return questsFromSample(newest(), error);
  }
}
