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
import { createServer, snippetText } from "../src/tools.ts";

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
    const selfChar = { guid: "0x0000000000000042", name: "Aldric", race: "Human", class: "PALADIN" };
    now += 30_000;
    writer.observeSample({
      ts: now,
      character: selfChar,
      pos: { map: 0, x: -8902.6, y: -162.6, z: 82.0, o: 1.1 },
      state: { hp: 70, hpMax: 70, level: 2, xp: 40, xpMax: 900, zone: 12, area: 9 },
      sheet: { money: 25, quests: [[1, 7, 0]] },
      qdone: [783],
      chat: [["say", `hello ${secret}`]],
    });

    now += 5_000;
    writer.observeSample({
      ts: now,
      character: selfChar,
      state: { dead: true, ghost: false, hp: 0 },
    });
    now += 5_000;
    writer.observeSample({
      ts: now,
      character: selfChar,
      pos: { map: 0, x: -8910.0, y: -10.0, z: 85.0, o: 0 },
      state: { dead: true, ghost: true, hp: 1 },
    });
    now += 5_000;
    writer.observeSample({
      ts: now,
      character: selfChar,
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
      character: selfChar,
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
  test("waits for QUEST_QUERY_COMPLETE before establishing non-fresh baseline (delayed historical quests not counted)", async () => {
    const dir = makeTmp();
    let now = 1_796_000_400_000;
    const writer = new SessionWriter({ dir, now: () => now });

    // Tick 1: QueryQuestsCompleted() was just sent; cache is still empty [] and QUEST_QUERY_COMPLETE has NOT arrived.
    let completed: number[] = [];
    let evs: { seq: number; event: string; args: unknown[] }[] = [];
    const port: SamplePort = {
      status: async () => ({
        in_world: true,
        player: { name: "Aldric", race: "Human", class: "PALADIN", level: 5, health: 120, health_max: 120, power: 90, power_max: 90, dead: false, combat: false },
        world: { map: 0, x: -8949, y: -132, z: 83, facing: 0.5, zone_id: 12, area_id: 9 },
      }),
      lua: async () => ({
        ok: true,
        values: [{
          guid: "0x0000000000000099",
          name: "Aldric",
          race: "Human",
          class: "PALADIN",
          hp: 120,
          hpMax: 120,
          pw: 90,
          pwMax: 90,
          pwType: 0,
          level: 5,
          xp: 120,
          xpMax: 2800,
          money: 10,
          combat: false,
          mounted: false,
          taxi: false,
          dead: false,
          ghost: false,
          resting: false,
          quests: [[1, 15, 0]],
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

    // Tick 2: delayed QUEST_QUERY_COMPLETE arrives with historical quests [7, 783] -> baseline only, 0 new quests!
    now += 2_000;
    completed = [7, 783];
    evs = [{ seq: 2, event: "QUEST_QUERY_COMPLETE", args: [] }];
    expect(await sampler.tick()).toBe(true);

    // Tick 3: quest 15 actually turns in during this session, plus own say chat and a stranger's say chat.
    now += 3_000;
    completed = [7, 15, 783];
    evs = [
      { seq: 3, event: "QUEST_FINISHED", args: [] },
      { seq: 4, event: "CHAT_MSG_SAY", args: ["for the light", "Aldric"] },
      { seq: 5, event: "CHAT_MSG_SAY", args: ["other player text", "Stranger"] },
    ];
    expect(await sampler.tick()).toBe(true);

    writer.close(now + 1_000);

    const evFiles = readdirSync(join(dir, "events")).sort();
    const eventsRows = evFiles.flatMap((f) => readZstLines(join(dir, "events", f)));
    const questIds = eventsRows.filter((r) => r.kind === "quest").map((r) => r.id);
    expect(questIds).toEqual([15]); // historical 7 & 783 excluded, newly finished 15 recorded

    const traceFiles = readdirSync(join(dir, "trace")).sort();
    const traceRows = traceFiles.flatMap((f) => readZstLines(join(dir, "trace", f)));
    const chats = traceRows.flatMap((r) => ((r.data as { chat?: unknown[] } | undefined)?.chat ?? []));
    expect(chats).toEqual([["say", "for the light"]]);
  });

  test("handles truly empty quest history after QUEST_QUERY_COMPLETE and records subsequent turn-in", async () => {
    const dir = makeTmp();
    let now = 1_796_000_450_000;
    const writer = new SessionWriter({ dir, now: () => now });
    let completed: number[] = [];
    let evs: { seq: number; event: string; args: unknown[] }[] = [];
    const port: SamplePort = {
      status: async () => ({
        in_world: true,
        player: { name: "Newbie", race: "Human", class: "PALADIN", level: 1, health: 52, health_max: 52 },
        world: { map: 0, x: -8949, y: -132, z: 83, facing: 0, zone_id: 12, area_id: 9 },
      }),
      lua: async () => ({ ok: true, values: [{ guid: "0x100", name: "Newbie", completed: [...completed] }] }),
      events: async () => {
        const out = { events: evs, next: evs.length ? evs[evs.length - 1]!.seq : 1 };
        evs = [];
        return out;
      },
    };
    const sampler = new SessionSampler({ port, writer, now: () => now, freshCharacter: false });
    await sampler.tick(); // cache empty, no reply yet
    now += 2_000;
    evs = [{ seq: 2, event: "QUEST_QUERY_COMPLETE", args: [] }];
    await sampler.tick(); // truly empty history confirmed
    now += 2_000;
    completed = [783];
    await sampler.tick(); // new quest turned in
    writer.close(now + 500);

    const evFiles = readdirSync(join(dir, "events")).sort();
    const eventsRows = evFiles.flatMap((f) => readZstLines(join(dir, "events", f)));
    expect(eventsRows.filter((r) => r.kind === "quest").map((r) => r.id)).toEqual([783]);
  });

  test("drops mid-tick character switch between /status and /lua", async () => {
    const dir = makeTmp();
    const now = 1_796_000_460_000;
    const writer = new SessionWriter({ dir, now: () => now });
    const port: SamplePort = {
      status: async () => ({
        in_world: true,
        player: { name: "CharA", level: 60 },
        world: { map: 0, x: 1, y: 2, z: 3, facing: 0, zone_id: 12, area_id: 9 },
      }),
      lua: async () => ({ ok: true, values: [{ guid: "0x200", name: "CharB", level: 1 }] }),
      events: async () => ({ events: [], next: 1 }),
    };
    const sampler = new SessionSampler({ port, writer, now: () => now });
    expect(await sampler.tick()).toBe(false);
    expect(writer.session.character).toBeNull();
    writer.close(now + 100);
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
      lua: async () => ({ ok: true, values: [{ guid: "0x99", name: "Aldric", completed: [783] }] }),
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

describe("SessionWriter security, identity, resume, and result fidelity", () => {
  test("refuses character switch once bound to a character GUID (never mixes A and B)", () => {
    const dir = makeTmp();
    let now = 1_796_000_600_000;
    const writer = new SessionWriter({ dir, now: () => now });
    writer.observeSample({
      ts: now,
      character: { guid: "0x000000000000000A", name: "HighLevel", race: "Human", class: "WARRIOR" },
      pos: { map: 0, x: 0, y: 0, z: 0, o: 0 },
      state: { level: 60 },
    });
    now += 1_000;
    expect(() =>
      writer.observeSample({
        ts: now,
        character: { guid: "0x000000000000000B", name: "LowLevel", race: "Human", class: "PALADIN" },
        pos: { map: 0, x: 1, y: 1, z: 1, o: 0 },
        state: { level: 1 },
      }),
    ).toThrow("character switch refused");
    writer.close(now + 500);

    const session = JSON.parse(readFileSync(join(dir, "session.json"), "utf8")) as SessionFile;
    expect(session.character?.guid).toBe("0x000000000000000A");
    expect(session.character?.name).toBe("HighLevel");
    const evFiles = readdirSync(join(dir, "events")).sort();
    const eventsRows = evFiles.flatMap((f) => readZstLines(join(dir, "events", f)));
    expect(eventsRows.some((r) => r.kind === "level" && r.from === 60 && r.to === 1)).toBe(false);
  });

  test("scrubs foreign player names and guids in args, results, and rollover key.open while preserving own identity", () => {
    const dir = makeTmp();
    const win0 = Math.floor(1_796_000_700_000 / SEGMENT_MS) * SEGMENT_MS;
    let now = win0 + 10_000;
    const writer = new SessionWriter({ dir, now: () => now });
    writer.observeSample({
      ts: now,
      character: { guid: "0x0000000000000042", name: "Aldric", race: "Human", class: "PALADIN" },
      state: { level: 1 },
    });
    writer.notePlayers([{ guid: "0x0000000000000077", name: "Stranger" }]);

    // Call spans 5-min boundary so key.open also restates args.
    now = win0 + SEGMENT_MS - 500;
    const cid = writer.callStart("read_events", { note: "saw Stranger (guid 0x0000000000000077)", targetGuid: "0x0000000000000077", selfGuid: "0x0000000000000042", selfName: "Aldric" });

    now = win0 + SEGMENT_MS + 1_000;
    const chatJson = JSON.stringify({
      events: [
        { event: "CHAT_MSG_SAY", args: ["hi Aldric", "Stranger"], sender: "Stranger", senderGuid: "0x0000000000000077" },
        { event: "CHAT_MSG_SAY", args: ["hi back", "Aldric"], senderGuid: "0x0000000000000042" },
        { event: "CHAT_MSG_WHISPER", args: ["secret", "OtherGuy"], senderGuid: "99" },
      ],
    });
    writer.callEnd(cid, chatJson, false, 1500);
    writer.close(now + 100);

    const callFiles = readdirSync(join(dir, "calls")).sort();
    expect(callFiles.length).toBe(2);
    const allCallRows = callFiles.flatMap((f) => readZstLines(join(dir, "calls", f)));
    const serialized = JSON.stringify(allCallRows);
    expect(serialized).not.toContain("Stranger");
    expect(serialized).not.toContain("OtherGuy");
    expect(serialized).not.toContain("0x0000000000000077");
    expect(serialized).not.toContain('"senderGuid":"99"');
    // Own identity must be preserved!
    expect(serialized).toContain("Aldric");
    expect(serialized).toContain("0x0000000000000042");
  });

  test("redacts JSON-escaped secrets (quotes, backslashes, newlines) and short secrets before serialization", () => {
    const dir = makeTmp();
    let now = 1_796_000_800_000;
    const quoted = 'quoted"token';
    const slashed = "back\\slash\nline";
    const shortSec = "xyz";
    const writer = new SessionWriter({ dir, secrets: [quoted, slashed, shortSec], now: () => now });
    const cid = writer.callStart("run_snippet", { a: quoted, b: slashed, c: shortSec });
    now += 100;
    // Also test a pre-JSON-encoded secret embedded in result.text!
    writer.callEnd(cid, JSON.stringify({ a: quoted, b: slashed, c: shortSec }), false, 100);
    writer.close(now + 100);

    const callFiles = readdirSync(join(dir, "calls")).sort();
    const rows = callFiles.flatMap((f) => readZstLines(join(dir, "calls", f)));
    const callRow = rows.find((r) => r.kind === "call") as { args: { a: string; b: string; c: string } };
    const resRow = rows.find((r) => r.kind === "result") as { text: string };
    expect(callRow.args.a).toBe("[REDACTED]");
    expect(callRow.args.b).toBe("[REDACTED]");
    expect(callRow.args.c).toBe("[REDACTED]");
    expect(resRow.text).not.toContain(quoted);
    expect(resRow.text).not.toContain('quoted\\"token');
    expect(resRow.text).not.toContain(slashed);
    expect(resRow.text).not.toContain("back\\\\slash\\nline");
    expect(resRow.text).not.toContain(shortSec);
  });

  test("preserves compatible session metadata on resume and refuses incompatible id reuse", () => {
    const dir = makeTmp();
    let now = 1_796_000_900_000;
    const w1 = new SessionWriter({ dir, token: "tok-alpha", world: "WrathBench", now: () => now });
    w1.observeSample({
      ts: now,
      character: { guid: "0x42", name: "Aldric", race: "Human", class: "PALADIN" },
      state: { level: 1 },
    });
    w1.close(now + 5_000);

    // Different token/id on same directory must be refused!
    expect(() => new SessionWriter({ dir, token: "tok-different", now: () => now + 10_000 })).toThrow("cannot reuse session directory");

    // Compatible resume with same token preserves original `started`, `id`, and `character`, updates `opened`.
    now += 20_000;
    const w2 = new SessionWriter({ dir, token: "tok-alpha", world: "WrathBench", now: () => now });
    expect(w2.session.started).toBe(1_796_000_900_000);
    expect(w2.session.opened).toBe(1_796_000_920_000);
    expect(w2.session.character?.guid).toBe("0x42");
    expect(w2.session.ended).toBeNull();
    // Resumed writer still enforces bound character GUID!
    expect(() =>
      w2.observeSample({ ts: now + 1_000, character: { guid: "0x99", name: "Other" }, state: { level: 1 } }),
    ).toThrow("character switch refused");
    const manifest = w2.close(now + 2_000);
    expect(manifest.segments.length).toBeGreaterThanOrEqual(2);
  });

  test("preserves full result.text above 65,536 chars without silent truncation", () => {
    const dir = makeTmp();
    let now = 1_796_001_000_000;
    const writer = new SessionWriter({ dir, now: () => now });
    const big = "A".repeat(70_000);
    const cid = writer.callStart("run_snippet", { code: "return big" });
    now += 50;
    writer.callEnd(cid, big, false, 50);
    writer.close(now + 50);

    const callFiles = readdirSync(join(dir, "calls")).sort();
    const rows = callFiles.flatMap((f) => readZstLines(join(dir, "calls", f)));
    const resRow = rows.find((r) => r.kind === "result") as { text: string };
    expect(resRow.text.length).toBe(70_000);
    expect(resRow.text).toBe(big);
  });

  test("scrubs args-first pretty-printed CHAT_MSG_WHISPER and pre-identity calls (fail-closed)", () => {
    const dir = makeTmp();
    let now = 1_796_001_100_000;
    // No observeSample yet (pre-identity): both RemoteWhisperer and labelled senderGuid must be scrubbed!
    const writer = new SessionWriter({ dir, now: () => now });
    const preId = writer.callStart("read_events", { names: ["CHAT_MSG_"] });
    const prettyArgsFirst = JSON.stringify(
      {
        events: [
          {
            args: ["hi there", "RemoteWhisperer"],
            event: "CHAT_MSG_WHISPER",
            senderGuid: "0x0000000000000077",
            seq: 1,
          },
        ],
      },
      null,
      2,
    );
    now += 25;
    writer.callEnd(preId, prettyArgsFirst, false, 25);

    // Also test after own identity is bound, with unknown remote whisperer never seen nearby.
    now += 100;
    writer.observeSample({
      ts: now,
      character: { guid: "0x0000000000000042", name: "Aldric", race: "Human", class: "PALADIN" },
      state: { level: 1 },
    });
    const postId = writer.callStart("read_events", { since: 1 });
    const postPretty = JSON.stringify(
      {
        events: [
          { args: ["psst", "SecondWhisperer"], event: "CHAT_MSG_WHISPER", seq: 2 },
          { args: ["hello", "Aldric"], event: "CHAT_MSG_SAY", seq: 3 },
        ],
      },
      null,
      2,
    );
    now += 25;
    writer.callEnd(postId, postPretty, false, 25);
    writer.close(now + 100);

    const callFiles = readdirSync(join(dir, "calls")).sort();
    const serialized = JSON.stringify(callFiles.flatMap((f) => readZstLines(join(dir, "calls", f))));
    expect(serialized).not.toContain("RemoteWhisperer");
    expect(serialized).not.toContain("SecondWhisperer");
    expect(serialized).not.toContain("0x0000000000000077");
    expect(serialized).toContain("Aldric");
  });

  test("scrubs foreign chat senders across real snippetText framing (console tail, multi-return, console JSON)", () => {
    const dir = makeTmp();
    let now = 1_796_001_150_000;
    const writer = new SessionWriter({ dir, now: () => now });
    writer.observeSample({
      ts: now,
      character: { guid: "0x0000000000000042", name: "Aldric", race: "Human", class: "PALADIN" },
      state: { level: 1 },
    });

    // 1. Returned object + trailing `--- console ---` section.
    const c1 = writer.callStart("run_snippet", { code: "return evs" });
    now += 10;
    const r1 = snippetText(
      {
        ok: true,
        values: [{ events: [{ args: ["hi", "WhisperConsole"], event: "CHAT_MSG_WHISPER", seq: 1 }] }],
        output: ["done"],
      },
      1,
    );
    writer.callEnd(c1, r1.text, !r1.ok, 1);

    // 2. Multiple comma-separated return values (`=> {...}, 1`).
    const c2 = writer.callStart("run_snippet", { code: "return evs, 1" });
    now += 10;
    const r2 = snippetText(
      {
        ok: true,
        values: [{ events: [{ args: ["yo", "WhisperMulti"], event: "CHAT_MSG_WHISPER", seq: 2 }] }, 1],
        output: [],
      },
      1,
    );
    writer.callEnd(c2, r2.text, !r2.ok, 1);

    // 3. JSON printed inside console output (`[log] {...}`).
    const c3 = writer.callStart("run_snippet", { code: "print(json)" });
    now += 10;
    const r3 = snippetText(
      {
        ok: true,
        values: [],
        output: [
          `[log] ${JSON.stringify({ events: [{ args: ["hey", "WhisperLogged"], event: "CHAT_MSG_WHISPER", seq: 3 }] })}`,
          `[log] ${JSON.stringify({ events: [{ args: ["self", "Aldric"], event: "CHAT_MSG_SAY", seq: 4 }] })}`,
        ],
      },
      1,
    );
    writer.callEnd(c3, r3.text, !r3.ok, 1);
    writer.close(now + 10);

    const callFiles = readdirSync(join(dir, "calls")).sort();
    const serialized = JSON.stringify(callFiles.flatMap((f) => readZstLines(join(dir, "calls", f))));
    expect(serialized).not.toContain("WhisperConsole");
    expect(serialized).not.toContain("WhisperMulti");
    expect(serialized).not.toContain("WhisperLogged");
    expect(serialized).toContain("Aldric");
  });

  test("rejects failed-Lua fallback after character binding so cross-character level drops cannot leak", async () => {
    const dir = makeTmp();
    let now = 1_796_001_200_000;
    const writer = new SessionWriter({ dir, now: () => now });
    let switched = false;
    const port: SamplePort = {
      status: async () =>
        switched
          ? { in_world: true, player: { name: "Second", level: 1 }, world: { map: 0, x: 1, y: 1, z: 1, zone_id: 12, area_id: 9 } }
          : { in_world: true, player: { name: "First", level: 60 }, world: { map: 0, x: 0, y: 0, z: 0, zone_id: 12, area_id: 9 } },
      lua: async () =>
        switched
          ? { ok: false, error: "not in world" }
          : { ok: true, values: [{ guid: "0x0000000000000001", name: "First", level: 60, completed: [] }] },
      events: async () => ({ events: [], next: 1 }),
    };
    const sampler = new SessionSampler({ port, writer, now: () => now });
    expect(await sampler.tick()).toBe(true);
    switched = true;
    now += 1_000;
    expect(await sampler.tick()).toBe(false);
    // Direct writer call without character guid after binding must also throw.
    expect(() => writer.observeSample({ ts: now + 500, character: null, state: { level: 1 } })).toThrow("character identity required");
    writer.close(now + 1_000);

    const session = JSON.parse(readFileSync(join(dir, "session.json"), "utf8")) as SessionFile;
    expect(session.character?.name).toBe("First");
    const evFiles = readdirSync(join(dir, "events")).sort();
    const eventsRows = evFiles.flatMap((f) => readZstLines(join(dir, "events", f)));
    expect(eventsRows.some((r) => r.kind === "level" && r.from === 60 && r.to === 1)).toBe(false);
  });

  test("resume checks normalized world compatibility including absence", () => {
    const dirNamed = makeTmp();
    const dirDefault = makeTmp();
    const now = 1_796_001_300_000;

    new SessionWriter({ dir: dirNamed, token: "same-tok", world: "realm-A", now: () => now }).close(now + 100);
    // Named -> omitted must fail; named -> same name succeeds.
    expect(() => new SessionWriter({ dir: dirNamed, token: "same-tok", now: () => now + 200 })).toThrow("existing world");
    new SessionWriter({ dir: dirNamed, token: "same-tok", world: "realm-A", now: () => now + 200 }).close(now + 300);

    new SessionWriter({ dir: dirDefault, token: "same-tok", now: () => now }).close(now + 100);
    // Omitted -> named must fail; omitted -> omitted succeeds.
    expect(() => new SessionWriter({ dir: dirDefault, token: "same-tok", world: "realm-A", now: () => now + 200 })).toThrow("existing world");
    new SessionWriter({ dir: dirDefault, token: "same-tok", now: () => now + 200 }).close(now + 300);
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
