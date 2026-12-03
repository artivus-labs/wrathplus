---
name: write-a-controller-module
description: Write, load, test and keep a Lua controller module in the WrathPlus client (write_file, edit_file, require, propose_file). Use before writing or changing any of your own Lua.
---

# Write a controller module

1. **Search first.** `search_lua` the behaviour you want (e.g. "drink", "rotation", "flee",
   "vendor"). If a built-in does it, tune its fields instead of writing your own. Read what you
   will call with `read_lua_doc` (signature and source), never guess an argument order.
2. **Shape.** One module, one job — and keep the total number of custom modules small (prefer
   updating an existing module over adding a new file). It returns a table with `start()` and
   `stop()`; `stop()` must undo **everything** `start()` did (unregister events,
   `SetScript("OnUpdate", nil)`, restore any built-in field or wrapped function it touched, stop
   walks or fights it began). The judge calls `stop()` before each trial swap; when reloading or
   retiring a loaded module by hand (`write_file`, `edit_file`, `delete_file`, or `AgentReload`),
   call `stop()` first (and clear `__wp_loaded["mod"] = nil` on delete) via `run_snippet` so old
   frames and listeners do not leak across reloads or confound judge trials. Avoid irreversible side
   effects at module top level; put setup in `start()` and teardown in `stop()`.

   ```lua
   -- mage.drink: drink to <threshold> mana out of combat before the next pull.
   -- When: always on while levelling a mana user. Thresholds: M.below (0.35), M.upto (0.9).
   -- Measured: (fill in from the ledger: trial N, idle share -0.03, xp/h +8%).
   local M = { below = 0.35, upto = 0.9 }
   local frame = CreateFrame("Frame")
   local next_check = 0
   function M.start()
     frame:SetScript("OnUpdate", function()
       if GetTime() < next_check then return end
       next_check = GetTime() + 1
       -- read state, act through the built-ins (Survive, Goals, Combat...)
     end)
   end
   function M.stop() frame:SetScript("OnUpdate", nil) end
   M.start()
   return M
   ```
3. **Thresholds are named numbers** on the module table, documented in the header. A hold-off or
   cooldown you set yourself (no hop for N seconds after a death) is a rule: a
   `-- rule: <what> | why: <reason> | set: <date>` line in the header, so its cost is shown and a
   stall review weighs it. The same goes for a module that overrides or turns off a built-in
   (`Survive.fits = function`, `Revive.on = false`), replaces a built-in fact, wraps a stock game
   function (`AcceptQuest = function`) or keeps a blacklist: it is a rule in code and needs a
   `-- rule:` line with its why. Prefer tuning a built-in's fields; a wrapper hides its decisions
   from you, and every review lists it until you retire it. No hidden
   judgment: when a moment needs judgment (someone talking, an odd mechanic), call
   `Agent.ask(question, context, on, {timeout = 60, default = ...})` and let the planner answer.
4. **Load and test.** `write_file` (`mage/drink.lua` is module `mage.drink`), then
   `run_snippet: return require("mage.drink")` the first time; later writes and edits reload it.
   Read `next` from `read_events`, let it run, then read
   `read_events {since: next, names: ["AGENT_", "UI_ERROR_MESSAGE"]}` and the module's own state.
   A Lua error in a frame script shows up when you call into the module; check with a small
   `run_snippet` read.
5. **Wire it in.** Add `require("mage.drink")` to `autoexec.lua` so it comes back after a reconnect.
6. **Keep or judge.** Use `propose_file(path, content, claim)` for continuous play-tuning (rotations,
   pull thresholds, rest bands, combat/grinding habits) that 12-minute ABBA windows can measure
   cleanly. Save directly with `write_file`/`edit_file` for bug fixes, one-off travel/errand tools,
   or retiring modules (and never bypass a rolled-back trial by hand-saving the same rejected code
   unchanged). If you stall, end a blocking trial (`end_trial`) and act: measurement serves progress,
   not the other way round.
7. **Write it down.** Update the header's "Measured" line from the ledger and add a line to
   `notes/journal.md`.
