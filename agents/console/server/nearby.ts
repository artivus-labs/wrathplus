// What is around an agent, for its zone map: the client's `GET /nearby?yards=N`
// (crates/wrathplus-agent/src/console.rs, `nearby`):
//
//   {me: {map, x, y, z, facing} | null, yards, total, truncated, cinematic, objects: [...]}
//
// each object as `AgentNearby` gives it to the agent (`guid, kind, name, level, x, y, z, distance,
// reaction, dead, in_combat, npc, quest, critter, ...`). The page gets the units and players only,
// in a smaller shape; game objects are left out. A client built before the route answers 404: that
// is believed for a while (as `/quests` is) and the page says the client is too old for it.

import type { ClientGet } from "./quests.ts";

export interface NearbyUnit {
  guid: string;
  kind: "player" | "unit";
  name: string | null;
  level: number | null;
  x: number; y: number;
  /** The client's reaction ring: hostile, neutral or friendly; null when not known. */
  reaction: "hostile" | "neutral" | "friendly" | null;
  dead: boolean;
  combat: boolean;
  /** Its quest marker ("available", "incomplete", "reward", "available_low"), if any. */
  quest: string | null;
  /** NPC services it offers (vendor, trainer, ...). */
  npc: string[];
  critter: boolean;
}

export interface NearbyAnswer {
  /** `ok`: the client answered; `unsupported`: it has no `/nearby` (built before it); `offline`:
   *  no answer (not running, not reachable, or an error, in `error`). */
  state: "ok" | "unsupported" | "offline";
  /** Where the client was when it looked (`/nearby.me`): the map id and position the units'
   *  coordinates belong to, so the page can refuse an answer from another map. */
  me: { map: number; x: number; y: number } | null;
  yards: number | null;
  total: number;
  truncated: boolean;
  units: NearbyUnit[];
  error: string | null;
}

/** How long a 404 from `/nearby` is believed before the client is asked again. */
export const MISSING_MS = 5 * 60_000;
/** The radius the page asks for by default, and the most it may ask. */
export const DEFAULT_YARDS = 120;
export const MAX_YARDS = 500;

const num = (v: unknown) => (typeof v === "number" && Number.isFinite(v) ? v : null);
const str = (v: unknown) => (typeof v === "string" && v ? v : null);
const REACTIONS = new Set(["hostile", "neutral", "friendly"]);

/** The client's `/nearby` body as the page's units, or null when it is not one. */
export function unitsFromClient(body: unknown): Omit<NearbyAnswer, "state" | "error"> | null {
  const b = body as { me?: unknown; yards?: unknown; total?: unknown; truncated?: unknown; objects?: unknown } | null;
  if (!b || !Array.isArray(b.objects)) return null;
  const units = b.objects.flatMap((o): NearbyUnit[] => {
    if (!o || typeof o !== "object") return [];
    const r = o as Record<string, unknown>;
    const x = num(r.x), y = num(r.y);
    if ((r.kind !== "player" && r.kind !== "unit") || x === null || y === null) return [];
    const reaction = str(r.reaction);
    return [{
      guid: str(r.guid) ?? `${x},${y}`, kind: r.kind, name: str(r.name), level: num(r.level), x, y,
      reaction: reaction && REACTIONS.has(reaction) ? (reaction as NearbyUnit["reaction"]) : null,
      dead: r.dead === true, combat: r.in_combat === true, quest: str(r.quest),
      npc: Array.isArray(r.npc) ? r.npc.filter((s): s is string => typeof s === "string") : [], critter: r.critter === true,
    }];
  });
  const m = b.me as { map?: unknown; x?: unknown; y?: unknown } | null | undefined;
  const me = m && num(m.map) !== null && num(m.x) !== null && num(m.y) !== null ? { map: m.map as number, x: m.x as number, y: m.y as number } : null;
  return { me, yards: num(b.yards), total: num(b.total) ?? units.length, truncated: b.truncated === true, units };
}

/** The radius asked for: a number of yards within (0, MAX_YARDS], else the default. */
export function yardsOf(param: string | null): number {
  const n = Number(param);
  return Number.isFinite(n) && n > 0 ? Math.min(MAX_YARDS, Math.round(n)) : DEFAULT_YARDS;
}

export class NearbyReader {
  /** Per agent: until when its client is believed not to have `/nearby`. */
  #missing = new Map<string, number>();

  async read(agent: string, get: ClientGet, yards: number, now = Date.now()): Promise<NearbyAnswer> {
    const none = (state: NearbyAnswer["state"], error: string | null = null): NearbyAnswer =>
      ({ state, me: null, yards: null, total: 0, truncated: false, units: [], error });
    if ((this.#missing.get(agent) ?? 0) > now) return none("unsupported");
    try {
      const asked = get(`/nearby?yards=${yards}`);
      const r = asked ? await asked : null;
      if (!r) return none("offline", "No token to ask the client with.");
      if (r.status === 404) {
        this.#missing.set(agent, now + MISSING_MS);
        return none("unsupported");
      }
      const body = (await r.json().catch(() => null)) as { error?: unknown } | null;
      const read = r.ok ? unitsFromClient(body) : null;
      if (!read) return none("offline", str(body?.error) ?? `HTTP ${r.status}`);
      this.#missing.delete(agent);
      return { state: "ok", ...read, error: null };
    } catch {
      return none("offline", "The client did not answer.");
    }
  }
}
