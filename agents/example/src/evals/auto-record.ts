// Event-triggered automatic MP4 clip recording for eval runs (`bun run agent eval run|party`).
// Hooks directly into `recordings.ts` (`startRecording`) and writes finalized clips into the
// eval's Console-visible recordings directory (`<home>/evals/<runId>/recordings/`).

import { mkdirSync, statfsSync } from "node:fs";
import { basename, join } from "node:path";
import type { EvalDefinition, PartyMemberSpec } from "../../../console/server/evals.ts";
import { evalRecordingsDir } from "../../../console/server/eval-live.ts";
import {
  clipName,
  ffmpegBinary,
  maxSeconds,
  startRecording,
  type Recording,
  type RecordResult,
  type Source,
} from "../../../console/server/recordings.ts";

const MIN_FREE_BYTES = 1024 ** 3;
const STOP_SETTLE_TIMEOUT_MS = 15_000;

export interface AutoRecordConfig {
  /** Start recording as soon as the eval enters the world. */
  onStart?: boolean;
  /** Start recording when the character enters the dungeon/raid instance map. */
  onInstance?: boolean;
  /** Start recording when entering any of these `area_id` or `zone_id` values. */
  areaIds?: readonly number[];
  /** Start recording when any of these boss creature entries is engaged or defeated. */
  bossEntries?: readonly number[];
  /** Start recording when ANY boss defined on the eval's dungeon/raid is engaged or defeated. */
  onAnyBoss?: boolean;
  /** Start recording specifically when any of these boss creature entries is defeated. */
  bossKillEntries?: readonly number[];
  /** Start recording when ANY boss defined on the eval's dungeon/raid is defeated. */
  onAnyBossKill?: boolean;
  /** Maximum clip duration in seconds (default: `maxSeconds()`, clamped to `1..maxSeconds()`). */
  seconds?: number;
  /** Video output scale (`0.1..1`, optional). */
  scale?: number;
  /** Video frames per second (`1..60`, optional, default 30). */
  fps?: number;
  /** Optional explicit ffmpeg binary path (override / testing). */
  ffmpeg?: string;
  /** Optional `startRecording` override (testing). */
  startRecording?: typeof startRecording;
  /** Optional disk-free check toggle (default true). */
  checkDiskFree?: boolean;
}

export interface AutoRecordCliValues {
  "record-on-start"?: boolean;
  "record-on-instance"?: boolean;
  "record-on-area"?: string;
  "record-on-boss"?: string;
  "record-on-boss-kill"?: string;
  "record-seconds"?: string;
  "record-scale"?: string;
  "record-members"?: string;
}

export interface AutoRecordHub {
  register(listener: (event: AutoRecordBroadcastEvent) => void): () => void;
  emit(event: AutoRecordBroadcastEvent): void;
}

export type AutoRecordBroadcastEvent =
  | { kind: "boss-engage"; entry: number; name: string }
  | { kind: "boss-kill"; entry: number; name: string };

/** Lightweight synchronous pub/sub hub for sharing boss triggers across party members. */
export function createAutoRecordHub(): AutoRecordHub {
  const listeners = new Set<(event: AutoRecordBroadcastEvent) => void>();
  return {
    register(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    emit(event) {
      for (const listener of listeners) {
        try {
          listener(event);
        } catch {
          // Listener errors never break sibling observers.
        }
      }
    },
  };
}

/** True when at least one trigger condition is configured. */
export function hasAutoRecordTriggers(config?: AutoRecordConfig | null): boolean {
  if (!config) return false;
  return Boolean(
    config.onStart ||
      config.onInstance ||
      config.onAnyBoss ||
      config.onAnyBossKill ||
      (config.areaIds && config.areaIds.length > 0) ||
      (config.bossEntries && config.bossEntries.length > 0) ||
      (config.bossKillEntries && config.bossKillEntries.length > 0),
  );
}

/** True when combat-log polling is needed to detect boss engagement or boss kill triggers. */
export function needsBossCombatLog(config?: AutoRecordConfig | null): boolean {
  if (!config) return false;
  return Boolean(
    config.onAnyBoss ||
      config.onAnyBossKill ||
      (config.bossEntries && config.bossEntries.length > 0) ||
      (config.bossKillEntries && config.bossKillEntries.length > 0),
  );
}

function parsePositiveIntList(raw: string, flag: string): number[] {
  const tokens = raw.split(",").map((s) => s.trim()).filter(Boolean);
  if (tokens.length === 0) throw new Error(`${flag} requires at least one positive integer ID`);
  const out: number[] = [];
  for (const tok of tokens) {
    if (!/^\d+$/.test(tok)) throw new Error(`${flag}: invalid numeric ID "${tok}"`);
    const n = Number(tok);
    if (!Number.isSafeInteger(n) || n <= 0) throw new Error(`${flag}: invalid ID "${tok}"`);
    if (!out.includes(n)) out.push(n);
  }
  return out;
}

function parseBossTokens(
  raw: string,
  flag: string,
  evalDef?: EvalDefinition | null,
): { entries: number[]; any: boolean } {
  const tokens = raw.split(",").map((s) => s.trim()).filter(Boolean);
  if (tokens.length === 0) throw new Error(`${flag} requires "any", a boss entry ID, or a boss name`);
  const bosses = evalDef?.dungeon?.bosses ?? [];
  const entries: number[] = [];
  let any = false;
  for (const tok of tokens) {
    const lower = tok.toLowerCase();
    if (lower === "any" || lower === "*") {
      any = true;
      continue;
    }
    if (/^\d+$/.test(tok)) {
      const n = Number(tok);
      if (!Number.isSafeInteger(n) || n <= 0) throw new Error(`${flag}: invalid creature entry "${tok}"`);
      if (!entries.includes(n)) entries.push(n);
      continue;
    }
    const matched = bosses.filter((b) => b.name.toLowerCase().includes(lower));
    if (matched.length === 0) {
      const available = bosses.map((b) => `${b.name} (${b.entry})`).join(", ");
      throw new Error(
        `${flag}: unknown boss "${tok}"${available ? ` (available: ${available}, or "any")` : ' (pass a numeric creature entry or "any")'}`,
      );
    }
    for (const b of matched) {
      if (!entries.includes(b.entry)) entries.push(b.entry);
    }
  }
  return { entries, any };
}

/** Parse `--record-*` CLI flags into an `AutoRecordConfig` (or undefined when none were set). */
export function parseAutoRecordCli(
  values: AutoRecordCliValues,
  evalDef?: EvalDefinition | null,
): { autoRecord?: AutoRecordConfig; recordMembers?: string[] } {
  const hasAnyFlag = Boolean(
    values["record-on-start"] ||
      values["record-on-instance"] ||
      values["record-on-area"] !== undefined ||
      values["record-on-boss"] !== undefined ||
      values["record-on-boss-kill"] !== undefined ||
      values["record-seconds"] !== undefined ||
      values["record-scale"] !== undefined ||
      values["record-members"] !== undefined,
  );
  if (!hasAnyFlag) return {};

  const config: AutoRecordConfig = {};
  if (values["record-on-start"]) config.onStart = true;
  if (values["record-on-instance"]) {
    if (evalDef && !evalDef.dungeon) {
      throw new Error(`--record-on-instance is only valid for dungeon/raid evals (got "${evalDef.id}")`);
    }
    config.onInstance = true;
  }
  if (values["record-on-area"] !== undefined) {
    config.areaIds = parsePositiveIntList(values["record-on-area"], "--record-on-area");
  }
  if (values["record-on-boss"] !== undefined) {
    const parsed = parseBossTokens(values["record-on-boss"], "--record-on-boss", evalDef);
    if (parsed.any) config.onAnyBoss = true;
    if (parsed.entries.length > 0) config.bossEntries = parsed.entries;
  }
  if (values["record-on-boss-kill"] !== undefined) {
    const parsed = parseBossTokens(values["record-on-boss-kill"], "--record-on-boss-kill", evalDef);
    if (parsed.any) config.onAnyBossKill = true;
    if (parsed.entries.length > 0) config.bossKillEntries = parsed.entries;
  }

  if (!hasAutoRecordTriggers(config)) {
    throw new Error(
      "auto-recording options (--record-seconds/--record-scale/--record-members) require at least one trigger " +
        "(--record-on-start, --record-on-instance, --record-on-area, --record-on-boss, or --record-on-boss-kill)",
    );
  }

  if (values["record-seconds"] !== undefined) {
    const sec = Number(values["record-seconds"]);
    if (!Number.isFinite(sec) || sec <= 0) throw new Error("--record-seconds must be a positive number");
    config.seconds = Math.floor(sec);
  }
  if (values["record-scale"] !== undefined) {
    const scale = Number(values["record-scale"]);
    if (!Number.isFinite(scale) || scale < 0.1 || scale > 1) {
      throw new Error("--record-scale must be between 0.1 and 1");
    }
    config.scale = scale;
  }

  let recordMembers: string[] | undefined;
  if (values["record-members"] !== undefined) {
    const parsed = values["record-members"].split(",").map((s) => s.trim()).filter(Boolean);
    if (parsed.length === 0) throw new Error("--record-members requires member names or \"all\"");
    recordMembers = parsed;
  }

  return { autoRecord: config, ...(recordMembers ? { recordMembers } : {}) };
}

/** Resolve which party members should auto-record.
 *  When `requested` is omitted, defaults to the first tank + first healer (to avoid spawning 5+
 *  concurrent ffmpeg pipelines), falling back to all selected members if neither role exists. */
export function selectAutoRecordMembers(
  members: readonly PartyMemberSpec[],
  requested?: readonly string[],
): Set<string> {
  if (requested && requested.length > 0) {
    const wanted = new Set(requested.map((s) => s.trim().toLowerCase()).filter(Boolean));
    if (wanted.has("all")) return new Set(members.map((m) => m.member.toLowerCase()));
    const matched = new Set<string>();
    for (const m of members) {
      if (wanted.has(m.member.toLowerCase()) || wanted.has(m.character.toLowerCase()) || wanted.has(m.role.toLowerCase())) {
        matched.add(m.member.toLowerCase());
      }
    }
    if (matched.size === 0) {
      throw new Error(
        `no party members matched --record-members=${requested.join(",")} (available: ${members.map((m) => m.member).join(", ")}, or "all")`,
      );
    }
    return matched;
  }
  const defaults = new Set<string>();
  const firstTank = members.find((m) => m.role.toLowerCase() === "tank");
  const firstHealer = members.find((m) => m.role.toLowerCase() === "healer");
  if (firstTank) defaults.add(firstTank.member.toLowerCase());
  if (firstHealer) defaults.add(firstHealer.member.toLowerCase());
  if (defaults.size === 0) {
    for (const m of members) defaults.add(m.member.toLowerCase());
  }
  return defaults;
}

/** Human-readable summary of configured auto-record triggers (for startup logs). */
export function describeAutoRecordTriggers(config: AutoRecordConfig): string {
  const parts: string[] = [];
  if (config.onStart) parts.push("start");
  if (config.onInstance) parts.push("instance");
  if (config.areaIds?.length) parts.push(`area:${config.areaIds.join(",")}`);
  if (config.onAnyBoss) parts.push("boss:any");
  else if (config.bossEntries?.length) parts.push(`boss:${config.bossEntries.join(",")}`);
  if (config.onAnyBossKill) parts.push("boss-kill:any");
  else if (config.bossKillEntries?.length) parts.push(`boss-kill:${config.bossKillEntries.join(",")}`);
  return parts.join(" | ") || "none";
}

export interface AutoRecorderOptions {
  home: string;
  runId: string;
  source: Source;
  config: AutoRecordConfig;
  dungeonBossEntries?: ReadonlySet<number>;
  instanceMap?: number;
  log: (line: string) => void;
  env?: Record<string, string | undefined>;
}

/** Event-triggered clip recorder bound to a single eval run. */
export class EvalAutoRecorder {
  private readonly dir: string;
  private readonly areaSet: Set<number>;
  private readonly bossSet: Set<number>;
  private readonly bossKillSet: Set<number>;
  private readonly dungeonBosses: ReadonlySet<number>;
  private readonly firedKeys = new Set<string>();
  private active: { key: string; reason: string; recording: Recording } | null = null;
  private lastFinished: Promise<void> | null = null;
  private closed = false;
  private warnedUnavailable = false;
  private readonly clipsSaved: string[] = [];

  constructor(private readonly opts: AutoRecorderOptions) {
    this.dir = evalRecordingsDir(opts.home, opts.runId);
    this.areaSet = new Set(opts.config.areaIds ?? []);
    this.bossSet = new Set(opts.config.bossEntries ?? []);
    this.bossKillSet = new Set(opts.config.bossKillEntries ?? []);
    this.dungeonBosses = opts.dungeonBossEntries ?? new Set();
  }

  get recording(): boolean {
    return this.active !== null;
  }

  get clips(): readonly string[] {
    return this.clipsSaved;
  }

  /** Trigger on initial world entry when `onStart` is enabled. */
  onStart(): boolean {
    if (!this.opts.config.onStart) return false;
    return this.tryTrigger("start", "eval start");
  }

  /** Observe current world map/zone/area and trigger `onInstance` or `areaIds` if matched. */
  onWorld(world: { map?: number; zone_id?: number | null; area_id?: number | null } | null | undefined): boolean {
    if (!world) return false;
    if (
      this.opts.config.onInstance &&
      typeof this.opts.instanceMap === "number" &&
      world.map === this.opts.instanceMap
    ) {
      if (this.tryTrigger(`instance:${world.map}`, `entered instance map ${world.map}`)) return true;
    }
    if (this.areaSet.size > 0) {
      if (typeof world.area_id === "number" && this.areaSet.has(world.area_id)) {
        if (this.tryTrigger(`area:${world.area_id}`, `entered area #${world.area_id}`)) return true;
      }
      if (typeof world.zone_id === "number" && this.areaSet.has(world.zone_id)) {
        if (this.tryTrigger(`zone:${world.zone_id}`, `entered zone #${world.zone_id}`)) return true;
      }
    }
    return false;
  }

  /** Observe boss combat engagement (local or broadcast from party). */
  onBossEngage(entry: number, name?: string): boolean {
    const matches =
      this.bossSet.has(entry) ||
      (Boolean(this.opts.config.onAnyBoss) && (this.dungeonBosses.size === 0 || this.dungeonBosses.has(entry)));
    if (!matches) return false;
    const label = name ? `${name} (#${entry})` : `boss #${entry}`;
    return this.tryTrigger(`boss-engage:${entry}`, `engaged ${label}`);
  }

  /** Observe boss kill (local or broadcast from party). Matches both `bossKillEntries`/`onAnyBossKill`
   *  and `bossEntries`/`onAnyBoss` (in case a fast kill landed before an engagement poll). */
  onBossKill(entry: number, name?: string): boolean {
    const matchesKill =
      this.bossKillSet.has(entry) ||
      (Boolean(this.opts.config.onAnyBossKill) && (this.dungeonBosses.size === 0 || this.dungeonBosses.has(entry)));
    const matchesBoss =
      this.bossSet.has(entry) ||
      (Boolean(this.opts.config.onAnyBoss) && (this.dungeonBosses.size === 0 || this.dungeonBosses.has(entry)));
    if (!matchesKill && !matchesBoss) return false;
    const label = name ? `${name} (#${entry})` : `boss #${entry}`;
    const key = matchesKill ? `boss-kill:${entry}` : `boss-engage:${entry}`;
    return this.tryTrigger(key, `boss defeated: ${label}`);
  }

  /** Observe a party-wide broadcast event. */
  onBroadcast(event: AutoRecordBroadcastEvent): boolean {
    if (event.kind === "boss-engage") return this.onBossEngage(event.entry, event.name);
    return this.onBossKill(event.entry, event.name);
  }

  private tryTrigger(key: string, reason: string): boolean {
    if (this.closed || this.firedKeys.has(key) || this.active) return false;
    const env = this.opts.env ?? process.env;
    const starter = this.opts.config.startRecording ?? startRecording;
    const ffmpeg = this.opts.config.ffmpeg ?? (this.opts.config.startRecording ? "ffmpeg" : ffmpegBinary(env));
    if (!ffmpeg) {
      if (!this.warnedUnavailable) {
        this.warnedUnavailable = true;
        this.opts.log("[eval] auto-recording skipped: ffmpeg not found (install ffmpeg or set WRATHPLUS_FFMPEG)");
      }
      return false;
    }

    mkdirSync(this.dir, { recursive: true, mode: 0o700 });
    if (this.opts.config.checkDiskFree !== false) {
      try {
        const free = statfsSync(this.dir);
        if (free.bavail * free.bsize < MIN_FREE_BYTES) {
          if (!this.warnedUnavailable) {
            this.warnedUnavailable = true;
            this.opts.log("[eval] auto-recording skipped: less than 1 GiB of disk is free");
          }
          return false;
        }
      } catch {
        // Proceed when statfs is unsupported.
      }
    }

    const limit = maxSeconds(env);
    const seconds = Math.min(limit, Math.max(1, Math.round(this.opts.config.seconds ?? limit)));
    const file = join(this.dir, clipName(this.dir));
    const recording = starter(this.opts.source, file, {
      seconds,
      ...(this.opts.config.scale !== undefined ? { scale: this.opts.config.scale } : {}),
      ...(this.opts.config.fps !== undefined ? { fps: this.opts.config.fps } : {}),
      ffmpeg,
    });

    this.firedKeys.add(key);
    this.active = { key, reason, recording };
    this.opts.log(`[eval] auto-recording started (${reason}) -> ${basename(file)} (max ${seconds}s)`);

    const finished = recording.done
      .then((res: RecordResult) => {
        if (this.active?.recording === recording) this.active = null;
        if (res.file) {
          this.clipsSaved.push(res.file);
          this.opts.log(
            `[eval] auto-recording saved: ${basename(res.file)} (${res.seconds.toFixed(1)}s, ${res.frames} frames${res.error ? `; note: ${res.error}` : ""})`,
          );
        } else {
          this.opts.log(`[eval] auto-recording ended without clip (${reason}): ${res.error ?? "no frames"}`);
        }
      })
      .catch((err) => {
        if (this.active?.recording === recording) this.active = null;
        this.opts.log(
          `[eval] auto-recording error (${reason}): ${err instanceof Error ? err.message : String(err)}`,
        );
      });
    this.lastFinished = finished;
    return true;
  }

  /** Stop any active recording cleanly and wait for ffmpeg to finalize the MP4 (bounded). */
  async stop(): Promise<readonly string[]> {
    this.closed = true;
    const current = this.active;
    if (current) {
      current.recording.stop();
    }
    const pending = this.lastFinished;
    if (pending) {
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        await Promise.race([
          pending,
          new Promise<void>((resolve) => {
            timer = setTimeout(resolve, STOP_SETTLE_TIMEOUT_MS);
          }),
        ]);
      } finally {
        if (timer !== undefined) clearTimeout(timer);
      }
    }
    return this.clipsSaved;
  }
}
