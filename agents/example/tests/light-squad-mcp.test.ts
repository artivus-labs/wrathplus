import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ICECROWN_CITADEL_25_EVAL_ID, ICECROWN_CITADEL_25_MEMBERS } from "../../console/server/evals-icc.ts";
import { createBudgetAllocator } from "../src/evals/drivers/shared.ts";
import {
  EVAL_PORTAL_DEFAULTS,
  handleJsonRpcRequest,
  LIGHT_SQUAD_TOOLS,
  LightSquadManager,
  scrubSecret,
  selectLightSeats,
  type LightClient,
  type LightGroupState,
  type LightUnitView,
  type SquadHealthEvent,
} from "../src/evals/light-squad-mcp.ts";
import {
  buildLightSquadMcpEnv,
  buildLightSquadPrompt,
  runLightSquad,
} from "../src/evals/light-squad-runner.ts";
import {
  formatPartySummary,
  runPartyEval,
  selectHybridLightMembers,
  selectPartyMembers,
  type SpawnedClient,
} from "../src/evals/party.ts";
import type { EvalRunnerSummary } from "../src/evals/types.ts";

function makeFakeClient(opts: {
  guid?: string;
  map?: number;
  x?: number;
  y?: number;
  z?: number;
  hp?: number;
  maxHp?: number;
  dead?: boolean;
  units?: LightUnitView[];
  group?: LightGroupState;
  spells?: Array<{ spellId?: number; name?: string; rank?: string; passive?: boolean }>;
  chat?: Array<{ seq: number; ts: number; type: number; senderName?: string; message: string }>;
  closed?: boolean;
  failMoveOnce?: boolean;
  hangLogout?: boolean;
  castDelayMs?: number;
} = {}): LightClient & {
  closedFlag: boolean;
  loggedOut: boolean;
  moveCalls: number;
  rawCalls: number;
  castCalls: Array<{ spell: string | number; targetGuid?: string }>;
  attackCalls: string[];
  repopCalls: number;
} {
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
    castCalls: [] as Array<{ spell: string | number; targetGuid?: string }>,
    attackCalls: [] as string[],
    repopCalls: 0,
    get events() {
      return { closed: client.closedFlag };
    },
    state: {
      self: {
        guid: opts.guid ?? "42",
        get position() {
          return { value: { ...pos, map } };
        },
        get map() {
          return { value: { id: map } };
        },
        health: { value: opts.hp ?? 35000 },
        maxHealth: { value: opts.maxHp ?? 35000 },
        dead: { value: Boolean(opts.dead) },
        inCombat: { value: false },
      },
      // Real SDK StateCache.nearby is a Map (regression guard for the crash when called as a function).
      nearby: nearbyMap,
      chat: opts.chat ?? [{ seq: 1, ts: 1000, type: 3, senderName: "Tankraidb", message: "Pulling Marrowgar!" }],
      units: () => opts.units ?? [],
      group: () =>
        opts.group ?? {
          inGroup: true,
          members: [
            { guid: "10", name: "Tankraidb", online: true },
            ...new Array(24).fill({}).map((_, i) => ({ guid: String(100 + i), name: `Member${i}`, online: true })),
          ],
        },
      spells: () =>
        opts.spells ?? [
          { spellId: 48161, name: "Power Word: Fortitude", rank: "Rank 8", passive: false },
          { spellId: 100, name: "Passive Armor", passive: true },
        ],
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
    async castSpell(spell: string | number, targetGuid?: string) {
      if (opts.castDelayMs) await Bun.sleep(opts.castDelayMs);
      client.castCalls.push({ spell, targetGuid });
      return { ok: true };
    },
    async attackStart(targetGuid: string) {
      client.attackCalls.push(targetGuid);
      return { ok: true };
    },
    async repop() {
      client.repopCalls += 1;
      return { ok: true };
    },
    async logout() {
      if (opts.hangLogout) {
        await new Promise(() => {}); // Never resolves.
      }
      client.loggedOut = true;
      return { ok: true };
    },
    close() {
      client.closedFlag = true;
    },
  };
  return client;
}

function makeFakeSpawnedClient(
  spec: (typeof ICECROWN_CITADEL_25_MEMBERS)[number],
  port: number,
  onKill: () => void,
): SpawnedClient {
  let exitCode: number | null = null;
  let resolveExit!: (code: number) => void;
  const exited = new Promise<number>((r) => {
    resolveExit = r;
  });
  return {
    spec,
    port,
    url: `http://127.0.0.1:${port}`,
    homeDir: `/tmp/fake-${spec.character}`,
    tokenFile: `/tmp/fake-${spec.character}.tok`,
    token: "fake-token",
    headed: false,
    proc: {
      get exitCode() {
        return exitCode;
      },
      exited,
      kill() {
        onKill();
        if (exitCode === null) {
          exitCode = 0;
          resolveExit(0);
        }
      },
    },
  };
}

function makeMemberSummary(
  spec: (typeof ICECROWN_CITADEL_25_MEMBERS)[number],
  costUsd: number | null,
  status: "failed" | "stopped" | "passed" = "stopped",
): EvalRunnerSummary {
  return {
    run: {
      id: `run-${spec.character}`,
      evalId: ICECROWN_CITADEL_25_EVAL_ID,
      lane: "wrathplus",
      driver: "claude",
      model: "sonnet",
      contract: "wrathbench",
      autoplay: false,
      standard: true,
      status,
      endReason: status === "passed" ? "goal-complete" : "manual-stop",
      startedAt: new Date().toISOString(),
      endedAt: new Date().toISOString(),
      maxDurationMs: 60_000,
      character: { name: spec.character, race: spec.raceName, class: spec.className },
      agentId: spec.account,
      turns: 2,
      toolCalls: 1,
      costUsd,
      tokens: null,
      hasSession: true,
    },
    score: {
      evalId: ICECROWN_CITADEL_25_EVAL_ID,
      total: 10,
      maxTotal: 100,
      passed: status === "passed",
      quests: [],
      coreQuestsDone: 0,
      coreQuestsTotal: 0,
      updatedAt: new Date().toISOString(),
      rubric: {
        goal: { score: 0, max: 50, detail: "not killed" },
        quests: { score: 0, max: 0, detail: "" },
        progression: { score: 0, max: 20, detail: "" },
        survival: { score: 10, max: 20, detail: "" },
        speed: { score: 0, max: 10, detail: "" },
      },
      metrics: {
        durationMs: 1000,
        level: 80,
        xpGained: 0,
        moneyGained: 0,
        deaths: 0,
        completedQuestIds: [],
        reachedGoldshire: false,
        reachedGoldshireAtMs: null,
        reportTurnedIn: false,
        reportTurnedInAtMs: null,
        closestMarshalYards: null,
        zonesVisited: [],
        areasVisited: [],
        enteredInstance: false,
        killedBossEntries: [],
        goalBossKilled: false,
      },
    },
  };
}

describe("hardened WrathBench light-squad MCP & hybrid party safeguards", () => {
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

  test("exposes ONLY validated structured actions (no arbitrary JS eval/run_squad_code)", async () => {
    const toolNames: string[] = LIGHT_SQUAD_TOOLS.map((t) => t.name);
    expect(toolNames).not.toContain("run_squad_code");
    const mgr = new LightSquadManager({
      seats: [{ member: "protpaladin", character: "Tankraidc", account: "EVAL02", role: "protection Paladin (tank)", roleKind: "tank" }],
      moduleUrl: "http://127.0.0.1:8086",
      moduleSecret: "secret-abc",
      connectClient: async () => makeFakeClient({ map: 631 }),
      log: () => {},
    });
    const reply = await handleJsonRpcRequest(mgr, {
      id: 1,
      method: "tools/call",
      params: { name: "run_squad_code", arguments: { code: "process.exit(1)" } },
    });
    const res = (reply as { result: { isError?: boolean; content: Array<{ text: string }> } }).result;
    expect(res.isError).toBe(true);
    expect(res.content[0]?.text).toContain("Unknown tool");
  });

  test("login_squad isolates failures, scrubs secrets, and reconnects closed sessions", async () => {
    const secret = "super-secret-token-xyz";
    const fakeByAccount = new Map<string, ReturnType<typeof makeFakeClient>>();
    let attemptsForEval04 = 0;

    const mgr = new LightSquadManager({
      seats: [
        { member: "protpaladin", character: "Tankraidc", account: "EVAL02", role: "protection Paladin (tank)", roleKind: "tank" },
        { member: "discpriest", character: "Healraide", account: "EVAL04", role: "discipline Priest (healer)", roleKind: "healer" },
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
    expect(scrubSecret(`val=${secret}`, secret)).toBe("val=[REDACTED]");
    const body1 = JSON.parse(res1.text) as { okCount: number; total: number };
    expect(body1.okCount).toBe(1);
    expect(body1.total).toBe(2);

    fakeByAccount.get("EVAL02")!.closedFlag = true;
    const res2 = await mgr.handleTool("login_squad");
    const body2 = JSON.parse(res2.text) as { okCount: number; total: number };
    expect(body2.okCount).toBe(2);
    expect(mgr.onlineCount).toBe(2);
  });

  test("late-resolving connections after login timeout or shutdown are closed automatically, and hung logout still closes sockets", async () => {
    let lateClient: ReturnType<typeof makeFakeClient> | null = null;
    const mgrLate = new LightSquadManager({
      seats: [{ member: "protpaladin", character: "Tankraidc", account: "EVAL02", role: "protection Paladin (tank)", roleKind: "tank" }],
      moduleUrl: "http://127.0.0.1:8086",
      moduleSecret: "test-secret",
      loginTimeoutMs: 15,
      connectClient: async () => {
        await Bun.sleep(80);
        lateClient = makeFakeClient({ map: 571 });
        return lateClient;
      },
      log: () => {},
    });

    const loginRes = await mgrLate.handleTool("login_squad");
    const loginParsed = JSON.parse(loginRes.text) as { okCount: number };
    expect(loginParsed.okCount).toBe(0);
    expect(mgrLate.onlineCount).toBe(0);

    // Wait past the 80ms delayed connection resolution and confirm it was immediately closed!
    await Bun.sleep(110);
    expect(lateClient).not.toBeNull();
    expect(lateClient!.closedFlag).toBe(true);
    expect(mgrLate.onlineCount).toBe(0);

    // Now verify hung logout() triggers per-client timeout, STILL closes the socket, and reports incomplete accurately!
    const hungClient = makeFakeClient({ map: 631, hangLogout: true });
    const mgrHung = new LightSquadManager({
      seats: [{ member: "protpaladin", character: "Tankraidc", account: "EVAL02", role: "protection Paladin (tank)", roleKind: "tank" }],
      moduleUrl: "http://127.0.0.1:8086",
      moduleSecret: "test-secret",
      logoutTimeoutMs: 25,
      connectClient: async () => hungClient,
      log: () => {},
    });
    await mgrHung.handleTool("login_squad");
    expect(hungClient.closedFlag).toBe(false);

    const logoutRes = await mgrHung.handleTool("logout_squad");
    expect(logoutRes.isError).toBe(true);
    const logoutParsed = JSON.parse(logoutRes.text) as { total: number; loggedOut: number; forcedClosed: number; incomplete: boolean };
    expect(logoutParsed).toEqual({ total: 1, loggedOut: 0, forcedClosed: 1, incomplete: true });
    expect(hungClient.closedFlag).toBe(true);
    expect(mgrHung.onlineCount).toBe(0);

    // Permanent shutdown rejects subsequent login_squad calls cleanly.
    await mgrHung.logoutAll(true);
    const afterShutdown = await mgrHung.handleTool("login_squad");
    expect(afterShutdown.isError).toBe(true);
  });

  test("squad_status, enter_instance_all, rally_to, cast_squad, attack_squad, inspect_spells, and combat_round work cleanly and stay responsive on cancellation", async () => {
    const units: LightUnitView[] = [
      { guid: "10", name: "Tankraidb", type: "player", reaction: "friendly", health: 20000, maxHealth: 40000, distance: 8.4, x: 80.2, y: 2211.1, z: 30.0 },
      { guid: "20", name: "The Damned", type: "unit", entry: 37011, reaction: "hostile", health: 1500000, maxHealth: 1500000, distance: 25.0, x: 55.0, y: 2211.0, z: 30.0 },
    ];
    const clientsByAcct = new Map<string, ReturnType<typeof makeFakeClient>>();
    const mgr = new LightSquadManager({
      seats: [
        { member: "protpaladin", character: "Tankraidc", account: "EVAL02", role: "protection Paladin (tank)", roleKind: "tank" },
        { member: "discpriest", character: "Healraide", account: "EVAL04", role: "discipline Priest (healer)", roleKind: "healer" },
        { member: "arcanemage", character: "Mageraidg", account: "EVAL06", role: "arcane Mage (damage)", roleKind: "damage" },
      ],
      moduleUrl: "http://127.0.0.1:8086",
      moduleSecret: "test-secret",
      defaultPortal: EVAL_PORTAL_DEFAULTS[ICECROWN_CITADEL_25_EVAL_ID],
      connectClient: async ({ account }) => {
        const c = makeFakeClient({
          map: 571,
          units,
          failMoveOnce: account === "EVAL06",
          castDelayMs: 5,
        });
        clientsByAcct.set(account, c);
        return c;
      },
      log: () => {},
    });

    await mgr.handleTool("login_squad");
    const enterParsed = JSON.parse((await mgr.handleTool("enter_instance_all")).text) as { entered: number };
    expect(enterParsed.entered).toBe(3);
    expect(clientsByAcct.get("EVAL06")!.moveCalls).toBe(2);

    const statusParsed = JSON.parse((await mgr.handleTool("squad_status")).text) as {
      online: number;
      inInstance: number;
      seats: Array<{ nearbyCount: number; raidSize: number }>;
      nearbyFromLead: Array<{ name: string }>;
      recentChat: Array<{ sender: string }>;
    };
    expect(statusParsed.online).toBe(3);
    expect(statusParsed.inInstance).toBe(3);
    expect(statusParsed.seats[0]?.nearbyCount).toBe(2);
    expect(statusParsed.nearbyFromLead.map((u) => u.name)).toEqual(["Tankraidb", "The Damned"]);
    expect(statusParsed.recentChat[0]?.sender).toBe("Tankraidb");

    const rallyParsed = JSON.parse((await mgr.handleTool("rally_to", { player: "Tankraidb" })).text) as { arrived: number };
    expect(rallyParsed.arrived).toBe(3);

    const spellsParsed = JSON.parse((await mgr.handleTool("inspect_spells", { roles: ["healer"] })).text) as {
      seats: Array<{ spells: Array<{ name: string }> }>;
    };
    expect(spellsParsed.seats[0]?.spells.map((s) => s.name)).toEqual(["Power Word: Fortitude"]);

    const castParsed = JSON.parse(
      (await mgr.handleTool("cast_squad", { spell: "Flash Heal", targetMode: "lowest_hp_ally", roles: ["healer"] })).text,
    ) as { okCount: number };
    expect(castParsed.okCount).toBe(1);
    expect(clientsByAcct.get("EVAL04")!.castCalls[0]).toEqual({ spell: "Flash Heal", targetGuid: "10" });

    const attackParsed = JSON.parse(
      (await mgr.handleTool("attack_squad", { targetName: "Damned", spell: "Arcane Blast" })).text,
    ) as { engaged: number };
    expect(attackParsed.engaged).toBe(2); // tank + damage (default roles)

    // Start a 5s combat_round, verify squad_status responds immediately while running, then cancel via logout_squad!
    const roundPromise = mgr.handleTool("combat_round", {
      durationSeconds: 5,
      intervalMs: 100,
      targetName: "Damned",
      healSpell: "Flash Heal",
      damageSpell: "Arcane Blast",
    });
    await Bun.sleep(40);
    const liveStatus = await mgr.handleTool("squad_status");
    expect(liveStatus.isError).toBeUndefined();

    const t0 = Date.now();
    const logoutRes = await mgr.handleTool("logout_squad");
    const roundRes = await roundPromise;
    expect(Date.now() - t0).toBeLessThan(500); // Cancelled immediately instead of waiting 5s!
    expect(logoutRes.isError).toBeUndefined();
    const roundParsed = JSON.parse(roundRes.text) as { status: string; ticks: number; healsCast: number; attacksIssued: number };
    expect(roundParsed.status).toBe("cancelled");
    expect(roundParsed.ticks).toBeGreaterThanOrEqual(1);
    expect(roundParsed.healsCast).toBeGreaterThanOrEqual(1);
    expect(roundParsed.attacksIssued).toBeGreaterThanOrEqual(1);
  });

  test("buildLightSquadMcpEnv allowlists env and runLightSquad enforces permissionMode=dontAsk, maxBudgetUsd, and $0 stub", async () => {
    const filteredEnv = buildLightSquadMcpEnv("http://127.0.0.1:8086", "mod-sec", {
      PATH: "/usr/bin",
      HOME: "/Users/test",
      ANTHROPIC_API_KEY: "should-never-leak",
      AWS_SECRET_ACCESS_KEY: "also-never-leak",
    });
    expect(filteredEnv.PATH).toBe("/usr/bin");
    expect(filteredEnv.WRATHBENCH_MODULE_SECRET).toBe("mod-sec");
    expect(filteredEnv.ANTHROPIC_API_KEY).toBeUndefined();
    expect(filteredEnv.AWS_SECRET_ACCESS_KEY).toBeUndefined();

    const wp = selectPartyMembers(ICECROWN_CITADEL_25_MEMBERS, ["Tankraidb", "Healraidd"]);
    const light = selectHybridLightMembers(ICECROWN_CITADEL_25_MEMBERS, wp);
    const prompt = buildLightSquadPrompt({
      evalId: ICECROWN_CITADEL_25_EVAL_ID,
      evalName: "Icecrown Citadel (25-Player)",
      lightSeats: selectLightSeats(ICECROWN_CITADEL_25_EVAL_ID, { exclude: ["Tankraidb", "Healraidd"] }),
      wrathplusMembers: wp,
      maxDurationMs: 5 * 60_000,
    });
    expect(prompt).toContain("structured squad tools");
    expect(prompt).not.toContain("run_squad_code");

    // $0 stub driver must NEVER invoke queryFn!
    let stubCalledQuery = false;
    const stubAbort = new AbortController();
    const stubPromise = runLightSquad({
      driver: "stub",
      evalId: ICECROWN_CITADEL_25_EVAL_ID,
      evalName: "Icecrown Citadel (25-Player)",
      lightMembers: light,
      wrathplusMembers: wp,
      wrathbenchDir: "/tmp/wrathbench",
      model: "stub",
      maxDurationMs: 60_000,
      signal: stubAbort.signal,
      log: () => {},
      queryFn: () => {
        stubCalledQuery = true;
        throw new Error("should not run");
      },
    });
    stubAbort.abort("done");
    const stubRes = await stubPromise;
    expect(stubCalledQuery).toBe(false);
    expect(stubRes.costUsd).toBe(0);

    // Claude driver receives disjoint maxBudgetUsd slice and uses dontAsk (no bypassPermissions).
    const budget = createBudgetAllocator(1.0, 2); // 1 3D member + 1 light squad = $0.50 each
    let seenOpts: Record<string, unknown> | undefined;
    const claudeRes = await runLightSquad({
      driver: "claude",
      evalId: ICECROWN_CITADEL_25_EVAL_ID,
      evalName: "Icecrown Citadel (25-Player)",
      lightMembers: light,
      wrathplusMembers: wp,
      wrathbenchDir: "/tmp/wrathbench",
      moduleSecret: "unit-test-secret",
      model: "sonnet",
      maxDurationMs: 300_000,
      signal: new AbortController().signal,
      budget,
      log: () => {},
      queryFn: ({ options }) => {
        seenOpts = options as unknown as Record<string, unknown>;
        return (async function* () {
          yield {
            type: "assistant",
            message: { content: [{ type: "tool_use", name: "mcp__wrathbench__login_squad" }] },
          } as never;
          yield { type: "result", total_cost_usd: 0.25, is_error: false } as never;
        })();
      },
    });
    expect(claudeRes.status).toBe("completed");
    expect(seenOpts?.permissionMode).toBe("dontAsk");
    expect(seenOpts?.allowDangerouslySkipPermissions).toBeUndefined();
    expect(seenOpts?.maxBudgetUsd).toBe(0.5);
    expect(budget.remainingUsd()).toBeCloseTo(0.75, 4);
  });

  test("runPartyEval rejects unsupported hybrid drivers before staging and enforces disjoint --max-cost-usd across 3D + light squad", async () => {
    const tmpHome = mkdtempSync(join(tmpdir(), "wp-hybrid-party-"));
    try {
      // 1) Codex + --hybrid must fail BEFORE staging/spawning!
      let spawnedAny = false;
      await expect(
        runPartyEval({
          home: tmpHome,
          evalId: ICECROWN_CITADEL_25_EVAL_ID,
          driver: "codex",
          model: "gpt-5.4",
          server: "127.0.0.1:3724",
          realm: "WrathBench",
          binary: "/nonexistent",
          dataDir: "/nonexistent",
          memberFilter: ["Tankraidb"],
          hybrid: true,
          wrathbenchDir: "/tmp/wrathbench",
          spawnClient: () => {
            spawnedAny = true;
            throw new Error("should not spawn");
          },
          log: () => {},
        }),
      ).rejects.toThrow(/does not support --driver "codex"/);
      expect(spawnedAny).toBe(false);

      // 2) Hybrid + --max-cost-usd allocates disjoint leases ($0.50 to 3D member, $0.50 to light squad)
      //    and marks costIncomplete when light squad aborts without final spend.
      const statusServer = Bun.serve({
        port: 0,
        fetch() {
          return Response.json({
            in_world: true,
            phase: "InWorld",
            contract: "wrathbench",
            player: { name: "Tankraidb", race: "Human", class: "WARRIOR", level: 80, map_id: 571 },
          });
        },
      });
      try {
        let memberLeaseLimit: number | undefined;
        let lightLeaseLimit: number | undefined;

        const summary = await runPartyEval({
          home: tmpHome,
          evalId: ICECROWN_CITADEL_25_EVAL_ID,
          driver: "claude",
          model: "sonnet",
          server: "127.0.0.1:3724",
          realm: "WrathBench",
          binary: "/nonexistent",
          dataDir: "/nonexistent",
          basePort: statusServer.port,
          memberFilter: ["Tankraidb"],
          hybrid: true,
          wrathbenchDir: "/tmp/wrathbench",
          maxCostUsd: 1.0,
          spawnClient: (spec, port) => makeFakeSpawnedClient(spec, port, () => {}),
          runLightSquad: async (opts) => {
            const lease = opts.budget?.acquire();
            lightLeaseLimit = lease?.limitUsd;
            await new Promise<void>((r) => opts.signal.addEventListener("abort", () => r(), { once: true }));
            lease?.release(lease.limitUsd);
            return { status: "stopped", endReason: "stopped", turns: 1, costUsd: null };
          },
          runMemberEval: async (opts) => {
            const lease = opts.budget?.acquire();
            memberLeaseLimit = lease?.limitUsd;
            lease?.release(0.35);
            return makeMemberSummary(ICECROWN_CITADEL_25_MEMBERS[0]!, 0.35, "stopped");
          },
          log: () => {},
        });

        expect(memberLeaseLimit).toBe(0.5);
        expect(lightLeaseLimit).toBe(0.5);
        expect(summary.costIncomplete).toBe(true);
        expect(summary.lightSquad?.costUsd).toBeNull();
        expect(formatPartySummary(summary)).toContain("(partial)");
        expect(formatPartySummary(summary)).toContain("cost=unknown");
      } finally {
        statusServer.stop(true);
      }
    } finally {
      rmSync(tmpHome, { recursive: true, force: true });
    }
  });

  test("losing the hybrid light squad immediately aborts active 3D members and awaits finalization BEFORE client teardown", async () => {
    const tmpHome = mkdtempSync(join(tmpdir(), "wp-hybrid-abort-"));
    const statusServer = Bun.serve({
      port: 0,
      fetch() {
        return Response.json({
          in_world: true,
          phase: "InWorld",
          contract: "wrathbench",
          player: { name: "Tankraidb", race: "Human", class: "WARRIOR", level: 80, map_id: 571 },
        });
      },
    });
    try {
      const events: string[] = [];

      const summary = await runPartyEval({
        home: tmpHome,
        evalId: ICECROWN_CITADEL_25_EVAL_ID,
        driver: "claude",
        model: "sonnet",
        server: "127.0.0.1:3724",
        realm: "WrathBench",
        binary: "/nonexistent",
        dataDir: "/nonexistent",
        basePort: statusServer.port,
        memberFilter: ["Tankraidb"],
        hybrid: true,
        wrathbenchDir: "/tmp/wrathbench",
        spawnClient: (spec, port) =>
          makeFakeSpawnedClient(spec, port, () => {
            events.push("client-killed");
          }),
        runLightSquad: async () => {
          await Bun.sleep(25);
          events.push("light-squad-errored");
          return { status: "error", endReason: "error", turns: 1, costUsd: 0.05, error: "mod-agent down" };
        },
        runMemberEval: async (opts) => {
          events.push("member-started");
          await new Promise<void>((resolveWait) => {
            if (opts.externalSignal?.aborted) return resolveWait();
            opts.externalSignal?.addEventListener("abort", () => resolveWait(), { once: true });
          });
          events.push(`member-aborted:${String(opts.externalSignal?.reason)}`);
          await Bun.sleep(30); // Simulate MCP close / recording finalization before returning!
          events.push("member-finalized");
          return makeMemberSummary(ICECROWN_CITADEL_25_MEMBERS[0]!, 0.1, "stopped");
        },
        log: () => {},
      });

      expect(summary.lightSquad?.status).toBe("error");
      expect(events).toEqual([
        "member-started",
        "light-squad-errored",
        "member-aborted:light-squad-error",
        "member-finalized",
        "client-killed",
      ]);

      // Also verify rejected light-squad promise aborts cleanly (zero unhandled rejection) and finalizes before kill.
      const rejectEvents: string[] = [];
      const rejectSummary = await runPartyEval({
        home: tmpHome,
        evalId: ICECROWN_CITADEL_25_EVAL_ID,
        driver: "claude",
        model: "sonnet",
        server: "127.0.0.1:3724",
        realm: "WrathBench",
        binary: "/nonexistent",
        dataDir: "/nonexistent",
        basePort: statusServer.port,
        memberFilter: ["Tankraidb"],
        hybrid: true,
        wrathbenchDir: "/tmp/wrathbench",
        spawnClient: (spec, port) =>
          makeFakeSpawnedClient(spec, port, () => {
            rejectEvents.push("client-killed");
          }),
        runLightSquad: async () => {
          await Bun.sleep(20);
          throw new Error("boom-rejected");
        },
        runMemberEval: async (opts) => {
          await new Promise<void>((resolveWait) => {
            if (opts.externalSignal?.aborted) return resolveWait();
            opts.externalSignal?.addEventListener("abort", () => resolveWait(), { once: true });
          });
          rejectEvents.push(`member-aborted:${String(opts.externalSignal?.reason)}`);
          await Bun.sleep(20);
          rejectEvents.push("member-finalized");
          return makeMemberSummary(ICECROWN_CITADEL_25_MEMBERS[0]!, 0.05, "stopped");
        },
        log: () => {},
      });
      expect(rejectSummary.lightSquad?.status).toBe("error");
      expect(rejectSummary.lightSquad?.error).toContain("boom-rejected");
      expect(rejectSummary.costIncomplete).toBe(true);
      expect(rejectEvents).toEqual(["member-aborted:light-squad-error", "member-finalized", "client-killed"]);
    } finally {
      statusServer.stop(true);
      rmSync(tmpHome, { recursive: true, force: true });
    }
  });

  test("zero-seat health monitor runs bounded recovery, recovers transient drops, aborts open SDK stream on persistent loss, and ignores intentional teardown", async () => {
    const tmpDir = mkdtempSync(join(tmpdir(), "wp-health-test-"));
    try {
      // 1) Initial all-fail: login_squad returns isError, combat_round fails closed, bounded recovery emits terminal lost.
      const initHealthFile = join(tmpDir, "init-fail.json");
      let initFatal: SquadHealthEvent | null = null;
      let initConnectAttempts = 0;
      const mgrInitFail = new LightSquadManager({
        seats: [{ member: "protpaladin", character: "Tankraidc", account: "EVAL02", role: "protection Paladin (tank)", roleKind: "tank" }],
        moduleUrl: "http://127.0.0.1:8086",
        moduleSecret: "sec",
        healthFile: initHealthFile,
        healthCheckIntervalMs: 15,
        maxRecoveryAttempts: 2,
        recoveryIntervalMs: 15,
        onTerminalHealthLoss: (ev) => {
          initFatal = ev;
        },
        connectClient: async () => {
          initConnectAttempts += 1;
          throw new Error("connection refused");
        },
        log: () => {},
      });

      const loginRes = await mgrInitFail.handleTool("login_squad");
      expect(loginRes.isError).toBe(true);
      expect(JSON.parse(loginRes.text).okCount).toBe(0);

      const roundZero = await mgrInitFail.handleTool("combat_round", { durationSeconds: 1 });
      expect(roundZero.isError).toBe(true);
      expect(JSON.parse(roundZero.text).online).toBe(0);

      await Bun.sleep(120);
      expect(initFatal).not.toBeNull();
      expect(initFatal!.state).toBe("lost");
      expect(initFatal!.online).toBe(0);
      expect(initConnectAttempts).toBe(3); // 1 initial + 2 bounded recovery attempts.
      await mgrInitFail.logoutAll(true);

      // 2) Transient socket drop mid-run: automatic recovery reconnects without declaring terminal loss.
      const transientFile = join(tmpDir, "transient.json");
      let transientFatal: SquadHealthEvent | null = null;
      let transientClients: Array<ReturnType<typeof makeFakeClient>> = [];
      let failRecoveryOnce = true;
      const mgrTransient = new LightSquadManager({
        seats: [{ member: "protpaladin", character: "Tankraidc", account: "EVAL02", role: "protection Paladin (tank)", roleKind: "tank" }],
        moduleUrl: "http://127.0.0.1:8086",
        moduleSecret: "sec",
        healthFile: transientFile,
        healthCheckIntervalMs: 15,
        maxRecoveryAttempts: 3,
        recoveryIntervalMs: 15,
        onTerminalHealthLoss: (ev) => {
          transientFatal = ev;
        },
        connectClient: async () => {
          if (transientClients.length > 0 && failRecoveryOnce) {
            failRecoveryOnce = false;
            throw new Error("transient blip");
          }
          const c = makeFakeClient({ map: 631 });
          transientClients.push(c);
          return c;
        },
        log: () => {},
      });
      await mgrTransient.handleTool("login_squad");
      expect(mgrTransient.onlineCount).toBe(1);
      // Drop the live socket while idle!
      transientClients[0]!.closedFlag = true;
      await Bun.sleep(120);
      expect(mgrTransient.onlineCount).toBe(1);
      expect(mgrTransient.currentHealthState).toBe("healthy");
      expect(transientFatal).toBeNull();
      // Intentional teardown must NOT emit terminal health loss.
      await mgrTransient.logoutAll(true);
      await Bun.sleep(50);
      expect(transientFatal).toBeNull();
      expect(mgrTransient.currentHealthState).toBe("stopped");

      // 3) Persistent socket loss while runLightSquad's Claude SDK stream remains open -> runner aborts stream deterministically!
      const persistentFile = join(tmpDir, "persistent.json");
      let allowConnect = true;
      const liveSockets: Array<ReturnType<typeof makeFakeClient>> = [];
      const mgrPersistent = new LightSquadManager({
        seats: [{ member: "protpaladin", character: "Tankraidc", account: "EVAL02", role: "protection Paladin (tank)", roleKind: "tank" }],
        moduleUrl: "http://127.0.0.1:8086",
        moduleSecret: "sec",
        healthFile: persistentFile,
        healthCheckIntervalMs: 15,
        maxRecoveryAttempts: 2,
        recoveryIntervalMs: 15,
        connectClient: async () => {
          if (!allowConnect) throw new Error("worldserver unreachable");
          const c = makeFakeClient({ map: 631 });
          liveSockets.push(c);
          return c;
        },
        log: () => {},
      });
      await mgrPersistent.handleTool("login_squad");
      expect(mgrPersistent.onlineCount).toBe(1);

      const wp = selectPartyMembers(ICECROWN_CITADEL_25_MEMBERS, ["Tankraidb"]);
      const light = selectHybridLightMembers(ICECROWN_CITADEL_25_MEMBERS, wp);
      let sdkStreamAborted = false;

      const runnerPromise = runLightSquad({
        driver: "claude",
        evalId: ICECROWN_CITADEL_25_EVAL_ID,
        evalName: "Icecrown Citadel (25-Player)",
        lightMembers: light,
        wrathplusMembers: wp,
        wrathbenchDir: "/tmp/wrathbench",
        moduleSecret: "sec",
        model: "sonnet",
        maxDurationMs: 60_000,
        signal: new AbortController().signal,
        healthFile: persistentFile,
        healthPollMs: 15,
        log: () => {},
        queryFn: ({ options }) => {
          options?.abortController?.signal.addEventListener("abort", () => {
            sdkStreamAborted = true;
          });
          return (async function* () {
            // Stream stays open indefinitely waiting on next turn, simulating a live coordinator!
            yield {
              type: "assistant",
              message: { content: [{ type: "tool_use", name: "mcp__wrathbench__login_squad" }] },
            } as never;
            await new Promise(() => {});
          })();
        },
      });

      // Now drop all sockets and refuse reconnects while SDK stream is still open!
      await Bun.sleep(25);
      allowConnect = false;
      liveSockets[0]!.closedFlag = true;

      const runnerRes = await runnerPromise;
      expect(sdkStreamAborted).toBe(true);
      expect(runnerRes.status).toBe("error");
      expect(runnerRes.endReason).toBe("error");
      expect(runnerRes.error).toContain("0/1 online");
      await mgrPersistent.logoutAll(true);

      // 4) Regression: initial all-fail -> automatic background recovery succeeds -> all sockets close
      //    WITHOUT any intervening tool calls -> subsequent retries fail -> exactly 1 terminal signal
      //    AND open runLightSquad SDK stream is interrupted!
      const recoverThenDropFile = join(tmpDir, "recover-then-drop.json");
      let connectAttempt = 0;
      let recoveredSocket: ReturnType<typeof makeFakeClient> | null = null;
      const terminalSignals: SquadHealthEvent[] = [];

      const mgrRecoverDrop = new LightSquadManager({
        seats: [{ member: "protpaladin", character: "Tankraidc", account: "EVAL02", role: "protection Paladin (tank)", roleKind: "tank" }],
        moduleUrl: "http://127.0.0.1:8086",
        moduleSecret: "sec",
        healthFile: recoverThenDropFile,
        healthCheckIntervalMs: 10,
        maxRecoveryAttempts: 1,
        recoveryIntervalMs: 10,
        onTerminalHealthLoss: (ev) => {
          terminalSignals.push(ev);
        },
        connectClient: async () => {
          connectAttempt += 1;
          // Attempt 1 (initial login_squad) fails; Attempt 2 (automatic recovery) succeeds; Attempt 3+ fail!
          if (connectAttempt === 2) {
            recoveredSocket = makeFakeClient({ map: 631 });
            return recoveredSocket;
          }
          throw new Error(`connect failure #${connectAttempt}`);
        },
        log: () => {},
      });

      const firstLogin = await mgrRecoverDrop.handleTool("login_squad");
      expect(firstLogin.isError).toBe(true);
      expect(mgrRecoverDrop.onlineCount).toBe(0);

      // Wait for automatic background recovery (attempt 2) to succeed without any tool call!
      for (let i = 0; i < 30 && mgrRecoverDrop.onlineCount === 0; i++) {
        await Bun.sleep(10);
      }
      expect(mgrRecoverDrop.onlineCount).toBe(1);
      expect(mgrRecoverDrop.currentHealthState).toBe("healthy");
      expect(terminalSignals).toHaveLength(0);

      let streamInterrupted = false;
      const openRunnerPromise = runLightSquad({
        driver: "claude",
        evalId: ICECROWN_CITADEL_25_EVAL_ID,
        evalName: "Icecrown Citadel (25-Player)",
        lightMembers: light,
        wrathplusMembers: wp,
        wrathbenchDir: "/tmp/wrathbench",
        moduleSecret: "sec",
        model: "sonnet",
        maxDurationMs: 60_000,
        signal: new AbortController().signal,
        healthFile: recoverThenDropFile,
        healthPollMs: 10,
        log: () => {},
        queryFn: ({ options }) => {
          options?.abortController?.signal.addEventListener("abort", () => {
            streamInterrupted = true;
          });
          return (async function* () {
            yield {
              type: "assistant",
              message: { content: [{ type: "text", text: "standing by" }] },
            } as never;
            await new Promise(() => {});
          })();
        },
      });

      // Close the auto-recovered socket WITHOUT issuing any further tool calls!
      await Bun.sleep(15);
      recoveredSocket!.closedFlag = true;

      const openRunnerRes = await openRunnerPromise;
      await Bun.sleep(50);
      expect(terminalSignals).toHaveLength(1);
      expect(terminalSignals[0]!.state).toBe("lost");
      expect(connectAttempt).toBe(3); // 1 initial fail + 1 auto-recover ok + 1 post-drop fail
      expect(streamInterrupted).toBe(true);
      expect(openRunnerRes.status).toBe("error");
      expect(openRunnerRes.endReason).toBe("error");
      await mgrRecoverDrop.logoutAll(true);
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  test("combat_round and cast_squad healers strictly target living party/raid members + self, rejecting hostiles and outsiders", async () => {
    const groupRoster: LightGroupState = {
      inGroup: true,
      members: [
        { guid: "10", name: "Tankraidb", online: true }, // 3D WrathPlus tank
        { guid: "42", name: "Healraide", online: true }, // self
      ],
    };

    // Case A: Self at 5%, grouped tank at 25%, hostile outsider at 1%, friendly outsider at 2% -> MUST heal self ("42")!
    const healerSelfLowest = makeFakeClient({
      guid: "42",
      map: 631,
      hp: 1500,
      maxHp: 30000, // 5%
      group: groupRoster,
      units: [
        { guid: "99", name: "EnemyRogue", type: "player", reaction: "hostile", health: 300, maxHealth: 30000, dead: false }, // 1% hostile!
        { guid: "88", name: "RandomBystander", type: "player", reaction: "friendly", health: 600, maxHealth: 30000, dead: false }, // 2% outsider!
        { guid: "10", name: "Tankraidb", type: "player", reaction: "friendly", health: 10000, maxHealth: 40000, dead: false }, // 25% raid tank
      ],
    });
    const mgrA = new LightSquadManager({
      seats: [{ member: "discpriest", character: "Healraide", account: "EVAL04", role: "discipline Priest (healer)", roleKind: "healer" }],
      moduleUrl: "http://127.0.0.1:8086",
      moduleSecret: "sec",
      healthCheckIntervalMs: 0,
      connectClient: async () => healerSelfLowest,
      log: () => {},
    });
    await mgrA.handleTool("login_squad");
    await mgrA.handleTool("combat_round", { durationSeconds: 0.5, intervalMs: 1000, healSpell: "Flash Heal" });
    expect(healerSelfLowest.castCalls.length).toBeGreaterThanOrEqual(1);
    expect(healerSelfLowest.castCalls.every((c) => c.targetGuid === "42")).toBe(true);

    // Case B: Self at 80%, 3D raid member Tankraidb at 25%, hostile outsider at 1%, friendly outsider at 2%,
    // hostile spoof matching name at 1%, AND friendly conflicting-GUID outsider matching display name at 1% -> MUST heal actual Tankraidb ("10")!
    const healerTankLowest = makeFakeClient({
      guid: "42",
      map: 631,
      hp: 24000,
      maxHp: 30000, // 80%
      group: groupRoster,
      units: [
        { guid: "99", name: "EnemyRogue", type: "player", reaction: "hostile", health: 300, maxHealth: 30000, dead: false },
        { guid: "98", name: "Tankraidb", type: "player", reaction: "hostile", health: 300, maxHealth: 30000, dead: false }, // hostile!
        { guid: "999", name: "Tankraidb", type: "player", reaction: "friendly", health: 300, maxHealth: 30000, dead: false }, // friendly conflicting GUID!
        { guid: "88", name: "FriendlyOutsider", type: "player", reaction: "friendly", health: 600, maxHealth: 30000, dead: false },
        { guid: "10", name: "Tankraidb", type: "player", reaction: "friendly", health: 10000, maxHealth: 40000, dead: false }, // 25% 3D tank
      ],
    });
    const mgrB = new LightSquadManager({
      seats: [{ member: "discpriest", character: "Healraide", account: "EVAL04", role: "discipline Priest (healer)", roleKind: "healer" }],
      moduleUrl: "http://127.0.0.1:8086",
      moduleSecret: "sec",
      healthCheckIntervalMs: 0,
      connectClient: async () => healerTankLowest,
      log: () => {},
    });
    await mgrB.handleTool("login_squad");
    await mgrB.handleTool("cast_squad", { spell: "Flash Heal", targetMode: "lowest_hp_ally", roles: ["healer"] });
    expect(healerTankLowest.castCalls).toEqual([{ spell: "Flash Heal", targetGuid: "10" }]);

    // Case C: Not in a group (inGroup: false) -> friendly outsider at 1% ignored; self at 90% healed.
    const healerSolo = makeFakeClient({
      guid: "42",
      map: 631,
      hp: 27000,
      maxHp: 30000, // 90%
      group: { inGroup: false, members: [{ guid: "88", name: "StaleMember", online: true }] },
      units: [
        { guid: "88", name: "StaleMember", type: "player", reaction: "friendly", health: 300, maxHealth: 30000, dead: false },
      ],
    });
    const mgrC = new LightSquadManager({
      seats: [{ member: "discpriest", character: "Healraide", account: "EVAL04", role: "discipline Priest (healer)", roleKind: "healer" }],
      moduleUrl: "http://127.0.0.1:8086",
      moduleSecret: "sec",
      healthCheckIntervalMs: 0,
      connectClient: async () => healerSolo,
      log: () => {},
    });
    await mgrC.handleTool("login_squad");
    await mgrC.handleTool("cast_squad", { spell: "Flash Heal", targetMode: "lowest_hp_ally", roles: ["healer"] });
    expect(healerSolo.castCalls).toEqual([{ spell: "Flash Heal", targetGuid: "42" }]);
  });
});
