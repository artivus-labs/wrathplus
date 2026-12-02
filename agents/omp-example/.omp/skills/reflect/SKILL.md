---
name: reflect
description: Review how the character is doing from the scorecard, needs and the judge's ledger, find the weakest objective, and propose module changes with claims. Use for a scheduled reflection or after a bad stretch (deaths, a stall, a regressing need).
---

# Reflect

1. **Measure.** `character_scorecard {sample: true}`: read `current`, `needs` (every gap above 0 is
   behind) and `trends` (15/60/240 minutes and all). Note the weakest objectives: deaths/h,
   idle share, a need whose gap grows, xp/h falling, no exploration for hours.
2. **Evidence.** `judge_ledger`: what is on trial now, what was promoted, rolled back or inconclusive,
   and why (per-objective deltas and tolerances). Do not re-propose a rejected idea unchanged.
   A trial under way is evidence, not a gate: on a stall, weigh what waiting for its verdict buys
   against the stall, and if the stall outranks it, say so: the planner can end it early
   (`end_trial`) and act.
3. **Look at what happened.** `read_events {since: 0, names: ["AGENT_", "PLAYER_DEAD",
   "UI_ERROR_MESSAGE", "CHAT_MSG_WHISPER"], limit: 100}` for recent failures, refusals and
   deaths; `run_snippet: return Goals.list(), Goals.state, Goals.log` for what the runner is stuck on.
   `list_files`, `read_file` and `read_lua_doc` for the code involved.
4. **Choose at most two changes**, each aimed at a weak objective without giving up another.
   On a stall the task names, a change is the expected answer, and the character's own rules
   (`-- rule:` headers, `notes/rules.md`) are candidates like any module: if they are the cause,
   revising or dropping one is the change. Keeping a rule takes an argument: first the strongest
   case for dropping or loosening it, then why it still holds, different from its last `kept:`
   reason. A hold-off or cooldown in one of its own modules is such a rule, recorded or not. Otherwise:
   e.g. a death cause (pull size, rest band, flee threshold), idle time (a goal that keeps
   blocking), a need (a profession not trained, gear not upgraded, no travel to a fitting zone).
   Prefer tuning named thresholds over rewriting logic.
5. **Propose.** `propose_file(path, content, claim)` per change, with a claim the scorecard can
   check ("fewer deaths per hour, xp/h no lower"). One trial runs at a time; others queue.
6. **Record.** A dated entry in `notes/journal.md`: what you saw (numbers), what you proposed and
   why. If you learnt a procedure, write or improve a skill.
7. **Report** in a few lines: the weakest objectives, the evidence, what you proposed, and what
   the planner should do meanwhile.
