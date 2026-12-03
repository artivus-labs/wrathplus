// state_summary, PR 1's shape (docs/WRATH-MCP-PARITY.md): wrath-mcp's top-level keys
// {sessionLive, self, xp, money, questLog, eventCount, lastSeq, observation, move}, and our gear,
// built from /status, one Lua read and the event log's cursor. `self` holds our status fields,
// not the SDK's {value, seq, ts} cells, and `observation` and `move` are partial.

import { readFileSync } from "node:fs";
import type { AgentClient } from "./client.ts";
import { asGear, gearLine } from "./gear.ts";

/** The Lua read (`state_summary.lua`, which crates/wrathplus-agent's state_summary_tests run
 *  against the client's real quest-log bindings): XP, money, the whole quest log, recent things
 *  heard, worn gear's wear and the walk in progress. */
export const SUMMARY_LUA = readFileSync(new URL("./state_summary.lua", import.meta.url), "utf8");

export const STATE_SUMMARY_DESCRIPTION = `A summary of the character's state: who and where, level, XP, money, quest log and recent chat.
JSON {sessionLive, self, xp, money, gear, questLog, eventCount, lastSeq, observation, move}: sessionLive is whether the character is in the world; self is client_status's player (name, level, class, health, power, zone, position, target...); xp {value, nextLevel, rested}; money in copper; gear {broken, low, worst, line} (Upkeep.durability(): worn items at 0 durability, items under 20%, the lowest few as {slot, name, cur, max}; line a one-line summary, null when nothing is worn down) or null; questLog [{slot, questId, title, level, complete, failed}], every quest in the log, those under a collapsed header too (slot is its row); eventCount and lastSeq count the client's UI events (lastSeq is the newest's seq: read_events since it); observation {connected, recent} (recent: the last chat, errors and agent notes, oldest first); move the walk in progress ({status, note}) or null. Out of the world only sessionLive and self (null) are known.`;

/** A Lua array: an empty Lua table comes back as an object. */
const list = (value: unknown): unknown[] => (Array.isArray(value) ? value : []);

type Port = Pick<AgentClient, "status" | "lua" | "events">;

export async function stateSummary(port: Port): Promise<Record<string, unknown>> {
  const status = (await port.status()) as { in_world?: boolean; ui_ready?: boolean; player?: unknown };
  const player = status.player ?? null;
  const live = status.in_world === true && player !== null;
  const cursor = (await port.events({ limit: 1 })) as { next?: unknown };
  const lastSeq = typeof cursor.next === "number" ? Math.max(0, cursor.next - 1) : null;
  let read: Record<string, unknown> = {};
  let why: string | undefined;
  if (live) {
    const answer = (await port.lua(SUMMARY_LUA)) as { ok?: boolean; values?: unknown[]; error?: string };
    if (answer?.ok && answer.values?.[0] && typeof answer.values[0] === "object") read = answer.values[0] as Record<string, unknown>;
    else why = answer?.error ?? "the Lua read returned nothing";
  }
  const gear = asGear(read.gear);
  return {
    sessionLive: live,
    self: player,
    xp: read.xp ?? null,
    money: read.money ?? null,
    gear: gear ? { ...gear, line: gearLine(gear, typeof read.money === "number" ? read.money : null) } : null,
    questLog: list(read.questLog),
    eventCount: lastSeq,
    lastSeq,
    observation: { connected: true, recent: list(read.recent), ...(why ? { error: why } : {}) },
    move: read.move ?? null,
  };
}
