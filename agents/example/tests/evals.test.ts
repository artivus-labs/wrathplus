import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, test } from "bun:test";
import { NORTHSHIRE_EVAL_ID, readEvalRun } from "../../console/server/evals.ts";
import { serveDashboard } from "../src/dashboard.ts";
import { canonicalClientUrl, clientLockOf, markRunning, runningOf } from "../src/manager.ts";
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
});
