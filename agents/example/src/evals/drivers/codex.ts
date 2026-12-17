// Codex eval driver over the ChatGPT/Codex OAuth Responses API (`~/.codex/auth.json`) paired
// with a direct stdio MCP ReACT loop against our WrathPlus MCP server (16 eval tools only,
// zero local shell/filesystem tools, full `wrath-session/1` recording).

import type { DriverContext, DriverProgress, DriverResult, EvalDriver } from "../types.ts";
import { loadCodexCredentials, type CodexAuthOptions, type CodexCredentials } from "./codex-auth.ts";
import {
  buildCodexRequestBody,
  DEFAULT_CODEX_BASE_URL,
  normalizeResponsesUrl,
  readCodexSseTurn,
  type InputContentPart,
  type ParsedResponseTurn,
  type ResponseInputItem,
} from "./codex-wire.ts";
import { McpStdioClient, type McpCallResult, type McpToolDef } from "./mcp-client.ts";
import {
  abortableSleep,
  buildEvalMcpEnv,
  createNudgeBackoff,
  EVAL_MCP_TOOL_SET,
  evalSystemPrompt,
  formatNudge,
} from "./shared.ts";

export const DEFAULT_CODEX_MODEL = "gpt-6.2-sol";
const TRANSIENT_STATUSES = new Set([408, 429, 500, 502, 503, 504]);
const MAX_TRANSIENT_RETRIES = 3;
const DEFAULT_TURN_TIMEOUT_MS = 180_000;

export interface CodexDriverOptions {
  /** Override Responses API base URL (default: WRATHPLUS_CODEX_BASE_URL or chatgpt.com/backend-api). */
  baseUrl?: string;
  /** Auth options override (testing). */
  auth?: CodexAuthOptions;
  /** Fetch implementation override (testing). */
  fetch?: typeof fetch;
  /** Request body byte budget override (testing). */
  requestBodyBudgetBytes?: number;
  /** Pause before nudging after a tool-less assistant reply (ms, default 2000). */
  nudgeDelayMs?: number;
  /** Base retry backoff for transient HTTP errors (ms, default 1000). */
  retryBaseMs?: number;
  /** Per-HTTP-request timeout (ms, default 180_000). */
  turnTimeoutMs?: number;
}

class HttpStatusError extends Error {
  constructor(
    public readonly status: number,
    message: string,
    public readonly retryAfterMs?: number,
  ) {
    super(message);
  }
}

function parseRetryAfterMs(header: string | null): number | undefined {
  if (!header) return undefined;
  const seconds = Number(header.trim());
  if (Number.isFinite(seconds) && seconds > 0) return Math.min(seconds * 1000, 30_000);
  const dateMs = Date.parse(header);
  if (Number.isFinite(dateMs)) {
    const delta = dateMs - Date.now();
    if (delta > 0) return Math.min(delta, 30_000);
  }
  return undefined;
}

function summarizeHttpError(status: number, bodyText: string): string {
  const trimmed = bodyText.trim();
  if (!trimmed) return `Codex Responses API returned HTTP ${status}`;
  try {
    const parsed = JSON.parse(trimmed) as Record<string, unknown>;
    const err = parsed.error as Record<string, unknown> | undefined;
    const msg =
      (typeof err?.message === "string" && err.message) ||
      (typeof parsed.message === "string" && parsed.message) ||
      (typeof parsed.detail === "string" && parsed.detail);
    if (msg) return `Codex Responses API HTTP ${status}: ${msg.slice(0, 240)}`;
  } catch {
    // Plain text error body.
  }
  return `Codex Responses API HTTP ${status}: ${trimmed.replace(/\s+/g, " ").slice(0, 240)}`;
}

function buildHeaders(creds: CodexCredentials, runId: string): Record<string, string> {
  return {
    "content-type": "application/json",
    accept: "text/event-stream",
    "openai-beta": "responses=experimental",
    originator: "wrathplus",
    conversation_id: runId,
    session_id: runId,
    authorization: `Bearer ${creds.accessToken}`,
    ...(creds.accountId ? { "chatgpt-account-id": creds.accountId } : {}),
  };
}

function formatMcpToolResult(
  toolName: string,
  res: McpCallResult,
): { output: string; images: { mimeType: string; data: string }[] } {
  const texts: string[] = [];
  const images: { mimeType: string; data: string }[] = [];
  for (const block of res.content) {
    if (block.type === "text" && typeof block.text === "string") {
      texts.push(block.text);
    } else if (
      block.type === "image" &&
      typeof block.data === "string" &&
      typeof block.mimeType === "string"
    ) {
      images.push({ mimeType: block.mimeType, data: block.data });
    } else {
      texts.push(JSON.stringify(block));
    }
  }
  if (images.length > 0 && texts.length === 0) {
    texts.push(`Captured ${images.length} image(s) from ${toolName} (attached in the next message).`);
  }
  const combined = texts.join("\n").trim() || (res.isError ? "Tool returned an error." : "ok");
  return { output: res.isError ? `Error: ${combined}` : combined, images };
}

function parseToolArgs(raw: string): { ok: true; args: Record<string, unknown> } | { ok: false; error: string } {
  const trimmed = raw.trim();
  if (!trimmed) return { ok: true, args: {} };
  try {
    const parsed = JSON.parse(trimmed) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return { ok: false, error: "Tool arguments must be a JSON object." };
    }
    return { ok: true, args: parsed as Record<string, unknown> };
  } catch (err) {
    return { ok: false, error: `Invalid JSON arguments: ${err instanceof Error ? err.message : String(err)}` };
  }
}

async function requestCodexTurn(params: {
  url: string;
  body: Record<string, unknown>;
  runId: string;
  creds: CodexCredentials;
  refreshCreds: (staleToken: string) => Promise<CodexCredentials>;
  fetchFn: typeof fetch;
  signal: AbortSignal;
  retryBaseMs: number;
  turnTimeoutMs: number;
  log: (line: string) => void;
}): Promise<{ turn: ParsedResponseTurn; creds: CodexCredentials }> {
  let creds = params.creds;
  let refreshedOn401 = false;
  let transientAttempt = 0;

  while (true) {
    if (params.signal.aborted) throw new Error("aborted");
    let sawFirstEvent = false;
    const timeout = AbortSignal.timeout(params.turnTimeoutMs);
    const reqSignal = AbortSignal.any([params.signal, timeout]);

    try {
      const res = await params.fetchFn(params.url, {
        method: "POST",
        headers: buildHeaders(creds, params.runId),
        body: JSON.stringify(params.body),
        signal: reqSignal,
      });

      if (res.status === 401 && !refreshedOn401) {
        refreshedOn401 = true;
        await res.body?.cancel().catch(() => {});
        params.log("[codex] access token rejected (401); refreshing OAuth token");
        creds = await params.refreshCreds(creds.accessToken);
        continue;
      }

      if (!res.ok) {
        const text = await res.text().catch(() => "");
        throw new HttpStatusError(
          res.status,
          summarizeHttpError(res.status, text),
          parseRetryAfterMs(res.headers.get("retry-after")),
        );
      }

      const turn = await readCodexSseTurn(res, {
        onFirstEvent: () => {
          sawFirstEvent = true;
        },
      });
      return { turn, creds };
    } catch (err) {
      if (params.signal.aborted) throw err;
      const retryableHttp = err instanceof HttpStatusError && TRANSIENT_STATUSES.has(err.status);
      const retryableNet = !(err instanceof HttpStatusError) && !sawFirstEvent;
      if ((retryableHttp || retryableNet) && transientAttempt < MAX_TRANSIENT_RETRIES) {
        const delayMs =
          (err instanceof HttpStatusError && err.retryAfterMs) ||
          params.retryBaseMs * 2 ** transientAttempt;
        transientAttempt++;
        params.log(
          `[codex] transient error (${err instanceof Error ? err.message : String(err)}); retry ${transientAttempt}/${MAX_TRANSIENT_RETRIES} in ${delayMs}ms`,
        );
        await abortableSleep(delayMs, params.signal);
        continue;
      }
      throw err;
    }
  }
}

export function createCodexDriver(opts: CodexDriverOptions = {}): EvalDriver {
  return {
    id: "codex",
    label: "Codex (ChatGPT OAuth Responses API over WrathPlus MCP)",
    async run(ctx: DriverContext): Promise<DriverResult> {
      const started = Date.now();
      const fetchFn = opts.fetch ?? fetch;
      const baseUrl =
        opts.baseUrl ?? process.env.WRATHPLUS_CODEX_BASE_URL?.trim() ?? DEFAULT_CODEX_BASE_URL;
      const responsesUrl = normalizeResponsesUrl(baseUrl);
      const authOpts: CodexAuthOptions = {
        ...opts.auth,
        fetch: opts.auth?.fetch ?? fetchFn,
        signal: ctx.signal,
      };
      ctx.log(
        `[codex] model=${ctx.model}${ctx.effort ? ` effort=${ctx.effort}` : ""} auth=Codex OAuth contract=${ctx.contract ?? "none"}`,
      );

      let creds = await loadCodexCredentials(authOpts);
      const mcp = await McpStdioClient.connect({
        mcpEntry: ctx.mcpEntry,
        env: buildEvalMcpEnv(ctx),
        allowedTools: EVAL_MCP_TOOL_SET,
        onStderr: (line) => ctx.log(`[mcp] ${line}`),
        signal: ctx.signal,
      });

      let turns = 0;
      let toolCalls = 0;
      let inputTokens = 0;
      let outputTokens = 0;
      let cacheReadTokens = 0;
      const nudgeBackoff = createNudgeBackoff(opts.nudgeDelayMs ?? 2_000, opts.nudgeDelayMs !== undefined ? opts.nudgeDelayMs : 30_000);
      let endReason = "completed";
      let errorMsg: string | undefined;

      const emit = (): DriverProgress => {
        const progress: DriverProgress = {
          turns,
          toolCalls,
          costUsd: 0,
          tokens: { input: inputTokens, output: outputTokens, cacheRead: cacheReadTokens },
        };
        ctx.onProgress(progress);
        return progress;
      };

      try {
        const tools: McpToolDef[] = await mcp.listTools(ctx.signal);
        const instructions = evalSystemPrompt(ctx.autoplay, "");
        const input: ResponseInputItem[] = [
          {
            type: "message",
            role: "user",
            content: [{ type: "input_text", text: ctx.evalDef.prompt }],
          },
        ];

        while (!ctx.signal.aborted) {
          if (ctx.maxTurns && turns >= ctx.maxTurns) {
            endReason = "max-turns";
            break;
          }

          // Proactively refresh if token entered the expiry skew window during a long 90m run.
          creds = await loadCodexCredentials(authOpts);

          const body = buildCodexRequestBody({
            model: ctx.model,
            instructions,
            input,
            tools,
            runId: ctx.runId,
            effort: ctx.effort,
            budgetBytes: opts.requestBodyBudgetBytes,
          });

          const res = await requestCodexTurn({
            url: responsesUrl,
            body,
            runId: ctx.runId,
            creds,
            refreshCreds: (staleAccessToken) =>
              loadCodexCredentials({ ...authOpts, forceRefresh: true, staleAccessToken }),
            fetchFn,
            signal: ctx.signal,
            retryBaseMs: opts.retryBaseMs ?? 1_000,
            turnTimeoutMs: opts.turnTimeoutMs ?? DEFAULT_TURN_TIMEOUT_MS,
            log: ctx.log,
          });
          creds = res.creds;
          const turn = res.turn;

          turns++;
          inputTokens += turn.usage.input;
          outputTokens += turn.usage.output;
          cacheReadTokens += turn.usage.cacheRead;

          if (turn.text) {
            const preview = turn.text.replace(/\s+/g, " ").slice(0, 180);
            ctx.log(`[codex] ${preview}`);
          }

          // Append assistant response items to conversation state.
          // On incomplete/truncated turns, never execute partial tool calls; nudge cleanly instead.
          if (turn.incomplete) {
            ctx.log("[codex] response was truncated (incomplete); requesting continuation without executing partial actions");
            if (turn.text) {
              input.push({
                type: "message",
                role: "assistant",
                content: [{ type: "output_text", text: turn.text }],
              });
            }
            emit();
            await abortableSleep(nudgeBackoff.nextDelayMs(ctx.latestScore()), ctx.signal);
            if (ctx.signal.aborted) break;
            input.push({
              type: "message",
              role: "user",
              content: [
                {
                  type: "input_text",
                  text: "Your previous response was truncated (incomplete) before finishing; no tool calls from it were executed. Continue cleanly with a concise next step.",
                },
              ],
            });
            continue;
          }

          for (const reasoning of turn.reasoningItems) input.push(reasoning);
          if (turn.text) {
            input.push({
              type: "message",
              role: "assistant",
              content: [{ type: "output_text", text: turn.text }],
            });
          }

          if (turn.functionCalls.length > 0) {
            for (const fc of turn.functionCalls) {
              input.push({
                type: "function_call",
                call_id: fc.callId,
                name: fc.name,
                arguments: fc.arguments || "{}",
                status: "completed",
              });
            }

            const attachedImages: InputContentPart[] = [];
            for (const fc of turn.functionCalls) {
              if (ctx.signal.aborted) break;
              toolCalls++;
              ctx.log(`[codex] turn ${turns} -> ${fc.name}`);
              emit();

              const parsedArgs = parseToolArgs(fc.arguments);
              if (!parsedArgs.ok) {
                input.push({
                  type: "function_call_output",
                  call_id: fc.callId,
                  output: `Error: ${parsedArgs.error}`,
                });
                continue;
              }

              try {
                const callRes = await mcp.callTool(fc.name, parsedArgs.args, ctx.signal);
                const formatted = formatMcpToolResult(fc.name, callRes);
                input.push({
                  type: "function_call_output",
                  call_id: fc.callId,
                  output: formatted.output,
                });
                for (const img of formatted.images) {
                  attachedImages.push({
                    type: "input_image",
                    detail: "auto",
                    image_url: `data:${img.mimeType};base64,${img.data}`,
                  });
                }
              } catch (err) {
                if (ctx.signal.aborted) break;
                if (!mcp.isAlive) throw err;
                input.push({
                  type: "function_call_output",
                  call_id: fc.callId,
                  output: `Error: ${err instanceof Error ? err.message : String(err)}`,
                });
              }
            }

            if (attachedImages.length > 0 && !ctx.signal.aborted) {
              input.push({
                type: "message",
                role: "user",
                content: [
                  { type: "input_text", text: "Screenshot captured by tool call:" },
                  ...attachedImages,
                ],
              });
            }
            emit();
            continue;
          }

          // No tool calls in this turn: check goal, then nudge the agent to keep playing.
          emit();
          if (ctx.latestScore()?.passed) {
            endReason = "goal-complete";
            break;
          }
          await abortableSleep(nudgeBackoff.nextDelayMs(ctx.latestScore()), ctx.signal);
          if (ctx.signal.aborted) break;
          input.push({
            type: "message",
            role: "user",
            content: [{ type: "input_text", text: formatNudge(ctx, Date.now() - started) }],
          });
        }
      } catch (err) {
        if (!ctx.signal.aborted) {
          errorMsg = err instanceof Error ? err.message : String(err);
          endReason = "driver-error";
        }
      } finally {
        await mcp.close();
      }

      const final = emit();
      return { ...final, endReason, ...(errorMsg ? { error: errorMsg } : {}) };
    },
  };
}

export const codexDriver: EvalDriver = createCodexDriver();
