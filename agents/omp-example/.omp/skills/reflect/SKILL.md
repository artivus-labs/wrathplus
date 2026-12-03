---
name: reflect
description: Review how the character is doing from the scorecard, needs and the judge's ledger, find the weakest objective, retire modules that no longer earn their keep, and propose module changes with claims. Use for a scheduled reflection or after a bad stretch (a stall, an empty quest log, a regressing need).
---

# Reflect

1. **Measure.** `character_scorecard {sample: true}`: read `current`, `needs` (every gap above 0 is
   behind) and `trends` (15/60/240 minutes and all). xp/h and quests/h come first: an empty
   quest log or no quest handed in for hours is the weakest point there is. Then idle share, a need
   whose gap grows, no exploration for hours. Deaths are part of questing at your level (about one
   an hour is normal); they matter when they cost more time than they buy.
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
   reason. A hold-off or cooldown in one of its own modules is such a rule, recorded or not. So is
   every module the task lists as overriding a built-in, wrapping a stock function or keeping a
   blacklist: ask of each whether it still earns its keep, and retire the ones whose lesson has
   passed (a ban set at a lower level, a wrapper around a built-in since fixed). Otherwise: e.g.
   more quests (pick up, accept by default, move to a zone with quests at your level), idle time (a
   goal that keeps blocking), a need (a profession not trained, gear not upgraded). Prefer tuning
   named thresholds over rewriting logic, and removing a module over adding one on top.
5. **Propose (or recommend retiring).** Use `propose_file(path, content, claim)` for continuous
   play-tuning (rotations, pull rules, combat/grinding) with a claim the scorecard can check ("more
   quests per hour", "xp/h up"). The judge decides on xp/h, quests/h, exploration/h, skill/h, idle
   share and needs gap; deaths/h and gold/h are reported but do not decide. For retiring obsolete
   modules or fixing one-off/rare-event bugs that 12-minute ABBA windows cannot measure cleanly,
   recommend the direct edit or deletion in your report for the planner to apply. One trial runs at
   a time; others queue.
6. **Record.** A dated entry in `notes/journal.md`: what you saw (numbers), what you proposed and
   why. If you learnt a procedure, write or improve a skill.
7. **Report** in a few lines: the weakest objectives, the evidence, what you proposed, and what
   the planner should do meanwhile.
