---
name: improve-the-controller
description: The check-in loop. Pick the most costly recurring failure or weakest scorecard objective from the evidence, study its cause in the Lua and the logs, then change the controller (module, threshold, listener, rotation, goal action) or record why not. Use on every check-in.
---

# Improve the controller

The check-in message lists **evidence** since the last one: game errors (`UI_ERROR_MESSAGE`),
failed goal actions with their reasons, refused pulls, how fights ended, the latest fight review.

1. **Decide if a change is warranted.** Look at the evidence and `character_scorecard`: is there a
   real recurring failure, a stall, an empty quest log, or an obsolete override holding you back?
   If the character is questing and levelling smoothly with nothing costly failing, leave the
   controller alone, journal one short line, and end your turn — unnecessary patches cause regressions.
2. **Rank & simplify first.** When something IS costly (repeated cast failures wasting GCDs, a goal
   action failing over and over, an empty quest log, or a stall), suspect your own modules and
   overrides first. A death costs its corpse run, no more: an occasional one while questing is normal.
3. **Find the cause, in the code.** Do not guess:
   - who acts at that moment: `Goals.log`, `Goals.state`, `Agent.activity()`;
   - the built-in involved: `search_lua` for the error text or the action's name, then `read_lua_doc`
     the function and read its source (fields you can tune are usually at the top of the module);
   - what the numbers say: `Rotation.stats`, `Combat.history`, `Goals.list()` (blocked goals and
     why), `Goals.facts()`;
   - the events around it: `read_events {since: 0, names: ["UI_ERROR_MESSAGE", "AGENT_", ...]}`.
4. **Pick the smallest, cleanest fix** in this order:
   1. **Delete or simplify** an existing module/override that is causing the problem (`delete_file`
      + remove from `autoexec.lua`).
   2. **Tune a built-in field** (`Survive.*`, `Combat.*`, `Revive.*`, `Upkeep.*`) or update your
      rotation (`Rotation.list`).
   3. **Fix an existing module in place** rather than stacking a second workaround module beside it.
   4. **Write a new module** only for a clear, recurring gap no built-in covers.
5. **Apply it** (see `write-a-controller-module`): use `propose_file` with a claim for continuous
   play-tuning (rotations, pull thresholds, combat/grinding habits) that 12-minute ABBA windows can
   measure cleanly. Edit directly for bug fixes, one-off travel/errand helpers, or retiring modules.
   At a stall, end any blocking trial with `end_trial` and act now.
6. **Journal** one dated line (what you changed, or why things looked healthy enough to leave alone),
   and check next time whether the failure count dropped.
