// Worn gear's wear, as Upkeep.durability() reads it (crates/wrathplus-agent/lua/wp/upkeep.lua),
// put in one line for the state summary and both harnesses' check-ins and reflections. Wear is
// read with GetInventoryItemDurability, anywhere: GetRepairAllCost answers only at an open
// merchant that repairs, so a test of wear built on it reads "nothing to repair" everywhere else.

/** One worn item under the low mark: inventory slot, its name ("Chest"), durability now and max. */
export interface WornItem {
  slot: number;
  name: string;
  cur: number;
  max: number;
}

/** Upkeep.durability(): items at 0, items above 0 under 20%, the lowest few, lowest first. */
export interface Gear {
  broken: number;
  low: number;
  worst: WornItem[];
}

/** The Lua that reads it with the money carried: { gear, money } (gear nil without wp.upkeep). */
export const GEAR_LUA =
  "return { gear = (Upkeep and Upkeep.durability) and Upkeep.durability() or nil, money = GetMoney and GetMoney() or nil }";

const count = (v: unknown): number => (typeof v === "number" && Number.isFinite(v) ? v : 0);

/** A Lua read's value as Gear, or null when it is not one (an empty Lua table comes back as an
 *  object, so `worst` may be missing or an object). */
export function asGear(value: unknown): Gear | null {
  if (!value || typeof value !== "object") return null;
  const v = value as Record<string, unknown>;
  if (typeof v.broken !== "number" && typeof v.low !== "number") return null;
  const worst = (Array.isArray(v.worst) ? v.worst : [])
    .filter((w): w is Record<string, unknown> => !!w && typeof w === "object")
    .map((w) => ({ slot: count(w.slot), name: String(w.name ?? `slot ${count(w.slot)}`), cur: count(w.cur), max: count(w.max) }));
  return { broken: count(v.broken), low: count(v.low), worst };
}

/** Copper as "4g 76s 3c" (zero parts left out; "0c" for none). */
export function coins(copper: number): string {
  const c = Math.max(0, Math.floor(copper));
  const parts = [
    [Math.floor(c / 10_000), "g"],
    [Math.floor(c / 100) % 100, "s"],
    [c % 100, "c"],
  ] as const;
  const shown = parts.filter(([n]) => n > 0).map(([n, u]) => `${n}${u}`);
  return shown.length ? shown.join(" ") : "0c";
}

const items = (n: number) => `${n} item${n === 1 ? "" : "s"}`;

/** "Gear: 7 items broken (0 durability), 2 under 20% (Chest 0/70, Legs 0/55, Feet 0/40); you have
 *  4g 76s." Null when nothing is broken or low (or the gear was not read). */
export function gearLine(gear: Gear | null | undefined, money?: number | null): string | null {
  if (!gear || (gear.broken <= 0 && gear.low <= 0)) return null;
  const parts: string[] = [];
  if (gear.broken > 0) parts.push(`${items(gear.broken)} broken (0 durability)`);
  if (gear.low > 0) parts.push(`${gear.broken > 0 ? gear.low : items(gear.low)} under 20%`);
  const worst = gear.worst.length ? ` (${gear.worst.map((w) => `${w.name} ${w.cur}/${w.max}`).join(", ")})` : "";
  const purse = typeof money === "number" ? `; you have ${coins(money)}` : "";
  return `Gear: ${parts.join(", ")}${worst}${purse}.`;
}

/** The line from a `GEAR_LUA` answer as the client's /lua returns it, or null (nothing worn
 *  down, or no answer). */
export function gearLineFrom(answer: unknown): string | null {
  const a = (answer ?? {}) as { ok?: boolean; values?: unknown[] };
  const v = (a.ok ? a.values?.[0] : undefined) as { gear?: unknown; money?: unknown } | undefined;
  if (!v || typeof v !== "object") return null;
  return gearLine(asGear(v.gear), typeof v.money === "number" ? v.money : null);
}
