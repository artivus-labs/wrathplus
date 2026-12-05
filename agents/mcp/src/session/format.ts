// The `wrath-session/1` record format (docs/SESSION-FORMAT.md in wrath-mcp): types, bounds,
// race/class ids, secret scrubbing and atomic JSON writes.

import { createHash, randomBytes } from "node:crypto";
import { renameSync, writeFileSync } from "node:fs";

export const SESSION_FORMAT = "wrath-session/1" as const;
export const SEGMENT_MS = 300_000;
export const CAPTURED_STREAMS = ["trace", "events", "calls"] as const;
export type StreamName = (typeof CAPTURED_STREAMS)[number];

/** Bounds from wrath-session/1 `calls` spec. */
export const CALL_TOOL_MAX = 128;
export const CALL_STRING_MAX = 32_768;
export const CALL_TOTAL_MAX = 98_304;
export const TRACE_CHAT_MAX_CHARS = 255;

export const LIVE_FLAGS = ["combat", "mounted", "taxi", "dead", "ghost", "resting"] as const;
export type LiveFlag = (typeof LIVE_FLAGS)[number];

export const TRACE_CHAT_KINDS = ["say", "party", "raid", "yell", "whisper", "emote"] as const;
export type TraceChatKind = (typeof TRACE_CHAT_KINDS)[number];

export interface SessionCharacter {
  guid: string;
  name: string | null;
  race: number | null;
  class: number | null;
}

export interface SessionFile {
  format: typeof SESSION_FORMAT;
  id: string;
  character: SessionCharacter | null;
  stack: { version: string; commit?: string };
  module: { build: string | null; protocol: number | null } | null;
  owner?: string;
  group?: string;
  world?: string;
  started: number;
  opened: number;
  ended: number | null;
}

export interface LiveFile {
  ts: number;
  observed: number | null;
  map: number | null;
  x: number | null;
  y: number | null;
  z: number | null;
  o: number | null;
  level: number | null;
  hp: number | null;
  hpMax: number | null;
  zone: number | null;
  area: number | null;
  flags: LiveFlag[];
  stream: { connected: boolean; events: number; seq: number } | null;
}

export interface ManifestSegment {
  stream: StreamName;
  file: string;
  bytes: number;
  sha256: string;
}

export interface ManifestFile {
  format: typeof SESSION_FORMAT;
  id: string;
  written: number;
  segments: ManifestSegment[];
}

export type TraceTarget =
  | { kind: "player" }
  | { kind: "creature" | "object" | "other"; entry?: number; hpPct?: number };

export interface TraceState {
  hp: number | null;
  hpMax: number | null;
  pw: number | null;
  pwMax: number | null;
  pwType: number | null;
  level: number | null;
  xp: number | null;
  xpMax: number | null;
  auras: [number, number, number, number][];
  combat: boolean;
  mounted: boolean;
  taxi: boolean;
  dead: boolean;
  ghost: boolean;
  resting: boolean;
  zone: number | null;
  area: number | null;
  target: TraceTarget | null;
  cast: { spellId: number; endsAt: number } | null;
}

export interface TraceSheet {
  money: number | null;
  equip: number[][] | null;
  bags: number[][] | null;
  inv: number[][] | null;
  dur: number[][] | null;
  quests: number[][] | null;
  rep: number[][] | null;
  skills: number[][] | null;
}

export type TraceData = TraceState & TraceSheet;

export interface WorldPoint {
  map: number;
  x: number;
  y: number;
  z: number;
}

export interface EventsState {
  level: number | null;
  zone: number | null;
  area: number | null;
  map: number | null;
  instanceType: number | null;
  dead: boolean;
  released: boolean;
  taxi: boolean;
  group: {
    groupGuid?: string;
    leaderGuid?: string;
    members: string[];
    foreign: number;
    count: number;
  } | null;
}

export interface CallOrigin {
  type: string;
  call?: number;
  [key: string]: unknown;
}

export interface CallOpenRow {
  ts: number;
  kind: "call";
  id: number;
  origin: CallOrigin;
  tool: string;
  args: unknown;
}

/** First 16 hex chars of SHA-256(token), matching wrath-session/1 session ids. */
export function sessionIdFromToken(token?: string): string {
  const input = token && token.length > 0 ? token : randomBytes(16).toString("hex");
  return createHash("sha256").update(input).digest("hex").slice(0, 16);
}

const RACES: Record<string, number> = {
  human: 1,
  orc: 2,
  dwarf: 3,
  nightelf: 4,
  scourge: 5,
  undead: 5,
  tauren: 6,
  gnome: 7,
  troll: 8,
  bloodelf: 10,
  draenei: 11,
};

const CLASSES: Record<string, number> = {
  warrior: 1,
  paladin: 2,
  hunter: 3,
  rogue: 4,
  priest: 5,
  deathknight: 6,
  shaman: 7,
  mage: 8,
  warlock: 9,
  druid: 11,
};

/** WoW 3.3.5a ChrRaces id from a race name/file token or numeric id. */
export function raceIdOf(race: string | number | null | undefined): number | null {
  if (typeof race === "number" && Number.isInteger(race) && race > 0) return race;
  if (typeof race !== "string") return null;
  const key = race.toLowerCase().replace(/[^a-z]/g, "");
  return RACES[key] ?? null;
}

/** WoW 3.3.5a ChrClasses id from a class name/file token or numeric id. */
export function classIdOf(cls: string | number | null | undefined): number | null {
  if (typeof cls === "number" && Number.isInteger(cls) && cls > 0) return cls;
  if (typeof cls !== "string") return null;
  const key = cls.toLowerCase().replace(/[^a-z]/g, "");
  return CLASSES[key] ?? null;
}

/** Truncate a string to `max` characters, appending wrath-session/1's cut suffix. */
export function cutString(value: string, max: number): string {
  if (value.length <= max) return value;
  const cut = value.length - max;
  return `${value.slice(0, max)}…[cut, ${cut} chars]`;
}

/** Clamp every string inside call args to CALL_STRING_MAX and CALL_TOTAL_MAX across the call. */
export function clampCallArgs(args: unknown): unknown {
  let remaining = CALL_TOTAL_MAX;
  const walk = (value: unknown): unknown => {
    if (typeof value === "string") {
      const cap = Math.max(0, Math.min(CALL_STRING_MAX, remaining));
      const out = cutString(value, cap);
      remaining = Math.max(0, remaining - Math.min(value.length, cap));
      return out;
    }
    if (Array.isArray(value)) return value.map(walk);
    if (value !== null && typeof value === "object") {
      const out: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(value as Record<string, unknown>)) out[k] = walk(v);
      return out;
    }
    return value;
  };
  return walk(args);
}

/** Build literal + JSON-escaped variants of every non-empty registered secret. */
function secretVariants(secrets: readonly string[]): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const s of secrets) {
    if (!s || s.length === 0) continue;
    for (const v of [s, JSON.stringify(s).slice(1, -1)]) {
      if (v.length > 0 && !seen.has(v)) {
        seen.add(v);
        out.push(v);
      }
    }
  }
  // Longer secrets first so a shorter prefix never leaves a fragment behind.
  return out.sort((a, b) => b.length - a.length);
}

/** Strip every registered non-empty secret (plain or JSON-escaped) from a string. */
export function scrubSecrets(text: string, secrets: readonly string[]): string {
  const variants = secretVariants(secrets);
  if (variants.length === 0) return text;
  let out = text;
  for (const variant of variants) {
    out = out.split(variant).join("[REDACTED]");
  }
  return out;
}

/** Recursively strip registered secrets from every string value and object key before serialization. */
export function scrubSecretsValue<T>(value: T, secrets: readonly string[]): T {
  const variants = secretVariants(secrets);
  if (variants.length === 0) return value;
  const scrub = (s: string): string => {
    let out = s;
    for (const v of variants) out = out.split(v).join("[REDACTED]");
    return out;
  };
  const walk = (v: unknown): unknown => {
    if (typeof v === "string") return scrub(v);
    if (v === null || typeof v !== "object") return v;
    if (Array.isArray(v)) return v.map(walk);
    const out: Record<string, unknown> = {};
    for (const [k, val] of Object.entries(v as Record<string, unknown>)) {
      out[scrub(k)] = walk(val);
    }
    return out;
  };
  return walk(value) as T;
}

/** Rewrite a JSON file atomically via a sibling temporary file + rename. */
export function atomicWriteJson(path: string, value: unknown): void {
  const tmp = `${path}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600 });
  renameSync(tmp, path);
}
