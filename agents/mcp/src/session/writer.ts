// `wrath-session/1` session writer (issue #231): writes session.json, live.json, manifest.json
// and the trace, events and calls streams from WrathPlus client samples and MCP tool calls.

import { existsSync, mkdirSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import {
  atomicWriteJson,
  CALL_TOOL_MAX,
  type CallOpenRow,
  type CallOrigin,
  CAPTURED_STREAMS,
  clampCallArgs,
  classIdOf,
  cutString,
  type EventsState,
  type LiveFile,
  type LiveFlag,
  type ManifestFile,
  raceIdOf,
  SESSION_FORMAT,
  type SessionCharacter,
  type SessionFile,
  sessionIdFromToken,
  TRACE_CHAT_MAX_CHARS,
  type TraceChatKind,
  type TraceData,
  type TraceSheet,
  type TraceState,
  type TraceTarget,
} from "./format.ts";
import { ForeignPlayerGate, isPlayerGuid, parseGuid } from "./gate.ts";
import { SegmentWriter } from "./segments.ts";

/** Credited creature kill observed from combat log (`PARTY_KILL`) or shared party evidence. */
export interface RecordedKill {
  /** Timestamp of the kill (ms since epoch); defaults to the sample timestamp. */
  ts?: number;
  killerGuid: string;
  victimGuid: string;
  entry?: number;
  self: boolean;
  member: boolean;
  shared?: boolean;
}

export interface RecordedArenaState {
  map: number;
  teamFaction: number | null;
  winnerFaction: number | null;
  enemyEliminations: number;
  teamDeaths: number;
  damageDone: number;
  healingDone: number;
}

/** Position + state + sheet snapshot observed from the WrathPlus client. */
export interface SessionSample {
  ts: number;
  character?: {
    guid: string;
    name?: string | null;
    race?: string | number | null;
    class?: string | number | null;
  } | null;
  pos?: { map: number; x: number; y: number; z: number; o: number } | null;
  state: Partial<TraceState>;
  sheet?: Partial<TraceSheet>;
  /** Current party/raid member GUIDs (for group keyframes and kill attribution). */
  group?: EventsState["group"];
  /** Server-confirmed quest ids turned in since the previous observation (not baseline). */
  qdone?: number[];
  /** Credited creature kills observed since the previous observation. */
  kills?: RecordedKill[];
  /** Aggregate Arena match scoreboard & winner state (no foreign player identities). */
  arena?: RecordedArenaState | null;
  /** Lines the character itself said since the previous observation. */
  chat?: [TraceChatKind, string][];
  /** Event stream stats for live.json. */
  stream?: { connected: boolean; events: number; seq: number } | null;
}

export interface SessionWriterOptions {
  /** Session directory (created if missing, mode 0700). */
  dir: string;
  /** Optional token hashed to the 16-hex session id (never stored). */
  token?: string;
  /** Explicit 16-hex session id (takes precedence over token hash). */
  id?: string;
  /** Secrets redacted from every JSONL line. */
  secrets?: readonly string[];
  /** Explicit sibling/deployment player GUIDs permitted alongside self (never foreign players). */
  ownGuids?: readonly string[];
  stack?: { version: string; commit?: string };
  world?: string;
  owner?: string;
  group?: string;
  now?: () => number;
}

const JUMP_DISTANCE_SQ = 100 * 100;

function emptyTraceState(): TraceState {
  return {
    hp: null,
    hpMax: null,
    pw: null,
    pwMax: null,
    pwType: null,
    level: null,
    xp: null,
    xpMax: null,
    auras: [],
    combat: false,
    mounted: false,
    taxi: false,
    dead: false,
    ghost: false,
    resting: false,
    zone: null,
    area: null,
    target: null,
    cast: null,
  };
}

function emptyTraceSheet(): TraceSheet {
  return {
    money: null,
    equip: null,
    bags: null,
    inv: null,
    dur: null,
    quests: null,
    rep: null,
    skills: null,
  };
}

function emptyEventsState(): EventsState {
  return {
    level: null,
    zone: null,
    area: null,
    map: null,
    instanceType: null,
    dead: false,
    released: false,
    taxi: false,
    group: null,
  };
}

function sheetPatch(prev: number[][] | null, next: number[][] | null, keyLen: number): number[][] | null | undefined {
  if (next === null) return prev === null ? undefined : null;
  if (prev === null) return next;
  const keyOf = (row: number[]) => row.slice(0, keyLen).join(":");
  const prevMap = new Map(prev.map((r) => [keyOf(r), r]));
  const nextMap = new Map(next.map((r) => [keyOf(r), r]));
  const diff: number[][] = [];
  for (const [k, row] of nextMap) {
    const old = prevMap.get(k);
    if (!old || JSON.stringify(old) !== JSON.stringify(row)) diff.push(row);
  }
  for (const [k, old] of prevMap) {
    if (!nextMap.has(k)) diff.push(old.slice(0, keyLen));
  }
  return diff.length > 0 ? diff : undefined;
}

const SHEET_KEYS: readonly [keyof Omit<TraceSheet, "money">, number][] = [
  ["equip", 1],
  ["bags", 1],
  ["inv", 2],
  ["dur", 1],
  ["quests", 1],
  ["rep", 1],
  ["skills", 1],
];

function flagsOf(s: TraceState): LiveFlag[] {
  const out: LiveFlag[] = [];
  if (s.combat) out.push("combat");
  if (s.mounted) out.push("mounted");
  if (s.taxi) out.push("taxi");
  if (s.dead) out.push("dead");
  if (s.ghost) out.push("ghost");
  if (s.resting) out.push("resting");
  return out;
}

export class SessionWriter {
  readonly dir: string;
  readonly id: string;
  readonly #now: () => number;
  readonly #trace: SegmentWriter;
  readonly #events: SegmentWriter;
  readonly #calls: SegmentWriter;
  readonly #gate = new ForeignPlayerGate();

  #session: SessionFile;
  #boundGuid: bigint | null = null;
  #traceState: TraceState = emptyTraceState();
  #traceSheet: TraceSheet = emptyTraceSheet();
  #eventsState: EventsState = emptyEventsState();
  #pos: { map: number; x: number; y: number; z: number; o: number } | null = null;
  #observedTs: number | null = null;
  #lastStream: LiveFile["stream"] = null;
  #lastArenaKey: string | null = null;
  #openCalls = new Map<number, CallOpenRow>();
  #lastCallId = 0;
  #closed = false;

  constructor(options: SessionWriterOptions) {
    this.dir = options.dir;
    this.#now = options.now ?? Date.now;
    const sessionPath = join(this.dir, "session.json");
    const existing = this.#loadExistingSession(sessionPath);
    const requestedId = options.id ?? (options.token ? sessionIdFromToken(options.token) : undefined);
    this.id = requestedId ?? existing?.id ?? sessionIdFromToken();
    if (!/^[0-9a-f]{16}$/.test(this.id)) throw new Error(`session id must be 16 lowercase hex chars: ${this.id}`);

    if (existing) {
      if (existing.id !== this.id) {
        throw new Error(`cannot reuse session directory ${this.dir}: existing session id ${existing.id} != requested ${this.id}`);
      }
      const existingWorld = existing.world ?? null;
      const requestedWorld = options.world ?? null;
      if (existingWorld !== requestedWorld) {
        throw new Error(
          `cannot reuse session directory ${this.dir}: existing world ${JSON.stringify(existingWorld)} != requested ${JSON.stringify(requestedWorld)}`,
        );
      }
    } else if (this.#hasExistingSegments()) {
      throw new Error(`cannot open session directory ${this.dir}: existing segments found without a valid session.json`);
    }

    mkdirSync(this.dir, { recursive: true, mode: 0o700 });

    const secrets = [...(options.secrets ?? []), ...(options.token ? [options.token] : [])];
    const now = Math.trunc(this.#now());
    this.#session = existing
      ? {
          ...existing,
          opened: now,
          ended: null,
        }
      : {
          format: SESSION_FORMAT,
          id: this.id,
          character: null,
          stack: options.stack ?? { version: "wrathplus-0.1.0" },
          module: null,
          ...(options.owner ? { owner: options.owner } : {}),
          ...(options.group ? { group: options.group } : {}),
          ...(options.world ? { world: options.world } : {}),
          started: now,
          opened: now,
          ended: null,
        };

    if (this.#session.character?.guid) {
      this.#boundGuid = parseGuid(this.#session.character.guid);
      this.#gate.setSelf(this.#session.character.guid, this.#session.character.name);
    }
    for (const g of options.ownGuids ?? []) this.#gate.noteOwn(g);

    this.#trace = new SegmentWriter({
      dir: this.dir,
      stream: "trace",
      ordered: true,
      secrets,
      makeKey: (ts) => ({
        ts,
        kind: "key",
        map: this.#pos?.map ?? null,
        x: this.#pos?.x ?? null,
        y: this.#pos?.y ?? null,
        z: this.#pos?.z ?? null,
        o: this.#pos?.o ?? null,
        data: { ...this.#traceState, ...this.#traceSheet },
      }),
    });
    this.#events = new SegmentWriter({
      dir: this.dir,
      stream: "events",
      secrets,
      makeKey: (ts) => ({
        ts,
        kind: "key",
        state: { ...this.#eventsState, group: this.#sanitizeGroup(this.#eventsState.group) },
      }),
    });
    this.#calls = new SegmentWriter({
      dir: this.dir,
      stream: "calls",
      secrets,
      makeKey: (ts) => ({ ts, kind: "key", open: this.#gate.scrubValue([...this.#openCalls.values()]) }),
    });

    this.#writeSession();
    this.#writeLive(now);
  }

  /** Register observed foreign player identities (scrubbed from calls, results and key.open). */
  notePlayers(players: Iterable<{ guid?: string | null; name?: string | null }>): void {
    this.#gate.notePlayers(players);
  }

  /** Register another deployment session's player GUID as own (never scrubbed). */
  noteOwn(guid: string): void {
    this.#gate.noteOwn(guid);
  }

  get closed(): boolean {
    return this.#closed;
  }

  get session(): Readonly<SessionFile> {
    return this.#session;
  }

  get boundGuid(): string | null {
    return this.#session.character?.guid ?? null;
  }

  /** Fold one client sample into `trace`, `events`, `session.json` and `live.json`. */
  observeSample(sample: SessionSample): void {
    if (this.#closed) return;
    const ts = Math.trunc(sample.ts);

    // 1. Bind & verify single character identity per session (`wrath-session/1`).
    // Once bound to a character GUID, every subsequent sample must carry that matching GUID
    // so failed/partial snapshots can never fold another character's state under this session.
    if (sample.character?.guid) {
      const incoming = parseGuid(sample.character.guid);
      if (incoming === null) {
        throw new Error(`invalid character guid: ${sample.character.guid}`);
      }
      if (this.#boundGuid !== null && this.#boundGuid !== incoming) {
        throw new Error(
          `character switch refused: session ${this.id} is bound to ${this.#session.character?.guid}, got ${sample.character.guid}`,
        );
      }
      this.#boundGuid = incoming;
      const nextChar: SessionCharacter = {
        guid: this.#session.character?.guid ?? sample.character.guid,
        name: sample.character.name ?? this.#session.character?.name ?? null,
        race: raceIdOf(sample.character.race) ?? this.#session.character?.race ?? null,
        class: classIdOf(sample.character.class) ?? this.#session.character?.class ?? null,
      };
      this.#gate.setSelf(nextChar.guid, nextChar.name);
      if (JSON.stringify(nextChar) !== JSON.stringify(this.#session.character)) {
        this.#session = { ...this.#session, character: nextChar };
        this.#writeSession();
      }
    } else if (this.#boundGuid !== null) {
      throw new Error(
        `character identity required: session ${this.id} is bound to ${this.#session.character?.guid}, refusing sample without matching guid`,
      );
    }

    // 2. Position sample (`trace` `pos` row).
    if (sample.pos) {
      const p = sample.pos;
      const prev = this.#pos;
      const moved =
        !prev ||
        prev.map !== p.map ||
        Math.abs(prev.x - p.x) > 0.05 ||
        Math.abs(prev.y - p.y) > 0.05 ||
        Math.abs(prev.z - p.z) > 0.05 ||
        Math.abs(prev.o - p.o) > 0.05;
      if (moved) {
        const jumped =
          prev !== null &&
          (prev.map !== p.map || (p.x - prev.x) ** 2 + (p.y - prev.y) ** 2 > JUMP_DISTANCE_SQ);
        this.#pos = { ...p };
        this.#trace.write({
          ts,
          kind: "pos",
          map: p.map,
          x: p.x,
          y: p.y,
          z: p.z,
          o: p.o,
          ...(jumped ? { data: { jump: 1 as const } } : {}),
        });
      }
    }

    // 3. Diff trace state + sheet (`trace` `state` row).
    const nextState: TraceState = { ...this.#traceState, ...sample.state };
    const nextSheet: TraceSheet = { ...this.#traceSheet, ...(sample.sheet ?? {}) };
    const stateDelta: Record<string, unknown> = {};

    for (const key of Object.keys(nextState) as (keyof TraceState)[]) {
      if (JSON.stringify(nextState[key]) !== JSON.stringify(this.#traceState[key])) {
        stateDelta[key] = nextState[key];
      }
    }
    if (nextSheet.money !== this.#traceSheet.money) stateDelta.money = nextSheet.money;
    for (const [key, keyLen] of SHEET_KEYS) {
      const diff = sheetPatch(this.#traceSheet[key], nextSheet[key], keyLen);
      if (diff !== undefined) stateDelta[key] = diff;
    }
    if (sample.qdone && sample.qdone.length > 0) stateDelta.qdone = [...sample.qdone];
    if (sample.chat && sample.chat.length > 0) {
      stateDelta.chat = sample.chat.map(([kind, text]) => [kind, text.slice(0, TRACE_CHAT_MAX_CHARS)]);
    }

    const prevState = this.#traceState;
    this.#traceState = nextState;
    this.#traceSheet = nextSheet;

    if (Object.keys(stateDelta).length > 0) {
      this.#trace.write({ ts, kind: "state", data: stateDelta });
    }

    // 4. Derive milestone rows for `events`.
    if (sample.group !== undefined) this.#eventsState.group = this.#sanitizeGroup(sample.group);
    this.#emitEvents(ts, prevState, nextState, sample.qdone, sample.kills, sample.arena);

    this.#observedTs = ts;
    if (sample.stream !== undefined) this.#lastStream = sample.stream;
    this.#writeLive(Math.trunc(this.#now()));
  }

  /** Record the dispatch of one tool call; returns its strictly increasing call id. */
  callStart(tool: string, args: unknown, origin: CallOrigin = { type: "tool" }): number {
    if (this.#closed) return 0;
    const now = Math.trunc(this.#now());
    const id = Math.max(now, this.#lastCallId + 1);
    this.#lastCallId = id;
    const row: CallOpenRow = {
      ts: id,
      kind: "call",
      id,
      origin,
      tool: cutString(tool, CALL_TOOL_MAX),
      args: this.#gate.scrubValue(clampCallArgs(args ?? {})),
    };
    this.#calls.write(row as unknown as Record<string, unknown> & { ts: number });
    this.#openCalls.set(id, row);
    return id;
  }

  /** Record the result of an earlier `callStart` (full text preserved per wrath-session/1). */
  callEnd(id: number, text: string, isError: boolean, durationMs: number): void {
    if (this.#closed || id <= 0 || !this.#openCalls.has(id)) return;
    const ts = Math.max(Math.trunc(this.#now()), id);
    // Keep the call in `#openCalls` during `write` so a segment rollover restates it in `key.open`.
    this.#calls.write({
      ts,
      kind: "result",
      id,
      text: this.#gate.scrubText(text),
      error: isError,
      durationMs: Math.max(0, Math.round(durationMs)),
    });
    this.#openCalls.delete(id);
  }

  /** Directly record credited kill events (e.g. flushing shared party kills before close). */
  recordKills(kills: RecordedKill[]): void {
    if (this.#closed || kills.length === 0) return;
    const now = Math.trunc(this.#now());
    for (const k of kills) this.#writeKill(k, now);
  }

  /** Filter group snapshots through ForeignPlayerGate: keep only self/owned player GUIDs,
   *  count foreign players without persisting their identities, and exclude non-player GUIDs (pets). */
  #sanitizeGroup(group: EventsState["group"]): EventsState["group"] {
    if (!group) return null;
    const kept: string[] = [];
    const seen = new Set<bigint>();
    let foreign = typeof group.foreign === "number" && group.foreign > 0 ? Math.trunc(group.foreign) : 0;
    for (const raw of group.members ?? []) {
      if (typeof raw !== "string" || !isPlayerGuid(raw)) continue;
      const parsed = parseGuid(raw);
      if (parsed === null || seen.has(parsed)) continue;
      seen.add(parsed);
      if (this.#gate.isForeignGuid(raw)) {
        foreign++;
      } else {
        kept.push(raw);
      }
    }
    const leaderGuid =
      typeof group.leaderGuid === "string" && isPlayerGuid(group.leaderGuid) && !this.#gate.isForeignGuid(group.leaderGuid)
        ? group.leaderGuid
        : undefined;
    const count = kept.length + foreign;
    if (count === 0) return null;
    return {
      ...(group.groupGuid ? { groupGuid: group.groupGuid } : {}),
      ...(leaderGuid ? { leaderGuid } : {}),
      members: kept,
      foreign,
      count,
    };
  }

  /** Write one kill event after scrubbing any foreign player GUID through ForeignPlayerGate. */
  #writeKill(k: RecordedKill, fallbackTs: number): void {
    const killerGuid = k.killerGuid && !this.#gate.isForeignGuid(k.killerGuid) ? k.killerGuid : "";
    const victimGuid = k.victimGuid && !this.#gate.isForeignGuid(k.victimGuid) ? k.victimGuid : "";
    this.#events.write({
      ts: typeof k.ts === "number" && Number.isFinite(k.ts) ? Math.trunc(k.ts) : fallbackTs,
      kind: "kill",
      killerGuid,
      victimGuid,
      ...(typeof k.entry === "number" && k.entry > 0 ? { entry: k.entry } : {}),
      self: k.self,
      member: k.member,
      ...(k.shared ? { shared: true } : {}),
    });
  }

  /** Finalize the session: compress all segments, stamp `ended`, write `manifest.json`. */
  close(now = this.#now()): ManifestFile {
    const endTs = Math.max(Math.trunc(now), this.#session.started);
    if (!this.#closed) {
      this.#closed = true;
      this.#session = { ...this.#session, ended: endTs };
      this.#writeSession();
      this.#writeLive(endTs);
    }
    const segments = [
      ...this.#trace.close(),
      ...this.#events.close(),
      ...this.#calls.close(),
    ];
    const manifest: ManifestFile = {
      format: SESSION_FORMAT,
      id: this.id,
      written: endTs,
      segments,
    };
    atomicWriteJson(join(this.dir, "manifest.json"), manifest);
    return manifest;
  }

  #emitEvents(
    ts: number,
    prev: TraceState,
    next: TraceState,
    qdone?: number[],
    kills?: RecordedKill[],
    arena?: RecordedArenaState | null,
  ): void {
    if (next.zone !== null && next.zone !== this.#eventsState.zone) {
      const from = this.#eventsState.zone;
      this.#eventsState.zone = next.zone;
      this.#events.write({ ts, kind: "zone", ...(from !== null ? { from } : {}), to: next.zone });
    }
    if (next.area !== null && next.area !== this.#eventsState.area) {
      const from = this.#eventsState.area;
      this.#eventsState.area = next.area;
      this.#events.write({ ts, kind: "area", ...(from !== null ? { from } : {}), to: next.area });
    }
    if (next.level !== null && next.level !== this.#eventsState.level) {
      const from = this.#eventsState.level;
      this.#eventsState.level = next.level;
      this.#events.write({
        ts,
        kind: "level",
        ...(from !== null ? { from } : {}),
        to: next.level,
        ...(next.xp !== null ? { xp: next.xp } : {}),
      });
    }
    if (this.#pos && this.#pos.map !== this.#eventsState.map) {
      this.#eventsState.map = this.#pos.map;
    }
    if (!prev.dead && next.dead) {
      this.#eventsState.dead = true;
      this.#events.write({
        ts,
        kind: "death",
        ...(this.#pos ? { position: { map: this.#pos.map, x: this.#pos.x, y: this.#pos.y, z: this.#pos.z, source: "death_spot" } } : {}),
        ...(next.zone !== null ? { zone: next.zone } : {}),
        ...(next.area !== null ? { area: next.area } : {}),
        ...(next.ghost ? { released: true } : {}),
      });
    }
    if (!prev.ghost && next.ghost) {
      this.#eventsState.released = true;
      this.#events.write({ ts, kind: "release" });
    }
    if ((prev.dead || prev.ghost) && !next.dead && !next.ghost) {
      this.#eventsState.dead = false;
      this.#eventsState.released = false;
      this.#events.write({ ts, kind: "resurrect" });
    }
    if (!prev.taxi && next.taxi) {
      this.#eventsState.taxi = true;
      this.#events.write({
        ts,
        kind: "taxi",
        ...(this.#pos ? { position: { map: this.#pos.map, x: this.#pos.x, y: this.#pos.y, z: this.#pos.z } } : {}),
        ...(next.zone !== null ? { zone: next.zone } : {}),
        ...(next.area !== null ? { area: next.area } : {}),
      });
    } else if (prev.taxi && !next.taxi) {
      this.#eventsState.taxi = false;
      this.#events.write({
        ts,
        kind: "taxi_landed",
        ...(this.#pos ? { position: { map: this.#pos.map, x: this.#pos.x, y: this.#pos.y, z: this.#pos.z } } : {}),
        ...(next.zone !== null ? { zone: next.zone } : {}),
        ...(next.area !== null ? { area: next.area } : {}),
      });
    }
    if (qdone) {
      for (const id of qdone) {
        if (Number.isInteger(id) && id > 0) this.#events.write({ ts, kind: "quest", id });
      }
    }
    if (kills) {
      for (const k of kills) this.#writeKill(k, ts);
    }
    if (arena) {
      const key = `${arena.map}|${arena.teamFaction}|${arena.winnerFaction}|${arena.enemyEliminations}|${arena.teamDeaths}|${arena.damageDone}|${arena.healingDone}`;
      if (key !== this.#lastArenaKey) {
        this.#lastArenaKey = key;
        this.#events.write({
          ts,
          kind: "arena",
          map: arena.map,
          ...(arena.teamFaction !== null ? { teamFaction: arena.teamFaction } : {}),
          ...(arena.winnerFaction !== null ? { winnerFaction: arena.winnerFaction } : {}),
          enemyEliminations: arena.enemyEliminations,
          teamDeaths: arena.teamDeaths,
          damageDone: arena.damageDone,
          healingDone: arena.healingDone,
        });
      }
    }
  }

  #loadExistingSession(sessionPath: string): SessionFile | null {
    if (!existsSync(sessionPath)) return null;
    let parsed: unknown;
    try {
      parsed = JSON.parse(readFileSync(sessionPath, "utf8"));
    } catch (err) {
      throw new Error(`invalid existing session.json in ${this.dir}: ${err instanceof Error ? err.message : String(err)}`);
    }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      throw new Error(`invalid existing session.json in ${this.dir}: not an object`);
    }
    const obj = parsed as Record<string, unknown>;
    if (obj.format !== SESSION_FORMAT || typeof obj.id !== "string" || !/^[0-9a-f]{16}$/.test(obj.id) || typeof obj.started !== "number") {
      throw new Error(`invalid existing session.json in ${this.dir}: incompatible format or metadata`);
    }
    return obj as unknown as SessionFile;
  }

  #hasExistingSegments(): boolean {
    for (const stream of CAPTURED_STREAMS) {
      const dir = join(this.dir, stream);
      if (!existsSync(dir)) continue;
      if (readdirSync(dir).some((f) => /\.jsonl(\.zst)?$/.test(f))) return true;
    }
    return false;
  }

  #writeSession(): void {
    atomicWriteJson(join(this.dir, "session.json"), this.#session);
  }

  #writeLive(ts: number): void {
    const live: LiveFile = {
      ts,
      observed: this.#observedTs,
      map: this.#pos?.map ?? null,
      x: this.#pos?.x ?? null,
      y: this.#pos?.y ?? null,
      z: this.#pos?.z ?? null,
      o: this.#pos?.o ?? null,
      level: this.#traceState.level,
      hp: this.#traceState.hp,
      hpMax: this.#traceState.hpMax,
      zone: this.#traceState.zone,
      area: this.#traceState.area,
      flags: flagsOf(this.#traceState),
      stream: this.#lastStream,
    };
    atomicWriteJson(join(this.dir, "live.json"), live);
  }
}

export type { TraceData, TraceTarget };
