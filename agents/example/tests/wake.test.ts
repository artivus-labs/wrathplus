import { expect, test } from "bun:test";
import { QUEST_ROWS_LUA } from "../../mcp/src/scorecard.ts";
import { sleepGuard, STATUS_LUA, Waker } from "../src/wake.ts";

const event = (name: string, args: unknown[] = []) => ({ seq: 1, time: 0, event: name, args });

test("a wake-up fires once, on the first awaited event or when its time is up", async () => {
  const woken: string[] = [];
  const waker = new Waker((text) => woken.push(text));
  expect(waker.set(undefined, ["AGENT_WALK_DONE"], "check the walk")).toContain("on AGENT_WALK_DONE");
  waker.notice([event("UNIT_HEALTH", ["player"])]);
  expect(woken).toEqual([]);
  waker.notice([event("AGENT_WALK_DONE", ["arrived"]), event("AGENT_WALK_DONE", ["stuck"])]);
  expect(woken).toEqual(['Wake-up you asked for (check the walk): AGENT_WALK_DONE ["arrived"].']);
  expect(waker.pending).toBe(false);

  waker.set(1, ["QUEST_LOG_UPDATE"], "look at the quest");
  await Bun.sleep(1100);
  expect(woken[1]).toBe("Wake-up you asked for (look at the quest): 1s passed.");
  waker.notice([event("QUEST_LOG_UPDATE")]);
  expect(woken).toHaveLength(2);
});

test("setting a wake-up replaces the one before", () => {
  const woken: string[] = [];
  const waker = new Waker((text) => woken.push(text));
  waker.set(undefined, ["PLAYER_DEAD"], "first");
  waker.set(undefined, ["PLAYER_LEVEL_UP"], "second");
  waker.notice([event("PLAYER_DEAD")]);
  expect(woken).toEqual([]);
  waker.notice([event("PLAYER_LEVEL_UP", [4])]);
  expect(woken).toEqual(["Wake-up you asked for (second): PLAYER_LEVEL_UP [4]."]);
});

test("after wake_me the game tools are refused until the turn ends; notes stay open", async () => {
  const waker = new Waker(() => {});
  const guard = sleepGuard(waker);
  const pre = (tool_name: string) =>
    guard({ hook_event_name: "PreToolUse", tool_name, tool_input: {}, tool_use_id: "t", session_id: "s", transcript_path: "", cwd: "" } as never, "t", { signal: new AbortController().signal });
  expect(await pre("mcp__wrathplus__run_snippet")).toEqual({});
  waker.set(30, [], "check the walk");
  expect(JSON.stringify(await pre("mcp__wrathplus__run_snippet"))).toContain('"permissionDecision":"deny"');
  expect(await pre("mcp__notes__todo_write")).toEqual({});
  waker.turnEnded();
  expect(await pre("mcp__wrathplus__run_snippet")).toEqual({});
  waker.cancel();
});

test("the status line lists every quest in the log, folded headers included", () => {
  expect(STATUS_LUA).toContain(QUEST_ROWS_LUA);
  expect(STATUS_LUA).toContain("for i = 1, quest_rows() do");
  expect(STATUS_LUA).not.toMatch(/for i = 1, \(GetNumQuestLogEntries\(\) or 0\) do/);
});
