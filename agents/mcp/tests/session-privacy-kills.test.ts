import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, test } from "bun:test";
import { SessionSampler, SessionWriter } from "../src/session/index.ts";
import type { SamplePort } from "../src/scorecard.ts";

const temps: string[] = [];
function makeTmp(): string {
  const dir = mkdtempSync(join(tmpdir(), "wp-session-privacy-kills-"));
  temps.push(dir);
  return dir;
}

afterEach(() => {
  while (temps.length > 0) rmSync(temps.pop()!, { recursive: true, force: true });
});

function readEventsTextAndRows(dir: string): { raw: string; rows: Record<string, unknown>[] } {
  const evDir = join(dir, "events");
  const files = readdirSync(evDir).filter((f) => f.endsWith(".jsonl.zst")).sort();
  let raw = "";
  for (const f of files) {
    raw += new TextDecoder().decode(Bun.zstdDecompressSync(readFileSync(join(evDir, f))));
  }
  const rows = raw
    .split("\n")
    .filter((l) => l.trim().length > 0)
    .map((l) => JSON.parse(l) as Record<string, unknown>);
  return { raw, rows };
}

describe("session foreign-player privacy gate for group snapshots and kills", () => {
  test("scrubs unrelated human party member GUIDs from group keys, normal kills, and shared shutdown flushes while preserving kill credit", async () => {
    const tmp = makeTmp();
    const sessionDir = join(tmp, "session");
    const partyEventsFile = join(tmp, "party-kills.jsonl");
    const selfGuid = "0x0000000000000004";
    const ownSiblingGuid = "0x0000000000000005";
    const foreignHumanGuid = "0x0000000000000999";
    const petGuid = "0xF140000001000001";

    let now = 1_796_200_000_000;
    const writer = new SessionWriter({
      dir: sessionDir,
      ownGuids: [ownSiblingGuid],
      now: () => now,
    });
    writer.notePlayers([{ guid: foreignHumanGuid, name: "HumanStranger" }]);

    let tickNum = 0;
    const port: SamplePort = {
      status: async () => ({
        in_world: true,
        player: { name: "Tankpartyb", race: "Human", class: "WARRIOR", level: 20, health: 809, health_max: 809, power: 0, power_max: 100, dead: false, combat: true },
        world: { map: 36, x: -77.6, y: -819.7, z: 40.0, facing: 0, zone_id: 1581, area_id: 1581 },
      }),
      events: async () => {
        tickNum++;
        if (tickNum === 1) {
          return {
            next: 10,
            events: [
              // Foreign human party member lands Rhahk'Zor kill (group affiliation 0x02)
              { seq: 8, event: "COMBAT_LOG_EVENT_UNFILTERED", args: [1, "PARTY_KILL", foreignHumanGuid, "HumanStranger", 0x02, "0xF130000284000001", "Rhahk'Zor", 0] },
              // Pet lands Sneed kill
              { seq: 9, event: "COMBAT_LOG_EVENT_UNFILTERED", args: [2, "PARTY_KILL", petGuid, "WolfPet", 0x01, "0xF130000283000001", "Sneed", 0] },
            ],
          };
        }
        return { next: 10, events: [] };
      },
      lua: async () => ({
        ok: true,
        values: [{
          guid: selfGuid,
          name: "Tankpartyb",
          race: "Human",
          class: "WARRIOR",
          hp: 809,
          hpMax: 809,
          pw: 0,
          pwMax: 100,
          pwType: 1,
          level: 20,
          xp: 1000,
          xpMax: 20800,
          money: 30000,
          combat: true,
          mounted: false,
          taxi: false,
          dead: false,
          ghost: false,
          resting: false,
          quests: [],
          completed: [],
          nearbyPlayers: [{ guid: foreignHumanGuid, name: "HumanStranger" }],
          // Party includes own sibling + unrelated human; pet is separated into petGuids.
          partyGuids: [ownSiblingGuid, foreignHumanGuid],
          petGuids: [petGuid],
        }],
      }),
    };

    const sampler = new SessionSampler({
      port,
      writer,
      partyEventsFile,
      now: () => now,
    });

    await sampler.tick();
    // Write a shared kill by the unrelated human into partyEventsFile right before shutdown flush.
    now += 5_000;
    writeFileSync(
      partyEventsFile,
      `${JSON.stringify({
        ts: now,
        killerGuid: foreignHumanGuid,
        victimGuid: "0xF13000027F000001",
        entry: 639,
        member: true,
      })}\n`,
    );

    // Also test direct recordKills with foreign killer GUID.
    writer.recordKills([
      {
        ts: now + 100,
        killerGuid: foreignHumanGuid,
        victimGuid: "0xF130000286000001",
        entry: 646,
        self: false,
        member: true,
      },
    ]);

    await sampler.stop({ finalSample: false });
    writer.close(now + 200);

    const { raw, rows } = readEventsTextAndRows(sessionDir);

    // Zero raw foreign player GUIDs or names anywhere in the finalized events stream!
    expect(raw).not.toContain(foreignHumanGuid);
    expect(raw).not.toContain("999");
    expect(raw).not.toContain("HumanStranger");

    // Check group snapshot in keyframe: only self + ownSibling in members, foreign=1, count=3 (pet NOT counted).
    const keyRow = rows.find((r) => r.kind === "key");
    const group = (keyRow?.state as { group?: { members: string[]; foreign: number; count: number } })?.group;
    expect(group).toBeDefined();
    expect(group!.members).toEqual([selfGuid, ownSiblingGuid]);
    expect(group!.members).not.toContain(petGuid);
    expect(group!.foreign).toBe(1);
    expect(group!.count).toBe(3);

    // Normal kill, direct recordKills, and shared shutdown flush all retain member=true + entry while scrubbing foreign killerGuid.
    const kills = rows.filter((r) => r.kind === "kill");
    expect(kills.map((k) => k.entry).sort((a, b) => Number(a) - Number(b))).toEqual([639, 643, 644, 646]);
    for (const entry of [639, 644, 646]) {
      const k = kills.find((row) => row.entry === entry)!;
      expect(k.member).toBe(true);
      expect(k.self).toBe(false);
      expect(k.killerGuid).toBe("");
    }
    // Pet kill (non-player GUID) still credited and preserved.
    const petKill = kills.find((row) => row.entry === 643)!;
    expect(petKill.member).toBe(true);
    expect(petKill.killerGuid).toBe(petGuid);
  });
});
