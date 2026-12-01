// Synthetic harness logs, shaped like the real ones (field names, line formats, folder layout) but
// with invented text: no agent's own log lines are copied here.

import { appendFileSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Sample } from "../../../mcp/src/scorecard.ts";

export const temp = (prefix: string) => mkdtempSync(join(tmpdir(), `wp-logs-${prefix}-`));
export const iso = (ms: number) => new Date(ms).toISOString();
export const jsonl = (path: string, rows: unknown[]) => appendFileSync(path, rows.map((r) => `${JSON.stringify(r)}\n`).join(""));

/** The example harness's notes folder: `sessions/<stamp>-<id>.jsonl` records. */
export function exampleNotes(): { notes: string; record: (file: string, session: string, at: number, kind: string, text: string) => void } {
  const notes = temp("example");
  mkdirSync(join(notes, "sessions"), { recursive: true });
  return {
    notes,
    record: (file, session, at, kind, text) => jsonl(join(notes, "sessions", file), [{ at: iso(at), session, kind, text }]),
  };
}

/** One scorecard sample (agents/mcp/src/scorecard.ts `Sample`), with what a test varies. */
export function sample(at: number, over: Partial<Sample> = {}): Sample {
  return {
    at, client_time: at / 1000, name: "Testa", realm: "Test Realm", level: 5, xp: 0, xp_max: 1000, money: 0,
    dead: false, combat: false, idle: false, zone: "Elwynn Forest", subzone: "Northshire",
    gear: { average: 5, items: 10, empty: 7, uncached: 0 }, professions: {}, spells: 10, quests: {},
    deaths: 0, tampered: [], ui_reloaded: false, ...over,
  };
}

/** A judge folder with one character's samples. */
export function judgeWith(samples: Sample[], character = "Test_Realm-Testa"): string {
  const judge = temp("judge");
  mkdirSync(join(judge, "characters", character), { recursive: true });
  jsonl(join(judge, "characters", character, "samples.jsonl"), samples);
  return judge;
}

/** An OMP state folder: `launcher.log`, `usage.jsonl`, `work/notes/`. */
export function ompState(): { state: string; log: (at: number, body: string) => void; raw: (line: string) => void; call: (at: number, session: string, cost: number, kind?: string) => void } {
  const state = temp("omp");
  mkdirSync(join(state, "work", "notes"), { recursive: true });
  writeFileSync(join(state, "launcher.log"), "");
  return {
    state,
    log: (at, body) => appendFileSync(join(state, "launcher.log"), `${iso(at)} ${body}\n`),
    raw: (line) => appendFileSync(join(state, "launcher.log"), `${line}\n`),
    call: (at, session, cost, kind = "assistant") =>
      jsonl(join(state, "usage.jsonl"), [{ ts: iso(at), kind, session, model: "anthropic/test-model-1", input: 1, output: 2, cacheRead: 3, cacheWrite: 4, cost }]),
  };
}
