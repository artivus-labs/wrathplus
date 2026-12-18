#!/usr/bin/env bun
// Hardened stdio MCP server bridging an agent driver to WrathBench's `@wrathbench/sdk`
// (`mod-agent` HTTP/WS API) so unselected raid/party seats can run as lightweight clients
// alongside WrathPlus 3D clients in hybrid multi-agent evals.

import { randomBytes } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { resolve, join } from "node:path";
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

export interface LightSeatSpec {
  readonly member: string;
  readonly character: string;
  readonly account: string;
  readonly role: string;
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

export interface LightClientState {
  readonly self: {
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
  group?(): { readonly members?: readonly unknown[] } | undefined;
  spells?(): readonly unknown[];
}

export interface LightClient {
  readonly state: LightClientState;
  readonly events?: { readonly closed?: boolean };
  createSession(req: { character: string }): Promise<{ guid?: string | bigint }>;
  moveTo(target: Point3, opts?: { timeout?: number }): Promise<{ status: string }>;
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
    className: m.className,
  }));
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

function withTimeout<T>(promise: Promise<T>, ms: number, label: string): Promise<T> {
  if (!(ms > 0)) return promise;
  return new Promise<T>((resolvePromise, rejectPromise) => {
    const timer = setTimeout(() => rejectPromise(new Error(`${label} timed out after ${ms}ms`)), ms);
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
  if (c.events?.closed === true) return false;
  return true;
}

function isLiveSocket(c: LightClient): boolean {
  return c.events?.closed !== true;
}

function errMsg(err: unknown, secret: string): string {
  const raw = err instanceof Error ? err.message : String(err);
  return scrubSecret(raw, secret);
}

export interface LightSquadManagerOptions {
  readonly seats: readonly LightSeatSpec[];
  readonly moduleUrl: string;
  readonly moduleSecret: string;
  readonly connectClient: LightClientConnectFn;
  readonly defaultPortal?: EvalPortalDefaults;
  readonly loginTimeoutMs?: number;
  readonly moveTimeoutMs?: number;
  readonly codeTimeoutMs?: number;
  readonly logoutTimeoutMs?: number;
  readonly log?: (line: string) => void;
}

export interface ToolResult {
  readonly text: string;
  readonly isError?: boolean;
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
        announce: { type: "string", description: "Optional raid chat announcement." },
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
      },
    },
  },
  {
    name: "run_squad_code",
    description:
      "Execute an async JS snippet with `clients` (Map<string, WrathClient>), `squad` (WrathClient[]), `unitsOf(client)` (UnitView[]), `raidChat(msg)`, and `sleep(ms)` in scope. " +
      "IMPORTANT: `client.state.nearby` is a Map (not a function); use `unitsOf(client)` or `client.state.units()` to list nearby players/enemies, `client.state.group()` for raid roster, `client.state.chat` for chat.",
    inputSchema: {
      type: "object",
      properties: {
        code: { type: "string" },
        timeoutMs: { type: "number", description: "Execution timeout in ms (default 45000, max 120000)." },
      },
      required: ["code"],
    },
  },
  {
    name: "logout_squad",
    description: "Log out all online light-client squad characters cleanly.",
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
  private readonly codeTimeoutMs: number;
  private readonly logoutTimeoutMs: number;
  private readonly log: (line: string) => void;
  private readonly clients = new Map<string, LightClient>();

  constructor(opts: LightSquadManagerOptions) {
    this.seats = opts.seats;
    this.moduleUrl = opts.moduleUrl;
    this.moduleSecret = opts.moduleSecret;
    this.connectClient = opts.connectClient;
    this.defaultPortal = opts.defaultPortal;
    this.loginTimeoutMs = opts.loginTimeoutMs ?? 25_000;
    this.moveTimeoutMs = opts.moveTimeoutMs ?? 30_000;
    this.codeTimeoutMs = opts.codeTimeoutMs ?? 45_000;
    this.logoutTimeoutMs = opts.logoutTimeoutMs ?? 5_000;
    this.log = opts.log ?? ((line) => console.error(line));
  }

  get onlineCount(): number {
    let n = 0;
    for (const c of this.clients.values()) {
      if (isClientAlive(c)) n += 1;
    }
    return n;
  }

  private getLeadClient(): LightClient | undefined {
    for (const seat of this.seats) {
      const c = this.clients.get(seat.character);
      if (isClientAlive(c)) return c;
    }
    for (const c of this.clients.values()) {
      if (isClientAlive(c)) return c;
    }
    return undefined;
  }

  private async ensureLoggedIn(spec: LightSeatSpec): Promise<{ character: string; ok: boolean; detail: string }> {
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
      try {
        existing.close();
      } catch {
        // Ignore close errors on stale socket.
      }
      this.clients.delete(spec.character);
    }

    const token = randomBytes(20).toString("hex");
    let client: LightClient | undefined;
    try {
      client = await withTimeout(
        this.connectClient({
          baseUrl: this.moduleUrl,
          token,
          secret: this.moduleSecret,
          account: spec.account,
        }),
        this.loginTimeoutMs,
        `connect(${spec.character})`,
      );
      const res = await withTimeout(
        client.createSession({ character: spec.character }),
        this.loginTimeoutMs,
        `createSession(${spec.character})`,
      );
      this.clients.set(spec.character, client);
      const pos = client.state.self?.position?.value;
      const map = mapOf(client) ?? "?";
      return {
        character: spec.character,
        ok: true,
        detail: `online guid=${res.guid ?? "?"} map=${map} (${pos ? `${round1(pos.x)}, ${round1(pos.y)}, ${round1(pos.z)}` : "pending"})`,
      };
    } catch (err) {
      if (client) {
        try {
          client.close();
        } catch {
          // Best-effort cleanup.
        }
      }
      return { character: spec.character, ok: false, detail: errMsg(err, this.moduleSecret) };
    }
  }

  private summarizeSeat(spec: LightSeatSpec): Record<string, unknown> {
    try {
      const c = this.clients.get(spec.character);
      if (!isClientAlive(c)) {
        return { character: spec.character, role: spec.role, online: false };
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

  private async sendRaidChat(message: string): Promise<boolean> {
    const lead = this.getLeadClient();
    if (!lead || !message.trim()) return false;
    try {
      await lead.raw("CMSG_MESSAGECHAT", [{ u32: 3 }, { u32: 7 }, { cstring: message }]);
      return true;
    } catch {
      return false;
    }
  }

  async handleTool(name: string, args: Record<string, unknown> = {}): Promise<ToolResult> {
    try {
      if (name === "login_squad") {
        const seats = await Promise.all(this.seats.map((s) => this.ensureLoggedIn(s)));
        const okCount = seats.filter((r) => r.ok).length;
        return { text: safeJson({ okCount, total: seats.length, seats }, this.moduleSecret) };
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
        const portal: Point3 | undefined =
          typeof args.x === "number" && typeof args.y === "number" && typeof args.z === "number"
            ? { x: args.x, y: args.y, z: args.z }
            : this.defaultPortal?.portal;
        if (!portal) {
          return { text: "enter_instance_all requires {x, y, z} when no default eval portal is configured", isError: true };
        }
        const targetMap = typeof args.targetMap === "number" ? args.targetMap : this.defaultPortal?.instanceMap;
        const label = this.defaultPortal?.label ?? `map ${targetMap ?? "instance"}`;
        const announce =
          typeof args.announce === "string"
            ? args.announce
            : `${this.seats.length}-member WrathBench light-client squad online! Entering ${label} now!`;
        await this.sendRaidChat(announce);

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
        let dest: Point3 | undefined =
          typeof args.x === "number" && typeof args.y === "number" && typeof args.z === "number"
            ? { x: args.x, y: args.y, z: args.z }
            : undefined;
        let resolvedMap: number | undefined = typeof args.map === "number" ? args.map : undefined;
        let targetName: string | undefined;

        if (!dest && typeof args.player === "string" && args.player.trim()) {
          const wanted = args.player.trim().toLowerCase();
          for (const c of this.clients.values()) {
            if (!isClientAlive(c)) continue;
            const match = unitsOf(c).find((u) => u.name?.toLowerCase() === wanted && typeof u.x === "number" && typeof u.y === "number" && typeof u.z === "number");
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
          return { text: "rally_to requires either `player` or `{x, y, z}` coordinates.", isError: true };
        }
        const filterMap = resolvedMap ?? this.defaultPortal?.instanceMap;
        const results = await Promise.all(
          this.seats.map(async (spec) => {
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

      if (name === "run_squad_code") {
        const code = String(args.code ?? "");
        const requestedTimeout = Number(args.timeoutMs ?? this.codeTimeoutMs);
        const timeoutMs = Number.isFinite(requestedTimeout) && requestedTimeout > 0 ? Math.min(120_000, requestedTimeout) : this.codeTimeoutMs;
        const AsyncFn = Object.getPrototypeOf(async function () {}).constructor as new (...a: string[]) => (
          clients: Map<string, LightClient>,
          squad: LightClient[],
          sleep: (ms: number) => Promise<void>,
          unitsHelper: (c: LightClient) => LightUnitView[],
          raidChat: (msg: string) => Promise<boolean>,
        ) => Promise<unknown>;
        const fn = new AsyncFn("clients", "squad", "sleep", "unitsOf", "raidChat", code);
        const liveSquad = [...this.clients.values()].filter(isClientAlive);
        const out = await withTimeout(
          fn(this.clients, liveSquad, (ms) => Bun.sleep(ms), unitsOf, (msg) => this.sendRaidChat(msg)),
          timeoutMs,
          "run_squad_code",
        );
        return { text: typeof out === "string" ? scrubSecret(out, this.moduleSecret) : safeJson(out ?? { ok: true }, this.moduleSecret) };
      }

      if (name === "logout_squad") {
        const count = await this.logoutAll();
        return { text: `Logged out ${count} squad character(s) cleanly.` };
      }

      return { text: `Unknown tool: ${name}`, isError: true };
    } catch (err) {
      const detail = scrubSecret(err instanceof Error ? (err.stack ?? err.message) : String(err), this.moduleSecret);
      this.log(`[light-squad-mcp] tool ${name} failed: ${errMsg(err, this.moduleSecret)}`);
      return { text: `Tool "${name}" error: ${detail}`, isError: true };
    }
  }

  async logoutAll(): Promise<number> {
    const entries = [...this.clients.values()];
    this.clients.clear();
    if (entries.length === 0) return 0;
    await withTimeout(
      Promise.allSettled(
        entries.map(async (c) => {
          try {
            await c.logout();
          } catch {
            // Best-effort logout.
          } finally {
            try {
              c.close();
            } catch {
              // Ignore close errors.
            }
          }
        }),
      ),
      this.logoutTimeoutMs,
      "logoutAll",
    ).catch(() => undefined);
    return entries.length;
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
          serverInfo: { name: "wrathplus-light-squad", version: "1.0.0" },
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
    },
    allowPositionals: false,
  });

  const evalId = values.eval ?? ICECROWN_CITADEL_25_EVAL_ID;
  const repoRoot = resolve(import.meta.dir, "..", "..", "..", "..");
  const wrathbenchDir = resolve(values["wrathbench-dir"] ?? process.env.WRATHBENCH_DIR ?? join(repoRoot, "..", "WrathBench"));
  const envFile = values["env-file"] ?? join(wrathbenchDir, ".env");
  const moduleUrl = values["module-url"] ?? process.env.WRATHBENCH_MODULE_URL ?? "http://127.0.0.1:8086";
  const moduleSecret = resolveModuleSecret(process.env, envFile);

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
    await manager.logoutAll();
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
