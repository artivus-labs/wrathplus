// The tool dispatcher: each tool's served definition, the schema its arguments are checked against,
// the argument aliases models send and the help line a refusal ends with. It follows wrath-mcp's
// `ToolSet` (mcp/src/tools.ts at dbda5d27, MIT; docs/WRATH-MCP-PARITY.md): aliases are renamed and
// ignored keys dropped before a strict check, and a schema error restates the parameters in prose.

import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import {
  CallToolRequestSchema,
  type CallToolResult,
  ListToolsRequestSchema,
  type ToolAnnotations,
} from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";

/** A tool's input schema as served: an object schema. */
export interface JsonObjectSchema {
  type: "object";
  properties: Record<string, unknown>;
  required?: string[];
  additionalProperties?: boolean;
  [key: string]: unknown;
}

export interface ToolSpec {
  name: string;
  title?: string;
  description: string;
  /** What `tools/list` shows. */
  inputSchema: JsonObjectSchema;
  /** What the arguments are checked against, after the aliases (strict for parity tools). */
  schema: z.ZodType;
  /** The parameters in prose, ending a refusal of the arguments. */
  help?: string;
  /** Alias key -> canonical key, applied only when the canonical key is absent. */
  aliases?: Readonly<Record<string, string>>;
  /** Keys dropped before the check: ones a model sends that cannot change the call. */
  ignored?: readonly string[];
  annotations?: ToolAnnotations;
  run(args: never): Promise<CallToolResult>;
}

/** Booleanish, deterministically (not JS truthiness: the string "false" is false), as theirs. */
export const booleanish = z
  .union([z.boolean(), z.string(), z.number()])
  .transform((v) =>
    typeof v === "boolean" ? v : typeof v === "number" ? v !== 0 : /^(true|1|yes|on)$/i.test(v.trim()),
  );

/** A served schema and its check from one zod object, for the tools that are only ours. */
export function declared(shape: z.ZodRawShape): Pick<ToolSpec, "inputSchema" | "schema"> {
  const schema = z.object(shape);
  const { $schema: _, ...json } = z.toJSONSchema(schema, { io: "input" }) as JsonObjectSchema & { $schema?: string };
  return { inputSchema: { ...json, type: "object", properties: json.properties ?? {} }, schema };
}

export function textResult(text: string, isError = false): CallToolResult {
  return { content: [{ type: "text", text }], ...(isError ? { isError: true } : {}) };
}

/** Rename alias keys to their canonical names and drop ignored keys. */
export function normalize(spec: Pick<ToolSpec, "aliases" | "ignored">, args: unknown): unknown {
  if (args === null || typeof args !== "object" || Array.isArray(args)) return args;
  const obj = { ...(args as Record<string, unknown>) };
  for (const key of spec.ignored ?? []) delete obj[key];
  for (const [alias, canonical] of Object.entries(spec.aliases ?? {})) {
    if (alias in obj && !(canonical in obj)) {
      obj[canonical] = obj[alias];
      delete obj[alias];
    }
  }
  return obj;
}

function issues(error: z.ZodError): string {
  return error.issues
    .map((i) => (i.path.length > 0 ? `${i.path.join(".")}: ${i.message}` : i.message))
    .join("; ");
}

/** Optional hook observing every MCP tool dispatch and result (used by the session writer). */
export interface ToolCallObserver {
  onStart(tool: string, args: unknown): number;
  onEnd(id: number, text: string, isError: boolean, durationMs: number): void;
}

function resultText(result: CallToolResult): string {
  return result.content
    .map((block) => (block.type === "text" ? block.text : `[${block.type}]`))
    .join("\n");
}

/** A server serving `tools`, in order. */
export function toolServer(
  tools: ToolSpec[],
  info = { name: "wrathplus-agent", version: "0.1.0" },
  observer?: ToolCallObserver,
): Server {
  const byName = new Map(tools.map((t) => [t.name, t]));
  const server = new Server(info, { capabilities: { tools: {} } });
  server.setRequestHandler(ListToolsRequestSchema, () => ({
    tools: tools.map((t) => ({
      name: t.name,
      ...(t.title ? { title: t.title } : {}),
      description: t.description,
      inputSchema: t.inputSchema,
      ...(t.annotations ? { annotations: t.annotations } : {}),
    })),
  }));
  server.setRequestHandler(CallToolRequestSchema, async (request) => {
    const { name, arguments: args } = request.params;
    const callId = observer ? observer.onStart(name, args ?? {}) : 0;
    const started = performance.now();
    const finish = (result: CallToolResult): CallToolResult => {
      if (observer && callId > 0) {
        observer.onEnd(callId, resultText(result), Boolean(result.isError), performance.now() - started);
      }
      return result;
    };
    const spec = byName.get(name);
    if (!spec) return finish(textResult(`unknown tool: ${name}. Valid tools: ${tools.map((t) => t.name).join(", ")}.`, true));
    const normalized = normalize(spec, args ?? {});
    const parsed = spec.schema.safeParse(normalized);
    if (!parsed.success) {
      const received = JSON.stringify(normalized)?.slice(0, 200) ?? "";
      return finish(
        textResult(
          `invalid arguments for ${name}: ${issues(parsed.error)}. Received: ${received}.${spec.help ? ` ${spec.help}` : ""}`,
          true,
        ),
      );
    }
    try {
      return finish(await spec.run(parsed.data as never));
    } catch (error) {
      return finish(textResult(`tool ${name} failed: ${error instanceof Error ? error.message : String(error)}`, true));
    }
  });
  return server;
}
