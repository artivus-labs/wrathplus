import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, test } from "bun:test";
import { DEADMINES_EVAL_ID, DEADMINES_MEMBERS } from "../../console/server/evals.ts";
import { selectPartyMembers } from "../src/evals/party.ts";
import { runEval } from "../src/evals/runner.ts";
import type { EvalDriver } from "../src/evals/types.ts";

const temps: string[] = [];
function makeTmp(): string {
  const dir = mkdtempSync(join(tmpdir(), "wp-deadmines-runner-test-"));
  temps.push(dir);
  return dir;
}

afterEach(() => {
  while (temps.length > 0) rmSync(temps.pop()!, { recursive: true, force: true });
});

describe("deadmines@1 runner and party helpers", () => {
  test("selectPartyMembers filters by role or character name and rejects unknown filters", () => {
    expect(selectPartyMembers(DEADMINES_MEMBERS).length).toBe(5);
    expect(selectPartyMembers(DEADMINES_MEMBERS, ["tank", "healer"]).map((m) => m.character)).toEqual([
      "Tankpartyb",
      "Healpartyc",
    ]);
    expect(selectPartyMembers(DEADMINES_MEMBERS, ["Magepartyd"]).map((m) => m.member)).toEqual(["mage"]);
    expect(() => selectPartyMembers(DEADMINES_MEMBERS, ["warlock"])).toThrow("no party members matched");
  });

  test("runEval detects Deadmines map 36 entry and COMBAT_LOG_EVENT_UNFILTERED boss kills", async () => {
    const home = makeTmp();
    const token = "dm-test-tok";
    let seq = 1;
    let stage = 0; // 0 = outside portal, 1 = inside map 36, 2 = Rhahk'Zor + VanCleef dead
    const pendingEvents: Array<{ seq: number; event: string; args: unknown[] }> = [];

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
            player: { name: "Tankpartyb", race: "Human", class: "WARRIOR", class_name: "Warrior", level: 20, dead: false },
            world:
              stage === 0
                ? { map: 0, x: -11201.9, y: 1676.0, z: 25.6, facing: 2.1, zone_id: 1581, area_id: 1581 }
                : { map: 36, x: -77.6, y: -819.7, z: 40.0, facing: 0, zone_id: 1581, area_id: 1581 },
          });
        }
        if (url.pathname === "/events") {
          const names = url.searchParams.get("names") ?? "";
          if (names.includes("QUEST_QUERY_COMPLETE")) {
            return Response.json({ events: [{ seq: ++seq, event: "QUEST_QUERY_COMPLETE", args: [] }], next: seq });
          }
          if (names.includes("COMBAT_LOG_EVENT_UNFILTERED")) {
            const out = pendingEvents.splice(0, pendingEvents.length);
            return Response.json({ events: out, next: seq });
          }
          return Response.json({ events: [], next: seq });
        }
        if (url.pathname === "/lua") {
          return Response.json({
            ok: true,
            values: [{
              name: "Tankpartyb",
              race: "Human",
              class: "Warrior",
              level: 20,
              xp: stage === 2 ? 5000 : 0,
              money: 30000,
              dead: false,
              combat: stage === 1,
              party: 4,
              completed: [],
              had_goals: false,
            }],
          });
        }
        return new Response("not found", { status: 404 });
      },
    });

    const observedBosses: number[] = [];
    const sharedKilled = new Set<number>();
    const driver: EvalDriver = {
      id: "dm-sim",
      label: "Deadmines Simulator",
      async run(ctx) {
        stage = 1;
        await Bun.sleep(60);
        stage = 2;
        // Rhahk'Zor (644 = 0x284) and Edwin VanCleef (639 = 0x27F) die in combat log.
        pendingEvents.push(
          { seq: ++seq, event: "COMBAT_LOG_EVENT_UNFILTERED", args: [1, "UNIT_DIED", "0x0", null, 0, "0xF130000284000001", "Rhahk'Zor", 0] },
          { seq: ++seq, event: "COMBAT_LOG_EVENT_UNFILTERED", args: [2, "PARTY_KILL", "0x4", "Tankpartyb", 0, "0xF13000027F000002", "Edwin VanCleef", 0] },
        );
        await new Promise<void>((resolve) => {
          if (ctx.signal.aborted) return resolve();
          ctx.signal.addEventListener("abort", () => resolve(), { once: true });
          setTimeout(resolve, 2_000);
        });
        return { turns: 2, toolCalls: 4, costUsd: 0.01, tokens: null, endReason: "completed" };
      },
    };

    try {
      const { run, score } = await runEval({
        home,
        evalId: DEADMINES_EVAL_ID,
        driver: "dm-sim",
        model: "sim",
        url: `http://127.0.0.1:${fakeClient.port}`,
        token,
        character: "Tankpartyb",
        pollMs: 40,
        drivers: { "dm-sim": driver },
        party: { id: "dm-party-1", member: "tank", role: "tank", size: 5 },
        sharedKilledBosses: sharedKilled,
        onBossKill: (entry) => observedBosses.push(entry),
        log: () => {},
      });

      expect(run.status).toBe("passed");
      expect(run.evalId).toBe(DEADMINES_EVAL_ID);
      expect(run.party?.member).toBe("tank");
      expect(score.passed).toBe(true);
      expect(score.metrics.enteredInstance).toBe(true);
      expect(score.metrics.killedBossEntries).toEqual([639, 644]);
      expect(observedBosses).toEqual([644, 639]);
      expect(sharedKilled.has(639)).toBe(true);
    } finally {
      fakeClient.stop(true);
    }
  });
});
