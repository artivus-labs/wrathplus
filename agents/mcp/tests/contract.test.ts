import { afterAll, afterEach, beforeAll, describe, expect, test } from "bun:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { AgentClient } from "../src/client.ts";
import { CONTRACT_CHECK_MS, ContractGuard, contractFromEnv } from "../src/contract.ts";
import { configFromEnv } from "../src/index.ts";
import { createServer, luaDescription } from "../src/tools.ts";

const TOKEN = "test-token-0123456789";
const KEPT = { name: "wrathbench", off: [{ assist: "AgentServices", why: "spawn tables" }] };

/** A stand-in control port: /status reports `clientContract`; every request's path is recorded. */
let paths: string[] = [];
let clientContract: unknown = KEPT;
let port: ReturnType<typeof Bun.serve>;

beforeAll(() => {
  port = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch(request) {
      const path = new URL(request.url).pathname;
      paths.push(path);
      if (path === "/status") return Response.json({ state: "InWorld", in_world: true, contract: clientContract });
      if (path === "/lua") return Response.json({ ok: true, values: [1], output: [] });
      if (path === "/events") return Response.json({ events: [], next: 0, missed: 0 });
      return Response.json({ x: 1, y: 2, z: 3 });
    },
  });
});

afterAll(() => port.stop(true));

afterEach(() => {
  paths = [];
  clientContract = KEPT;
});

async function connect(contract?: "wrathbench"): Promise<Client> {
  const server = createServer(new AgentClient(port.url.href, TOKEN), contract ? { contract } : {});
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
  test("the lua tool leaves out the assists that are off and says why", async () => {
    expect(luaDescription()).toContain("AgentServices([kinds[, radius]])");
    expect(luaDescription()).toContain("AgentPath (a route preview");
    expect(luaDescription()).not.toContain("Contract mode");
    const kept = luaDescription("wrathbench");
    expect(kept).not.toContain("AgentServices([kinds[, radius]])");
    expect(kept).not.toContain("AgentPath (a route preview");
    expect(kept).toContain('off in contract mode (wrathbench): <why>');
    expect(kept).toContain("AgentNearby, AgentFindNpc");
    const { tools } = await (await connect("wrathbench")).listTools();
    expect(tools.find((t) => t.name === "lua")?.description).toBe(kept);
    // No tool is hidden: point and screenshot are the client's own rendering (see the README).
    expect(tools.map((t) => t.name)).toContain("point");
    expect(tools.find((t) => t.name === "status")?.description).toContain("off in contract mode (<name>)");
  });

  test("a client keeping the contract is driven, and checked again only after a while", async () => {
    const client = await connect("wrathbench");
    expect((await call(client, "lua", { code: "return 1" })).isError).toBeFalsy();
    expect((await call(client, "point", { u: 1, v: 2 })).isError).toBeFalsy();
    expect(paths).toEqual(["/status", "/lua", "/point"]);
  });

  test("a client without the contract is refused before anything reaches it", async () => {
    clientContract = null;
    const client = await connect("wrathbench");
    for (const [name, args] of [
      ["lua", { code: "return 1" }],
      ["screenshot", {}],
      ["point", { u: 1, v: 2 }],
      ["events", {}],
    ] as const) {
      const result = await call(client, name, args);
      expect(result.isError, name).toBe(true);
      expect(textOf(result)).toContain("the client reports no contract");
      expect(textOf(result)).toContain("--agent-contract wrathbench");
    }
    expect(paths.every((p) => p === "/status")).toBe(true);
    // status itself still answers, with both settings.
    const status = JSON.parse(textOf(await call(client, "status")));
    expect(status.contract).toBeNull();
    expect(status.mcp_contract).toBe("wrathbench");
  });

  test("without the setting nothing is checked and status is the client's own", async () => {
    clientContract = null;
    const client = await connect();
    expect((await call(client, "lua", { code: "return 1" })).isError).toBeFalsy();
    expect(paths).toEqual(["/lua"]);
    expect(JSON.parse(textOf(await call(client, "status")))).toEqual({ state: "InWorld", in_world: true, contract: null });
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
