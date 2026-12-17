// Claude eval driver over our WrathPlus MCP server (Claude Agent SDK: uses Claude Code
// subscription login by default, or WRATHPLUS_ANTHROPIC_API_KEY when set).

import { query, type Options, type SDKMessage } from "@anthropic-ai/claude-agent-sdk";
import { claudeAuth, claudeEnv } from "../../env.ts";
import type { BudgetLease, DriverContext, DriverProgress, DriverResult, EvalDriver } from "../types.ts";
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

export type ClaudeQueryFn = (params: { prompt: string; options?: Options }) => AsyncIterable<SDKMessage>;

interface TokenTotals {
  input: number;
  output: number;
  cacheRead: number;
  cacheCreation: number;
}

const ZERO_TOKENS: TokenTotals = { input: 0, output: 0, cacheRead: 0, cacheCreation: 0 };

function sumTokens(t: TokenTotals): number {
  return t.input + t.output + t.cacheRead + t.cacheCreation;
}

function modelUsageTokens(raw: unknown): TokenTotals | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const totals: TokenTotals = { input: 0, output: 0, cacheRead: 0, cacheCreation: 0 };
  let sawEntry = false;
  for (const entry of Object.values(raw as Record<string, unknown>)) {
    if (!entry || typeof entry !== "object") continue;
    const u = entry as Record<string, unknown>;
    totals.input += asNumber(u.inputTokens);
    totals.output += asNumber(u.outputTokens);
    totals.cacheRead += asNumber(u.cacheReadInputTokens);
    totals.cacheCreation += asNumber(u.cacheCreationInputTokens);
    sawEntry = true;
  }
  return sawEntry && sumTokens(totals) > 0 ? totals : null;
}

function resultUsageTokens(raw: unknown): TokenTotals {
  if (!raw || typeof raw !== "object") return { ...ZERO_TOKENS };
  const u = raw as Record<string, unknown>;
  return {
    input: asNumber(u.input_tokens),
    output: asNumber(u.output_tokens),
    cacheRead: asNumber(u.cache_read_input_tokens),
    cacheCreation: asNumber(u.cache_creation_input_tokens),
  };
}

function maxTokens(a: TokenTotals, b: TokenTotals): TokenTotals {
  return {
    input: Math.max(a.input, b.input),
    output: Math.max(a.output, b.output),
    cacheRead: Math.max(a.cacheRead, b.cacheRead),
    cacheCreation: Math.max(a.cacheCreation, b.cacheCreation),
  };
}

/**
 * Only treat a resumed query's `total_cost_usd` as carrying forward the prior session baseline
 * when `modelUsage` token counters explicitly include BOTH the prior verified session totals AND
 * this invocation's observed tokens. Never infer carry-forward from cost magnitude alone.
 */
function hasVerifiedCarryForward(
  priorTokens: TokenTotals | null,
  queryTokens: TokenTotals,
  reportedModelTokens: TokenTotals | null,
): boolean {
  if (!priorTokens || !reportedModelTokens) return false;
  if (sumTokens(priorTokens) <= 0 || sumTokens(queryTokens) <= 0) return false;
  return (
    reportedModelTokens.input >= priorTokens.input + queryTokens.input &&
    reportedModelTokens.output >= priorTokens.output + queryTokens.output &&
    reportedModelTokens.cacheRead >= priorTokens.cacheRead + queryTokens.cacheRead &&
    reportedModelTokens.cacheCreation >= priorTokens.cacheCreation + queryTokens.cacheCreation
  );
}

export interface ClaudeDriverOptions {
  /** Override SDK `query` function (testing). */
  queryFn?: ClaudeQueryFn;
  /** Override continuation nudge backoff base/max ms (testing). */
  nudgeBaseMs?: number;
  nudgeMaxMs?: number;
}

export function createClaudeDriver(driverOpts: ClaudeDriverOptions = {}): EvalDriver {
  const runQuery: ClaudeQueryFn = driverOpts.queryFn ?? ((p) => query(p));
  return {
    id: "claude",
    label: "Claude (Agent SDK over WrathPlus MCP)",
    supportsCostBudget: true,
    async run(ctx: DriverContext): Promise<DriverResult> {
      const started = Date.now();
      ctx.log(`[claude] model=${ctx.model} auth=${claudeAuth()} contract=${ctx.contract ?? "none"}`);

      const abortController = new AbortController();
      const onAbort = () => abortController.abort();
      ctx.signal.addEventListener("abort", onAbort, { once: true });

      let turns = 0;
      let toolCalls = 0;
      let costUsd = 0;
      // Verified prior session baseline (only populated when `modelUsage` token counters are
      // present, so resumed queries without a verified baseline fail closed on budget accounting).
      let verifiedSessionCost = 0;
      let verifiedSessionTokens: TokenTotals | null = null;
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
      const nudgeBackoff = createNudgeBackoff(
        driverOpts.nudgeBaseMs ?? 2_000,
        driverOpts.nudgeMaxMs ?? 30_000,
      );

      try {
        while (!ctx.signal.aborted) {
          if (ctx.maxTurns && turns >= ctx.maxTurns) {
            endReason = "max-turns";
            break;
          }
          let lease: BudgetLease | null = null;
          if (ctx.budget) {
            lease = ctx.budget.acquire();
            if (!lease) {
              ctx.log("[claude] cost budget exhausted before next query");
              endReason = "max-cost";
              break;
            }
          }

          const prompt = segment === 0 ? ctx.evalDef.prompt : formatNudge(ctx, Date.now() - started);
          segment++;
          const isResumed = Boolean(sessionId);
          const remainingTurns = ctx.maxTurns ? Math.max(1, ctx.maxTurns - turns) : undefined;
          const options: Options = {
            ...baseOptions,
            ...(sessionId ? { resume: sessionId } : {}),
            ...(remainingTurns ? { maxTurns: remainingTurns } : {}),
            ...(lease ? { maxBudgetUsd: lease.limitUsd } : {}),
          };

          let segmentHighWater = 0;
          let segmentIncrementalUsd = 0;
          let hitQueryBudget = false;
          const queryAssistantTokens: TokenTotals = { ...ZERO_TOKENS };
          try {
            const stream = runQuery({ prompt, options });
            for await (const msg of stream) {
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
                  const inTok = asNumber(message.usage.input_tokens);
                  const outTok = asNumber(message.usage.output_tokens);
                  const cacheReadTok = asNumber(message.usage.cache_read_input_tokens);
                  const cacheCreateTok = asNumber(message.usage.cache_creation_input_tokens);
                  inputTokens += inTok;
                  outputTokens += outTok;
                  cacheReadTokens += cacheReadTok;
                  queryAssistantTokens.input += inTok;
                  queryAssistantTokens.output += outTok;
                  queryAssistantTokens.cacheRead += cacheReadTok;
                  queryAssistantTokens.cacheCreation += cacheCreateTok;
                }
                emit();
              } else if (m.type === "result") {
                const isBudgetError = m.subtype === "error_max_budget_usd";
                const total = asNumber(m.total_cost_usd);
                const reportedModelTokens = modelUsageTokens(m.modelUsage);
                const queryTokens = maxTokens(queryAssistantTokens, resultUsageTokens(m.usage));
                const priorVerifiedCost = verifiedSessionCost;
                const carriedForward =
                  isResumed &&
                  segmentHighWater === 0 &&
                  priorVerifiedCost > 0 &&
                  total >= priorVerifiedCost &&
                  hasVerifiedCarryForward(verifiedSessionTokens, queryTokens, reportedModelTokens);

                let delta = 0;
                if (total > 0) {
                  if (carriedForward) {
                    // Verified transcript carry-forward via modelUsage token totals: count only new spend.
                    delta = total - priorVerifiedCost;
                    segmentHighWater = total;
                  } else if (total > segmentHighWater) {
                    // Query-local (or unverified baseline): fail closed by debiting full reported total.
                    delta = total - segmentHighWater;
                    segmentHighWater = total;
                  }
                }
                let flooredBudgetError = false;
                if (isBudgetError && lease) {
                  // SDK `maxBudgetUsd` counts only spend since this `query()` started. On
                  // `error_max_budget_usd`, fail closed: debit at least the full lease while
                  // preserving any larger known query-local overshoot.
                  const impliedIncremental = segmentIncrementalUsd + delta;
                  if (impliedIncremental < lease.limitUsd) {
                    flooredBudgetError = true;
                    const floor =
                      total >= lease.limitUsd && carriedForward && total - priorVerifiedCost < lease.limitUsd
                        ? total
                        : lease.limitUsd;
                    delta = Math.max(delta, floor - segmentIncrementalUsd);
                  }
                }
                if (delta > 0) {
                  costUsd += delta;
                  segmentIncrementalUsd += delta;
                }
                if (reportedModelTokens && !flooredBudgetError) {
                  verifiedSessionTokens = reportedModelTokens;
                  verifiedSessionCost = carriedForward ? Math.max(total, costUsd) : total;
                } else {
                  verifiedSessionTokens = null;
                  verifiedSessionCost = 0;
                }
                emit();
                if (m.subtype === "error_max_turns") {
                  endReason = "max-turns";
                  break;
                }
                if (isBudgetError) {
                  hitQueryBudget = true;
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
          } finally {
            lease?.release(segmentIncrementalUsd);
          }

          if (hitQueryBudget) {
            if (!ctx.budget || ctx.budget.remainingUsd() <= 1e-6) {
              endReason = "max-cost";
              break;
            }
            // In a concurrent party run, this member hit its disjoint slice; loop to check if
            // unused budget from finished teammates is available, else acquire() stops with max-cost.
            if (!ctx.signal.aborted && !ctx.latestScore()?.passed) {
              continue;
            }
          }

          if (errorMsg || endReason === "max-turns" || endReason === "max-cost" || ctx.signal.aborted) break;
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
}

export const claudeDriver: EvalDriver = createClaudeDriver();
