// Claude eval driver over our WrathPlus MCP server (Claude Agent SDK: uses Claude Code
// subscription login by default, or WRATHPLUS_ANTHROPIC_API_KEY when set).

import { query, type Options, type SDKMessage } from "@anthropic-ai/claude-agent-sdk";
import { claudeAuth, claudeEnv, tokenFile } from "../../env.ts";
import type { DriverContext, DriverProgress, DriverResult, EvalDriver } from "../types.ts";

/** Clean eval tool surface on our WrathPlus MCP server (no judge/propose tools, no local shell). */
export const EVAL_MCP_TOOLS = [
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
].map((name) => `mcp__wrathplus__${name}`);

function evalSystemPrompt(autoplay: boolean): string {
  return [
    "You are an autonomous agent being evaluated in World of Warcraft (3.3.5a) through the WrathPlus MCP server.",
    "You have NO shell, local filesystem, or web tools — act only through the `mcp__wrathplus__*` tools.",
    "Use `run_snippet` (Lua) for actions and reading game state, `state_summary` and `client_status` for snapshots, `read_events` (with `wait_ms` up to 25000 ms) to wait for `AGENT_WALK_DONE`, `AGENT_COMBAT_DONE`, `AGENT_QUESTS_DONE`, `QUEST_LOG_UPDATE`, etc., and `write_scratchpad` / `edit_scratchpad` to track your plan.",
    autoplay
      ? "Built-in Lua helpers and policies (`Goals.on`, custom Lua modules via `write_file`) are permitted in this eval mode."
      : "Direct-driving eval mode: built-in `Goals.on` autoplay is DISABLED and disallowed. Do NOT set `Goals.on = true`; drive navigation, combat, and questing yourself using `AgentMoveTo`, `AgentInteract`, `AgentNearby`, `Combat`/`Quests` calls, stock WoW Lua APIs, or your own Lua modules.",
    "Keep working continuously toward the objective until it is completed. Never stop to ask the user questions.",
  ].join("\n");
}

function formatNudge(ctx: DriverContext, elapsedMs: number): string {
  const s = ctx.latestScore();
  const remMin = Math.max(0, (ctx.evalDef.maxDurationMs - elapsedMs) / 60_000);
  if (!s) {
    return `Status check: ${remMin.toFixed(1)} min remaining. Continue working toward the objective.`;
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

function asNumber(v: unknown): number {
  return typeof v === "number" && Number.isFinite(v) ? v : 0;
}

export const claudeDriver: EvalDriver = {
  id: "claude",
  label: "Claude (Agent SDK over WrathPlus MCP)",
  async run(ctx: DriverContext): Promise<DriverResult> {
    const started = Date.now();
    ctx.log(`[claude] model=${ctx.model} auth=${claudeAuth()} contract=${ctx.contract ?? "none"}`);

    const abortController = new AbortController();
    const onAbort = () => abortController.abort();
    ctx.signal.addEventListener("abort", onAbort, { once: true });

    let turns = 0;
    let toolCalls = 0;
    let costUsd = 0;
    let inputTokens = 0;
    let outputTokens = 0;
    let cacheReadTokens = 0;
    let sessionId: string | undefined;

    const emit = (): DriverProgress => {
      const progress: DriverProgress = {
        turns,
        toolCalls,
        costUsd: costUsd > 0 ? Math.round(costUsd * 10_000) / 10_000 : 0,
        tokens: { input: inputTokens, output: outputTokens, cacheRead: cacheReadTokens },
      };
      ctx.onProgress(progress);
      return progress;
    };

    const mcpEnv: Record<string, string> = {
      WRATHPLUS_AGENT_URL: ctx.url,
      WRATHPLUS_AGENT_TOKEN_FILE: tokenFile(ctx.token),
      WRATHPLUS_SCORECARD_SECONDS: "0",
      WRATHPLUS_MCP_LONG_POLL: "1",
      WRATHPLUS_MCP_STATE_DIR: ctx.mcpStateDir,
      WRATHPLUS_SESSION_DIR: ctx.sessionDir,
      WRATHPLUS_SESSION_FRESH: "1",
      ...(ctx.contract ? { WOW_AGENT_CONTRACT: ctx.contract } : {}),
    };

    const baseOptions: Options = {
      model: ctx.model,
      ...(ctx.effort ? { effort: ctx.effort } : {}),
      systemPrompt: evalSystemPrompt(ctx.autoplay),
      tools: [],
      allowedTools: EVAL_MCP_TOOLS,
      permissionMode: "dontAsk",
      persistSession: true,
      settingSources: [],
      abortController,
      env: claudeEnv(),
      mcpServers: {
        wrathplus: {
          command: "bun",
          args: ["run", ctx.mcpEntry],
          env: mcpEnv,
        },
      },
      stderr: (data: string) => {
        const line = data.trim();
        if (line) ctx.log(`[mcp] ${line}`);
      },
    };

    let segment = 0;
    let endReason = "completed";
    let errorMsg: string | undefined;

    try {
      while (!ctx.signal.aborted) {
        if (ctx.maxTurns && turns >= ctx.maxTurns) {
          endReason = "max-turns";
          break;
        }
        const prompt = segment === 0 ? ctx.evalDef.prompt : formatNudge(ctx, Date.now() - started);
        segment++;
        const remainingTurns = ctx.maxTurns ? Math.max(1, ctx.maxTurns - turns) : undefined;
        const options: Options = {
          ...baseOptions,
          ...(sessionId ? { resume: sessionId } : {}),
          ...(remainingTurns ? { maxTurns: remainingTurns } : {}),
        };

        let segmentCost = 0;
        const stream = query({ prompt, options });
        for await (const msg of stream as AsyncIterable<SDKMessage>) {
          if (ctx.signal.aborted) break;
          const m = msg as Record<string, unknown>;
          if (typeof m.session_id === "string" && !sessionId) sessionId = m.session_id;

          if (m.type === "assistant") {
            turns++;
            const message = m.message as { content?: unknown[]; usage?: Record<string, unknown> } | undefined;
            if (Array.isArray(message?.content)) {
              for (const block of message.content) {
                const b = block as { type?: string; name?: string; text?: string };
                if (b.type === "tool_use") {
                  toolCalls++;
                  ctx.log(`[claude] turn ${turns} -> ${b.name ?? "tool"}`);
                } else if (b.type === "text" && b.text?.trim()) {
                  const preview = b.text.trim().replace(/\s+/g, " ").slice(0, 180);
                  ctx.log(`[claude] ${preview}`);
                }
              }
            }
            if (message?.usage) {
              inputTokens += asNumber(message.usage.input_tokens);
              outputTokens += asNumber(message.usage.output_tokens);
              cacheReadTokens += asNumber(message.usage.cache_read_input_tokens);
            }
            emit();
          } else if (m.type === "result") {
            const total = asNumber(m.total_cost_usd);
            if (total > segmentCost) {
              costUsd += total - segmentCost;
              segmentCost = total;
            }
            emit();
            if (m.subtype === "error_max_turns") {
              endReason = "max-turns";
              break;
            }
            if (m.is_error) {
              const errs = Array.isArray(m.errors) ? m.errors.join("; ") : undefined;
              errorMsg = typeof m.result === "string" && m.result
                ? m.result
                : errs || (typeof m.subtype === "string" ? m.subtype : "claude agent error");
              endReason = "driver-error";
              break;
            }
          }
        }

        if (errorMsg || endReason === "max-turns" || ctx.signal.aborted) break;
        if (ctx.latestScore()?.passed) {
          endReason = "goal-complete";
          break;
        }
        // Small pause before nudging a new turn if the model returned without finishing.
        await Bun.sleep(2_000);
      }
    } catch (err) {
      if (!ctx.signal.aborted) {
        errorMsg = err instanceof Error ? err.message : String(err);
        endReason = "driver-error";
      }
    } finally {
      ctx.signal.removeEventListener("abort", onAbort);
    }

    const final = emit();
    return { ...final, endReason, ...(errorMsg ? { error: errorMsg } : {}) };
  },
};
