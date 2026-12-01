// The OMP harness's logs (agents/omp-example), in its state folder: the launcher's log
// (`launcher.log`, the same lines as the `agent.log` its run script tees: `<iso> <what>: <text>`,
// with a long line's continuation on lines of its own), `usage.jsonl` (one line per model call with
// its cost, and the session's running stats), and the planner's notes in `work/notes/`
// (`plan.md`, `journal.md`, `rules.md`).

import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { rulesInNotes } from "../../mcp/src/rules.ts";
import { Adapter, dayOf, emptyMetrics, type HarnessNotes, type LogEvent, type LogKind, type Metrics } from "./events.ts";
import { JudgeSamples } from "./scores.ts";
import { Tail } from "./tail.ts";

const STAMP = /^(\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?Z) (.*)$/;

/** A launcher line (after its time) as a console event. */
export function normalise(body: string): { kind: LogKind; text: string } {
  let m: RegExpExecArray | null;
  if ((m = /^says: ([\s\S]*)$/.exec(body))) return { kind: "planner", text: m[1]! };
  if ((m = /^calls (\S+)(?: ([\s\S]*))?$/.exec(body))) return { kind: "tool", text: `${m[1]!.replace(/^mcp__wrathplus_/, "")} ${m[2] ?? ""}`.trim() };
  if ((m = /^prompt: (?:\[launcher [^\]]*\] )?([\s\S]*)$/.exec(body))) return { kind: "wake", text: m[1]! };
  if ((m = /^turn ended: ([\s\S]*)$/.exec(body))) return { kind: "turn", text: `Turn ended: ${m[1]}` };
  if ((m = /^event (\S+)(?: ([\s\S]*))?$/.exec(body))) {
    const name = m[1]!;
    const kind: LogKind = name === "PLAYER_DEAD" ? "death" : name === "PLAYER_LEVEL_UP" ? "level" : /^QUEST_(TURNED_IN|COMPLETE)/.test(name) ? "quest" : "event";
    return { kind, text: `${name}${m[2] ? ` ${m[2]}` : ""}` };
  }
  return { kind: "note", text: body };
}

/** What the launcher log has said, rebuilt from scratch when the log is replaced. */
interface FromLog { sessions: Map<string, { first: string; turns: number; deaths: number }>; session: string | null; model: string | null }
/** What the usage file has recorded, rebuilt from scratch when it is replaced. */
interface FromUsage { sessions: Map<string, { first: string; cost: number }>; session: string | null; model: string | null; lifetime: number; days: Map<string, number>; calls: number }
const freshLog = (): FromLog => ({ sessions: new Map(), session: null, model: null });
const freshUsage = (): FromUsage => ({ sessions: new Map(), session: null, model: null, lifetime: 0, days: new Map(), calls: 0 });

export class OmpAdapter extends Adapter {
  readonly kind = "omp" as const;
  #log: Tail;
  #usage: Tail;
  #judge: JudgeSamples | undefined;
  #last: LogEvent | null = null;
  #fromLog = freshLog();
  #fromUsage = freshUsage();

  constructor(agent: string, readonly paths: { log: string; usage: string; notes: string; judge?: string }) {
    super(agent);
    this.#log = new Tail(paths.log);
    this.#usage = new Tail(paths.usage);
    this.#judge = paths.judge ? new JudgeSamples(paths.judge) : undefined;
  }

  /** The paths an OMP state folder holds: `launcher.log` (else the run script's `agent.log`). */
  static pathsIn(state: string, over: { log?: string; usage?: string; notes?: string; judge?: string } = {}) {
    const judge = over.judge ?? join(state, "home", "Agent", "judge");
    return {
      log: over.log ?? (existsSync(join(state, "launcher.log")) ? join(state, "launcher.log") : join(state, "agent.log")),
      usage: over.usage ?? join(state, "usage.jsonl"),
      notes: over.notes ?? join(state, "work", "notes"),
      ...(existsSync(judge) ? { judge } : {}),
    };
  }

  poll(): void {
    // A replaced, truncated or removed file takes back everything it contributed, and is read again.
    this.#log.read((line) => this.#line(line), () => {
      this.drop("log");
      this.#last = null;
      this.#fromLog = freshLog();
    });
    this.#usage.read((line) => this.#call(line), () => { this.#fromUsage = freshUsage(); });
    this.#judge?.poll();
  }

  #line(line: string): void {
    const m = STAMP.exec(line);
    if (!m) {
      // A continuation of the line before (a long `says:`, a multi-line prompt).
      if (this.#last && this.#last.text.length < 2000) this.#last.text += `\n${line}`;
      return;
    }
    const [, at, body] = m as unknown as [string, string, string];
    const log = this.#fromLog;
    const ready = /^omp ready: session (\S+).*?model (\S+)/.exec(body);
    if (ready) {
      log.session = ready[1]!;
      log.model = ready[2]!;
      if (!log.sessions.has(log.session)) log.sessions.set(log.session, { first: at, turns: 0, deaths: 0 });
    }
    const e = normalise(body);
    const s = log.session ? log.sessions.get(log.session) : undefined;
    if (s && e.kind === "turn") s.turns++;
    if (s && e.kind === "death") s.deaths++;
    this.#last = this.push(at, e.kind, e.text, "log");
  }

  #call(line: string): void {
    let u: { ts?: string; kind?: string; session?: string; model?: string; cost?: unknown };
    try {
      u = JSON.parse(line);
    } catch {
      return;
    }
    if ((u.kind !== "assistant" && u.kind !== "subagent") || !u.ts) return;
    const usage = this.#fromUsage;
    const cost = typeof u.cost === "number" && Number.isFinite(u.cost) ? u.cost : 0;
    usage.calls++;
    usage.lifetime += cost;
    const day = dayOf(u.ts);
    usage.days.set(day, (usage.days.get(day) ?? 0) + cost);
    if (u.session) {
      const s = usage.sessions.get(u.session) ?? { first: u.ts, cost: 0 };
      s.cost += cost;
      usage.sessions.set(u.session, s);
      usage.session = u.session;
    }
    if (u.kind === "assistant" && u.model) usage.model = u.model;
  }

  metrics(now = new Date()): Metrics {
    const m = emptyMetrics();
    const log = this.#fromLog, usage = this.#fromUsage;
    const id = log.session ?? usage.session;
    const fromLog = id ? log.sessions.get(id) : undefined;
    const fromUsage = id ? usage.sessions.get(id) : undefined;
    const any = usage.calls > 0 || log.sessions.size > 0;
    // Lifetime: every call in usage.jsonl as it is now.
    m.spend = {
      session: fromLog || fromUsage ? (fromUsage?.cost ?? 0) : null,
      lifetime: any ? usage.lifetime : null,
      today: any ? (usage.days.get(dayOf(now)) ?? 0) : null,
    };
    if (!id || (!fromLog && !fromUsage)) return m;
    // The log and the usage file each saw the session first at some time: the earlier is its start.
    const started = [fromLog?.first, fromUsage?.first].filter((t): t is string => !!t).sort()[0]!;
    m.turns = fromLog?.turns ?? 0;
    m.session = { id, started };
    const scored = this.#judge?.since(Date.parse(started));
    if (scored) Object.assign(m, { xpPerHour: scored.xpPerHour, deaths: scored.deaths, quests: scored.quests, measuredBy: "scorecard" });
    else Object.assign(m, { deaths: fromLog?.deaths ?? 0, measuredBy: "log" });
    return m;
  }

  notes(): HarnessNotes {
    const read = (file: string, tail = 0): string | null => {
      const path = join(this.paths.notes, file);
      if (!existsSync(path)) return null;
      try {
        const text = readFileSync(path, "utf8");
        return tail && text.length > tail ? `…${text.slice(-tail)}` : text;
      } catch {
        return null;
      }
    };
    const rules = read("rules.md");
    return {
      todos: [],
      rules: rules
        ? rulesInNotes(rules, "notes/rules.md").map((r, i) => ({
            id: r.id ?? String(i + 1), rule: r.rule, why: r.why ?? "", at: r.setAt !== undefined ? new Date(r.setAt).toISOString() : null, dropped: false,
          }))
        : [],
      plan: read("plan.md", 8000),
      journal: read("journal.md", 8000),
      goal: null,
      scores: [],
    };
  }

  model(): string | null {
    return this.#fromUsage.model ?? this.#fromLog.model;
  }

  override newestSample() {
    return this.#judge?.samples.at(-1);
  }
}
