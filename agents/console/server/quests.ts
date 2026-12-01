// An agent's quest log for the Quests & plan tab. The client's control port answers `GET /quests`
// (crates/wrathplus-agent: titles, levels, headers, objectives) once it has the route; a client
// without it answers 404, and until then (or while it does not answer) the log comes from the
// scorecard's newest sample, which holds each quest's id and whether it is complete. A 404 is
// remembered for a while so an older client is not asked on every poll, then asked again (it may
// have been rebuilt).

import type { Sample } from "../../mcp/src/scorecard.ts";

export interface QuestObjective { text: string; done: boolean }
export interface Quest {
  id: number | null;
  title: string | null;
  level: number | null;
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
  quests: Quest[];
}

/** How long a 404 from `/quests` is believed before the client is asked again. */
export const MISSING_MS = 5 * 60_000;

const str = (v: unknown) => (typeof v === "string" && v ? v : null);
const num = (v: unknown) => (typeof v === "number" && Number.isFinite(v) ? v : null);

/** The client's `/quests` body as quests, or null when it is not one (a Lua error, say). Lenient
 *  about fields, strict about shape: `{ quests: [...] }`. */
export function questsFromClient(body: unknown): Quest[] | null {
  const list = (body as { quests?: unknown } | null)?.quests;
  if (!Array.isArray(list)) return null;
  return list.flatMap((q): Quest[] => {
    if (!q || typeof q !== "object") return [];
    const o = q as Record<string, unknown>;
    const objectives = Array.isArray(o.objectives)
      ? o.objectives.flatMap((x) => {
          const text = str((x as { text?: unknown } | null)?.text);
          return text ? [{ text, done: (x as { done?: unknown }).done === true }] : [];
        })
      : [];
    return [{ id: num(o.id), title: str(o.title), level: num(o.level), header: str(o.header), complete: o.complete === true, failed: o.failed === true, objectives }];
  });
}

/** The newest sample's quests: ids and completion, in id order. */
export function questsFromSample(sample: Sample | undefined): QuestLog {
  if (!sample) return { source: null, at: null, quests: [] };
  const quests = Object.entries(sample.quests ?? {})
    .map(([id, complete]) => ({ id: Number(id), title: null, level: null, header: null, complete: complete === true, failed: false, objectives: [] }))
    .sort((a, b) => a.id - b.id);
  return { source: "scorecard", at: new Date(sample.at).toISOString(), quests };
}

/** Asks a client for `path` (its token added by the caller); null when there is no client to ask. */
export type ClientGet = (path: string) => Promise<Response> | null;

export class QuestReader {
  /** Per agent: until when its client is believed not to have `/quests`. */
  #missing = new Map<string, number>();

  async read(agent: string, get: ClientGet, newest: () => Sample | undefined, now = Date.now()): Promise<QuestLog> {
    if ((this.#missing.get(agent) ?? 0) <= now) {
      try {
        const asked = get("/quests");
        const r = asked ? await asked : null;
        if (r?.status === 404) this.#missing.set(agent, now + MISSING_MS);
        else if (r?.ok) {
          const quests = questsFromClient(await r.json());
          if (quests) {
            this.#missing.delete(agent);
            return { source: "client", at: null, quests };
          }
        }
      } catch {
        // Not answering: the scorecard's last word stands in.
      }
    }
    return questsFromSample(newest());
  }
}
