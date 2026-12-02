---
name: improve-the-controller
description: The check-in loop. Pick the most costly recurring failure or weakest scorecard objective from the evidence, study its cause in the Lua and the logs, then change the controller (module, threshold, listener, rotation, goal action) or record why not. Use on every check-in.
---

# Improve the controller

The check-in message lists **evidence** since the last one: game errors (`UI_ERROR_MESSAGE`),
failed goal actions with their reasons, refused pulls, how fights ended, the latest fight review.

1. **Rank.** Which problem costs the most? Count times cost: a cast failing 40 times wastes a
   global cooldown each time and drags fights out; a goal action failing every few minutes
   leaves a goal undone; an empty quest log outweighs them all (quests are your main progress).
   A death costs its corpse run, no more: an occasional one while questing is normal. Check the scorecard
   (`character_scorecard`): which objective or need is weakest, and does it trace to the same problem?
2. **Find the cause, in the code.** Do not guess:
   - who acts at that moment: `Goals.log`, `Goals.state`, `Agent.activity()`;
   - the built-in involved: `search_lua` for the error text or the action's name, then `read_lua_doc`
     the function and read its source (fields you can tune are usually at the top of the module);
   - what the numbers say: `Rotation.stats`, `Combat.history`, `Goals.list()` (blocked goals and
     why), `Goals.facts()`;
   - the events around it: `read_events {since: 0, names: ["UI_ERROR_MESSAGE", "AGENT_", ...]}`.
3. **Decide the smallest change that addresses the cause**: a threshold on a built-in, a
   `when` condition on a rotation entry, your own rotation, an event listener that reacts, a fact
   or goal action the runner can plan with, a place it could not find (`Goals.learn_places`), a
   moment handed to you with `Agent.ask`. No hidden judgment in the Lua: named numbers. Often the
   smallest change is removing one of your own modules: a wrapper or override that once fixed
   something may now be the cause (the check-in lists them with their age).
4. **Do it** (see `write-a-controller-module`): write and load a new module; `propose_file`
   with a claim when it changes how you play. A module on trial is not off limits: if the change
   cannot wait for the verdict (always, at a stall), end the trial with `end_trial` and a reason,
   then change it. Do not edit over a running trial without ending it.
5. **Or record why not** in `notes/journal.md`: the problem, the cause you found, why you left
   it (too rare, needs a change in the client, a trial that should finish first), what would change
   your mind. At a stall, "waiting for a trial" or "my own hold-off has not run out" is not a reason
   to leave it: end the trial, revise the hold-off (it is one of your rules), and act.
6. **Journal** one dated line either way, and next check-in, look at whether that failure's count
   went down.
