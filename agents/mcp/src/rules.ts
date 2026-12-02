// Self-imposed rules: the constraints an agent sets on itself (a road it will not take, a zone it
// skips, a mob family it refuses, a quest it abandons), each with its reason and when it was set,
// and what playing under it has cost since. This is perception for the planner, nothing more: no
// rule is enforced, judged, expired or removed here. Keeping, revising or dropping one is the
// agent's call; the harness only puts the numbers next to it, and asks for a decision when an
// objective has been flat for a while.
//
// A rule is written where the agent already keeps such things:
// - in a Lua module's header comment, the module that enforces it:
//     -- rule: skip Redridge Mountains | why: 5 deaths in 2 h to Black Dragon Whelps | set: 2026-11-27 16:25
// - or a line of its notes, in the same form: `rule: ... | why: ... | set: ...`.
// `set:` is when the rule was made, not when the line was written: a rule recorded a day after it
// was made gets the day it was made, so its cost covers all the time it has stood.
// Optional fields: `recorded: <date>` (when the line was written, if later), `applies: <what it
// covers>`, `kept: <date> because <reason>` (the last time the agent looked at its cost and chose
// to keep it).
//
// A rule's cost counts from `set` when known, else from when it was recorded (agents/example's
// rule_set without `since`): the cost line then says "since recorded", so a rule made before
// its record does not look cheaper than it was.
//
// A harness that keeps a store of rules (agents/example's rules.json) also knows each rule's
// revisions and every keep: a revised rule's cost counts from the first rule of its chain, and at a
// stall the rules kept or rewritten again and again are shown with the agent's own reasons, so
// every review does not look like the first.
//
// Both example harnesses use this: agents/example (its rule tools, and module headers) and
// agents/omp-example (module headers and notes/rules.md).

import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import type { OpenTrial } from "./judge.ts";
import { score, type Sample } from "./scorecard.ts";

export interface Rule {
  /** A harness's own id for the rule, when it keeps them in a store (agents/example's rules.json). */
  id?: string;
  rule: string;
  why?: string;
  /** When it was made, as written. */
  set?: string;
  /** `set`, parsed (ms since the epoch), when it parses. */
  setAt?: number;
  /** When it was written down, as written (when that is known and may differ from `set`). */
  recorded?: string;
  /** `recorded`, parsed. */
  recordedAt?: number;
  /** What it covers (an area, a mob family, a quest), when the agent said. */
  applies?: string;
  /** Where it lives: the module that enforces it, or the notes it is written in. */
  where?: string;
  /** The last reasoned keep: when, and why (harnesses that keep only the last one). */
  kept?: Keep;
  /** Every reasoned keep along the rule's lineage, oldest first (harnesses that keep a history). */
  keeps?: Keep[];
  /** Where a revised rule comes from: the first rule of its chain of revisions. */
  lineage?: Lineage;
}

/** A reasoned keep: when, why, and what the agent said would make it drop the rule. */
export interface Keep {
  at?: string;
  /** `at`, parsed (ms since the epoch). */
  atMs?: number;
  because: string;
  /** "What would make you drop it", in the agent's words. */
  dropIf?: string;
}

/** A rule's chain of revisions, from its first rule. Its cost and age count from `firstAt`. */
export interface Lineage {
  /** The first rule's id. */
  rootId: string;
  /** The earliest time along the chain (a rule's `set`, or its record), as written. */
  first: string;
  firstAt: number;
  /** When each revision was recorded (ms), oldest first: one for each rule after the first. */
  revisedAt: number[];
}

/** One record of a harness's rule store, for following revisions (agents/example's rules.json). */
export interface RuleStep {
  id: string;
  /** The rule this one revised. */
  replaces?: string;
  /** When it was recorded, as written and parsed. */
  recorded: string;
  recordedAt: number;
  /** When the agent says it made it, as written and parsed. */
  set?: string;
  setAt?: number;
  keeps?: Keep[];
}

/** A rule's chain of revisions, first rule first, ending with `id`: `replaces` followed back to a
 *  rule that revised nothing. A rule dropped for good ends its chain: a rule set later without
 *  `replaces` starts a chain of its own. Empty when `id` is not among the steps. */
export function revisionChain(steps: RuleStep[], id: string): RuleStep[] {
  const byId = new Map(steps.map((s) => [s.id, s]));
  const out: RuleStep[] = [];
  const seen = new Set<string>();
  for (let s = byId.get(id); s && !seen.has(s.id); s = s.replaces === undefined ? undefined : byId.get(s.replaces)) {
    seen.add(s.id);
    out.unshift(s);
  }
  return out;
}

/** The keep history and lineage of a chain's last rule (`revisionChain`): the keeps of every rule
 *  along it, oldest first, and, when it revised anything, where the chain starts: the earliest
 *  `set` or record along it (a `since` the agent gave wins where it is earlier than the first rule). */
export function lineageOf(chain: RuleStep[]): Pick<Rule, "keeps" | "lineage"> {
  const root = chain[0];
  if (!root) return {};
  const keeps = chain.flatMap((s) => s.keeps ?? []).sort((a, b) => (a.atMs ?? 0) - (b.atMs ?? 0));
  const out: Pick<Rule, "keeps" | "lineage"> = keeps.length ? { keeps } : {};
  if (chain.length < 2) return out;
  let first = { text: root.recorded, at: root.recordedAt };
  for (const s of chain) {
    if (s.recordedAt < first.at) first = { text: s.recorded, at: s.recordedAt };
    if (s.set && s.setAt !== undefined && s.setAt < first.at) first = { text: s.set, at: s.setAt };
  }
  return { ...out, lineage: { rootId: root.id, first: first.text, firstAt: first.at, revisedAt: chain.slice(1).map((s) => s.recordedAt) } };
}

/** `2026-11-27 16:25`, `2026-11-27T16:25Z`, `2026-11-27`, `2026-11-27T16:25:10.223+10:00`: ms
 *  since the epoch, or undefined. A date and time with no zone is the machine's local time (how an
 *  agent writes the time it sees). */
export function parseWhen(text: string | undefined): number | undefined {
  const t = text?.trim();
  if (!t) return undefined;
  const m = /^(\d{4}-\d{2}-\d{2})(?:[ T](\d{1,2}:\d{2}(?::\d{2}(?:\.\d+)?)?))?\s*(Z|UTC|[+-]\d{2}:?\d{2})?$/i.exec(t);
  if (!m) return undefined;
  const zone = !m[3] ? "" : /^[+-]/.test(m[3]) ? m[3].replace(/^([+-]\d{2}):?(\d{2})$/, "$1:$2") : "Z";
  const iso = `${m[1]}T${m[2] ? (/^\d:/.test(m[2]) ? `0${m[2]}` : m[2]) : "00:00"}${zone}`;
  const at = Date.parse(iso);
  return Number.isFinite(at) ? at : undefined;
}

const RULE_LINE = /^\s*(?:--+\s*|[-*]\s+)?rule:\s*(.+)$/i;

/** One `rule: ... | why: ... | set: ...` line, or undefined when it is not one. */
export function parseRuleLine(line: string, where?: string): Rule | undefined {
  const m = RULE_LINE.exec(line);
  if (!m?.[1]) return undefined;
  const [head = "", ...fields] = m[1].split(/\s+\|\s+/);
  const rule: Rule = { rule: head.trim() };
  if (!rule.rule) return undefined;
  for (const field of fields) {
    const f = /^\s*(why|set|recorded|applies(?: to)?|kept)\s*:\s*(.*)$/i.exec(field);
    if (!f?.[1]) continue;
    const key = f[1].toLowerCase();
    const value = (f[2] ?? "").trim();
    if (key === "why") rule.why = value;
    else if (key === "set") rule.set = value;
    else if (key === "recorded") rule.recorded = value;
    else if (key.startsWith("applies")) rule.applies = value;
    else if (key === "kept") {
      const k = /^(.*?)\s*\bbecause\b:?\s*(.*)$/i.exec(value);
      rule.kept = k ? { ...(k[1] ? { at: k[1] } : {}), because: k[2] ?? "" } : { because: value };
    }
  }
  const at = parseWhen(rule.set);
  if (at !== undefined) rule.setAt = at;
  const recordedAt = parseWhen(rule.recorded);
  if (recordedAt !== undefined) rule.recordedAt = recordedAt;
  if (where) rule.where = where;
  return rule;
}

/** When a rule's cost counts from: the start of its lineage for a revised rule, else when it was
 *  made, else when it was recorded. */
export function costStart(rule: Rule): number | undefined {
  return rule.lineage?.firstAt ?? rule.setAt ?? rule.recordedAt;
}

/** True when a rule's cost counts only from its record (no `set` date: it may be older). A revised
 *  rule counts from its first rule, and says so. */
export function fromRecordOnly(rule: Rule): boolean {
  return !rule.lineage && rule.setAt === undefined && rule.recordedAt !== undefined;
}

/** The rule lines of a Lua module's header: the comment block at its top. A header line counts
 *  only with a `why:` or `set:` field: modules also describe their own logic as
 *  "-- Rule: out of combat, hp < 90% -> bandage", which is no limit the agent set itself. */
export function rulesInModule(source: string, module: string): Rule[] {
  const out: Rule[] = [];
  for (const line of source.split("\n")) {
    const t = line.trim();
    if (t === "") continue;
    if (!t.startsWith("--")) break;
    const rule = parseRuleLine(t, module);
    if (rule && (rule.why !== undefined || rule.set !== undefined || rule.recorded !== undefined)) out.push(rule);
  }
  return out;
}

// -- A rule store (agents/example's rules.json) -----------------------------------------------------
// Here rather than in agents/example so the console (agents/console/server) reads a store the way
// the harness does, without the harness's own dependencies.

/** A rule the agent set itself (`rules.json`): what, why, when, and what enforces it. Dropped
 *  rules stay in the file, marked, as their history. */
export interface RuleRecord {
  id: number;
  rule: string;
  why: string;
  /** ISO time it was recorded (rule_set was called). */
  set_at: string;
  /** When the agent says it first made the rule, as it gave it (rule_set's `since`): its cost
   *  counts from here. Absent on rules recorded as they were made, and on older records. */
  since?: string;
  applies?: string;
  /** What carries it out: a module, a fact override, a note in MEMORY.md, a habit. */
  enforced_by?: string;
  /** Every reasoned keep, oldest first. */
  keeps?: RuleKeep[];
  /** Older files: the last keep only, read as one keep. */
  kept?: RuleKeep;
  dropped?: { at: string; why: string };
  /** The rule this one revised. */
  replaces?: number;
}

/** A reasoned keep (rule_keep): when, why, and what the agent said would make it drop the rule. */
export interface RuleKeep {
  at: string;
  because: string;
  drop_if?: string;
}

const minute = (iso: string) => `${iso.slice(0, 16).replace("T", " ")}Z`;

export const keepsOf = (r: RuleRecord): RuleKeep[] => r.keeps ?? (r.kept ? [r.kept] : []);

/** A record as a step of its chain of revisions. */
export function ruleStep(r: RuleRecord): RuleStep {
  const sinceAt = parseWhen(r.since);
  return {
    id: String(r.id),
    ...(r.replaces !== undefined ? { replaces: String(r.replaces) } : {}),
    recorded: minute(r.set_at),
    recordedAt: Date.parse(r.set_at),
    ...(r.since && sinceAt !== undefined ? { set: r.since, setAt: sinceAt } : {}),
    keeps: keepsOf(r).map((k) => ({ at: minute(k.at), atMs: Date.parse(k.at), because: k.because, ...(k.drop_if ? { dropIf: k.drop_if } : {}) })),
  };
}

/** A record as the shared rule shape, for the reflection's cost lines. With every record (`all`),
 *  a revision gets its lineage: its cost counts from the first rule of its chain, and the keeps of
 *  the whole chain are its keeps. */
export function sharedRule(r: RuleRecord, all: RuleRecord[] = [r]): Rule {
  const sinceAt = parseWhen(r.since);
  const chain = revisionChain(all.map(ruleStep), String(r.id));
  return {
    id: String(r.id),
    rule: r.rule,
    why: r.why,
    ...(r.since && sinceAt !== undefined ? { set: r.since, setAt: sinceAt } : {}),
    recorded: minute(r.set_at),
    ...(Number.isFinite(Date.parse(r.set_at)) ? { recordedAt: Date.parse(r.set_at) } : {}),
    ...(r.applies ? { applies: r.applies } : {}),
    ...(r.enforced_by ? { where: r.enforced_by } : {}),
    ...lineageOf(chain.length ? chain : [ruleStep(r)]),
  };
}

/** The rule lines anywhere in a notes file. */
export function rulesInNotes(text: string, where: string): Rule[] {
  return text.split("\n").flatMap((line) => parseRuleLine(line, where) ?? []);
}

/** Every module's header rules under the client's modules folder (`<folder>/a/b.lua` is `a.b`). */
export function rulesInFolder(folder: string): Rule[] {
  if (!existsSync(folder)) return [];
  const out: Rule[] = [];
  const walk = (dir: string) => {
    for (const entry of readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      const path = join(dir, entry.name);
      if (entry.isDirectory()) walk(path);
      else if (entry.name.endsWith(".lua")) {
        const module = relative(folder, path).replace(/\.lua$/, "").split(/[\\/]/).join(".");
        try {
          out.push(...rulesInModule(readFileSync(path, "utf8"), module));
        } catch {
          // A file being written: next time.
        }
      }
    }
  };
  walk(folder);
  return out;
}

// -- What a rule has cost --------------------------------------------------------------------------

/** What happened while a rule stood: in-world hours, experience, quests handed in, deaths, and new
 *  zones and subzones (when the source knows them). */
export interface Cost {
  hours: number;
  xp: number;
  quests: number;
  deaths: number;
  places?: number;
}

/** The cost since `from`, from scorecard samples (agents/mcp's scorecard), or undefined without any. */
export function costFromSamples(samples: Sample[], from: number, maxGapMs: number): Cost | undefined {
  const since = samples.filter((s) => s.at >= from);
  if (since.length < 2) return undefined;
  const w = score(since, samples.filter((s) => s.at < from), { maxGapMs });
  return { hours: w.hours, xp: w.xp, quests: w.quests_done, deaths: w.deaths, places: w.new_zones + w.new_subzones };
}

/** The judge's folder, as the MCP server picks it (agents/mcp/src/monitor.ts): WRATHPLUS_JUDGE_DIR,
 *  else `judge` beside the modules folder. */
export function judgeFolder(modulesFolder: string, configured?: string): string {
  return resolve(configured?.trim() || join(modulesFolder, "..", "judge"));
}

/** The samples file of the character sampled most recently in a judge folder (the one playing). */
export function latestSamplesFile(judgeDir: string): string | undefined {
  const dir = join(judgeDir, "characters");
  if (!existsSync(dir)) return undefined;
  let best: { path: string; at: number } | undefined;
  for (const entry of readdirSync(dir)) {
    const path = join(dir, entry, "samples.jsonl");
    try {
      const at = statSync(path).mtimeMs;
      if (!best || at > best.at) best = { path, at };
    } catch {
      // No samples for this character.
    }
  }
  return best?.path;
}

/** A samples file, read fresh (the MCP server appends to it). */
export function readSamples(path: string): Sample[] {
  if (!existsSync(path)) return [];
  return readFileSync(path, "utf8")
    .split("\n")
    .filter(Boolean)
    .flatMap((line) => {
      try {
        return [JSON.parse(line) as Sample];
      } catch {
        return [];
      }
    });
}

const span = (hours: number): string => {
  const minutes = Math.round(hours * 60);
  if (minutes < 60) return `${minutes} min`;
  return `${(minutes / 60).toFixed(1)} h`;
};

const clip = (s: string, n: number): string => (s.length > n ? `${s.slice(0, n - 1)}…` : s);
const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

/** What happened since, in a few words: "0 XP over 9.0 h, 0 quests, 0 deaths, 0 new places". */
export function costText(cost: Cost): string {
  const parts = [
    `${Math.round(cost.xp).toLocaleString("en")} XP over ${span(cost.hours)}`,
    plural(cost.quests, "quest"),
    plural(cost.deaths, "death"),
  ];
  if (cost.places !== undefined) parts.push(plural(cost.places, "new place"));
  return parts.join(", ");
}

/** One line for a rule and its cost (`cost`: measured from `costStart(rule)`):
 *  `rule "no walk south of y -1000" (set 2026-11-26 14:10, why: 2 deaths on the Rockjaw road; in paladin.zonehold) · since: 0 XP over 9.0 h, 0 quests, 0 deaths`.
 *  With no set date but a record date it reads `(recorded 2026-11-28 01:22Z; ...) · since recorded: ...`.
 *  A revised rule reads `(first set 2026-11-28 01:22Z as #1, revised 7 times; ...) · since first set: ...`. */
export function ruleLine(rule: Rule, cost: Cost | undefined): string {
  const label = rule.id ? `#${rule.id}` : "";
  const recordOnly = fromRecordOnly(rule);
  const line = rule.lineage;
  const about = [
    line ? `first set ${line.first} as #${line.rootId}, revised ${plural(line.revisedAt.length, "time")}` : "",
    !line && rule.set ? `set ${rule.set}` : "",
    !line && !rule.set && rule.recorded ? `recorded ${rule.recorded}` : "",
    rule.why ? `why: ${clip(rule.why, 140)}` : "",
    rule.applies ? `applies to ${clip(rule.applies, 80)}` : "",
    rule.where ? `in ${rule.where}` : "",
  ].filter(Boolean);
  const head = `${label ? `${label} ` : ""}rule "${clip(rule.rule, 140)}"${about.length ? ` (${about.join("; ")})` : ""}`;
  const sinceWord = line ? "since first set" : recordOnly ? "since recorded" : "since";
  const since =
    costStart(rule) === undefined
      ? "since: not known (no set date)"
      : cost
        ? `${sinceWord}: ${costText(cost)}`
        : `${sinceWord}: no measurements`;
  const last = rule.keeps?.at(-1) ?? rule.kept;
  const times = (rule.keeps?.length ?? 0) > 1 ? ` ${rule.keeps!.length} times, last` : "";
  const kept = last
    ? ` · kept${times}${last.at ? ` ${last.at}` : ""} because ${clip(last.because, 140)}${last.dropIf ? ` (drop if: ${clip(last.dropIf, 140)})` : ""}`
    : "";
  return `${head} · ${since}${kept}`;
}

// -- Stalls ----------------------------------------------------------------------------------------

/** One reflection or check-in window, as the harness measured it. */
export interface StallWindow {
  minutes: number;
  xp: number;
  quests: number;
  /** False when the window does not count (the client was out of the world for most of it). */
  counted?: boolean;
  /** When the window ended (ms): with it, a stall knows when it began. */
  at?: number;
}

export interface StallOptions {
  /** This many counted windows in a row with no experience is a stall. */
  xpWindows: number;
  /** This many hours in a row of counted windows with no quest handed in is a stall. */
  questHours: number;
  /** A shorter window (a review a death triggered) adds its minutes but is not a window of its
   *  own for `xpWindows`. */
  minWindowMinutes: number;
}

export const STALL_DEFAULTS: StallOptions = { xpWindows: 3, questHours: 4, minWindowMinutes: 10 };

/** What has been flat, and for how long. */
export interface Stall {
  /** Windows in a row with no experience, and their minutes. */
  xpWindows: number;
  xpMinutes: number;
  /** Minutes in a row with no quest handed in. */
  questMinutes: number;
  /** Which objectives crossed their threshold. */
  xp: boolean;
  quests: boolean;
  /** When the flat run began (ms), when the windows carry their times: the earlier start of the
   *  objectives that are flat. */
  since?: number;
}

/** Follows the windows and says when an objective has been flat long enough to ask for a decision. */
export class StallWatch {
  readonly options: StallOptions;
  #xpWindows = 0;
  #xpMinutes = 0;
  #questMinutes = 0;
  #lastAt: number | undefined;
  #xpSince: number | undefined;
  #questSince: number | undefined;

  constructor(options: Partial<StallOptions> = {}) {
    this.options = { ...STALL_DEFAULTS, ...options };
  }

  /** Add a window; the stall it makes, if any. */
  add(w: StallWindow): Stall | undefined {
    const start = this.#lastAt ?? (w.at === undefined ? undefined : w.at - w.minutes * 60_000);
    if (w.at !== undefined) this.#lastAt = w.at;
    if (w.counted === false) return this.current;
    if (w.xp > 0) {
      this.#xpWindows = 0;
      this.#xpMinutes = 0;
      this.#xpSince = undefined;
    } else {
      this.#xpSince ??= start;
      this.#xpMinutes += w.minutes;
      if (w.minutes >= this.options.minWindowMinutes) this.#xpWindows++;
    }
    if (w.quests > 0) {
      this.#questMinutes = 0;
      this.#questSince = undefined;
    } else {
      this.#questSince ??= start;
      this.#questMinutes += w.minutes;
    }
    return this.current;
  }

  get current(): Stall | undefined {
    const xp = this.options.xpWindows > 0 && this.#xpWindows >= this.options.xpWindows;
    const quests = this.options.questHours > 0 && this.#questMinutes >= this.options.questHours * 60;
    if (!xp && !quests) return undefined;
    const starts = [xp ? this.#xpSince : undefined, quests ? this.#questSince : undefined].filter((t) => t !== undefined);
    return {
      xpWindows: this.#xpWindows,
      xpMinutes: this.#xpMinutes,
      questMinutes: this.#questMinutes,
      xp,
      quests,
      ...(starts.length ? { since: Math.min(...starts) } : {}),
    };
  }
}

/** The stall, plainly: "STALL: no experience in your last 18 reviews (9.0 h); no quest handed in
 *  for 9.0 h." `unit` names the windows ("reviews", "check-ins"). */
export function stallText(stall: Stall, unit = "reviews"): string {
  const parts: string[] = [];
  if (stall.xp) parts.push(`no experience in your last ${stall.xpWindows} ${unit} (${span(stall.xpMinutes / 60)})`);
  if (stall.quests) parts.push(`no quest handed in for ${span(stall.questMinutes / 60)}`);
  return `STALL: ${parts.join("; ")}.`;
}

/** What a harness that keeps its rules' history adds to a stall's decision. */
export interface StallHistory {
  /** The rules, with their keeps and lineage (`Rule.keeps`, `Rule.lineage`). */
  rules: Rule[];
  /** Now (ms). */
  now: number;
  /** What the agent recorded keeping at its last stall review, besides rules (its words). */
  lastSaid?: string;
  /** Keeps (and revisions) during the stall that make a rule "kept again": 2 where every keep is
   *  kept, 1 where only the last one is (a `kept:` field). */
  keptAgain?: number;
  /** What the stall is waiting on, as `waitingLines` gives it: trials under way, and holds the
   *  harness can see. Given (even empty), the stall also asks about hold-offs it cannot see. */
  waiting?: Waiting;
}

/** Asked under the trials a stall is waiting on. */
export const TRIAL_QUESTION =
  "Is waiting for this trial worth more than ending the stall? A stall outranks an unfinished trial: you may end it early (end_trial: keep the candidate, put the champion back, or keep the module as it stands) and act now.";

/** Said at every stall of a harness that shows what it waits on: the hold-offs it cannot see. */
export const HOLD_OFFS =
  "A hold-off, cooldown or wait you wrote into your own modules is a rule of your own: if one is holding you here, give it a `-- rule:` line with its why in that module's header, and weigh it in this review like any other rule.";

const xpText = (a: OpenTrial["arms"]["champion"]) =>
  `${a.xpPerHour === null ? "no" : Math.round(a.xpPerHour).toLocaleString("en")} XP/h, ${plural(a.deaths, "death")} over ${plural(a.windows, "window")}`;

/** One line for a trial under way: `trial 92 on move.lakeshire ("hop to Lakeshire"): running 1.4
 *  h, 5 windows scored, 2 of 3 valid pairs; so far champion 700 XP/h, 1 death over 3 windows;
 *  candidate 1,150 XP/h, 0 deaths over 2 windows.` */
export function trialLine(t: OpenTrial, now: number): string {
  const claim = t.claim ? ` ("${clip(t.claim, 120)}")` : "";
  const sofar = t.windows ? `; so far champion ${xpText(t.arms.champion)}; candidate ${xpText(t.arms.candidate)}` : "; no window scored yet";
  return `trial ${t.trial} on ${t.module}${claim}: running ${span((now - t.started) / 3_600_000)}, ${plural(t.windows, "window")} scored, ${t.validPairs} of ${t.pairsNeeded} valid pairs${sofar}.`;
}

export interface Waiting {
  trials: string[];
  holds: string[];
}

/** What a stall is waiting on, a line each: the trials under way and any hold the harness can see
 *  (the goal runner's, as `reason` and seconds). */
export function waitingLines(trials: OpenTrial[], now: number, hold?: { reason: string; waited?: number; remaining?: number }): Waiting {
  const holds: string[] = [];
  if (hold?.reason) {
    const waited = hold.waited === undefined ? "" : `, held ${span(hold.waited / 3600)}`;
    const left = hold.remaining === undefined ? "" : `, ${span(hold.remaining / 3600)} left`;
    holds.push(`the goal runner is on hold "${clip(hold.reason, 140)}"${waited}${left}.`);
  }
  return { trials: trials.map((t) => trialLine(t, now)), holds };
}

/** Said under the rules kept or rewritten again and again during a stall. */
export const STRONGEST_CASE =
  "Keeping it again has not ended the stall. Before you decide, write the strongest case for dropping or loosening it, in one or two sentences; then decide. A keep is still yours to record, but it should name something different from your last keep's reason.";

const stamp = (ms: number) => `${new Date(ms).toISOString().slice(0, 16).replace("T", " ")}Z`;

/** A rule kept or revised at `min` or more reviews since `since` (2 by default; 1 for a harness
 *  that keeps only a rule's last keep, its `kept:` field): what it has been through during the
 *  stall, in the agent's own words. Undefined for any other rule. */
export function keptAgainLine(rule: Rule, since: number, now: number, min = 2): string | undefined {
  const all = rule.keeps ?? (rule.kept ? [{ ...rule.kept, atMs: rule.kept.atMs ?? parseWhen(rule.kept.at) }] : []);
  const keeps = all.filter((k) => k.atMs !== undefined && k.atMs >= since);
  const revised = (rule.lineage?.revisedAt ?? []).filter((t) => t >= since);
  if (keeps.length + revised.length < min) return undefined;
  const first = Math.min(...keeps.map((k) => k.atMs!), ...revised);
  const what = [keeps.length ? `kept ${plural(keeps.length, "time")}` : "", revised.length ? `rewritten ${plural(revised.length, "time")}` : ""]
    .filter(Boolean)
    .join(" and ");
  const label = rule.id ? `#${rule.id} ` : "";
  const over = keeps.length + revised.length > 1 ? `, over ${span((now - first) / 3_600_000)}` : "";
  const out = [`- ${label}"${clip(rule.rule, 100)}": ${keeps.length + revised.length > 1 ? what : keeps.length ? "kept" : "rewritten"} during this stall${over}.`];
  const reasons = all.slice(-2);
  if (reasons.length) {
    const quoted = reasons.map((k) => `"${clip(k.because, 200)}"${k.at ? ` (${k.at})` : ""}`).join("; ");
    out.push(`Your last ${reasons.length === 1 ? "reason" : "reasons"}: ${quoted}.`);
  }
  const dropIf = all.findLast((k) => k.dropIf)?.dropIf;
  if (dropIf) out.push(`You said you would drop it if: "${clip(dropIf, 200)}". Is that true now?`);
  return out.join(" ");
}

/** The decision a stall asks for. The expected answer is a concrete change; keeping things as they
 *  are is the exception, and takes an argument. `keep` says how this harness records a reasoned
 *  keep. With `history` (a harness that keeps its rules' keeps and revisions), each rule kept or
 *  rewritten again and again during this stall is shown with its own reasons, and the agent is
 *  asked for the strongest case against it first. Which change to make is never suggested, and
 *  nothing is enforced: keeping stays possible. */
export function decisionRequest(stall: Stall, keep: string, rules: number, unit = "reviews", history?: StallHistory): string {
  const own =
    rules > 0
      ? " If your own rules are the cause, changing them is the concrete change: revise or drop one of your own rules listed above."
      : "";
  const head = `${stallText(stall, unit)} This is a decision point, and the expected answer is one concrete change that could end the stall: make it now, and name it.${own}`;
  const tail = `Keeping things as they are is the exception, and it takes an argument: ${keep}. "No change" without a reason is not an answer.`;
  const block: string[] = [];
  const waiting = history?.waiting;
  if (waiting) {
    const lines = [...waiting.trials, ...waiting.holds];
    if (lines.length) block.push("What this stall is waiting on:", ...lines.map((l) => `- ${l}`));
    if (waiting.trials.length) block.push(TRIAL_QUESTION);
    block.push(HOLD_OFFS);
  }
  if (history && stall.since !== undefined) {
    const lines = history.rules.flatMap((r) => keptAgainLine(r, stall.since!, history.now, history.keptAgain) ?? []);
    if (lines.length) {
      const how = (history.keptAgain ?? 2) > 1 ? "kept or rewritten again and again" : "kept";
      block.push(`Rules you have ${how} since this stall began (${stamp(stall.since)}):`, ...lines, STRONGEST_CASE);
    }
  }
  if (history?.lastSaid) block.push(`Last stall review you said: "${clip(history.lastSaid, 300)}". If you named a next step there, this review is the time to take it.`);
  return block.length ? `${head}\n${block.join("\n")}\n${tail}` : `${head} ${tail}`;
}
