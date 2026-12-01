// The quest log: the client's /quests when it has the route, else the scorecard's newest sample; a
// 404 is remembered for a while, then the client is asked again.

import { expect, test } from "bun:test";
import { HarnessLogs } from "../harness.ts";
import { MISSING_MS, QuestReader, questsFromClient, questsFromSample } from "../quests.ts";
import { exampleNotes, judgeWith, sample, temp } from "./fixtures.ts";

// crates/wrathplus-agent/src/console.rs `quests_of`'s shape, with invented quests.
const BODY = {
  count: 2,
  quests: [
    { id: 11, title: "A Lost Hat", level: 5, tag: null, group: 0, daily: false, header: "Test Vale", complete: false, failed: false,
      objectives: [{ text: "Hat found: 0/1", type: "item", done: false }, { text: null, type: "monster", done: true }] },
    { id: 12, title: "Wolves at the Gate", level: 6, tag: "Elite", group: 3, daily: true, header: "Test Vale", complete: true, failed: false, objectives: [] },
  ],
};

test("the client's /quests body, read leniently; anything else is not a quest log", () => {
  expect(questsFromClient(BODY)).toEqual({
    count: 2,
    quests: [
      { id: 11, title: "A Lost Hat", level: 5, tag: null, daily: false, header: "Test Vale", complete: false, failed: false, objectives: [{ text: "Hat found: 0/1", done: false }] },
      { id: 12, title: "Wolves at the Gate", level: 6, tag: "Elite", daily: true, header: "Test Vale", complete: true, failed: false, objectives: [] },
    ],
  });
  expect(questsFromClient({ count: 0, quests: [] })).toEqual({ count: 0, quests: [] });
  expect(questsFromClient({ ok: false, error: "a Lua error" })).toBeNull();
  expect(questsFromSample(undefined)).toEqual({ source: null, at: null, count: null, quests: [], error: null });
  expect(questsFromSample(sample(0, { quests: { "30": false, "4": true } })).quests.map((q) => [q.id, q.complete, q.title])).toEqual([[4, true, null], [30, false, null]]);
});

test("a client without the route (404) falls back to the scorecard, and is asked again only after a while", async () => {
  const reader = new QuestReader();
  const newest = () => sample(1_000, { quests: { "11": false } });
  let asked = 0;
  let status = 404;
  const get = () => {
    asked++;
    return Promise.resolve(status === 200 ? Response.json(BODY) : new Response("Not found", { status }));
  };
  const first = await reader.read("a", get, newest, 0);
  expect(first).toMatchObject({ source: "scorecard", at: new Date(1_000).toISOString(), quests: [{ id: 11, complete: false }] });
  await reader.read("a", get, newest, MISSING_MS - 1);
  expect(asked).toBe(1);
  status = 200;
  const later = await reader.read("a", get, newest, MISSING_MS);
  expect(asked).toBe(2);
  expect(later).toMatchObject({ source: "client", at: null, count: 2, error: null });
  expect(later.quests.map((q) => q.title)).toEqual(["A Lost Hat", "Wolves at the Gate"]);
  // A client that is down (or has no token) is not remembered as lacking the route.
  status = 504;
  expect(await reader.read("a", get, newest, MISSING_MS + 1)).toMatchObject({ source: "scorecard", error: "HTTP 504" });
  // The client's own error (a 200 with ok: false, as while its UI loads) is passed on with the fallback.
  const loading = () => Promise.resolve(Response.json({ ok: false, error: "the UI is loading; try again" }));
  expect(await reader.read("a", loading, newest, MISSING_MS + 1)).toMatchObject({ source: "scorecard", error: "the UI is loading; try again" });
  expect((await reader.read("a", () => Promise.reject(new Error("refused")), newest, MISSING_MS + 2)).source).toBe("scorecard");
  expect((await reader.read("a", () => null, () => undefined, MISSING_MS + 3)).source).toBeNull();
  status = 200;
  expect((await reader.read("a", get, newest, MISSING_MS + 4)).source).toBe("client");
});

test("the route serves the scorecard's newest sample from the agent's judge folder when the client has no /quests", async () => {
  const { notes, record } = exampleNotes();
  record("s.jsonl", "eeeeeeee", Date.now(), "planner", "Off we go.");
  const judge = judgeWith([sample(Date.now() - 60_000, { quests: { "7": false } }), sample(Date.now() - 30_000, { quests: { "7": true, "8": false } })]);
  const logs = new HarnessLogs(temp("home"));
  const agents = () => [{ account: "agentq", name: "Q", attached: {}, logs: { kind: "example", paths: { notes, judge } } }];
  const r = await logs.quests(new URL("http://x/api/agents/agentq/quests"), agents, () => () => Promise.resolve(new Response("", { status: 404 })));
  expect(((await r!.json()) as { quests: { id: number; complete: boolean }[] }).quests).toEqual([
    expect.objectContaining({ id: 7, complete: true }), expect.objectContaining({ id: 8, complete: false }),
  ]);
  expect(await logs.quests(new URL("http://x/api/agents/agentq/log"), agents, () => () => null)).toBeNull();
  expect((await logs.quests(new URL("http://x/api/agents/nobody/quests"), agents, () => () => null))!.status).toBe(404);
});
