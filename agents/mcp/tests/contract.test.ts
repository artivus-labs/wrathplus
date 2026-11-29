import { afterAll, afterEach, beforeAll, describe, expect, test } from "bun:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { join } from "node:path";
import { AgentClient } from "../src/client.ts";
import { CONTRACT_CHECK_MS, ContractGuard, contractFromEnv } from "../src/contract.ts";
import { configFromEnv } from "../src/index.ts";
import { DEFAULT_CONFIG, Judge } from "../src/judge.ts";
import { Monitor } from "../src/monitor.ts";
import { SampleStore } from "../src/scorecard.ts";
import { createServer, runSnippetDescription } from "../src/tools.ts";
import { scratch } from "./fixtures.ts";

const TOKEN = "test-token-0123456789";
const KEPT = { name: "wrathbench", off: [{ assist: "AgentServices", why: "spawn tables" }] };

/** A stand-in control port. /status reports `clientContract`; like the real client, a request
 *  whose `X-Agent-Contract` names another contract is refused with 409, unless `headerAware` is
 *  off (a client too old to know the header). `paths` is every request, `served` those that ran. */
let paths: string[] = [];
let served: string[] = [];
let headers: (string | null)[] = [];
let clientContract: { name: string } | null = KEPT;
let headerAware = true;
let clientTime = 100;
let port: ReturnType<typeof Bun.serve>;

beforeAll(() => {
  port = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    async fetch(request) {
      const path = new URL(request.url).pathname;
      const expected = request.headers.get("x-agent-contract");
      paths.push(`${request.method} ${path}`);
      headers.push(expected);
      if (path === "/status") {
        return Response.json({ state: "InWorld", in_world: true, time: clientTime, contract: clientContract });
      }
      if (headerAware && expected && clientContract?.name !== expected) {
        return Response.json({ error: `the caller expects contract ${expected}, but this client keeps no contract` }, { status: 409 });
      }
      served.push(`${request.method} ${path}`);
      if (path === "/lua") {
        // As the client in contract mode answers an assist that is off: nil and the reason.
        const off = /AgentServices|AgentPath/.exec(await request.text());
        return Response.json({ ok: true, values: off ? [null, `off in contract mode (wrathbench): ${off[0]} is off`] : [1], output: [] });
      }
      if (path === "/events") return Response.json({ events: [], next: 0, missed: 0 });
      if (path === "/files") return Response.json({ folder: "/nowhere/Agent/scripts", modules: [] });
      return Response.json({ x: 1, y: 2, z: 3 });
    },
  });
});

afterAll(() => port.stop(true));

afterEach(() => {
  paths = [];
  served = [];
  headers = [];
  clientContract = KEPT;
  headerAware = true;
  clientTime = 100;
});

const agent = (contract?: "wrathbench") => new AgentClient(port.url.href, TOKEN, contract);

async function connect(contract?: "wrathbench", options: Parameters<typeof createServer>[1] = {}): Promise<Client> {
  const server = createServer(agent(contract), options);
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  await server.connect(serverSide);
  const client = new Client({ name: "test", version: "0" });
  await client.connect(clientSide);
  return client;
}

async function call(client: Client, name: string, args: Record<string, unknown> = {}) {
  return (await client.callTool({ name, arguments: args })) as CallToolResult;
}

function textOf(result: CallToolResult): string {
  const first = result.content[0];
  if (first?.type !== "text") throw new Error(`expected text content, got ${first?.type}`);
  return first.text;
}

describe("the setting", () => {
  test("WOW_AGENT_CONTRACT names a known contract, else none or an error", () => {
    expect(contractFromEnv(undefined)).toBeUndefined();
    expect(contractFromEnv(" ")).toBeUndefined();
    expect(contractFromEnv("WrathBench")).toBe("wrathbench");
    expect(() => contractFromEnv("lenient")).toThrow(/known: wrathbench/);
  });

  test("configFromEnv carries it, and leaves it out when unset", () => {
    const env = { WRATHPLUS_AGENT_URL: "http://127.0.0.1:17950", WRATHPLUS_AGENT_TOKEN: TOKEN };
    expect(configFromEnv(env)).toEqual({ url: "http://127.0.0.1:17950", token: TOKEN });
    expect("contract" in configFromEnv(env)).toBe(false);
    expect(configFromEnv({ ...env, WOW_AGENT_CONTRACT: "wrathbench" }).contract).toBe("wrathbench");
    expect(() => configFromEnv({ ...env, WOW_AGENT_CONTRACT: "nope" })).toThrow(/WOW_AGENT_CONTRACT/);
  });
});

describe("the tools in contract mode", () => {
  test("run_snippet leaves out the assists that are off and says why", async () => {
    expect(runSnippetDescription()).toContain("AgentServices([kinds[, radius]])");
    expect(runSnippetDescription()).toContain("AgentPath (a route preview");
    expect(runSnippetDescription()).not.toContain("Contract mode");
    const kept = runSnippetDescription("wrathbench");
    expect(kept).not.toContain("AgentServices([kinds[, radius]])");
    expect(kept).not.toContain("AgentPath (a route preview");
    expect(kept).toContain("off in contract mode (wrathbench): <why>");
    expect(kept).toContain("AgentNearby, AgentFindNpc");
    const { tools } = await (await connect("wrathbench")).listTools();
    expect(tools.find((t) => t.name === "run_snippet")?.description).toBe(kept);
    // No tool is hidden: world_point and take_screenshot are the client's own rendering (see the README).
    expect(tools.map((t) => t.name)).toContain("world_point");
    expect(tools.find((t) => t.name === "client_status")?.description).toContain("off in contract mode (<name>)");
  });

  test("a client keeping the contract is driven, every request naming it, checked again only after a while", async () => {
    const client = await connect("wrathbench");
    expect((await call(client, "run_snippet", { code: "return 1" })).isError).toBeFalsy();
    expect((await call(client, "world_point", { u: 1, v: 2 })).isError).toBeFalsy();
    expect(paths).toEqual(["GET /status", "POST /lua", "GET /point"]);
    expect(headers).toEqual(["wrathbench", "wrathbench", "wrathbench"]);
  });

  test("an assist that is off reaches the agent through run_snippet as nil and its reason", async () => {
    const client = await connect("wrathbench");
    for (const assist of ["AgentServices", "AgentPath"]) {
      const result = await call(client, "run_snippet", { code: `return ${assist}()` });
      expect(result.isError).toBeFalsy();
      expect(textOf(result)).toMatch(new RegExp(`^ok \\(\\d+ms\\)\\n=> null, "off in contract mode \\(wrathbench\\): ${assist} is off"$`));
    }
  });

  test("a client without the contract is refused before anything reaches it", async () => {
    clientContract = null;
    const client = await connect("wrathbench");
    for (const [name, args] of [
      ["run_snippet", { code: "return 1" }],
      ["take_screenshot", {}],
      ["world_point", { u: 1, v: 2 }],
      ["read_events", {}],
      ["list_files", {}],
      ["write_file", { path: "grind/loop.lua", content: "return {}" }],
      ["read_file", { path: "grind/loop.lua" }],
      ["state_summary", {}],
    ] as const) {
      const result = await call(client, name, args);
      expect(result.isError, name).toBe(true);
      expect(textOf(result)).toContain("the client reports no contract");
      expect(textOf(result)).toContain("--agent-contract wrathbench");
    }
    expect(paths.every((p) => p === "GET /status")).toBe(true);
    // client_status itself still answers, with both settings.
    const status = JSON.parse(textOf(await call(client, "client_status")));
    expect(status.contract).toBeNull();
    expect(status.mcp_contract).toBe("wrathbench");
  });

  test("without the setting nothing is checked, no header is sent and status is the client's own", async () => {
    clientContract = null;
    const client = await connect();
    expect((await call(client, "run_snippet", { code: "return 1" })).isError).toBeFalsy();
    expect(paths).toEqual(["POST /lua"]);
    expect(headers).toEqual([null]);
    expect(JSON.parse(textOf(await call(client, "client_status")))).toEqual({ state: "InWorld", in_world: true, time: 100, contract: null });
  });

  test("a client restarted without the contract inside the check's window is refused by the client itself, and checked again", async () => {
    const client = agent("wrathbench");
    await client.lua("return 1");
    clientContract = null;
    // Within 30 s the guard trusts its last check; the header stops the call at the client.
    await expect(client.lua("return 2")).rejects.toThrow(/HTTP 409/);
    // The refusal forgets the check: the next call reads /status and is held back before sending.
    await expect(client.lua("return 3")).rejects.toThrow(/reports no contract/);
    expect(served).toEqual(["POST /lua"]);
  });

  test("a client whose clock went back has restarted: the next call checks again", async () => {
    const client = agent("wrathbench");
    await client.lua("return 1");
    clientTime = 5;
    clientContract = null;
    headerAware = false; // an old client that would serve anything
    await client.status();
    await expect(client.lua("return 2")).rejects.toThrow(/reports no contract/);
    expect(served).toEqual(["POST /lua"]);
  });
});

describe("the scorecard and the judge in contract mode", () => {
  test("a monitor on a client without the contract runs nothing on it, and a proposal is refused", async () => {
    clientContract = null;
    headerAware = false; // even a client that would not refuse the header
    const client = agent("wrathbench");
    const monitor = new Monitor({ client, intervalMs: 60_000, dir: scratch() });
    await monitor.tick();
    await monitor.tick();
    expect(typeof monitor.ready()).toBe("string");
    expect(monitor.ready()).toContain("reports no contract");
    const mcp = await connect("wrathbench", { judging: monitor.ready });
    const proposed = await call(mcp, "propose_file", { path: "grind/loop.lua", content: "AgentServices()", claim: "x" });
    expect(proposed.isError).toBe(true);
    expect(served).toEqual([]);
    expect(paths.every((p) => p === "GET /status")).toBe(true);
  });

  test("recovering a trial that was running loads nothing on a client without the contract", async () => {
    const dir = scratch();
    const store = new SampleStore(join(dir, "characters"));
    const before = new Judge({ dir, port: agent(), store, latest: () => undefined, maxGapMs: 90_000 });
    const champion = before.versions.add("grind.loop", "return {}");
    const { trial, version } = before.propose("grind.loop", "AgentServices() return {}", "x");
    before.ledger.append({ kind: "started", trial, module: "grind.loop", champion, candidate: version, character: "Beta-Plusview", config: DEFAULT_CONFIG });
    clientContract = null;
    headerAware = false;
    const judge = new Judge({ dir, port: agent("wrathbench"), store, latest: () => undefined, maxGapMs: 90_000 });
    await judge.recover();
    expect(served).toEqual([]);
    expect(paths.every((p) => p === "GET /status")).toBe(true);
    const ended = judge.ledger.entries().find((e) => e.kind === "ended") as { reason?: string } | undefined;
    expect(ended?.reason).toContain("reports no contract");
  });

  test("the guard reads status again once its check is old, and forgets a mismatch at once", async () => {
    let now = 0;
    let reported: unknown = KEPT;
    let reads = 0;
    const guard = new ContractGuard(
      "wrathbench",
      {
        status: async () => {
          reads++;
          return { contract: reported };
        },
      },
      () => now,
    );
    await guard.check();
    now = CONTRACT_CHECK_MS - 1;
    await guard.check();
    expect(reads).toBe(1);
    now = CONTRACT_CHECK_MS;
    reported = { name: "other" };
    await expect(guard.check()).rejects.toThrow(/reports contract other/);
    reported = KEPT;
    await guard.check();
    expect(reads).toBe(3);
  });
});
