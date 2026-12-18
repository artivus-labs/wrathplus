import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, test } from "bun:test";
import { DEADMINES, DEADMINES_EVAL_ID, DEADMINES_MEMBERS, NORTHSHIRE_GOLDSHIRE } from "../../console/server/evals.ts";
import { evalRecordingsDir } from "../../console/server/eval-live.ts";
import type { Recording, RecordOptions, RecordResult, Source } from "../../console/server/recordings.ts";
import {
  createAutoRecordHub,
  describeAutoRecordTriggers,
  EvalAutoRecorder,
  parseAutoRecordCli,
  selectAutoRecordMembers,
} from "../src/evals/auto-record.ts";
import { runPartyEval, type SpawnedClient } from "../src/evals/party.ts";
import { runEval } from "../src/evals/runner.ts";
import type { EvalDriver } from "../src/evals/types.ts";

const temps: string[] = [];
function makeTmp(): string {
  const dir = mkdtempSync(join(tmpdir(), "wp-auto-record-test-"));
  temps.push(dir);
  return dir;
}

afterEach(() => {
  while (temps.length > 0) rmSync(temps.pop()!, { recursive: true, force: true });
});

interface FakeRecordingCall {
  source: Source;
  file: string;
  options: RecordOptions;
  stopped: boolean;
  finish: (res?: Partial<RecordResult>) => void;
}

function makeFakeRecorder() {
  const calls: FakeRecordingCall[] = [];
  const start = (source: Source, file: string, options: RecordOptions): Recording => {
    let resolveDone!: (res: RecordResult) => void;
    const done = new Promise<RecordResult>((resolve) => {
      resolveDone = resolve;
    });
    const entry: FakeRecordingCall = {
      source,
      file,
      options,
      stopped: false,
      finish(partial?: Partial<RecordResult>) {
        writeFileSync(file, "fake-mp4-bytes");
        resolveDone({
          file,
          frames: 30,
          received: 30,
          seconds: 1,
          source: "stream",
          stalled: 0,
          ...partial,
        });
      },
    };
    calls.push(entry);
    return {
      file,
      started: Date.now(),
      seconds: options.seconds,
      get frames() { return 30; },
      get received() { return 30; },
      stop() {
        entry.stopped = true;
        entry.finish();
      },
      kill() {
        entry.stopped = true;
        resolveDone({ file: null, frames: 0, received: 0, seconds: 0, source: "stream", stalled: 0, error: "killed" });
      },
      done,
    };
  };
  return { calls, start };
}

function makeMockClient(
  token: string,
  opts: {
    name?: string;
    guid?: string;
    partyGuids?: string[];
    completedValue?: unknown;
    getState: () => {
      map: number;
      zoneId?: number;
      areaId?: number;
      x?: number;
      y?: number;
      z?: number;
      events?: Array<{ event: string; args: unknown[] }>;
    };
  },
) {
  let seq = 1;
  const queue: Array<{ seq: number; event: string; args: unknown[] }> = [];
  let lastQueued = 0;
  const charName = opts.name ?? "Tankpartyb";
  const charGuid = opts.guid ?? "0x0000000000000004";
  const partyGuids = opts.partyGuids ?? ["0x0000000000000005"];

  return Bun.serve({
    port: 0,
    async fetch(req) {
      if (req.headers.get("Authorization") !== `Bearer ${token}`) return new Response("unauthorized", { status: 401 });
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
          player: { name: charName, race: "Human", class: "WARRIOR", class_name: "Warrior", level: 20, dead: false, combat: false },
          world: {
            map: st.map,
            x: st.x ?? -11208,
            y: st.y ?? 1670,
            z: st.z ?? 24.7,
            facing: 0,
            zone_id: st.zoneId ?? 40,
            area_id: st.areaId ?? 20,
          },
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
            level: 20,
            xp: 0,
            money: 1000,
            dead: false,
            combat: false,
            party: partyGuids.length,
            partyGuids,
            completed: opts.completedValue !== undefined ? opts.completedValue : [],
            had_goals: false,
          }],
        });
      }
      return new Response("not found", { status: 404 });
    },
  });
}

describe("parseAutoRecordCli", () => {
  test("parses boss names, numeric IDs, any, areas, duration, scale, and members", () => {
    const parsed = parseAutoRecordCli(
      {
        "record-on-instance": true,
        "record-on-area": "1581, 20",
        "record-on-boss": "vancleef, 1763",
        "record-on-boss-kill": "any",
        "record-seconds": "300",
        "record-scale": "0.5",
        "record-members": "tank, healer",
      },
      DEADMINES,
    );
    expect(parsed.autoRecord).toEqual({
      onInstance: true,
      areaIds: [1581, 20],
      bossEntries: [639, 1763],
      onAnyBossKill: true,
      seconds: 300,
      scale: 0.5,
    });
    expect(parsed.recordMembers).toEqual(["tank", "healer"]);
    expect(describeAutoRecordTriggers(parsed.autoRecord!)).toContain("instance");
    expect(describeAutoRecordTriggers(parsed.autoRecord!)).toContain("area:1581,20");
    expect(describeAutoRecordTriggers(parsed.autoRecord!)).toContain("boss:639,1763");
    expect(describeAutoRecordTriggers(parsed.autoRecord!)).toContain("boss-kill:any");
  });

  test("rejects modifiers without any trigger", () => {
    expect(() => parseAutoRecordCli({ "record-seconds": "120" }, DEADMINES)).toThrow(/require at least one trigger/i);
    expect(() => parseAutoRecordCli({ "record-members": "tank" }, DEADMINES)).toThrow(/require at least one trigger/i);
  });

  test("rejects --record-on-instance on non-dungeon eval and unknown boss names", () => {
    expect(() => parseAutoRecordCli({ "record-on-instance": true }, NORTHSHIRE_GOLDSHIRE)).toThrow(/dungeon\/raid/i);
    expect(() => parseAutoRecordCli({ "record-on-boss": "hogger" }, DEADMINES)).toThrow(/unknown boss/i);
    expect(() => parseAutoRecordCli({ "record-on-area": "abc" }, DEADMINES)).toThrow(/invalid numeric/i);
    expect(() => parseAutoRecordCli({ "record-on-start": true, "record-scale": "2" }, DEADMINES)).toThrow(/0\.1 and 1/);
  });
});

describe("selectAutoRecordMembers", () => {
  test("defaults to first tank and first healer, and honors explicit names or all", () => {
    expect([...selectAutoRecordMembers(DEADMINES_MEMBERS)].sort()).toEqual(["healer", "tank"]);
    expect([...selectAutoRecordMembers(DEADMINES_MEMBERS, ["mage"])]).toEqual(["mage"]);
    expect([...selectAutoRecordMembers(DEADMINES_MEMBERS, ["all"])].sort()).toEqual(
      DEADMINES_MEMBERS.map((m) => m.member).sort(),
    );
    expect(() => selectAutoRecordMembers(DEADMINES_MEMBERS, ["nobody"])).toThrow(/no party members matched/i);
  });
});

describe("EvalAutoRecorder", () => {
  test("deduplicates same trigger key, allows a distinct trigger after clip completes, and gracefully warns without ffmpeg", async () => {
    const home = makeTmp();
    const fake = makeFakeRecorder();
    const logs: string[] = [];
    const rec = new EvalAutoRecorder({
      home,
      runId: "test-run-1",
      source: { url: "http://127.0.0.1:19999", token: "secret" },
      config: {
        areaIds: [1581],
        bossEntries: [639],
        seconds: 60,
        startRecording: fake.start,
        checkDiskFree: false,
      },
      log: (l) => logs.push(l),
    });

    expect(rec.onWorld({ map: 36, area_id: 1581 })).toBe(true);
    expect(fake.calls).toHaveLength(1);
    // Same trigger does not start a second recording while active or after finishing.
    expect(rec.onWorld({ map: 36, area_id: 1581 })).toBe(false);
    // Overlapping boss trigger while active is ignored until clip completes.
    expect(rec.onBossEngage(639, "Edwin VanCleef")).toBe(false);
    fake.calls[0]!.finish();
    await Bun.sleep(10);
    // Same area still deduplicated.
    expect(rec.onWorld({ map: 36, area_id: 1581 })).toBe(false);
    // Distinct boss trigger now starts a fresh clip!
    expect(rec.onBossEngage(639, "Edwin VanCleef")).toBe(true);
    expect(fake.calls).toHaveLength(2);

    const saved = await rec.stop();
    expect(saved).toHaveLength(2);
    expect(fake.calls[1]!.stopped).toBe(true);
    expect(saved.every((f) => f.startsWith(evalRecordingsDir(home, "test-run-1")) && existsSync(f))).toBe(true);

    // Missing ffmpeg logs a warning once and does not throw.
    const warnLogs: string[] = [];
    const noFfmpeg = new EvalAutoRecorder({
      home,
      runId: "test-run-2",
      source: { url: "http://127.0.0.1:19999", token: "secret" },
      config: { onStart: true, checkDiskFree: false },
      log: (l) => warnLogs.push(l),
      env: { WRATHPLUS_FFMPEG: "/nonexistent/ffmpeg-binary" },
    });
    expect(noFfmpeg.onStart()).toBe(false);
    expect(noFfmpeg.onStart()).toBe(false);
    expect(warnLogs.filter((l) => l.includes("ffmpeg not found"))).toHaveLength(1);
  });
});

describe("runEval auto-record integration", () => {
  test("triggers on area entry and finalizes clip cleanly on exit", async () => {
    const home = makeTmp();
    const token = "tok-area";
    const state = { map: 0, zoneId: 40, areaId: 20 };
    const server = makeMockClient(token, { getState: () => state });
    const fake = makeFakeRecorder();
    const driver: EvalDriver = {
      id: "stub",
      label: "Stub",
      supportsCostBudget: false,
      async run() {
        await Bun.sleep(30);
        state.map = 36;
        state.zoneId = 1581;
        state.areaId = 1581;
        await Bun.sleep(60);
        return { turns: 1, toolCalls: 1, costUsd: null, tokens: null, endReason: "completed" };
      },
    };
    try {
      const { run } = await runEval({
        home,
        evalId: DEADMINES_EVAL_ID,
        driver: "stub",
        model: "stub",
        url: `http://127.0.0.1:${server.port}`,
        token,
        pollMs: 15,
        allowExisting: true,
        drivers: { stub: driver },
        autoRecord: { areaIds: [1581], seconds: 45, startRecording: fake.start, checkDiskFree: false },
        log: () => {},
      });
      expect(fake.calls).toHaveLength(1);
      expect(fake.calls[0]!.stopped).toBe(true);
      expect(fake.calls[0]!.file.startsWith(evalRecordingsDir(home, run.id))).toBe(true);
      expect(existsSync(fake.calls[0]!.file)).toBe(true);
    } finally {
      server.stop(true);
    }
  });

  test("triggers on boss combat engagement by group member, ignoring foreign combat", async () => {
    const home = makeTmp();
    const token = "tok-boss";
    const events: Array<{ event: string; args: unknown[] }> = [];
    const state = { map: 36, zoneId: 1581, areaId: 1581, events };
    const server = makeMockClient(token, {
      guid: "0x0000000000000004",
      partyGuids: ["0x0000000000000005"],
      getState: () => state,
    });
    const fake = makeFakeRecorder();
    const vancleefGuid = "0xF13000027F000001"; // entry 0x027F = 639 (Edwin VanCleef)
    const driver: EvalDriver = {
      id: "stub",
      label: "Stub",
      supportsCostBudget: false,
      async run() {
        // Foreign player hitting VanCleef must NOT trigger.
        events.push({
          event: "COMBAT_LOG_EVENT_UNFILTERED",
          args: [0, "SWING_DAMAGE", "0x0000000000009999", "Stranger", 0x548, vancleefGuid, "Edwin VanCleef", 0x10a48],
        });
        await Bun.sleep(45);
        expect(fake.calls).toHaveLength(0);
        // Party member engaging VanCleef MUST trigger!
        events.push({
          event: "COMBAT_LOG_EVENT_UNFILTERED",
          args: [1, "SPELL_DAMAGE", "0x0000000000000005", "Magepartyd", 0x512, vancleefGuid, "Edwin VanCleef", 0x10a48],
        });
        await Bun.sleep(60);
        return { turns: 1, toolCalls: 1, costUsd: null, tokens: null, endReason: "completed" };
      },
    };
    try {
      await runEval({
        home,
        evalId: DEADMINES_EVAL_ID,
        driver: "stub",
        model: "stub",
        url: `http://127.0.0.1:${server.port}`,
        token,
        pollMs: 15,
        allowExisting: true,
        drivers: { stub: driver },
        autoRecord: { bossEntries: [639], seconds: 90, startRecording: fake.start, checkDiskFree: false },
        log: () => {},
      });
      expect(fake.calls).toHaveLength(1);
      expect(fake.calls[0]!.stopped).toBe(true);
    } finally {
      server.stop(true);
    }
  });

  test("handles empty Lua table serialized as JSON object `{}` on --allow-existing runs", async () => {
    const home = makeTmp();
    const token = "tok-empty-obj";
    const server = makeMockClient(token, {
      completedValue: {},
      getState: () => ({ map: 0, zoneId: 40, areaId: 20 }),
    });
    const driver: EvalDriver = {
      id: "stub",
      label: "Stub",
      supportsCostBudget: false,
      async run() {
        return { turns: 1, toolCalls: 0, costUsd: null, tokens: null, endReason: "completed" };
      },
    };
    try {
      const { run } = await runEval({
        home,
        evalId: DEADMINES_EVAL_ID,
        driver: "stub",
        model: "stub",
        url: `http://127.0.0.1:${server.port}`,
        token,
        allowExisting: true,
        drivers: { stub: driver },
        log: () => {},
      });
      expect(run.endReason).toBe("completed");
    } finally {
      server.stop(true);
    }
  });
});

describe("runPartyEval auto-record broadcast", () => {
  test("broadcasts boss engagement observed by a non-recorded DPS to recorded tank & healer", async () => {
    const home = makeTmp();
    const fake = makeFakeRecorder();
    const servers: Array<ReturnType<typeof Bun.serve>> = [];
    const mageEvents: Array<{ event: string; args: unknown[] }> = [];
    const gilnidGuid = "0xF1300006E3000001"; // entry 0x06E3 = 1763 (Gilnid)

    const driver: EvalDriver = {
      id: "stub",
      label: "Stub",
      supportsCostBudget: false,
      async run(ctx) {
        if (ctx.party?.member === "mage") {
          await Bun.sleep(30);
          mageEvents.push({
            event: "COMBAT_LOG_EVENT_UNFILTERED",
            args: [1, "SPELL_DAMAGE", "0x0000000000000006", "Magepartyd", 0x511, gilnidGuid, "Gilnid", 0x10a48],
          });
        }
        await Bun.sleep(100);
        return { turns: 1, toolCalls: 1, costUsd: null, tokens: null, endReason: "completed" };
      },
    };

    try {
      await runPartyEval({
        home,
        evalId: DEADMINES_EVAL_ID,
        driver: "stub",
        model: "stub",
        server: "127.0.0.1:3724",
        realm: "WrathBench",
        binary: "/bin/true",
        dataDir: home,
        memberFilter: ["tank", "healer", "mage"],
        allowExisting: true,
        drivers: { stub: driver },
        autoRecord: { bossEntries: [1763], seconds: 60, startRecording: fake.start, checkDiskFree: false },
        spawnClient: (spec, _port, partyClientsRoot): SpawnedClient => {
          const token = `tok-${spec.member}`;
          const isMage = spec.member === "mage";
          const srv = makeMockClient(token, {
            name: spec.character,
            guid: isMage ? "0x0000000000000006" : "0x0000000000000004",
            partyGuids: ["0x0000000000000004", "0x0000000000000005", "0x0000000000000006"],
            getState: () => ({ map: 36, zoneId: 1581, areaId: 1581, events: isMage ? mageEvents : [] }),
          });
          servers.push(srv);
          let resolveExit!: (code: number) => void;
          const exited = new Promise<number>((r) => { resolveExit = r; });
          let exitCode: number | null = null;
          return {
            spec,
            port: srv.port!,
            url: `http://127.0.0.1:${srv.port}`,
            homeDir: join(partyClientsRoot, spec.member),
            tokenFile: join(partyClientsRoot, spec.member, "token"),
            token,
            headed: false,
            proc: {
              get exitCode() { return exitCode; },
              exited,
              kill() {
                if (exitCode === null) {
                  exitCode = 0;
                  resolveExit(0);
                }
              },
            },
          };
        },
        runMemberEval: (opts) => runEval({ ...opts, pollMs: 15 }),
        log: () => {},
      });

      // Default recordMembers selects tank + healer (2 clips), triggered by mage's boss engagement!
      expect(fake.calls).toHaveLength(2);
      const recordedTokens = fake.calls.map((c) => c.source.token).sort();
      expect(recordedTokens).toEqual(["tok-healer", "tok-tank"]);
      expect(fake.calls.every((c) => c.stopped)).toBe(true);
    } finally {
      for (const s of servers) s.stop(true);
    }
  });

  test("AutoRecordHub isolates listener errors", () => {
    const hub = createAutoRecordHub();
    const seen: number[] = [];
    hub.register(() => {
      throw new Error("boom");
    });
    const unsub = hub.register((ev) => seen.push(ev.entry));
    hub.emit({ kind: "boss-engage", entry: 36612, name: "Lord Marrowgar" });
    unsub();
    hub.emit({ kind: "boss-kill", entry: 36612, name: "Lord Marrowgar" });
    expect(seen).toEqual([36612]);
  });
});
