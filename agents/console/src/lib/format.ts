import type { Badge } from "./types";

/** The game's own class colours (RAID_CLASS_COLORS), the one place colour means identity. */
export const CLASS_COLOR: Record<string, string> = {
  WARRIOR: "#c79c6e", PALADIN: "#f58cba", HUNTER: "#abd473", ROGUE: "#fff569", PRIEST: "#f0f0f0",
  DEATHKNIGHT: "#c41f3b", SHAMAN: "#0070de", MAGE: "#69ccf0", WARLOCK: "#9482c9", DRUID: "#ff7d0a",
};
export const classColor = (c?: string | null) => (c && CLASS_COLOR[c]) || "#8b94a3";

const RACE: Record<string, string> = { NightElf: "Night Elf", Scourge: "Undead", BloodElf: "Blood Elf" };
export const race = (r?: string | null) => (r ? RACE[r] ?? r : "");


export const BADGE: Record<Badge, { label: string; tone: string; hint: string }> = {
  world: { label: "In world", tone: "ok", hint: "Playing; the client answered in the last 30 s" },
  combat: { label: "In combat", tone: "warn", hint: "In world and fighting" },
  dead: { label: "Dead", tone: "err", hint: "The character is dead or a ghost" },
  login: { label: "Logging in", tone: "info", hint: "Client up, not in the world yet" },
  stale: { label: "Stale", tone: "stale", hint: "The client process is up but has not answered for over 30 s" },
  offline: { label: "Offline", tone: "off", hint: "No client running for this agent" },
};
export const ATTENTION: Badge[] = ["dead", "stale"];

export function ago(iso: string | null, now = Date.now()): string {
  if (!iso) return "never";
  const s = Math.max(0, Math.round((now - Date.parse(iso)) / 1000));
  if (s < 5) return "just now";
  if (s < 60) return `${s}s ago`;
  if (s < 3600) return `${Math.floor(s / 60)}m ago`;
  if (s < 86400) return `${Math.floor(s / 3600)}h ${Math.floor((s % 3600) / 60)}m ago`;
  return `${Math.floor(s / 86400)}d ago`;
}
export function duration(iso: string | null, now = Date.now()): string {
  if (!iso) return "–";
  const m = Math.round((now - Date.parse(iso)) / 60000);
  return m < 60 ? `${m}m` : `${Math.floor(m / 60)}h ${String(m % 60).padStart(2, "0")}m`;
}
export const compact = (n: number) => (n >= 1000 ? `${(n / 1000).toFixed(n >= 10000 ? 0 : 1)}k` : String(n));
export const pct = (v: number, max: number) => (max ? Math.max(0, Math.min(100, (100 * v) / max)) : 0);
/** "anthropic/claude-sonnet-5-5" → "Sonnet 5.5", "openai/gpt-6-mini" → "GPT-6 mini": the full id stays in tooltips. */
export function model(m: string | null): string {
  if (!m) return "manual";
  const id = m.split("/").pop()!;
  const claude = id.match(/^claude-([a-z]+)-([\d-]+)$/);
  if (claude) return `${claude[1]![0]!.toUpperCase()}${claude[1]!.slice(1)} ${claude[2]!.replace(/-/g, ".")}`;
  const gpt = id.match(/^gpt-(\d+(?:\.\d+)?)(?:-(.+))?$/);
  if (gpt) return `GPT-${gpt[1]}${gpt[2] ? " " + gpt[2] : ""}`;
  return id;
}
export const HARNESS: Record<string, string> = { example: "Example harness", omp: "OMP harness", none: "No harness" };
/** "now", "42s", "6m", "3h", "2d": for dense columns. */
export function since(iso: string | null, now = Date.now()): string {
  if (!iso) return "–";
  const s = Math.max(0, Math.round((now - Date.parse(iso)) / 1000));
  return s < 5 ? "now" : s < 60 ? `${s}s` : s < 3600 ? `${Math.floor(s / 60)}m` : s < 86400 ? `${Math.floor(s / 3600)}h` : `${Math.floor(s / 86400)}d`;
}
