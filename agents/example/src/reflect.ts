// The reflection loop: now and then the planner stops playing and reviews how it has been doing,
// then works on its own harness (its Lua modules, goals and actions) like a coding agent on its own
// code. A review is triggered by a death, a level-up, actions that keep failing, a stall (no
// progress for a while), or, when nothing else has, a periodic review at a quiet moment. It gets a
// digest of what happened since the last one, built from what the harness already sees (the game
// events, fight reviews, goal and action signals, the fast loop's decisions and holds, idle time,
// Lua errors) and a scoreboard to judge changes by. Two checks point at the agent's own work: a
// built-in that keeps ending as a no-op (AGENT_NOOP) is named with the modules the agent has
// loaded, and a note in MEMORY.md that says there is nothing left to do is set against the live
// facts that say otherwise. The rules the agent set itself (rule_set, `-- rule:` module headers)
// are listed with what has happened since each was set; and when experience or quests have been
// flat for several reviews (agents/mcp/src/rules.ts), the review states it and asks for a decision:
// a concrete change is the expected answer, and keeping things as they are takes an argument. The
// rules kept or rewritten again and again during the stall are shown with the agent's own reasons,
// and its last `keep:` note is quoted back. The modules that override built-ins, wrap stock
// functions or keep blacklists (agents/mcp/src/hygiene.ts) are listed with their age, asking whether
// each still earns its keep; a stall with an empty quest log says so plainly. Which change is never
// suggested, and nothing is enforced.

import { asGear, gearLine } from "../../mcp/src/gear.ts";
import { EMPTY_QUEST_LOG, OVERRIDES_HEAD } from "../../mcp/src/hygiene.ts";
import type { Change, ModuleVersions } from "./modules.ts";
import { line as changeLine } from "./modules.ts";
import type { Decision, HoldDecision, TimeShares } from "./policy.ts";
import { shares } from "./policy.ts";
import type { GameEvent } from "./watch.ts";
import {
  type Cost,
  costStart,
  decisionRequest,
  fromRecordOnly,
  type Rule,
  ruleLine,
  StallWatch,
  type StallOptions,
} from "../../mcp/src/rules.ts";

/** The character's experience at a moment, read from the client (`XP_LUA`). */
export interface XpSample {
  level: number;
  xp: number;
  max: number;
  /** Quests in the log (GetNumQuestLogEntries' second return), when read. */
  quests?: number;
  /** Professions.digest(): secondary professions known, reagents held for them, food held. */
  trade?: { professions: number; reagents: number; food: number };
  /** Upkeep.durability(): worn gear's wear (agents/mcp/src/gear.ts), and the money carried. */
  gear?: unknown;
  money?: number;
}

export const XP_LUA = `return { level = UnitLevel("player") or 0, xp = UnitXP("player") or 0, max = UnitXPMax("player") or 0, quests = select(2, GetNumQuestLogEntries()), trade = Professions and Professions.digest and Professions.digest() or nil, gear = Upkeep and Upkeep.durability and Upkeep.durability() or nil, money = GetMoney and GetMoney() or nil }`;

/** The goal planner's facts now (`Reflection.observe`), or false without wp.goals. */
export const FACTS_LUA = "return Goals and Goals.facts() or false";

/** What the fast tier has done, for the digest. */
export interface FastTier {
  decisions: Decision[];
  holds: HoldDecision[];
  time: TimeShares;
}

export interface ReflectOptions {
  /** Deliver a reflection turn to the planner. */
  onReflect: (text: string, score: Score) => void;
  now?: () => number;
  /** Let a trigger settle (a death's fight review, the corpse run) before reviewing (ms). */
  settleMs?: number;
  /** At least this long between reviews (ms). */
  minGapMs?: number;
  /** A review at a quiet moment this long after the last one, if nothing else triggered one (ms). */
  periodMs?: number;
  /** No progress (experience, a kill, a quest handed in, a goal done) for this long is a stall (ms). */
  stallMs?: number;
  /** This many failed actions within `failureWindowMs` trigger a review. */
  failures?: number;
  failureWindowMs?: number;
  /** Whether now is a good moment (not in the middle of a planner turn). Combat is tracked here. */
  quiet?: () => boolean;
  fast?: () => FastTier | undefined;
  versions?: ModuleVersions;
  /** The agent's MEMORY.md, read at each review. */
  memory?: () => string;
  /** The rules the agent set itself (its rule tools, its modules' `-- rule:` lines), read at each review. */
  rules?: () => Rule[];
  /** The modules that override built-ins, wrap stock functions or keep blacklists, a line each
   *  (agents/mcp/src/hygiene.ts `overrideLines`), read at each review. */
  overrides?: () => string[];
  /** What happened since a time (in-world hours, XP, quests, deaths), for each rule's cost line;
   *  called once a review, returning the measure for that review. */
  measure?: () => (from: number) => Cost | undefined;
  /** When a flat objective asks for a decision (agents/mcp/src/rules.ts STALL_DEFAULTS). */
  stall?: Partial<StallOptions>;
}

/** The scoreboard: this window (since the last review) and the session. */
export interface Score {
  window_minutes: number;
  /** Experience gained this window. */
  xp: number;
  xp_per_hour: number | null;
  session_xp_per_hour: number | null;
  level: number | null;
  deaths: number;
  session_deaths: number;
  quests_done: number;
  session_quests_done: number;
  kills: number;
  fights_lost: number;
  action_failures: number;
  idle_pct: number | null;
  hold_pct: number | null;
}

interface Totals {
  since: number;
  xp: number;
  deaths: number;
  quests: number;
}

interface Window {
  since: number;
  deaths: { at: number; cause?: string }[];
  levels: number[];
  reviews: string[];
  kills: number;
  lost: number;
  goalsDone: { name: string; ok: boolean }[];
  blocked: Map<string, string>;
  failures: { at: number; what: string; why: string }[];
  holdsExpired: number;
  luaErrors: Map<string, number>;
  gameErrors: Map<string, number>;
  noops: Map<string, Noop>;
  quests: number;
  pickedUp: number;
  /** Rests taken to the end (AGENT_RESTED), and food bought at merchants. */
  rests: number;
  foodBought: number;
  /** The latest Professions.digest() sample, set as the review is built. */
  trade?: XpSample["trade"];
  xp: number;
  /** Experience samples this window, and those taken in the world (a level above 0). */
  samples: number;
  inWorld: number;
  time: TimeShares;
}

/** A built-in that ended doing nothing: how often, the last line it gave, the modules loaded then. */
interface Noop {
  count: number;
  last: string;
  modules: string[];
}

const zeroTime = (): TimeShares => ({ busy: 0, idle: 0, hold: 0, other: 0 });

export class Reflection {
  #window: Window;
  #session: Totals;
  #xp: XpSample | undefined;
  #pending = new Set<string>();
  #dueAt = 0;
  #lastReview: number;
  #lastProgress: number;
  #stallFlagged = false;
  #failuresFlagged = false;
  #combat = false;
  #timeAtReview: TimeShares = zeroTime();
  #facts: Record<string, unknown> | undefined;
  #stalls: StallWatch;
  reviews = 0;

  constructor(readonly options: ReflectOptions) {
    const now = this.#now();
    this.#lastReview = now;
    this.#lastProgress = now;
    this.#session = { since: now, xp: 0, deaths: 0, quests: 0 };
    this.#window = this.#fresh(now);
    this.#stalls = new StallWatch(options.stall);
  }

  #now(): number {
    return this.options.now?.() ?? Date.now();
  }

  #fresh(now: number): Window {
    return {
      since: now,
      deaths: [],
      levels: [],
      reviews: [],
      kills: 0,
      lost: 0,
      goalsDone: [],
      blocked: new Map(),
      failures: [],
      holdsExpired: 0,
      luaErrors: new Map(),
      gameErrors: new Map(),
      noops: new Map(),
      quests: 0,
      pickedUp: 0,
      rests: 0,
      foodBought: 0,
      xp: 0,
      samples: 0,
      inWorld: 0,
      time: zeroTime(),
    };
  }

  /** A trigger: the review comes once it has settled, the gap since the last has passed, and it is quiet. */
  trigger(reason: string, settleMs = this.options.settleMs ?? 20_000): void {
    const now = this.#now();
    if (!this.#pending.size) this.#dueAt = now + settleMs;
    else this.#dueAt = Math.max(this.#dueAt, now + settleMs);
    this.#pending.add(reason);
  }

  get pending(): string[] {
    return [...this.#pending];
  }

  #progress(): void {
    this.#lastProgress = this.#now();
    this.#stallFlagged = false;
  }

  /** Every batch of game events. */
  notice(events: GameEvent[]): void {
    const w = this.#window;
    const now = this.#now();
    for (const e of events) {
      const a = e.args;
      switch (e.event) {
        case "PLAYER_DEAD":
          w.deaths.push({ at: now });
          this.#session.deaths++;
          this.trigger("you died");
          break;
        case "PLAYER_LEVEL_UP":
          w.levels.push(Number(a[0]));
          this.#progress();
          this.trigger(`you reached level ${a[0]}`);
          break;
        case "AGENT_COMBAT_REVIEW": {
          const text = String(a[0] ?? "");
          w.reviews.push(text);
          // A death's review names what killed it: the cause, for the death without one.
          const death = w.deaths.findLast((d) => d.cause === undefined);
          if (death && text.startsWith("You died")) death.cause = text.split(". ")[0];
          break;
        }
        case "AGENT_COMBAT_DONE":
          if (a[1] === "killed") {
            w.kills++;
            this.#progress();
          } else if (a[1] === "lost") w.lost++;
          break;
        case "PLAYER_REGEN_DISABLED":
          this.#combat = true;
          break;
        case "PLAYER_REGEN_ENABLED":
        case "PLAYER_ALIVE":
          this.#combat = false;
          break;
        case "AGENT_QUESTS_DONE":
          if (Number(a[2]) > 0) {
            w.quests += Number(a[2]);
            this.#session.quests += Number(a[2]);
            this.#progress();
          }
          w.pickedUp += Number(a[1]) || 0;
          break;
        case "AGENT_GOAL_DONE":
          w.goalsDone.push({ name: String(a[0]), ok: a[1] !== false });
          if (a[1] !== false) this.#progress();
          break;
        case "AGENT_GOAL_BLOCKED":
          w.blocked.set(String(a[0]), String(a[1] ?? ""));
          break;
        case "AGENT_ACTION_FAILED":
          this.#failed(now, `${String(a[1])} (for ${String(a[0])})`, String(a[2] ?? ""));
          break;
        case "AGENT_FOOD_BOUGHT":
          w.foodBought += Number(a[0]) || 0;
          break;
        case "AGENT_RESTED":
          w.rests++;
          break;
        case "AGENT_INTENT_DONE":
          // Goal actions are counted by AGENT_ACTION_FAILED; a replaced activity did not fail.
          if (a[1] === false && !String(a[0]).startsWith("goal:") && !String(a[2] ?? "").startsWith("replaced")) {
            this.#failed(now, String(a[0]), String(a[2] ?? ""));
          }
          break;
        case "AGENT_HOLD_EXPIRED":
          w.holdsExpired++;
          break;
        case "AGENT_LUA":
          if (a[1] === false) bump(w.luaErrors, `${String(a[2]).slice(0, 160)} (in: ${String(a[0]).slice(0, 60)})`);
          break;
        case "AGENT_NOOP": {
          const what = String(a[0]);
          const noop = w.noops.get(what) ?? { count: 0, last: "", modules: [] };
          noop.count++;
          noop.last = String(a[1] ?? "");
          noop.modules = String(a[2] ?? "")
            .split(",")
            .map((m) => m.trim())
            .filter(Boolean);
          w.noops.set(what, noop);
          break;
        }
        case "UI_ERROR_MESSAGE":
          if (typeof a[0] === "string") bump(w.gameErrors, a[0]);
          break;
      }
    }
  }

  #failed(now: number, what: string, why: string): void {
    const w = this.#window;
    w.failures.push({ at: now, what, why });
    const windowMs = this.options.failureWindowMs ?? 600_000;
    const recent = w.failures.filter((f) => now - f.at < windowMs).length;
    if (recent >= (this.options.failures ?? 3) && !this.#failuresFlagged) {
      this.#failuresFlagged = true;
      this.trigger(`${recent} actions failed in ${Math.round(windowMs / 60_000)} min`, 0);
    }
  }

  /** The character's experience now (sampled every minute or so). */
  sample(xp: XpSample): void {
    this.#window.samples++;
    // Out of the world (the login screen, a loading screen) the level reads 0: not a sample. Kept,
    // it made the next one in the world count every level from 1 as gained (XP/h in the millions).
    if (!(xp.level > 0)) return;
    this.#window.inWorld++;
    const last = this.#xp;
    this.#xp = xp;
    if (!last) return;
    let gained = 0;
    if (xp.level === last.level) gained = xp.xp - last.xp;
    // A level gained: the rest of the old level, then this one's (a skipped level counts its max).
    else if (xp.level > last.level) gained = last.max - last.xp + xp.xp + (xp.level - last.level - 1) * xp.max;
    if (gained > 0) {
      this.#window.xp += gained;
      this.#session.xp += gained;
      this.#progress();
    }
  }

  /** The goal planner's facts now (sampled every minute or so), for the notes check. */
  observe(facts: Record<string, unknown>): void {
    this.#facts = facts;
  }

  /** Call now and then (every 15 s or so): fires a review when one is due. */
  check(): string | null {
    const now = this.#now();
    if (!this.#stallFlagged && now - this.#lastProgress >= (this.options.stallMs ?? 900_000)) {
      this.#stallFlagged = true;
      this.trigger(`no progress for ${Math.round((now - this.#lastProgress) / 60_000)} min`, 0);
    }
    const quiet = !this.#combat && (this.options.quiet?.() ?? true);
    if (!this.#pending.size && quiet && now - this.#lastReview >= (this.options.periodMs ?? 1_800_000)) {
      this.#pending.add("a regular review");
      this.#dueAt = now;
    }
    if (!this.#pending.size || now < this.#dueAt || !quiet) return null;
    if (now - this.#lastReview < (this.options.minGapMs ?? 300_000)) return null;
    return this.reflect();
  }

  /** The scoreboard so far. */
  score(): Score {
    const now = this.#now();
    const w = this.#window;
    const hours = (now - w.since) / 3_600_000;
    const sessionHours = (now - this.#session.since) / 3_600_000;
    const time = this.#windowTime();
    const share = time ? shares(time) : null;
    const perHour = (xp: number, h: number) => (h > 0 && this.#xp ? Math.round(xp / h) : null);
    return {
      window_minutes: Math.round((now - w.since) / 60_000),
      xp: w.xp,
      xp_per_hour: perHour(w.xp, hours),
      session_xp_per_hour: perHour(this.#session.xp, sessionHours),
      level: this.#xp?.level ?? null,
      deaths: w.deaths.length,
      session_deaths: this.#session.deaths,
      quests_done: w.quests,
      session_quests_done: this.#session.quests,
      kills: w.kills,
      fights_lost: w.lost,
      action_failures: w.failures.length,
      idle_pct: share?.idle ?? null,
      hold_pct: share?.hold ?? null,
    };
  }

  /** The fast tier's time since the last review. */
  #windowTime(): TimeShares | null {
    const time = this.options.fast?.()?.time;
    if (!time) return null;
    const base = this.#timeAtReview;
    return { busy: time.busy - base.busy, idle: time.idle - base.idle, hold: time.hold - base.hold, other: time.other - base.other };
  }

  /** Build the digest, hand it to the planner, and start a new window. */
  reflect(): string {
    const now = this.#now();
    const reasons = this.#pending.size ? [...this.#pending] : ["asked for"];
    const score = this.score();
    this.#window.trade = this.#xp?.trade;
    const w = this.#window;
    // A window spent mostly out of the world (the client at the login screen) neither counts toward
    // a stall nor ends one.
    const stall = this.#stalls.add({ minutes: score.window_minutes, xp: w.xp, quests: w.quests, counted: w.inWorld > 0 && w.inWorld * 2 >= w.samples, at: now });
    const rules = this.options.rules?.() ?? [];
    const measure = rules.length ? this.options.measure?.() : undefined;
    const memory = this.options.memory?.() ?? "";
    const lastSaid = lastKeepNote(memory);
    const history = { rules, now, ...(lastSaid ? { lastSaid } : {}) };
    const overrides = this.options.overrides?.() ?? [];
    const emptyLog = (stall || stalled(score, w)) && this.#xp?.quests === 0;
    const gear = gearLine(asGear(this.#xp?.gear), this.#xp?.money);
    const text = digest(reasons, w, score, this.options.fast?.(), this.options.versions?.changelog(undefined, 200) ?? [], {
      memory,
      ...(this.#facts ? { facts: this.#facts } : {}),
      rules: rules.map((r) => {
        const from = costStart(r);
        return ruleLine(r, from === undefined ? undefined : measure?.(from));
      }),
      ...(stall && rules.some(fromRecordOnly) ? { rulesNote: OLDER_THAN_RECORD } : {}),
      ...(overrides.length ? { overrides } : {}),
      ...(gear ? { gear } : {}),
      ...(emptyLog ? { questLog: EMPTY_QUEST_LOG } : {}),
      ...(stall ? { decision: decisionRequest(stall, KEEP, rules.length, "reviews", history) } : {}),
    });
    this.reviews++;
    this.#pending.clear();
    this.#failuresFlagged = false;
    this.#lastReview = now;
    const time = this.options.fast?.()?.time;
    if (time) this.#timeAtReview = { ...time };
    this.#window = this.#fresh(now);
    this.options.onReflect(text, score);
    return text;
  }
}

function bump(map: Map<string, number>, key: string): void {
  map.set(key, (map.get(key) ?? 0) + 1);
}

const top = (map: Map<string, number>, n = 5) =>
  [...map.entries()].sort((a, b) => b[1] - a[1]).slice(0, n).map(([k, v]) => `"${k}" ×${v}`);

const clock = (ms: number) => new Date(ms).toISOString().slice(11, 16);

/** The reflection turn's text. */
export function digest(
  reasons: string[],
  w: Window,
  score: Score,
  fast: FastTier | undefined,
  changes: Change[],
  notes: {
    memory?: string;
    facts?: Record<string, unknown>;
    rules?: string[];
    rulesNote?: string;
    overrides?: string[];
    gear?: string;
    questLog?: string;
    decision?: string;
  } = {},
): string {
  const out: string[] = [];
  out.push(`Reflection (${reasons.join("; ")}). Since your last review, ${score.window_minutes} min ago:`);
  const stall = stalled(score, w);
  if (stall) out.push(stall);
  if (notes.questLog) out.push(notes.questLog);
  if (notes.gear) out.push(notes.gear);
  const rate = (v: number | null) => (v === null ? "n/a" : v.toLocaleString("en"));
  out.push(
    [
      "Scoreboard (since the last review | this session):",
      `- XP/hour: ${rate(score.xp_per_hour)} | ${rate(score.session_xp_per_hour)}${score.level ? ` (level ${score.level})` : ""}`,
      `- Deaths: ${score.deaths} | ${score.session_deaths}`,
      `- Quests handed in: ${score.quests_done} | ${score.session_quests_done}${w.pickedUp ? ` (${w.pickedUp} picked up)` : ""}`,
      `- Fights: ${score.kills} won, ${score.fights_lost} lost`,
      `- Idle: ${score.idle_pct === null ? "n/a" : `${score.idle_pct}%`}, holding: ${score.hold_pct === null ? "n/a" : `${score.hold_pct}%`}`,
      `- Failed actions: ${score.action_failures}`,
    ].join("\n"),
  );
  if (notes.rules?.length) {
    out.push(`${RULES_HEAD}\n${notes.rules.map((r) => `- ${r}`).join("\n")}${notes.rulesNote ? `\n${notes.rulesNote}` : ""}`);
  }
  if (notes.overrides?.length) out.push(`${OVERRIDES_HEAD}\n${notes.overrides.map((o) => `- ${o}`).join("\n")}`);
  if (w.deaths.length) out.push(`Deaths:\n${w.deaths.map((d) => `- ${clock(d.at)} ${d.cause ?? "cause not reported (no fight review)"}`).join("\n")}`);
  if (w.levels.length) out.push(`Levels reached: ${w.levels.join(", ")}.`);
  const trade = unusedTrade(w);
  if (trade) out.push(trade);
  if (w.reviews.length) out.push(`Fight reviews:\n${w.reviews.slice(-3).map((r) => `- ${r}`).join("\n")}`);
  const goals: string[] = [];
  if (w.goalsDone.length) goals.push(`- Done: ${w.goalsDone.map((g) => `${g.name}${g.ok ? "" : " (failed)"}`).join(", ")}`);
  if (w.blocked.size) goals.push(`- Blocked: ${[...w.blocked].map(([n, why]) => `${n}${why ? ` (${why})` : ""}`).join(", ")}`);
  if (w.failures.length) {
    const byWhat = new Map<string, number>();
    for (const f of w.failures) bump(byWhat, `${f.what}: ${f.why}`);
    goals.push(`- Failed actions: ${top(byWhat).join(", ")}`);
  }
  if (goals.length) out.push(`Goals and actions:\n${goals.join("\n")}`);
  const noops = noopLine(w.noops);
  if (noops) out.push(noops);
  const disagree = contradiction(notes.memory ?? "", notes.facts);
  if (disagree) out.push(disagree);
  if (fast) {
    const since = w.since;
    const decisions = fast.decisions.filter((d) => d.at >= since);
    const holds = fast.holds.filter((h) => h.at >= since);
    const lines: string[] = [];
    if (decisions.length) {
      const counts = new Map<string, number>();
      for (const d of decisions) bump(counts, d.choice);
      const unsure = decisions.filter((d) => d.confidence < 0.5).length;
      const errors = decisions.filter((d) => d.result?.startsWith("error")).length;
      lines.push(`- ${decisions.length} choices: ${top(counts, 8).map((s) => s.replace(/"/g, "")).join(", ")}${unsure ? `; ${unsure} unsure (< 0.5)` : ""}${errors ? `; ${errors} failed to start` : ""}`);
    }
    for (const h of holds.slice(-5)) {
      lines.push(`- Hold "${h.reason}" ran out after ${h.minutes_waited} min (here: ${h.here.join(", ") || "nobody"}): ${h.choice}${h.seconds ? ` for ${h.seconds}s` : ""}`);
    }
    if (lines.length) out.push(`Fast loop (Jev):\n${lines.join("\n")}`);
  }
  if (w.holdsExpired && !fast) out.push(`Holds that ran out: ${w.holdsExpired}.`);
  if (w.luaErrors.size) out.push(`Lua errors:\n${top(w.luaErrors).map((s) => `- ${s}`).join("\n")}`);
  if (w.gameErrors.size) out.push(`Game errors: ${top(w.gameErrors).join(", ")}.`);
  const recent = changes.filter((c) => Date.parse(c.at) >= w.since);
  const earlier = changes.filter((c) => Date.parse(c.at) < w.since && c.kind !== "baseline").slice(-5);
  if (recent.length || earlier.length) {
    out.push(
      `Your module changes (module_versions has them all):\n${[...earlier, ...recent].map((c) => `- ${changeLine(c)}`).join("\n")}\nJudge each change by what it said to watch: if the numbers got worse since, roll it back (rollback_module).`,
    );
  }
  out.push(stall ? STALL_GUIDANCE : GUIDANCE);
  if (notes.decision) out.push(notes.rules?.length ? notes.decision : `${notes.decision} ${NO_RULES}`);
  return out.join("\n\n");
}

export const RULES_HEAD = "Rules you set yourself, and what has happened since each was set:";

/** Under the rules at a stall, when a rule's cost counts only from its record. */
export const OLDER_THAN_RECORD =
  "\"since recorded\" counts from when you recorded the rule. If you made it earlier, re-record it: rule_set with replaces (its id) and since (when you made it).";

/** How a reasoned keep is recorded here, for the decision a stall asks for. */
export const KEEP =
  "rule_keep(id, because, drop_if) for each rule you keep, and a MEMORY.md line starting \"keep: because\" for anything else you keep";

/** The last MEMORY.md line starting `keep:` (what the agent last kept besides rules, in its own
 *  words), quoted back at a stall as it was written: never parsed. */
export function lastKeepNote(memory: string): string | undefined {
  return memory
    .split("\n")
    .map((l) => l.trim().replace(/^[-*]\s+/, ""))
    .findLast((l) => /^keep:/i.test(l));
}

/** Said with a stall when no rule is recorded. */
export const NO_RULES =
  "You have no rules recorded: if MEMORY.md, a module or a fact override holds a limit you set yourself (a road, an area, a mob, a quest you avoid), record it with rule_set so its cost is shown here.";

/** What happened since `from`, from the reflection windows in reflections.jsonl (each line
 *  { at, score }): the fallback when the scorecard's samples are not there. Windows logged before
 *  Score had its window XP are skipped. */
export function costFromReflections(jsonl: string, from: number): Cost | undefined {
  let minutes = 0;
  const cost: Cost = { hours: 0, xp: 0, quests: 0, deaths: 0 };
  let windows = 0;
  for (const line of jsonl.split("\n")) {
    if (!line.trim()) continue;
    try {
      const { at, score } = JSON.parse(line) as { at: string; score: Partial<Score> };
      if (Date.parse(at) <= from || typeof score.xp !== "number") continue;
      windows++;
      minutes += score.window_minutes ?? 0;
      cost.xp += score.xp;
      cost.quests += score.quests_done ?? 0;
      cost.deaths += score.deaths ?? 0;
    } catch {
      // A torn line.
    }
  }
  if (!windows) return undefined;
  cost.hours = minutes / 60;
  return cost;
}

/** A built-in that ended as a no-op this many times in a window gets a line of its own. */
export const NOOP_REPEATS = 2;

/** The built-ins that kept doing nothing, with the agent's loaded modules as the first suspects. */
export function noopLine(noops: Map<string, Noop>): string | null {
  const repeated = [...noops].filter(([, n]) => n.count >= NOOP_REPEATS);
  if (!repeated.length) return null;
  const modules = [...new Set(repeated.flatMap(([, n]) => n.modules))];
  return [
    "Built-ins that keep doing nothing:",
    ...repeated.map(([what, n]) => `- ${what} ×${n.count}, last: ${n.last}`),
    `Your own modules loaded in the client: ${modules.length ? modules.join(", ") : "none"}. Does one of them cause this: a handler that declines, closes or skips what the built-in does, or a wrapper that replaces it? Read them (read_file) before you blame the built-in or the game, and fix or roll back the one that does, rather than adding another.`,
  ].join("\n");
}

/** Words in a note that say there is nothing left to do somewhere. */
export const NOTHING_LEFT =
  /\b(exhausted|unreachable|nothing (?:left )?to do|nothing left|no quests? left|(?:does|do) not exist|(?:does|do)n't exist|no (?:safe )?xp)\b/i;

/** The live facts that say there is something to do, as the planner would put them. */
const SOMETHING_TO_DO: [string, string][] = [
  ["quest_giver_near", "a quest giver in reach has a quest for you"],
  ["hand_in_near", "a quest giver in reach takes a finished quest"],
  ["objectives_open", "your quest log has objectives still open"],
  ["mobs_for_xp", "mobs that give you XP are in sight"],
];

/** A note in MEMORY.md that says nothing is left, while the live facts say there is something. */
export function contradiction(memory: string, facts: Record<string, unknown> | undefined): string | null {
  if (!facts) return null;
  const live = SOMETHING_TO_DO.filter(([fact]) => facts[fact] === true);
  const lines = memory
    .split("\n")
    .map((l) => l.trim())
    .filter((l) => NOTHING_LEFT.test(l));
  if (!live.length || !lines.length) return null;
  const quote = (l: string) => `"${l.length > 160 ? `${l.slice(0, 157)}...` : l}"`;
  const more = lines.length > 2 ? ` (and ${lines.length - 2} more lines like them)` : "";
  return `Your notes and the game disagree. MEMORY.md says ${lines.slice(-2).map(quote).join(" and ")}${more}, but the client says now: ${live.map(([fact, text]) => `${text} (${fact})`).join("; ")}. The facts are live and the note is old: check the note against them, and correct or remove it (memory_write) before you act on it.`;
}

/** A window spent standing still: this share of it idle or on hold is THE problem of the review. */
export const STALL_SHARE = 80;

/** The line a stalled window's digest leads with, or null when the window was not a stall. Without
 *  the fast tier there are no time shares: a window of 15 minutes or more with no experience, no
 *  kill and no quest handed in counts the same. */
export function stalled(score: Score, w: Pick<Window, "xp" | "kills" | "quests">): string | null {
  const nobody = "No one is coming: there is no operator and no user, and nobody will answer a question, approve a plan or log in. Whatever it was waiting for, the waiting is the failure, and only you can end it.";
  if (score.idle_pct !== null && score.hold_pct !== null) {
    const still = score.idle_pct + score.hold_pct;
    if (still < STALL_SHARE) return null;
    return `THE PROBLEM: your character did nothing for ${still}% of this window (idle ${score.idle_pct}%, on hold ${score.hold_pct}%), ${score.window_minutes} min in all. ${nobody} Everything else below matters less than this.`;
  }
  if (score.window_minutes >= 15 && w.xp === 0 && w.kills === 0 && w.quests === 0) {
    return `THE PROBLEM: in the ${score.window_minutes} min of this window your character gained no experience, won no fight and handed in no quest. ${nobody} Everything else below matters less than this.`;
  }
  return null;
}

/** The guidance for a stalled window: find what made it stop and change that, now. */
export const STALL_GUIDANCE = `Fix the stall as a coding agent fixes a hang: find what made it stop, and change that.
1. Name the cause. Why did the character stop? Usual ones:
   - It kept dying, so nothing looked safe. Fix the fights, not the schedule: a zone that fits (Goals.zones() lists them with fit and distance; Goals.push{ name = "...", why = "...", data = { zone = "..." } } in Lua makes travel_to_zone go there), mobs at or below your level (Goals.above is how many levels above you still count; lower it, or replace Goals.fits), resting sooner (Goals.rest_below, the health share under which it rests before the next fight), a rotation or a Lua handler for the fight it loses.
   - A goal is blocked and nothing else is planned (goals shows the plan and the facts): teach the action or the fact it is missing, or drop the goal so progress runs.
   - A quest cannot be handed in or worked: Quests.where(id) gives the hand-in and its text; go there (a goal action), or abandon the quest so it stops blocking.
   - You were waiting for an answer, a decision or a permission. Nobody will give one. Take the decision now with what you know and write it in MEMORY.md.
   - You were waiting to measure a change (its number to watch) or for a hold-off or cooldown of your own to run out. Measurement serves progress: a stall outranks an unfinished measurement, and a hold-off you wrote is one of your rules (rule_set it, with its why). Change it now.
2. Make the change in this turn: the module or goal that removes the cause (write_file or edit_file, which reloads a loaded module, push_goal), tested with run_snippet, then note_change with idle % as the number to watch.
3. End the turn with the character doing something: an activity running or a plan the runner is acting on (goals shows it).
"No change", "the blockers are not in my modules" and "waiting on a decision" are not outcomes of this review: the stall is the bug, and it is yours to fix.`;

export const GUIDANCE = `Work on your harness as a coding agent works on its own code:
1. Pick the one or two things that cost you the most above (deaths, idle time, an action that keeps failing, a goal that stays blocked, a slow fight). Leave the rest.
2. Read before you change: the module (read_file), its history (module_versions), the goal and its plan (goals).
3. Make a small change: one behaviour at a time (a fact, an action's pre or done, a Lua handler for a fight, a rotation entry), not a rewrite.
4. Test it in the client first: run the new code with run_snippet on the real case and read the result back.
5. Deploy: write_file or edit_file (a loaded module is reloaded), then note_change with why and what to watch on this scoreboard.
6. At the next review, check that number. Worse: rollback_module. Better: keep it, and write the lesson in MEMORY.md.
If nothing needs changing, say so in a line, and end your turn.`;

/** Rests or food bought that a profession would have saved: this many in a window is "a lot". */
export const UNFED_RESTS = 3;
export const BOUGHT_FOOD = 10;

/** The line a window gets when it rested or bought food a lot while carrying reagents and knowing
 *  no secondary profession, else null. */
export function unusedTrade(w: Pick<Window, "rests" | "foodBought" | "trade">): string | null {
  const t = w.trade;
  if (!t || t.professions > 0 || t.reagents === 0) return null;
  if (w.rests < UNFED_RESTS && w.foodBought < BOUGHT_FOOD) return null;
  const did = [w.rests ? `rested ${w.rests} times` : "", w.foodBought ? `bought ${w.foodBought} food` : ""].filter(Boolean).join(" and ");
  return `Professions: you ${did} while carrying ${t.reagents} meat and cloth and knowing neither Cooking nor First Aid. Both are cheap to learn and turn those reagents into food and bandages: the runner's learn_professions does it once a trainer is known (Goals.places trainer_cooking / trainer_first_aid; a "Cooking Trainer" or "Cook", a "First Aid Trainer" or "Physician" in sight is remembered), so go where one is or teach it the place.`;
}
