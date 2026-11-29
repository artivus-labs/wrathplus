// state_summary, PR 1's shape (docs/WRATH-MCP-PARITY.md): wrath-mcp's top-level keys
// {sessionLive, self, xp, money, questLog, eventCount, lastSeq, observation, move}, built from
// /status, one Lua read and the event log's cursor. `self` holds our status fields, not the SDK's
// {value, seq, ts} cells, and `observation` and `move` are partial.

import type { AgentClient } from "./client.ts";

/** The Lua read: XP, money, the quest log, recent things heard and the walk in progress. */
export const SUMMARY_LUA = `local xp = { value = UnitXP("player"), nextLevel = UnitXPMax("player"), rested = GetXPExhaustion() }
local quests = {}
for i = 1, GetNumQuestLogEntries() do
  local title, level, _, _, header, _, complete, _, id = GetQuestLogTitle(i)
  if not header then
    quests[#quests + 1] = { slot = i, questId = id, title = title, level = level, complete = complete == 1, failed = complete == -1 }
  end
end
local recent = (Agent and Agent.digest) and Agent.digest(10) or {}
local walk = AgentWalk and AgentWalk() or nil
local move = nil
if walk and walk.status ~= "idle" then move = { status = walk.status, note = walk.note } end
return { xp = xp, money = GetMoney(), questLog = quests, recent = recent, move = move }`;

export const STATE_SUMMARY_DESCRIPTION = `A summary of the character's state: who and where, level, XP, money, quest log and recent chat.
JSON {sessionLive, self, xp, money, questLog, eventCount, lastSeq, observation, move}: sessionLive is whether the character is in the world; self is client_status's player (name, level, class, health, power, zone, position, target...); xp {value, nextLevel, rested}; money in copper; questLog [{slot, questId, title, level, complete, failed}]; eventCount and lastSeq count the client's UI events (lastSeq is the newest's seq: read_events since it); observation {connected, recent} (recent: the last chat, errors and agent notes, oldest first); move the walk in progress ({status, note}) or null. Out of the world only sessionLive and self (null) are known.`;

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
  return {
    sessionLive: live,
    self: player,
    xp: read.xp ?? null,
    money: read.money ?? null,
    questLog: list(read.questLog),
    eventCount: lastSeq,
    lastSeq,
    observation: { connected: true, recent: list(read.recent), ...(why ? { error: why } : {}) },
    move: read.move ?? null,
  };
}
