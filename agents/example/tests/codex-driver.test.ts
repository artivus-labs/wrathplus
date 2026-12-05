// Unit and real-MCP E2E tests for the Codex eval driver (`codex-auth.ts`, `codex-wire.ts`,
// `mcp-client.ts`, `codex.ts`, and `runEval({ driver: "codex" })`).

import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, linkSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { scoreSessionDir } from "../../console/server/evals.ts";
import { loadCodexCredentials } from "../src/evals/drivers/codex-auth.ts";
import {
  buildCodexRequestBody,
  normalizeResponsesUrl,
  readCodexSseTurn,
  repairToolPairs,
  type ResponseInputItem,
} from "../src/evals/drivers/codex-wire.ts";
import { createCodexDriver, DEFAULT_CODEX_MODEL } from "../src/evals/drivers/codex.ts";
import { EVAL_MCP_TOOL_NAMES } from "../src/evals/drivers/shared.ts";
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

    const prevSampleInterval = process.env.WRATHPLUS_SESSION_INTERVAL_MS;
    process.env.WRATHPLUS_SESSION_INTERVAL_MS = "250";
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
});
