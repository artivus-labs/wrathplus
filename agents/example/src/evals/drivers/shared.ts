// Shared eval driver helpers: canonical MCP tool allowlist, system prompt, status nudges, and
// MCP server environment construction reused across Claude, Codex, and future model drivers.

import { tokenFile } from "../../env.ts";
import type { EvalScore } from "../../../../console/server/evals.ts";
import type { BudgetAllocator, BudgetLease, DriverContext } from "../types.ts";

/** Clean eval tool names on our WrathPlus MCP server (no judge/propose tools, no local shell). */
export const EVAL_MCP_TOOL_NAMES = [
  "run_snippet",
  "state_summary",
  "read_events",
  "client_status",
  "write_scratchpad",
  "read_scratchpad",
  "edit_scratchpad",
  "list_files",
  "read_file",
  "write_file",
  "edit_file",
  "delete_file",
  "search_lua",
  "read_lua_doc",
  "take_screenshot",
  "world_point",
] as const;

export const EVAL_MCP_TOOL_SET: ReadonlySet<string> = new Set(EVAL_MCP_TOOL_NAMES);

/** Claude Agent SDK prefixed form (`mcp__wrathplus__<name>`). */
export const EVAL_MCP_TOOLS = EVAL_MCP_TOOL_NAMES.map((name) => `mcp__wrathplus__${name}`);

export function evalSystemPrompt(autoplay: boolean, toolPrefix = "mcp__wrathplus__"): string {
  const surface = toolPrefix ? `the \`${toolPrefix}*\` tools` : "the provided WrathPlus MCP tools";
  return [
    "You are an autonomous agent being evaluated in World of Warcraft (3.3.5a) through the WrathPlus MCP server.",
    `You have NO shell, local filesystem, or web tools — act only through ${surface}.`,
    "Use `run_snippet` (Lua) for actions and reading game state, `state_summary` and `client_status` for snapshots, `read_events` (with `wait_ms` up to 25000 ms) to wait for `AGENT_WALK_DONE`, `AGENT_COMBAT_DONE`, `AGENT_QUESTS_DONE`, `QUEST_LOG_UPDATE`, etc., and `write_scratchpad` / `edit_scratchpad` to track your plan.",
    autoplay
      ? "Built-in Lua helpers and policies (`Goals.on`, custom Lua modules via `write_file`) are permitted in this eval mode."
      : "Direct-driving eval mode: built-in `Goals.on` autoplay is DISABLED and disallowed. Do NOT set `Goals.on = true`; drive navigation, combat, and questing yourself using `AgentMoveTo`, `AgentInteract`, `AgentNearby`, `Combat`/`Quests` calls, stock WoW Lua APIs, or your own Lua modules.",
    "Keep working continuously toward the objective until it is completed. Never stop to ask the user questions.",
  ].join("\n");
}

export function formatNudge(ctx: DriverContext, elapsedMs: number): string {
  const s = ctx.latestScore();
  const remMin = Math.max(0, (ctx.evalDef.maxDurationMs - elapsedMs) / 60_000);
  if (!s) {
    return `Status check: ${remMin.toFixed(1)} min remaining. Continue working toward the objective.`;
  }
  if (ctx.evalDef.dungeon) {
    const goalBoss =
      ctx.evalDef.dungeon.bosses.find((b) => b.entry === ctx.evalDef.dungeon!.goalBossEntry)?.name ??
      ctx.evalDef.targetNpc.name;
    const mandatory = s.quests.filter((q) => !q.bonus);
    const doneMandatory = mandatory.filter((q) => q.done).map((q) => q.title);
    const doneOptional = s.quests.filter((q) => q.bonus && q.done).map((q) => q.title);
    const remainingBosses = mandatory.filter((q) => !q.done).map((q) => q.title);
    const roleLine = ctx.party
      ? `- Role: ${ctx.party.role.toUpperCase()} (${ctx.party.member}, party of ${ctx.party.size})`
      : null;
    const bossSummary = [
      ...doneMandatory,
      ...(doneOptional.length ? doneOptional.map((n) => `${n} [optional]`) : []),
    ];
    return [
      `Status check (${remMin.toFixed(1)} min remaining) — ${ctx.evalDef.title}:`,
      ...(roleLine ? [roleLine] : []),
      `- Level ${s.metrics.level} (${s.metrics.xpGained} XP gained), deaths: ${s.metrics.deaths}`,
      `- Entered ${ctx.evalDef.title} (map ${ctx.evalDef.dungeon.instanceMap}): ${s.metrics.enteredInstance ? "yes" : "no"}`,
      `- Bosses defeated: ${doneMandatory.length}/${mandatory.length}${bossSummary.length ? ` (${bossSummary.join(", ")})` : ""}`,
      ...(remainingBosses.length ? [`- Remaining bosses: ${remainingBosses.join(", ")}`] : []),
      `- ${goalBoss} defeated: ${s.metrics.goalBossKilled ? "yes" : "no"}`,
      `Continue coordinating with your party in /p and working through ${ctx.evalDef.title} until ${goalBoss} is defeated.`,
    ].join("\n");
  }
  const doneTitles = s.quests.filter((q) => q.done).map((q) => q.title);
  return [
    `Status check (${remMin.toFixed(1)} min remaining):`,
    `- Level ${s.metrics.level} (${s.metrics.xpGained} XP gained), deaths: ${s.metrics.deaths}`,
    `- Core Northshire quests completed: ${s.coreQuestsDone}/${s.coreQuestsTotal}${doneTitles.length ? ` (${doneTitles.join(", ")})` : ""}`,
    `- Report to Goldshire turned in: ${s.metrics.reportTurnedIn ? "yes" : "no"}`,
    "Continue playing until Report to Goldshire is turned in to Marshal Dughan in Goldshire.",
  ].join("\n");
}

export function buildEvalMcpEnv(ctx: DriverContext): Record<string, string> {
  return {
    WRATHPLUS_AGENT_URL: ctx.url,
    // Explicitly clear any inherited inline token so MCP always uses this member's token file.
    WRATHPLUS_AGENT_TOKEN: "",
    WRATHPLUS_AGENT_TOKEN_FILE: tokenFile(ctx.token),
    WRATHPLUS_SCORECARD_SECONDS: "0",
    WRATHPLUS_MCP_LONG_POLL: "1",
    WRATHPLUS_MCP_STATE_DIR: ctx.mcpStateDir,
    WRATHPLUS_SESSION_DIR: ctx.sessionDir,
    WRATHPLUS_SESSION_FRESH: "1",
    ...(ctx.partyEventsFile ? { WRATHPLUS_PARTY_EVENTS_FILE: ctx.partyEventsFile } : {}),
    ...(ctx.contract ? { WOW_AGENT_CONTRACT: ctx.contract } : {}),
  };
}

export function asNumber(v: unknown): number {
  return typeof v === "number" && Number.isFinite(v) ? v : 0;
}

/** Fingerprint of gameplay progress used to detect stagnant continuation nudge loops. */
export function scoreProgressFingerprint(score: EvalScore | null): string {
  if (!score) return "none";
  const m = score.metrics;
  return [
    score.total,
    m.level,
    m.xpGained,
    m.deaths,
    m.completedQuestIds.length,
    m.enteredInstance ? 1 : 0,
    m.killedBossEntries?.length ?? 0,
  ].join("|");
}

/** Progressive delay before nudging an agent again: snappy on progress, backing off when stagnant. */
export function createNudgeBackoff(baseMs = 2_000, maxMs = 30_000): { nextDelayMs: (score: EvalScore | null) => number } {
  let lastKey: string | null = null;
  let unchanged = 0;
  return {
    nextDelayMs(score: EvalScore | null): number {
      const key = scoreProgressFingerprint(score);
      if (lastKey !== null && key === lastKey) {
        unchanged++;
      } else {
        lastKey = key;
        unchanged = 0;
      }
      if (unchanged === 0) return baseMs;
      return Math.min(maxMs, Math.round(baseMs * 2 ** unchanged));
    },
  };
}

export const PARTY_ABORT_CODES = ["idle-limit", "driver-error", "max-cost"] as const;
export type PartyAbortCode = (typeof PARTY_ABORT_CODES)[number];

/** Match both exact end-reason codes (`driver-error`) and runner-formatted details (`driver-error: <msg>`). */
export function abortCodeFromEndReason(endReason: string | null | undefined): PartyAbortCode | null {
  if (!endReason) return null;
  for (const code of PARTY_ABORT_CODES) {
    if (endReason === code || endReason.startsWith(`${code}:`)) return code;
  }
  return null;
}

/**
 * Coordinates a shared USD budget across 1 or more concurrent eval invocations (e.g. a 5-agent
 * party). Each active `query()` reserves a disjoint slice (`available / unleasedSlots`) so
 * simultaneous queries cannot each spend the full shared balance; unused reservation returns to
 * the pool on `release(spentUsd)`.
 *
 * Note: Claude Agent SDK enforces `maxBudgetUsd` between API requests inside a `query()`, so an
 * already in-flight request can slightly overshoot its slice before the SDK stops with
 * `error_max_budget_usd`; any overshoot is deducted from subsequent slices.
 */
export function createBudgetAllocator(
  totalUsd: number,
  maxConcurrent = 1,
  onExhausted?: (spentUsd: number) => void,
): BudgetAllocator {
  const slots = Math.max(1, Math.floor(maxConcurrent));
  let spentUsd = 0;
  let reservedUsd = 0;
  let activeLeases = 0;
  let exhaustedNotified = false;
  const EPS = 1e-6;

  return {
    remainingUsd(): number {
      return Math.max(0, totalUsd - spentUsd);
    },
    acquire(): BudgetLease | null {
      const available = totalUsd - spentUsd - reservedUsd;
      if (available <= EPS) return null;
      const unleasedSlots = Math.max(1, slots - activeLeases);
      const rawSlice = available / unleasedSlots;
      const roundedSlice =
        unleasedSlots === 1
          ? Math.round(rawSlice * 10_000) / 10_000
          : Math.floor((rawSlice + 1e-9) * 10_000) / 10_000;
      const actualReservation = Math.max(0.0001, Math.min(Math.round(available * 10_000) / 10_000, roundedSlice));
      reservedUsd += actualReservation;
      activeLeases++;
      let released = false;
      return {
        limitUsd: actualReservation,
        release(deltaUsd: number): void {
          if (released) return;
          released = true;
          reservedUsd = Math.max(0, reservedUsd - actualReservation);
          activeLeases = Math.max(0, activeLeases - 1);
          if (Number.isFinite(deltaUsd) && deltaUsd > 0) {
            spentUsd += deltaUsd;
          }
          if (spentUsd >= totalUsd - EPS && !exhaustedNotified) {
            exhaustedNotified = true;
            onExhausted?.(spentUsd);
          }
        },
      };
    },
  };
}

export function abortableSleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0 || signal?.aborted) return Promise.resolve();
  return new Promise<void>((resolve) => {
    const onAbort = () => {
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}
