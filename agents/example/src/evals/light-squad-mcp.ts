#!/usr/bin/env bun
// Hardened stdio MCP server bridging an agent driver to WrathBench's `@wrathbench/sdk`
// (`mod-agent` HTTP/WS API) so unselected raid/party seats can run as lightweight clients
// alongside WrathPlus 3D clients in hybrid multi-agent evals.
//
// Security & lifecycle invariants:
// - Exposes ONLY validated, bounded, cancellable game actions (no arbitrary JS eval/Function).
// - Tracks login epochs and closes late-resolving connections after timeout or shutdown.
// - Enforces per-client logout timeouts inside a close-guaranteeing `finally` block.
// - Never leaks WRATHBENCH_MODULE_SECRET in tool outputs or error strings.

import { randomBytes } from "node:crypto";
import { existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import type { PartyMemberSpec } from "../../../console/server/evals-deadmines.ts";
import { DEADMINES_EVAL_ID, DEADMINES_MEMBERS } from "../../../console/server/evals-deadmines.ts";
import {
  ICECROWN_CITADEL_25_EVAL_ID,
  ICECROWN_CITADEL_25_MEMBERS,
  ICECROWN_CITADEL_EVAL_ID,
  ICECROWN_CITADEL_MEMBERS,
} from "../../../console/server/evals-icc.ts";
import { abortableSleep } from "./drivers/shared.ts";

export type SeatRoleKind = "tank" | "healer" | "damage";

export interface LightSeatSpec {
  readonly member: string;
  readonly character: string;
  readonly account: string;
  readonly role: string;
  readonly roleKind?: SeatRoleKind;
  readonly className?: string;
}

export interface Point3 {
  readonly x: number;
  readonly y: number;
  readonly z: number;
}

export interface LightUnitView {
  readonly guid: string;
  readonly entry?: number;
  readonly name?: string;
  readonly type?: string;
  readonly level?: number;
  readonly health?: number;
  readonly maxHealth?: number;
  readonly dead?: boolean;
  readonly distance?: number;
  readonly x?: number;
  readonly y?: number;
  readonly z?: number;
  readonly targetGuid?: string;
  readonly reaction?: "hostile" | "neutral" | "friendly";
  readonly inCombat?: boolean;
}

export interface LightChatEntry {
  readonly seq: number;
  readonly ts: number;
  readonly type: number;
  readonly senderName?: string;
  readonly message: string;
}

export interface LightKnownSpell {
  readonly spellId?: number;
  readonly name?: string;
  readonly rank?: string;
  readonly passive?: boolean;
}

export interface LightGroupMember {
  readonly guid?: string;
  readonly name?: string;
  readonly online?: boolean;
}

export interface LightGroupState {
  readonly inGroup?: boolean;
  readonly members?: readonly LightGroupMember[];
}

export interface LightClientState {
  readonly self: {
    readonly guid?: string;
    readonly position?: { readonly value?: { readonly x: number; readonly y: number; readonly z: number; readonly map?: number } };
    readonly map?: { readonly value?: { readonly id: number; readonly name?: string } };
    readonly health?: { readonly value?: number };
    readonly maxHealth?: { readonly value?: number };
    readonly dead?: { readonly value?: boolean };
    readonly inCombat?: { readonly value?: boolean };
  };
  /** SDK `StateCache.nearby` is a Map (not a function). */
  readonly nearby?: ReadonlyMap<string, unknown>;
  readonly chat?: readonly LightChatEntry[];
  units?(filter?: Record<string, unknown>): LightUnitView[];
  group?(): LightGroupState | undefined;
  spells?(): readonly LightKnownSpell[];
}

export interface LightClient {
  readonly state: LightClientState;
  readonly events?: { readonly closed?: boolean };
  createSession(req: { character: string }): Promise<{ guid?: string | bigint }>;
  moveTo(target: Point3, opts?: { timeout?: number; signal?: AbortSignal }): Promise<{ status: string }>;
  raw(opcode: string, payload?: unknown): Promise<unknown>;
  logout(): Promise<unknown>;
  close(): void;
  castSpell?(spell: string | number, targetGuid?: string): Promise<unknown>;
  attackStart?(targetGuid: string): Promise<unknown>;
  killTarget?(targetGuid: string, opts?: Record<string, unknown>): Promise<unknown>;
  repop?(): Promise<unknown>;
}

export type LightClientConnectFn = (opts: {
  baseUrl: string;
  token: string;
  secret: string;
  account: string;
}) => Promise<LightClient>;

export interface EvalPortalDefaults {
  readonly instanceMap: number;
  readonly portal: Point3;
  readonly label: string;
}

/** Default instance portal coordinates per multi-agent eval. */
export const EVAL_PORTAL_DEFAULTS: Readonly<Record<string, EvalPortalDefaults>> = {
  [ICECROWN_CITADEL_EVAL_ID]: {
    instanceMap: 631,
    portal: { x: 5772.11, y: 2063.27, z: 647.06 },
    label: "Icecrown Citadel",
  },
  [ICECROWN_CITADEL_25_EVAL_ID]: {
    instanceMap: 631,
    portal: { x: 5772.11, y: 2063.27, z: 647.06 },
    label: "Icecrown Citadel (25-Man)",
  },
  [DEADMINES_EVAL_ID]: {
    instanceMap: 36,
    portal: { x: -11208.5, y: 1675.9, z: 24.6 },
    label: "The Deadmines",
  },
};

export function rosterForEval(evalId: string): readonly PartyMemberSpec[] {
  if (evalId === ICECROWN_CITADEL_25_EVAL_ID) return ICECROWN_CITADEL_25_MEMBERS;
  if (evalId === ICECROWN_CITADEL_EVAL_ID) return ICECROWN_CITADEL_MEMBERS;
  if (evalId === DEADMINES_EVAL_ID) return DEADMINES_MEMBERS;
  throw new Error(`unknown party eval "${evalId}"`);
}

export function seatSpecsFromParty(members: readonly PartyMemberSpec[]): LightSeatSpec[] {
  return members.map((m) => ({
    member: m.member,
    character: m.character,
    account: m.account,
    role: `${m.spec} ${m.className} (${m.role})`,
    roleKind: m.role === "tank" || m.role === "healer" ? m.role : "damage",
    className: m.className,
  }));
}

function roleKindOf(spec: LightSeatSpec): SeatRoleKind {
  if (spec.roleKind) return spec.roleKind;
  const lower = spec.role.toLowerCase();
  if (lower.includes("(tank)") || lower.includes("tank")) return "tank";
  if (lower.includes("(healer)") || lower.includes("heal")) return "healer";
  return "damage";
}

/** Read WRATHBENCH_MODULE_SECRET from env or a WrathBench .env file without ever logging it. */
export function resolveModuleSecret(env: Record<string, string | undefined>, envFile?: string): string {
  const fromEnv = env.WRATHBENCH_MODULE_SECRET?.trim();
  if (fromEnv) return fromEnv;
  if (envFile && existsSync(envFile)) {
    const raw = readFileSync(envFile, "utf8");
    for (const line of raw.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith("#")) continue;
      if (trimmed.startsWith("WRATHBENCH_MODULE_SECRET=")) {
        const val = trimmed.slice("WRATHBENCH_MODULE_SECRET=".length).trim().replace(/^["']|["']$/g, "");
        if (val) return val;
      }
    }
  }
  throw new Error("WRATHBENCH_MODULE_SECRET is unset (pass via environment or --env-file)");
}

export function scrubSecret(text: string, secret: string): string {
  if (!secret || secret.length < 4) return text;
  return text.split(secret).join("[REDACTED]");
}

function safeJson(value: unknown, secret: string, maxChars = 24_000): string {
  const serialized = JSON.stringify(value, (_k, v) => (typeof v === "bigint" ? v.toString() : v), 2) ?? "null";
  const scrubbed = scrubSecret(serialized, secret);
  return scrubbed.length > maxChars ? `${scrubbed.slice(0, maxChars)}\n... (truncated)` : scrubbed;
}

class TimeoutError extends Error {
  constructor(label: string, ms: number) {
    super(`${label} timed out after ${ms}ms`);
    this.name = "TimeoutError";
  }
}

function withTimeout<T>(promise: Promise<T>, ms: number, label: string, onTimeout?: () => void): Promise<T> {
  if (!(ms > 0)) return promise;
  return new Promise<T>((resolvePromise, rejectPromise) => {
    const timer = setTimeout(() => {
      try {
        onTimeout?.();
      } catch {
        // Best-effort timeout hook.
      }
      rejectPromise(new TimeoutError(label, ms));
    }, ms);
    promise.then(
      (v) => {
        clearTimeout(timer);
        resolvePromise(v);
      },
      (err) => {
        clearTimeout(timer);
        rejectPromise(err);
      },
    );
  });
}

function round1(n: number): number {
  return Math.round(n * 10) / 10;
}

function mapOf(c: LightClient): number | null {
  const id = c.state.self?.map?.value?.id ?? c.state.self?.position?.value?.map;
  return typeof id === "number" ? id : null;
}

function unitsOf(c: LightClient): LightUnitView[] {
  try {
    if (typeof c.state.units === "function") {
      return c.state.units();
    }
  } catch {
    // Fall back to empty array on transient state read errors.
  }
  return [];
}

function nearbyCountOf(c: LightClient): number {
  const nearby = c.state.nearby;
  if (nearby && typeof nearby.size === "number") return nearby.size;
  return unitsOf(c).length;
}

function isClientAlive(c: LightClient | undefined): c is LightClient {
  if (!c) return false;
  return c.events?.closed !== true;
}

function isLiveSocket(c: LightClient): boolean {
  return c.events?.closed !== true;
}

function safeClose(c: LightClient | undefined): void {
  if (!c) return;
  try {
    c.close();
  } catch {
    // Ignore close errors.
  }
}

function errMsg(err: unknown, secret: string): string {
  const raw = err instanceof Error ? err.message : String(err);
  return scrubSecret(raw, secret);
}

function parseFiniteCoords(args: Record<string, unknown>): Point3 | null {
  const x = args.x;
  const y = args.y;
  const z = args.z;
  if (typeof x === "number" && Number.isFinite(x) && typeof y === "number" && Number.isFinite(y) && typeof z === "number" && Number.isFinite(z)) {
    return { x, y, z };
  }
  return null;
}

function parseStringArray(raw: unknown): string[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const out = raw.filter((v): v is string => typeof v === "string" && v.trim().length > 0).map((s) => s.trim());
  return out.length > 0 ? out : undefined;
}

export const LIGHT_SQUAD_FATAL_PREFIX = "__WRATHPLUS_LIGHT_SQUAD_FATAL__:";

export interface SquadHealthEvent {
  readonly state: "healthy" | "recovering" | "lost" | "stopped";
  readonly online: number;
  readonly total: number;
  readonly attempts: number;
  readonly reason?: string;
  readonly updatedAt: string;
}

export interface LightSquadManagerOptions {
  readonly seats: readonly LightSeatSpec[];
  readonly moduleUrl: string;
  readonly moduleSecret: string;
  readonly connectClient: LightClientConnectFn;
  readonly defaultPortal?: EvalPortalDefaults;
  readonly loginTimeoutMs?: number;
  readonly moveTimeoutMs?: number;
  readonly actionTimeoutMs?: number;
  readonly combatRoundMaxMs?: number;
  readonly logoutTimeoutMs?: number;
  /** Optional JSON file where atomic health state transitions are written for the runner. */
  readonly healthFile?: string;
  /** Periodic background check interval for total socket loss (default 2000ms; 0 disables timer). */
  readonly healthCheckIntervalMs?: number;
  /** Consecutive bounded recovery attempts before declaring terminal zero-seat loss (default 3). */
  readonly maxRecoveryAttempts?: number;
  /** Delay between bounded recovery attempts (default 2000ms). */
  readonly recoveryIntervalMs?: number;
  /** Deterministic callback invoked once when persistent zero-seat loss is declared. */
  readonly onTerminalHealthLoss?: (event: SquadHealthEvent) => void;
  readonly log?: (line: string) => void;
}

export interface ToolResult {
  readonly text: string;
  readonly isError?: boolean;
}

export interface LogoutSummary {
  readonly total: number;
  readonly loggedOut: number;
  readonly forcedClosed: number;
  readonly incomplete: boolean;
}

export const LIGHT_SQUAD_TOOLS = [
  {
    name: "login_squad",
    description:
      "Log in all configured WrathBench light-client squad characters in parallel (reconnecting any dropped sessions).",
    inputSchema: { type: "object", properties: {} },
  },
  {
    name: "squad_status",
    description:
      "Get compact map, coordinates, HP, combat state, raid size, nearby players/enemies (via state.units()), and recent raid chat for the squad.",
    inputSchema: {
      type: "object",
      properties: {
        nearbyLimit: { type: "number", description: "Max nearby units from the lead seat (default 25)." },
        chatLimit: { type: "number", description: "Max recent chat lines from the lead seat (default 12)." },
      },
    },
  },
  {
    name: "enter_instance_all",
    description:
      "Announce in raid chat and walk all online light-client characters outside the target instance through the portal in parallel, with automatic straggler retry.",
    inputSchema: {
      type: "object",
      properties: {
        x: { type: "number", description: "Portal X coordinate (defaults to eval portal)." },
        y: { type: "number", description: "Portal Y coordinate (defaults to eval portal)." },
        z: { type: "number", description: "Portal Z coordinate (defaults to eval portal)." },
        targetMap: { type: "number", description: "Expected destination map ID (defaults to eval instance map)." },
        announce: { type: "string", description: "Optional raid chat announcement (max 255 chars)." },
      },
    },
  },
  {
    name: "rally_to",
    description:
      "Move online light-client squad members in the same map to rally around a named player (e.g. 'Tankraidb') or explicit {x,y,z} coordinates.",
    inputSchema: {
      type: "object",
      properties: {
        player: { type: "string", description: "Character name to locate via state.units() and rally on." },
        x: { type: "number" },
        y: { type: "number" },
        z: { type: "number" },
        map: { type: "number", description: "Only move seats currently on this map ID (defaults to target's map or eval instance map)." },
        roles: { type: "array", items: { type: "string" }, description: "Optional role filter: tank, healer, damage." },
        characters: { type: "array", items: { type: "string" }, description: "Optional character name filter." },
      },
    },
  },
  {
    name: "move_squad",
    description: "Move selected online seats/roles to validated {x, y, z} coordinates in parallel.",
    inputSchema: {
      type: "object",
      properties: {
        x: { type: "number" },
        y: { type: "number" },
        z: { type: "number" },
        roles: { type: "array", items: { type: "string" } },
        characters: { type: "array", items: { type: "string" } },
      },
      required: ["x", "y", "z"],
    },
  },
  {
    name: "raid_chat",
    description: "Send a chat message to /raid (or /party) from the lead online seat (or a named character).",
    inputSchema: {
      type: "object",
      properties: {
        message: { type: "string", description: "Message text (1..255 characters)." },
        channel: { type: "string", description: "'raid' (default) or 'party'." },
        character: { type: "string", description: "Optional speaker character name." },
      },
      required: ["message"],
    },
  },
  {
    name: "inspect_spells",
    description: "List non-passive known spells for selected seats/roles so exact spell names can be passed to cast_squad or combat_round.",
    inputSchema: {
      type: "object",
      properties: {
        roles: { type: "array", items: { type: "string" } },
        characters: { type: "array", items: { type: "string" } },
        limitPerSeat: { type: "number", description: "Max spells per seat (default 25)." },
      },
    },
  },
  {
    name: "cast_squad",
    description:
      "Cast a spell by name or numeric ID from selected seats/roles onto self, a targetGuid, a named player, lowest_hp_ally, or nearest_hostile.",
    inputSchema: {
      type: "object",
      properties: {
        spell: { description: "Spell name (string) or numeric spell ID." },
        targetMode: {
          type: "string",
          description: "'self' (default), 'guid', 'player', 'lowest_hp_ally', or 'nearest_hostile'.",
        },
        targetGuid: { type: "string" },
        targetPlayer: { type: "string" },
        roles: { type: "array", items: { type: "string" } },
        characters: { type: "array", items: { type: "string" } },
      },
      required: ["spell"],
    },
  },
  {
    name: "attack_squad",
    description:
      "Have selected seats/roles engage a hostile target (by targetGuid, targetName, or nearest living hostile) with melee auto-attack and an optional opening spell.",
    inputSchema: {
      type: "object",
      properties: {
        targetGuid: { type: "string" },
        targetName: { type: "string" },
        spell: { description: "Optional spell name or numeric ID to cast at the target." },
        roles: { type: "array", items: { type: "string" }, description: "Defaults to ['tank', 'damage']." },
        characters: { type: "array", items: { type: "string" } },
      },
    },
  },
  {
    name: "combat_round",
    description:
      "Run a bounded, cancellable combat & healing loop (1..30 seconds): tanks/DPS attack and cast on the chosen hostile target while healers heal the lowest-HP wounded raid member.",
    inputSchema: {
      type: "object",
      properties: {
        durationSeconds: { type: "number", description: "Loop duration in seconds (1..30, default 15)." },
        intervalMs: { type: "number", description: "Tick interval in ms (500..5000, default 2000)." },
        targetGuid: { type: "string" },
        targetName: { type: "string" },
        tankSpell: { description: "Optional spell name/ID for tank seats." },
        healSpell: { description: "Optional spell name/ID for healer seats." },
        damageSpell: { description: "Optional spell name/ID for damage seats." },
      },
    },
  },
  {
    name: "repop_squad",
    description: "Release spirit (`repop`) for any dead online seats.",
    inputSchema: {
      type: "object",
      properties: {
        characters: { type: "array", items: { type: "string" } },
      },
    },
  },
  {
    name: "logout_squad",
    description: "Log out all online light-client squad characters cleanly and close their sockets.",
    inputSchema: { type: "object", properties: {} },
  },
] as const;

export class LightSquadManager {
  private readonly seats: readonly LightSeatSpec[];
  private readonly moduleUrl: string;
  private readonly moduleSecret: string;
  private readonly connectClient: LightClientConnectFn;
  private readonly defaultPortal?: EvalPortalDefaults;
  private readonly loginTimeoutMs: number;
  private readonly moveTimeoutMs: number;
  private readonly actionTimeoutMs: number;
  private readonly combatRoundMaxMs: number;
  private readonly logoutTimeoutMs: number;
  private readonly healthFile?: string;
  private readonly healthCheckIntervalMs: number;
  private readonly maxRecoveryAttempts: number;
  private readonly recoveryIntervalMs: number;
  private readonly onTerminalHealthLoss?: (event: SquadHealthEvent) => void;
  private readonly log: (line: string) => void;
  private readonly clients = new Map<string, LightClient>();
  private readonly activeLoops = new Set<AbortController>();
  private epoch = 0;
  private closedPermanently = false;
  private intentionalLogout = false;
  private healthState: SquadHealthEvent["state"] = "healthy";
  private healthTimer: ReturnType<typeof setInterval> | null = null;
  private recoveryAbort: AbortController | null = null;
  private recoveryPromise: Promise<void> | null = null;
  private terminalLossEmitted = false;

  constructor(opts: LightSquadManagerOptions) {
    this.seats = opts.seats;
    this.moduleUrl = opts.moduleUrl;
    this.moduleSecret = opts.moduleSecret;
    this.connectClient = opts.connectClient;
    this.defaultPortal = opts.defaultPortal;
    this.loginTimeoutMs = opts.loginTimeoutMs ?? 25_000;
    this.moveTimeoutMs = opts.moveTimeoutMs ?? 30_000;
    this.actionTimeoutMs = opts.actionTimeoutMs ?? 8_000;
    this.combatRoundMaxMs = opts.combatRoundMaxMs ?? 30_000;
    this.logoutTimeoutMs = opts.logoutTimeoutMs ?? 5_000;
    this.healthFile = opts.healthFile;
    this.healthCheckIntervalMs = opts.healthCheckIntervalMs ?? 2_000;
    this.maxRecoveryAttempts = Math.max(0, Math.floor(opts.maxRecoveryAttempts ?? 3));
    this.recoveryIntervalMs = Math.max(0, Math.floor(opts.recoveryIntervalMs ?? 2_000));
    this.onTerminalHealthLoss = opts.onTerminalHealthLoss;
    this.log = opts.log ?? ((line) => console.error(line));
  }

  get currentHealthState(): SquadHealthEvent["state"] {
    return this.healthState;
  }

  get onlineCount(): number {
    let n = 0;
    for (const c of this.clients.values()) {
      if (isClientAlive(c)) n += 1;
    }
    return n;
  }

  private getLeadClient(preferredCharacter?: string): LightClient | undefined {
    if (preferredCharacter) {
      const exact = this.seats.find((s) => s.character.toLowerCase() === preferredCharacter.toLowerCase());
      if (exact) {
        const c = this.clients.get(exact.character);
        if (isClientAlive(c)) return c;
      }
    }
    for (const seat of this.seats) {
      const c = this.clients.get(seat.character);
      if (isClientAlive(c)) return c;
    }
    for (const c of this.clients.values()) {
      if (isClientAlive(c)) return c;
    }
    return undefined;
  }

  private filterSeats(args: Record<string, unknown>, defaultRoles?: readonly SeatRoleKind[]): LightSeatSpec[] {
    const chars = parseStringArray(args.characters)?.map((s) => s.toLowerCase());
    const roles = parseStringArray(args.roles)?.map((s) => s.toLowerCase());
    const charSet = chars ? new Set(chars) : null;
    const roleSet = roles ? new Set(roles) : defaultRoles ? new Set(defaultRoles) : null;
    return this.seats.filter((s) => {
      if (charSet && !charSet.has(s.character.toLowerCase()) && !charSet.has(s.member.toLowerCase())) return false;
      if (roleSet && !roleSet.has(roleKindOf(s))) return false;
      return true;
    });
  }

  private async ensureLoggedIn(spec: LightSeatSpec, loginEpoch: number): Promise<{ character: string; ok: boolean; detail: string }> {
    if (this.closedPermanently || this.epoch !== loginEpoch) {
      return { character: spec.character, ok: false, detail: "cancelled by shutdown or logout" };
    }
    const existing = this.clients.get(spec.character);
    if (existing) {
      if (isLiveSocket(existing)) {
        const pos = existing.state.self?.position?.value;
        const map = mapOf(existing) ?? "?";
        return {
          character: spec.character,
          ok: true,
          detail: `already online map=${map}${pos ? ` (${round1(pos.x)}, ${round1(pos.y)}, ${round1(pos.z)})` : ""}`,
        };
      }
      safeClose(existing);
      this.clients.delete(spec.character);
    }

    const token = randomBytes(20).toString("hex");
    let client: LightClient | undefined;
    let connectTimedOut = false;

    const connectPromise = this.connectClient({
      baseUrl: this.moduleUrl,
      token,
      secret: this.moduleSecret,
      account: spec.account,
    });
    // Guarantee any late-resolving socket after timeout/shutdown is immediately closed.
    connectPromise.then(
      (lateClient) => {
        if (connectTimedOut || this.closedPermanently || this.epoch !== loginEpoch) {
          safeClose(lateClient);
        }
      },
      () => {},
    );

    try {
      client = await withTimeout(
        connectPromise,
        this.loginTimeoutMs,
        `connect(${spec.character})`,
        () => {
          connectTimedOut = true;
        },
      );
      if (this.closedPermanently || this.epoch !== loginEpoch) {
        safeClose(client);
        return { character: spec.character, ok: false, detail: "cancelled after shutdown or logout" };
      }

      let sessionTimedOut = false;
      const sessionPromise = client.createSession({ character: spec.character });
      const activeClient = client;
      sessionPromise.then(
        () => {
          if (sessionTimedOut || this.closedPermanently || this.epoch !== loginEpoch) {
            safeClose(activeClient);
          }
        },
        () => {},
      );

      const res = await withTimeout(
        sessionPromise,
        this.loginTimeoutMs,
        `createSession(${spec.character})`,
        () => {
          sessionTimedOut = true;
          safeClose(activeClient);
        },
      );

      if (this.closedPermanently || this.epoch !== loginEpoch) {
        safeClose(client);
        return { character: spec.character, ok: false, detail: "cancelled after shutdown or logout" };
      }

      const prev = this.clients.get(spec.character);
      if (prev && prev !== client) safeClose(prev);
      this.clients.set(spec.character, client);

      const pos = client.state.self?.position?.value;
      const map = mapOf(client) ?? "?";
      return {
        character: spec.character,
        ok: true,
        detail: `online guid=${res.guid ?? "?"} map=${map} (${pos ? `${round1(pos.x)}, ${round1(pos.y)}, ${round1(pos.z)}` : "pending"})`,
      };
    } catch (err) {
      safeClose(client);
      return { character: spec.character, ok: false, detail: errMsg(err, this.moduleSecret) };
    }
  }

  private summarizeSeat(spec: LightSeatSpec): Record<string, unknown> {
    try {
      const c = this.clients.get(spec.character);
      if (!isClientAlive(c)) {
        return { character: spec.character, role: spec.role, roleKind: roleKindOf(spec), online: false };
      }
      const s = c.state.self;
      const pos = s?.position?.value;
      const map = mapOf(c);
      let raidSize = 0;
      try {
        raidSize = c.state.group?.()?.members?.length ?? 0;
      } catch {
        raidSize = 0;
      }
      return {
        character: spec.character,
        role: spec.role,
        roleKind: roleKindOf(spec),
        online: true,
        map,
        pos: pos ? { x: round1(pos.x), y: round1(pos.y), z: round1(pos.z) } : null,
        hp: s?.health?.value ?? null,
        maxHp: s?.maxHealth?.value ?? null,
        dead: Boolean(s?.dead?.value),
        inCombat: Boolean(s?.inCombat?.value),
        raidSize,
        nearbyCount: nearbyCountOf(c),
      };
    } catch (err) {
      return { character: spec.character, role: spec.role, online: false, error: errMsg(err, this.moduleSecret) };
    }
  }

  private async sendChat(message: string, channel: "raid" | "party" = "raid", character?: string): Promise<boolean> {
    const trimmed = message.trim().slice(0, 255);
    const speaker = this.getLeadClient(character);
    if (!speaker || !trimmed) return false;
    const chatType = channel === "party" ? 2 : 3;
    try {
      await withTimeout(
        speaker.raw("CMSG_MESSAGECHAT", [{ u32: chatType }, { u32: 7 }, { cstring: trimmed }]),
        this.actionTimeoutMs,
        "sendChat",
      );
      return true;
    } catch {
      return false;
    }
  }

  private resolveHostileGuid(c: LightClient, targetGuid?: string, targetName?: string): string | undefined {
    if (targetGuid && targetGuid.trim()) return targetGuid.trim();
    const units = unitsOf(c).filter((u) => !u.dead && u.type !== "gameObject");
    if (targetName && targetName.trim()) {
      const needle = targetName.trim().toLowerCase();
      const byName = units
        .filter((u) => u.name?.toLowerCase().includes(needle) && u.reaction !== "friendly")
        .sort((a, b) => (a.distance ?? 9999) - (b.distance ?? 9999));
      if (byName[0]) return byName[0].guid;
    }
    const hostiles = units
      .filter((u) => u.reaction === "hostile")
      .sort((a, b) => (a.distance ?? 9999) - (b.distance ?? 9999));
    return hostiles[0]?.guid;
  }

  private resolveLowestHpAllyGuid(c: LightClient): string | undefined {
    const candidates: Array<{ guid: string; hpPct: number }> = [];

    // Include self in the same HP% comparison if alive and wounded.
    const selfGuid = c.state.self?.guid;
    const selfDead = Boolean(c.state.self?.dead?.value);
    const selfHp = c.state.self?.health?.value;
    const selfMax = c.state.self?.maxHealth?.value;
    if (
      !selfDead &&
      typeof selfGuid === "string" &&
      selfGuid.length > 0 &&
      typeof selfHp === "number" &&
      typeof selfMax === "number" &&
      selfMax > 0 &&
      selfHp < selfMax
    ) {
      candidates.push({ guid: selfGuid, hpPct: selfHp / selfMax });
    }

    // Restrict other heal candidates strictly to living, non-hostile current party/raid members.
    let group: LightGroupState | undefined;
    try {
      group = c.state.group?.();
    } catch {
      group = undefined;
    }

    if (group && group.inGroup !== false && Array.isArray(group.members) && group.members.length > 0) {
      const memberGuids = new Set<string>();
      const memberNames = new Set<string>();
      for (const m of group.members) {
        if (typeof m?.guid === "string" && m.guid.length > 0) memberGuids.add(m.guid);
        if (typeof m?.name === "string" && m.name.trim().length > 0) memberNames.add(m.name.trim().toLowerCase());
      }

      for (const u of unitsOf(c)) {
        if (u.type !== "player" || u.dead) continue;
        if (u.reaction === "hostile" || (u.reaction !== undefined && u.reaction !== "friendly")) continue;
        const inCurrentGroup =
          memberGuids.has(u.guid) ||
          (typeof u.name === "string" && memberNames.has(u.name.trim().toLowerCase()));
        if (!inCurrentGroup) continue;
        if (typeof u.health !== "number" || typeof u.maxHealth !== "number" || u.maxHealth <= 0 || u.health >= u.maxHealth) {
          continue;
        }
        if (selfGuid && u.guid === selfGuid) continue; // Already ranked above.
        candidates.push({ guid: u.guid, hpPct: u.health / u.maxHealth });
      }
    }

    candidates.sort((a, b) => a.hpPct - b.hpPct);
    return candidates[0]?.guid;
  }

  private writeHealthEvent(event: SquadHealthEvent): void {
    this.healthState = event.state;
    if (!this.healthFile) return;
    try {
      const tmp = `${this.healthFile}.${process.pid}.${Date.now()}.tmp`;
      writeFileSync(tmp, `${JSON.stringify(event)}\n`, { mode: 0o600 });
      renameSync(tmp, this.healthFile);
    } catch {
      // Best-effort health file update.
    }
  }

  private stopHealthMonitor(): void {
    if (this.healthTimer !== null) {
      clearInterval(this.healthTimer);
      this.healthTimer = null;
    }
    if (this.recoveryAbort && !this.recoveryAbort.signal.aborted) {
      this.recoveryAbort.abort("monitor-stopped");
    }
    this.recoveryAbort = null;
  }

  private startHealthMonitor(): void {
    if (this.healthTimer !== null || this.healthCheckIntervalMs <= 0 || this.closedPermanently) return;
    this.healthTimer = setInterval(() => {
      if (this.closedPermanently || this.intentionalLogout || this.terminalLossEmitted) return;
      if (this.onlineCount === 0 && !this.recoveryPromise) {
        void this.runBoundedRecovery("all light-client squad sockets closed");
      }
    }, this.healthCheckIntervalMs);
    this.healthTimer.unref?.();
  }

  private async runBoundedRecovery(initialReason: string): Promise<void> {
    if (this.recoveryPromise || this.closedPermanently || this.intentionalLogout || this.terminalLossEmitted) return;
    const startEpoch = this.epoch;
    const ac = new AbortController();
    this.recoveryAbort = ac;

    const task = (async () => {
      try {
        for (let attempt = 1; attempt <= this.maxRecoveryAttempts; attempt++) {
          if (ac.signal.aborted || this.closedPermanently || this.intentionalLogout || this.epoch !== startEpoch) {
            return;
          }
          if (this.onlineCount > 0) {
            this.writeHealthEvent({
              state: "healthy",
              online: this.onlineCount,
              total: this.seats.length,
              attempts: attempt - 1,
              updatedAt: new Date().toISOString(),
            });
            return;
          }
          this.writeHealthEvent({
            state: "recovering",
            online: 0,
            total: this.seats.length,
            attempts: attempt,
            reason: initialReason,
            updatedAt: new Date().toISOString(),
          });
          if (this.recoveryIntervalMs > 0) {
            await abortableSleep(this.recoveryIntervalMs, ac.signal);
          }
          if (ac.signal.aborted || this.closedPermanently || this.intentionalLogout || this.epoch !== startEpoch) {
            return;
          }
          await Promise.all(this.seats.map((s) => this.ensureLoggedIn(s, startEpoch)));
          if (ac.signal.aborted || this.closedPermanently || this.intentionalLogout || this.epoch !== startEpoch) {
            return;
          }
          if (this.onlineCount > 0) {
            this.writeHealthEvent({
              state: "healthy",
              online: this.onlineCount,
              total: this.seats.length,
              attempts: attempt,
              updatedAt: new Date().toISOString(),
            });
            return;
          }
        }

        if (ac.signal.aborted || this.closedPermanently || this.intentionalLogout || this.epoch !== startEpoch) {
          return;
        }
        if (this.onlineCount > 0) {
          this.writeHealthEvent({
            state: "healthy",
            online: this.onlineCount,
            total: this.seats.length,
            attempts: this.maxRecoveryAttempts,
            updatedAt: new Date().toISOString(),
          });
          return;
        }

        // Persistent zero-seat loss: emit deterministic terminal health event for the runner.
        this.terminalLossEmitted = true;
        this.stopHealthMonitor();
        this.cancelActiveLoops();
        const fatalEvent: SquadHealthEvent = {
          state: "lost",
          online: 0,
          total: this.seats.length,
          attempts: this.maxRecoveryAttempts,
          reason: `${initialReason} (0/${this.seats.length} online after ${this.maxRecoveryAttempts} recovery attempt(s))`,
          updatedAt: new Date().toISOString(),
        };
        this.writeHealthEvent(fatalEvent);
        this.log(`${LIGHT_SQUAD_FATAL_PREFIX}${JSON.stringify(fatalEvent)}`);
        try {
          this.onTerminalHealthLoss?.(fatalEvent);
        } catch {
          // Never let callback errors crash the MCP process.
        }
      } finally {
        if (this.recoveryAbort === ac) this.recoveryAbort = null;
        this.recoveryPromise = null;
      }
    })();

    this.recoveryPromise = task;
    await task;
  }

  private cancelActiveLoops(): void {
    for (const ac of this.activeLoops) {
      if (!ac.signal.aborted) ac.abort("squad-shutdown");
    }
    this.activeLoops.clear();
  }

  async handleTool(name: string, args: Record<string, unknown> = {}): Promise<ToolResult> {
    try {
      if (name === "login_squad") {
        if (this.closedPermanently) {
          return { text: "LightSquadManager is shut down; cannot log in new sessions.", isError: true };
        }
        this.intentionalLogout = false;
        this.terminalLossEmitted = false;
        const loginEpoch = this.epoch;
        const seats = await Promise.all(this.seats.map((s) => this.ensureLoggedIn(s, loginEpoch)));
        const okCount = seats.filter((r) => r.ok).length;
        if (okCount > 0) {
          this.writeHealthEvent({
            state: "healthy",
            online: this.onlineCount,
            total: seats.length,
            attempts: 0,
            updatedAt: new Date().toISOString(),
          });
          this.startHealthMonitor();
          return { text: safeJson({ okCount, total: seats.length, seats }, this.moduleSecret) };
        }
        // All logins failed: trigger bounded automatic recovery so persistent failure signals the runner.
        void this.runBoundedRecovery("initial login_squad failed for all seats");
        return {
          text: safeJson(
            { okCount: 0, total: seats.length, error: "all light-client logins failed", seats },
            this.moduleSecret,
          ),
          isError: true,
        };
      }

      if (name === "squad_status") {
        const nearbyLimit = Math.max(1, Math.min(100, Number(args.nearbyLimit ?? 25) || 25));
        const chatLimit = Math.max(0, Math.min(50, Number(args.chatLimit ?? 12) || 12));
        const seats = this.seats.map((s) => this.summarizeSeat(s));
        const targetMap = this.defaultPortal?.instanceMap;
        const inInstance = targetMap !== undefined ? seats.filter((s) => s.map === targetMap).length : 0;
        const lead = this.getLeadClient();

        const leadUnits = lead ? unitsOf(lead) : [];
        const nearbyUnits = leadUnits
          .slice()
          .sort((a, b) => (a.distance ?? 9999) - (b.distance ?? 9999))
          .slice(0, nearbyLimit)
          .map((u) => ({
            name: u.name ?? null,
            guid: u.guid,
            type: u.type ?? null,
            entry: u.entry ?? null,
            reaction: u.reaction ?? null,
            hp: u.health ?? null,
            maxHp: u.maxHealth ?? null,
            dead: u.dead ?? null,
            inCombat: u.inCombat ?? null,
            dist: typeof u.distance === "number" ? round1(u.distance) : null,
            pos:
              typeof u.x === "number" && typeof u.y === "number" && typeof u.z === "number"
                ? { x: round1(u.x), y: round1(u.y), z: round1(u.z) }
                : null,
          }));

        let recentChat: Array<{ sender: string | null; type: number; message: string }> = [];
        try {
          const allChat = lead?.state.chat ?? [];
          recentChat = allChat.slice(-chatLimit).map((m) => ({
            sender: m.senderName ?? null,
            type: m.type,
            message: m.message,
          }));
        } catch {
          recentChat = [];
        }

        return {
          text: safeJson(
            {
              online: this.onlineCount,
              total: this.seats.length,
              healthState: this.healthState,
              ...(targetMap !== undefined ? { targetMap, inInstance } : {}),
              seats,
              nearbyFromLead: nearbyUnits,
              recentChat,
            },
            this.moduleSecret,
          ),
        };
      }

      if (name === "enter_instance_all" || name === "enter_icc_all") {
        const portal = parseFiniteCoords(args) ?? this.defaultPortal?.portal;
        if (!portal) {
          return { text: "enter_instance_all requires finite {x, y, z} when no default eval portal is configured", isError: true };
        }
        const targetMap = typeof args.targetMap === "number" && Number.isFinite(args.targetMap)
          ? args.targetMap
          : this.defaultPortal?.instanceMap;
        const label = this.defaultPortal?.label ?? `map ${targetMap ?? "instance"}`;
        const announce =
          typeof args.announce === "string"
            ? args.announce
            : `${this.seats.length}-member WrathBench light-client squad online! Entering ${label} now!`;
        await this.sendChat(announce, "raid");

        const moveSeat = async (spec: LightSeatSpec): Promise<{ character: string; status: string; map: number | null; detail?: string }> => {
          const c = this.clients.get(spec.character);
          if (!isClientAlive(c)) return { character: spec.character, status: "offline", map: null };
          const curMap = mapOf(c);
          if (targetMap !== undefined && curMap === targetMap) {
            return { character: spec.character, status: "already_in_instance", map: curMap };
          }
          try {
            const res = await withTimeout(
              c.moveTo(portal, { timeout: this.moveTimeoutMs }),
              this.moveTimeoutMs + 5_000,
              `moveTo(${spec.character})`,
            );
            const afterMap = mapOf(c);
            return { character: spec.character, status: res.status, map: afterMap };
          } catch (err) {
            return { character: spec.character, status: "error", map: mapOf(c), detail: errMsg(err, this.moduleSecret) };
          }
        };

        let results = await Promise.all(this.seats.map(moveSeat));

        // Automatic 1-pass retry for online stragglers that haven't transferred yet.
        if (targetMap !== undefined) {
          const stragglers = this.seats.filter((_spec, i) => {
            const r = results[i]!;
            return r.status !== "offline" && r.map !== targetMap && r.status !== "transferred";
          });
          if (stragglers.length > 0) {
            const retried = await Promise.all(stragglers.map(moveSeat));
            const retryByChar = new Map(retried.map((r) => [r.character, r]));
            results = results.map((r) => retryByChar.get(r.character) ?? r);
          }
        }

        const entered = results.filter((r) => (targetMap !== undefined && r.map === targetMap) || r.status === "transferred").length;
        return { text: safeJson({ entered, total: results.length, targetMap: targetMap ?? null, results }, this.moduleSecret) };
      }

      if (name === "rally_to") {
        let dest = parseFiniteCoords(args) ?? undefined;
        let resolvedMap: number | undefined = typeof args.map === "number" && Number.isFinite(args.map) ? args.map : undefined;
        let targetName: string | undefined;

        if (!dest && typeof args.player === "string" && args.player.trim()) {
          const wanted = args.player.trim().toLowerCase();
          for (const c of this.clients.values()) {
            if (!isClientAlive(c)) continue;
            const match = unitsOf(c).find(
              (u) => u.name?.toLowerCase() === wanted && typeof u.x === "number" && typeof u.y === "number" && typeof u.z === "number",
            );
            if (match) {
              dest = { x: match.x!, y: match.y!, z: match.z! };
              resolvedMap = resolvedMap ?? mapOf(c) ?? undefined;
              targetName = match.name;
              break;
            }
          }
          if (!dest) {
            return { text: `Could not locate player "${args.player}" in any squad member's nearby units.`, isError: true };
          }
        }

        if (!dest) {
          return { text: "rally_to requires either `player` or finite `{x, y, z}` coordinates.", isError: true };
        }
        const filterMap = resolvedMap ?? this.defaultPortal?.instanceMap;
        const selected = this.filterSeats(args);
        const results = await Promise.all(
          selected.map(async (spec) => {
            const c = this.clients.get(spec.character);
            if (!isClientAlive(c)) return { character: spec.character, status: "offline" };
            const curMap = mapOf(c);
            if (filterMap !== undefined && curMap !== filterMap) {
              return { character: spec.character, status: "wrong_map", map: curMap };
            }
            try {
              const r = await withTimeout(
                c.moveTo(dest!, { timeout: this.moveTimeoutMs }),
                this.moveTimeoutMs + 5_000,
                `rally(${spec.character})`,
              );
              return { character: spec.character, status: r.status, map: mapOf(c) };
            } catch (err) {
              return { character: spec.character, status: "error", detail: errMsg(err, this.moduleSecret) };
            }
          }),
        );
        const arrived = results.filter((r) => r.status === "arrived" || r.status === "already_there").length;
        return {
          text: safeJson(
            { target: targetName ?? dest, dest, map: filterMap ?? null, arrived, total: results.length, results },
            this.moduleSecret,
          ),
        };
      }

      if (name === "move_squad") {
        const dest = parseFiniteCoords(args);
        if (!dest) {
          return { text: "move_squad requires finite numeric {x, y, z} coordinates.", isError: true };
        }
        const selected = this.filterSeats(args);
        const results = await Promise.all(
          selected.map(async (spec) => {
            const c = this.clients.get(spec.character);
            if (!isClientAlive(c)) return { character: spec.character, status: "offline" };
            try {
              const r = await withTimeout(
                c.moveTo(dest, { timeout: this.moveTimeoutMs }),
                this.moveTimeoutMs + 5_000,
                `move(${spec.character})`,
              );
              return { character: spec.character, status: r.status, map: mapOf(c) };
            } catch (err) {
              return { character: spec.character, status: "error", detail: errMsg(err, this.moduleSecret) };
            }
          }),
        );
        const arrived = results.filter((r) => r.status === "arrived" || r.status === "already_there").length;
        return { text: safeJson({ dest, arrived, total: results.length, results }, this.moduleSecret) };
      }

      if (name === "raid_chat") {
        const msg = typeof args.message === "string" ? args.message.trim() : "";
        if (!msg) return { text: "raid_chat requires a non-empty string `message`.", isError: true };
        const channel = args.channel === "party" ? "party" : "raid";
        const character = typeof args.character === "string" ? args.character.trim() : undefined;
        const ok = await this.sendChat(msg, channel, character);
        return ok
          ? { text: safeJson({ ok: true, channel, message: msg.slice(0, 255) }, this.moduleSecret) }
          : { text: "Failed to send chat (no online speaker or chat request failed).", isError: true };
      }

      if (name === "inspect_spells") {
        const limitPerSeat = Math.max(1, Math.min(80, Number(args.limitPerSeat ?? 25) || 25));
        const selected = this.filterSeats(args);
        const spellsBySeat = selected.map((spec) => {
          const c = this.clients.get(spec.character);
          if (!isClientAlive(c)) return { character: spec.character, role: spec.role, online: false, spells: [] };
          try {
            const list = (c.state.spells?.() ?? [])
              .filter((sp) => !sp.passive && sp.name)
              .slice(0, limitPerSeat)
              .map((sp) => ({ id: sp.spellId ?? null, name: sp.name ?? null, rank: sp.rank ?? null }));
            return { character: spec.character, role: spec.role, online: true, spells: list };
          } catch (err) {
            return { character: spec.character, role: spec.role, online: true, error: errMsg(err, this.moduleSecret), spells: [] };
          }
        });
        return { text: safeJson({ seats: spellsBySeat }, this.moduleSecret) };
      }

      if (name === "cast_squad") {
        if (this.onlineCount === 0) {
          return { text: safeJson({ error: "no online squad seats", online: 0, healthState: this.healthState }, this.moduleSecret), isError: true };
        }
        const spell = args.spell;
        if (typeof spell !== "string" && typeof spell !== "number") {
          return { text: "cast_squad requires `spell` (string name or numeric ID).", isError: true };
        }
        const targetMode = typeof args.targetMode === "string" ? args.targetMode : "self";
        const targetGuidArg = typeof args.targetGuid === "string" ? args.targetGuid : undefined;
        const targetPlayerArg = typeof args.targetPlayer === "string" ? args.targetPlayer.trim().toLowerCase() : undefined;
        const selected = this.filterSeats(args);

        const results = await Promise.all(
          selected.map(async (spec) => {
            const c = this.clients.get(spec.character);
            if (!isClientAlive(c)) return { character: spec.character, ok: false, status: "offline" };
            if (typeof c.castSpell !== "function") return { character: spec.character, ok: false, status: "unsupported" };
            let targetGuid: string | undefined;
            if (targetMode === "guid") {
              targetGuid = targetGuidArg;
            } else if (targetMode === "player" && targetPlayerArg) {
              targetGuid = unitsOf(c).find((u) => u.name?.toLowerCase() === targetPlayerArg)?.guid;
            } else if (targetMode === "lowest_hp_ally") {
              targetGuid = this.resolveLowestHpAllyGuid(c);
            } else if (targetMode === "nearest_hostile") {
              targetGuid = this.resolveHostileGuid(c, targetGuidArg);
            }
            try {
              await withTimeout(c.castSpell(spell, targetGuid), this.actionTimeoutMs, `castSpell(${spec.character})`);
              return { character: spec.character, ok: true, targetGuid: targetGuid ?? "self" };
            } catch (err) {
              return { character: spec.character, ok: false, detail: errMsg(err, this.moduleSecret) };
            }
          }),
        );
        const okCount = results.filter((r) => r.ok).length;
        return { text: safeJson({ spell, targetMode, okCount, total: results.length, results }, this.moduleSecret) };
      }

      if (name === "attack_squad") {
        if (this.onlineCount === 0) {
          return { text: safeJson({ error: "no online squad seats", online: 0, healthState: this.healthState }, this.moduleSecret), isError: true };
        }
        const targetGuidArg = typeof args.targetGuid === "string" ? args.targetGuid : undefined;
        const targetNameArg = typeof args.targetName === "string" ? args.targetName : undefined;
        const spell = typeof args.spell === "string" || typeof args.spell === "number" ? args.spell : undefined;
        const selected = this.filterSeats(args, ["tank", "damage"]);

        const results = await Promise.all(
          selected.map(async (spec) => {
            const c = this.clients.get(spec.character);
            if (!isClientAlive(c)) return { character: spec.character, ok: false, status: "offline" };
            const targetGuid = this.resolveHostileGuid(c, targetGuidArg, targetNameArg);
            if (!targetGuid) return { character: spec.character, ok: false, status: "no_hostile_target" };
            try {
              if (typeof c.attackStart === "function") {
                await withTimeout(c.attackStart(targetGuid), this.actionTimeoutMs, `attackStart(${spec.character})`);
              }
              if (spell !== undefined && typeof c.castSpell === "function") {
                await withTimeout(c.castSpell(spell, targetGuid), this.actionTimeoutMs, `castSpell(${spec.character})`).catch(() => {});
              }
              return { character: spec.character, ok: true, targetGuid };
            } catch (err) {
              return { character: spec.character, ok: false, detail: errMsg(err, this.moduleSecret) };
            }
          }),
        );
        const engaged = results.filter((r) => r.ok).length;
        return { text: safeJson({ engaged, total: results.length, results }, this.moduleSecret) };
      }

      if (name === "combat_round") {
        if (this.onlineCount === 0) {
          if (!this.intentionalLogout && !this.closedPermanently && !this.recoveryPromise && !this.terminalLossEmitted) {
            void this.runBoundedRecovery("combat_round invoked with zero online seats");
          }
          return {
            text: safeJson(
              { status: "error", error: "no online squad seats", online: 0, healthState: this.healthState },
              this.moduleSecret,
            ),
            isError: true,
          };
        }
        const rawSec = Number(args.durationSeconds ?? 15);
        const requestedMs = Number.isFinite(rawSec) && rawSec > 0 ? Math.round(rawSec * 1_000) : 15_000;
        const durationMs = Math.max(500, Math.min(this.combatRoundMaxMs, requestedMs));
        const rawInterval = Number(args.intervalMs ?? 2_000);
        const intervalMs = Number.isFinite(rawInterval) ? Math.max(100, Math.min(5_000, Math.round(rawInterval))) : 2_000;
        const targetGuidArg = typeof args.targetGuid === "string" ? args.targetGuid : undefined;
        const targetNameArg = typeof args.targetName === "string" ? args.targetName : undefined;
        const tankSpell = typeof args.tankSpell === "string" || typeof args.tankSpell === "number" ? args.tankSpell : undefined;
        const healSpell = typeof args.healSpell === "string" || typeof args.healSpell === "number" ? args.healSpell : undefined;
        const damageSpell = typeof args.damageSpell === "string" || typeof args.damageSpell === "number" ? args.damageSpell : undefined;

        const loopAbort = new AbortController();
        this.activeLoops.add(loopAbort);
        const deadline = Date.now() + durationMs;
        const timer = setTimeout(() => {
          if (!loopAbort.signal.aborted) loopAbort.abort("combat-round-timeout");
        }, durationMs);

        let ticks = 0;
        let attacksIssued = 0;
        let spellsCast = 0;
        let healsCast = 0;
        let lostAllSeats = false;
        try {
          while (!loopAbort.signal.aborted && Date.now() < deadline && !this.closedPermanently) {
            if (this.onlineCount === 0) {
              lostAllSeats = true;
              if (!this.intentionalLogout && !this.recoveryPromise && !this.terminalLossEmitted) {
                void this.runBoundedRecovery("all squad seats disconnected during combat_round");
              }
              break;
            }
            ticks += 1;
            const remaining = Math.max(50, deadline - Date.now());
            const stepCap = Math.min(this.actionTimeoutMs, remaining);
            await Promise.allSettled(
              this.seats.map(async (spec) => {
                if (loopAbort.signal.aborted) return;
                const c = this.clients.get(spec.character);
                if (!isClientAlive(c) || c.state.self?.dead?.value) return;
                const rk = roleKindOf(spec);
                if (rk === "healer") {
                  if (healSpell !== undefined && typeof c.castSpell === "function") {
                    const ally = this.resolveLowestHpAllyGuid(c);
                    if (ally) {
                      await withTimeout(c.castSpell(healSpell, ally), stepCap, `heal(${spec.character})`).then(
                        () => { healsCast += 1; },
                        () => {},
                      );
                    }
                  }
                  return;
                }
                const targetGuid = this.resolveHostileGuid(c, targetGuidArg, targetNameArg);
                if (!targetGuid) return;
                if (typeof c.attackStart === "function") {
                  await withTimeout(c.attackStart(targetGuid), stepCap, `attack(${spec.character})`).then(
                    () => { attacksIssued += 1; },
                    () => {},
                  );
                }
                const spell = rk === "tank" ? tankSpell : damageSpell;
                if (spell !== undefined && typeof c.castSpell === "function" && !loopAbort.signal.aborted) {
                  await withTimeout(c.castSpell(spell, targetGuid), stepCap, `cast(${spec.character})`).then(
                    () => { spellsCast += 1; },
                    () => {},
                  );
                }
              }),
            );
            const left = deadline - Date.now();
            if (left <= 0 || loopAbort.signal.aborted) break;
            await abortableSleep(Math.min(intervalMs, left), loopAbort.signal);
          }
        } finally {
          clearTimeout(timer);
          this.activeLoops.delete(loopAbort);
        }

        const cancelledReason = loopAbort.signal.aborted ? String(loopAbort.signal.reason ?? "cancelled") : "completed";
        const online = this.onlineCount;
        if (lostAllSeats || (online === 0 && cancelledReason !== "squad-shutdown")) {
          return {
            text: safeJson(
              {
                status: "error",
                error: "all squad seats disconnected during combat_round",
                ticks,
                attacksIssued,
                spellsCast,
                healsCast,
                online,
                healthState: this.healthState,
              },
              this.moduleSecret,
            ),
            isError: true,
          };
        }
        return {
          text: safeJson(
            {
              status: cancelledReason === "squad-shutdown" ? "cancelled" : "completed",
              ticks,
              attacksIssued,
              spellsCast,
              healsCast,
              online,
            },
            this.moduleSecret,
          ),
        };
      }

      if (name === "repop_squad") {
        const selected = this.filterSeats(args);
        const results = await Promise.all(
          selected.map(async (spec) => {
            const c = this.clients.get(spec.character);
            if (!isClientAlive(c)) return { character: spec.character, status: "offline" };
            if (!c.state.self?.dead?.value) return { character: spec.character, status: "alive" };
            if (typeof c.repop !== "function") return { character: spec.character, status: "unsupported" };
            try {
              await withTimeout(c.repop(), this.actionTimeoutMs, `repop(${spec.character})`);
              return { character: spec.character, status: "released" };
            } catch (err) {
              return { character: spec.character, status: "error", detail: errMsg(err, this.moduleSecret) };
            }
          }),
        );
        return { text: safeJson({ results }, this.moduleSecret) };
      }

      if (name === "logout_squad") {
        const summary = await this.logoutAll();
        return {
          text: safeJson(summary, this.moduleSecret),
          ...(summary.incomplete ? { isError: true } : {}),
        };
      }

      return { text: `Unknown tool: ${name}`, isError: true };
    } catch (err) {
      const detail = scrubSecret(err instanceof Error ? (err.stack ?? err.message) : String(err), this.moduleSecret);
      this.log(`[light-squad-mcp] tool ${name} failed: ${errMsg(err, this.moduleSecret)}`);
      return { text: `Tool "${name}" error: ${detail}`, isError: true };
    }
  }

  async logoutAll(permanent = false): Promise<LogoutSummary> {
    if (permanent) this.closedPermanently = true;
    this.intentionalLogout = true;
    this.epoch += 1;
    this.stopHealthMonitor();
    this.cancelActiveLoops();
    if (!this.terminalLossEmitted) {
      this.writeHealthEvent({
        state: "stopped",
        online: 0,
        total: this.seats.length,
        attempts: 0,
        updatedAt: new Date().toISOString(),
      });
    }

    const entries = [...this.clients.values()];
    this.clients.clear();
    if (entries.length === 0) {
      return { total: 0, loggedOut: 0, forcedClosed: 0, incomplete: false };
    }

    let loggedOut = 0;
    let forcedClosed = 0;

    // Put the per-client timeout INSIDE the try/catch/finally scope so `close()` ALWAYS runs
    // even when `logout()` hangs indefinitely.
    await Promise.all(
      entries.map(async (c) => {
        try {
          await withTimeout(c.logout(), this.logoutTimeoutMs, "logout");
          loggedOut += 1;
        } catch {
          forcedClosed += 1;
        } finally {
          safeClose(c);
        }
      }),
    );

    return {
      total: entries.length,
      loggedOut,
      forcedClosed,
      incomplete: forcedClosed > 0,
    };
  }
}

export interface JsonRpcRequest {
  readonly id?: number | string | null;
  readonly method?: string;
  readonly params?: Record<string, unknown>;
}

/** Pure JSON-RPC handler for stdio MCP framing — never rejects or crashes the host process. */
export async function handleJsonRpcRequest(
  manager: LightSquadManager,
  msg: JsonRpcRequest,
): Promise<Record<string, unknown> | null> {
  if (msg.method === "notifications/initialized" || msg.id === undefined) {
    return null;
  }
  const base = { jsonrpc: "2.0", id: msg.id };
  try {
    if (msg.method === "initialize") {
      return {
        ...base,
        result: {
          protocolVersion: "2024-11-05",
          capabilities: { tools: {} },
          serverInfo: { name: "wrathplus-light-squad", version: "2.0.0" },
        },
      };
    }
    if (msg.method === "ping") {
      return { ...base, result: {} };
    }
    if (msg.method === "tools/list") {
      return { ...base, result: { tools: LIGHT_SQUAD_TOOLS } };
    }
    if (msg.method === "tools/call") {
      const p = msg.params ?? {};
      const res = await manager.handleTool(String(p.name ?? ""), (p.arguments as Record<string, unknown>) ?? {});
      return {
        ...base,
        result: {
          content: [{ type: "text", text: res.text }],
          ...(res.isError ? { isError: true } : {}),
        },
      };
    }
    return { ...base, error: { code: -32601, message: `Method not found: ${msg.method}` } };
  } catch (err) {
    return {
      ...base,
      error: { code: -32603, message: err instanceof Error ? err.message : String(err) },
    };
  }
}

export async function loadWrathBenchConnect(wrathbenchDir: string): Promise<LightClientConnectFn> {
  const sdkPath = join(resolve(wrathbenchDir), "wrath-mcp", "sdk", "src", "index.ts");
  if (!existsSync(sdkPath)) {
    throw new Error(`WrathBench SDK not found at ${sdkPath}`);
  }
  const mod = (await import(pathToFileURL(sdkPath).href)) as { connect?: LightClientConnectFn };
  if (typeof mod.connect !== "function") {
    throw new Error(`WrathBench SDK at ${sdkPath} does not export connect()`);
  }
  return mod.connect;
}

export function selectLightSeats(
  evalId: string,
  opts: { exclude?: readonly string[]; only?: readonly string[] } = {},
): LightSeatSpec[] {
  const roster = rosterForEval(evalId);
  const excludeSet = new Set((opts.exclude ?? []).map((s) => s.trim().toLowerCase()).filter(Boolean));
  const onlySet = new Set((opts.only ?? []).map((s) => s.trim().toLowerCase()).filter(Boolean));
  const filtered = roster.filter((m) => {
    const keys = [m.member.toLowerCase(), m.character.toLowerCase(), m.account.toLowerCase()];
    if (onlySet.size > 0 && !keys.some((k) => onlySet.has(k))) return false;
    if (excludeSet.size > 0 && keys.some((k) => excludeSet.has(k))) return false;
    return true;
  });
  return seatSpecsFromParty(filtered);
}

async function runCli(): Promise<void> {
  const { values } = parseArgs({
    args: Bun.argv.slice(2),
    options: {
      eval: { type: "string" },
      exclude: { type: "string" },
      members: { type: "string" },
      "wrathbench-dir": { type: "string" },
      "module-url": { type: "string" },
      "env-file": { type: "string" },
      "health-file": { type: "string" },
    },
    allowPositionals: false,
  });

  const evalId = values.eval ?? ICECROWN_CITADEL_25_EVAL_ID;
  const repoRoot = resolve(import.meta.dir, "..", "..", "..", "..");
  const wrathbenchDir = resolve(values["wrathbench-dir"] ?? process.env.WRATHBENCH_DIR ?? join(repoRoot, "..", "WrathBench"));
  const envFile = values["env-file"] ?? join(wrathbenchDir, ".env");
  const moduleUrl = values["module-url"] ?? process.env.WRATHBENCH_MODULE_URL ?? "http://127.0.0.1:8086";
  const moduleSecret = resolveModuleSecret(process.env, envFile);
  const healthFile = values["health-file"] ?? process.env.WRATHPLUS_LIGHT_SQUAD_HEALTH_FILE;

  const exclude = values.exclude ? values.exclude.split(",").map((s) => s.trim()).filter(Boolean) : undefined;
  const only = values.members ? values.members.split(",").map((s) => s.trim()).filter(Boolean) : undefined;
  const seats = selectLightSeats(evalId, { exclude, only });
  if (seats.length === 0) {
    throw new Error(`no light-client seats selected for ${evalId}`);
  }

  const connectClient = await loadWrathBenchConnect(wrathbenchDir);
  const manager = new LightSquadManager({
    seats,
    moduleUrl,
    moduleSecret,
    connectClient,
    defaultPortal: EVAL_PORTAL_DEFAULTS[evalId],
    ...(healthFile ? { healthFile } : {}),
  });

  // Never let a stray SDK socket error crash all active light-client sessions.
  process.on("unhandledRejection", (reason) => {
    console.error(`[light-squad-mcp] unhandledRejection: ${errMsg(reason, moduleSecret)}`);
  });
  process.on("uncaughtException", (err) => {
    console.error(`[light-squad-mcp] uncaughtException: ${errMsg(err, moduleSecret)}`);
  });

  let shuttingDown = false;
  const shutdown = async () => {
    if (shuttingDown) return;
    shuttingDown = true;
    await manager.logoutAll(true);
    process.exit(0);
  };
  process.on("SIGINT", () => void shutdown());
  process.on("SIGTERM", () => void shutdown());

  const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
  rl.on("line", (line) => {
    const trimmed = line.trim();
    if (!trimmed) return;
    let msg: JsonRpcRequest;
    try {
      msg = JSON.parse(trimmed) as JsonRpcRequest;
    } catch {
      return;
    }
    void handleJsonRpcRequest(manager, msg).then((reply) => {
      if (reply) {
        process.stdout.write(`${JSON.stringify(reply)}\n`);
      }
    });
  });
  rl.on("close", () => void shutdown());
}

if (import.meta.main) {
  runCli().catch((err) => {
    console.error(`[light-squad-mcp] fatal: ${err instanceof Error ? err.message : String(err)}`);
    process.exit(2);
  });
}
