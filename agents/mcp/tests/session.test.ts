// Unit tests for the `wrath-session/1` writer and client sampler (`src/session/`).

import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, test } from "bun:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { AgentClient } from "../src/client.ts";
import type { SamplePort } from "../src/scorecard.ts";
import {
  classIdOf,
  clampCallArgs,
  raceIdOf,
  SEGMENT_MS,
  SESSION_FORMAT,
  SessionSampler,
  SessionWriter,
  type LiveFile,
  type ManifestFile,
  type SessionFile,
} from "../src/session/index.ts";
import { createServer } from "../src/tools.ts";

const temps: string[] = [];
function makeTmp(): string {
  const dir = mkdtempSync(join(tmpdir(), "wrathplus-session-test-"));
  temps.push(dir);
  return dir;
}

afterEach(() => {
  while (temps.length > 0) rmSync(temps.pop()!, { recursive: true, force: true });
});

function readZstLines(path: string): Record<string, unknown>[] {
  const raw = Bun.zstdDecompressSync(readFileSync(path));
  return new TextDecoder()
    .decode(raw)
    .trim()
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line) as Record<string, unknown>);
}

describe("wrath-session/1 helpers", () => {
  test("maps WoW 3.3.5a race and class tokens to numeric ids", () => {
    expect(raceIdOf("Human")).toBe(1);
    expect(raceIdOf("Night Elf")).toBe(4);
    expect(raceIdOf("Scourge")).toBe(5);
    expect(raceIdOf("Undead")).toBe(5);
    expect(raceIdOf(7)).toBe(7);
    expect(raceIdOf("unknown")).toBeNull();

    expect(classIdOf("PALADIN")).toBe(2);
    expect(classIdOf("Death Knight")).toBe(6);
    expect(classIdOf("Druid")).toBe(11);
    expect(classIdOf(8)).toBe(8);
    expect(classIdOf("bard")).toBeNull();
  });

  test("clamps oversized call args strings per spec", () => {
    const huge = "x".repeat(40_000);
    const out = clampCallArgs({ code: huge }) as { code: string };
    expect(out.code.length).toBeLessThan(33_000);
    expect(out.code).toContain("…[cut, ");
  });
});

describe("SessionWriter", () => {
  test("writes valid session.json, live.json, zstd segments, and manifest.json across rollover", () => {
    const dir = makeTmp();
    const baseTs = 1_796_000_100_000; // aligned start inside a 5-min window
    const win0 = Math.floor(baseTs / SEGMENT_MS) * SEGMENT_MS;
    let now = win0 + 10_000;
    const secret = "super-secret-bearer-token-999";

    const writer = new SessionWriter({
      dir,
      token: secret,
      world: "WrathBench",
      stack: { version: "wrathplus-0.1.0", commit: "45804cd91" },
      now: () => now,
    });

    // Initial observation in Northshire Valley.
    writer.observeSample({
      ts: now,
      character: { guid: "0x0000000000000042", name: "Aldric", race: "Human", class: "PALADIN" },
      pos: { map: 0, x: -8949.9, y: -132.5, z: 83.5, o: 0.2 },
      state: {
        hp: 52,
        hpMax: 52,
        pw: 60,
        pwMax: 60,
        pwType: 0,
        level: 1,
        xp: 0,
        xpMax: 400,
        zone: 12,
        area: 9,
      },
      sheet: { money: 0, quests: [[1, 783, 0]] },
      stream: { connected: true, events: 1, seq: 1 },
    });

    // Advance within window: move, complete quest 783, level up, death + release + resurrect.
    now += 30_000;
    writer.observeSample({
      ts: now,
      pos: { map: 0, x: -8902.6, y: -162.6, z: 82.0, o: 1.1 },
      state: { hp: 70, hpMax: 70, level: 2, xp: 40, xpMax: 900, zone: 12, area: 9 },
      sheet: { money: 25, quests: [[1, 7, 0]] },
      qdone: [783],
      chat: [["say", `hello ${secret}`]],
    });

    now += 5_000;
    writer.observeSample({
      ts: now,
      state: { dead: true, ghost: false, hp: 0 },
    });
    now += 5_000;
    writer.observeSample({
      ts: now,
      pos: { map: 0, x: -8910.0, y: -10.0, z: 85.0, o: 0 },
      state: { dead: true, ghost: true, hp: 1 },
    });
    now += 5_000;
    writer.observeSample({
      ts: now,
      state: { dead: false, ghost: false, hp: 70 },
    });

    // Tool call that starts in window 0 and finishes in window 1 (must restate in window 1 key!).
    now = win0 + SEGMENT_MS - 1_000;
    const callId = writer.callStart("run_snippet", { code: `return "${secret}"` });

    // Cross into window 1.
    now = win0 + SEGMENT_MS + 5_000;
    writer.callEnd(callId, `ok (6000ms) ${secret}`, false, 6000);
    writer.observeSample({
      ts: now,
      pos: { map: 0, x: -9465.5, y: 74.0, z: 56.8, o: 3.1 }, // >100 yd jump -> jump: 1
      state: { area: 87, zone: 12 },
      qdone: [54],
    });

    const manifest = writer.close(now + 1_000);

    // Verify session.json
    const session = JSON.parse(readFileSync(join(dir, "session.json"), "utf8")) as SessionFile;
    expect(session.format).toBe(SESSION_FORMAT);
    expect(session.id).toMatch(/^[0-9a-f]{16}$/);
    expect(session.character).toEqual({ guid: "0x0000000000000042", name: "Aldric", race: 1, class: 2 });
    expect(session.ended).toBe(now + 1_000);
    expect(session.world).toBe("WrathBench");

    // Verify live.json
    const live = JSON.parse(readFileSync(join(dir, "live.json"), "utf8")) as LiveFile;
    expect(live.level).toBe(2);
    expect(live.area).toBe(87);
    expect(live.flags).toEqual([]);

    // Verify manifest.json hashes and compressed files only (no leftover plain .jsonl)
    const onDiskManifest = JSON.parse(readFileSync(join(dir, "manifest.json"), "utf8")) as ManifestFile;
    expect(onDiskManifest).toEqual(manifest);
    expect(manifest.segments.length).toBe(6); // 2 windows x 3 streams
    for (const seg of manifest.segments) {
      expect(seg.file.endsWith(".jsonl.zst")).toBe(true);
      const full = join(dir, seg.stream, seg.file);
      expect(existsSync(full)).toBe(true);
      const buf = readFileSync(full);
      expect(buf.length).toBe(seg.bytes);
      expect(createHash("sha256").update(buf).digest("hex")).toBe(seg.sha256);
      // Secret must never appear anywhere in decompressed bytes.
      const text = new TextDecoder().decode(Bun.zstdDecompressSync(buf));
      expect(text).not.toContain(secret);
    }

    // Verify rollover segment 2 in calls/ opens with key restating the in-flight call before result.
    const callSegs = readdirSync(join(dir, "calls")).sort();
    expect(callSegs.length).toBe(2);
    const callRowsWin1 = readZstLines(join(dir, "calls", callSegs[1]!));
    expect(callRowsWin1[0]?.kind).toBe("key");
    expect((callRowsWin1[0]?.open as { id: number }[]).map((c) => c.id)).toEqual([callId]);
    expect(callRowsWin1[1]?.kind).toBe("result");
    expect(callRowsWin1[1]?.id).toBe(callId);

    // Verify jump marker in trace window 1.
    const traceSegs = readdirSync(join(dir, "trace")).sort();
    const traceRowsWin1 = readZstLines(join(dir, "trace", traceSegs[1]!));
    expect(traceRowsWin1[0]?.kind).toBe("key");
    expect(traceRowsWin1[1]?.kind).toBe("pos");
    expect(traceRowsWin1[1]?.data).toEqual({ jump: 1 });

    // Verify events stream recorded level, death, release, resurrect, area, and both quests.
    const evSegs = readdirSync(join(dir, "events")).sort();
    const allEvents = evSegs.flatMap((f) => readZstLines(join(dir, "events", f)));
    expect(allEvents.some((e) => e.kind === "level" && e.from === 1 && e.to === 2)).toBe(true);
    expect(allEvents.some((e) => e.kind === "death")).toBe(true);
    expect(allEvents.some((e) => e.kind === "release")).toBe(true);
    expect(allEvents.some((e) => e.kind === "resurrect")).toBe(true);
    expect(allEvents.some((e) => e.kind === "quest" && e.id === 783)).toBe(true);
    expect(allEvents.some((e) => e.kind === "quest" && e.id === 54)).toBe(true);
  });
});

describe("SessionSampler", () => {
  test("samples client state and records only newly completed quests", async () => {
    const dir = makeTmp();
    let now = 1_796_000_400_000;
    const writer = new SessionWriter({ dir, now: () => now });

    let completed = [783]; // already done before session started
    let evs: { seq: number; event: string; args: unknown[] }[] = [];
    const port: SamplePort = {
      status: async () => ({
        in_world: true,
        player: { name: "Aldric", race: "Human", class: "PALADIN", level: 1, health: 52, health_max: 52, power: 60, power_max: 60, dead: false, combat: false },
        world: { map: 0, x: -8949, y: -132, z: 83, facing: 0.5, zone_id: 12, area_id: 9 },
      }),
      lua: async () => ({
        ok: true,
        values: [{
          guid: "0x0000000000000099",
          name: "Aldric",
          race: "Human",
          class: "PALADIN",
          hp: 52,
          hpMax: 52,
          pw: 60,
          pwMax: 60,
          pwType: 0,
          level: 1,
          xp: 120,
          xpMax: 400,
          money: 10,
          combat: false,
          mounted: false,
          taxi: false,
          dead: false,
          ghost: false,
          resting: false,
          quests: [[1, 7, 0]],
          completed: [...completed],
          target: null,
        }],
      }),
      events: async () => {
        const out = { events: evs, next: evs.length ? evs[evs.length - 1]!.seq : 1 };
        evs = [];
        return out;
      },
    };

    const sampler = new SessionSampler({ port, writer, now: () => now, freshCharacter: false });
    expect(await sampler.tick()).toBe(true);

    // Tick 2: quest 7 turns in, plus own say chat and another player's say chat (ignored).
    now += 3_000;
    completed = [783, 7];
    evs = [
      { seq: 2, event: "QUEST_FINISHED", args: [] },
      { seq: 3, event: "CHAT_MSG_SAY", args: ["for the light", "Aldric"] },
      { seq: 4, event: "CHAT_MSG_SAY", args: ["other player text", "Stranger"] },
    ];
    expect(await sampler.tick()).toBe(true);

    writer.close(now + 1_000);

    const evFiles = readdirSync(join(dir, "events")).sort();
    const eventsRows = evFiles.flatMap((f) => readZstLines(join(dir, "events", f)));
    const questIds = eventsRows.filter((r) => r.kind === "quest").map((r) => r.id);
    expect(questIds).toEqual([7]); // baseline 783 excluded, newly finished 7 recorded

    const traceFiles = readdirSync(join(dir, "trace")).sort();
    const traceRows = traceFiles.flatMap((f) => readZstLines(join(dir, "trace", f)));
    const chats = traceRows.flatMap((r) => ((r.data as { chat?: unknown[] } | undefined)?.chat ?? []));
    expect(chats).toEqual([["say", "for the light"]]);
  });

  test("freshCharacter mode credits quests completed even before first tick", async () => {
    const dir = makeTmp();
    const now = 1_796_000_500_000;
    const writer = new SessionWriter({ dir, now: () => now });
    const port: SamplePort = {
      status: async () => ({
        in_world: true,
        player: { name: "Aldric", race: "Human", class: "PALADIN", level: 1, health: 52, health_max: 52 },
        world: { map: 0, x: -8949, y: -132, z: 83, facing: 0, zone_id: 12, area_id: 9 },
      }),
      lua: async () => ({ ok: true, values: [{ guid: "0x99", completed: [783] }] }),
      events: async () => ({ events: [], next: 1 }),
    };
    const sampler = new SessionSampler({ port, writer, now: () => now, freshCharacter: true });
    await sampler.tick();
    writer.close(now + 500);

    const evFiles = readdirSync(join(dir, "events")).sort();
    const eventsRows = evFiles.flatMap((f) => readZstLines(join(dir, "events", f)));
    expect(eventsRows.filter((r) => r.kind === "quest").map((r) => r.id)).toEqual([783]);
  });
});

describe("MCP server integration with SessionWriter", () => {
  test("records tool calls and results into calls stream", async () => {
    const dir = makeTmp();
    const token = "test-session-token-abc";
    const srv = Bun.serve({
      port: 0,
      fetch: () => Response.json({ state: "InWorld", in_world: true, cinematic: false, time: 1, player: null }),
    });
    const writer = new SessionWriter({ dir, token });
    try {
      const client = new AgentClient(`http://127.0.0.1:${srv.port}`, token);
      const server = createServer(client, { session: writer });
      const mcpClient = new Client({ name: "test", version: "0.0.1" });
      const [c2s, s2c] = InMemoryTransport.createLinkedPair();
      await Promise.all([server.connect(s2c), mcpClient.connect(c2s)]);

      const res = await mcpClient.callTool({ name: "client_status", arguments: {} });
      expect(res.isError).toBeFalsy();
      await mcpClient.close();
      await server.close();
    } finally {
      srv.stop(true);
    }
    writer.close();

    const callFiles = readdirSync(join(dir, "calls")).sort();
    expect(callFiles.length).toBe(1);
    const rows = readZstLines(join(dir, "calls", callFiles[0]!));
    expect(rows.map((r) => r.kind)).toEqual(["key", "call", "result"]);
    expect(rows[1]?.tool).toBe("client_status");
    expect(rows[2]?.error).toBe(false);
  });
});
