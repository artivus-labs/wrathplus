// OpenAI / ChatGPT Codex Responses API wire helpers: URL normalization, request body building,
// SSE stream parsing, and byte-budget context trimming that preserves function_call pairs.

import type { McpToolDef } from "./mcp-client.ts";

export const DEFAULT_CODEX_BASE_URL = "https://chatgpt.com/backend-api";
export const DEFAULT_REQUEST_BODY_BUDGET_BYTES = 350_000;
const KEEP_RECENT_IMAGES = 2;
const KEEP_RECENT_TOOL_OUTPUTS = 24;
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
    return Boolean(next && (next.type === "function_call" || (next.type === "message" && next.role === "assistant")));
  });
}

function stripOldImages(items: ResponseInputItem[]): ResponseInputItem[] {
  let seenImages = 0;
  const result = items.slice();
  for (let i = result.length - 1; i >= 0; i--) {
    const item = result[i]!;
    if (item.type !== "message" || item.role !== "user") continue;
    const hasImage = item.content.some((p) => p.type === "input_image");
    if (!hasImage) continue;
    seenImages++;
    if (seenImages <= KEEP_RECENT_IMAGES) continue;
    const replaced: InputContentPart[] = item.content.map((p) =>
      p.type === "input_image" ? { type: "input_text", text: "[earlier screenshot omitted]" } : p,
    );
    result[i] = { ...item, content: replaced };
  }
  return result;
}

function compactOldToolOutputs(items: ResponseInputItem[]): ResponseInputItem[] {
  let seenOutputs = 0;
  const result = items.slice();
  for (let i = result.length - 1; i >= 0; i--) {
    const item = result[i]!;
    if (item.type !== "function_call_output") continue;
    seenOutputs++;
    if (seenOutputs <= KEEP_RECENT_TOOL_OUTPUTS) continue;
    if (item.output.length <= OLD_TOOL_OUTPUT_MAX_CHARS) continue;
    result[i] = {
      ...item,
      output: `${item.output.slice(0, OLD_TOOL_OUTPUT_MAX_CHARS)}\n...[truncated ${item.output.length - OLD_TOOL_OUTPUT_MAX_CHARS} chars]`,
    };
  }
  return result;
}

function encodedBytes(obj: unknown): number {
  return Buffer.byteLength(JSON.stringify(obj), "utf8");
}

/** Build the Codex Responses request body, trimming old history to stay within `budgetBytes`. */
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

  // Always drop stale screenshots first beyond the latest two.
  let current = stripOldImages(params.input);
  let body = makeBody(current);
  if (encodedBytes(body) <= budget) return body;

  current = compactOldToolOutputs(current);
  body = makeBody(current);
  if (encodedBytes(body) <= budget) return body;

  // Drop oldest items after the initial user task message (index 0) while preserving tool pairs.
  const head = current.length > 0 ? [current[0]!] : [];
  let tail = current.slice(1);
  while (tail.length > 2 && encodedBytes(makeBody(repairToolPairs([...head, ...tail]))) > budget) {
    // Drop a chunk from the front of tail (at least 1 item, or 20% of tail for fast convergence).
    const drop = Math.max(1, Math.min(tail.length - 2, Math.floor(tail.length * 0.2)));
    tail = tail.slice(drop);
    // Avoid leading orphaned reasoning items.
    while (tail.length > 2 && tail[0]?.type === "reasoning") tail = tail.slice(1);
  }
  let finalInput = repairToolPairs([...head, ...tail]);
  if (encodedBytes(makeBody(finalInput)) > budget) {
    finalInput = finalInput.map((item) =>
      item.type === "function_call_output" && item.output.length > OLD_TOOL_OUTPUT_MAX_CHARS
        ? {
            ...item,
            output: `${item.output.slice(0, OLD_TOOL_OUTPUT_MAX_CHARS)}\n...[truncated ${item.output.length - OLD_TOOL_OUTPUT_MAX_CHARS} chars]`,
          }
        : item,
    );
  }
  return makeBody(finalInput);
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

/** Consume an SSE response stream from the Codex Responses API into a single structured turn. */
export async function readCodexSseTurn(
  response: Response,
  hooks?: { onFirstEvent?: () => void },
): Promise<ParsedResponseTurn> {
  if (!response.body) throw new Error("Codex Responses API returned an empty stream body");

  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  let sawEvent = false;
  let sawCompleted = false;
  let text = "";
  let incomplete = false;
  let usage = { input: 0, output: 0, cacheRead: 0 };

  // Track function calls by item_id / call_id in insertion order.
  const callsByKey = new Map<string, ParsedFunctionCall>();
  const itemToKey = new Map<string, string>();
  const reasoningItems: Extract<ResponseInputItem, { type: "reasoning" }>[] = [];
  const seenReasoning = new Set<string>();

  const rememberCall = (item: Record<string, unknown>) => {
    const itemId = typeof item.id === "string" ? item.id : undefined;
    const callId =
      (typeof item.call_id === "string" && item.call_id) ||
      itemId ||
      `call_${callsByKey.size + 1}`;
    const key = callId;
    if (itemId) itemToKey.set(itemId, key);
    const existing = callsByKey.get(key);
    callsByKey.set(key, {
      callId,
      name: (typeof item.name === "string" && item.name) || existing?.name || "unknown_tool",
      arguments:
        typeof item.arguments === "string" && item.arguments.length > 0
          ? item.arguments
          : (existing?.arguments ?? ""),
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
      if (!parsed || typeof parsed !== "object") return;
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
      if (item?.type === "function_call") rememberCall(item);
      return;
    }

    if (type === "response.function_call_arguments.delta") {
      const delta = typeof event.delta === "string" ? event.delta : "";
      const itemId = typeof event.item_id === "string" ? event.item_id : "";
      const key = itemToKey.get(itemId) ?? (typeof event.call_id === "string" ? event.call_id : itemId);
      if (key && delta) {
        const existing = callsByKey.get(key) ?? { callId: key, name: "unknown_tool", arguments: "" };
        existing.arguments += delta;
        callsByKey.set(key, existing);
      }
      return;
    }

    if (type === "response.function_call_arguments.done") {
      const itemId = typeof event.item_id === "string" ? event.item_id : "";
      const key = itemToKey.get(itemId) ?? (typeof event.call_id === "string" ? event.call_id : itemId);
      if (key) {
        const existing = callsByKey.get(key) ?? { callId: key, name: "unknown_tool", arguments: "" };
        if (typeof event.name === "string" && event.name) existing.name = event.name;
        if (typeof event.arguments === "string") existing.arguments = event.arguments;
        callsByKey.set(key, existing);
      }
      return;
    }

    if (type === "response.output_item.done") {
      const item = event.item as Record<string, unknown> | undefined;
      if (item?.type === "function_call") rememberCall(item);
      else if (item?.type === "reasoning") rememberReasoning(item);
      return;
    }

    if (type === "response.completed") {
      sawCompleted = true;
      const resp = event.response as Record<string, unknown> | undefined;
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
      if (Array.isArray(resp.output)) {
        for (const item of resp.output) {
          if (!item || typeof item !== "object") continue;
          const rec = item as Record<string, unknown>;
          if (rec.type === "function_call") rememberCall(rec);
          else if (rec.type === "reasoning") rememberReasoning(rec);
        }
      }
      if (resp.status === "incomplete") incomplete = true;
      else if (resp.status === "failed") throw new Error(extractErrorMessage(event));
      else if (resp.status === "cancelled") throw new Error("Codex response cancelled");
      return;
    }

    if (type === "response.incomplete") {
      incomplete = true;
      return;
    }

    if (type === "response.failed" || type === "error") {
      throw new Error(extractErrorMessage(event));
    }
  };

  const drainFrame = (frame: string) => {
    const dataLines: string[] = [];
    for (const line of frame.split("\n")) {
      const trimmed = line.trimStart();
      if (trimmed.startsWith("data:")) {
        dataLines.push(trimmed.slice(5).trim());
      }
    }
    if (dataLines.length > 0) processEvent(dataLines.join("\n"));
  };

  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true }).replace(/\r\n/g, "\n");
      let sep: number;
      while ((sep = buffer.indexOf("\n\n")) !== -1) {
        const frame = buffer.slice(0, sep);
        buffer = buffer.slice(sep + 2);
        if (frame.trim()) drainFrame(frame);
      }
    }
    const tail = (buffer + decoder.decode()).replace(/\r\n/g, "\n").trim();
    if (tail) drainFrame(tail);
  } finally {
    reader.releaseLock();
  }

  const trimmedText = text.trim();
  const calls = [...callsByKey.values()];
  if (!sawCompleted && !incomplete && !trimmedText && calls.length === 0) {
    throw new Error("Codex Responses API stream closed without a completed response");
  }

  return {
    text: trimmedText,
    functionCalls: calls,
    reasoningItems,
    usage,
    incomplete,
  };
}
