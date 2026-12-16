// Claude eval driver over our WrathPlus MCP server (Claude Agent SDK: uses Claude Code
// subscription login by default, or WRATHPLUS_ANTHROPIC_API_KEY when set).

import { query, type Options, type SDKMessage } from "@anthropic-ai/claude-agent-sdk";
import { claudeAuth, claudeEnv } from "../../env.ts";
import type { DriverContext, DriverProgress, DriverResult, EvalDriver } from "../types.ts";
import {
  abortableSleep,
  asNumber,
  buildEvalMcpEnv,
  createNudgeBackoff,
  EVAL_MCP_TOOLS,
  evalSystemPrompt,
  formatNudge,
} from "./shared.ts";

export { EVAL_MCP_TOOLS };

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

    const mcpEnv = buildEvalMcpEnv(ctx);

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
    const nudgeBackoff = createNudgeBackoff();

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
        // Pause before nudging a new turn if the model returned without finishing; back off when stagnant.
        await abortableSleep(nudgeBackoff.nextDelayMs(ctx.latestScore()), ctx.signal);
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
