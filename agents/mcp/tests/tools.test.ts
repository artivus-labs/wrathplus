import { afterAll, afterEach, beforeAll, describe, expect, test } from "bun:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { AgentClient } from "../src/client.ts";
import { configFromEnv } from "../src/index.ts";
import { existsSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { Judge } from "../src/judge.ts";
import { SampleStore, Sampler } from "../src/scorecard.ts";
import { buildTools, createServer, HELPERS, type Judging, MAX_WAIT_MS } from "../src/tools.ts";
import { FakePort, sample, scratch } from "./fixtures.ts";

const TOKEN = "test-token-0123456789";
const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3]);

interface Seen {
  method: string;
  path: string;
  query: Record<string, string>;
  auth: string | null;
  body: string;
}

/** A stand-in control port: records each request; `reply` decides the answer. */
let seen: Seen[] = [];
/** By default `/files` names a modules folder (the scratchpad checks its own against it), else `{}`. */
const answerFiles = (req: Seen): Response =>
  Response.json(req.path === "/files" ? { modules: [], folder: "/nowhere/Agent/scripts" } : {});
let reply: (req: Seen) => Response | Promise<Response> = answerFiles;
let port: ReturnType<typeof Bun.serve>;

beforeAll(() => {
  port = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    async fetch(request) {
      const url = new URL(request.url);
      const req: Seen = {
        method: request.method,
        path: url.pathname,
        query: Object.fromEntries(url.searchParams),
        auth: request.headers.get("authorization"),
        body: await request.text(),
      };
      seen.push(req);
      if (req.auth !== `Bearer ${TOKEN}`) {
        return Response.json({ error: "missing or wrong bearer token" }, { status: 401 });
      }
      return reply(req);
    },
  });
});

afterAll(() => port.stop(true));

afterEach(() => {
  seen = [];
  reply = answerFiles;
});

async function connect(baseUrl = port.url.href, token = TOKEN, longPoll = true, stateDir = scratch()): Promise<Client> {
  const server = createServer(new AgentClient(baseUrl, token), { longPoll, stateDir });
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  await server.connect(serverSide);
  const client = new Client({ name: "test", version: "0" });
  await client.connect(clientSide);
  return client;
}

async function call(name: string, args: Record<string, unknown> = {}, client?: Client) {
  const mcp = client ?? (await connect());
  return (await mcp.callTool({ name, arguments: args })) as CallToolResult;
}

function textOf(result: CallToolResult): string {
  const first = result.content[0];
  if (first?.type !== "text") throw new Error(`expected text content, got ${first?.type}`);
  return first.text;
}

describe("tools", () => {
  test("lists the tools", async () => {
    const { tools } = await (await connect()).listTools();
    // wrath-mcp's tools first (their order), then ours.
    expect(tools.map((t) => t.name)).toEqual([
      "run_snippet",
      "state_summary",
      "write_scratchpad",
      "edit_scratchpad",
      "read_file",
      "write_file",
      "edit_file",
      "delete_file",
      "list_files",
      "read_scratchpad",
      "read_events",
      "client_status",
      "take_screenshot",
      "world_point",
      "search_lua",
      "read_lua_doc",
    ]);
    expect(tools.find((t) => t.name === "run_snippet")?.description).toContain("wp.engine");
    expect(tools.find((t) => t.name === "run_snippet")?.description).toContain("3.3.5");
    expect(tools.find((t) => t.name === "read_events")?.description).toContain("next");
  });

  test("without long-polling, read_events offers no wait_ms and never waits", async () => {
    const client = await connect(port.url.href, TOKEN, false);
    const events = (await client.listTools()).tools.find((t) => t.name === "read_events");
    expect(Object.keys(events?.inputSchema.properties ?? {})).not.toContain("wait_ms");
    expect(events?.description).not.toContain("wait_ms");
    reply = () => Response.json({ events: [], next: 0, missed: 0 });
    await call("read_events", { since: 3, wait_ms: 30_000 }, client);
    expect(seen[0]?.query.wait_ms).toBeUndefined();
  });

  test("run_snippet posts the chunk as the raw body with its budget and the bearer token", async () => {
    reply = (req) => Response.json({ ok: true, values: [req.body], output: ["hi"] });
    const result = await call("run_snippet", { code: 'print("hi") return UnitName("player")', budget: 5000 });
    expect(seen).toHaveLength(1);
    expect(seen[0]).toEqual({
      method: "POST",
      path: "/lua",
      query: { budget: "5000" },
      auth: `Bearer ${TOKEN}`,
      body: 'print("hi") return UnitName("player")',
    });
    expect(result.isError).toBeFalsy();
    // wrath-mcp's snippet layout: verdict and time, the values, then the console.
    expect(textOf(result)).toMatch(/^ok \(\d+ms\)\n=> "print\(\\"hi\\"\) return UnitName\(\\"player\\"\)"\n--- console ---\n\[log\] hi$/);
  });

  test("run_snippet takes language lua (the default) and nothing else, and their aliases for code", async () => {
    reply = () => Response.json({ ok: true, values: [3, "x", null], output: [] });
    expect(textOf(await call("run_snippet", { code: "return 3", language: "lua" }))).toMatch(/^ok \(\d+ms\)\n=> 3, "x", null$/);
    const ts = await call("run_snippet", { code: "1", language: "typescript" });
    expect(ts.isError).toBe(true);
    expect(textOf(ts)).toContain("invalid arguments for run_snippet");
    expect(textOf(ts)).toContain('run_snippet expects { code: string, language?: "lua"');
    for (const alias of ["cmd", "snippet", "source", "script", "ts"]) {
      expect((await call("run_snippet", { [alias]: "return 1" })).isError, alias).toBeFalsy();
    }
    expect(seen.map((s) => s.body)).toEqual(["return 3", ...Array(5).fill("return 1")]);
    // Strict: an unknown key is refused, not dropped.
    expect((await call("run_snippet", { code: "return 1", nope: 1 })).isError).toBe(true);
    reply = () => Response.json({ ok: true, values: [], output: [] });
    expect(textOf(await call("run_snippet", { code: "x = 1" }))).toMatch(/^ok \(\d+ms\)$/);
  });

  test("run_snippet without a budget sends no query, and a Lua error is a tool error", async () => {
    reply = () => Response.json({ ok: false, error: "attempt to call a nil value", output: [] });
    const result = await call("run_snippet", { code: "nope()" });
    expect(seen[0]?.query).toEqual({});
    expect(result.isError).toBe(true);
    expect(textOf(result)).toMatch(/^error \(\d+ms\)\nattempt to call a nil value$/);
  });

  test("take_screenshot returns PNG image content, default scale 0.5", async () => {
    reply = () => new Response(PNG, { headers: { "Content-Type": "image/png" } });
    const result = await call("take_screenshot");
    expect(seen[0]).toMatchObject({ method: "GET", path: "/screenshot", query: { scale: "0.5" } });
    expect(seen[0]?.auth).toBe(`Bearer ${TOKEN}`);
    expect(result.isError).toBeFalsy();
    expect(result.content).toEqual([
      { type: "image", mimeType: "image/png", data: Buffer.from(PNG).toString("base64") },
    ]);
  });

  test("take_screenshot adds its frame as text beside the image", async () => {
    const frame = { frame: 7, width: 640, height: 360, camera: { x: 1, yaw: 0.5 }, player: null };
    reply = () =>
      new Response(PNG, { headers: { "Content-Type": "image/png", "X-Agent-Frame": JSON.stringify(frame) } });
    const result = await call("take_screenshot");
    expect(result.content).toEqual([
      { type: "image", mimeType: "image/png", data: Buffer.from(PNG).toString("base64") },
      { type: "text", text: JSON.stringify(frame) },
    ]);
  });

  test("world_point asks for the pixel of a frame and passes a refusal on", async () => {
    reply = () => Response.json({ frame: 7, x: 1, y: 2, z: 3, hit: "wmo", distance: 12.5 });
    const result = await call("world_point", { u: 100.5, v: 40, frame: 7 });
    expect(seen[0]).toMatchObject({ method: "GET", path: "/point", query: { u: "100.5", v: "40", frame: "7" } });
    expect(JSON.parse(textOf(result))).toMatchObject({ hit: "wmo", x: 1 });
    reply = () => Response.json({ error: "no frame 2: only the last 16 screenshots are kept" }, { status: 404 });
    const gone = await call("world_point", { u: 1, v: 1, frame: 2 });
    expect(gone.isError).toBe(true);
    expect(textOf(gone)).toContain("no frame 2");
  });

  test("take_screenshot passes an explicit scale and maps a JSON error", async () => {
    reply = () => Response.json({ error: "frame conversion: bad" }, { status: 500 });
    const result = await call("take_screenshot", { scale: 1 });
    expect(seen[0]?.query).toEqual({ scale: "1" });
    expect(result.isError).toBe(true);
    expect(textOf(result)).toContain("HTTP 500: frame conversion: bad");
  });

  test("read_events sends since/wait_ms/limit and returns the JSON", async () => {
    const body = { events: [{ seq: 4, time: 1.5, event: "PLAYER_LOGIN", args: [] }], next: 5, missed: 0 };
    reply = () => Response.json(body);
    const result = await call("read_events", { since: 3, wait_ms: 2000, limit: 10 });
    expect(seen[0]).toMatchObject({
      method: "GET",
      path: "/events",
      query: { since: "3", wait_ms: "2000", limit: "10" },
      auth: `Bearer ${TOKEN}`,
    });
    expect(JSON.parse(textOf(result))).toEqual(body);
  });

  test("read_events without since sends none: the port reads from now", async () => {
    reply = () => Response.json({ events: [], next: 7801, missed: 0 });
    const result = await call("read_events");
    expect(seen[0]?.query).toEqual({});
    expect(JSON.parse(textOf(result))).toEqual({ events: [], next: 7801, missed: 0 });
    // The whole buffer is asked for by name: since 0.
    await call("read_events", { since: 0 });
    expect(seen[1]?.query).toEqual({ since: "0" });
  });

  test("read_events passes names and exclude as comma-separated lists", async () => {
    reply = () => Response.json({ events: [], next: 9, missed: 0 });
    await call("read_events", { since: 4, names: ["AGENT_", "CHAT_MSG_", "PLAYER_DEAD"], exclude: ["AGENT_LUA"], limit: 20 });
    expect(seen[0]?.query).toEqual({
      since: "4",
      names: "AGENT_,CHAT_MSG_,PLAYER_DEAD",
      exclude: "AGENT_LUA",
      limit: "20",
    });
    // On the wire the commas are escaped, which the port undoes.
    await call("read_events", { names: [], exclude: [] });
    expect(seen[1]?.query).toEqual({});
    const refused = await call("read_events", { names: [""] });
    expect(refused.isError).toBe(true);
    expect(seen).toHaveLength(2);
  });

  test("read_events caps wait_ms under a host's 30 s tool timeout, and says so", async () => {
    expect(MAX_WAIT_MS).toBe(25_000);
    reply = () => Response.json({ events: [], next: 3, missed: 0 });
    await call("read_events", { since: 3, wait_ms: 30_000, names: ["AGENT_"] });
    expect(seen[0]?.query).toEqual({ since: "3", wait_ms: "25000", names: "AGENT_" });
    await call("read_events", { since: 3, wait_ms: 1_000 });
    expect(seen[1]?.query.wait_ms).toBe("1000");
    const events = (await (await connect()).listTools()).tools.find((t) => t.name === "read_events");
    expect(events?.description).toContain("at most 25000 ms");
    expect(events?.description).toContain("default 100");
    expect(events?.description).toContain("since=0");
  });

  test("every description opens with a sentence that stands alone inside 100 characters", async () => {
    const { tools } = await (await connect()).listTools();
    expect(tools).toHaveLength(16);
    for (const tool of tools) {
      const opening = (tool.description ?? "").split(/(?<=\.)\s/)[0] ?? "";
      expect(opening.length, `${tool.name}: ${opening}`).toBeGreaterThan(30);
      expect(opening.length, `${tool.name}: ${opening}`).toBeLessThanOrEqual(100);
      expect(opening.endsWith("."), `${tool.name}: ${opening}`).toBe(true);
    }
  });

  test("run_snippet carries the helper reference, compact", async () => {
    const lua = (await (await connect()).listTools()).tools.find((t) => t.name === "run_snippet");
    expect(lua?.description).toContain(HELPERS);
    expect(HELPERS.length).toBeLessThanOrEqual(1500);
    for (const helper of [
      "AgentNearby(",
      "AgentPosition()",
      "AgentMoveTo(",
      "AgentWalk()",
      "AGENT_WALK_DONE",
      "AgentInteract(",
      "AgentTarget(",
      "Combat.engage(",
      "AGENT_COMBAT_DONE",
      "Combat.engaged(",
      "Quests.pick_up()",
      "Quests.hand_in()",
      "AGENT_QUESTS_DONE(kind asked, picked, handed)",
      "Quests.list()",
      "Move.to(",
      "Move.follow(",
      "Goals.on",
      "Goals.list()",
      "Goals.facts()",
      "Goals.push{",
      "Goals.hold{",
      "Agent.activity()",
      "StopCinematic()",
    ]) {
      expect(HELPERS, helper).toContain(helper);
    }
    // The walk's statuses and the fight's outcomes, as the client's Lua spells them.
    expect(HELPERS).toContain("idle|routing|walking|arrived|stopped|failed|stuck");
    expect(HELPERS).toContain("killed|lost|stopped|died|fled|no_progress");
  });

  test("client_status says what a null player and cinematic mean", async () => {
    const status = (await (await connect()).listTools()).tools.find((t) => t.name === "client_status");
    expect(status?.description).toContain("player is null");
    expect(status?.description).toContain("cinematic is true");
    expect(status?.description).toContain("StopCinematic()");
  });

  test("client_status gets /status", async () => {
    const body = { state: "InWorld", in_world: true, ui_ready: true, cinematic: false, time: 12.5, player: { name: "Jev" } };
    reply = () => Response.json(body);
    const result = await call("client_status");
    expect(seen[0]).toMatchObject({ method: "GET", path: "/status", query: {}, auth: `Bearer ${TOKEN}`, body: "" });
    expect(JSON.parse(textOf(result))).toEqual(body);
  });
});

describe("errors", () => {
  test("401 is a tool error with the server's text", async () => {
    const result = await call("client_status", {}, await connect(port.url.href, "wrong-token-0123456789"));
    expect(result.isError).toBe(true);
    expect(textOf(result)).toContain("HTTP 401: missing or wrong bearer token");
    expect(textOf(result)).not.toContain("wrong-token-0123456789");
  });

  test("504 is a tool error with the server's text", async () => {
    reply = () => Response.json({ error: "the game did not answer in time" }, { status: 504 });
    const result = await call("run_snippet", { code: "return 1" });
    expect(result.isError).toBe(true);
    expect(textOf(result)).toContain("HTTP 504: the game did not answer in time");
  });

  test("connection refused says the client may not be running", async () => {
    const closed = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => new Response() });
    const url = closed.url.href;
    await closed.stop(true);
    const result = await call("client_status", {}, await connect(url));
    expect(result.isError).toBe(true);
    expect(textOf(result)).toContain("could not reach the WrathPlus client");
    expect(textOf(result)).toContain("may not be running");
  });
});

describe("configFromEnv", () => {
  test("accepts a URL and token", () => {
    expect(configFromEnv({ WRATHPLUS_AGENT_URL: "http://127.0.0.1:17950", WRATHPLUS_AGENT_TOKEN: TOKEN })).toEqual({
      url: "http://127.0.0.1:17950",
      token: TOKEN,
    });
  });

  test("reads the token from WRATHPLUS_AGENT_TOKEN_FILE, never echoing it", () => {
    const env = { WRATHPLUS_AGENT_URL: "http://127.0.0.1:17950", WRATHPLUS_AGENT_TOKEN_FILE: "/secret/token" };
    expect(configFromEnv(env, (path) => (path === "/secret/token" ? `${TOKEN}\n` : ""))).toEqual({
      url: "http://127.0.0.1:17950",
      token: TOKEN,
    });
    expect(() => configFromEnv(env, () => " \n")).toThrow(/TOKEN_FILE is empty/);
    expect(() =>
      configFromEnv(env, () => {
        throw Object.assign(new Error("nope"), { code: "ENOENT" });
      }),
    ).toThrow(/could not be read \(ENOENT\)/);
    // The variable wins over the file.
    expect(configFromEnv({ ...env, WRATHPLUS_AGENT_TOKEN: TOKEN }, () => "other").token).toBe(TOKEN);
  });

  test("names every missing variable", () => {
    expect(() => configFromEnv({})).toThrow(/WRATHPLUS_AGENT_URL.*WRATHPLUS_AGENT_TOKEN/);
  });

  test("rejects a non-http URL without echoing the token", () => {
    let message = "";
    try {
      configFromEnv({ WRATHPLUS_AGENT_URL: "ftp://x", WRATHPLUS_AGENT_TOKEN: TOKEN });
    } catch (error) {
      message = (error as Error).message;
    }
    expect(message).toContain("not an http(s) URL");
    expect(message).not.toContain(TOKEN);
  });
});

/** A control port holding modules in memory, `loaded` being those the Lua VM has required. */
function modulesPort(
  files: Map<string, string>,
  loaded = new Set<string>(),
  failReload = false,
  opts: { stopErrors?: Map<string, string>; luaError?: string; luaStatus?: number } = {},
) {
  return (req: Seen): Response => {
    if (req.path === "/files") return Response.json({ modules: [...files.keys()].sort(), folder: "/home/wp/Agent/scripts" });
    if (req.path === "/lua") {
      if (opts.luaStatus) return Response.json({ error: "vm unavailable" }, { status: opts.luaStatus });
      if (opts.luaError) return Response.json({ ok: false, error: opts.luaError, output: [] });
      const unloadName = /AgentUnload\("([^"]+)"\)/.exec(req.body)?.[1];
      if (unloadName) {
        if (!loaded.has(unloadName)) return Response.json({ ok: true, values: ["not loaded"], output: [] });
        loaded.delete(unloadName);
        const stopErr = opts.stopErrors?.get(unloadName);
        if (stopErr) return Response.json({ ok: true, values: ["stop_error", stopErr], output: [] });
        return Response.json({ ok: true, values: ["unloaded"], output: [] });
      }
      const name = /__wp_loaded\["([^"]+)"\]/.exec(req.body)?.[1] ?? "";
      if (!loaded.has(name)) return Response.json({ ok: true, values: ["not loaded"], output: [] });
      if (failReload) return Response.json({ ok: false, error: `[string "@agent/${name}.lua"]:1: unexpected symbol`, output: [] });
      const reloadStopErr = opts.stopErrors?.get(name);
      if (reloadStopErr) return Response.json({ ok: true, values: ["reloaded_stop_error", reloadStopErr], output: [] });
      return Response.json({ ok: true, values: ["reloaded"], output: [] });
    }
    const name = decodeURIComponent(req.path.slice("/files/".length));
    if (req.method === "PUT") {
      files.set(name, req.body);
      return Response.json({ saved: name, bytes: req.body.length });
    }
    if (!files.has(name)) return Response.json({ error: `no module ${name}` }, { status: 404 });
    if (req.method === "DELETE") {
      files.delete(name);
      return Response.json({ deleted: name });
    }
    return new Response(files.get(name), { headers: { "content-type": "text/plain" } });
  };
}

describe("file tools over Lua modules", () => {
  test("the parity tools' extended schemas: types, bounds, required fields and strictness", async () => {
    const { tools } = await (await connect()).listTools();
    // Descriptions aside, each served schema as a whole: upstream's, with our additions marked.
    const bare = (name: string) =>
      JSON.parse(JSON.stringify(tools.find((t) => t.name === name)?.inputSchema), (key, value) => (key === "description" ? undefined : value));
    const strict = (properties: Record<string, unknown>, required?: string[]) => ({
      type: "object",
      properties,
      ...(required ? { required } : {}),
      additionalProperties: false,
    });
    const str = { type: "string" };
    const flag = { type: "boolean" };
    expect(bare("run_snippet")).toEqual(
      strict({ code: str, language: { type: "string", enum: ["lua"] }, budget: { type: "integer", exclusiveMinimum: 0 } }, ["code"]),
    );
    expect(bare("state_summary")).toEqual(strict({}));
    expect(bare("write_scratchpad")).toEqual(strict({ content: str }, ["content"]));
    expect(bare("edit_scratchpad")).toEqual(strict({ old: str, new: str, replaceAll: flag }, ["old", "new"]));
    expect(bare("read_file")).toEqual(
      strict({ path: str, offset: { type: "integer", minimum: 1 }, limit: { type: "integer", minimum: 1 } }, ["path"]),
    );
    expect(bare("write_file")).toEqual(strict({ path: str, content: str }, ["path", "content"]));
    expect(bare("edit_file")).toEqual(strict({ path: str, old: str, new: str, replaceAll: flag }, ["path", "old", "new"]));
    expect(bare("delete_file")).toEqual(strict({ path: str }, ["path"]));
  });

  test("the parity tools' aliases, ignored keys and defaults are upstream's", () => {
    const specs = buildTools(new AgentClient(port.url.href, TOKEN));
    const spec = (name: string) => specs.find((t) => t.name === name)!;
    const path = { file: "path", file_path: "path", filePath: "path" };
    const edit = {
      old_string: "old", oldString: "old", old_text: "old", search: "old",
      new_string: "new", newString: "new", new_text: "new", replace: "new",
      replace_all: "replaceAll", replaceall: "replaceAll",
    };
    expect(spec("run_snippet").aliases).toEqual({ cmd: "code", snippet: "code", source: "code", script: "code", ts: "code" });
    expect(spec("state_summary").aliases).toBeUndefined();
    expect(spec("write_scratchpad").aliases).toEqual({ text: "content", markdown: "content" });
    expect(spec("edit_scratchpad").aliases).toEqual(edit);
    expect(spec("write_scratchpad").ignored).toEqual(["path", "file"]);
    expect(spec("edit_scratchpad").ignored).toEqual(["path", "file"]);
    expect(spec("read_file").aliases).toEqual({ ...path, start: "offset", from: "offset", line: "offset", lines: "limit", count: "limit" });
    expect(spec("write_file").aliases).toEqual({ ...path, text: "content", code: "content" });
    expect(spec("edit_file").aliases).toEqual({ ...path, ...edit });
    expect(spec("delete_file").aliases).toEqual(path);
    // Defaults, and the deterministic coercions: "false" is false, numeric strings are numbers.
    const parse = (name: string, args: unknown) => spec(name).schema.safeParse(args);
    expect(parse("run_snippet", { code: "1" }).data).toEqual({ code: "1", language: "lua" });
    expect(parse("run_snippet", { code: "1", budget: "500" }).data).toEqual({ code: "1", language: "lua", budget: 500 });
    expect(parse("run_snippet", { code: "" }).success).toBe(false);
    expect(parse("run_snippet", { code: "1", budget: 0 }).success).toBe(false);
    expect(parse("edit_scratchpad", { old: "a", new: "b" }).data).toEqual({ old: "a", new: "b", replaceAll: false });
    expect(parse("edit_file", { path: "a.lua", old: "a", new: "b", replaceAll: "false" }).data).toMatchObject({ replaceAll: false });
    expect(parse("edit_file", { path: "a.lua", old: "a", new: "b", replaceAll: 1 }).data).toMatchObject({ replaceAll: true });
    expect(parse("read_file", { path: "a.lua", offset: "3", limit: 2 }).data).toEqual({ path: "a.lua", offset: 3, limit: 2 });
    expect(parse("read_file", { path: "a.lua", offset: 0 }).success).toBe(false);
    expect(parse("read_file", { path: "a.lua", limit: 1.5 }).success).toBe(false);
    expect(parse("state_summary", { x: 1 }).success).toBe(false);
  });

  test("a .lua path is a module: grind/loop.lua is grind.loop; a write creates, then rewrites", async () => {
    const files = new Map<string, string>();
    reply = modulesPort(files);
    const client = await connect();
    const created = await call("write_file", { path: "grind/loop.lua", content: "return {}" }, client);
    expect(textOf(created)).toBe('created grind/loop.lua (9 chars); grind.loop is not loaded: require("grind.loop") loads it');
    expect(files.get("grind.loop")).toBe("return {}");
    expect(textOf(await call("write_file", { file_path: "./grind/loop.lua", text: "return 1" }, client))).toStartWith("wrote grind/loop.lua (8 chars)");
    expect(textOf(await call("list_files", {}, client))).toBe("grind/loop.lua");
    expect(textOf(await call("read_file", { path: "grind/loop.lua" }, client))).toBe("return 1");
  });

  test("a write or edit reloads a loaded module, and says when the reload failed", async () => {
    const files = new Map([["autoexec", "print(1)\n"]]);
    reply = modulesPort(files, new Set(["autoexec"]));
    const client = await connect();
    const wrote = await call("write_file", { path: "autoexec.lua", content: "print(2)\n" }, client);
    expect(wrote.isError).toBeFalsy();
    expect(textOf(wrote)).toBe("wrote autoexec.lua (9 chars); autoexec was loaded and is reloaded");
    expect(seen.find((s) => s.path === "/lua")?.body).toContain('AgentReload("autoexec")');
    reply = modulesPort(files, new Set(["autoexec"]), true);
    const edited = await call("edit_file", { path: "autoexec.lua", old: "2", new: "3(" }, client);
    expect(edited.isError).toBe(true);
    expect(textOf(edited)).toStartWith("edited autoexec.lua (1 replacement) (10 chars), but reloading autoexec failed, so it is not loaded now: ");
    expect(files.get("autoexec")).toBe("print(3()\n");
    reply = modulesPort(files, new Set(["autoexec"]), false, { stopErrors: new Map([["autoexec", "stop boom"]]) });
    const leakyReload = await call("write_file", { path: "autoexec.lua", content: "print(4)\n" }, client);
    expect(leakyReload.isError).toBeFalsy();
    expect(textOf(leakyReload)).toContain("autoexec was reloaded, but the previous instance's stop() failed (stop boom)");
    expect(textOf(leakyReload)).toContain("callbacks or frames it registered may still be running");
  });

  test("read_file returns a line range under a header", async () => {
    reply = modulesPort(new Map([["a", "one\ntwo\nthree\n"]]));
    const client = await connect();
    expect(textOf(await call("read_file", { path: "a.lua", offset: 2, limit: 1 }, client))).toBe("a.lua, lines 2-2 of 3:\ntwo");
    expect(textOf(await call("read_file", { path: "a.lua", start: "2" }, client))).toBe("a.lua, lines 2-3 of 3:\ntwo\nthree");
    const past = await call("read_file", { path: "a.lua", offset: 9 }, client);
    expect(past.isError).toBe(true);
    expect(textOf(past)).toBe("a.lua has 3 lines; offset 9 is past its end");
  });

  test("paths that name no module are refused before the port is asked", async () => {
    const client = await connect();
    for (const [path, why] of [
      ["", "path is empty"],
      ["/etc/passwd.lua", "is absolute"],
      ["../x.lua", "contains .."],
      ["a\\b.lua", "the separator is /"],
      ["grind/", "names a directory"],
      ["main.ts", "is a TypeScript file"],
      ["notes.md", "is not a .lua file"],
      ["grind.loop.lua", "names no module"],
      ["my-mod.lua", "names no module"],
    ] as const) {
      const result = await call("read_file", { path }, client);
      expect(result.isError, path).toBe(true);
      expect(textOf(result), path).toContain(why);
    }
    expect(seen).toEqual([]);
  });

  test("a missing file is refused with the files there are; edit refusals are theirs", async () => {
    const files = new Map([["a", "x = 1\nx = 1\n"]]);
    reply = modulesPort(files);
    const client = await connect();
    const missing = await call("read_file", { path: "b.lua" }, client);
    expect(textOf(missing)).toBe("no such file: b.lua. Files: a.lua.");
    const refusals = [
      [{ path: "b.lua", old: "x", new: "y" }, "b.lua does not exist; create it with write_file"],
      [{ path: "a.lua", old: "", new: "y" }, "old was empty, so there is nothing to match; to replace a whole file use write_file"],
      [{ path: "a.lua", old: "x", new: "x" }, "old and new are the same text, so this edit would change nothing"],
      [{ path: "a.lua", old: "zz", new: "y" }, "old was not found in a.lua; copy the text exactly, whitespace included (read_file shows the file as it is now)"],
      [{ path: "a.lua", old: "x = 1", new: "y" }, "old matches 2 places in a.lua, at lines 1, 2; include more surrounding text or set replaceAll"],
    ] as const;
    for (const [args, text] of refusals) {
      const result = await call("edit_file", args, client);
      expect(result.isError).toBe(true);
      expect(textOf(result)).toBe(text);
    }
    expect(files.get("a")).toBe("x = 1\nx = 1\n");
    const all = await call("edit_file", { file: "a.lua", old_string: "x = 1", new_string: "y = 2", replace_all: "true" }, client);
    expect(textOf(all)).toStartWith("edited a.lua (2 replacements) (12 chars)");
    expect(files.get("a")).toBe("y = 2\ny = 2\n");
  });

  test("a write past a file's or the files' limit is refused and nothing is written", async () => {
    const files = new Map([["big", "x".repeat(30_000)]]);
    reply = modulesPort(files);
    const client = await connect();
    const long = await call("write_file", { path: "a.lua", content: "y".repeat(32_001) }, client);
    expect(textOf(long)).toBe("a.lua would be 32001 chars, over the 32000-char limit of a file. Nothing was written.");
    for (let i = 0; i < 34; i++) files.set(`m${i}`, "z".repeat(30_000));
    const total = await call("write_file", { path: "a.lua", content: "y".repeat(10) }, client);
    expect(total.isError).toBe(true);
    expect(textOf(total)).toBe("your files would total 1050010 bytes, over their 1048576-byte limit. Nothing was written.");
    expect(files.has("a")).toBe(false);
  });

  test("delete_file removes the module, stops and unloads it if loaded, and refuses a missing one", async () => {
    const files = new Map([
      ["grind.loop", "return {}"],
      ["grind.active", "return { stop = function() end }"],
    ]);
    const loaded = new Set(["grind.active"]);
    reply = modulesPort(files, loaded);
    const client = await connect();
    expect(textOf(await call("delete_file", { path: "grind/loop.lua" }, client))).toBe("deleted grind/loop.lua");
    expect(textOf(await call("delete_file", { path: "grind/active.lua" }, client))).toBe(
      "deleted grind/active.lua; grind.active was stopped and unloaded",
    );
    expect(files.size).toBe(0);
    expect(loaded.size).toBe(0);
    const again = await call("delete_file", { path: "grind/loop.lua" }, client);
    expect(again.isError).toBe(true);
    expect(textOf(again)).toBe("no such file: grind/loop.lua. You have no files yet.");
  });

  test("delete_file reports partial success when stop() throws, Lua errors, or unload transport fails", async () => {
    // 1) stop() throws during AgentUnload: file deleted and unloaded, error and surviving-callback warning disclosed.
    const files1 = new Map([["grind.leaky", 'return { stop = function() error("stop boom") end }']]);
    const loaded1 = new Set(["grind.leaky"]);
    reply = modulesPort(files1, loaded1, false, { stopErrors: new Map([["grind.leaky", "stop boom"]]) });
    const client = await connect();
    const leaky = await call("delete_file", { path: "grind/leaky.lua" }, client);
    expect(leaky.isError).toBeFalsy();
    expect(textOf(leaky)).toContain("deleted grind/leaky.lua");
    expect(textOf(leaky)).toContain("stop() failed (stop boom)");
    expect(textOf(leaky)).toContain("callbacks or frames it registered may still be running");
    expect(files1.size).toBe(0);
    expect(loaded1.size).toBe(0);

    // 2) Lua execution error ({ ok: false, error }) during unload.
    const files2 = new Map([["grind.luaerr", "return {}"]]);
    reply = modulesPort(files2, new Set(["grind.luaerr"]), false, { luaError: "VM budget exceeded" });
    const luaErr = await call("delete_file", { path: "grind/luaerr.lua" }, client);
    expect(luaErr.isError).toBeFalsy();
    expect(textOf(luaErr)).toContain("deleted grind/luaerr.lua, but unloading grind.luaerr failed (VM budget exceeded)");
    expect(textOf(luaErr)).toContain("may still be running");
    expect(files2.size).toBe(0);

    // 3) Transport / HTTP failure when reaching /lua during unload.
    const files3 = new Map([["grind.neterr", "return {}"]]);
    reply = modulesPort(files3, new Set(["grind.neterr"]), false, { luaStatus: 503 });
    const netErr = await call("delete_file", { path: "grind/neterr.lua" }, client);
    expect(netErr.isError).toBeFalsy();
    expect(textOf(netErr)).toContain("deleted grind/neterr.lua, but could not unload grind.neterr");
    expect(textOf(netErr)).toContain("503");
    expect(textOf(netErr)).toContain("may still be running");
    expect(files3.size).toBe(0);
  });
});

describe("file mutations on one workspace run one at a time", () => {
  /** modulesPort with every module read held back a while, so unserialised mutations interleave. */
  const slow = (files: Map<string, string>, ms = 15, loaded = new Set<string>()) => {
    const port = modulesPort(files, loaded);
    return async (req: Seen): Promise<Response> => {
      if (req.method === "GET" && req.path.startsWith("/files/")) await Bun.sleep(ms);
      return port(req);
    };
  };

  test("concurrent edits of different text in one file keep both changes", async () => {
    const files = new Map([["grind.loop", "alpha beta gamma"]]);
    reply = slow(files);
    const client = await connect();
    const results = await Promise.all([
      call("edit_file", { path: "grind/loop.lua", old: "alpha", new: "ALPHA" }, client),
      call("edit_file", { path: "grind/loop.lua", old: "beta", new: "BETA" }, client),
      call("edit_file", { path: "grind/loop.lua", old: "gamma", new: "GAMMA" }, client),
    ]);
    expect(results.map((r) => r.isError ?? false)).toEqual([false, false, false]);
    expect(files.get("grind.loop")).toBe("ALPHA BETA GAMMA");
  });

  test("concurrent writes near the files' limit cannot jointly pass it", async () => {
    // 1,030,000 bytes held: room for one more 10,000-char file, not two.
    const files = new Map<string, string>();
    for (let i = 0; i < 103; i++) files.set(`m${i}`, "z".repeat(10_000));
    reply = slow(files, 1);
    const client = await connect();
    const results = await Promise.all([
      call("write_file", { path: "a.lua", content: "a".repeat(10_000) }, client),
      call("write_file", { path: "b.lua", content: "b".repeat(10_000) }, client),
    ]);
    expect(results.filter((r) => !r.isError)).toHaveLength(1);
    expect(textOf(results.find((r) => r.isError)!)).toBe("your files would total 1050000 bytes, over their 1048576-byte limit. Nothing was written.");
    const total = [...files.values()].reduce((n, s) => n + s.length, 0);
    expect(total).toBe(1_040_000);
  });

  test("a failed mutation frees the queue: a port error, then a failed reload", async () => {
    const files = new Map([["a", "x = 1"]]);
    const port = modulesPort(files, new Set(["a"]));
    let failPut = true;
    let failLua = false;
    reply = (req) => {
      if (req.method === "PUT" && failPut) return Response.json({ error: "disk full" }, { status: 500 });
      if (req.path === "/lua" && failLua) return Response.json({ ok: false, error: "syntax error", output: [] });
      return port(req);
    };
    const client = await connect();
    const broken = await call("edit_file", { path: "a.lua", old: "1", new: "2" }, client);
    expect(broken.isError).toBe(true);
    expect(textOf(broken)).toContain("HTTP 500: disk full");
    failPut = false;
    failLua = true;
    const reloadFailed = await call("write_file", { path: "a.lua", content: "x = 3" }, client);
    expect(reloadFailed.isError).toBe(true);
    failLua = false;
    const [edited, deleted] = await Promise.all([
      call("edit_file", { path: "a.lua", old: "3", new: "4" }, client),
      call("delete_file", { path: "a.lua" }, client),
    ]);
    expect(textOf(edited)).toStartWith("edited a.lua (1 replacement)");
    expect(textOf(deleted)).toBe("deleted a.lua; a was stopped and unloaded");
    expect(files.size).toBe(0);
  });
});

describe("the scratchpad", () => {
  test("one pad per server's state folder, shared by every connection to it, read back with read_scratchpad", async () => {
    const dir = scratch();
    const a = await connect(port.url.href, TOKEN, true, dir);
    const b = await connect(port.url.href, TOKEN, true, dir);
    expect(textOf(await call("read_scratchpad", {}, a))).toBe("The scratchpad is empty: write_scratchpad starts it.");
    expect(textOf(await call("write_scratchpad", { content: "# plan\n- grind\n" }, a))).toBe("written (15 chars)");
    expect(readFileSync(join(dir, "scratchpad.md"), "utf8")).toBe("# plan\n- grind\n");
    expect(textOf(await call("edit_scratchpad", { old: "grind", new: "quest" }, b))).toBe("edited (1 replacement; 15 chars, 2 lines)");
    expect(readFileSync(join(dir, "scratchpad.md"), "utf8")).toBe("# plan\n- quest\n");
    // A new connection (a new session) gets it back.
    expect(textOf(await call("read_scratchpad", {}, await connect(port.url.href, TOKEN, true, dir)))).toBe("# plan\n- quest\n");
    // The client is asked only where its modules folder is, once per server.
    expect(seen.map((s) => `${s.method} ${s.path}`)).toEqual(["GET /files", "GET /files", "GET /files"]);
  });

  test("without a configured folder it lives beside the modules folder", async () => {
    const home = scratch();
    reply = () => Response.json({ modules: [], folder: join(home, "Agent", "scripts") });
    const server = createServer(new AgentClient(port.url.href, TOKEN));
    const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
    await server.connect(serverSide);
    const client = new Client({ name: "test", version: "0" });
    await client.connect(clientSide);
    await call("write_scratchpad", { content: "x" }, client);
    expect(readFileSync(join(home, "Agent", "mcp", "scratchpad.md"), "utf8")).toBe("x");
    expect(statSync(join(home, "Agent", "mcp")).mode & 0o777).toBe(0o700);
  });

  test("a configured folder inside the modules folder is refused, as the default would be", async () => {
    const home = scratch();
    const modules = join(home, "Agent", "scripts");
    reply = () => Response.json({ modules: [], folder: modules });
    const client = await connect(port.url.href, TOKEN, true, join(modules, "pad"));
    for (const [name, args] of [["write_scratchpad", { content: "x" }], ["read_scratchpad", {}]] as const) {
      const result = await call(name, args, client);
      expect(result.isError, name).toBe(true);
      expect(textOf(result), name).toContain("is inside the agent's modules folder");
      expect(textOf(result), name).toContain("WRATHPLUS_MCP_STATE_DIR");
    }
    expect(existsSync(join(modules, "pad"))).toBe(false);
  });

  test("their refusals, word for word but the one that would be false here, and their aliases and ignored keys", async () => {
    const client = await connect();
    expect(textOf(await call("write_scratchpad", { markdown: "a a b", path: "notes.md" }, client))).toBe("written (5 chars)");
    const refusals = [
      [{ old: "", new: "x" }, "edit_scratchpad: old was empty. There is nothing to match — use write_scratchpad to start a pad, then edit it."],
      [{ old: "a", new: "a" }, "edit_scratchpad: old and new are the same text, so this edit would change nothing."],
      // Theirs ends "The scratchpad as last written is in this turn's context.", which their harness
      // makes true and ours does not.
      [{ old: "zz", new: "x" }, "edit_scratchpad: old was not found in the scratchpad; copy the text exactly, whitespace included. read_scratchpad shows the scratchpad as it is now."],
      [{ old: "a", new: "x" }, "edit_scratchpad: old matches 2 places; include more surrounding text or set replaceAll."],
      [{ old: "b", new: "y".repeat(32_000) }, "edit_scratchpad refused: the scratchpad would be 32004 chars, over its 32000-char cap. Nothing was saved. Condense the scratchpad, then try again."],
    ] as const;
    for (const [args, text] of refusals) {
      const result = await call("edit_scratchpad", args, client);
      expect(result.isError).toBe(true);
      expect(textOf(result)).toBe(text);
    }
    expect(textOf(await call("edit_scratchpad", { oldString: "a", newString: "c", replaceAll: "yes" }, client))).toBe("edited (2 replacements; 5 chars, 1 lines)");
    const over = await call("write_scratchpad", { content: "x".repeat(32_001) }, client);
    expect(textOf(over)).toBe("write_scratchpad refused: the scratchpad would be 32001 chars, over its 32000-char cap. Nothing was saved. Condense the scratchpad, then try again.");
    const bad = await call("write_scratchpad", {}, client);
    expect(bad.isError).toBe(true);
    expect(textOf(bad)).toEndWith("write_scratchpad expects { content: string } — the full new scratchpad markdown.");
  });
});

describe("state_summary", () => {
  test("their top-level keys from status, one Lua read and the event cursor", async () => {
    const player = { name: "Jev", level: 5 };
    reply = (req) =>
      req.path === "/status"
        ? Response.json({ state: "InWorld", in_world: true, player })
        : req.path === "/events"
          ? Response.json({ events: [], next: 42, missed: 0 })
          : Response.json({
              ok: true,
              values: [{ xp: { value: 10, nextLevel: 400 }, money: 47_623, gear: { broken: 1, low: 0, worst: [{ slot: 16, name: "Main Hand", cur: 0, max: 50 }] }, questLog: [{ slot: 1, questId: 7, title: "Q" }], recent: ["1.0 CHAT_MSG_SAY hi"], move: {} }],
              output: [],
            });
    const summary = JSON.parse(textOf(await call("state_summary")));
    expect(Object.keys(summary)).toEqual(["sessionLive", "self", "xp", "money", "gear", "questLog", "eventCount", "lastSeq", "observation", "move"]);
    expect(summary).toMatchObject({ sessionLive: true, self: player, money: 47_623, lastSeq: 41, eventCount: 41, observation: { connected: true, recent: ["1.0 CHAT_MSG_SAY hi"] } });
    expect(summary.gear).toEqual({ broken: 1, low: 0, worst: [{ slot: 16, name: "Main Hand", cur: 0, max: 50 }], line: "Gear: 1 item broken (0 durability) (Main Hand 0/50); you have 4g 76s 23c." });
    expect(seen.map((s) => `${s.method} ${s.path}`)).toEqual(["GET /status", "GET /events", "POST /lua"]);
    expect(seen[1]?.query).toEqual({ limit: "1" });
  });

  test("out of the world it reads no Lua", async () => {
    reply = (req) => (req.path === "/status" ? Response.json({ state: "CharSelect", in_world: false, player: null }) : Response.json({ events: [], next: 1, missed: 0 }));
    const summary = JSON.parse(textOf(await call("state_summary")));
    expect(summary).toMatchObject({ sessionLive: false, self: null, xp: null, money: null, gear: null, questLog: [], move: null });
    expect(seen.some((s) => s.path === "/lua")).toBe(false);
  });
});

describe("the old names", () => {
  test("are gone: neither listed nor callable", async () => {
    const client = await connect();
    const names = (await client.listTools()).tools.map((t) => t.name);
    for (const old of ["lua", "events", "status", "modules", "save_module", "screenshot", "point", "lua_search", "lua_doc", "scorecard", "propose_module", "ledger"]) {
      expect(names, old).not.toContain(old);
      const result = await call(old, {}, client);
      expect(result.isError, old).toBe(true);
      expect(textOf(result), old).toStartWith(`unknown tool: ${old}.`);
    }
    expect(seen).toEqual([]);
  });
});

describe("lua search", () => {
  test("search_lua sends the query, the kinds as a list and the limit", async () => {
    const body = { query: "pick_up", total: 1, results: [{ kind: "builtin", name: "Quests.pick_up" }] };
    reply = () => Response.json(body);
    const result = await call("search_lua", { query: "pick_up", kinds: ["builtin", "own"], limit: 5 });
    expect(seen[0]).toMatchObject({
      method: "GET",
      path: "/lua/search",
      query: { q: "pick_up", kind: "builtin,own", limit: "5" },
    });
    expect(JSON.parse(textOf(result))).toEqual(body);
    await call("search_lua", { query: "unitname" });
    expect(seen[1]?.query).toEqual({ q: "unitname" });
    expect((await call("search_lua", { query: "x", kinds: ["stock"] })).isError).toBe(true);
  });

  test("read_lua_doc reads one name, and a missing one is a tool error with the port's text", async () => {
    reply = (req) =>
      req.query.name === "Quests.pick_up"
        ? Response.json({ kind: "builtin", name: "Quests.pick_up", source: "function Q.pick_up() ... end" })
        : Response.json({ error: "nothing is named Nope", suggestions: ["Quests.pick_up"] }, { status: 404 });
    const found = await call("read_lua_doc", { name: "Quests.pick_up" });
    expect(seen[0]).toMatchObject({ path: "/lua/doc", query: { name: "Quests.pick_up" } });
    expect(JSON.parse(textOf(found)).source).toContain("function Q.pick_up");
    const missing = await call("read_lua_doc", { name: "Nope" });
    expect(missing.isError).toBe(true);
    expect(textOf(missing)).toContain("nothing is named Nope");
    expect(JSON.parse(textOf(missing)).details.suggestions).toEqual(["Quests.pick_up"]);
    reply = () => Response.json({ error: "ambiguous", candidates: ["Move.start", "Goals.start"] }, { status: 404 });
    const ambiguous = await call("read_lua_doc", { name: "start" });
    expect(ambiguous.isError).toBe(true);
    expect(JSON.parse(textOf(ambiguous)).details.candidates).toEqual(["Move.start", "Goals.start"]);
  });

  test("run_snippet says to search before writing a helper", async () => {
    const lua = (await (await connect()).listTools()).tools.find((t) => t.name === "run_snippet");
    expect(lua?.description).toContain("search_lua");
    expect(lua?.description).toContain("read_lua_doc");
  });
});

describe("judging tools", () => {
  async function judged(ready: () => Judging | string): Promise<Client> {
    const server = createServer(new AgentClient(port.url.href, TOKEN), { judging: ready });
    const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
    await server.connect(serverSide);
    const client = new Client({ name: "test", version: "0" });
    await client.connect(clientSide);
    return client;
  }

  function judging(): Judging {
    const dir = scratch();
    const store = new SampleStore(join(dir, "characters"));
    const sampler = new Sampler(new FakePort() as never, { store });
    const judge = new Judge({ dir, port: new FakePort(), store, latest: () => sampler.last, maxGapMs: 90_000 });
    return { judge, store, sampler, maxGapMs: 90_000 };
  }

  test("adds character_scorecard, propose_file, end_trial and judge_ledger, each opening with a short sentence", async () => {
    const { tools } = await (await judged(judging)).listTools();
    expect(tools.map((t) => t.name).slice(-4)).toEqual(["character_scorecard", "propose_file", "end_trial", "judge_ledger"]);
    expect(tools).toHaveLength(20);
    for (const tool of tools) {
      const opening = (tool.description ?? "").split(/(?<=\.)\s/)[0] ?? "";
      expect(opening.length, `${tool.name}: ${opening}`).toBeLessThanOrEqual(100);
    }
    expect(tools.find((t) => t.name === "write_file")?.description).toContain("propose_file");
    expect(tools.find((t) => t.name === "run_snippet")?.description).toContain("Agent.ask(question, context, on");
    expect(tools.find((t) => t.name === "run_snippet")?.description).toContain("AGENT_ASK");
  });

  test("a proposal is queued in the ledger; the scorecard says when there is no sample", async () => {
    const j = judging();
    const client = await judged(() => j);
    const proposed = await call("propose_file", { path: "grind/loop.lua", content: "return {}", claim: "fewer deaths" }, client);
    expect(JSON.parse(textOf(proposed))).toEqual({ trial: 1, version: 1, ahead: 0 });
    const ledger = JSON.parse(textOf(await call("judge_ledger", {}, client)));
    expect(ledger.queued).toEqual([1]);
    expect(ledger.trials[0]).toMatchObject({ trial: 1, module: "grind.loop", claim: "fewer deaths", status: "queued" });
    // The path as write_file takes it; one that names no module is refused.
    const bad = await call("propose_file", { path: "grind.loop", content: "x", claim: "y" }, client);
    expect(bad.isError).toBe(true);
    expect(textOf(bad)).toContain("is not a .lua file");
    j.store.add(sample(Date.now()));
    j.sampler.last = j.store.all("Beta-Agentsix")[0];
    const card = JSON.parse(textOf(await call("character_scorecard", {}, client)));
    expect(card.character).toBe("Beta-Agentsix");
    expect(card.current.level).toBe(10);
  });

  test("before the judge is set up, its tools say why", async () => {
    const client = await judged(() => "the scorecard starts once the client answers (GET /files)");
    const result = await call("judge_ledger", {}, client);
    expect(result.isError).toBe(true);
    expect(textOf(result)).toContain("once the client answers");
  });
});

test("the server exits when its host closes stdin", async () => {
  const proc = Bun.spawn(["bun", "run", `${import.meta.dir}/../src/index.ts`], {
    env: { ...process.env, WRATHPLUS_AGENT_URL: "http://127.0.0.1:9", WRATHPLUS_AGENT_TOKEN: "t".repeat(24) },
    stdin: "pipe",
    stdout: "ignore",
    stderr: "ignore",
  });
  await Bun.sleep(500);
  proc.stdin.end();
  const code = await Promise.race([proc.exited, Bun.sleep(5000).then(() => "still running")]);
  if (code === "still running") proc.kill();
  expect(code).toBe(0);
});
