import { describe, expect, test } from "bun:test";
import { mkdirSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { builtInFacts, code, moduleInventory, overrideLines, overridesInFolder, overridesInSource } from "../src/hygiene.ts";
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

  test("a built-in's function declared as a function (dotted or with a colon); local and own-table functions are not", () => {
    const source = [
      "function Survive.fits() return false end",
      "function Goals.pick(goal) return goal end",
      "function Quests:skip() end",
      "local function fits() return true end",
      "function M.fits() end",
      "function MySurvive.fits() end",
      "local Survive2 = {}",
      "function Survive2.fits() end",
    ].join("\n");
    expect(overridesInSource(source, "mob.picky")).toEqual(["overrides Survive.fits", "overrides Goals.pick", "overrides Quests.skip"]);
    // The assignment form and the declaration are the same override, listed once.
    expect(overridesInSource("Survive.fits = function() end\nfunction Survive.fits() end", "m")).toEqual(["overrides Survive.fits"]);
  });

  test("strings and comments are lexed as Lua: code in a string is not read, a -- in a string hides nothing", () => {
    // Code quoted in a long-bracket string is not an override.
    expect(overridesInSource("local help = [[AcceptQuest = function() end]]", "m")).toEqual([]);
    expect(overridesInSource("local help = [==[Survive.fits = function() end ]] still]==]", "m")).toEqual([]);
    expect(overridesInSource('local s = "AcceptQuest = function() end"', "m")).toEqual([]);
    // A -- inside a string starts no comment: the real override after it is found.
    expect(overridesInSource('local label = "-- quests"; AcceptQuest = function() end', "m")).toEqual(["replaces global AcceptQuest"]);
    expect(overridesInSource("local label = '-- quests'; Revive.on = false", "m")).toEqual(["turns Revive off"]);
    // An escaped quote does not end the string early.
    expect(overridesInSource('local s = "say \\"hi\\" -- AcceptQuest = function() end"; Survive.fits = function() end', "m")).toEqual([
      "overrides Survive.fits",
    ]);
    // Long-bracket comments, at any level, hide what they hold and nothing after them.
    expect(overridesInSource("--[[ AcceptQuest = function() end ]] Revive.on = false", "m")).toEqual(["turns Revive off"]);
    expect(overridesInSource("--[==[ x ]] AcceptQuest = function() end ]==]\nfunction Survive.fits() end", "m")).toEqual(["overrides Survive.fits"]);
    // String arguments the patterns need are kept, in either quote.
    expect(overridesInSource("_G['AbandonQuest'] = nil\nhooksecurefunc('CompleteQuest', f)\nGoals.fact('needs_repair', f)", "m", new Set(["needs_repair"]))).toEqual([
      "replaces global AbandonQuest",
      "hooks stock CompleteQuest",
      "replaces built-in fact needs_repair",
    ]);
    // Newlines inside comments and strings are kept, so line-anchored patterns still see line starts.
    expect(code("--[[a\nb]]\nx = [[c\nd]]").split("\n")).toHaveLength(4);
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

describe("module inventory", () => {
  test("stays quiet when tidy and flags unreferenced modules or sprawl", () => {
    const folder = scratch();
    mkdirSync(join(folder, "mage"), { recursive: true });
    writeFileSync(join(folder, "autoexec.lua"), 'require("mage.rotation")\n-- require("mage.old")\n');
    writeFileSync(join(folder, "mage", "rotation.lua"), "return {}");
    expect(moduleInventory(folder)).toBeUndefined();
    writeFileSync(join(folder, "mage", "old.lua"), "return {}");
    expect(moduleInventory(folder)).toContain("2 custom modules on disk; 1 not directly referenced in autoexec.lua (mage.old)");
  });

  test("flags all modules when autoexec.lua is empty or has only comments/non-require lines", () => {
    const folder = scratch();
    mkdirSync(join(folder, "mage"), { recursive: true });
    writeFileSync(join(folder, "mage", "old.lua"), "return {}");
    writeFileSync(join(folder, "autoexec.lua"), "");
    expect(moduleInventory(folder)).toContain("1 custom module on disk; 1 not directly referenced in autoexec.lua (mage.old)");

    // Commenting out the last require while keeping other statements (e.g. Goals.on = true).
    writeFileSync(join(folder, "autoexec.lua"), 'Goals.on = true\n-- require("mage.old")\n');
    expect(moduleInventory(folder)).toContain("1 custom module on disk; 1 not directly referenced in autoexec.lua (mage.old)");
  });

  test("distinguishes an absent autoexec.lua from an empty one", () => {
    const folder = scratch();
    mkdirSync(join(folder, "mage"), { recursive: true });
    writeFileSync(join(folder, "mage", "one.lua"), "return {}");
    expect(moduleInventory(folder, 2)).toBeUndefined();
    writeFileSync(join(folder, "mage", "two.lua"), "return {}");
    const warning = moduleInventory(folder, 2);
    expect(warning).toContain("2 custom modules on disk; no autoexec.lua");
    expect(warning).not.toContain("not directly referenced");
  });
});
