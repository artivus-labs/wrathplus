import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, test } from "bun:test";
import { NORTHSHIRE_EVAL_ID, readEvalRun, scoreSessionDir, writeEvalRun } from "../../console/server/evals.ts";
import { appendEvalActivity, writeEvalClientLink } from "../../console/server/eval-live.ts";
import { serveDashboard } from "../src/dashboard.ts";
import { tokenFile } from "../src/env.ts";
import { runAgent } from "../src/index.ts";
import { acquireClientLock, canonicalClientUrl, clientLockOf, markRunning, runningOf } from "../src/manager.ts";
import { runEval } from "../src/evals/runner.ts";
import type { EvalDriver } from "../src/evals/types.ts";

const temps: string[] = [];
function makeTmp(): string {
  const dir = mkdtempSync(join(tmpdir(), "wp-eval-runner-test-"));
  temps.push(dir);
  return dir;
}

afterEach(() => {
  while (temps.length > 0) rmSync(temps.pop()!, { recursive: true, force: true });
});

function freshClientServer(
  token: string,
  opts: {
    onAct?: () => void;
    dynamic?: () => {
      status503?: boolean;
      level?: number;
      xp?: number;
      race?: string;
      class?: string;
      completed?: number[];
      world?: { map: number; x: number; y: number; z: number; zone_id: number; area_id: number };
      charSelect?: string[];
    };
  } = {},
) {
  let evSeq = 1;
  let queryPending = false;
  return Bun.serve({
    port: 0,
    async fetch(req) {
      if (req.headers.get("Authorization") !== `Bearer ${token}`) return new Response("unauthorized", { status: 401 });
      if (req.headers.get("X-Agent-Contract") !== "wrathbench") return new Response("missing contract", { status: 409 });
      const d = opts.dynamic?.() ?? {};
      if (d.status503) return new Response("unavailable", { status: 503 });
      const url = new URL(req.url);
      if (url.pathname === "/status") {
        if (d.charSelect) {
          return Response.json({ state: "CharSelect", in_world: false, ui_ready: true, contract: { name: "wrathbench" }, player: null });
        }
        return Response.json({
          state: "InWorld",
          in_world: true,
          cinematic: false,
          contract: { name: "wrathbench" },
          player: {
            name: "Aldric",
            race: d.race ?? "Human",
            class: (d.class ?? "PALADIN").toUpperCase(),
            class_name: d.class ?? "Paladin",
            level: d.level ?? 1,
            dead: false,
          },
          world: d.world ?? { map: 0, x: -8949.0, y: -132.0, z: 83.5, facing: 0, zone_id: 12, area_id: 9 },
        });
      }
      if (url.pathname === "/events") {
        const events = queryPending ? [{ seq: ++evSeq, event: "QUEST_QUERY_COMPLETE", args: [] }] : [];
        queryPending = false;
        return Response.json({ events, next: evSeq });
      }
      if (url.pathname === "/lua") {
        const code = await req.text();
        if (code.includes("Character.list")) {
          const names = d.charSelect ?? [];
          const found = names.some((n) => code.includes(JSON.stringify(n)));
          return Response.json({ ok: true, values: [{ found }] });
        }
        if (code.includes("GetQuestsCompleted")) {
          if (code.includes("if true and QueryQuestsCompleted")) queryPending = true;
          return Response.json({
            ok: true,
            values: [{
              name: "Aldric",
              race: d.race ?? "Human",
              class: d.class ?? "Paladin",
              level: d.level ?? 1,
              xp: d.xp ?? 0,
              money: 0,
              dead: false,
              combat: false,
              completed: d.completed ?? [],
              had_goals: false,
            }],
          });
        }
        opts.onAct?.();
        return Response.json({ ok: true, values: [{ ok: null, why: "off in contract mode (wrathbench)" }] });
      }
      return new Response("not found", { status: 404 });
    },
  });
}

describe("eval runner and console API", () => {
  test("stub driver runs E2E against contract-mode client, writes score, and serves /api/evals", async () => {
    const home = makeTmp();
    const token = "eval-test-token-42";
    let stubActed = false;

    const fakeClient = freshClientServer(token, {
      onAct: () => { stubActed = true; },
      dynamic: () => (stubActed
        ? { level: 5, xp: 100, completed: [783, 7, 15, 21, 54], world: { map: 0, x: -9465.0, y: 74.0, z: 56.8, zone_id: 12, area_id: 87 } }
        : { level: 1, xp: 0, completed: [] }),
    });
    const dash = serveDashboard(0, { home });
    try {
      const { run, score } = await runEval({
        home,
        evalId: NORTHSHIRE_EVAL_ID,
        driver: "stub",
        model: "stub",
        url: `http://127.0.0.1:${fakeClient.port}`,
        token,
        pollMs: 250,
        log: () => {},
      });

      expect(run.status).toBe("passed");
      expect(run.contract).toBe("wrathbench");
      expect(run.autoplay).toBe(false);
      expect(run.standard).toBe(true);
      expect(score.passed).toBe(true);
      expect(score.metrics.reportTurnedIn).toBe(true);
      expect(score.metrics.reachedGoldshire).toBe(true);
      expect(score.coreQuestsDone).toBe(4);

      const onDisk = readEvalRun(home, run.id);
      expect(onDisk?.run.id).toBe(run.id);
      expect(onDisk?.score?.total).toBe(score.total);

      const listRes = await fetch(`${dash.url}api/evals`);
      expect(listRes.status).toBe(200);
      const list = (await listRes.json()) as { run: { id: string } }[];
      expect(list.length).toBe(1);
      expect(list[0]!.run.id).toBe(run.id);

      const oneRes = await fetch(`${dash.url}api/evals/${encodeURIComponent(run.id)}`);
      expect(oneRes.status).toBe(200);
      const missRes = await fetch(`${dash.url}api/evals/does-not-exist`);
      expect(missRes.status).toBe(404);
    } finally {
      fakeClient.stop(true);
      dash.stop(true);
    }
  });

  test("refuses a client that is not in wrathbench contract mode", async () => {
    const home = makeTmp();
    const token = "eval-test-token-99";
    const fakeClient = Bun.serve({
      port: 0,
      fetch: () => Response.json({ state: "InWorld", in_world: true, contract: null, player: { name: "Aldric" } }),
    });
    try {
      await expect(
        runEval({ home, driver: "stub", model: "stub", url: `http://127.0.0.1:${fakeClient.port}`, token, log: () => {} }),
      ).rejects.toThrow("client contract mismatch");
    } finally {
      fakeClient.stop(true);
    }
  });

  test("enforces wall-clock deadline even when client fails with 503", async () => {
    const home = makeTmp();
    const token = "eval-deadline-tok";
    let failNow = false;
    const fakeClient = freshClientServer(token, { dynamic: () => ({ status503: failNow }) });
    const coopDriver: EvalDriver = {
      id: "coop",
      label: "Coop",
      async run(ctx) {
        failNow = true; // client starts returning 503 immediately after start
        await new Promise<void>((resolve) => {
          if (ctx.signal.aborted) return resolve();
          ctx.signal.addEventListener("abort", () => resolve(), { once: true });
          setTimeout(resolve, 1_000);
        });
        return { turns: 1, toolCalls: 0, costUsd: 0, tokens: null, endReason: "probe-finished" };
      },
    };
    try {
      const { run } = await runEval({
        home,
        driver: "coop",
        model: "probe",
        drivers: { coop: coopDriver },
        url: `http://127.0.0.1:${fakeClient.port}`,
        token,
        maxDurationMs: 60,
        idleMs: 5_000,
        pollMs: 500,
        log: () => {},
      });
      expect(run.endReason).toBe("episode-limit");
    } finally {
      fakeClient.stop(true);
    }
  });

  test("rejects non-fresh / invalid character (e.g. Lv60 Orc Warrior with historical quest 54) and existing CharSelect --fresh", async () => {
    const home = makeTmp();
    const token = "eval-precond-tok";
    const invalidClient = freshClientServer(token, {
      dynamic: () => ({ level: 60, xp: 500, race: "Orc", class: "Warrior", completed: [54] }),
    });
    const existingCharSelect = freshClientServer(token, {
      dynamic: () => ({ charSelect: ["Aldric"] }),
    });
    try {
      await expect(
        runEval({
          home,
          driver: "stub",
          model: "stub",
          url: `http://127.0.0.1:${invalidClient.port}`,
          token,
          fresh: true,
          log: () => {},
        }),
      ).rejects.toThrow("eval start preconditions failed");

      await expect(
        runEval({
          home,
          driver: "stub",
          model: "stub",
          url: `http://127.0.0.1:${existingCharSelect.port}`,
          token,
          character: "Aldric",
          fresh: true,
          log: () => {},
        }),
      ).rejects.toThrow("--fresh requires a brand-new character");
    } finally {
      invalidClient.stop(true);
      existingCharSelect.stop(true);
    }
  });

  test("allocates unique run IDs for back-to-back runs in the same second", async () => {
    const home = makeTmp();
    const token = "eval-id-tok";
    const fakeClient = freshClientServer(token);
    try {
      const r1 = await runEval({ home, driver: "stub", model: "stub", url: `http://127.0.0.1:${fakeClient.port}`, token, log: () => {} });
      const r2 = await runEval({ home, driver: "stub", model: "stub", url: `http://127.0.0.1:${fakeClient.port}`, token, log: () => {} });
      expect(r1.run.id).not.toBe(r2.run.id);
      expect(readEvalRun(home, r1.run.id)).not.toBeNull();
      expect(readEvalRun(home, r2.run.id)).not.toBeNull();
    } finally {
      fakeClient.stop(true);
    }
  });

  test("driver chatter does not defeat gameplay idle watchdog", async () => {
    const home = makeTmp();
    const token = "eval-idle-tok";
    const fakeClient = freshClientServer(token);
    const chatterDriver: EvalDriver = {
      id: "chatter",
      label: "Chatter",
      async run(ctx) {
        let n = 0;
        while (!ctx.signal.aborted && n < 40) {
          n++;
          ctx.onProgress({ turns: n, toolCalls: n, costUsd: 0.01 * n, tokens: null });
          await Bun.sleep(10);
        }
        return { turns: n, toolCalls: n, costUsd: 0.01 * n, tokens: null, endReason: "chatter-finished" };
      },
    };
    try {
      const { run } = await runEval({
        home,
        driver: "chatter",
        model: "probe",
        drivers: { chatter: chatterDriver },
        url: `http://127.0.0.1:${fakeClient.port}`,
        token,
        maxDurationMs: 5_000,
        idleMs: 70,
        pollMs: 50,
        log: () => {},
      });
      expect(run.endReason).toBe("idle-limit");
    } finally {
      fakeClient.stop(true);
    }
  });

  test("acquires and releases shared client ownership for managed and URL clients", async () => {
    const home = makeTmp();
    const token = "eval-lock-tok";
    const fakeClient = freshClientServer(token);

    // Seed a managed agent in home/agents/agents.json so markRunning / runningOf applies.
    const port = fakeClient.port!;
    const managed = { name: "EvalBot", account: "EVALBOT", port };
    mkdirSync(join(home, "agents", "EVALBOT"), { recursive: true });
    writeFileSync(join(home, "agents", "agents.json"), JSON.stringify([managed]));

    // 1. Refuse when managed agent already has a live running.json!
    markRunning(home, managed, { pid: process.pid, port, model: "sonnet", goal: "grind", started: new Date().toISOString() });
    try {
      await expect(
        runEval({
          home,
          driver: "stub",
          model: "stub",
          url: `http://127.0.0.1:${fakeClient.port}`,
          token,
          agentId: "EVALBOT",
          log: () => {},
        }),
      ).rejects.toThrow("already driven");

      // Clear running.json and verify eval sets runningOf during run, blocks concurrent eval on same URL, and clears on exit.
      rmSync(join(home, "agents", "EVALBOT", "running.json"), { force: true });
      let sawRunningDuringEval = false;
      let concurrentRejected = false;
      const checkDriver: EvalDriver = {
        id: "check",
        label: "Check",
        async run() {
          sawRunningDuringEval = runningOf(home, managed) !== null;
          try {
            await runEval({
              home,
              driver: "stub",
              model: "stub",
              url: `http://127.0.0.1:${port}`,
              token,
              log: () => {},
            });
          } catch (e) {
            concurrentRejected = /already driven|already owned/.test(String(e));
          }
          return { turns: 1, toolCalls: 0, costUsd: 0, tokens: null, endReason: "ok" };
        },
      };
      await runEval({
        home,
        driver: "check",
        model: "probe",
        drivers: { check: checkDriver },
        url: `http://127.0.0.1:${port}`,
        token,
        agentId: "EVALBOT",
        log: () => {},
      });
      expect(sawRunningDuringEval).toBe(true);
      expect(concurrentRejected).toBe(true);
      expect(runningOf(home, managed)).toBeNull();
    } finally {
      fakeClient.stop(true);
    }
  });

  test("fails closed when initial QUEST_QUERY_COMPLETE never arrives on standard runs", async () => {
    const home = makeTmp();
    const token = "eval-unconfirmed-tok";
    const srv = Bun.serve({
      port: 0,
      async fetch(req) {
        const url = new URL(req.url);
        if (url.pathname === "/status") {
          return Response.json({
            state: "InWorld",
            in_world: true,
            cinematic: false,
            contract: { name: "wrathbench" },
            player: { name: "Aldric", race: "Human", class: "PALADIN", class_name: "Paladin", level: 1, dead: false },
            world: { map: 0, x: -8949.9, y: -132.5, z: 83.5, facing: 0, zone_id: 12, area_id: 9 },
          });
        }
        if (url.pathname === "/events") return Response.json({ events: [], next: 1 }); // never emits QUEST_QUERY_COMPLETE
        return Response.json({
          ok: true,
          values: [{ name: "Aldric", race: "Human", class: "Paladin", level: 1, xp: 0, money: 0, dead: false, completed: [] }],
        });
      },
    });
    try {
      await expect(
        runEval({
          home,
          driver: "stub",
          model: "stub",
          url: `http://127.0.0.1:${srv.port}`,
          token,
          questConfirmTimeoutMs: 80,
          log: () => {},
        }),
      ).rejects.toThrow("initial quest history was not confirmed");
    } finally {
      srv.stop(true);
    }
  });

  test("rejects post-deadline delayed poll evidence so expired episodes cannot pass", async () => {
    const home = makeTmp();
    const token = "eval-postdeadline-tok";
    let driverStarted = false;
    let evSeq = 1;
    let queryPending = false;
    const srv = Bun.serve({
      port: 0,
      async fetch(req) {
        const url = new URL(req.url);
        if (url.pathname === "/status") {
          if (driverStarted) await Bun.sleep(200); // delayed reply lands well after 30ms deadline
          return Response.json({
            state: "InWorld",
            in_world: true,
            cinematic: false,
            contract: { name: "wrathbench" },
            player: { name: "Aldric", race: "Human", class: "PALADIN", class_name: "Paladin", level: 1, dead: false },
            world: driverStarted
              ? { map: 0, x: -9465.5, y: 74.0, z: 56.8, facing: 0, zone_id: 12, area_id: 87 }
              : { map: 0, x: -8949.9, y: -132.5, z: 83.5, facing: 0, zone_id: 12, area_id: 9 },
          });
        }
        if (url.pathname === "/events") {
          const events = queryPending ? [{ seq: ++evSeq, event: "QUEST_QUERY_COMPLETE", args: [] }] : [];
          queryPending = false;
          return Response.json({ events, next: evSeq });
        }
        const code = await req.text();
        if (code.includes("if true and QueryQuestsCompleted")) queryPending = true;
        return Response.json({
          ok: true,
          values: [{
            name: "Aldric",
            race: "Human",
            class: "Paladin",
            level: driverStarted ? 5 : 1,
            xp: 0,
            money: 0,
            dead: false,
            completed: driverStarted ? [54] : [],
          }],
        });
      },
    });
    const waitDriver: EvalDriver = {
      id: "wait",
      label: "Wait",
      async run(ctx) {
        driverStarted = true;
        await new Promise<void>((resolve) => {
          if (ctx.signal.aborted) return resolve();
          ctx.signal.addEventListener("abort", () => resolve(), { once: true });
          setTimeout(resolve, 1_000);
        });
        return { turns: 1, toolCalls: 0, costUsd: 0, tokens: null, endReason: "wait-done" };
      },
    };
    try {
      const { run, score } = await runEval({
        home,
        driver: "wait",
        model: "probe",
        drivers: { wait: waitDriver },
        url: `http://127.0.0.1:${srv.port}`,
        token,
        maxDurationMs: 30,
        idleMs: 5_000,
        pollMs: 10,
        log: () => {},
      });
      expect(run.endReason).toBe("episode-limit");
      expect(run.status).toBe("failed");
      expect(score.passed).toBe(false);
      expect(score.metrics.reportTurnedIn).toBe(false);
    } finally {
      srv.stop(true);
    }
  });

  test("positively requires Northshire start location and fails closed when world is missing", async () => {
    const home = makeTmp();
    const token = "eval-loc-tok";
    const wrongSpot = freshClientServer(token, {
      dynamic: () => ({ world: { map: 0, x: -5000, y: 0, z: 0, zone_id: 1, area_id: 1 } }),
    });
    const noWorld = Bun.serve({
      port: 0,
      fetch(req) {
        const url = new URL(req.url);
        if (url.pathname === "/status") {
          return Response.json({
            state: "InWorld",
            in_world: true,
            cinematic: false,
            contract: { name: "wrathbench" },
            player: { name: "Aldric", race: "Human", class: "PALADIN", level: 1, dead: false },
          });
        }
        if (url.pathname === "/events") return Response.json({ events: [{ seq: 2, event: "QUEST_QUERY_COMPLETE", args: [] }], next: 2 });
        return Response.json({ ok: true, values: [{ name: "Aldric", race: "Human", class: "Paladin", level: 1, xp: 0, completed: [] }] });
      },
    });
    try {
      await expect(
        runEval({ home, driver: "stub", model: "stub", url: `http://127.0.0.1:${wrongSpot.port}`, token, log: () => {} }),
      ).rejects.toThrow("Northshire");
      await expect(
        runEval({ home, driver: "stub", model: "stub", url: `http://127.0.0.1:${noWorld.port}`, token, log: () => {} }),
      ).rejects.toThrow("world coordinates are missing");
    } finally {
      wrongSpot.stop(true);
      noWorld.stop(true);
    }
  });

  test("shares canonical ownership lock across localhost/127.0.0.1 aliases and attached clients", async () => {
    const home = makeTmp();
    const token = "eval-alias-tok";
    const fakeClient = freshClientServer(token);
    const port = fakeClient.port!;

    // Seed an attached client entry using localhost alias.
    mkdirSync(join(home, "console"), { recursive: true });
    writeFileSync(
      join(home, "console", "attached.json"),
      JSON.stringify([{ id: "wb-client", name: "WB Client", url: `http://localhost:${port}`, tokenFile: "/tmp/unused", logs: null }]),
    );
    expect(canonicalClientUrl(`http://localhost:${port}/`)).toBe(canonicalClientUrl(`http://127.0.0.1:${port}`));

    let aliasRejected = false;
    let sawSharedLock = false;
    const aliasDriver: EvalDriver = {
      id: "alias",
      label: "Alias",
      async run() {
        sawSharedLock = clientLockOf(home, `http://localhost:${port}`) !== null;
        try {
          await runEval({
            home,
            driver: "stub",
            model: "stub",
            url: `http://localhost:${port}`,
            token,
            agentId: "wb-client",
            log: () => {},
          });
        } catch (e) {
          aliasRejected = String(e).includes("already owned");
        }
        return { turns: 1, toolCalls: 0, costUsd: 0, tokens: null, endReason: "ok" };
      },
    };
    try {
      await runEval({
        home,
        driver: "alias",
        model: "probe",
        drivers: { alias: aliasDriver },
        url: `http://127.0.0.1:${port}`,
        token,
        agentId: "wb-client",
        log: () => {},
      });
      expect(sawSharedLock).toBe(true);
      expect(aliasRejected).toBe(true);
      expect(clientLockOf(home, `http://127.0.0.1:${port}`)).toBeNull();
    } finally {
      fakeClient.stop(true);
    }
  });

  test("multiprocess lock contention (24 processes) allows zero overlapping owners and reclaims dead PIDs safely", async () => {
    const home = makeTmp();
    const managerPath = join(import.meta.dir, "..", "src", "manager.ts");
    const logPath = join(home, "intervals.jsonl");
    const workerScript = `
      import { appendFileSync } from "node:fs";
      import { acquireClientLock } from ${JSON.stringify(managerPath)};
      const [home, url, logPath] = process.argv.slice(2);
      try {
        const release = acquireClientLock(home, url, { owner: "proc-" + process.pid });
        const start = Date.now();
        await Bun.sleep(25);
        const end = Date.now();
        appendFileSync(logPath, JSON.stringify({ pid: process.pid, start, end }) + "\\n");
        release();
      } catch {
        // Expected contention refusal.
      }
    `;
    const scriptPath = join(home, "worker.ts");
    writeFileSync(scriptPath, workerScript);

    // Run 3 rounds of 24 concurrent child processes mixing 127.0.0.1 and localhost aliases.
    for (let round = 0; round < 3; round++) {
      const procs = Array.from({ length: 24 }, (_, i) => {
        const url = i % 2 === 0 ? "http://127.0.0.1:19991" : "http://localhost:19991";
        return Bun.spawn(["bun", "run", scriptPath, home, url, logPath], { stdout: "ignore", stderr: "ignore" });
      });
      await Promise.all(procs.map((p) => p.exited));
    }

    const raw = await Bun.file(logPath).text();
    const intervals = raw
      .trim()
      .split("\n")
      .filter(Boolean)
      .map((l) => JSON.parse(l) as { pid: number; start: number; end: number })
      .sort((a, b) => a.start - b.start);
    expect(intervals.length).toBeGreaterThanOrEqual(3);
    for (let i = 1; i < intervals.length; i++) {
      // Strictly non-overlapping ownership intervals!
      expect(intervals[i]!.start).toBeGreaterThanOrEqual(intervals[i - 1]!.end);
    }

    // Dead PID stale lock reclamation + release does not delete replacement owner.
    const url = "http://127.0.0.1:19992";
    const lockRelease = acquireClientLock(home, url, { owner: "first" });
    lockRelease();
    const deadDir = join(home, "locks");
    mkdirSync(deadDir, { recursive: true });
    // Acquire once, overwrite pid with guaranteed-dead pid, then reclaim cleanly.
    const tmpRel = acquireClientLock(home, url, { owner: "to-die" });
    const lockFile = join(deadDir, (await import("node:fs")).readdirSync(deadDir).find((f) => f.endsWith(".lock"))!);
    const deadPayload = JSON.parse((await import("node:fs")).readFileSync(lockFile, "utf8")) as Record<string, unknown>;
    deadPayload.pid = 999_999; // dead pid
    writeFileSync(lockFile, JSON.stringify(deadPayload));
    const reclaimedRelease = acquireClientLock(home, url, { owner: "reclaimer" });
    expect(clientLockOf(home, url)?.owner).toBe("reclaimer");
    // Calling old holder's release must NOT remove reclaimer's lock!
    tmpRel();
    expect(clientLockOf(home, url)?.owner).toBe("reclaimer");
    reclaimedRelease();
    expect(clientLockOf(home, url)).toBeNull();
  });

  test("cancels expired polls before ownership handoff so old eval sends zero Lua after return", async () => {
    const home = makeTmp();
    const token = "eval-handoff-tok";
    let driverStarted = false;
    let handedOff = false;
    let luaAfterHandoff = 0;
    let evSeq = 1;
    let queryPending = false;
    const srv = Bun.serve({
      port: 0,
      async fetch(req) {
        const url = new URL(req.url);
        if (url.pathname === "/status") {
          if (driverStarted) await Bun.sleep(450);
          return Response.json({
            state: "InWorld",
            in_world: true,
            cinematic: false,
            contract: { name: "wrathbench" },
            player: { name: "Aldric", race: "Human", class: "PALADIN", class_name: "Paladin", level: 1, dead: false },
            world: { map: 0, x: -8949.9, y: -132.5, z: 83.5, facing: 0, zone_id: 12, area_id: 9 },
          });
        }
        if (url.pathname === "/events") {
          const events = queryPending ? [{ seq: ++evSeq, event: "QUEST_QUERY_COMPLETE", args: [] }] : [];
          queryPending = false;
          return Response.json({ events, next: evSeq });
        }
        if (handedOff) luaAfterHandoff++;
        const code = await req.text();
        if (code.includes("if true and QueryQuestsCompleted")) queryPending = true;
        return Response.json({
          ok: true,
          values: [{ name: "Aldric", race: "Human", class: "Paladin", level: 1, xp: 0, money: 0, dead: false, completed: [] }],
        });
      },
    });
    const slowDriver: EvalDriver = {
      id: "slow",
      label: "Slow",
      async run(ctx) {
        driverStarted = true;
        await new Promise<void>((resolve) => {
          if (ctx.signal.aborted) return resolve();
          ctx.signal.addEventListener("abort", () => resolve(), { once: true });
          setTimeout(resolve, 1_000);
        });
        return { turns: 1, toolCalls: 0, costUsd: 0, tokens: null, endReason: "done" };
      },
    };
    try {
      const { run } = await runEval({
        home,
        driver: "slow",
        model: "probe",
        drivers: { slow: slowDriver },
        url: `http://127.0.0.1:${srv.port}`,
        token,
        maxDurationMs: 35,
        idleMs: 5_000,
        pollMs: 10,
        log: () => {},
      });
      expect(run.endReason).toBe("episode-limit");
      const newOwnerRelease = acquireClientLock(home, `http://127.0.0.1:${srv.port}`, { owner: "new-owner" });
      handedOff = true;
      await Bun.sleep(500);
      newOwnerRelease();
      expect(luaAfterHandoff).toBe(0);
    } finally {
      srv.stop(true);
    }
  });

  test("ordinary runAgent entry checks shared lock and sends zero requests when eval owns client", async () => {
    const home = makeTmp();
    let requests = 0;
    const srv = Bun.serve({
      port: 0,
      fetch() {
        requests++;
        return Response.json({ ok: true });
      },
    });
    const url = `http://127.0.0.1:${srv.port}`;
    const release = acquireClientLock(home, url, { owner: "eval:claude:sonnet" });
    try {
      const abortController = new AbortController();
      await expect(
        runAgent(
          { url: `http://localhost:${srv.port}`, token: "tok", goal: "level up", model: "sonnet", checkInSeconds: 0 },
          { abortController, notesHome: join(home, "notes"), stateHome: home },
        ),
      ).rejects.toThrow("already owned");
      expect(requests).toBe(0);
    } finally {
      release();
      srv.stop(true);
    }
  });

  test("natural driver completion uses bounded finalization instead of blocking on slow final poll", async () => {
    const home = makeTmp();
    const token = "eval-natfinal-tok";
    let driverFinished = false;
    let evSeq = 1;
    let queryPending = false;
    const srv = Bun.serve({
      port: 0,
      async fetch(req) {
        const url = new URL(req.url);
        if (url.pathname === "/status") {
          if (driverFinished) await Bun.sleep(550);
          return Response.json({
            state: "InWorld",
            in_world: true,
            cinematic: false,
            contract: { name: "wrathbench" },
            player: { name: "Aldric", race: "Human", class: "PALADIN", class_name: "Paladin", level: 1, dead: false },
            world: { map: 0, x: -8949.9, y: -132.5, z: 83.5, facing: 0, zone_id: 12, area_id: 9 },
          });
        }
        if (url.pathname === "/events") {
          const events = queryPending ? [{ seq: ++evSeq, event: "QUEST_QUERY_COMPLETE", args: [] }] : [];
          queryPending = false;
          return Response.json({ events, next: evSeq });
        }
        const code = await req.text();
        if (code.includes("if true and QueryQuestsCompleted")) queryPending = true;
        return Response.json({
          ok: true,
          values: [{ name: "Aldric", race: "Human", class: "Paladin", level: 1, xp: 0, money: 0, dead: false, completed: [] }],
        });
      },
    });
    const instantDriver: EvalDriver = {
      id: "instant",
      label: "Instant",
      async run() {
        driverFinished = true;
        return { turns: 1, toolCalls: 0, costUsd: 0, tokens: null, endReason: "done" };
      },
    };
    try {
      const t0 = Date.now();
      await runEval({
        home,
        driver: "instant",
        model: "probe",
        drivers: { instant: instantDriver },
        url: `http://127.0.0.1:${srv.port}`,
        token,
        maxDurationMs: 40,
        idleMs: 5_000,
        pollMs: 500,
        log: () => {},
      });
      const elapsed = Date.now() - t0;
      expect(elapsed).toBeLessThan(300); // bounded by maxDurationMs/200ms, NOT 550ms
    } finally {
      srv.stop(true);
    }
  });

  test("ordinary runAgent cancels and settles RunnerLock/party/watch before releasing lock on planner failure", async () => {
    const home = makeTmp();
    const requests: Array<{ path: string; body: string; ownerAtStart: string | null; ownerAtEnd: string | null }> = [];
    let url = "";
    let markKeepOn!: () => void;
    const keepOnSeen = new Promise<void>((resolve) => {
      markKeepOn = resolve;
    });
    const srv = Bun.serve({
      port: 0,
      async fetch(req) {
        const parsed = new URL(req.url);
        const body = req.method === "POST" ? await req.text() : "";
        const ownerAtStart = clientLockOf(home, url)?.owner ?? null;
        if (parsed.pathname === "/events") {
          const waitMs = Number(parsed.searchParams.get("wait_ms") ?? "0");
          if (waitMs > 0) {
            await new Promise<void>((resolve) => {
              const t = setTimeout(resolve, Math.min(waitMs, 500));
              req.signal.addEventListener(
                "abort",
                () => {
                  clearTimeout(t);
                  resolve();
                },
                { once: true },
              );
            });
          }
          const ownerAtEnd = clientLockOf(home, url)?.owner ?? null;
          requests.push({ path: parsed.pathname, body, ownerAtStart, ownerAtEnd });
          return Response.json({ events: [], next: 1, missed: 0 });
        }
        if (parsed.pathname === "/lua") {
          if (body.includes("Goals.on = false")) {
            await Bun.sleep(80);
            const ownerAtEnd = clientLockOf(home, url)?.owner ?? null;
            requests.push({ path: parsed.pathname, body, ownerAtStart, ownerAtEnd });
            return Response.json({ ok: true, values: [true] });
          }
          const ownerAtEnd = clientLockOf(home, url)?.owner ?? null;
          requests.push({ path: parsed.pathname, body, ownerAtStart, ownerAtEnd });
          if (body.includes("Goals.on = true")) {
            markKeepOn();
            return Response.json({ ok: true, values: ["reasserted"] });
          }
          return Response.json({ ok: true, values: [[]] });
        }
        const ownerAtEnd = clientLockOf(home, url)?.owner ?? null;
        requests.push({ path: parsed.pathname, body, ownerAtStart, ownerAtEnd });
        return Response.json({ folder: home });
      },
    });
    url = `http://127.0.0.1:${srv.port}`;
    const abortController = new AbortController();
    let releaseReplacement: (() => void) | undefined;
    try {
      await expect(
        runAgent(
          { url, token: "tok", goal: "level up", model: "sonnet", checkInSeconds: 0 },
          {
            abortController,
            notesHome: join(home, "notes"),
            stateHome: home,
            stdin: false,
            backgroundIntervalMs: 30,
            planner: async function* () {
              await keepOnSeen;
              await Bun.sleep(20);
              throw new Error("planner boom");
            },
          },
        ),
      ).rejects.toThrow("planner boom");

      // Lock must be released once runAgent rejects, and RunnerLock's Goals.on=false cleanup
      // must have both started AND finished while the old harness still held ownership.
      expect(clientLockOf(home, url)).toBeNull();
      const keepOnCalls = requests.filter((r) => r.path === "/lua" && r.body.includes("Goals.on = true"));
      const runnerOffCalls = requests.filter((r) => r.path === "/lua" && r.body.includes("Goals.on = false"));
      expect(keepOnCalls.length).toBeGreaterThanOrEqual(1);
      expect(runnerOffCalls.length).toBe(1);
      expect(runnerOffCalls[0]!.ownerAtStart).toBe("example:sonnet");
      expect(runnerOffCalls[0]!.ownerAtEnd).toBe("example:sonnet");

      // Replacement owner acquires the client; wait several background intervals and verify zero late requests.
      releaseReplacement = acquireClientLock(home, url, { owner: "eval:claude:sonnet" });
      const atHandoff = requests.length;
      await Bun.sleep(200);
      expect(requests.slice(atHandoff)).toEqual([]);
    } finally {
      releaseReplacement?.();
      srv.stop(true);
    }
  });

  test("CLI subprocess SIGTERM and SIGINT settle delayed Goals.on=false under old ownership before releasing lock", async () => {
    const cliPath = join(import.meta.dir, "../src/cli.ts");
    for (const sig of ["SIGTERM", "SIGINT"] as const) {
      const home = makeTmp();
      const preloadPath = join(home, "mock-sdk.ts");
      writeFileSync(
        preloadPath,
        `Bun.plugin({
  name: "mock-claude-sdk",
  setup(build) {
    build.module("@anthropic-ai/claude-agent-sdk", () => ({
      loader: "object",
      exports: {
        query({ options }: { options?: { abortController?: AbortController } }) {
          return (async function* () {
            await new Promise<void>((resolve) => {
              const s = options?.abortController?.signal;
              if (!s || s.aborted) return resolve();
              s.addEventListener("abort", () => resolve(), { once: true });
            });
          })();
        },
        createSdkMcpServer: () => ({}),
        tool: () => ({}),
      },
    }));
  },
});
`,
      );
      const requests: Array<{
        path: string;
        body: string;
        ownerAtStart: string | null;
        pidAtStart: number | null;
        ownerAtEnd: string | null;
        pidAtEnd: number | null;
        runningAtEnd: number | null;
      }> = [];
      let url = "";
      let agent = { name: "SigTest", account: "SIGTEST", port: 0 };
      let markKeepOn!: () => void;
      const keepOnSeen = new Promise<void>((resolve) => {
        markKeepOn = resolve;
      });
      const srv = Bun.serve({
        port: 0,
        async fetch(req) {
          const parsed = new URL(req.url);
          const body = req.method === "POST" ? await req.text() : "";
          const lockAtStart = clientLockOf(home, url);
          const ownerAtStart = lockAtStart?.owner ?? null;
          const pidAtStart = lockAtStart?.pid ?? null;
          if (parsed.pathname === "/status") {
            return Response.json({
              state: "InWorld",
              in_world: true,
              player: { name: "Sigchar", level: 10 },
            });
          }
          if (parsed.pathname === "/events") {
            const waitMs = Number(parsed.searchParams.get("wait_ms") ?? "0");
            if (waitMs > 0) {
              await new Promise<void>((resolve) => {
                const t = setTimeout(resolve, Math.min(waitMs, 500));
                req.signal.addEventListener(
                  "abort",
                  () => {
                    clearTimeout(t);
                    resolve();
                  },
                  { once: true },
                );
              });
            }
            const lockAtEnd = clientLockOf(home, url);
            requests.push({
              path: parsed.pathname,
              body,
              ownerAtStart,
              pidAtStart,
              ownerAtEnd: lockAtEnd?.owner ?? null,
              pidAtEnd: lockAtEnd?.pid ?? null,
              runningAtEnd: runningOf(home, agent)?.pid ?? null,
            });
            return Response.json({ events: [], next: 1, missed: 0 });
          }
          if (parsed.pathname === "/lua") {
            if (body.includes("Goals.on = false")) {
              await Bun.sleep(80);
              const lockAtEnd = clientLockOf(home, url);
              requests.push({
                path: parsed.pathname,
                body,
                ownerAtStart,
                pidAtStart,
                ownerAtEnd: lockAtEnd?.owner ?? null,
                pidAtEnd: lockAtEnd?.pid ?? null,
                runningAtEnd: runningOf(home, agent)?.pid ?? null,
              });
              return Response.json({ ok: true, values: [true] });
            }
            const lockAtEnd = clientLockOf(home, url);
            requests.push({
              path: parsed.pathname,
              body,
              ownerAtStart,
              pidAtStart,
              ownerAtEnd: lockAtEnd?.owner ?? null,
              pidAtEnd: lockAtEnd?.pid ?? null,
              runningAtEnd: runningOf(home, agent)?.pid ?? null,
            });
            if (body.includes("Goals.on = true")) {
              markKeepOn();
              return Response.json({ ok: true, values: ["reasserted"] });
            }
            return Response.json({ ok: true, values: [[]] });
          }
          return Response.json({ folder: home });
        },
      });
      url = `http://127.0.0.1:${srv.port}`;
      agent = { name: "SigTest", account: "SIGTEST", port: srv.port! };
      mkdirSync(join(home, "agents", agent.account), { recursive: true });
      writeFileSync(join(home, "agents", "agents.json"), JSON.stringify([agent]));
      writeFileSync(join(home, "agents", agent.account, "token"), "sig-test-token\n");

      let releaseReplacement: (() => void) | undefined;
      const proc = Bun.spawn(
        [process.execPath, "--preload", preloadPath, cliPath, "run", agent.name, "--model", "sonnet", "level up"],
        {
          env: {
            ...process.env,
            WRATHPLUS_STATE_HOME: home,
            TYPESAFE_API_KEY: "",
            WRATHPLUS_AGENT_REFLECT: "0",
          },
          stdin: "pipe",
          stdout: "pipe",
          stderr: "pipe",
        },
      );
      try {
        await Promise.race([
          keepOnSeen,
          proc.exited.then(async (code) => {
            const stderr = await new Response(proc.stderr).text();
            throw new Error(`CLI exited early (${code}) before KEEP_ON_LUA: ${stderr}`);
          }),
        ]);
        expect(clientLockOf(home, url)?.pid).toBe(proc.pid);
        expect(runningOf(home, agent)?.pid).toBe(proc.pid);

        proc.kill(sig);
        const exitCode = await proc.exited;
        expect(exitCode).toBe(130);

        const keepOnCalls = requests.filter((r) => r.path === "/lua" && r.body.includes("Goals.on = true"));
        const runnerOffCalls = requests.filter((r) => r.path === "/lua" && r.body.includes("Goals.on = false"));
        expect(keepOnCalls.length).toBeGreaterThanOrEqual(1);
        expect(runnerOffCalls.length).toBe(1);
        expect(runnerOffCalls[0]!.ownerAtStart).toMatch(/^example:/);
        expect(runnerOffCalls[0]!.pidAtStart).toBe(proc.pid);
        expect(runnerOffCalls[0]!.ownerAtEnd).toBe(runnerOffCalls[0]!.ownerAtStart);
        expect(runnerOffCalls[0]!.pidAtEnd).toBe(proc.pid);
        expect(runnerOffCalls[0]!.runningAtEnd).toBe(proc.pid);

        expect(clientLockOf(home, url)).toBeNull();
        expect(runningOf(home, agent)).toBeNull();

        releaseReplacement = acquireClientLock(home, url, { owner: "eval:claude:sonnet" });
        const atHandoff = requests.length;
        await Bun.sleep(120);
        expect(requests.slice(atHandoff)).toEqual([]);
      } finally {
        releaseReplacement?.();
        try {
          proc.kill("SIGKILL");
        } catch {
          // already exited
        }
        srv.stop(true);
      }
    }
  });

  test("end-to-end integration: real #302 MCP recorder -> #303 eval runner -> wrath-session/1 scorer", async () => {
    const home = makeTmp();
    const token = "eval-e2e-secret-987654";
    const contractHeaders = new Set<string>();
    let evSeq = 1;
    let queryPending = false;
    let stage: 0 | 1 | 2 = 0;
    const pendingEvents: Array<{ seq: number; event: string; args: unknown[] }> = [];

    const stateForStage = () => {
      if (stage === 0) {
        return {
          level: 1,
          xp: 0,
          xpMax: 400,
          money: 0,
          world: { map: 0, x: -8949.95, y: -132.49, z: 83.53, facing: 0, zone_id: 12, area_id: 9 },
          completed: [] as number[],
        };
      }
      if (stage === 1) {
        return {
          level: 3,
          xp: 600,
          xpMax: 1400,
          money: 1500,
          world: { map: 0, x: -8890.0, y: -140.0, z: 81.0, facing: 1.2, zone_id: 12, area_id: 9 },
          completed: [783, 7, 15, 21],
        };
      }
      return {
        level: 6,
        xp: 100,
        xpMax: 3600,
        money: 4200,
        world: { map: 0, x: -9465.5, y: 74.0, z: 56.8, facing: 0.5, zone_id: 12, area_id: 87 },
        completed: [783, 7, 15, 21, 5261, 33, 3903, 3904, 3905, 18, 6, 3101, 54],
      };
    };

    const srv = Bun.serve({
      port: 0,
      async fetch(req) {
        if (req.headers.get("authorization") !== `Bearer ${token}`) {
          return new Response("unauthorized", { status: 401 });
        }
        const contractHdr = req.headers.get("x-agent-contract");
        if (contractHdr) contractHeaders.add(contractHdr);
        const url = new URL(req.url);
        const st = stateForStage();

        if (url.pathname === "/status") {
          return Response.json({
            state: "InWorld",
            in_world: true,
            cinematic: false,
            contract: { name: "wrathbench", assists: {} },
            player: {
              name: "Aldric",
              race: "Human",
              class: "PALADIN",
              class_name: "Paladin",
              level: st.level,
              health: 120,
              health_max: 120,
              power: 90,
              power_max: 90,
              dead: false,
              combat: false,
            },
            world: st.world,
          });
        }

        if (url.pathname === "/events") {
          const events = [...pendingEvents];
          pendingEvents.length = 0;
          if (queryPending) {
            queryPending = false;
            events.push({ seq: ++evSeq, event: "QUEST_QUERY_COMPLETE", args: [] });
          }
          return Response.json({ events, next: evSeq, missed: 0 });
        }

        if (url.pathname === "/lua") {
          const code = await req.text();
          if (code.includes("ADVANCE_STAGE_1")) {
            stage = 1;
            pendingEvents.push({ seq: ++evSeq, event: "QUEST_FINISHED", args: [] });
            // Echo secret token in tool output to verify #302 pre-serialization secret redaction.
            return Response.json({ ok: true, values: [`stage1:${token}`], console: [] });
          }
          if (code.includes("ADVANCE_STAGE_2")) {
            stage = 2;
            pendingEvents.push({ seq: ++evSeq, event: "QUEST_FINISHED", args: [] });
            return Response.json({ ok: true, values: ["stage2:goldshire"], console: [] });
          }
          if (code.includes("if true and QueryQuestsCompleted")) queryPending = true;
          return Response.json({
            ok: true,
            values: [
              {
                guid: "0x0000000000000123",
                name: "Aldric",
                race: "Human",
                class: "PALADIN",
                hp: 120,
                hpMax: 120,
                pw: 90,
                pwMax: 90,
                pwType: 0,
                level: st.level,
                xp: st.xp,
                xpMax: st.xpMax,
                money: st.money,
                combat: false,
                mounted: false,
                taxi: false,
                dead: false,
                ghost: false,
                resting: false,
                quests: [],
                completed: st.completed,
                target: null,
                nearbyPlayers: [],
              },
            ],
          });
        }

        return new Response("not found", { status: 404 });
      },
    });

    // Driver that launches the REAL #302 MCP server (`agents/mcp/src/index.ts`) over stdio,
    // drives it via JSON-RPC 2.0 tool calls, lets SessionSampler record wrath-session/1,
    // and closes stdin cleanly so SessionWriter flushes & compresses segments + manifest.json.
    const mcpRecorderDriver: EvalDriver = {
      id: "mcp-recorder",
      label: "Real MCP Recorder Driver",
      async run(ctx) {
        const proc = Bun.spawn([process.execPath, "run", ctx.mcpEntry], {
          env: {
            ...process.env,
            WRATHPLUS_AGENT_URL: ctx.url,
            WRATHPLUS_AGENT_TOKEN_FILE: tokenFile(ctx.token),
            WRATHPLUS_SCORECARD_SECONDS: "0",
            WRATHPLUS_MCP_LONG_POLL: "0",
            WRATHPLUS_MCP_STATE_DIR: ctx.mcpStateDir,
            WRATHPLUS_SESSION_DIR: ctx.sessionDir,
            WRATHPLUS_SESSION_FRESH: "1",
            WRATHPLUS_SESSION_INTERVAL_MS: "250",
            ...(ctx.contract ? { WOW_AGENT_CONTRACT: ctx.contract } : {}),
          },
          stdin: "pipe",
          stdout: "pipe",
          stderr: "pipe",
        });

        const reader = proc.stdout.getReader();
        const decoder = new TextDecoder();
        let buffer = "";
        const pending = new Map<number, (msg: Record<string, unknown>) => void>();
        const readLoop = (async () => {
          for (;;) {
            const { value, done } = await reader.read();
            if (done) break;
            buffer += decoder.decode(value, { stream: true });
            let nl: number;
            while ((nl = buffer.indexOf("\n")) >= 0) {
              const line = buffer.slice(0, nl).trim();
              buffer = buffer.slice(nl + 1);
              if (!line) continue;
              const msg = JSON.parse(line) as Record<string, unknown>;
              if (typeof msg.id === "number" && pending.has(msg.id)) {
                const resolve = pending.get(msg.id)!;
                pending.delete(msg.id);
                resolve(msg);
              }
            }
          }
        })();

        let nextId = 1;
        const send = (payload: Record<string, unknown>) => {
          proc.stdin.write(`${JSON.stringify(payload)}\n`);
        };
        const rpc = (method: string, params: Record<string, unknown> = {}) =>
          new Promise<Record<string, unknown>>((resolve, reject) => {
            const id = nextId++;
            const timer = setTimeout(() => {
              pending.delete(id);
              reject(new Error(`MCP RPC ${method} timed out`));
            }, 5_000);
            pending.set(id, (msg) => {
              clearTimeout(timer);
              resolve(msg);
            });
            send({ jsonrpc: "2.0", id, method, params });
          });

        try {
          const init = await rpc("initialize", {
            protocolVersion: "2024-11-05",
            capabilities: {},
            clientInfo: { name: "eval-integration-test", version: "1.0.0" },
          });
          expect(init.error).toBeUndefined();
          send({ jsonrpc: "2.0", method: "notifications/initialized" });

          const statusCall = await rpc("tools/call", { name: "client_status", arguments: {} });
          expect(statusCall.error).toBeUndefined();
          await Bun.sleep(320);

          const s1 = await rpc("tools/call", { name: "run_snippet", arguments: { code: "return 'ADVANCE_STAGE_1'" } });
          expect(s1.error).toBeUndefined();
          await Bun.sleep(320);

          const s2 = await rpc("tools/call", { name: "run_snippet", arguments: { code: "return 'ADVANCE_STAGE_2'" } });
          expect(s2.error).toBeUndefined();
          await Bun.sleep(350);

          proc.stdin.end();
          const exitCode = await proc.exited;
          await readLoop;
          expect(exitCode).toBe(0);
          // Return toolCalls=0 intentionally so runEval must pick up real recorded calls from scoreSessionDir.
          return { turns: 3, toolCalls: 0, costUsd: 0, tokens: null, endReason: "completed" };
        } finally {
          try {
            proc.stdin.end();
          } catch {
            // already closed
          }
          try {
            proc.kill("SIGKILL");
          } catch {
            // already exited
          }
        }
      },
    };

    try {
      const { run, score } = await runEval({
        home,
        driver: "mcp-recorder",
        model: "integration",
        drivers: { "mcp-recorder": mcpRecorderDriver },
        url: `http://127.0.0.1:${srv.port}`,
        token,
        pollMs: 60_000,
        log: () => {},
      });

      // Contract header flowed from runner -> MCP server -> client.
      expect(contractHeaders.has("wrathbench")).toBe(true);

      // Verify finalized wrath-session/1 artifacts written by #302 recorder.
      const sessionDir = join(home, "evals", run.id, "session");
      expect(existsSync(join(sessionDir, "session.json"))).toBe(true);
      expect(existsSync(join(sessionDir, "manifest.json"))).toBe(true);
      const sessionJson = JSON.parse(readFileSync(join(sessionDir, "session.json"), "utf8")) as {
        format: string;
        ended: number | null;
        character: { name: string | null; race: number | null; class: number | null } | null;
      };
      expect(sessionJson.format).toBe("wrath-session/1");
      expect(sessionJson.ended).not.toBeNull();
      expect(sessionJson.character?.name).toBe("Aldric");
      expect(sessionJson.character?.race).toBe(1);
      expect(sessionJson.character?.class).toBe(2);

      for (const stream of ["trace", "events", "calls"] as const) {
        const zstFiles = readdirSync(join(sessionDir, stream)).filter((f) => f.endsWith(".jsonl.zst"));
        expect(zstFiles.length).toBeGreaterThanOrEqual(1);
        for (const f of zstFiles) {
          const text = new TextDecoder().decode(Bun.zstdDecompressSync(readFileSync(join(sessionDir, stream, f))));
          expect(text).not.toContain(token);
        }
      }

      // Score the recorded session directly with standalone #303 scoreSessionDir.
      const standalone = scoreSessionDir(sessionDir);
      expect(standalone.toolCalls).toBe(3);
      expect(standalone.character).toEqual({ name: "Aldric", race: "1", class: "2" });
      expect(standalone.score.passed).toBe(true);
      expect(standalone.score.total).toBe(100);
      expect(standalone.score.coreQuestsDone).toBe(12);
      expect(standalone.score.metrics.reportTurnedIn).toBe(true);
      expect(standalone.score.metrics.reachedGoldshire).toBe(true);
      expect(standalone.score.metrics.xpGained).toBeGreaterThanOrEqual(7200);
      expect(standalone.score.metrics.moneyGained).toBe(4200);
      expect(standalone.score.metrics.deaths).toBe(0);

      // Verify runEval integrated the recorded session and persisted the scored run cleanly.
      expect(run.hasSession).toBe(true);
      expect(run.status).toBe("passed");
      expect(run.toolCalls).toBe(3);
      expect(score.passed).toBe(true);
      expect(score.total).toBe(100);
      const persisted = readEvalRun(home, run.id);
      expect(persisted?.run.hasSession).toBe(true);
      expect(persisted?.run.toolCalls).toBe(3);
      expect(persisted?.score?.total).toBe(100);
      expect(persisted?.score?.passed).toBe(true);
    } finally {
      srv.stop(true);
    }
  });

  test("console proxies live eval status, frame, stream, nearby, and activity only while running (without leaking token)", async () => {
    const home = makeTmp();
    const token = "eval-live-secret-tok-1234";
    const tokFile = join(home, "eval-tok");
    writeFileSync(tokFile, `${token}\n`, { mode: 0o600 });

    const client = Bun.serve({
      port: 0,
      fetch(req) {
        if (req.headers.get("authorization") !== `Bearer ${token}`) return new Response("unauthorized", { status: 401 });
        const u = new URL(req.url);
        if (u.pathname === "/status") {
          return Response.json({
            state: "InWorld",
            in_world: true,
            cinematic: false,
            player: { name: "Sonnetbase", level: 2, class: "PALADIN", class_name: "Paladin", health: 80, health_max: 100, power: 50, power_max: 90, dead: false, combat: false, zone: "Elwynn Forest", subzone: "Northshire Valley" },
            world: { map: 0, x: -8949, y: -132, z: 83, facing: 0, zone_id: 12, area_id: 9 },
          });
        }
        if (u.pathname === "/screenshot") {
          return new Response(new Uint8Array([0xff, 0xd8, 0xff, 0xd9]), {
            headers: { "Content-Type": "image/jpeg", "X-Agent-Frame": JSON.stringify({ width: 640, height: 360 }) },
          });
        }
        if (u.pathname === "/nearby") {
          return Response.json({
            me: { map: 0, x: -8949, y: -132, z: 83, facing: 0 },
            yards: 120,
            total: 1,
            truncated: false,
            objects: [{ guid: "0x99", kind: "unit", name: "Deputy Willem", level: 5, reaction: "friendly", dead: false, critter: false, npc: ["quest"], quest: "available", x: -8920, y: -120, z: 82 }],
          });
        }
        if (u.pathname === "/stream") {
          return new Response("--frame\r\nContent-Type: image/jpeg\r\n\r\n\xff\xd8\xff\xd9\r\n", {
            headers: { "Content-Type": "multipart/x-mixed-replace; boundary=frame" },
          });
        }
        return new Response("not found", { status: 404 });
      },
    });

    const runId = "northshire-goldshire-claude-sonnet-liveprobe";
    writeEvalRun(home, {
      id: runId,
      evalId: NORTHSHIRE_EVAL_ID,
      lane: "wrathplus",
      driver: "claude",
      model: "sonnet",
      contract: "wrathbench",
      autoplay: false,
      standard: true,
      status: "running",
      endReason: null,
      startedAt: new Date().toISOString(),
      endedAt: null,
      maxDurationMs: 5_400_000,
      character: { name: "Sonnetbase", race: "Human", class: "PALADIN" },
      agentId: null,
      turns: 2,
      toolCalls: 3,
      costUsd: 0,
      tokens: null,
      hasSession: false,
    });
    writeEvalClientLink(home, runId, { url: `http://127.0.0.1:${client.port}`, tokenFile: tokFile });
    appendEvalActivity(home, runId, { ts: Date.now(), kind: "planner", text: "Talking to Deputy Willem." });

    const dash = serveDashboard(0, { home });
    try {
      const base = `http://127.0.0.1:${dash.port}`;
      const liveRes = await fetch(`${base}/api/evals/${runId}/live`);
      expect(liveRes.status).toBe(200);
      const liveText = await liveRes.text();
      expect(liveText).not.toContain(token);
      const liveBody = JSON.parse(liveText) as { live: boolean; badge: string; status: { player: { name: string } }; activity: { text: string }[] };
      expect(liveBody.live).toBe(true);
      expect(liveBody.badge).toBe("world");
      expect(liveBody.status.player.name).toBe("Sonnetbase");
      expect(liveBody.activity[0]?.text).toBe("Talking to Deputy Willem.");

      const frameRes = await fetch(`${base}/api/evals/${runId}/frame?scale=0.5`);
      expect(frameRes.status).toBe(200);
      expect(frameRes.headers.get("content-type")).toBe("image/jpeg");

      const streamRes = await fetch(`${base}/api/evals/${runId}/stream?scale=0.5`);
      expect(streamRes.status).toBe(200);
      expect(streamRes.headers.get("content-type")).toContain("multipart/x-mixed-replace");
      await streamRes.body?.cancel();

      const nearRes = await fetch(`${base}/api/evals/${runId}/nearby?yards=120`);
      expect(nearRes.status).toBe(200);
      const nearBody = (await nearRes.json()) as { state: string; units: { name: string }[] };
      expect(nearBody.state).toBe("ok");
      expect(nearBody.units[0]?.name).toBe("Deputy Willem");

      // Once run completes, live frame/stream stop proxying (404) while activity remains readable.
      writeEvalRun(home, { ...readEvalRun(home, runId)!.run, status: "passed", endedAt: new Date().toISOString() });
      const afterFrame = await fetch(`${base}/api/evals/${runId}/frame?scale=0.5`);
      expect(afterFrame.status).toBe(404);
      const afterLive = (await (await fetch(`${base}/api/evals/${runId}/live`)).json()) as { live: boolean; activity: { text: string }[] };
      expect(afterLive.live).toBe(false);
      expect(afterLive.activity[0]?.text).toBe("Talking to Deputy Willem.");
    } finally {
      dash.stop(true);
      client.stop(true);
    }
  });

  test("already-open MJPEG stream terminates with downstream EOF and upstream abort on eval completion", async () => {
    const home = makeTmp();
    const token = "eval-stream-eof-tok";
    const tokFile = join(home, "stream-tok");
    writeFileSync(tokFile, `${token}\n`, { mode: 0o600 });

    let upstreamAborted = false;
    let markAborted!: () => void;
    const abortedPromise = new Promise<void>((resolve) => {
      markAborted = resolve;
    });
    const timers: ReturnType<typeof setInterval>[] = [];

    const client = Bun.serve({
      port: 0,
      fetch(req) {
        if (req.headers.get("authorization") !== `Bearer ${token}`) return new Response("unauthorized", { status: 401 });
        const u = new URL(req.url);
        if (u.pathname === "/stream") {
          const enc = new TextEncoder();
          const body = new ReadableStream<Uint8Array>({
            start(controller) {
              const sendChunk = () => {
                try {
                  controller.enqueue(enc.encode("--frame\r\nContent-Type: image/jpeg\r\n\r\n\xff\xd8\xff\xd9\r\n"));
                } catch {
                  // closed
                }
              };
              sendChunk();
              const t = setInterval(sendChunk, 30);
              timers.push(t);
              req.signal.addEventListener(
                "abort",
                () => {
                  clearInterval(t);
                  upstreamAborted = true;
                  markAborted();
                  try {
                    controller.close();
                  } catch {
                    // closed
                  }
                },
                { once: true },
              );
            },
            cancel() {
              upstreamAborted = true;
              markAborted();
            },
          });
          return new Response(body, { headers: { "Content-Type": "multipart/x-mixed-replace; boundary=frame" } });
        }
        return new Response("not found", { status: 404 });
      },
    });

    const runId = "northshire-goldshire-claude-sonnet-streameof";
    writeEvalRun(home, {
      id: runId,
      evalId: NORTHSHIRE_EVAL_ID,
      lane: "wrathplus",
      driver: "claude",
      model: "sonnet",
      contract: "wrathbench",
      autoplay: false,
      standard: true,
      status: "running",
      endReason: null,
      startedAt: new Date().toISOString(),
      endedAt: null,
      maxDurationMs: 5_400_000,
      character: { name: "Sonnetbase", race: "Human", class: "PALADIN" },
      agentId: null,
      turns: 1,
      toolCalls: 1,
      costUsd: 0,
      tokens: null,
      hasSession: false,
    });
    writeEvalClientLink(home, runId, { url: `http://127.0.0.1:${client.port}`, tokenFile: tokFile });

    const dash = serveDashboard(0, { home });
    try {
      const res = await fetch(`http://127.0.0.1:${dash.port}/api/evals/${runId}/stream?scale=0.5`);
      expect(res.status).toBe(200);
      const reader = res.body!.getReader();
      const first = await reader.read();
      expect(first.done).toBe(false);
      expect(first.value!.length).toBeGreaterThan(0);

      // Complete the eval while the MJPEG reader is still open; must observe clean EOF and upstream abort.
      writeEvalRun(home, { ...readEvalRun(home, runId)!.run, status: "passed", endedAt: new Date().toISOString() });

      const drain = (async () => {
        for (;;) {
          const { done } = await reader.read();
          if (done) return "eof";
        }
      })();
      const outcome = await Promise.race([drain, Bun.sleep(1500).then(() => "timeout")]);
      expect(outcome).toBe("eof");
      await Promise.race([abortedPromise, Bun.sleep(1000)]);
      expect(upstreamAborted).toBe(true);
    } finally {
      for (const t of timers) clearInterval(t);
      dash.stop(true);
      client.stop(true);
    }
  });

  test("retargeting a mutable attached agent id never redirects eval live proxy to another client", async () => {
    const home = makeTmp();
    const tokA = "eval-pinned-a-token";
    const tokB = "eval-other-b-token";
    const tokAFile = join(home, "tok-a");
    const tokBFile = join(home, "tok-b");
    writeFileSync(tokAFile, `${tokA}\n`, { mode: 0o600 });
    writeFileSync(tokBFile, `${tokB}\n`, { mode: 0o600 });

    let bRequests = 0;
    const clientA = Bun.serve({
      port: 0,
      fetch(req) {
        if (req.headers.get("authorization") !== `Bearer ${tokA}`) return new Response("unauthorized", { status: 401 });
        const u = new URL(req.url);
        if (u.pathname === "/status") {
          return Response.json({ state: "InWorld", in_world: true, player: { name: "CharA", level: 2, class: "PALADIN" }, world: { map: 0, x: -8949, y: -132, z: 83, facing: 0, zone_id: 12, area_id: 9 } });
        }
        if (u.pathname === "/screenshot") return new Response(new Uint8Array([0xff, 0xd8, 0xff, 0xd9]), { headers: { "Content-Type": "image/jpeg" } });
        if (u.pathname === "/nearby") return Response.json({ me: { map: 0, x: -8949, y: -132, z: 83, facing: 0 }, yards: 120, total: 0, truncated: false, objects: [] });
        return new Response("not found", { status: 404 });
      },
    });
    const clientB = Bun.serve({
      port: 0,
      fetch() {
        bRequests++;
        return Response.json({ state: "InWorld", in_world: true, player: { name: "CharB", level: 60, class: "WARRIOR" } });
      },
    });

    // Register attached id "retarget-eval" pointing at client B (simulating retargeting after eval started on A).
    mkdirSync(join(home, "agents"), { recursive: true });
    writeFileSync(
      join(home, "agents", "attached.json"),
      JSON.stringify([{ id: "retarget-eval", name: "Retargeted", url: `http://127.0.0.1:${clientB.port}`, tokenFile: tokBFile }]),
    );

    const runWithTok = "eval-pinned-with-tok";
    const runWithoutTok = "eval-pinned-registry-only";
    for (const id of [runWithTok, runWithoutTok]) {
      writeEvalRun(home, {
        id,
        evalId: NORTHSHIRE_EVAL_ID,
        lane: "wrathplus",
        driver: "claude",
        model: "sonnet",
        contract: "wrathbench",
        autoplay: false,
        standard: true,
        status: "running",
        endReason: null,
        startedAt: new Date().toISOString(),
        endedAt: null,
        maxDurationMs: 5_400_000,
        character: { name: "CharA", race: "Human", class: "PALADIN" },
        agentId: "retarget-eval",
        turns: 1,
        toolCalls: 1,
        costUsd: 0,
        tokens: null,
        hasSession: false,
      });
    }
    writeEvalClientLink(home, runWithTok, { url: `http://127.0.0.1:${clientA.port}`, tokenFile: tokAFile, agentId: "retarget-eval" });
    writeEvalClientLink(home, runWithoutTok, { url: `http://127.0.0.1:${clientA.port}`, tokenFile: null, agentId: "retarget-eval" });

    const dash = serveDashboard(0, { home });
    try {
      const base = `http://127.0.0.1:${dash.port}`;
      // Case 1: pinned tokenFile still resolves A, never B.
      const live1 = (await (await fetch(`${base}/api/evals/${runWithTok}/live`)).json()) as { live: boolean; status: { player: { name: string } } };
      expect(live1.live).toBe(true);
      expect(live1.status.player.name).toBe("CharA");
      expect((await fetch(`${base}/api/evals/${runWithTok}/frame`)).status).toBe(200);
      expect((await fetch(`${base}/api/evals/${runWithTok}/nearby`)).status).toBe(200);

      // Case 2: registry id retargeted to B without matching pinned URL fails closed (zero requests to B).
      const live2 = (await (await fetch(`${base}/api/evals/${runWithoutTok}/live`)).json()) as { live: boolean };
      expect(live2.live).toBe(false);
      expect((await fetch(`${base}/api/evals/${runWithoutTok}/frame`)).status).toBe(404);
      expect((await fetch(`${base}/api/evals/${runWithoutTok}/stream`)).status).toBe(404);
      const near2 = (await (await fetch(`${base}/api/evals/${runWithoutTok}/nearby`)).json()) as { state: string };
      expect(near2.state).toBe("offline");
      expect(bRequests).toBe(0);
    } finally {
      dash.stop(true);
      clientA.stop(true);
      clientB.stop(true);
    }
  });

  test("fresh character staging waits briefly for delayed zone_id and area_id after entering world", async () => {
    const home = makeTmp();
    const token = "eval-zonewait-tok";
    let created = false;
    let entered = false;
    let inWorldPolls = 0;
    let evSeq = 1;
    let queryPending = false;

    const srv = Bun.serve({
      port: 0,
      async fetch(req) {
        if (req.headers.get("authorization") !== `Bearer ${token}`) return new Response("unauthorized", { status: 401 });
        const u = new URL(req.url);
        if (u.pathname === "/status") {
          if (!entered) {
            return Response.json({ state: "CharSelect", in_world: false, ui_ready: true, cinematic: false, contract: { name: "wrathbench" }, player: null, world: null });
          }
          inWorldPolls++;
          const ready = inWorldPolls >= 3;
          return Response.json({
            state: "InWorld",
            in_world: true,
            ui_ready: true,
            cinematic: false,
            contract: { name: "wrathbench" },
            player: { name: "Freshzone", race: "Human", class: "PALADIN", class_name: "Paladin", level: 1, dead: false },
            world: { map: 0, x: -8949.95, y: -132.49, z: 83.53, facing: 0, zone_id: ready ? 12 : null, area_id: ready ? 9 : null },
          });
        }
        if (u.pathname === "/events") {
          const events = queryPending ? [{ seq: ++evSeq, event: "QUEST_QUERY_COMPLETE", args: [] }] : [];
          queryPending = false;
          return Response.json({ events, next: evSeq });
        }
        const code = await req.text();
        if (code.includes("Character.create")) {
          created = true;
          return Response.json({ ok: true, values: [{ ok: true }] });
        }
        if (code.includes("Character.list")) {
          return Response.json({ ok: true, values: [{ found: created }] });
        }
        if (code.includes("Character.enter")) {
          entered = true;
          return Response.json({ ok: true, values: [{ ok: true }] });
        }
        if (code.includes("if true and QueryQuestsCompleted")) queryPending = true;
        return Response.json({
          ok: true,
          values: [{ name: "Freshzone", race: "Human", class: "Paladin", level: 1, xp: 0, money: 0, dead: false, completed: [] }],
        });
      },
    });

    try {
      const { run } = await runEval({
        home,
        driver: "stub",
        model: "stub",
        url: `http://127.0.0.1:${srv.port}`,
        token,
        character: "Freshzone",
        fresh: true,
        log: () => {},
      });
      expect(inWorldPolls).toBeGreaterThanOrEqual(3);
      expect(run.standard).toBe(true);
      expect(run.character?.name).toBe("Freshzone");
    } finally {
      srv.stop(true);
    }
  });

  test("eval recording starts while running, auto-stops on eval completion, and serves/deletes clips afterward", async () => {
    const home = makeTmp();
    const dist = join(home, "dist");
    mkdirSync(dist, { recursive: true });
    writeFileSync(join(dist, "index.html"), "<html><head></head><body></body></html>");

    // Fake ffmpeg that copies stdin frames directly to the output path (last argv).
    const fakeFfmpeg = join(home, "fake-ffmpeg.sh");
    writeFileSync(fakeFfmpeg, '#!/bin/sh\nout=""\nfor a in "$@"; do out="$a"; done\ncat > "$out"\n');
    chmodSync(fakeFfmpeg, 0o755);

    const token = "eval-rec-secret-tok";
    const tokFile = join(home, "rec-tok");
    writeFileSync(tokFile, `${token}\n`, { mode: 0o600 });

    const timers: ReturnType<typeof setInterval>[] = [];
    const client = Bun.serve({
      port: 0,
      fetch(req) {
        if (req.headers.get("authorization") !== `Bearer ${token}`) return new Response("unauthorized", { status: 401 });
        const u = new URL(req.url);
        if (u.pathname === "/stream") {
          const enc = new TextEncoder();
          const jpeg = new Uint8Array([0xff, 0xd8, 0x01, 0x02, 0xff, 0xd9]);
          let frame = 0;
          const body = new ReadableStream<Uint8Array>({
            start(controller) {
              const push = () => {
                frame++;
                const hdr = enc.encode(
                  `--b\r\nContent-Type: image/jpeg\r\nContent-Length: ${jpeg.length}\r\nX-Agent-Frame: ${JSON.stringify({ frame, time: frame / 10, width: 64, height: 36 })}\r\n\r\n`,
                );
                const tail = enc.encode("\r\n");
                const buf = new Uint8Array(hdr.length + jpeg.length + tail.length);
                buf.set(hdr, 0);
                buf.set(jpeg, hdr.length);
                buf.set(tail, hdr.length + jpeg.length);
                try {
                  controller.enqueue(buf);
                } catch {
                  // closed
                }
              };
              push();
              const t = setInterval(push, 40);
              timers.push(t);
              req.signal.addEventListener("abort", () => { clearInterval(t); try { controller.close(); } catch {} }, { once: true });
            },
          });
          return new Response(body, { headers: { "Content-Type": "multipart/x-mixed-replace; boundary=b" } });
        }
        return new Response("not found", { status: 404 });
      },
    });

    // Intentionally > 64 chars to ensure long eval run IDs work cleanly without AGENT regex truncation.
    const runId = "northshire-goldshire-claude-opus-4-6-2026-12-05-090921-90d86e-longrunid";
    writeEvalRun(home, {
      id: runId,
      evalId: NORTHSHIRE_EVAL_ID,
      lane: "wrathplus",
      driver: "claude",
      model: "opus",
      contract: "wrathbench",
      autoplay: false,
      standard: true,
      status: "running",
      endReason: null,
      startedAt: new Date().toISOString(),
      endedAt: null,
      maxDurationMs: 5_400_000,
      character: { name: "Opusbase", race: "Human", class: "PALADIN" },
      agentId: null,
      turns: 5,
      toolCalls: 4,
      costUsd: 0,
      tokens: null,
      hasSession: false,
    });
    writeEvalClientLink(home, runId, { url: `http://127.0.0.1:${client.port}`, tokenFile: tokFile });

    const prevFfmpeg = process.env.WRATHPLUS_FFMPEG;
    process.env.WRATHPLUS_FFMPEG = fakeFfmpeg;
    const dash = serveDashboard(0, { home, dist });
    try {
      const base = `http://127.0.0.1:${dash.port}`;
      const html = await (await fetch(`${base}/`)).text();
      const consoleTok = /name="console-token" content="([^"]+)"/.exec(html)?.[1] ?? "";
      expect(consoleTok.length).toBeGreaterThan(10);

      // CSRF protection: missing token/origin is refused.
      const unauth = await fetch(`${base}/api/evals/${runId}/record`, { method: "POST", headers: { "Content-Type": "application/json" }, body: "{}" });
      expect(unauth.status).toBe(403);

      const authHeaders = { Origin: base, "X-Console-Token": consoleTok, "Content-Type": "application/json" };
      const started = await fetch(`${base}/api/evals/${runId}/record`, { method: "POST", headers: authHeaders, body: JSON.stringify({ seconds: 30 }) });
      expect(started.status).toBe(201);
      const { recording: clipName } = (await started.json()) as { recording: string };
      expect(clipName).toMatch(/\.mp4$/);

      await Bun.sleep(160);
      // Complete the eval while recording is active -> keepAlive must auto-stop and finalize the clip.
      writeEvalRun(home, { ...readEvalRun(home, runId)!.run, status: "passed", endedAt: new Date().toISOString() });

      let clips: Array<{ name: string; bytes: number }> = [];
      for (let i = 0; i < 30; i++) {
        const list = (await (await fetch(`${base}/api/evals/${runId}/recordings`)).json()) as {
          active: unknown;
          clips: Array<{ name: string; bytes: number }>;
        };
        if (!list.active && list.clips.length > 0) {
          clips = list.clips;
          break;
        }
        await Bun.sleep(50);
      }
      expect(clips.length).toBe(1);
      expect(clips[0]!.name).toBe(clipName);
      expect(clips[0]!.bytes).toBeGreaterThan(0);

      // Starting a new recording after eval completion is rejected (409).
      const after = await fetch(`${base}/api/evals/${runId}/record`, { method: "POST", headers: authHeaders, body: "{}" });
      expect(after.status).toBe(409);

      // Completed eval clip can still be played (with byte ranges), downloaded, and deleted; traversal rejected.
      const play = await fetch(`${base}/api/evals/${runId}/recordings/${clipName}`, { headers: { Range: "bytes=0-3" } });
      expect(play.status).toBe(206);
      expect(play.headers.get("content-type")).toBe("video/mp4");
      expect((await fetch(`${base}/api/evals/${runId}/recordings/..%2Frun.json`)).status).toBe(404);

      const del = await fetch(`${base}/api/evals/${runId}/recordings/${clipName}`, { method: "DELETE", headers: authHeaders, body: "{}" });
      expect(del.status).toBe(200);
      const afterDel = (await (await fetch(`${base}/api/evals/${runId}/recordings`)).json()) as { clips: unknown[] };
      expect(afterDel.clips).toEqual([]);
    } finally {
      if (prevFfmpeg === undefined) delete process.env.WRATHPLUS_FFMPEG;
      else process.env.WRATHPLUS_FFMPEG = prevFfmpeg;
      for (const t of timers) clearInterval(t);
      dash.stop(true);
      client.stop(true);
    }
  });
});
