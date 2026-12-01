import type { Badge, LogKind, Spend, SpendPeriod } from "./types";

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
export const compact = (n: number) => (n >= 999.5 ? `${(n / 1000).toFixed(n >= 9950 ? 0 : 1)}k` : String(Math.round(n)));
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
/** "18:08:33", local time: for log rows. */
export function clock(iso: string): string {
  const d = new Date(iso);
  return [d.getHours(), d.getMinutes(), d.getSeconds()].map((n) => String(n).padStart(2, "0")).join(":");
}
export const money = (v: number | null | undefined) => (v == null ? "–" : "$" + v.toFixed(2));
export const SPEND: Record<SpendPeriod, { label: string; short: string; hint: string }> = {
  session: { label: "This session", short: "session", hint: "Spend in the harness's current planner session" },
  today: { label: "Today", short: "today", hint: "Spend since local midnight, from the harness's log files as they are now" },
  lifetime: {
    label: "All time", short: "all time",
    hint: "Every call recorded in the harness's log files as they are now (usage.jsonl, or the example harness's session logs); a log file deleted or replaced takes its records with it",
  },
};
export const SPEND_PERIODS = Object.keys(SPEND) as SpendPeriod[];
export const spendOf = (s: { spend: Spend }, period: SpendPeriod) => s.spend[period];
/** How each kind of log line looks: icon, label and tone (the timeline's and the log's). */
export const KIND: Record<LogKind, { icon: string; label: string; tone: string }> = {
  planner: { icon: "brain", label: "Planner", tone: "accent" },
  thinking: { icon: "spark", label: "Thinking", tone: "dim" },
  tool: { icon: "tool", label: "Tool call", tone: "gold" },
  wake: { icon: "bell", label: "Wake-up", tone: "info" },
  event: { icon: "bolt", label: "Game event", tone: "info" },
  death: { icon: "skull", label: "Death", tone: "err" },
  level: { icon: "up", label: "Level", tone: "ok" },
  quest: { icon: "scroll", label: "Quest", tone: "gold" },
  turn: { icon: "flag", label: "Turn end", tone: "dim" },
  note: { icon: "note", label: "Note", tone: "dim" },
};
export const LOG_KINDS = Object.keys(KIND) as LogKind[];
/** Kinds in a fixed-width face: tool calls and raw game events. */
export const MONO: LogKind[] = ["tool", "event"];
