// The Rules tab's reading: rules grouped by lineage, revisions and drops with their reasons, every
// keep along a chain, and what each rule cost, all from the shared rule code (the reflection's own
// cost and line). Invented rules and samples only.

import { expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { costFromSamples, type RuleRecord, ruleLine, sharedRule } from "../../../mcp/src/rules.ts";
import { HarnessLogs } from "../harness.ts";
import { modulesBeside } from "../paths.ts";
import { rulesOf, storeGroups } from "../rules.ts";
import { MAX_GAP_MS } from "../scores.ts";
import { exampleNotes, iso, jsonl, ompState, sample, temp } from "./fixtures.ts";

const HOUR = 3_600_000;
/** A cost with its hours to the minute, as compared here. */
const r2 = (c: { hours: number } | null | undefined) => (c ? { ...c, hours: Math.round(c.hours * 60) / 60 } : c);
const T0 = Date.UTC(2026, 0, 10, 12);
// Samples every 30 s from an hour before T0 to five hours after: 100 XP an hour, a death at T0+3h.
const samples = Array.from({ length: 6 * 120 + 1 }, (_, i) => {
  const at = T0 - HOUR + i * 30_000;
  return sample(at, { xp: Math.round(((at - T0 + HOUR) / HOUR) * 100), deaths: at === T0 + 3 * HOUR ? 1 : 0 });
});

const records: RuleRecord[] = [
  { id: 1, rule: "Keep off the north road", why: "two deaths there", set_at: iso(T0), keeps: [{ at: iso(T0 + HOUR), because: "the road still kills" }], dropped: { at: iso(T0 + 2 * HOUR), why: "revised as: Keep off the north road below level 10" } },
  { id: 2, rule: "Keep off the north road below level 10", why: "two deaths there", set_at: iso(T0 + 2 * HOUR), replaces: 1, keeps: [{ at: iso(T0 + 3 * HOUR), because: "level 8 still", drop_if: "level 10" }] },
  { id: 3, rule: "Skip the far camp", why: "elites", set_at: iso(T0 + HOUR), dropped: { at: iso(T0 + 4 * HOUR), why: "moved zones" } },
  { id: 4, rule: "Rest before each pull", why: "low health deaths", set_at: iso(T0 + 4 * HOUR), since: "2026-01-10T12:30Z" },
];

test("a store's rules by lineage: the current wording first, the one it revised beneath, struck with why", () => {
  const groups = storeGroups(records, samples);
  expect(groups.map((g) => [g.root, g.active, g.rules.map((r) => `${r.id}:${r.state}`)])).toEqual([
    ["1", true, ["2:active", "1:revised"]], ["3", false, ["3:dropped"]], ["4", true, ["4:active"]],
  ]);
  const [current, revised] = groups[0]!.rules;
  // The revision counts from its chain's first rule, and carries every keep along it.
  expect(current).toMatchObject({ firstSet: "2026-01-10 12:00Z", revisions: 1, revisedBy: null, ended: null });
  expect(current!.keeps).toEqual({
    count: 2, dropIf: "level 10",
    last: [{ at: "2026-01-10 15:00Z", because: "level 8 still", dropIf: "level 10" }, { at: "2026-01-10 13:00Z", because: "the road still kills", dropIf: null }],
  });
  const cost = costFromSamples(samples, T0, MAX_GAP_MS)!;
  expect(current!.cost).toEqual(cost);
  expect(r2(current!.cost)).toMatchObject({ hours: 5, xp: 500, deaths: 1 });
  // The reflection's own line, word for word.
  expect(current!.line).toBe(ruleLine(sharedRule(records[1]!, records), cost));
  expect(current!.line).toContain("first set 2026-01-10 12:00Z as #1, revised 1 time");
  // A replaced or dropped rule's cost runs until it ended.
  expect(revised).toMatchObject({ state: "revised", revisedBy: "2", ended: records[0]!.dropped });
  expect(r2(revised!.cost)).toMatchObject({ hours: 2, xp: 200, deaths: 0 });
  const dropped = groups[1]!.rules[0]!;
  expect(dropped).toMatchObject({ ended: { why: "moved zones" }, keeps: { count: 0, last: [], dropIf: null } });
  expect(r2(dropped.cost)).toMatchObject({ hours: 3, xp: 300, deaths: 1 });
  // A rule recorded later than it was made counts from when it was made.
  expect(groups[2]!.rules[0]).toMatchObject({ set: "2026-01-10T12:30Z", setAt: T0 + HOUR / 2, recordedOnly: false });
  expect(r2(groups[2]!.rules[0]!.cost)).toMatchObject({ hours: 4.5 });
});

test("the example harness's rules.json and module headers, through the route", async () => {
  const { notes } = exampleNotes();
  writeFileSync(join(notes, "rules.json"), JSON.stringify(records));
  const client = temp("client");
  mkdirSync(join(client, "judge", "characters", "Test_Realm-Testa"), { recursive: true });
  jsonl(join(client, "judge", "characters", "Test_Realm-Testa", "samples.jsonl"), samples);
  mkdirSync(join(client, "scripts", "walk"), { recursive: true });
  writeFileSync(join(client, "scripts", "walk", "safe.lua"), "-- rule: no swimming | why: drowned once | set: 2026-01-10T16:00Z\nreturn {}\n");
  expect(modulesBeside(join(client, "judge"))).toBe(join(client, "scripts"));
  const logs = new HarnessLogs(temp("home"));
  const agents = () => [{ account: "agentt", name: "T", attached: {}, logs: { kind: "example", paths: { notes, judge: join(client, "judge") } } }];
  const r = (await logs.route(new URL("http://x/api/agents/agentt/rules"), agents)!.json()) as ReturnType<typeof rulesOf>;
  expect(r).toMatchObject({ harness: "example", sources: ["notes/rules.json", "module headers"], measured: true });
  const swim = r.groups.find((g) => g.rules[0]!.rule === "no swimming")!;
  expect(swim.rules[0]).toMatchObject({ id: null, where: "walk.safe", state: "active" });
  expect(r2(swim.rules[0]!.cost)).toMatchObject({ hours: 1, xp: 100 });
  expect(r.groups.filter((g) => g.active).map((g) => g.rules[0]!.rule)).toEqual(["no swimming", "Keep off the north road below level 10", "Rest before each pull"]);
});

test("OMP: rule lines in notes/rules.md, their kept: field as the one keep; no judge means no cost", () => {
  const o = ompState();
  writeFileSync(join(o.state, "work", "notes", "rules.md"), [
    "# Rules",
    "- rule: no caves | why: a death there | set: 2026-01-10 10:00 | kept: 2026-01-11 because still deadly",
    "- rule: sell grey items | applies: every town",
  ].join("\n"));
  const r = rulesOf({ kind: "omp", paths: { state: o.state } });
  expect(r).toMatchObject({ harness: "omp", sources: ["notes/rules.md"], measured: false });
  const caves = r.groups.map((g) => g.rules[0]!).find((v) => v.rule === "no caves")!;
  expect(caves).toMatchObject({ where: "notes/rules.md", why: "a death there", cost: null, keeps: { count: 1, last: [{ at: "2026-01-11", because: "still deadly", dropIf: null }] } });
  expect(caves.line).toContain("since: no measurements");
  expect(r.groups.map((g) => g.rules[0]!).find((v) => v.rule === "sell grey items")).toMatchObject({ applies: "every town", setAt: null });
  expect(rulesOf(null)).toEqual({ harness: null, sources: [], measured: false, groups: [] });
});

test("a lineage of three wordings: each revision's span from the lineage's first set, and its own wording's span", () => {
  const three: RuleRecord[] = [
    { id: 1, rule: "Wording one", why: "w", set_at: iso(T0), dropped: { at: iso(T0 + HOUR), why: "revised as: Wording two" } },
    { id: 2, rule: "Wording two", why: "w", set_at: iso(T0 + HOUR), replaces: 1, dropped: { at: iso(T0 + 3 * HOUR), why: "revised as: Wording three" } },
    { id: 3, rule: "Wording three", why: "w", set_at: iso(T0 + 3 * HOUR), replaces: 2 },
  ];
  const [group] = storeGroups(three, samples);
  const [w3, w2, w1] = group!.rules;
  expect([w3, w2, w1].map((r) => `${r!.id}:${r!.state}:${r!.revisions}`)).toEqual(["3:active:2", "2:revised:1", "1:revised:0"]);
  // The second wording ended at T0+3h: the lineage from T0 is 3 h, its own wording 2 h.
  expect(r2(w2!.cost)).toMatchObject({ hours: 3, xp: 300 });
  expect(r2(w2!.own)).toMatchObject({ hours: 2, xp: 200 });
  // The third stands: 5 h of lineage (to the samples' end), 2 h of its own; its death at T0+3h is its own.
  expect(r2(w3!.cost)).toMatchObject({ hours: 5, xp: 500, deaths: 1 });
  expect(r2(w3!.own)).toMatchObject({ hours: 2, xp: 200 });
  // The first wording was never a revision: one span, no separate own.
  expect(r2(w1!.cost)).toMatchObject({ hours: 1, xp: 100 });
  expect(w1!.own).toBeNull();
});

test("OMP with only its state folder: the default judge folder and the scripts beside it, as the adapter finds them; a named judge wins", async () => {
  const o = ompState();
  o.log(T0 - HOUR, "omp ready: session s1 (0 messages), model m/x");
  const agentHome = join(o.state, "home", "Agent");
  mkdirSync(join(agentHome, "judge", "characters", "Test_Realm-Testa"), { recursive: true });
  jsonl(join(agentHome, "judge", "characters", "Test_Realm-Testa", "samples.jsonl"), samples);
  mkdirSync(join(agentHome, "scripts", "zone"), { recursive: true });
  writeFileSync(join(agentHome, "scripts", "zone", "skip.lua"), "-- rule: skip the swamp | why: invented | set: 2026-01-10T14:00Z\nreturn {}\n");
  const logs = new HarnessLogs(temp("home"));
  const get = async <T = Record<string, unknown>>(paths: Record<string, string>, what: string) =>
    logs.route(new URL(`http://x/api/agents/agento/${what}`), () => [{ account: "agento", name: "O", attached: {}, logs: { kind: "omp", paths } }])!.json() as Promise<T>;
  expect(await get({ state: o.state }, "metrics")).toMatchObject({ measuredBy: "scorecard" });
  const r = await get<ReturnType<typeof rulesOf>>({ state: o.state }, "rules");
  expect(r).toMatchObject({ harness: "omp", sources: ["module headers"], measured: true });
  expect(r.groups.map((g) => g.rules[0]!.rule)).toEqual(["skip the swamp"]);
  expect(r.groups[0]!.rules[0]).toMatchObject({ where: "zone.skip" });
  expect(r2(r.groups[0]!.rules[0]!.cost)).toMatchObject({ hours: 3, xp: 300, deaths: 1 });
  // A judge folder the record names wins over the default, and its own scripts come with it.
  const other = temp("client");
  mkdirSync(join(other, "judge", "characters", "Test_Realm-Testb"), { recursive: true });
  jsonl(join(other, "judge", "characters", "Test_Realm-Testb", "samples.jsonl"), samples.filter((s) => s.at <= T0 + HOUR));
  mkdirSync(join(other, "scripts"), { recursive: true });
  writeFileSync(join(other, "scripts", "camp.lua"), "-- rule: stay at camp | why: invented | set: 2026-01-10T12:00Z\nreturn {}\n");
  const named = await get<ReturnType<typeof rulesOf>>({ state: o.state, judge: join(other, "judge") }, "rules");
  expect(named.groups.map((g) => g.rules[0]!.rule)).toEqual(["stay at camp"]);
  expect(r2(named.groups[0]!.rules[0]!.cost)).toMatchObject({ hours: 1, xp: 100 });
});
