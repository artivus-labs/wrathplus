import { expect, test } from "bun:test";
import { appendFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { dayOf } from "../events.ts";
import { normalise, OmpAdapter } from "../omp.ts";
import { iso, judgeWith, ompState, sample } from "./fixtures.ts";

const HOUR = 3_600_000;
const now = Date.now();

test("launcher lines become events by what they start with", () => {
  expect(normalise("says: Walking to the inn.")).toEqual({ kind: "planner", text: "Walking to the inn." });
  expect(normalise('calls mcp__wrathplus_lua {"code":"return 1"}')).toEqual({ kind: "tool", text: 'lua {"code":"return 1"}' });
  expect(normalise("calls edit")).toEqual({ kind: "tool", text: "edit" });
  expect(normalise("prompt: [launcher 2026-01-01T00:00:00.000Z] Something happened in the game.")).toEqual({ kind: "wake", text: "Something happened in the game." });
  expect(normalise("turn ended: completed (4 s)")).toEqual({ kind: "turn", text: "Turn ended: completed (4 s)" });
  expect(normalise("event PLAYER_DEAD (urgent)")).toEqual({ kind: "death", text: "PLAYER_DEAD (urgent)" });
  expect(normalise("event PLAYER_LEVEL_UP (notable)").kind).toBe("level");
  expect(normalise("event QUEST_TURNED_IN (notable)").kind).toBe("quest");
  expect(normalise("event AGENT_GOAL_BLOCKED (repeat, counted for the check-in)").kind).toBe("event");
  expect(normalise("noticed 2 (batched)")).toEqual({ kind: "note", text: "noticed 2 (batched)" });
});

test("a long line's continuation joins it, sessions and the model come from the ready line, spend from usage", () => {
  const o = ompState();
  o.log(now - 30 * HOUR, "launcher: state /x, client http://127.0.0.1:1");
  o.log(now - 30 * HOUR + 1, "omp ready: session s-old (0 messages), model anthropic/test-model-1");
  o.log(now - 30 * HOUR + 2, "turn ended: completed (2 s)");
  o.call(now - 30 * HOUR + 3, "s-old", 2);
  o.log(now - 2 * HOUR, "omp ready: session s-new (12 messages), model anthropic/test-model-2");
  o.call(now - 2 * HOUR + 1, "s-new", 0.25);
  o.call(now - 2 * HOUR + 2, "s-new", 0.5, "subagent");
  o.log(now - HOUR, "says: Checking the bags.");
  o.raw("- **Bags:** two slots free");
  o.raw("- **Plan:** keep grinding");
  o.log(now - HOUR + 1, "event PLAYER_DEAD (urgent)");
  o.log(now - HOUR + 2, "turn ended: completed (5 s)");
  appendFileSync(join(o.state, "usage.jsonl"), `{"ts":"${iso(now)}","kind":"session_stats","session":"s-new","stats":{"cost":99}}\n`);
  const a = new OmpAdapter("AGENTO", OmpAdapter.pathsIn(o.state));
  a.poll();
  expect(a.model()).toBe("anthropic/test-model-1");
  const said = a.events.find((e) => e.kind === "planner")!;
  expect(said.text).toBe("Checking the bags.\n- **Bags:** two slots free\n- **Plan:** keep grinding");
  const m = a.metrics(new Date(now));
  expect(m.session).toEqual({ id: "s-new", started: iso(now - 2 * HOUR) });
  // The session's own calls; all calls ever; today's (session_stats lines are not calls).
  expect(m.spend.session).toBeCloseTo(0.75, 9);
  expect(m.spend.lifetime).toBeCloseTo(2.75, 9);
  expect(m.spend.today).toBeCloseTo((dayOf(now - 2 * HOUR) === dayOf(now) ? 0.75 : 0) + (dayOf(now - 30 * HOUR) === dayOf(now) ? 2 : 0), 9);
  expect(m).toMatchObject({ turns: 1, deaths: 1, quests: null, xpPerHour: null, measuredBy: "log" });

  o.log(now, "event PLAYER_LEVEL_UP (notable)");
  a.poll();
  expect(a.events.at(-1)).toMatchObject({ kind: "level", text: "PLAYER_LEVEL_UP (notable)" });
});

test("the run script's agent.log stands in for launcher.log, and the judge folder in the state's client home is found", () => {
  const o = ompState();
  rmSync(join(o.state, "launcher.log"));
  writeFileSync(join(o.state, "agent.log"), `${iso(now - HOUR)} omp ready: session s1 (0 messages), model m/x\n${iso(now - HOUR + 1)} says: Hi.\n`);
  const start = now - HOUR;
  const judge = judgeWith([0, 1, 2].map((i) => sample(start + i * 30_000, { xp: i * 50 })));
  const paths = OmpAdapter.pathsIn(o.state, { judge });
  expect(paths.log).toBe(join(o.state, "agent.log"));
  const a = new OmpAdapter("AGENTO", paths);
  a.poll();
  expect(a.events.map((e) => e.kind)).toEqual(["note", "planner"]);
  const m = a.metrics();
  expect(m.measuredBy).toBe("scorecard");
  expect(m.xpPerHour).toBeCloseTo(6000, 5);
});

test("the plan, the journal's tail and the rules in notes are read as they are now", () => {
  const o = ompState();
  const notes = join(o.state, "work", "notes");
  writeFileSync(join(notes, "plan.md"), "Grind the hill until level 22.");
  writeFileSync(join(notes, "journal.md"), `${"old entry\n".repeat(2000)}- newest entry`);
  writeFileSync(join(notes, "rules.md"), "- rule: no caves | why: a death there | set: 2026-01-01 10:00\n- not a rule\n");
  const n = new OmpAdapter("AGENTO", OmpAdapter.pathsIn(o.state)).notes();
  expect(n.plan).toBe("Grind the hill until level 22.");
  expect(n.journal!.endsWith("- newest entry")).toBe(true);
  expect(n.journal!.length).toBeLessThanOrEqual(8001);
  expect(n.rules).toHaveLength(1);
  expect(n.rules[0]).toMatchObject({ rule: "no caves", why: "a death there" });
});
