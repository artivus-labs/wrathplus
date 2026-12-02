import { describe, expect, test } from "bun:test";
import { mkdirSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { builtInFacts, overrideLines, overridesInFolder, overridesInSource } from "../src/hygiene.ts";
import { scratch } from "./fixtures.ts";

const H = 3_600_000;
const NOW = Date.UTC(2026, 11, 2, 12);

describe("what a module overrides", () => {
  test("a stock function replaced, in each form; locals, comments and restores are not", () => {
    const source = [
      "-- AcceptQuest = function() end (a comment)",
      "local orig = AcceptQuest",
      "local GetTitleText = function() return 'x' end",
      "local function DeclineAll() end",
      "AcceptQuest = function(...) return orig(...) end",
      "function SelectGossipOption(i) end",
      '_G["AbandonQuest"] = function() end',
      'hooksecurefunc("CompleteQuest", function() end)',
      "AcceptQuest = orig",
      "M.Start = function() end",
      "WP_STATE = 3",
    ].join("\n");
    expect(overridesInSource(source, "quests.gate")).toEqual([
      "replaces global AcceptQuest",
      "replaces global SelectGossipOption",
      "replaces global AbandonQuest",
      "hooks stock CompleteQuest",
    ]);
  });

  test("a built-in overridden or turned off; tuning its fields is not", () => {
    const source = "Survive.fits = function() return true end\nRevive.on = false\nCombat.safe = 3\nSurvive.flee_below = 0.2\nGoals.on = true\n";
    expect(overridesInSource(source, "mob.picky")).toEqual(["overrides Survive.fits", "turns Revive off"]);
  });

  test("a built-in fact replaced; a fact of its own is not", () => {
    const source = 'Goals.fact("needs_repair", function() return false end)\nGoals.fact("camp_clear", function() return true end)\n';
    expect(overridesInSource(source, "repair.never", new Set(["needs_repair"]))).toEqual(["replaces built-in fact needs_repair"]);
    expect(overridesInSource(source, "repair.never")).toEqual([]);
  });

  test("a blacklist-like table, or a module named like one", () => {
    expect(overridesInSource("M.banned_titles = { ['A Quest'] = true }\nreturn M", "quests.titles")).toEqual(["keeps a blacklist (banned_titles)"]);
    expect(overridesInSource("local M = { titles = {} }\nreturn M", "quests.blacklist")).toEqual(["named as a blacklist"]);
    expect(overridesInSource("local M = {}\nreturn M", "grind.loop")).toEqual([]);
  });

  test("the built-in facts are read from the built-ins' sources", () => {
    const facts = builtInFacts();
    for (const f of ["needs_repair", "can_train", "zone_fit"]) expect(facts.has(f)).toBe(true);
    expect(builtInFacts(join(scratch(), "nowhere")).size).toBe(0);
  });
});

describe("the review's override lines", () => {
  test("every overriding module in the folder, oldest first, with its rule line and age", () => {
    const folder = scratch();
    mkdirSync(join(folder, "quests"), { recursive: true });
    mkdirSync(join(folder, "mob"), { recursive: true });
    const gate = join(folder, "quests", "gate.lua");
    writeFileSync(gate, "-- quests.gate: declines some quests\nlocal orig = AcceptQuest\nAcceptQuest = function(...) return orig(...) end\n");
    utimesSync(gate, new Date(NOW - 50 * H), new Date(NOW - 50 * H));
    writeFileSync(
      join(folder, "mob", "picky.lua"),
      "-- rule: skip murlocs | why: a bad pull once | set: 2026-11-28T12:00Z\nSurvive.fits = function() return false end\n",
    );
    writeFileSync(join(folder, "mob", "plain.lua"), "-- plain\nCombat.safe = 3\n");
    const found = overridesInFolder(folder, new Set());
    expect(found.map((o) => o.module)).toEqual(["mob.picky", "quests.gate"]);
    expect(overrideLines(found, NOW)).toEqual([
      "mob.picky: overrides Survive.fits; rule: skip murlocs; in place 4.0 d (rule set)",
      "quests.gate: replaces global AcceptQuest; no rule line; unchanged for 2.1 d",
    ]);
    expect(overridesInFolder(join(folder, "nowhere"))).toEqual([]);
  });

  test("a long list is capped, saying how many more", () => {
    const many = Array.from({ length: 4 }, (_, i) => ({ module: `m.${i}`, what: ["turns Revive off"], since: NOW - i * H, fromRule: false }));
    const lines = overrideLines(many, NOW, 2);
    expect(lines).toEqual(["m.3: turns Revive off; no rule line; unchanged for 3.0 h", "m.2: turns Revive off; no rule line; unchanged for 2.0 h", "… and 2 more"]);
  });
});
