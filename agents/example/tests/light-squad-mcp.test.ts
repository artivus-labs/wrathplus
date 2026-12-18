import { describe, expect, test } from "bun:test";
import { ICECROWN_CITADEL_25_EVAL_ID, ICECROWN_CITADEL_25_MEMBERS } from "../../console/server/evals-icc.ts";
import {
  EVAL_PORTAL_DEFAULTS,
  handleJsonRpcRequest,
  LightSquadManager,
  scrubSecret,
  selectLightSeats,
  type LightClient,
  type LightUnitView,
} from "../src/evals/light-squad-mcp.ts";
import { buildLightSquadPrompt, runLightSquad } from "../src/evals/light-squad-runner.ts";
import { selectHybridLightMembers, selectPartyMembers } from "../src/evals/party.ts";

function makeFakeClient(opts: {
  map?: number;
  x?: number;
  y?: number;
  z?: number;
  units?: LightUnitView[];
  chat?: Array<{ seq: number; ts: number; type: number; senderName?: string; message: string }>;
  closed?: boolean;
  failMoveOnce?: boolean;
}): LightClient & { closedFlag: boolean; loggedOut: boolean; moveCalls: number; rawCalls: number } {
  let map = opts.map ?? 571;
  let pos = { x: opts.x ?? 5785, y: opts.y ?? 2068, z: opts.z ?? 636.6 };
  let moveAttempts = 0;
  const nearbyMap = new Map<string, unknown>([
    ["101", { guid: "101" }],
    ["102", { guid: "102" }],
  ]);
  const client = {
    closedFlag: Boolean(opts.closed),
    loggedOut: false,
    moveCalls: 0,
    rawCalls: 0,
    get events() {
      return { closed: client.closedFlag };
    },
    state: {
      self: {
        get position() {
          return { value: { ...pos, map } };
        },
        get map() {
          return { value: { id: map } };
        },
        health: { value: 35000 },
        maxHealth: { value: 35000 },
        dead: { value: false },
        inCombat: { value: false },
      },
      // Real SDK StateCache.nearby is a Map (regression guard for the crash when called as a function).
      nearby: nearbyMap,
      chat: opts.chat ?? [{ seq: 1, ts: 1000, type: 3, senderName: "Tankraidb", message: "Pulling Marrowgar!" }],
      units: () => opts.units ?? [],
      group: () => ({ members: new Array(25).fill({}) }),
      spells: () => [],
    },
    async createSession() {
      return { guid: "42" };
    },
    async moveTo(target: { x: number; y: number; z: number }) {
      client.moveCalls += 1;
      moveAttempts += 1;
      if (opts.failMoveOnce && moveAttempts === 1) {
        return { status: "stuck" };
      }
      pos = { ...target };
      if (map === 571 && Math.abs(target.x - 5772.11) < 5) {
        map = 631;
        return { status: "transferred" };
      }
      return { status: "arrived" };
    },
    async raw() {
      client.rawCalls += 1;
      return { ok: true };
    },
    async logout() {
      client.loggedOut = true;
      return { ok: true };
    },
    close() {
      client.closedFlag = true;
    },
  };
  return client;
}

describe("hardened WrathBench light-squad MCP & hybrid party split", () => {
  test("selectLightSeats and selectHybridLightMembers split 25-man ICC into 2 WrathPlus + 23 light seats", () => {
    const wp = selectPartyMembers(ICECROWN_CITADEL_25_MEMBERS, ["Tankraidb", "Healraidd"]);
    expect(wp.map((m) => m.character)).toEqual(["Tankraidb", "Healraidd"]);

    const light = selectHybridLightMembers(ICECROWN_CITADEL_25_MEMBERS, wp);
    expect(light).toHaveLength(23);
    expect(light.some((m) => m.character === "Tankraidb")).toBe(false);
    expect(light.some((m) => m.character === "Healraidd")).toBe(false);

    const seats = selectLightSeats(ICECROWN_CITADEL_25_EVAL_ID, { exclude: ["Tankraidb", "Healraidd"] });
    expect(seats).toHaveLength(23);
    expect(seats[0]?.character).toBe("Tankraidc");
  });

  test("login_squad isolates failures, scrubs secrets, and reconnects closed sessions", async () => {
    const secret = "super-secret-token-xyz";
    const fakeByAccount = new Map<string, ReturnType<typeof makeFakeClient>>();
    let attemptsForEval04 = 0;

    const mgr = new LightSquadManager({
      seats: [
        { member: "protpaladin", character: "Tankraidc", account: "EVAL02", role: "protection Paladin (tank)" },
        { member: "discpriest", character: "Healraide", account: "EVAL04", role: "discipline Priest (healer)" },
      ],
      moduleUrl: "http://127.0.0.1:8086",
      moduleSecret: secret,
      defaultPortal: EVAL_PORTAL_DEFAULTS[ICECROWN_CITADEL_25_EVAL_ID],
      connectClient: async ({ account }) => {
        if (account === "EVAL04") {
          attemptsForEval04 += 1;
          if (attemptsForEval04 === 1) {
            throw new Error(`auth rejected for secret=${secret}`);
          }
        }
        const c = makeFakeClient({ map: 571 });
        fakeByAccount.set(account, c);
        return c;
      },
      log: () => {},
    });

    const res1 = await mgr.handleTool("login_squad");
    expect(res1.isError).toBeUndefined();
    expect(res1.text).not.toContain(secret);
    expect(res1.text).toContain("[REDACTED]");
    const body1 = JSON.parse(res1.text) as { okCount: number; total: number };
    expect(body1.okCount).toBe(1);
    expect(body1.total).toBe(2);

    // Simulate WebSocket drop on Tankraidc and retry login_squad: both should reconnect cleanly.
    fakeByAccount.get("EVAL02")!.closedFlag = true;
    const res2 = await mgr.handleTool("login_squad");
    const body2 = JSON.parse(res2.text) as { okCount: number; total: number };
    expect(body2.okCount).toBe(2);
    expect(mgr.onlineCount).toBe(2);
  });

  test("squad_status reads Map nearby.size, state.units(), and recentChat without crashing", async () => {
    const units: LightUnitView[] = [
      { guid: "10", name: "Tankraidb", type: "player", reaction: "friendly", health: 42000, maxHealth: 42000, distance: 8.4, x: 80.2, y: 2211.1, z: 30.0 },
      { guid: "20", name: "The Damned", type: "unit", entry: 37011, reaction: "hostile", health: 1500000, maxHealth: 1500000, distance: 35.2, x: -30.0, y: 2211.0, z: 30.0 },
    ];
    const mgr = new LightSquadManager({
      seats: [{ member: "protpaladin", character: "Tankraidc", account: "EVAL02", role: "protection Paladin (tank)" }],
      moduleUrl: "http://127.0.0.1:8086",
      moduleSecret: "test-secret",
      defaultPortal: EVAL_PORTAL_DEFAULTS[ICECROWN_CITADEL_25_EVAL_ID],
      connectClient: async () => makeFakeClient({ map: 631, units }),
      log: () => {},
    });

    await mgr.handleTool("login_squad");
    const res = await mgr.handleTool("squad_status");
    expect(res.isError).toBeUndefined();
    const parsed = JSON.parse(res.text) as {
      online: number;
      inInstance: number;
      seats: Array<{ nearbyCount: number; raidSize: number }>;
      nearbyFromLead: Array<{ name: string; reaction: string }>;
      recentChat: Array<{ sender: string; message: string }>;
    };
    expect(parsed.online).toBe(1);
    expect(parsed.inInstance).toBe(1);
    expect(parsed.seats[0]?.nearbyCount).toBe(2);
    expect(parsed.seats[0]?.raidSize).toBe(25);
    expect(parsed.nearbyFromLead.map((u) => u.name)).toEqual(["Tankraidb", "The Damned"]);
    expect(parsed.recentChat[0]?.sender).toBe("Tankraidb");
  });

  test("enter_instance_all retries stragglers and rally_to moves squad onto Tankraidb", async () => {
    const clients = new Map<string, ReturnType<typeof makeFakeClient>>();
    const mgr = new LightSquadManager({
      seats: [
        { member: "protpaladin", character: "Tankraidc", account: "EVAL02", role: "protection Paladin (tank)" },
        { member: "arcanemage", character: "Mageraidg", account: "EVAL06", role: "arcane Mage (damage)" },
      ],
      moduleUrl: "http://127.0.0.1:8086",
      moduleSecret: "test-secret",
      defaultPortal: EVAL_PORTAL_DEFAULTS[ICECROWN_CITADEL_25_EVAL_ID],
      connectClient: async ({ account }) => {
        const c = makeFakeClient({
          map: 571,
          failMoveOnce: account === "EVAL06",
          units: [
            { guid: "10", name: "Tankraidb", type: "player", reaction: "friendly", distance: 12, x: 55.5, y: 2211.0, z: 30.1 },
          ],
        });
        clients.set(account, c);
        return c;
      },
      log: () => {},
    });

    await mgr.handleTool("login_squad");
    const enterRes = await mgr.handleTool("enter_instance_all");
    const enterParsed = JSON.parse(enterRes.text) as { entered: number; total: number };
    expect(enterParsed.entered).toBe(2);
    expect(clients.get("EVAL06")!.moveCalls).toBe(2); // Retried once automatically.

    const rallyRes = await mgr.handleTool("rally_to", { player: "Tankraidb" });
    const rallyParsed = JSON.parse(rallyRes.text) as { arrived: number; target: string };
    expect(rallyParsed.target).toBe("Tankraidb");
    expect(rallyParsed.arrived).toBe(2);

    const out = await mgr.handleTool("logout_squad");
    expect(out.text).toContain("Logged out 2");
    expect(clients.get("EVAL02")!.loggedOut).toBe(true);
    expect(clients.get("EVAL06")!.loggedOut).toBe(true);
  });

  test("run_squad_code and handleJsonRpcRequest trap runtime errors and timeouts safely", async () => {
    const mgr = new LightSquadManager({
      seats: [{ member: "protpaladin", character: "Tankraidc", account: "EVAL02", role: "protection Paladin (tank)" }],
      moduleUrl: "http://127.0.0.1:8086",
      moduleSecret: "secret-1234",
      codeTimeoutMs: 50,
      connectClient: async () => makeFakeClient({ map: 631 }),
      log: () => {},
    });
    await mgr.handleTool("login_squad");

    const errReply = await handleJsonRpcRequest(mgr, {
      id: 7,
      method: "tools/call",
      params: { name: "run_squad_code", arguments: { code: "throw new Error('boom secret-1234')" } },
    });
    const resObj = (errReply as { result: { isError?: boolean; content: Array<{ text: string }> } }).result;
    expect(resObj.isError).toBe(true);
    expect(resObj.content[0]?.text).toContain("boom [REDACTED]");
    expect(resObj.content[0]?.text).not.toContain("secret-1234");
    expect(mgr.onlineCount).toBe(1); // Server and sessions stayed alive!

    const timeoutReply = await mgr.handleTool("run_squad_code", { code: "await sleep(250)", timeoutMs: 40 });
    expect(timeoutReply.isError).toBe(true);
    expect(timeoutReply.text).toContain("timed out");
    expect(scrubSecret("abc secret-1234 def", "secret-1234")).toBe("abc [REDACTED] def");
  });

  test("buildLightSquadPrompt and runLightSquad wire MCP exclusion and AbortSignal cleanly", async () => {
    const wp = selectPartyMembers(ICECROWN_CITADEL_25_MEMBERS, ["Tankraidb", "Healraidd"]);
    const light = selectHybridLightMembers(ICECROWN_CITADEL_25_MEMBERS, wp);
    const prompt = buildLightSquadPrompt({
      evalId: ICECROWN_CITADEL_25_EVAL_ID,
      evalName: "Icecrown Citadel (25-Player)",
      lightSeats: selectLightSeats(ICECROWN_CITADEL_25_EVAL_ID, { exclude: ["Tankraidb", "Healraidd"] }),
      wrathplusMembers: wp,
      maxDurationMs: 5 * 60_000,
    });
    expect(prompt).toContain("23 raid/party members");
    expect(prompt).toContain("Tankraidb");
    expect(prompt).toContain("Healraidd");
    expect(prompt).toContain("client.state.nearby` is a Map");

    let seenArgs: string[] = [];
    const ac = new AbortController();
    const res = await runLightSquad({
      evalId: ICECROWN_CITADEL_25_EVAL_ID,
      evalName: "Icecrown Citadel (25-Player)",
      lightMembers: light,
      wrathplusMembers: wp,
      wrathbenchDir: "/tmp/wrathbench",
      moduleSecret: "unit-test-secret",
      model: "sonnet",
      maxDurationMs: 300_000,
      signal: ac.signal,
      log: () => {},
      queryFn: ({ options }) => {
        const srv = options?.mcpServers?.wrathbench as { args?: string[] } | undefined;
        seenArgs = srv?.args ?? [];
        return (async function* () {
          yield {
            type: "assistant",
            message: { content: [{ type: "tool_use", name: "mcp__wrathbench__login_squad" }] },
          } as never;
          yield {
            type: "result",
            total_cost_usd: 0.12,
            is_error: false,
          } as never;
        })();
      },
    });
    expect(res.status).toBe("completed");
    expect(res.turns).toBe(1);
    expect(res.costUsd).toBe(0.12);
    expect(seenArgs).toContain("--exclude");
    expect(seenArgs).toContain("Tankraidb,Healraidd");
  });
});
