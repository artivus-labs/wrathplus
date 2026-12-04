// The rules the agent set itself, with what each has cost, and the decision a stall asks for: for
// the check-ins' and reflections' messages. Rules are `-- rule:` lines in the header of the
// module that enforces them, or `rule:` lines in notes/rules.md (agents/mcp/src/rules.ts has the
// format); costs and stalls come from the scorecard's samples, which the MCP server keeps. The
// launcher only reports: keeping, revising or dropping a rule is the planner's call.

import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import {
  costFromSamples,
  costStart,
  decisionRequest,
  fromRecordOnly,
  type Rule,
  ruleLine,
  rulesInFolder,
  rulesInNotes,
  StallWatch,
  type StallOptions,
  waitingLines,
} from "../../mcp/src/rules.ts";
import { EMPTY_QUEST_LOG } from "../../mcp/src/hygiene.ts";
import type { OpenTrial } from "../../mcp/src/judge.ts";
import type { Sample } from "../../mcp/src/scorecard.ts";

export const NOTES_RULES = "notes/rules.md";

/** How a reasoned keep is recorded here, for the decision a stall asks for. */
export const KEEP =
  "add `| kept: <date> because <reason>` to the line of each rule you keep, and a dated `keep: because ...` line in notes/journal.md for anything else you keep";

/** Said with a stall when no rule is recorded. */
export const NO_RULES =
  "You have no rules recorded: if one of your modules or notes holds a limit you set yourself (a zone you skip, a mob family you refuse, a quest you abandon), add a `-- rule: what | why: reason | set: YYYY-MM-DD HH:MM` line to its header comment (or a `rule:` line in notes/rules.md) so its cost is shown here; `set:` is when you made the rule, not today.";

/** Under the rules at a stall, when a rule has `recorded:` but no `set:`. */
export const OLDER_THAN_RECORD =
  "\"since recorded\" counts from when you wrote the rule down. If you made it earlier, add `| set: <when you made it>` to its line.";

/** Every rule: module headers under the modules folder, then notes/rules.md in the working dir. */
export function readRules(modulesFolder: string | undefined, workDir: string): Rule[] {
  const notes = join(workDir, NOTES_RULES);
  return [
    ...(modulesFolder ? rulesInFolder(modulesFolder) : []),
    ...(existsSync(notes) ? rulesInNotes(readFileSync(notes, "utf8"), NOTES_RULES) : []),
  ];
}

/** The journal's last `keep: because ...` line (its date and words), or undefined. */
export function lastKeep(journal: string): string | undefined {
  const line = journal.split("\n").findLast((l) => /\bkeep:\s*because\b/i.test(l));
  return line?.replace(/^\s*[-*]\s+/, "").trim() || undefined;
}

/** The goal runner's hold, if any: Goals.holding() → reason, seconds waited, seconds left. */
export const HOLD_LUA =
  "if not (Goals and Goals.holding) then return nil end local r, w, left = Goals.holding() if not r then return nil end return { reason = r, waited = w, remaining = left }";

/** The hold from HOLD_LUA's answer, or undefined. */
export function holdOf(answer: unknown): Seen["hold"] {
  const a = answer as { ok?: boolean; values?: unknown[] } | undefined;
  const h = (a?.ok ? a.values?.[0] : undefined) as { reason?: unknown; waited?: unknown; remaining?: unknown } | undefined;
  if (!h || typeof h.reason !== "string" || !h.reason) return undefined;
  const n = (v: unknown) => (typeof v === "number" && Number.isFinite(v) ? v : undefined);
  const waited = n(h.waited);
  const remaining = n(h.remaining);
  return { reason: h.reason, ...(waited === undefined ? {} : { waited }), ...(remaining === undefined ? {} : { remaining }) };
}

/** What else the harness can see at a review: the judge's trials under way, the goal runner's hold,
 *  the journal's last reasoned keep, and the modules that override built-ins or wrap stock
 *  functions (agents/mcp/src/hygiene.ts `overrideLines`). */
export interface Seen {
  trials?: OpenTrial[];
  overrides?: string[];
  inventory?: string;
  hold?: { reason: string; waited?: number; remaining?: number };
  lastKeep?: string;
}

/** What a check-in or reflection message adds: each rule with its cost, and a stall's decision. */
export interface Review {
  rules: string[];
  /** The modules that override built-ins, wrap stock functions or keep blacklists, with their age. */
  overrides?: string[];
  /** One-line module sprawl / unused-file summary when the scripts folder is growing large. */
  inventory?: string;
  /** Worn gear's wear when anything is broken or under 20% (agents/mcp/src/gear.ts). */
  gear?: string;
  /** At a stall with an empty quest log: says so plainly. */
  questLog?: string;
  /** Under the rules at a stall: a rule whose cost counts only from its record. */
  note?: string;
  decision?: string;
}

/** Follows the check-in windows on the scorecard and builds each message's review. */
export class Reviewer {
  readonly stalls: StallWatch;
  #since: number;

  constructor(
    stall: Partial<StallOptions>,
    now: number,
    /** A gap between samples longer than this is time away (the MCP server's own rule). */
    readonly maxGapMs = 90_000,
  ) {
    this.stalls = new StallWatch(stall);
    this.#since = now;
  }

  /** The review for a window ending `now`, from the samples (all of them; empty without the
   *  scorecard), the rules, and at a stall what it is waiting on (`seen`). */
  review(samples: Sample[], rules: Rule[], now: number, seen: Seen = {}): Review {
    const window = costFromSamples(samples, this.#since, this.maxGapMs);
    const wallMinutes = (now - this.#since) / 60_000;
    this.#since = now;
    // Mostly out of the world (or no scorecard): it neither counts toward a stall nor ends one.
    const minutes = (window?.hours ?? 0) * 60;
    const stall = this.stalls.add({
      minutes,
      xp: window?.xp ?? 0,
      quests: window?.quests ?? 0,
      counted: window !== undefined && minutes * 2 >= wallMinutes,
      at: now,
    });
    const lines = rules.map((r) => {
      const from = costStart(r);
      return ruleLine(r, from === undefined ? undefined : costFromSamples(samples, from, this.maxGapMs));
    });
    const overrides = seen.overrides?.length ? { overrides: seen.overrides } : {};
    const inventory = seen.inventory ? { inventory: seen.inventory } : {};
    if (!stall) return { rules: lines, ...overrides, ...inventory };
    const last = samples.at(-1);
    const empty = last && Object.keys(last.quests ?? {}).length === 0 ? { questLog: EMPTY_QUEST_LOG } : {};
    // Only the last keep of each rule is kept (its `kept:` field): one during the stall counts.
    const decision = decisionRequest(stall, KEEP, rules.length, "check-ins", {
      rules,
      now,
      keptAgain: 1,
      waiting: waitingLines(seen.trials ?? [], now, seen.hold),
      ...(seen.lastKeep ? { lastSaid: seen.lastKeep } : {}),
    });
    return {
      rules: lines,
      ...overrides,
      ...inventory,
      ...empty,
      ...(rules.some(fromRecordOnly) ? { note: OLDER_THAN_RECORD } : {}),
      decision: rules.length ? decision : `${decision} ${NO_RULES}`,
    };
  }
}
