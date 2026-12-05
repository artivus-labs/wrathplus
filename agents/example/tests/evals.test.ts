import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, test } from "bun:test";
import { NORTHSHIRE_EVAL_ID, readEvalRun } from "../../console/server/evals.ts";
import { serveDashboard } from "../src/dashboard.ts";
import { runEval } from "../src/evals/runner.ts";

const temps: string[] = [];
function makeTmp(): string {
  const dir = mkdtempSync(join(tmpdir(), "wp-eval-runner-test-"));
  temps.push(dir);
  return dir;
}

afterEach(() => {
  while (temps.length > 0) rmSync(temps.pop()!, { recursive: true, force: true });
});

describe("eval runner and console API", () => {
  test("stub driver runs E2E against contract-mode client, writes score, and serves /api/evals", async () => {
    const home = makeTmp();
    const token = "eval-test-token-42";
    let stubActed = false;

    const fakeClient = Bun.serve({
      port: 0,
      async fetch(req) {
        if (req.headers.get("Authorization") !== `Bearer ${token}`) return new Response("unauthorized", { status: 401 });
        if (req.headers.get("X-Agent-Contract") !== "wrathbench") return new Response("missing contract", { status: 409 });
        const url = new URL(req.url);
        if (url.pathname === "/status") {
          return Response.json({
            state: "InWorld",
            in_world: true,
            cinematic: false,
            contract: { name: "wrathbench" },
            player: { name: "Aldric", race: "Human", class: "PALADIN", class_name: "Paladin", level: stubActed ? 5 : 1, dead: false },
            world: stubActed
              ? { map: 0, x: -9465.0, y: 74.0, z: 56.8, facing: 0, zone_id: 12, area_id: 87 }
              : { map: 0, x: -8949.0, y: -132.0, z: 83.5, facing: 0, zone_id: 12, area_id: 9 },
          });
        }
        if (url.pathname === "/lua") {
          const code = await req.text();
          if (code.includes("GetQuestsCompleted")) {
            return Response.json({
              ok: true,
              values: [{
                name: "Aldric",
                race: "Human",
                class: "Paladin",
                level: stubActed ? 5 : 1,
                xp: stubActed ? 100 : 0,
                money: stubActed ? 120 : 0,
                dead: false,
                completed: stubActed ? [783, 7, 15, 21, 54] : [],
              }],
            });
          }
          stubActed = true;
          return Response.json({ ok: true, values: [{ ok: null, why: "off in contract mode (wrathbench)" }] });
        }
        return new Response("not found", { status: 404 });
      },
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
        fresh: true,
        pollMs: 250,
        log: () => {},
      });

      expect(run.status).toBe("passed");
      expect(run.contract).toBe("wrathbench");
      expect(score.passed).toBe(true);
      expect(score.metrics.reportTurnedIn).toBe(true);
      expect(score.metrics.reachedGoldshire).toBe(true);
      expect(score.coreQuestsDone).toBe(4); // 783, 7, 15, 21

      const onDisk = readEvalRun(home, run.id);
      expect(onDisk?.run.id).toBe(run.id);
      expect(onDisk?.score?.total).toBe(score.total);

      // Verify Console HTTP endpoints serve the list and detail.
      const listRes = await fetch(`${dash.url}api/evals`);
      expect(listRes.status).toBe(200);
      const list = (await listRes.json()) as { run: { id: string }; score: { total: number } }[];
      expect(list.length).toBe(1);
      expect(list[0]!.run.id).toBe(run.id);

      const oneRes = await fetch(`${dash.url}api/evals/${encodeURIComponent(run.id)}`);
      expect(oneRes.status).toBe(200);
      const one = (await oneRes.json()) as { run: { status: string }; score: { passed: boolean } };
      expect(one.run.status).toBe("passed");
      expect(one.score.passed).toBe(true);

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
        runEval({
          home,
          driver: "stub",
          model: "stub",
          url: `http://127.0.0.1:${fakeClient.port}`,
          token,
          log: () => {},
        }),
      ).rejects.toThrow("client contract mismatch");
    } finally {
      fakeClient.stop(true);
    }
  });
});
