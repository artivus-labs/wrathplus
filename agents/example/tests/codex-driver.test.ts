// Unit and real-MCP E2E tests for the Codex eval driver (`codex-auth.ts`, `codex-wire.ts`,
// `mcp-client.ts`, `codex.ts`, and `runEval({ driver: "codex" })`).

import { afterEach, describe, expect, test } from "bun:test";
import {
  existsSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { hostname, tmpdir } from "node:os";
import { join } from "node:path";
import { scoreSessionDir } from "../../console/server/evals.ts";
import { loadCodexCredentials } from "../src/evals/drivers/codex-auth.ts";
import {
  buildCodexRequestBody,
  DEFAULT_REQUEST_BODY_BUDGET_BYTES,
  normalizeResponsesUrl,
  readCodexSseTurn,
  repairToolPairs,
  type ResponseInputItem,
} from "../src/evals/drivers/codex-wire.ts";
import { createCodexDriver, DEFAULT_CODEX_MODEL } from "../src/evals/drivers/codex.ts";
import { McpStdioClient } from "../src/evals/drivers/mcp-client.ts";
import { EVAL_MCP_TOOL_NAMES, EVAL_MCP_TOOL_SET } from "../src/evals/drivers/shared.ts";
import { EVAL_DRIVERS, runEval } from "../src/evals/runner.ts";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

function makeJwt(payload: Record<string, unknown>): string {
  const header = Buffer.from(JSON.stringify({ alg: "RS256", typ: "JWT" })).toString("base64url");
  const body = Buffer.from(JSON.stringify(payload)).toString("base64url");
  return `${header}.${body}.sig`;
}

function makeSseResponse(events: unknown[], chunkSize = 0): Response {
  const full = `${events.map((e) => `data: ${typeof e === "string" ? e : JSON.stringify(e)}\n\n`).join("")}`;
  const bytes = new TextEncoder().encode(full);
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      if (chunkSize > 0) {
        for (let i = 0; i < bytes.length; i += chunkSize) {
          controller.enqueue(bytes.slice(i, i + chunkSize));
        }
      } else {
        controller.enqueue(bytes);
      }
      controller.close();
    },
  });
  return new Response(stream, {
    status: 200,
    headers: { "content-type": "text/event-stream" },
  });
}

// 1x1 red PNG
const TINY_PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
  "base64",
);

describe("codex-auth", () => {
  test("loads fresh credentials and extracts account_id from JWT payload", async () => {
    const dir = makeTempDir("codex-auth-fresh-");
    const authPath = join(dir, "auth.json");
    const nowSec = 1_700_000_000;
    const token = makeJwt({
      exp: nowSec + 3600,
      "https://api.openai.com/auth": { chatgpt_account_id: "acct_from_jwt" },
    });
    writeFileSync(authPath, JSON.stringify({ tokens: { access_token: token, refresh_token: "ref_1" } }), { mode: 0o600 });

    let fetched = false;
    const creds = await loadCodexCredentials({
      authPath,
      now: () => nowSec,
      fetch: (async () => {
        fetched = true;
        return new Response("unexpected", { status: 500 });
      }) as unknown as typeof fetch,
    });

    expect(fetched).toBe(false);
    expect(creds.accessToken).toBe(token);
    expect(creds.accountId).toBe("acct_from_jwt");
    expect(creds.expiresAtSec).toBe(nowSec + 3600);
  });

  test("refreshes stale token atomically with 0600 permissions and preserves extra fields", async () => {
    const dir = makeTempDir("codex-auth-refresh-");
    const authPath = join(dir, "auth.json");
    const nowSec = 1_700_000_000;
    const oldToken = makeJwt({ exp: nowSec + 60 }); // inside 300s skew window
    const newToken = makeJwt({
      exp: nowSec + 7200,
      "https://api.openai.com/auth": { chatgpt_account_id: "acct_new" },
    });

    writeFileSync(
      authPath,
      JSON.stringify({
        auth_mode: "chatgpt",
        custom_field: "keep-me",
        tokens: { access_token: oldToken, refresh_token: "ref_old" },
      }),
      { mode: 0o600 },
    );

    let capturedBody = "";
    const creds = await loadCodexCredentials({
      authPath,
      now: () => nowSec,
      tokenUrl: "https://oauth.example.test/token",
      fetch: (async (_url: string | URL | Request, init?: RequestInit) => {
        capturedBody = String(init?.body ?? "");
        return new Response(
          JSON.stringify({ access_token: newToken, refresh_token: "ref_new", id_token: "id_new" }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }) as unknown as typeof fetch,
    });

    expect(capturedBody).toContain("grant_type=refresh_token");
    expect(capturedBody).toContain("refresh_token=ref_old");
    expect(creds.accessToken).toBe(newToken);
    expect(creds.refreshToken).toBe("ref_new");
    expect(creds.accountId).toBe("acct_new");

    const onDisk = JSON.parse(readFileSync(authPath, "utf8")) as Record<string, unknown>;
    expect(onDisk.custom_field).toBe("keep-me");
    const diskTokens = onDisk.tokens as Record<string, unknown>;
    expect(diskTokens.access_token).toBe(newToken);
    expect(diskTokens.refresh_token).toBe("ref_new");
    expect(diskTokens.account_id).toBe("acct_new");
    expect(statSync(authPath).mode & 0o777).toBe(0o600);
    expect(existsSync(`${authPath}.wrathplus-refresh-lock`)).toBe(false);
  });

  test("rejects symlinks and hardlinks", async () => {
    const dir = makeTempDir("codex-auth-links-");
    const real = join(dir, "real.json");
    const sym = join(dir, "sym.json");
    const hard = join(dir, "hard.json");
    writeFileSync(real, JSON.stringify({ tokens: { access_token: "tok" } }));
    symlinkSync(real, sym);
    linkSync(real, hard);

    await expect(loadCodexCredentials({ authPath: sym })).rejects.toThrow("rejected");
    await expect(loadCodexCredentials({ authPath: hard })).rejects.toThrow("rejected");
  });

  test("never leaks raw OAuth response bodies or tokens in error messages", async () => {
    const dir = makeTempDir("codex-auth-secret-");
    const authPath = join(dir, "auth.json");
    const nowSec = 1_700_000_000;
    const secretRefresh = "SUPER_SECRET_REFRESH_TOKEN_12345";
    const secretUpstreamBody = "upstream-secret-leak-98765";
    writeFileSync(
      authPath,
      JSON.stringify({ tokens: { access_token: makeJwt({ exp: nowSec - 10 }), refresh_token: secretRefresh } }),
    );

    let thrown = "";
    try {
      await loadCodexCredentials({
        authPath,
        now: () => nowSec,
        fetch: (async () => new Response(secretUpstreamBody, { status: 401 })) as unknown as typeof fetch,
      });
    } catch (err) {
      thrown = err instanceof Error ? err.message : String(err);
    }

    expect(thrown).toContain("HTTP 401");
    expect(thrown).not.toContain(secretRefresh);
    expect(thrown).not.toContain(secretUpstreamBody);
  });

  test("recovers abandoned dead-PID and ownerless locks without stealing a live 15s refresher", async () => {
    const dir = makeTempDir("codex-auth-lock-");
    const authPath = join(dir, "auth.json");
    const lockDir = `${authPath}.wrathplus-refresh-lock`;
    const nowSec = 1_700_000_000;
    const oldToken = makeJwt({ exp: nowSec + 10 });
    const newToken = makeJwt({ exp: nowSec + 7200 });
    writeFileSync(
      authPath,
      JSON.stringify({ tokens: { access_token: oldToken, refresh_token: "ref_lock" } }),
      { mode: 0o600 },
    );

    // 1. Dead PID lock is reclaimed cleanly.
    mkdirSync(lockDir, { mode: 0o700 });
    writeFileSync(
      join(lockDir, "owner.json"),
      JSON.stringify({ pid: 999_999, host: hostname(), token: "dead", createdAtMs: Date.now() }),
    );
    const recovered = await loadCodexCredentials({
      authPath,
      now: () => nowSec,
      isPidAlive: () => false,
      fetch: (async () =>
        Response.json({ access_token: newToken, refresh_token: "ref_lock_2" })) as unknown as typeof fetch,
    });
    expect(recovered.accessToken).toBe(newToken);
    expect(existsSync(lockDir)).toBe(false);

    // 2. Ownerless crashed lock older than ownerGraceMs is reclaimed cleanly.
    const nextToken = makeJwt({ exp: nowSec + 10_800 });
    mkdirSync(lockDir, { mode: 0o700 });
    const past = new Date(Date.now() - 5_000);
    utimesSync(lockDir, past, past);
    const recoveredOwnerless = await loadCodexCredentials({
      authPath,
      now: () => nowSec,
      forceRefresh: true,
      ownerGraceMs: 100,
      fetch: (async () =>
        Response.json({ access_token: nextToken, refresh_token: "ref_lock_3" })) as unknown as typeof fetch,
    });
    expect(recoveredOwnerless.accessToken).toBe(nextToken);

    // 3. Known-live local owner is NEVER stolen even when older than staleLockMs (e.g. 120s > 60s).
    mkdirSync(lockDir, { mode: 0o700 });
    const liveRecord = { pid: process.pid, host: hostname(), token: "live_owner", createdAtMs: Date.now() - 120_000 };
    writeFileSync(join(lockDir, "owner.json"), JSON.stringify(liveRecord));
    let fetchCalled = false;
    await expect(
      loadCodexCredentials({
        authPath,
        now: () => nowSec,
        forceRefresh: true,
        lockTimeoutMs: 120,
        staleLockMs: 60_000,
        isPidAlive: () => true,
        fetch: (async () => {
          fetchCalled = true;
          return Response.json({ access_token: "should_not_happen" });
        }) as unknown as typeof fetch,
      }),
    ).rejects.toThrow("lock timed out");
    expect(fetchCalled).toBe(false);
    // Live owner's lock directory and owner.json are untouched.
    expect(JSON.parse(readFileSync(join(lockDir, "owner.json"), "utf8"))).toEqual(liveRecord);
  });

  test("contended reclaim guard honors lockTimeoutMs, abort signal, and yields to event loop", async () => {
    const dir = makeTempDir("codex-auth-reclaim-spin-");
    const authPath = join(dir, "auth.json");
    const lockDir = `${authPath}.wrathplus-refresh-lock`;
    const reclaimDir = `${lockDir}.reclaim`;
    const nowSec = 1_700_000_000;
    writeFileSync(
      authPath,
      JSON.stringify({ tokens: { access_token: makeJwt({ exp: nowSec + 10 }), refresh_token: "ref_spin" } }),
      { mode: 0o600 },
    );

    // Abandoned main lock + live/fresh .reclaim guard held by another contender.
    mkdirSync(lockDir, { mode: 0o700 });
    writeFileSync(
      join(lockDir, "owner.json"),
      JSON.stringify({ pid: 999_999, host: hostname(), token: "dead", createdAtMs: Date.now() }),
    );
    mkdirSync(reclaimDir, { mode: 0o700 });

    let timerFired = false;
    const t = setTimeout(() => {
      timerFired = true;
    }, 20);
    const t0 = Date.now();
    await expect(
      loadCodexCredentials({
        authPath,
        now: () => nowSec,
        lockTimeoutMs: 60,
        ownerGraceMs: 2_000,
        isPidAlive: () => false,
      }),
    ).rejects.toThrow("lock timed out");
    const elapsed = Date.now() - t0;
    clearTimeout(t);
    expect(timerFired).toBe(true);
    expect(elapsed).toBeLessThan(500);

    // Abort signal interrupts promptly even with a long lockTimeoutMs.
    const ac = new AbortController();
    setTimeout(() => ac.abort(), 25);
    const t1 = Date.now();
    await expect(
      loadCodexCredentials({
        authPath,
        now: () => nowSec,
        lockTimeoutMs: 5_000,
        ownerGraceMs: 5_000,
        isPidAlive: () => false,
        signal: ac.signal,
      }),
    ).rejects.toThrow("aborted");
    expect(Date.now() - t1).toBeLessThan(500);
  });
});

describe("codex-wire", () => {
  test("normalizes Responses API URLs", () => {
    expect(normalizeResponsesUrl()).toBe("https://chatgpt.com/backend-api/codex/responses");
    expect(normalizeResponsesUrl("https://chatgpt.com/backend-api/")).toBe("https://chatgpt.com/backend-api/codex/responses");
    expect(normalizeResponsesUrl("https://chatgpt.com/backend-api/codex")).toBe("https://chatgpt.com/backend-api/codex/responses");
    expect(normalizeResponsesUrl("http://127.0.0.1:9999/responses")).toBe("http://127.0.0.1:9999/responses");
  });

  test("trims oversized history and images while preserving function_call pairs and omitting max_output_tokens", () => {
    const input: ResponseInputItem[] = [
      { type: "message", role: "user", content: [{ type: "input_text", text: "Initial eval prompt" }] },
    ];
    for (let i = 1; i <= 8; i++) {
      input.push({ type: "function_call", call_id: `call_${i}`, name: "run_snippet", arguments: "{}" });
      input.push({ type: "function_call_output", call_id: `call_${i}`, output: `result-${i}-${"x".repeat(1500)}` });
      input.push({
        type: "message",
        role: "user",
        content: [{ type: "input_image", detail: "auto", image_url: `data:image/png;base64,${"A".repeat(400)}` }],
      });
    }

    const body = buildCodexRequestBody({
      model: DEFAULT_CODEX_MODEL,
      instructions: "System instructions",
      input,
      tools: [{ name: "run_snippet", description: "Run Lua", inputSchema: { type: "object", properties: {} } }],
      runId: "run-123",
      effort: "high",
      budgetBytes: 4_500,
    });

    expect(body).not.toHaveProperty("max_output_tokens");
    expect(body.reasoning).toEqual({ effort: "high", summary: "auto" });
    expect(body.prompt_cache_key).toBe("run-123");

    const trimmed = body.input as ResponseInputItem[];
    expect(trimmed[0]).toEqual(input[0]);
    // Ensure every remaining function_call has a matching function_call_output and vice versa.
    const calls = new Set(trimmed.filter((x) => x.type === "function_call").map((x) => x.call_id));
    const outs = new Set(trimmed.filter((x) => x.type === "function_call_output").map((x) => x.call_id));
    expect(calls).toEqual(outs);
    // At most 2 images survive.
    const imageParts = trimmed.flatMap((x) =>
      x.type === "message" ? x.content.filter((p) => p.type === "input_image") : [],
    );
    expect(imageParts.length).toBeLessThanOrEqual(2);
    expect(Buffer.byteLength(JSON.stringify(body), "utf8")).toBeLessThanOrEqual(4_500);

    // Direct pair repair check.
    const repaired = repairToolPairs([
      { type: "function_call_output", call_id: "orphan_out", output: "x" },
      { type: "function_call", call_id: "kept", name: "a", arguments: "{}" },
      { type: "function_call_output", call_id: "kept", output: "ok" },
      { type: "function_call", call_id: "orphan_call", name: "b", arguments: "{}" },
    ]);
    expect(repaired.map((x) => (x.type === "function_call" || x.type === "function_call_output" ? x.call_id : ""))).toEqual([
      "kept",
      "kept",
    ]);
  });

  test("parses chunked SSE turns with text deltas, tool call arguments, reasoning, and usage", async () => {
    const res = makeSseResponse(
      [
        { type: "response.output_text.delta", delta: "Checking " },
        { type: "response.output_text.delta", delta: "Northshire." },
        { type: "response.output_item.added", item: { id: "fc_1", type: "function_call", call_id: "call_abc", name: "run_snippet", arguments: "" } },
        { type: "response.function_call_arguments.delta", item_id: "fc_1", delta: "{\"code\":" },
        { type: "response.function_call_arguments.delta", item_id: "fc_1", delta: "\"return 1\"}" },
        { type: "response.function_call_arguments.done", item_id: "fc_1", arguments: "{\"code\":\"return 1\"}" },
        { type: "response.output_item.done", item: { id: "rs_1", type: "reasoning", encrypted_content: "enc_blob", summary: [] } },
        {
          type: "response.completed",
          response: {
            status: "completed",
            usage: { input_tokens: 1500, output_tokens: 120, input_tokens_details: { cached_tokens: 1000 } },
            output: [],
          },
        },
        "[DONE]",
      ],
      17, // split arbitrarily across small chunks
    );

    const turn = await readCodexSseTurn(res);
    expect(turn.text).toBe("Checking Northshire.");
    expect(turn.functionCalls).toEqual([{ callId: "call_abc", name: "run_snippet", arguments: "{\"code\":\"return 1\"}" }]);
    expect(turn.reasoningItems).toEqual([{ type: "reasoning", id: "rs_1", summary: [], encrypted_content: "enc_blob" }]);
    expect(turn.usage).toEqual({ input: 500, output: 120, cacheRead: 1000 });
    expect(turn.incomplete).toBe(false);
  });

  test("parses CRLF SSE streams even when chunks split directly between CR and LF", async () => {
    const raw =
      `data: ${JSON.stringify({ type: "response.output_text.delta", delta: "hello" })}\r\n\r\n` +
      `data: ${JSON.stringify({
        type: "response.completed",
        response: { status: "completed", usage: { input_tokens: 42, output_tokens: 1 }, output: [] },
      })}\r\n\r\n`;
    // Split immediately after every single '\r' so every CRLF straddles a chunk boundary.
    const pieces: string[] = [];
    let start = 0;
    for (let i = 0; i < raw.length; i++) {
      if (raw[i] === "\r") {
        pieces.push(raw.slice(start, i + 1));
        start = i + 1;
      }
    }
    if (start < raw.length) pieces.push(raw.slice(start));

    const enc = new TextEncoder();
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        for (const p of pieces) controller.enqueue(enc.encode(p));
        controller.close();
      },
    });
    const res = new Response(stream, { status: 200, headers: { "content-type": "text/event-stream" } });
    const turn = await readCodexSseTurn(res);
    expect(turn.text).toBe("hello");
    expect(turn.usage).toEqual({ input: 42, output: 1, cacheRead: 0 });
  });

  test("fails closed on EOF after output_item.added or argument deltas, and drops calls on response.incomplete", async () => {
    // 1. Truncated immediately after output_item.added with empty args.
    const eofAfterAdded = makeSseResponse([
      {
        type: "response.output_item.added",
        item: { id: "fc_1", type: "function_call", call_id: "c_shot", name: "take_screenshot", arguments: "" },
      },
    ]);
    await expect(readCodexSseTurn(eofAfterAdded)).rejects.toThrow("before terminal response completion");

    // 2. Truncated after complete-looking argument delta without response.completed.
    const eofAfterDelta = makeSseResponse([
      {
        type: "response.output_item.added",
        item: { id: "fc_2", type: "function_call", call_id: "c_lua", name: "run_snippet", arguments: "" },
      },
      { type: "response.function_call_arguments.delta", item_id: "fc_2", delta: "{\"code\":\"return 1\"}" },
    ]);
    await expect(readCodexSseTurn(eofAfterDelta)).rejects.toThrow("before terminal response completion");

    // 3. response.incomplete drops partial/observed calls while preserving token usage accounting.
    const incompleteRes = makeSseResponse([
      {
        type: "response.output_item.added",
        item: { id: "fc_3", type: "function_call", call_id: "c_inc", name: "take_screenshot", arguments: "" },
      },
      {
        type: "response.incomplete",
        response: {
          status: "incomplete",
          usage: { input_tokens: 12_000, output_tokens: 8_000, input_tokens_details: { cached_tokens: 2_000 } },
        },
      },
    ]);
    const incTurn = await readCodexSseTurn(incompleteRes);
    expect(incTurn.incomplete).toBe(true);
    expect(incTurn.functionCalls).toEqual([]);
    expect(incTurn.usage).toEqual({ input: 10_000, output: 8_000, cacheRead: 2_000 });
  });

  test("preserves latest tool exchange when omitting a 400KB screenshot to meet budget, and rejects unsatisfiable budgets", () => {
    const input: ResponseInputItem[] = [
      { type: "message", role: "user", content: [{ type: "input_text", text: "Initial task" }] },
      { type: "function_call", call_id: "c_big_shot", name: "take_screenshot", arguments: "{\"scale\":1}" },
      { type: "function_call_output", call_id: "c_big_shot", output: "Captured 1 image(s) from take_screenshot." },
      {
        type: "message",
        role: "user",
        content: [
          { type: "input_text", text: "Screenshot captured by tool call:" },
          { type: "input_image", detail: "auto", image_url: `data:image/png;base64,${"A".repeat(400_000)}` },
        ],
      },
    ];

    const body = buildCodexRequestBody({
      model: DEFAULT_CODEX_MODEL,
      instructions: "System instructions",
      input,
      tools: [{ name: "take_screenshot", description: "Take screenshot", inputSchema: { type: "object", properties: {} } }],
      runId: "run-big-shot",
      budgetBytes: DEFAULT_REQUEST_BODY_BUDGET_BYTES,
    });

    expect(Buffer.byteLength(JSON.stringify(body), "utf8")).toBeLessThanOrEqual(DEFAULT_REQUEST_BODY_BUDGET_BYTES);
    const outInput = body.input as ResponseInputItem[];
    // Latest tool call and its output survive intact!
    expect(outInput.some((i) => i.type === "function_call" && i.call_id === "c_big_shot")).toBe(true);
    expect(outInput.some((i) => i.type === "function_call_output" && i.call_id === "c_big_shot")).toBe(true);
    // The 400KB image was replaced with an explicit omission notice.
    const serialized = JSON.stringify(outInput);
    expect(serialized).toContain("screenshot omitted");
    expect(serialized).not.toContain("input_image");

    // Unsatisfiable budget fails explicitly instead of silently exceeding budgetBytes.
    expect(() =>
      buildCodexRequestBody({
        model: DEFAULT_CODEX_MODEL,
        instructions: "System instructions",
        input: [input[0]!],
        tools: [{ name: "take_screenshot", description: "Take screenshot", inputSchema: { type: "object", properties: {} } }],
        runId: "run-tiny",
        budgetBytes: 100,
      }),
    ).toThrow("cannot be satisfied");
  });
});

/** Start a local WrathPlus control-port stub supporting contract mode, Lua, /status, /events, and /screenshot. */
function startMockClient(token: string) {
  let completed: number[] = [];
  let level = 1;
  let xp = 0;
  let x = -8949.95;
  let y = -132.49;
  let z = 83.53;
  let areaId = 9;
  let eventSeq = 1;
  const events: { seq: number; event: string; args: unknown[] }[] = [];

  const server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    async fetch(req) {
      if (req.headers.get("authorization") !== `Bearer ${token}`) {
        return new Response("unauthorized", { status: 401 });
      }
      const url = new URL(req.url);
      if (url.pathname === "/status") {
        return Response.json({
          state: "InWorld",
          in_world: true,
          ui_ready: true,
          cinematic: false,
          contract: { name: "wrathbench" },
          player: { name: "Codextest", race: "Human", class: "PALADIN", class_name: "Paladin", level, dead: false, combat: false },
          world: { map: 0, x, y, z, facing: 0, zone_id: 12, area_id: areaId },
        });
      }
      if (url.pathname === "/events") {
        const since = Number(url.searchParams.get("since") ?? "0");
        const matched = events.filter((e) => e.seq > since);
        return Response.json({ events: matched, next: eventSeq });
      }
      if (url.pathname === "/screenshot") {
        return new Response(TINY_PNG, { status: 200, headers: { "content-type": "image/png" } });
      }
      if (url.pathname === "/lua" && req.method === "POST") {
        const code = await req.text();
        if (code.includes("QueryQuestsCompleted()")) {
          events.push({ seq: ++eventSeq, event: "QUEST_QUERY_COMPLETE", args: [] });
        }
        if (code.includes("COMPLETE_GOAL_54")) {
          completed = [783, 54];
          level = 2;
          xp = 150;
          x = -9465.5;
          y = 74.0;
          z = 56.6;
          areaId = 87;
          return Response.json({ ok: true, values: [{ turned_in: true }] });
        }
        if (code.includes("GetQuestsCompleted")) {
          return Response.json({
            ok: true,
            values: [
              {
                guid: "0x0000000000000001",
                name: "Codextest",
                race: "Human",
                class: "PALADIN",
                hp: 100,
                hpMax: 100,
                pw: 80,
                pwMax: 80,
                pwType: 0,
                level,
                xp,
                xpMax: 400,
                money: 0,
                dead: false,
                ghost: false,
                combat: false,
                mounted: false,
                taxi: false,
                resting: false,
                quests: [],
                completed,
                had_goals: false,
              },
            ],
          });
        }
        return Response.json({ ok: true, values: ["ok"] });
      }
      return new Response("not found", { status: 404 });
    },
  });

  return {
    url: `http://127.0.0.1:${server.port}`,
    stop: () => server.stop(true),
  };
}

describe("codex driver E2E over real WrathPlus MCP", () => {
  test("is registered in EVAL_DRIVERS", () => {
    expect(EVAL_DRIVERS.codex?.id).toBe("codex");
  });

  test("runs multi-turn MCP loop with 401 refresh, screenshot image, disallowed tool rejection, and finalized wrath-session/1", async () => {
    const home = makeTempDir("codex-e2e-home-");
    const authDir = makeTempDir("codex-e2e-auth-");
    const authPath = join(authDir, "auth.json");
    const nowSec = Math.floor(Date.now() / 1000);
    const initialToken = makeJwt({
      exp: nowSec + 3600,
      "https://api.openai.com/auth": { chatgpt_account_id: "acct_initial" },
    });
    const refreshedToken = makeJwt({
      exp: nowSec + 7200,
      "https://api.openai.com/auth": { chatgpt_account_id: "acct_refreshed" },
    });
    writeFileSync(
      authPath,
      JSON.stringify({ tokens: { access_token: initialToken, refresh_token: "ref_e2e" } }),
      { mode: 0o600 },
    );

    const clientToken = "eval-test-secret-token";
    const client = startMockClient(clientToken);
    const seenRequests: { auth: string | null; account: string | null; body: Record<string, unknown> }[] = [];
    let codexHits = 0;

    // Mock Codex Responses API + OAuth refresh server.
    const codexServer = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      async fetch(req) {
        const url = new URL(req.url);
        if (url.pathname === "/oauth/token") {
          return Response.json({ access_token: refreshedToken, refresh_token: "ref_e2e_2" });
        }
        if (url.pathname === "/codex/responses") {
          const body = (await req.json()) as Record<string, unknown>;
          seenRequests.push({
            auth: req.headers.get("authorization"),
            account: req.headers.get("chatgpt-account-id"),
            body,
          });
          codexHits++;
          if (codexHits === 1) {
            return new Response(JSON.stringify({ error: { message: "token revoked" } }), { status: 401 });
          }
          if (codexHits === 2) {
            return makeSseResponse([
              { type: "response.output_text.delta", delta: "Inspecting status and taking a screenshot." },
              {
                type: "response.output_item.done",
                item: { type: "function_call", call_id: "c_status", name: "client_status", arguments: "{}" },
              },
              {
                type: "response.output_item.done",
                item: { type: "function_call", call_id: "c_shot", name: "take_screenshot", arguments: "{}" },
              },
              {
                type: "response.completed",
                response: {
                  status: "completed",
                  usage: { input_tokens: 400, output_tokens: 50, input_tokens_details: { cached_tokens: 100 } },
                  output: [],
                },
              },
            ]);
          }
          if (codexHits === 3) {
            // Turn 2: try a disallowed tool (must be cleanly blocked) + valid run_snippet finishing goal #54.
            return makeSseResponse([
              { type: "response.output_text.delta", delta: "Completing Report to Goldshire." },
              {
                type: "response.output_item.done",
                item: { type: "function_call", call_id: "c_bad", name: "bash", arguments: "{\"cmd\":\"id\"}" },
              },
              {
                type: "response.output_item.done",
                item: {
                  type: "function_call",
                  call_id: "c_goal",
                  name: "run_snippet",
                  arguments: JSON.stringify({ code: "-- COMPLETE_GOAL_54\nreturn true" }),
                },
              },
              {
                type: "response.completed",
                response: {
                  status: "completed",
                  usage: { input_tokens: 600, output_tokens: 60, input_tokens_details: { cached_tokens: 250 } },
                  output: [],
                },
              },
            ]);
          }
          // Turn 3+: pause without more tool calls so the 80ms runner poll observes quest #54.
          return makeSseResponse([
            { type: "response.output_text.delta", delta: "Report to Goldshire turned in." },
            {
              type: "response.completed",
              response: {
                status: "completed",
                usage: { input_tokens: 0, output: 0, input_tokens_details: { cached_tokens: 0 } },
                output: [],
              },
            },
          ]);
        }
        return new Response("not found", { status: 404 });
      },
    });

    // Even with a 60s sampler interval (no second periodic tick fires), clean shutdown takes one
    // bounded final sample so quest #54 is deterministically recorded into wrath-session/1.
    const prevSampleInterval = process.env.WRATHPLUS_SESSION_INTERVAL_MS;
    process.env.WRATHPLUS_SESSION_INTERVAL_MS = "60000";
    try {
      const driver = createCodexDriver({
        baseUrl: `http://127.0.0.1:${codexServer.port}`,
        auth: {
          authPath,
          tokenUrl: `http://127.0.0.1:${codexServer.port}/oauth/token`,
        },
        nudgeDelayMs: 500,
        retryBaseMs: 20,
      });

      const { run, score } = await runEval({
        home,
        driver: "codex",
        model: DEFAULT_CODEX_MODEL,
        effort: "medium",
        url: client.url,
        token: clientToken,
        pollMs: 350,
        maxTurns: 4,
        drivers: { codex: driver },
        log: () => {},
      });

      expect(run.driver).toBe("codex");
      expect(run.model).toBe(DEFAULT_CODEX_MODEL);
      expect(run.status).toBe("passed");
      expect(score.passed).toBe(true);
      expect(score.metrics.reportTurnedIn).toBe(true);
      expect(run.turns).toBeGreaterThanOrEqual(2);
      expect(run.toolCalls).toBeGreaterThanOrEqual(4);
      expect(run.tokens).toEqual({ input: 650, output: 110, cacheRead: 350 });
      expect(run.hasSession).toBe(true);

      // Verify 401 refresh happened cleanly and headers updated.
      expect(seenRequests.length).toBeGreaterThanOrEqual(3);
      expect(seenRequests[0]!.auth).toBe(`Bearer ${initialToken}`);
      expect(seenRequests[1]!.auth).toBe(`Bearer ${refreshedToken}`);
      expect(seenRequests[1]!.account).toBe("acct_refreshed");

      // Verify ONLY the 16 allowed eval MCP tools were exposed (no judge/propose/shell tools).
      const exposedTools = (seenRequests[1]!.body.tools as { name: string }[]).map((t) => t.name).sort();
      expect(exposedTools).toEqual([...EVAL_MCP_TOOL_NAMES].sort());

      // Verify Turn 2 received the tool outputs AND the attached screenshot input_image.
      const turn2Input = seenRequests[2]!.body.input as ResponseInputItem[];
      expect(turn2Input.some((i) => i.type === "function_call_output" && i.call_id === "c_status")).toBe(true);
      expect(turn2Input.some((i) => i.type === "function_call_output" && i.call_id === "c_shot")).toBe(true);
      const imageMsg = turn2Input.find(
        (i) => i.type === "message" && i.role === "user" && i.content.some((p) => p.type === "input_image"),
      );
      expect(imageMsg).toBeDefined();

      // If Turn 3 ran before poll abort, verify disallowed `bash` call got a clean eval-mode rejection.
      if (seenRequests.length >= 4) {
        const turn3Input = seenRequests[3]!.body.input as ResponseInputItem[];
        const badOut = turn3Input.find((i) => i.type === "function_call_output" && i.call_id === "c_bad");
        expect(badOut?.type === "function_call_output" && badOut.output).toContain("not available in eval mode");
      }

      // Verify MCP server closed cleanly and finalized wrath-session/1 (manifest.json exists & scores!).
      const sessionDir = join(home, "evals", run.id, "session");
      expect(existsSync(join(sessionDir, "session.json"))).toBe(true);
      expect(existsSync(join(sessionDir, "manifest.json"))).toBe(true);
      const fromSession = scoreSessionDir(sessionDir);
      expect(fromSession.score.passed).toBe(true);
      expect(fromSession.toolCalls).toBeGreaterThanOrEqual(3);
    } finally {
      if (prevSampleInterval === undefined) delete process.env.WRATHPLUS_SESSION_INTERVAL_MS;
      else process.env.WRATHPLUS_SESSION_INTERVAL_MS = prevSampleInterval;
      codexServer.stop(true);
      client.stop();
    }
  });

  test("nudges after tool-less reply and stops cleanly at maxTurns", async () => {
    const home = makeTempDir("codex-nudge-home-");
    const authDir = makeTempDir("codex-nudge-auth-");
    const authPath = join(authDir, "auth.json");
    const nowSec = Math.floor(Date.now() / 1000);
    writeFileSync(
      authPath,
      JSON.stringify({ tokens: { access_token: makeJwt({ exp: nowSec + 3600 }) } }),
      { mode: 0o600 },
    );

    const clientToken = "eval-nudge-token";
    const client = startMockClient(clientToken);
    const seenInputs: ResponseInputItem[][] = [];

    const codexServer = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      async fetch(req) {
        const body = (await req.json()) as { input: ResponseInputItem[] };
        seenInputs.push(body.input);
        return makeSseResponse([
          { type: "response.output_text.delta", delta: "Thinking about next step." },
          {
            type: "response.completed",
            response: { status: "completed", usage: { input_tokens: 100, output_tokens: 10 }, output: [] },
          },
        ]);
      },
    });

    try {
      const driver = createCodexDriver({
        baseUrl: `http://127.0.0.1:${codexServer.port}`,
        auth: { authPath },
        nudgeDelayMs: 20,
      });

      const { run } = await runEval({
        home,
        driver: "codex",
        model: DEFAULT_CODEX_MODEL,
        url: client.url,
        token: clientToken,
        pollMs: 100,
        maxTurns: 2,
        drivers: { codex: driver },
        log: () => {},
      });

      expect(run.turns).toBe(2);
      expect(run.endReason).toBe("max-turns");
      expect(seenInputs.length).toBe(2);
      // Second turn received a status-check nudge.
      const lastItem = seenInputs[1]![seenInputs[1]!.length - 1]!;
      expect(lastItem.type).toBe("message");
      if (lastItem.type === "message") {
        expect(lastItem.content[0]?.type === "input_text" && lastItem.content[0].text).toContain("Status check");
      }
      // Session still finalized on max-turns exit.
      expect(existsSync(join(home, "evals", run.id, "session", "manifest.json"))).toBe(true);
    } finally {
      codexServer.stop(true);
      client.stop();
    }
  });

  test("does not execute tool calls on response.incomplete and requests continuation", async () => {
    const home = makeTempDir("codex-inc-home-");
    const authDir = makeTempDir("codex-inc-auth-");
    const authPath = join(authDir, "auth.json");
    writeFileSync(
      authPath,
      JSON.stringify({ tokens: { access_token: makeJwt({ exp: Math.floor(Date.now() / 1000) + 3600 }) } }),
      { mode: 0o600 },
    );

    const clientToken = "eval-inc-token";
    const client = startMockClient(clientToken);
    const seenInputs: ResponseInputItem[][] = [];
    let hits = 0;

    const codexServer = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      async fetch(req) {
        const body = (await req.json()) as { input: ResponseInputItem[] };
        seenInputs.push(body.input);
        hits++;
        if (hits === 1) {
          return makeSseResponse([
            {
              type: "response.output_item.added",
              item: { id: "fc_1", type: "function_call", call_id: "c_inc_1", name: "take_screenshot", arguments: "" },
            },
            {
              type: "response.incomplete",
              response: {
                status: "incomplete",
                usage: { input_tokens: 12_000, output_tokens: 8_000, input_tokens_details: { cached_tokens: 2_000 } },
              },
            },
          ]);
        }
        return makeSseResponse([
          { type: "response.output_text.delta", delta: "Retrying concisely." },
          {
            type: "response.completed",
            response: { status: "completed", usage: { input_tokens: 50, output_tokens: 10 }, output: [] },
          },
        ]);
      },
    });

    try {
      const driver = createCodexDriver({
        baseUrl: `http://127.0.0.1:${codexServer.port}`,
        auth: { authPath },
        nudgeDelayMs: 20,
      });

      const { run } = await runEval({
        home,
        driver: "codex",
        model: DEFAULT_CODEX_MODEL,
        url: client.url,
        token: clientToken,
        pollMs: 100,
        maxTurns: 2,
        drivers: { codex: driver },
        log: () => {},
      });

      expect(run.turns).toBe(2);
      expect(run.toolCalls).toBe(0);
      expect(run.tokens).toEqual({ input: 10_050, output: 8_010, cacheRead: 2_000 });
      expect(seenInputs.length).toBe(2);
      const last = seenInputs[1]![seenInputs[1]!.length - 1]!;
      expect(last.type === "message" && last.content[0]?.type === "input_text" && last.content[0].text).toContain(
        "truncated (incomplete)",
      );
    } finally {
      codexServer.stop(true);
      client.stop();
    }
  });

  test("finalizes wrath-session/1 (manifest.json + zstd segments) promptly even when sampler request stalls 12s", async () => {
    const dir = makeTempDir("mcp-delayed-sampler-");
    const sessionDir = join(dir, "session");
    const mcpStateDir = join(dir, "mcp-state");
    const tokenPath = join(dir, "token");
    const token = "delayed-sampler-test-token";
    writeFileSync(tokenPath, token, { mode: 0o600 });

    let luaCount = 0;
    const timers: ReturnType<typeof setTimeout>[] = [];
    const stalledClient = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      async fetch(req) {
        const url = new URL(req.url);
        if (url.pathname === "/status") {
          return Response.json({
            state: "InWorld",
            in_world: true,
            ui_ready: true,
            cinematic: false,
            player: { name: "Slowtest", race: "Human", class: "PALADIN", level: 1, dead: false, combat: false },
            world: { map: 0, x: -8949.95, y: -132.49, z: 83.53, facing: 0, zone_id: 12, area_id: 9 },
          });
        }
        if (url.pathname === "/events") {
          return Response.json({ events: [], next: 1 });
        }
        if (url.pathname === "/lua") {
          luaCount++;
          if (luaCount >= 2) {
            // Delay the second sampler tick by 12s (longer than close()'s 5s+2s escalation).
            await new Promise<void>((resolve) => {
              const t = setTimeout(resolve, 12_000);
              timers.push(t);
              req.signal.addEventListener("abort", () => {
                clearTimeout(t);
                resolve();
              }, { once: true });
            });
          }
          return Response.json({
            ok: true,
            values: [
              {
                guid: "0x0000000000000002",
                name: "Slowtest",
                race: "Human",
                class: "PALADIN",
                hp: 100,
                hpMax: 100,
                pw: 80,
                pwMax: 80,
                pwType: 0,
                level: 1,
                xp: 0,
                xpMax: 400,
                money: 0,
                dead: false,
                ghost: false,
                combat: false,
                mounted: false,
                taxi: false,
                resting: false,
                quests: [],
                completed: [],
              },
            ],
          });
        }
        return new Response("not found", { status: 404 });
      },
    });

    const mcpEntry = join(import.meta.dir, "..", "..", "mcp", "src", "index.ts");
    try {
      const mcp = await McpStdioClient.connect({
        mcpEntry,
        env: {
          WRATHPLUS_AGENT_URL: `http://127.0.0.1:${stalledClient.port}`,
          WRATHPLUS_AGENT_TOKEN_FILE: tokenPath,
          WRATHPLUS_SCORECARD_SECONDS: "0",
          WRATHPLUS_MCP_STATE_DIR: mcpStateDir,
          WRATHPLUS_SESSION_DIR: sessionDir,
          WRATHPLUS_SESSION_INTERVAL_MS: "250",
          WRATHPLUS_SESSION_FRESH: "1",
        },
        allowedTools: EVAL_MCP_TOOL_SET,
      });

      await mcp.callTool("client_status", {});
      // Wait for the second sampler tick to enter the 12s stall.
      const waitDeadline = Date.now() + 3_000;
      while (luaCount < 2 && Date.now() < waitDeadline) {
        await Bun.sleep(30);
      }
      expect(luaCount).toBeGreaterThanOrEqual(2);

      const closeStarted = Date.now();
      await mcp.close();
      const closeElapsedMs = Date.now() - closeStarted;

      // Must abort the stalled sampler and finalize cleanly well under 3s (not SIGKILL at ~7s).
      expect(closeElapsedMs).toBeLessThan(3_000);
      expect(existsSync(join(sessionDir, "session.json"))).toBe(true);
      expect(existsSync(join(sessionDir, "manifest.json"))).toBe(true);
      const callZsts = readdirSync(join(sessionDir, "calls")).filter((f) => f.endsWith(".jsonl.zst"));
      expect(callZsts.length).toBeGreaterThanOrEqual(1);
    } finally {
      for (const t of timers) clearTimeout(t);
      stalledClient.stop(true);
    }
  });

  test("McpStdioClient handles JSON null and server-initiated ping with colliding numeric id", async () => {
    const dir = makeTempDir("mcp-jsonrpc-");
    const fakeServer = join(dir, "fake-mcp.ts");
    const logPath = join(dir, "server-rx.jsonl");
    writeFileSync(
      fakeServer,
      `import { appendFileSync } from "node:fs";
const logPath = ${JSON.stringify(logPath)};
const decoder = new TextDecoder();
let buf = "";
for await (const chunk of Bun.stdin.stream()) {
  buf += decoder.decode(chunk, { stream: true });
  let nl;
  while ((nl = buf.indexOf("\\n")) !== -1) {
    const line = buf.slice(0, nl).trim();
    buf = buf.slice(nl + 1);
    if (!line) continue;
    appendFileSync(logPath, line + "\\n");
    const msg = JSON.parse(line);
    if (msg.method === "initialize") {
      process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: "2024-11-05", capabilities: {}, serverInfo: { name: "fake", version: "1" } } }) + "\\n");
    } else if (msg.method === "tools/list") {
      // Send a JSON null line + a server-initiated ping using the EXACT same numeric id as tools/list!
      process.stdout.write("null\\n");
      process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, method: "ping" }) + "\\n");
      process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { tools: [{ name: "client_status", description: "ok", inputSchema: { type: "object", properties: {} } }] } }) + "\\n");
    }
  }
}
`,
    );

    const mcp = await McpStdioClient.connect({
      mcpEntry: fakeServer,
      env: {},
      allowedTools: EVAL_MCP_TOOL_SET,
    });
    try {
      const tools = await mcp.listTools();
      expect(tools.map((t) => t.name)).toEqual(["client_status"]);
    } finally {
      await mcp.close();
    }
    const rx = readFileSync(logPath, "utf8")
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l) as Record<string, unknown>);
    expect(rx.some((m) => m.id === 2 && m.result && typeof m.result === "object")).toBe(true);
  });

  test("McpStdioClient rejects pending work and marks isAlive=false when server closes stdout while staying alive", async () => {
    const initReply = JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      result: { protocolVersion: "2024-11-05", capabilities: {}, serverInfo: { name: "eof", version: "1" } },
    });
    const mcp = await McpStdioClient.connect({
      mcpEntry: "",
      command: [
        "/bin/sh",
        "-c",
        `IFS= read -r _init; printf '%s\\n' '${initReply}'; IFS= read -r _notif; IFS= read -r _list; exec 1>&-; IFS= read -r _wait || true`,
      ],
      env: {},
      allowedTools: EVAL_MCP_TOOL_SET,
    });
    try {
      await expect(mcp.listTools()).rejects.toThrow("closed stdout");
      expect(mcp.isAlive).toBe(false);
    } finally {
      await mcp.close();
    }
  });
});
