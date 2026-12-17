import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, test } from "bun:test";
import {
  DEADMINES,
  DEADMINES_EVAL_ID,
  DEADMINES_MEMBERS,
  NORTHSHIRE_GOLDSHIRE,
  scoreDeadmines,
  scoreNorthshire,
  scoreSessionDir,
} from "../../console/server/evals.ts";
import { createClaudeDriver, type ClaudeQueryFn } from "../src/evals/drivers/claude.ts";
import { abortCodeFromEndReason, buildEvalMcpEnv, createBudgetAllocator, createNudgeBackoff, formatNudge } from "../src/evals/drivers/shared.ts";
import { McpStdioClient } from "../src/evals/drivers/mcp-client.ts";
import { prepareMemberClientHome, runPartyEval, selectPartyMembers, type SpawnedClient } from "../src/evals/party.ts";
import { runEval } from "../src/evals/runner.ts";
import type { DriverContext, EvalDriver } from "../src/evals/types.ts";

const temps: string[] = [];
function makeTmp(): string {
  const dir = mkdtempSync(join(tmpdir(), "wp-deadmines-runner-test-"));
  temps.push(dir);
  return dir;
}

afterEach(() => {
  while (temps.length > 0) rmSync(temps.pop()!, { recursive: true, force: true });
});

function makeMockDeadminesClient(
  token: string,
  opts: {
    name?: string;
    guid?: string;
    partyGuids?: string[];
    getState: () => {
      map: number;
      x: number;
      y: number;
      z: number;
      xp: number;
      combat?: boolean;
      events?: Array<{ event: string; args: unknown[] }>;
    };
  },
) {
  let seq = 1;
  const charName = opts.name ?? "Tankpartyb";
  const charGuid = opts.guid ?? "0x0000000000000004";
  const partyGuids = opts.partyGuids ?? ["0x0000000000000005"];
  const queue: Array<{ seq: number; event: string; args: unknown[] }> = [];
  let lastQueued = 0;

  return {
    pushEvent(event: string, args: unknown[]) {
      queue.push({ seq: ++seq, event, args });
    },
    server: Bun.serve({
      port: 0,
      async fetch(req) {
        if (req.headers.get("Authorization") !== `Bearer ${token}`) return new Response("unauthorized", { status: 401 });
        if (req.headers.get("X-Agent-Contract") !== "wrathbench") return new Response("missing contract", { status: 409 });
        const st = opts.getState();
        if (st.events && st.events.length > lastQueued) {
          for (let i = lastQueued; i < st.events.length; i++) {
            queue.push({ seq: ++seq, ...st.events[i]! });
          }
          lastQueued = st.events.length;
        }
        const url = new URL(req.url);
        if (url.pathname === "/status") {
          return Response.json({
            state: "InWorld",
            in_world: true,
            cinematic: false,
            contract: { name: "wrathbench" },
            player: { name: charName, race: "Human", class: "WARRIOR", class_name: "Warrior", level: 20, dead: false, combat: Boolean(st.combat) },
            world: { map: st.map, x: st.x, y: st.y, z: st.z, facing: 2.1, zone_id: 1581, area_id: 1581 },
          });
        }
        if (url.pathname === "/events") {
          const sinceParam = url.searchParams.get("since");
          const since = sinceParam !== null ? Number(sinceParam) : seq;
          const names = (url.searchParams.get("names") ?? "").split(",").filter(Boolean);
          const matched = queue.filter(
            (e) => e.seq > since && (names.length === 0 || names.some((p) => e.event.startsWith(p) || e.event === p)),
          );
          if (names.some((n) => n.includes("QUEST_QUERY_COMPLETE"))) {
            matched.push({ seq: ++seq, event: "QUEST_QUERY_COMPLETE", args: [] });
          }
          return Response.json({ events: matched, next: seq });
        }
        if (url.pathname === "/lua") {
          return Response.json({
            ok: true,
            values: [{
              guid: charGuid,
              name: charName,
              race: "Human",
              class: "Warrior",
              hp: 809,
              hpMax: 809,
              pw: 0,
              pwMax: 100,
              pwType: 1,
              level: 20,
              xp: st.xp,
              xpMax: 20800,
              money: 30000,
              dead: false,
              ghost: false,
              combat: Boolean(st.combat),
              mounted: false,
              taxi: false,
              resting: false,
              party: partyGuids.length,
              partyGuids,
              quests: [],
              completed: [],
              nearbyPlayers: [],
              had_goals: false,
            }],
          });
        }
        return new Response("not found", { status: 404 });
      },
    }),
  };
}

describe("deadmines@1 runner, nudges, attribution, replay, and party safety", () => {
  test("selectPartyMembers filters by role or character name and rejects unknown filters", () => {
    expect(selectPartyMembers(DEADMINES_MEMBERS).length).toBe(5);
    expect(selectPartyMembers(DEADMINES_MEMBERS, ["tank", "healer"]).map((m) => m.character)).toEqual([
      "Tankpartyb",
      "Healpartyc",
    ]);
    expect(selectPartyMembers(DEADMINES_MEMBERS, ["Magepartyd"]).map((m) => m.member)).toEqual(["mage"]);
    expect(() => selectPartyMembers(DEADMINES_MEMBERS, ["warlock"])).toThrow("no party members matched");
  });

  test("formatNudge produces scenario-specific continuation nudges for both Deadmines and Northshire", () => {
    const baseCtx = (evalDef: typeof DEADMINES, score: ReturnType<typeof scoreDeadmines>, party?: DriverContext["party"]): DriverContext => ({
      runId: "r1",
      evalDef,
      model: "sonnet",
      url: "http://127.0.0.1:17991",
      token: "tok",
      mcpEntry: "index.ts",
      contract: "wrathbench",
      autoplay: false,
      sessionDir: "/tmp/s",
      mcpStateDir: "/tmp/m",
      party,
      signal: new AbortController().signal,
      latestScore: () => score,
      onProgress: () => {},
      log: () => {},
    });

    const dmScore = scoreDeadmines({
      durationMs: 10 * 60_000,
      level: 20,
      xpGained: 2400,
      moneyGained: 0,
      deaths: 0,
      completedQuestIds: [],
      reachedGoldshire: false,
      reachedGoldshireAtMs: null,
      reportTurnedIn: false,
      reportTurnedInAtMs: null,
      closestMarshalYards: null,
      zonesVisited: [1581],
      areasVisited: [1581],
      enteredInstance: true,
      killedBossEntries: [644, 643, 642, 1763, 646, 647, 645], // 6 mandatory + optional Cookie; VanCleef still alive!
      goalBossKilled: false,
    });
    const dmNudge = formatNudge(baseCtx(DEADMINES, dmScore, { id: "p1", member: "tank", role: "tank", size: 5 }), 10 * 60_000);
    expect(dmNudge).toContain("The Deadmines");
    expect(dmNudge).toContain("TANK");
    expect(dmNudge).toContain("Bosses defeated: 6/7");
    expect(dmNudge).toContain("Cookie [optional]");
    expect(dmNudge).toContain("Remaining bosses: Edwin VanCleef");
    expect(dmNudge).toContain("Rhahk'Zor");
    expect(dmNudge).toContain("Edwin VanCleef");
    expect(dmNudge).not.toContain("7/7");
    expect(dmNudge).not.toContain("Northshire");
    expect(dmNudge).not.toContain("Goldshire");
    expect(dmNudge).not.toContain("Marshal Dughan");

    const nsScore = scoreNorthshire({
      durationMs: 10 * 60_000,
      level: 3,
      xpGained: 1300,
      moneyGained: 50,
      deaths: 0,
      completedQuestIds: [783],
      reachedGoldshire: false,
      reachedGoldshireAtMs: null,
      reportTurnedIn: false,
      reportTurnedInAtMs: null,
      closestMarshalYards: 500,
      zonesVisited: [12],
      areasVisited: [9],
    });
    const nsNudge = formatNudge(baseCtx(NORTHSHIRE_GOLDSHIRE, nsScore), 10 * 60_000);
    expect(nsNudge).toContain("Northshire");
    expect(nsNudge).toContain("Report to Goldshire");
    expect(nsNudge).toContain("Marshal Dughan");
  });

  test("live polling ignores uncredited UNIT_DIED and foreign PARTY_KILL, and credits attributable PARTY_KILL only", async () => {
    const home = makeTmp();
    const token = "dm-attr-tok";
    let inside = false;
    const mock = makeMockDeadminesClient(token, {
      guid: "0x0000000000000004",
      partyGuids: ["0x0000000000000005"],
      getState: () =>
        inside
          ? { map: 36, x: -77.6, y: -819.7, z: 40.0, xp: 3000, combat: true }
          : { map: 0, x: -11201.9, y: 1676.0, z: 25.6, xp: 0 },
    });

    const driver: EvalDriver = {
      id: "attr-sim",
      label: "Attribution Sim",
      async run(ctx) {
        await Bun.sleep(60);
        // 1. Uncredited UNIT_DIED of VanCleef -> MUST be ignored
        mock.pushEvent("COMBAT_LOG_EVENT_UNFILTERED", [1, "UNIT_DIED", "0x0", null, 0, "0xF13000027F000001", "Edwin VanCleef", 0]);
        // 2. Foreign PARTY_KILL (killer 0x999, OUTSIDER flag 0x08) -> MUST be ignored
        mock.pushEvent("COMBAT_LOG_EVENT_UNFILTERED", [2, "PARTY_KILL", "0x0000000000000999", "Stranger", 0x08, "0xF13000027F000002", "Edwin VanCleef", 0]);
        await Bun.sleep(120);
        // Confirm neither uncredited event aborted or passed the run.
        expect(ctx.signal.aborted).toBe(false);
        expect(ctx.latestScore()?.passed).toBe(false);
        expect(ctx.latestScore()?.metrics.enteredInstance).toBe(false);

        // 3. Enter map 36 and land a credited PARTY_KILL by party member 0x5 (Rhahk'Zor + VanCleef)
        inside = true;
        mock.pushEvent("COMBAT_LOG_EVENT_UNFILTERED", [3, "PARTY_KILL", "0x0000000000000005", "Healpartyc", 0x02, "0xF130000284000001", "Rhahk'Zor", 0]);
        mock.pushEvent("COMBAT_LOG_EVENT_UNFILTERED", [4, "PARTY_KILL", "0x0000000000000004", "Tankpartyb", 0x01, "0xF13000027F000003", "Edwin VanCleef", 0]);
        await new Promise<void>((resolve) => {
          if (ctx.signal.aborted) return resolve();
          ctx.signal.addEventListener("abort", () => resolve(), { once: true });
          setTimeout(resolve, 2_000);
        });
        return { turns: 1, toolCalls: 0, costUsd: 0, tokens: null, endReason: "completed" };
      },
    };

    try {
      const { run, score } = await runEval({
        home,
        evalId: DEADMINES_EVAL_ID,
        driver: "attr-sim",
        model: "sim",
        url: `http://127.0.0.1:${mock.server.port}`,
        token,
        character: "Tankpartyb",
        pollMs: 30,
        drivers: { "attr-sim": driver },
        log: () => {},
      });
      expect(run.status).toBe("passed");
      expect(score.passed).toBe(true);
      expect(score.metrics.enteredInstance).toBe(true);
      expect(score.metrics.killedBossEntries).toEqual([639, 644]);
    } finally {
      mock.server.stop(true);
    }
  });

  test("real MCP recorder -> finalized wrath-session/1 archive -> standalone scorer reproduces pass, kills, and clear time", async () => {
    const home = makeTmp();
    const tokenA = "dm-replay-tok-a";
    const tokenB = "dm-replay-tok-b";
    const partyEventsFile = join(home, "party-kills.jsonl");
    let insideA = false;
    const mockA = makeMockDeadminesClient(tokenA, {
      name: "Tankpartyb",
      guid: "0x0000000000000004",
      partyGuids: ["0x0000000000000005"],
      getState: () =>
        insideA
          ? { map: 36, x: -77.6, y: -819.7, z: 40.0, xp: 6000 }
          : { map: 0, x: -11201.9, y: 1676.0, z: 25.6, xp: 0 },
    });
    // Sibling B stays outside on map 0 and never sees the combat log directly, only via partyEventsFile.
    const mockB = makeMockDeadminesClient(tokenB, {
      name: "Healpartyc",
      guid: "0x0000000000000005",
      partyGuids: ["0x0000000000000004"],
      getState: () => ({ map: 0, x: -11205.5, y: 1675.3, z: 25.0, xp: 0 }),
    });

    // Also test P2: conflicting parent WRATHPLUS_AGENT_TOKEN must NOT break either member's per-member MCP auth!
    const prevParentToken = process.env.WRATHPLUS_AGENT_TOKEN;
    process.env.WRATHPLUS_AGENT_TOKEN = "wrong-inherited-parent-token";

    const mcpDriver = (triggerKill: boolean): EvalDriver => ({
      id: "real-mcp",
      label: "Real MCP Recorder",
      async run(ctx) {
        const mcp = await McpStdioClient.connect({
          mcpEntry: ctx.mcpEntry,
          env: { ...buildEvalMcpEnv(ctx), WRATHPLUS_SESSION_INTERVAL_MS: "250" },
          signal: ctx.signal,
        });
        try {
          // Prove each member's MCP process authenticated with its own token (not wrong-inherited-parent-token).
          const statusRes = await mcp.callTool("client_status", {}, ctx.signal);
          expect(statusRes.isError).toBe(false);
          if (triggerKill) {
            insideA = true;
            await Bun.sleep(300);
            mockA.pushEvent("COMBAT_LOG_EVENT_UNFILTERED", [1, "PARTY_KILL", "0x0000000000000004", "Tankpartyb", 0x01, "0xF130000284000001", "Rhahk'Zor", 0]);
            mockA.pushEvent("COMBAT_LOG_EVENT_UNFILTERED", [2, "PARTY_KILL", "0x0000000000000004", "Tankpartyb", 0x01, "0xF13000027F000001", "Edwin VanCleef", 0]);
          }
          await new Promise<void>((resolve) => {
            if (ctx.signal.aborted) return resolve();
            ctx.signal.addEventListener("abort", () => resolve(), { once: true });
            setTimeout(resolve, 4_000);
          });
        } finally {
          await mcp.close();
        }
        return { turns: 1, toolCalls: 1, costUsd: 0, tokens: null, endReason: "completed" };
      },
    });

    const sharedAbort = new AbortController();
    const sharedKilled = new Set<number>();
    try {
      const [resA, resB] = await Promise.all([
        runEval({
          home,
          evalId: DEADMINES_EVAL_ID,
          driver: "real-mcp",
          model: "test",
          url: `http://127.0.0.1:${mockA.server.port}`,
          token: tokenA,
          character: "Tankpartyb",
          pollMs: 80,
          drivers: { "real-mcp": mcpDriver(true) },
          party: { id: "p-replay", member: "tank", role: "tank", size: 2 },
          partyEventsFile,
          externalSignal: sharedAbort.signal,
          sharedKilledBosses: sharedKilled,
          onBossKill: ({ entry }) => {
            if (entry === 639 && !sharedAbort.signal.aborted) sharedAbort.abort("goal-complete");
          },
          log: () => {},
        }),
        runEval({
          home,
          evalId: DEADMINES_EVAL_ID,
          driver: "real-mcp",
          model: "test",
          url: `http://127.0.0.1:${mockB.server.port}`,
          token: tokenB,
          character: "Healpartyc",
          pollMs: 80,
          drivers: { "real-mcp": mcpDriver(false) },
          party: { id: "p-replay", member: "healer", role: "healer", size: 2 },
          partyEventsFile,
          externalSignal: sharedAbort.signal,
          sharedKilledBosses: sharedKilled,
          log: () => {},
        }),
      ]);

      // Standalone offline replay from finalized session/ WITHOUT reading score.json
      const sessionA = join(home, "evals", resA.run.id, "session");
      const sessionB = join(home, "evals", resB.run.id, "session");
      expect(existsSync(join(sessionA, "manifest.json"))).toBe(true);
      expect(existsSync(join(sessionB, "manifest.json"))).toBe(true);

      const offlineA = scoreSessionDir(sessionA, { evalId: DEADMINES_EVAL_ID });
      expect(offlineA.score.passed).toBe(true);
      expect(offlineA.score.metrics.enteredInstance).toBe(true);
      expect(offlineA.score.metrics.killedBossEntries).toEqual([639, 644]);
      expect(offlineA.score.metrics.goalBossKilledAtMs).not.toBeNull();
      expect(Math.abs((offlineA.score.metrics.goalBossKilledAtMs ?? 0) - (resA.score.metrics.goalBossKilledAtMs ?? 0))).toBeLessThan(1_500);

      // Sibling B's archive has the shared credited kills, passes, and does NOT falsely claim enteredInstance=true!
      const offlineB = scoreSessionDir(sessionB, { evalId: DEADMINES_EVAL_ID });
      expect(offlineB.score.passed).toBe(true);
      expect(offlineB.score.metrics.enteredInstance).toBe(false);
      expect(offlineB.score.metrics.killedBossEntries).toEqual([639, 644]);
    } finally {
      if (prevParentToken === undefined) delete process.env.WRATHPLUS_AGENT_TOKEN;
      else process.env.WRATHPLUS_AGENT_TOKEN = prevParentToken;
      mockA.server.stop(true);
      mockB.server.stop(true);
    }
  });

  test("party launcher cleans up on interruption during readiness and awaits active sibling finalization on member setup failure", async () => {
    // Case 1: Interruption during readiness kills all spawned clients cleanly.
    const home1 = makeTmp();
    const killed1: string[] = [];
    const abortReadiness = new AbortController();
    const neverReadyServer = Bun.serve({
      port: 0,
      fetch: () => Response.json({ state: "Login", in_world: false, player: null }),
    });
    try {
      setTimeout(() => abortReadiness.abort("manual-stop"), 80);
      await expect(
        runPartyEval({
          home: home1,
          evalId: DEADMINES_EVAL_ID,
          driver: "stub",
          model: "stub",
          server: "127.0.0.1:3724",
          realm: "WrathBench",
          binary: "/unused",
          dataDir: "/unused",
          memberFilter: ["tank", "healer"],
          signal: abortReadiness.signal,
          spawnClient: (spec, port, root) => {
            const homeDir = join(root, spec.member);
            mkdirSync(homeDir, { recursive: true });
            const tokenFile = join(homeDir, "token");
            writeFileSync(tokenFile, `tok-${spec.member}`);
            let resolveExit!: (code: number) => void;
            let exitCode: number | null = null;
            const exited = new Promise<number>((r) => { resolveExit = r; });
            return {
              spec,
              port,
              url: `http://127.0.0.1:${neverReadyServer.port}`,
              homeDir,
              tokenFile,
              token: `tok-${spec.member}`,
              headed: false,
              proc: {
                get exitCode() { return exitCode; },
                exited,
                kill() {
                  if (exitCode === null) {
                    exitCode = 0;
                    killed1.push(spec.member);
                    resolveExit(0);
                  }
                },
              },
            };
          },
          log: () => {},
        }),
      ).rejects.toThrow("cancelled");
      expect(killed1.sort()).toEqual(["healer", "tank"]);
    } finally {
      neverReadyServer.stop(true);
    }

    // Case 2: Rejected member aborts sibling AND awaits sibling finalization BEFORE killing clients or deleting token dir.
    const home2 = makeTmp();
    const timeline: string[] = [];
    const readyServer = Bun.serve({
      port: 0,
      fetch: () => Response.json({ state: "InWorld", in_world: true, player: { name: "Test" } }),
    });
    try {
      await expect(
        runPartyEval({
          home: home2,
          evalId: DEADMINES_EVAL_ID,
          driver: "stub",
          model: "stub",
          server: "127.0.0.1:3724",
          realm: "WrathBench",
          binary: "/unused",
          dataDir: "/unused",
          memberFilter: ["tank", "healer"],
          spawnClient: (spec, port, root): SpawnedClient => {
            const homeDir = join(root, spec.member);
            mkdirSync(homeDir, { recursive: true });
            const tokenFile = join(homeDir, "token");
            writeFileSync(tokenFile, `tok-${spec.member}`);
            let resolveExit!: (code: number) => void;
            let exitCode: number | null = null;
            const exited = new Promise<number>((r) => { resolveExit = r; });
            return {
              spec,
              port,
              url: `http://127.0.0.1:${readyServer.port}`,
              homeDir,
              tokenFile,
              token: `tok-${spec.member}`,
              headed: false,
              proc: {
                get exitCode() { return exitCode; },
                exited,
                kill() {
                  if (exitCode === null) {
                    exitCode = 0;
                    timeline.push(`kill:${spec.member}`);
                    resolveExit(0);
                  }
                },
              },
            };
          },
          runMemberEval: async (opts) => {
            const m = opts.party!.member;
            if (m === "tank") {
              await Bun.sleep(20);
              timeline.push("reject:tank");
              throw new Error("tank precondition failed");
            }
            // Active sibling waits for abort, then performs async finalization while tokenFile must still exist.
            await new Promise<void>((resolve) => {
              if (opts.externalSignal?.aborted) return resolve();
              opts.externalSignal?.addEventListener("abort", () => resolve(), { once: true });
              setTimeout(resolve, 2_000);
            });
            timeline.push("healer:aborted");
            await Bun.sleep(60);
            expect(existsSync(opts.tokenFile!)).toBe(true);
            timeline.push("healer:finalized");
            return {
              run: {
                id: "r-healer",
                evalId: DEADMINES_EVAL_ID,
                lane: "wrathplus",
                driver: "stub",
                model: "stub",
                contract: "wrathbench",
                status: "stopped",
                endReason: "member-failed",
                startedAt: new Date().toISOString(),
                endedAt: new Date().toISOString(),
                maxDurationMs: 60_000,
                character: { name: "Healpartyc", race: "Dwarf", class: "Priest" },
                agentId: "PARTY2",
                turns: 0,
                toolCalls: 0,
                costUsd: 0,
                tokens: null,
                hasSession: false,
              },
              score: scoreDeadmines({
                durationMs: 100,
                level: 20,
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
              }),
            };
          },
          log: () => {},
        }),
      ).rejects.toThrow("tank precondition failed");

      const finalizedIdx = timeline.indexOf("healer:finalized");
      const firstKillIdx = timeline.findIndex((e) => e.startsWith("kill:"));
      expect(finalizedIdx).toBeGreaterThan(-1);
      expect(firstKillIdx).toBeGreaterThan(finalizedIdx);
    } finally {
      readyServer.stop(true);
    }
  });

  test("prepareMemberClientHome writes Plus profile config for headless and headed clients when plus=true", () => {
    const plusDir = join(makeTmp(), "tank");
    const plusRes = prepareMemberClientHome(plusDir, { plus: true });
    expect(readFileSync(plusRes.tokenFile, "utf8")).toBe(plusRes.token);
    expect(readFileSync(join(plusDir, "config.toml"), "utf8")).toBe('[experience]\nprofile = "plus"\n');

    const classicDir = join(makeTmp(), "healer");
    const classicRes = prepareMemberClientHome(classicDir, { plus: false });
    expect(readFileSync(classicRes.tokenFile, "utf8")).toBe(classicRes.token);
    expect(existsSync(join(classicDir, "config.toml"))).toBe(false);
  });

  test("createNudgeBackoff backs off when score is stagnant and resets on progress", () => {
    const baseMetrics = {
      durationMs: 1000,
      level: 20,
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
      enteredInstance: true,
      killedBossEntries: [],
    };
    const s0 = scoreDeadmines(baseMetrics);
    const s1 = scoreDeadmines({ ...baseMetrics, xpGained: 450 });
    const backoff = createNudgeBackoff(2_000, 30_000);

    expect(backoff.nextDelayMs(s0)).toBe(2_000);
    expect(backoff.nextDelayMs(s0)).toBe(4_000);
    expect(backoff.nextDelayMs(s0)).toBe(8_000);
    expect(backoff.nextDelayMs(s0)).toBe(16_000);
    expect(backoff.nextDelayMs(s0)).toBe(30_000);
    expect(backoff.nextDelayMs(s0)).toBe(30_000);
    // Progress resets back to snappy base delay.
    expect(backoff.nextDelayMs(s1)).toBe(2_000);
    expect(backoff.nextDelayMs(s1)).toBe(4_000);
  });

  test("party launcher aborts siblings on member idle-limit and on combined maxCostUsd", async () => {
    const readyServer = Bun.serve({
      port: 0,
      fetch: () => Response.json({ state: "InWorld", in_world: true, player: { name: "Test" } }),
    });
    const fakeScore = () =>
      scoreDeadmines({
        durationMs: 100,
        level: 20,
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
      });
    const fakeRun = (member: string, endReason: string, costUsd: number) => ({
      id: `run-${member}`,
      evalId: DEADMINES_EVAL_ID,
      lane: "wrathplus" as const,
      driver: "stub",
      model: "stub",
      contract: "wrathbench",
      status: "failed" as const,
      endReason,
      startedAt: new Date().toISOString(),
      endedAt: new Date().toISOString(),
      maxDurationMs: 60_000,
      character: { name: member, race: "Human", class: "Warrior" },
      agentId: member.toUpperCase(),
      turns: 1,
      toolCalls: 1,
      costUsd,
      tokens: null,
      hasSession: false,
    });
    const spawnStub = (spec: (typeof DEADMINES_MEMBERS)[number], port: number): SpawnedClient => ({
      spec,
      port,
      url: `http://127.0.0.1:${readyServer.port}`,
      homeDir: makeTmp(),
      tokenFile: "",
      token: "t",
      headed: false,
      proc: { exitCode: null, kill: () => {}, exited: Promise.resolve(0) } as unknown as SpawnedClient["proc"],
    });

    try {
      // Case 1: Tank hits idle-limit -> Healer receives shared abort immediately.
      let healerAbortReason: unknown = null;
      await runPartyEval({
        home: makeTmp(),
        evalId: DEADMINES_EVAL_ID,
        driver: "stub",
        model: "stub",
        server: "127.0.0.1:3724",
        realm: "WrathBench",
        binary: "/bin/true",
        dataDir: "/tmp",
        memberFilter: ["tank", "healer"],
        spawnClient: spawnStub,
        runMemberEval: async (opts) => {
          if (opts.party?.member === "tank") {
            await Bun.sleep(20);
            return { run: fakeRun("tank", "idle-limit", 0.5), score: fakeScore() };
          }
          await new Promise<void>((resolve) => {
            if (opts.externalSignal?.aborted) {
              healerAbortReason = opts.externalSignal.reason;
              return resolve();
            }
            opts.externalSignal?.addEventListener(
              "abort",
              () => {
                healerAbortReason = opts.externalSignal?.reason;
                resolve();
              },
              { once: true },
            );
            setTimeout(resolve, 2_000);
          });
          return { run: fakeRun("healer", String(healerAbortReason ?? "timeout"), 0.5), score: fakeScore() };
        },
        log: () => {},
      });
      expect(healerAbortReason).toBe("member-idle-limit");

      // Case 2: Combined live cost across tank ($1.20) + healer ($0.90) crosses maxCostUsd ($2.00).
      let costAbortReason: unknown = null;
      await runPartyEval({
        home: makeTmp(),
        evalId: DEADMINES_EVAL_ID,
        driver: "claude",
        model: "sonnet",
        server: "127.0.0.1:3724",
        realm: "WrathBench",
        binary: "/bin/true",
        dataDir: "/tmp",
        memberFilter: ["tank", "healer"],
        maxCostUsd: 2.0,
        spawnClient: spawnStub,
        runMemberEval: async (opts) => {
          if (opts.party?.member === "tank") {
            opts.onCostUpdate?.(1.2);
          } else {
            await Bun.sleep(20);
            opts.onCostUpdate?.(0.9);
          }
          await new Promise<void>((resolve) => {
            if (opts.externalSignal?.aborted) {
              costAbortReason = opts.externalSignal.reason;
              return resolve();
            }
            opts.externalSignal?.addEventListener(
              "abort",
              () => {
                costAbortReason = opts.externalSignal?.reason;
                resolve();
              },
              { once: true },
            );
            setTimeout(resolve, 2_000);
          });
          return { run: fakeRun(opts.party!.member, String(costAbortReason ?? "timeout"), 1.0), score: fakeScore() };
        },
        log: () => {},
      });
      expect(costAbortReason).toBe("max-cost");
    } finally {
      readyServer.stop(true);
    }
  });

  test("runEval aborts with max-cost when single-run onProgress reaches maxCostUsd", async () => {
    const home = makeTmp();
    const token = "cost-test-tok";
    const srv = Bun.serve({
      port: 0,
      fetch: async (req) => {
        const url = new URL(req.url);
        if (url.pathname === "/status") {
          return Response.json({
            state: "InWorld",
            in_world: true,
            contract: { name: "wrathbench" },
            player: { name: "Tankpartyb", level: 20, race: "Human", class: "Warrior", zone: "Westfall", map: 0 },
            world: { map: 0, x: -11201.9, y: 1676.0, z: 25.8 },
          });
        }
        if (url.pathname === "/lua") {
          return Response.json({
            ok: true,
            values: [
              {
                name: "Tankpartyb",
                level: 20,
                xp: 0,
                xp_max: 10000,
                money: 0,
                dead: false,
                map: 0,
                x: -11201.9,
                y: 1676.0,
                z: 25.8,
                zone: "Westfall",
                area: "Moonbrook",
                completed: [],
                completed_ok: true,
                had_goals: false,
                combat_kills: [],
                party_count: 4,
                self_guid: "0x0000000000000004",
                party_guids: [],
                pet_guids: [],
              },
            ],
          });
        }
        if (url.pathname === "/events") {
          return Response.json({ events: [{ event: "QUEST_QUERY_COMPLETE", seq: 1, args: [] }], next: 2 });
        }
        return Response.json({});
      },
    });
    try {
      // Drivers without live USD metering (codex, stub) reject --max-cost-usd before launch.
      await expect(
        runEval({
          home,
          evalId: DEADMINES_EVAL_ID,
          driver: "codex",
          model: "gpt-6.2-sol",
          url: `http://127.0.0.1:${srv.port}`,
          token,
          character: "Tankpartyb",
          allowExisting: true,
          maxCostUsd: 1.5,
          log: () => {},
        }),
      ).rejects.toThrow(/not supported for driver "codex"/);

      await expect(
        runPartyEval({
          home,
          evalId: DEADMINES_EVAL_ID,
          driver: "stub",
          model: "stub",
          server: "127.0.0.1:3724",
          realm: "WrathBench",
          binary: "/bin/true",
          dataDir: "/tmp",
          maxCostUsd: 1.5,
          spawnClient: () => {
            throw new Error("must not spawn clients when maxCostUsd is rejected");
          },
          log: () => {},
        }),
      ).rejects.toThrow(/not supported for driver "stub"/);

      const { run } = await runEval({
        home,
        evalId: DEADMINES_EVAL_ID,
        driver: "costly",
        model: "test",
        url: `http://127.0.0.1:${srv.port}`,
        token,
        character: "Tankpartyb",
        allowExisting: true,
        maxCostUsd: 1.5,
        pollMs: 500,
        drivers: {
          costly: {
            id: "costly",
            label: "Costly",
            supportsCostBudget: true,
            run: async (ctx) => {
              ctx.onProgress({ turns: 1, toolCalls: 1, costUsd: 0.75, tokens: null });
              expect(ctx.signal.aborted).toBe(false);
              ctx.onProgress({ turns: 2, toolCalls: 2, costUsd: 1.55, tokens: null });
              await new Promise<void>((resolve) => {
                if (ctx.signal.aborted) return resolve();
                ctx.signal.addEventListener("abort", () => resolve(), { once: true });
                setTimeout(resolve, 1_000);
              });
              expect(ctx.signal.aborted).toBe(true);
              return { turns: 2, toolCalls: 2, costUsd: 1.55, tokens: null, endReason: "max-cost" };
            },
          },
        },
        log: () => {},
      });
      expect(run.endReason).toBe("max-cost");
      expect(run.status).toBe("failed");
    } finally {
      srv.stop(true);
    }
  });

  test("throwing driver through real runEval persists driver-error:<msg>, aborts sibling, and awaits finalization before client kill", async () => {
    expect(abortCodeFromEndReason("driver-error: boom")).toBe("driver-error");
    expect(abortCodeFromEndReason("idle-limit")).toBe("idle-limit");
    expect(abortCodeFromEndReason("max-turns")).toBeNull();

    const makeMockClient = (name: string) =>
      Bun.serve({
        port: 0,
        fetch: async (req) => {
          const url = new URL(req.url);
          if (url.pathname === "/status") {
            return Response.json({
              state: "InWorld",
              in_world: true,
              contract: { name: "wrathbench" },
              player: { name, level: 20, race: "Human", class: "Warrior", zone: "Westfall", map: 0 },
              world: { map: 0, x: -11201.9, y: 1676.0, z: 25.8 },
            });
          }
          if (url.pathname === "/lua") {
            return Response.json({
              ok: true,
              values: [
                {
                  name,
                  level: 20,
                  xp: 0,
                  xp_max: 10000,
                  money: 0,
                  dead: false,
                  map: 0,
                  x: -11201.9,
                  y: 1676.0,
                  z: 25.8,
                  zone: "Westfall",
                  area: "Moonbrook",
                  completed: [],
                  completed_ok: true,
                  had_goals: false,
                  combat_kills: [],
                  party: 1,
                  self_guid: "0x0000000000000004",
                  party_guids: [],
                  pet_guids: [],
                },
              ],
            });
          }
          if (url.pathname === "/events") {
          return Response.json({ events: [{ event: "QUEST_QUERY_COMPLETE", seq: 1, args: [] }], next: 2 });
        }
        return Response.json({});
        },
      });

    const srvTank = makeMockClient("Tankpartyb");
    const srvHealer = makeMockClient("Healpartyc");
    const timeline: string[] = [];
    let healerSawAbort = false;

    try {
      const summary = await runPartyEval({
        home: makeTmp(),
        evalId: DEADMINES_EVAL_ID,
        driver: "flaky",
        model: "test",
        server: "127.0.0.1:3724",
        realm: "WrathBench",
        binary: "/bin/true",
        dataDir: "/tmp",
        allowExisting: true,
        memberFilter: ["tank", "healer"],
        drivers: {
          flaky: {
            id: "flaky",
            label: "Flaky",
            run: async (ctx) => {
              if (ctx.party?.member === "tank") {
                await Bun.sleep(30);
                throw new Error("SDK connection dropped");
              }
              await new Promise<void>((resolve) => {
                if (ctx.signal.aborted) {
                  healerSawAbort = true;
                  return resolve();
                }
                ctx.signal.addEventListener(
                  "abort",
                  () => {
                    healerSawAbort = true;
                    resolve();
                  },
                  { once: true },
                );
                setTimeout(resolve, 3_000);
              });
              // Simulate async cleanup/finalization after abort.
              await Bun.sleep(40);
              timeline.push("healer:finalized");
              return { turns: 1, toolCalls: 0, costUsd: 0, tokens: null, endReason: "member-driver-error" };
            },
          },
        },
        spawnClient: (spec, port) => ({
          spec,
          port,
          url: `http://127.0.0.1:${spec.member === "tank" ? srvTank.port : srvHealer.port}`,
          homeDir: makeTmp(),
          tokenFile: "",
          token: `tok-${spec.member}`,
          headed: false,
          proc: {
            exitCode: null,
            kill: () => timeline.push(`kill:${spec.member}`),
            exited: Promise.resolve(0),
          } as unknown as SpawnedClient["proc"],
        }),
        log: () => {},
      });

      expect(healerSawAbort).toBe(true);
      expect(summary.members.find((m) => m.member === "tank")?.status).toBe("failed");
      const finIdx = timeline.indexOf("healer:finalized");
      const killIdx = timeline.findIndex((e) => e.startsWith("kill:"));
      expect(finIdx).toBeGreaterThan(-1);
      expect(killIdx).toBeGreaterThan(finIdx);
    } finally {
      srvTank.stop(true);
      srvHealer.stop(true);
    }
  });

  test("createClaudeDriver enforces maxBudgetUsd on long tool loop, avoids double-counting resumed totals, and splits party budget cleanly", async () => {
    const makeMockClient = (name: string) =>
      Bun.serve({
        port: 0,
        fetch: async (req) => {
          const url = new URL(req.url);
          if (url.pathname === "/status") {
            return Response.json({
              state: "InWorld",
              in_world: true,
              contract: { name: "wrathbench" },
              player: { name, level: 20, race: "Human", class: "Warrior", zone: "Westfall", map: 0 },
              world: { map: 0, x: -11201.9, y: 1676.0, z: 25.8 },
            });
          }
          if (url.pathname === "/lua") {
            return Response.json({
              ok: true,
              values: [
                {
                  name,
                  level: 20,
                  xp: 0,
                  xp_max: 10000,
                  money: 0,
                  dead: false,
                  map: 0,
                  x: -11201.9,
                  y: 1676.0,
                  z: 25.8,
                  zone: "Westfall",
                  area: "Moonbrook",
                  completed: [],
                  completed_ok: true,
                  had_goals: false,
                  combat_kills: [],
                  party: 1,
                  self_guid: "0x0000000000000004",
                  party_guids: [],
                  pet_guids: [],
                },
              ],
            });
          }
          if (url.pathname === "/events") {
          return Response.json({ events: [{ event: "QUEST_QUERY_COMPLETE", seq: 1, args: [] }], next: 2 });
        }
        return Response.json({});
        },
      });

    // Part A: Verified cumulative multi-segment totals (modelUsage carries prior + current tokens)
    // + long tool loop hitting error_max_budget_usd.
    const srvA = makeMockClient("Tankpartyb");
    const seenBudgetsA: Array<number | undefined> = [];
    let callA = 0;
    const queryA: ClaudeQueryFn = ({ options }) => {
      seenBudgetsA.push(options?.maxBudgetUsd);
      callA++;
      const thisCall = callA;
      return (async function* () {
        if (thisCall === 1) {
          yield {
            type: "assistant",
            session_id: "sess-1",
            message: { content: [{ type: "tool_use", name: "mcp__wrathplus__client_status" }], usage: { input_tokens: 100, output_tokens: 20 } },
          } as unknown as Parameters<typeof Object>[0];
          yield {
            type: "result",
            session_id: "sess-1",
            subtype: "success",
            is_error: false,
            total_cost_usd: 0.4,
            usage: { input_tokens: 100, output_tokens: 20 },
            modelUsage: { "claude-sonnet": { inputTokens: 100, outputTokens: 20, cacheReadInputTokens: 0, cacheCreationInputTokens: 0, costUSD: 0.4 } },
          } as unknown as Parameters<typeof Object>[0];
        } else if (thisCall === 2) {
          // Resumed session with verified cumulative modelUsage (100+120=220 in, 20+30=50 out): incremental $0.25.
          expect(options?.resume).toBe("sess-1");
          yield {
            type: "assistant",
            session_id: "sess-1",
            message: { content: [{ type: "tool_use", name: "mcp__wrathplus__run_snippet" }], usage: { input_tokens: 120, output_tokens: 30 } },
          } as unknown as Parameters<typeof Object>[0];
          yield {
            type: "result",
            session_id: "sess-1",
            subtype: "success",
            is_error: false,
            total_cost_usd: 0.65,
            usage: { input_tokens: 120, output_tokens: 30 },
            modelUsage: { "claude-sonnet": { inputTokens: 220, outputTokens: 50, cacheReadInputTokens: 0, cacheCreationInputTokens: 0, costUSD: 0.65 } },
          } as unknown as Parameters<typeof Object>[0];
        } else {
          // Long tool loop inside query 3 stops with error_max_budget_usd at verified cumulative $1.00 (incremental $0.35).
          for (let i = 0; i < 4; i++) {
            yield {
              type: "assistant",
              session_id: "sess-1",
              message: { content: [{ type: "tool_use", name: "mcp__wrathplus__run_snippet" }], usage: { input_tokens: 50, output_tokens: 10 } },
            } as unknown as Parameters<typeof Object>[0];
          }
          yield {
            type: "result",
            session_id: "sess-1",
            subtype: "error_max_budget_usd",
            is_error: true,
            total_cost_usd: 1.0,
            usage: { input_tokens: 200, output_tokens: 40 },
            modelUsage: { "claude-sonnet": { inputTokens: 420, outputTokens: 90, cacheReadInputTokens: 0, cacheCreationInputTokens: 0, costUSD: 1.0 } },
          } as unknown as Parameters<typeof Object>[0];
        }
      })();
    };

    try {
      const resA = await runEval({
        home: makeTmp(),
        evalId: DEADMINES_EVAL_ID,
        driver: "claude",
        model: "sonnet",
        url: `http://127.0.0.1:${srvA.port}`,
        token: "tok-a",
        character: "Tankpartyb",
        allowExisting: true,
        maxCostUsd: 1.0,
        pollMs: 500,
        drivers: { claude: createClaudeDriver({ queryFn: queryA, nudgeBaseMs: 5, nudgeMaxMs: 5 }) },
        log: () => {},
      });
      // Budget passed to each segment is remaining budget (1.00 -> 0.60 -> 0.35), NOT double-counted!
      expect(seenBudgetsA).toEqual([1, 0.6, 0.35]);
      expect(resA.run.costUsd).toBe(1);
      expect(resA.run.endReason).toBe("max-cost");
      expect(resA.run.toolCalls).toBe(6);
    } finally {
      srvA.stop(true);
    }

    // Part B: Concurrent 2-member party shares maxCostUsd=$2.00 via disjoint slices ($1.00 each, NOT $2.00 each).
    const srvB1 = makeMockClient("Tankpartyb");
    const srvB2 = makeMockClient("Healpartyc");
    const initialSlices: number[] = [];
    let releaseBarrier!: () => void;
    const bothEntered = new Promise<void>((r) => {
      releaseBarrier = r;
    });
    let enteredCount = 0;
    const queryParty: ClaudeQueryFn = ({ options }) => {
      const slice = options?.maxBudgetUsd ?? -1;
      const resumed = Boolean(options?.resume);
      if (!resumed) initialSlices.push(slice);
      return (async function* () {
        if (!resumed) {
          enteredCount++;
          if (enteredCount >= 2) releaseBarrier();
          await bothEntered;
          // Tank finishes spending $1.00 (hits its slice), Healer finishes spending $1.00 (exhausts pool).
          yield {
            type: "assistant",
            session_id: `sess-${enteredCount}`,
            message: { content: [{ type: "tool_use", name: "mcp__wrathplus__run_snippet" }] },
          } as unknown as Parameters<typeof Object>[0];
          yield {
            type: "result",
            session_id: `sess-${enteredCount}`,
            subtype: "error_max_budget_usd",
            is_error: true,
            total_cost_usd: slice,
          } as unknown as Parameters<typeof Object>[0];
        }
      })();
    };

    try {
      const partyRes = await runPartyEval({
        home: makeTmp(),
        evalId: DEADMINES_EVAL_ID,
        driver: "claude",
        model: "sonnet",
        server: "127.0.0.1:3724",
        realm: "WrathBench",
        binary: "/bin/true",
        dataDir: "/tmp",
        allowExisting: true,
        memberFilter: ["tank", "healer"],
        maxCostUsd: 2.0,
        drivers: { claude: createClaudeDriver({ queryFn: queryParty, nudgeBaseMs: 5, nudgeMaxMs: 5 }) },
        spawnClient: (spec, port) => ({
          spec,
          port,
          url: `http://127.0.0.1:${spec.member === "tank" ? srvB1.port : srvB2.port}`,
          homeDir: makeTmp(),
          tokenFile: "",
          token: `tok-${spec.member}`,
          headed: false,
          proc: { exitCode: null, kill: () => {}, exited: Promise.resolve(0) } as unknown as SpawnedClient["proc"],
        }),
        log: () => {},
      });
      // Both concurrent queries received disjoint $1.00 slices summing to exactly $2.00.
      expect(initialSlices).toEqual([1, 1]);
      expect(partyRes.totalCostUsd).toBe(2);
    } finally {
      srvB1.stop(true);
      srvB2.stop(true);
    }

    // Part C: Resumed query returning query-local total on `error_max_budget_usd` must debit at
    // least the full lease (preserving any larger overshoot) and never authorize a third query.
    const srvC = makeMockClient("Tankpartyb");
    const seenBudgetsC: Array<number | undefined> = [];
    let callC = 0;
    const queryLocalExhaust: ClaudeQueryFn = ({ options }) => {
      seenBudgetsC.push(options?.maxBudgetUsd);
      callC++;
      const thisCall = callC;
      return (async function* () {
        if (thisCall === 1) {
          yield {
            type: "assistant",
            session_id: "sess-local",
            message: { content: [{ type: "tool_use", name: "mcp__wrathplus__client_status" }] },
          } as unknown as Parameters<typeof Object>[0];
          yield {
            type: "result",
            session_id: "sess-local",
            subtype: "success",
            is_error: false,
            total_cost_usd: 0.4,
          } as unknown as Parameters<typeof Object>[0];
        } else if (thisCall === 2) {
          // Resumed query whose transcript lacked prior total: SDK reports query-local $0.60 on exhaustion.
          expect(options?.resume).toBe("sess-local");
          yield {
            type: "result",
            session_id: "sess-local",
            subtype: "error_max_budget_usd",
            is_error: true,
            total_cost_usd: 0.6,
          } as unknown as Parameters<typeof Object>[0];
        } else {
          throw new Error("unexpected third query after budget exhaustion");
        }
      })();
    };

    try {
      const resC = await runEval({
        home: makeTmp(),
        evalId: DEADMINES_EVAL_ID,
        driver: "claude",
        model: "sonnet",
        url: `http://127.0.0.1:${srvC.port}`,
        token: "tok-c",
        character: "Tankpartyb",
        allowExisting: true,
        maxCostUsd: 1.0,
        pollMs: 500,
        drivers: { claude: createClaudeDriver({ queryFn: queryLocalExhaust, nudgeBaseMs: 5, nudgeMaxMs: 5 }) },
        log: () => {},
      });
      expect(seenBudgetsC).toEqual([1, 0.6]);
      expect(resC.run.costUsd).toBe(1);
      expect(resC.run.endReason).toBe("max-cost");
    } finally {
      srvC.stop(true);
    }

    // Part C2: Resumed query-local overshoot ($0.75 on a $0.60 lease) preserves full overshoot ($1.15)
    // and never issues a third query.
    const srvC2 = makeMockClient("Tankpartyb");
    const seenBudgetsC2: Array<number | undefined> = [];
    let callC2 = 0;
    const queryLocalOvershoot: ClaudeQueryFn = ({ options }) => {
      seenBudgetsC2.push(options?.maxBudgetUsd);
      callC2++;
      const thisCall = callC2;
      return (async function* () {
        if (thisCall === 1) {
          yield {
            type: "result",
            session_id: "sess-overshoot",
            subtype: "success",
            is_error: false,
            total_cost_usd: 0.4,
          } as unknown as Parameters<typeof Object>[0];
        } else if (thisCall === 2) {
          yield {
            type: "result",
            session_id: "sess-overshoot",
            subtype: "error_max_budget_usd",
            is_error: true,
            total_cost_usd: 0.75,
          } as unknown as Parameters<typeof Object>[0];
        } else {
          throw new Error("unexpected third query after query-local overshoot");
        }
      })();
    };

    try {
      const resC2 = await runEval({
        home: makeTmp(),
        evalId: DEADMINES_EVAL_ID,
        driver: "claude",
        model: "sonnet",
        url: `http://127.0.0.1:${srvC2.port}`,
        token: "tok-c2",
        character: "Tankpartyb",
        allowExisting: true,
        maxCostUsd: 1.0,
        pollMs: 500,
        drivers: { claude: createClaudeDriver({ queryFn: queryLocalOvershoot, nudgeBaseMs: 5, nudgeMaxMs: 5 }) },
        log: () => {},
      });
      expect(seenBudgetsC2).toEqual([1, 0.6]);
      expect(resC2.run.costUsd).toBe(1.15);
      expect(resC2.run.endReason).toBe("max-cost");
    } finally {
      srvC2.stop(true);
    }

    // Part D: Concurrent 2-member party ($1.00 cap): both take $0.50 slices. Tank finishes Q1 ($0.20),
    // re-acquires $0.30 for resumed Q2, and exhausts with query-local $0.30 (>= $0.20). Healer then
    // exhausts its $0.50 slice. Total spent is $1.00 — neither member may re-lease exhausted funds.
    const srvD1 = makeMockClient("Tankpartyb");
    const srvD2 = makeMockClient("Healpartyc");
    const tankBudgets: Array<number | undefined> = [];
    const healerBudgets: Array<number | undefined> = [];
    let bothQ1Entered!: () => void;
    const waitBothQ1 = new Promise<void>((r) => {
      bothQ1Entered = r;
    });
    let q1Entered = 0;
    let tankQ2Done!: () => void;
    const waitTankQ2Done = new Promise<void>((r) => {
      tankQ2Done = r;
    });
    let tankCalls = 0;
    let healerCalls = 0;
    const queryPartyLocalExhaust: ClaudeQueryFn = ({ prompt, options }) => {
      const isTank =
        options?.resume === "sess-tank-d" ||
        (!options?.resume && prompt.includes("You are the TANK"));
      if (isTank) {
        tankBudgets.push(options?.maxBudgetUsd);
        tankCalls++;
        const n = tankCalls;
        return (async function* () {
          if (n === 1) {
            q1Entered++;
            if (q1Entered >= 2) bothQ1Entered();
            await waitBothQ1;
            // Tank spends $0.20 of its $0.50 slice while healer still holds $0.50 -> returns $0.30.
            yield {
              type: "result",
              session_id: "sess-tank-d",
              subtype: "success",
              is_error: false,
              total_cost_usd: 0.2,
            } as unknown as Parameters<typeof Object>[0];
          } else if (n === 2) {
            // Resumed Q2 takes remaining $0.30 slice and returns query-local $0.30 on exhaustion.
            try {
              yield {
                type: "result",
                session_id: "sess-tank-d",
                subtype: "error_max_budget_usd",
                is_error: true,
                total_cost_usd: 0.3,
              } as unknown as Parameters<typeof Object>[0];
            } finally {
              tankQ2Done();
            }
          } else {
            throw new Error("tank must not re-lease funds after exhaustion");
          }
        })();
      }
      healerBudgets.push(options?.maxBudgetUsd);
      healerCalls++;
      const n = healerCalls;
      return (async function* () {
        if (n === 1) {
          q1Entered++;
          if (q1Entered >= 2) bothQ1Entered();
          await waitBothQ1;
          await waitTankQ2Done;
          yield {
            type: "result",
            session_id: "sess-healer-d",
            subtype: "success",
            is_error: false,
            total_cost_usd: 0.5,
          } as unknown as Parameters<typeof Object>[0];
        } else {
          throw new Error("healer must not acquire a second lease after exhausted party funds");
        }
      })();
    };

    try {
      const resD = await runPartyEval({
        home: makeTmp(),
        evalId: DEADMINES_EVAL_ID,
        driver: "claude",
        model: "sonnet",
        server: "127.0.0.1:3724",
        realm: "WrathBench",
        binary: "/bin/true",
        dataDir: "/tmp",
        allowExisting: true,
        memberFilter: ["tank", "healer"],
        maxCostUsd: 1.0,
        drivers: { claude: createClaudeDriver({ queryFn: queryPartyLocalExhaust, nudgeBaseMs: 5, nudgeMaxMs: 5 }) },
        spawnClient: (spec, port) => ({
          spec,
          port,
          url: `http://127.0.0.1:${spec.member === "tank" ? srvD1.port : srvD2.port}`,
          homeDir: makeTmp(),
          tokenFile: "",
          token: `tok-${spec.member}`,
          headed: false,
          proc: { exitCode: null, kill: () => {}, exited: Promise.resolve(0) } as unknown as SpawnedClient["proc"],
        }),
        log: () => {},
      });
      expect(tankBudgets).toEqual([0.5, 0.3]);
      expect(healerBudgets).toEqual([0.5]);
      expect(resD.totalCostUsd).toBe(1);
    } finally {
      srvD1.stop(true);
      srvD2.stop(true);
    }

    // Part E: Successful resumed queries without verified carry-forward (both higher $0.50 and
    // equal $0.40 query-local totals, plus query-local modelUsage that lacks prior tokens) must
    // debit the full reported total against the budget and never refund spent funds.
    for (const tc of [
      { name: "higher-no-modelUsage", q2Cost: 0.5, withLocalModelUsage: false, expectedBudgets: [1, 0.6, 0.1], expectedTotal: 1 },
      { name: "equal-no-modelUsage", q2Cost: 0.4, withLocalModelUsage: false, expectedBudgets: [1, 0.6, 0.2], expectedTotal: 1 },
      { name: "higher-query-local-modelUsage", q2Cost: 0.5, withLocalModelUsage: true, expectedBudgets: [1, 0.6, 0.1], expectedTotal: 1 },
    ]) {
      const srvE = makeMockClient("Tankpartyb");
      const seenBudgetsE: Array<number | undefined> = [];
      let callE = 0;
      const queryLocalSuccess: ClaudeQueryFn = ({ options }) => {
        seenBudgetsE.push(options?.maxBudgetUsd);
        callE++;
        const n = callE;
        return (async function* () {
          if (n === 1) {
            yield {
              type: "assistant",
              session_id: `sess-${tc.name}`,
              message: { content: [{ type: "tool_use", name: "mcp__wrathplus__client_status" }], usage: { input_tokens: 100, output_tokens: 20 } },
            } as unknown as Parameters<typeof Object>[0];
            yield {
              type: "result",
              session_id: `sess-${tc.name}`,
              subtype: "success",
              is_error: false,
              total_cost_usd: 0.4,
              ...(tc.withLocalModelUsage
                ? {
                    usage: { input_tokens: 100, output_tokens: 20 },
                    modelUsage: { "claude-sonnet": { inputTokens: 100, outputTokens: 20, cacheReadInputTokens: 0, cacheCreationInputTokens: 0, costUSD: 0.4 } },
                  }
                : {}),
            } as unknown as Parameters<typeof Object>[0];
          } else if (n === 2) {
            // Resumed success whose transcript did NOT carry forward prior totals.
            yield {
              type: "assistant",
              session_id: `sess-${tc.name}`,
              message: { content: [{ type: "tool_use", name: "mcp__wrathplus__run_snippet" }], usage: { input_tokens: 120, output_tokens: 30 } },
            } as unknown as Parameters<typeof Object>[0];
            yield {
              type: "result",
              session_id: `sess-${tc.name}`,
              subtype: "success",
              is_error: false,
              total_cost_usd: tc.q2Cost,
              ...(tc.withLocalModelUsage
                ? {
                    // Only Q2's own 120/30 tokens (NOT 100+120=220), proving no transcript carry-forward.
                    usage: { input_tokens: 120, output_tokens: 30 },
                    modelUsage: { "claude-sonnet": { inputTokens: 120, outputTokens: 30, cacheReadInputTokens: 0, cacheCreationInputTokens: 0, costUSD: tc.q2Cost } },
                  }
                : {}),
            } as unknown as Parameters<typeof Object>[0];
          } else {
            yield {
              type: "result",
              session_id: `sess-${tc.name}`,
              subtype: "error_max_budget_usd",
              is_error: true,
              total_cost_usd: options?.maxBudgetUsd ?? 0,
            } as unknown as Parameters<typeof Object>[0];
          }
        })();
      };

      try {
        const resE = await runEval({
          home: makeTmp(),
          evalId: DEADMINES_EVAL_ID,
          driver: "claude",
          model: "sonnet",
          url: `http://127.0.0.1:${srvE.port}`,
          token: `tok-${tc.name}`,
          character: "Tankpartyb",
          allowExisting: true,
          maxCostUsd: 1.0,
          pollMs: 500,
          drivers: { claude: createClaudeDriver({ queryFn: queryLocalSuccess, nudgeBaseMs: 5, nudgeMaxMs: 5 }) },
          log: () => {},
        });
        expect(seenBudgetsE).toEqual(tc.expectedBudgets);
        expect(resE.run.costUsd).toBe(tc.expectedTotal);
        expect(resE.run.endReason).toBe("max-cost");
      } finally {
        srvE.stop(true);
      }
    }

    // Part F: Query-local reset followed by two cumulative successes must pair verifiedSessionCost
    // with the current transcript baseline (`total`), not the run-wide accumulator (`costUsd`).
    // Also verify sub-minimum dust balance ($0.00004) declines lease instead of rounding above available.
    const tinyAlloc = createBudgetAllocator(0.00004, 1);
    expect(tinyAlloc.acquire()).toBeNull();

    const srvF = makeMockClient("Tankpartyb");
    const seenBudgetsF: Array<number | undefined> = [];
    let callF = 0;
    const queryResetThenCumulative: ClaudeQueryFn = ({ options }) => {
      seenBudgetsF.push(options?.maxBudgetUsd);
      callF++;
      const n = callF;
      return (async function* () {
        if (n === 1) {
          yield {
            type: "assistant",
            session_id: "sess-reset",
            message: { content: [{ type: "tool_use", name: "mcp__wrathplus__client_status" }], usage: { input_tokens: 400, output_tokens: 10 } },
          } as unknown as Parameters<typeof Object>[0];
          yield {
            type: "result",
            session_id: "sess-reset",
            subtype: "success",
            is_error: false,
            total_cost_usd: 0.4,
            usage: { input_tokens: 400, output_tokens: 10 },
            modelUsage: { "claude-sonnet": { inputTokens: 400, outputTokens: 10, cacheReadInputTokens: 0, cacheCreationInputTokens: 0, costUSD: 0.4 } },
          } as unknown as Parameters<typeof Object>[0];
        } else if (n === 2) {
          // Query-local reset (500 < 400 + 500): charges full $0.50 -> run total $0.90, transcript baseline $0.50 / 500 tok.
          yield {
            type: "assistant",
            session_id: "sess-reset",
            message: { content: [{ type: "tool_use", name: "mcp__wrathplus__run_snippet" }], usage: { input_tokens: 500, output_tokens: 10 } },
          } as unknown as Parameters<typeof Object>[0];
          yield {
            type: "result",
            session_id: "sess-reset",
            subtype: "success",
            is_error: false,
            total_cost_usd: 0.5,
            usage: { input_tokens: 500, output_tokens: 10 },
            modelUsage: { "claude-sonnet": { inputTokens: 500, outputTokens: 10, cacheReadInputTokens: 0, cacheCreationInputTokens: 0, costUSD: 0.5 } },
          } as unknown as Parameters<typeof Object>[0];
        } else if (n === 3) {
          // Cumulative restored (600 >= 500 + 100): delta $0.10 -> run total $1.00, transcript baseline MUST stay $0.60 (not $1.00).
          yield {
            type: "assistant",
            session_id: "sess-reset",
            message: { content: [{ type: "tool_use", name: "mcp__wrathplus__run_snippet" }], usage: { input_tokens: 100, output_tokens: 10 } },
          } as unknown as Parameters<typeof Object>[0];
          yield {
            type: "result",
            session_id: "sess-reset",
            subtype: "success",
            is_error: false,
            total_cost_usd: 0.6,
            usage: { input_tokens: 100, output_tokens: 10 },
            modelUsage: { "claude-sonnet": { inputTokens: 600, outputTokens: 20, cacheReadInputTokens: 0, cacheCreationInputTokens: 0, costUSD: 0.6 } },
          } as unknown as Parameters<typeof Object>[0];
        } else if (n === 4) {
          // Second cumulative success (1000 >= 600 + 400): delta $0.40 ($1.00 - $0.60) -> run total $1.40, leaving $0.10 for Q5.
          yield {
            type: "assistant",
            session_id: "sess-reset",
            message: { content: [{ type: "tool_use", name: "mcp__wrathplus__run_snippet" }], usage: { input_tokens: 400, output_tokens: 10 } },
          } as unknown as Parameters<typeof Object>[0];
          yield {
            type: "result",
            session_id: "sess-reset",
            subtype: "success",
            is_error: false,
            total_cost_usd: 1.0,
            usage: { input_tokens: 400, output_tokens: 10 },
            modelUsage: { "claude-sonnet": { inputTokens: 1000, outputTokens: 30, cacheReadInputTokens: 0, cacheCreationInputTokens: 0, costUSD: 1.0 } },
          } as unknown as Parameters<typeof Object>[0];
        } else {
          // Q5 receives the exact remaining $0.10 lease and stops on error_max_budget_usd.
          yield {
            type: "result",
            session_id: "sess-reset",
            subtype: "error_max_budget_usd",
            is_error: true,
            total_cost_usd: 1.1,
            usage: { input_tokens: 50, output_tokens: 5 },
            modelUsage: { "claude-sonnet": { inputTokens: 1050, outputTokens: 35, cacheReadInputTokens: 0, cacheCreationInputTokens: 0, costUSD: 1.1 } },
          } as unknown as Parameters<typeof Object>[0];
        }
      })();
    };

    try {
      const resF = await runEval({
        home: makeTmp(),
        evalId: DEADMINES_EVAL_ID,
        driver: "claude",
        model: "sonnet",
        url: `http://127.0.0.1:${srvF.port}`,
        token: "tok-f",
        character: "Tankpartyb",
        allowExisting: true,
        maxCostUsd: 1.5,
        pollMs: 500,
        drivers: { claude: createClaudeDriver({ queryFn: queryResetThenCumulative, nudgeBaseMs: 5, nudgeMaxMs: 5 }) },
        log: () => {},
      });
      expect(seenBudgetsF).toEqual([1.5, 1.1, 0.6, 0.5, 0.1]);
      expect(resF.run.costUsd).toBe(1.5);
      expect(resF.run.endReason).toBe("max-cost");
    } finally {
      srvF.stop(true);
    }
  });
});
