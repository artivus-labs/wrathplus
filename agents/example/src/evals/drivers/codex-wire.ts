// OpenAI / ChatGPT Codex Responses API wire helpers: URL normalization, request body building,
// incremental CRLF-safe SSE stream parsing, and coherent byte-budget context trimming.

import type { McpToolDef } from "./mcp-client.ts";

export const DEFAULT_CODEX_BASE_URL = "https://chatgpt.com/backend-api";
export const DEFAULT_REQUEST_BODY_BUDGET_BYTES = 350_000;
const KEEP_RECENT_IMAGES = 2;
const OLD_TOOL_OUTPUT_MAX_CHARS = 1_200;

export type InputContentPart =
  | { type: "input_text"; text: string }
  | { type: "output_text"; text: string }
  | { type: "input_image"; detail: "auto" | "low" | "high"; image_url: string };

export type ResponseInputItem =
  | { type: "message"; role: "user" | "assistant"; content: InputContentPart[] }
  | { type: "function_call"; call_id: string; name: string; arguments: string; status?: "completed" }
  | { type: "function_call_output"; call_id: string; output: string }
  | { type: "reasoning"; id?: string; summary?: unknown[]; encrypted_content: string };

export interface ParsedFunctionCall {
  callId: string;
  name: string;
  arguments: string;
}

export interface ParsedResponseTurn {
  text: string;
  functionCalls: ParsedFunctionCall[];
  reasoningItems: Extract<ResponseInputItem, { type: "reasoning" }>[];
  usage: { input: number; output: number; cacheRead: number };
  incomplete: boolean;
}

export function normalizeResponsesUrl(baseUrl?: string): string {
  const trimmed = (baseUrl?.trim() || DEFAULT_CODEX_BASE_URL).replace(/\/+$/, "");
  if (trimmed.endsWith("/codex/responses") || trimmed.endsWith("/responses")) return trimmed;
  if (trimmed.endsWith("/codex")) return `${trimmed}/responses`;
  return `${trimmed}/codex/responses`;
}

export function sanitizeToolSchema(schema: Record<string, unknown>): Record<string, unknown> {
  const { $schema: _s, ...rest } = schema;
  if (rest.type !== "object") {
    return { type: "object", properties: {}, ...rest };
  }
  if (!rest.properties || typeof rest.properties !== "object") {
    return { ...rest, properties: {} };
  }
  return rest;
}

export function formatResponsesTools(tools: McpToolDef[]): Record<string, unknown>[] {
  return tools.map((t) => ({
    type: "function",
    name: t.name,
    description: t.description,
    parameters: sanitizeToolSchema(t.inputSchema),
  }));
}

/** Repair any orphaned function_call / function_call_output pairs or dangling reasoning items. */
export function repairToolPairs(items: ResponseInputItem[]): ResponseInputItem[] {
  const callIds = new Set<string>();
  const outputIds = new Set<string>();
  for (const item of items) {
    if (item.type === "function_call" && item.call_id) callIds.add(item.call_id);
    if (item.type === "function_call_output" && item.call_id) outputIds.add(item.call_id);
  }
  const matched = new Set<string>();
  for (const id of callIds) {
    if (outputIds.has(id)) matched.add(id);
  }
  const paired = items.filter((item) => {
    if (item.type === "function_call" || item.type === "function_call_output") {
      return matched.has(item.call_id);
    }
    return true;
  });
  return paired.filter((item, idx) => {
    if (item.type !== "reasoning") return true;
    const next = paired[idx + 1];
    return Boolean(
      next && (next.type === "function_call" || (next.type === "message" && next.role === "assistant")),
    );
  });
}

function isImageUserMessage(item: ResponseInputItem): boolean {
  return item.type === "message" && item.role === "user" && item.content.some((p) => p.type === "input_image");
}

function replaceMessageImages(item: ResponseInputItem, notice: string): ResponseInputItem {
  if (item.type !== "message" || item.role !== "user") return item;
  if (!item.content.some((p) => p.type === "input_image")) return item;
  return {
    ...item,
    content: item.content.map((p) =>
      p.type === "input_image" ? { type: "input_text", text: notice } : p,
    ),
  };
}

/** Group items after `input[0]` into coherent conversational exchanges so trimming never tears a
 *  tool call away from its output or attached screenshot. */
function groupIntoExchanges(tail: ResponseInputItem[]): ResponseInputItem[][] {
  const exchanges: ResponseInputItem[][] = [];
  let i = 0;
  while (i < tail.length) {
    const start = tail[i]!;
    if (start.type === "message" && start.role === "user") {
      exchanges.push([start]);
      i++;
      continue;
    }
    const group: ResponseInputItem[] = [];
    while (i < tail.length && tail[i]!.type === "reasoning") {
      group.push(tail[i++]!);
    }
    while (i < tail.length) {
      const cur = tail[i]!;
      if (cur.type === "message" && cur.role === "assistant") {
        group.push(cur);
        i++;
      } else {
        break;
      }
    }
    const callIds = new Set<string>();
    while (i < tail.length && tail[i]!.type === "function_call") {
      const fc = tail[i++]!;
      if (fc.type === "function_call") callIds.add(fc.call_id);
      group.push(fc);
    }
    while (i < tail.length && tail[i]!.type === "function_call_output") {
      group.push(tail[i++]!);
    }
    if (callIds.size > 0 && i < tail.length && isImageUserMessage(tail[i]!)) {
      group.push(tail[i++]!);
    }
    if (group.length === 0) {
      group.push(tail[i++]!);
    }
    exchanges.push(group);
  }
  return exchanges;
}

function stripImagesBeyond(exchanges: ResponseInputItem[][], keepCount: number, notice: string): ResponseInputItem[][] {
  let seen = 0;
  const out = exchanges.map((ex) => ex.slice());
  for (let ei = out.length - 1; ei >= 0; ei--) {
    const ex = out[ei]!;
    for (let ii = ex.length - 1; ii >= 0; ii--) {
      if (!isImageUserMessage(ex[ii]!)) continue;
      seen++;
      if (seen <= keepCount) continue;
      ex[ii] = replaceMessageImages(ex[ii]!, notice);
    }
  }
  return out;
}

function compactToolOutputsInExchanges(
  exchanges: ResponseInputItem[][],
  includeLatest: boolean,
  maxChars: number,
): ResponseInputItem[][] {
  const limit = includeLatest ? exchanges.length : Math.max(0, exchanges.length - 1);
  return exchanges.map((ex, idx) => {
    if (idx >= limit) return ex;
    return ex.map((item) => {
      if (item.type !== "function_call_output" || item.output.length <= maxChars) return item;
      return {
        ...item,
        output: `${item.output.slice(0, maxChars)}\n...[truncated ${item.output.length - maxChars} chars]`,
      };
    });
  });
}

function truncateTextPartsInExchanges(exchanges: ResponseInputItem[][], maxChars: number): ResponseInputItem[][] {
  return exchanges.map((ex) =>
    ex.map((item) => {
      if (item.type === "function_call_output" && item.output.length > maxChars) {
        return {
          ...item,
          output: `${item.output.slice(0, maxChars)}\n...[truncated ${item.output.length - maxChars} chars]`,
        };
      }
      if (item.type === "message") {
        return {
          ...item,
          content: item.content.map((p) => {
            if ((p.type === "input_text" || p.type === "output_text") && p.text.length > maxChars) {
              return {
                ...p,
                text: `${p.text.slice(0, maxChars)}\n...[truncated ${p.text.length - maxChars} chars]`,
              };
            }
            return p;
          }),
        };
      }
      return item;
    }),
  );
}

function encodedBytes(obj: unknown): number {
  return Buffer.byteLength(JSON.stringify(obj), "utf8");
}

/** Build the Codex Responses request body, trimming coherent exchanges and oversized payloads
 *  to stay strictly within `budgetBytes` (or throwing if even mandatory content exceeds budget). */
export function buildCodexRequestBody(params: {
  model: string;
  instructions: string;
  input: ResponseInputItem[];
  tools: McpToolDef[];
  runId: string;
  effort?: "low" | "medium" | "high" | "max";
  budgetBytes?: number;
}): Record<string, unknown> {
  const budget = params.budgetBytes ?? DEFAULT_REQUEST_BODY_BUDGET_BYTES;
  const formattedTools = formatResponsesTools(params.tools);

  const makeBody = (input: ResponseInputItem[]): Record<string, unknown> => ({
    model: params.model,
    store: false,
    stream: true,
    instructions: params.instructions,
    input,
    text: { verbosity: "medium" },
    include: ["reasoning.encrypted_content"],
    tool_choice: "auto",
    parallel_tool_calls: true,
    prompt_cache_key: params.runId,
    ...(formattedTools.length > 0 ? { tools: formattedTools } : {}),
    ...(params.effort ? { reasoning: { effort: params.effort, summary: "auto" } } : {}),
  });

  const head = params.input.length > 0 ? [params.input[0]!] : [];
  let exchanges = groupIntoExchanges(params.input.slice(1));

  const assemble = (exs: ResponseInputItem[][]): Record<string, unknown> =>
    makeBody(repairToolPairs([...head, ...exs.flat()]));

  // 1. Always strip screenshots beyond the latest two.
  exchanges = stripImagesBeyond(exchanges, KEEP_RECENT_IMAGES, "[earlier screenshot omitted]");
  let body = assemble(exchanges);
  if (encodedBytes(body) <= budget) return body;

  // 2. Compact oversized tool outputs in older exchanges (keep latest exchange untouched).
  exchanges = compactToolOutputsInExchanges(exchanges, false, OLD_TOOL_OUTPUT_MAX_CHARS);
  body = assemble(exchanges);
  if (encodedBytes(body) <= budget) return body;

  // 3. Drop oldest complete exchanges while preserving head + latest exchange intact.
  while (exchanges.length > 1 && encodedBytes(body) > budget) {
    exchanges = exchanges.slice(1);
    body = assemble(exchanges);
  }
  if (encodedBytes(body) <= budget) return body;

  // 4. Latest exchange itself exceeds budget: omit oversized screenshot images with an explanation
  //    before touching the latest tool call/output pair.
  exchanges = stripImagesBeyond(
    exchanges,
    0,
    "[screenshot omitted: image exceeded request body byte budget; retry take_screenshot with a smaller scale]",
  );
  body = assemble(exchanges);
  if (encodedBytes(body) <= budget) return body;

  // 5. Progressively shrink oversized tool outputs / text in the remaining exchange while keeping pairs.
  for (const cap of [OLD_TOOL_OUTPUT_MAX_CHARS, 400, 120]) {
    exchanges = truncateTextPartsInExchanges(exchanges, cap);
    body = assemble(exchanges);
    if (encodedBytes(body) <= budget) return body;
  }

  // 6. Drop reasoning blobs from the remaining exchange if still over budget.
  exchanges = exchanges.map((ex) => ex.filter((item) => item.type !== "reasoning"));
  body = assemble(exchanges);
  if (encodedBytes(body) <= budget) return body;

  const actual = encodedBytes(body);
  throw new Error(
    `Codex request body budget (${budget} bytes) cannot be satisfied by mandatory prompt/tools/latest exchange (${actual} bytes)`,
  );
}

function asInt(v: unknown): number {
  return typeof v === "number" && Number.isFinite(v) && v >= 0 ? Math.floor(v) : 0;
}

function extractErrorMessage(event: Record<string, unknown>): string {
  const resp = event.response as Record<string, unknown> | undefined;
  const respErr = resp?.error as Record<string, unknown> | undefined;
  if (typeof respErr?.message === "string" && respErr.message) return respErr.message;
  const err = event.error as Record<string, unknown> | undefined;
  if (typeof err?.message === "string" && err.message) return err.message;
  if (typeof event.message === "string" && event.message) return event.message;
  return "Codex Responses API stream error";
}

function fallbackOutputText(output: unknown): string {
  if (!Array.isArray(output)) return "";
  const parts: string[] = [];
  for (const item of output) {
    if (!item || typeof item !== "object") continue;
    const rec = item as Record<string, unknown>;
    if (rec.type === "message" && Array.isArray(rec.content)) {
      for (const c of rec.content) {
        if (!c || typeof c !== "object") continue;
        const part = c as Record<string, unknown>;
        if (part.type === "output_text" && typeof part.text === "string") parts.push(part.text);
        else if (part.type === "refusal" && typeof part.refusal === "string") parts.push(part.refusal);
      }
    } else if (rec.type === "output_text" && typeof rec.text === "string") {
      parts.push(rec.text);
    }
  }
  return parts.join("");
}

interface TrackedCall {
  callId: string;
  name: string;
  arguments: string;
  finalized: boolean;
}

/** Consume an SSE response stream from the Codex Responses API into a single structured turn.
 *  Fails closed if EOF arrives before a terminal `response.completed` or `response.incomplete` event. */
export async function readCodexSseTurn(
  response: Response,
  hooks?: { onFirstEvent?: () => void },
): Promise<ParsedResponseTurn> {
  if (!response.body) throw new Error("Codex Responses API returned an empty stream body");

  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  let currentDataLines: string[] = [];
  let sawEvent = false;
  let sawCompleted = false;
  let incomplete = false;
  let text = "";
  let usage = { input: 0, output: 0, cacheRead: 0 };

  // Track function calls by call_id in insertion order with explicit finalization state.
  const callsByKey = new Map<string, TrackedCall>();
  const itemToKey = new Map<string, string>();
  const reasoningItems: Extract<ResponseInputItem, { type: "reasoning" }>[] = [];
  const seenReasoning = new Set<string>();

  const rememberCall = (item: Record<string, unknown>, finalize: boolean) => {
    const itemId = typeof item.id === "string" ? item.id : undefined;
    const callId =
      (typeof item.call_id === "string" && item.call_id) ||
      itemId ||
      `call_${callsByKey.size + 1}`;
    const key = callId;
    if (itemId) itemToKey.set(itemId, key);
    const existing = callsByKey.get(key);
    const name = (typeof item.name === "string" && item.name) || existing?.name || "";
    const args =
      typeof item.arguments === "string" && item.arguments.length > 0
        ? item.arguments
        : (existing?.arguments ?? "");
    callsByKey.set(key, {
      callId,
      name,
      arguments: args,
      finalized: Boolean(existing?.finalized || (finalize && name.length > 0)),
    });
  };

  const rememberReasoning = (item: Record<string, unknown>) => {
    const enc = typeof item.encrypted_content === "string" ? item.encrypted_content : "";
    if (!enc) return;
    const id = typeof item.id === "string" ? item.id : undefined;
    const dedupeKey = id ?? enc.slice(0, 64);
    if (seenReasoning.has(dedupeKey)) return;
    seenReasoning.add(dedupeKey);
    reasoningItems.push({
      type: "reasoning",
      ...(id ? { id } : {}),
      ...(Array.isArray(item.summary) ? { summary: item.summary } : {}),
      encrypted_content: enc,
    });
  };

  const processEvent = (payload: string) => {
    if (!payload || payload === "[DONE]") return;
    let event: Record<string, unknown>;
    try {
      const parsed = JSON.parse(payload) as unknown;
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return;
      event = parsed as Record<string, unknown>;
    } catch {
      return;
    }

    if (!sawEvent) {
      sawEvent = true;
      hooks?.onFirstEvent?.();
    }

    const type = event.type;
    if (type === "response.output_text.delta" || type === "response.refusal.delta") {
      if (typeof event.delta === "string") text += event.delta;
      return;
    }

    if (type === "response.output_item.added") {
      const item = event.item as Record<string, unknown> | undefined;
      if (item?.type === "function_call") rememberCall(item, false);
      return;
    }

    if (type === "response.function_call_arguments.delta") {
      const delta = typeof event.delta === "string" ? event.delta : "";
      const itemId = typeof event.item_id === "string" ? event.item_id : "";
      const key = itemToKey.get(itemId) ?? (typeof event.call_id === "string" ? event.call_id : itemId);
      if (key && delta) {
        const existing = callsByKey.get(key) ?? { callId: key, name: "", arguments: "", finalized: false };
        existing.arguments += delta;
        callsByKey.set(key, existing);
      }
      return;
    }

    if (type === "response.function_call_arguments.done") {
      const itemId = typeof event.item_id === "string" ? event.item_id : "";
      const key = itemToKey.get(itemId) ?? (typeof event.call_id === "string" ? event.call_id : itemId);
      if (key) {
        const existing = callsByKey.get(key) ?? { callId: key, name: "", arguments: "", finalized: false };
        if (typeof event.name === "string" && event.name) existing.name = event.name;
        if (typeof event.arguments === "string") existing.arguments = event.arguments;
        if (existing.name) existing.finalized = true;
        callsByKey.set(key, existing);
      }
      return;
    }

    if (type === "response.output_item.done") {
      const item = event.item as Record<string, unknown> | undefined;
      if (item?.type === "function_call") rememberCall(item, true);
      else if (item?.type === "reasoning") rememberReasoning(item);
      return;
    }

    const applyTerminalMetadata = (resp: Record<string, unknown> | undefined) => {
      if (!resp) return;
      const u = resp.usage as Record<string, unknown> | undefined;
      if (u) {
        const rawInput = asInt(u.input_tokens);
        const output = asInt(u.output_tokens);
        const details = u.input_tokens_details as Record<string, unknown> | undefined;
        const cached = asInt(details?.cached_tokens);
        usage = {
          input: Math.max(0, rawInput - cached),
          output,
          cacheRead: cached,
        };
      }
      if (!text) {
        const fallback = fallbackOutputText(resp.output);
        if (fallback) text = fallback;
      }
    };

    if (type === "response.completed") {
      const resp = event.response as Record<string, unknown> | undefined;
      if (!resp) return;
      applyTerminalMetadata(resp);
      if (resp.status === "incomplete") {
        incomplete = true;
        return;
      }
      if (resp.status === "failed") throw new Error(extractErrorMessage(event));
      if (resp.status === "cancelled") throw new Error("Codex response cancelled");

      sawCompleted = true;
      if (Array.isArray(resp.output)) {
        for (const item of resp.output) {
          if (!item || typeof item !== "object") continue;
          const rec = item as Record<string, unknown>;
          if (rec.type === "function_call") rememberCall(rec, true);
          else if (rec.type === "reasoning") rememberReasoning(rec);
        }
      }
      return;
    }

    if (type === "response.incomplete") {
      applyTerminalMetadata(event.response as Record<string, unknown> | undefined);
      incomplete = true;
      return;
    }

    if (type === "response.failed" || type === "error") {
      throw new Error(extractErrorMessage(event));
    }
  };

  const handleLine = (line: string) => {
    if (line === "") {
      if (currentDataLines.length > 0) {
        const payload = currentDataLines.join("\n").trim();
        currentDataLines = [];
        if (payload) processEvent(payload);
      }
      return;
    }
    if (line.startsWith("data:")) {
      const value = line.slice(5);
      currentDataLines.push(value.startsWith(" ") ? value.slice(1) : value);
    }
  };

  const drainLines = (eof: boolean) => {
    let pos = 0;
    while (pos < buffer.length) {
      let nl = -1;
      for (let i = pos; i < buffer.length; i++) {
        const ch = buffer.charCodeAt(i);
        if (ch === 10 || ch === 13) {
          nl = i;
          break;
        }
      }
      if (nl === -1) break;
      const ch = buffer.charCodeAt(nl);
      if (ch === 13) {
        if (nl + 1 >= buffer.length) {
          // Lone trailing CR before EOF: wait for next chunk in case LF follows.
          if (!eof) break;
          handleLine(buffer.slice(pos, nl));
          pos = nl + 1;
          continue;
        }
        handleLine(buffer.slice(pos, nl));
        pos = buffer.charCodeAt(nl + 1) === 10 ? nl + 2 : nl + 1;
      } else {
        handleLine(buffer.slice(pos, nl));
        pos = nl + 1;
      }
    }
    buffer = buffer.slice(pos);
    if (eof) {
      if (buffer.length > 0) {
        handleLine(buffer);
        buffer = "";
      }
      if (currentDataLines.length > 0) {
        const payload = currentDataLines.join("\n").trim();
        currentDataLines = [];
        if (payload) processEvent(payload);
      }
    }
  };

  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      drainLines(false);
    }
    buffer += decoder.decode();
    drainLines(true);
  } finally {
    reader.releaseLock();
  }

  // Fail closed on unexpected EOF before a terminal completion/incomplete event.
  if (!sawCompleted && !incomplete) {
    throw new Error("Codex Responses API stream closed before terminal response completion");
  }

  // On incomplete/truncated responses, never surface partial tool calls for execution.
  const finalizedCalls: ParsedFunctionCall[] = incomplete
    ? []
    : [...callsByKey.values()]
        .filter((c) => c.finalized && c.name.length > 0)
        .map(({ callId, name, arguments: args }) => ({ callId, name, arguments: args }));

  if (sawCompleted && !incomplete) {
    const unfinalized = [...callsByKey.values()].filter((c) => !c.finalized);
    if (unfinalized.length > 0) {
      throw new Error(
        `Codex response completed with ${unfinalized.length} unfinalized tool call(s)`,
      );
    }
  }

  return {
    text: text.trim(),
    functionCalls: finalizedCalls,
    reasoningItems,
    usage,
    incomplete,
  };
}
