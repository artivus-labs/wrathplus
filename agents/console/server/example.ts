// The example harness's logs (agents/example): its session logs, one JSONL file per planner session
// in `notes/sessions/` ({at, session, kind, text}), its reflections' score windows
// (`reflections.jsonl`), to-dos (`todo.json`) and rules (`rules.json`). Spend is what the Agent SDK
// reports at each turn's end: the session's running cost ("[done after 3 turns, $8.52 equivalent]").

import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { Adapter, dayOf, emptyMetrics, type HarnessNotes, type LogKind, type Metrics } from "./events.ts";
import { JudgeSamples } from "./scores.ts";
import { Tail } from "./tail.ts";

/** What one session file contributes: kept per file, so a file that is replaced or removed takes
 *  exactly its own share out of every total. */
interface SessionFile { id: string; started: string | null; cost: number; turns: number; deaths: number; quests: number; days: Map<string, number>; goal?: { at: string; text: string } }
interface Window { at: string; score: Record<string, unknown> }

/** The `[Now: …]` status a wake-up carries, and the screenshot marker: the log has them elsewhere. */
export function clean(text: string): string {
  return text.split("\n[Now:")[0]!.replace(/^\[with a screenshot\]$/gm, "").trim();
}

/** A game-event line as a kind: a death, a level, a quest handed in, or another event. */
export function eventKind(text: string): LogKind {
  if (/^You died\b/.test(text)) return "death";
  if (/^You reached level \d+/.test(text)) return "level";
  if (/^(A quest turn-in window is open|Quest (complete|turned in))/i.test(text)) return "quest";
  return "event";
}

/** One session-log record as console events: a planner record holds its thinking, words and tool
 *  calls in one text; an events record holds one game event per line. Tool results are left out. */
export function normalise(kind: string, text: string): { kind: LogKind; text: string }[] {
  switch (kind) {
    case "planner":
      // The harness writes a thinking block on one line (cut at 400 characters); what follows it
      // up to the next tool call is the planner's words.
      return text.split(/\n(?=\(thinking\) |→ )/).flatMap((part): { kind: LogKind; text: string }[] => {
        if (part.startsWith("→ ")) return [{ kind: "tool", text: part.slice(2) }];
        if (!part.startsWith("(thinking) ")) return [{ kind: "planner", text: part }];
        const end = part.indexOf("\n");
        const words = end < 0 ? "" : part.slice(end + 1).trim();
        return [{ kind: "thinking", text: part.slice(11, end < 0 ? undefined : end) }, ...(words ? [{ kind: "planner" as const, text: words }] : [])];
      });
    case "result":
      return [];
    case "turn end":
      return [{ kind: "turn", text: text.replace(/^\[|\]$/g, "") }];
    case "wake-up":
      return [{ kind: "wake", text: clean(text) }];
    case "fast loop":
      return [{ kind: "wake", text: `Fast loop: ${clean(text)}` }];
    case "events":
      return clean(text).split(/\n- /).slice(1).map((line) => ({ kind: eventKind(line.trim()), text: line.trim() }));
    case "goal":
      return [{ kind: "note", text: `Goal: ${clean(text)}` }];
    case "reflection":
      return [{ kind: "note", text: `Reflection: ${clean(text)}` }];
    default:
      return [{ kind: "note", text: clean(text) }];
  }
}

const COST = /\$(\d+(?:\.\d+)?) equivalent/;

function readJson(path: string): unknown {
  try {
    return existsSync(path) ? JSON.parse(readFileSync(path, "utf8")) : null;
  } catch {
    return null;
  }
}

export class ExampleAdapter extends Adapter {
  readonly kind = "example" as const;
  readonly sessionsDir: string;
  #tails = new Map<string, Tail>();
  #files = new Map<string, SessionFile>();
  #reflections: Tail;
  #windows: Window[] = [];
  #judge: JudgeSamples | undefined;

  constructor(agent: string, readonly notesDir: string, judgeDir?: string) {
    super(agent);
    this.sessionsDir = join(notesDir, "sessions");
    this.#reflections = new Tail(join(notesDir, "reflections.jsonl"));
    this.#judge = judgeDir ? new JudgeSamples(judgeDir) : undefined;
  }

  poll(): void {
    const names = existsSync(this.sessionsDir) ? readdirSync(this.sessionsDir).filter((f) => f.endsWith(".jsonl")).sort() : [];
    // A session file that is gone takes its events and its share of the totals with it.
    for (const name of [...this.#tails.keys()]) {
      if (!names.includes(name)) {
        this.#forget(name);
        this.#tails.delete(name);
      }
    }
    for (const name of names) {
      let tail = this.#tails.get(name);
      if (!tail) this.#tails.set(name, (tail = new Tail(join(this.sessionsDir, name))));
      tail.read((line) => this.#record(name, line), () => this.#forget(name));
    }
    this.#reflections.read((line) => {
      try {
        const w = JSON.parse(line) as Window;
        if (w.at && w.score) this.#windows.push(w);
        if (this.#windows.length > 600) this.#windows = this.#windows.slice(-500);
      } catch {
        // A line being written.
      }
    }, () => { this.#windows = []; });
    this.#judge?.poll();
  }

  /** Drop what a session file contributed: it was replaced, truncated or removed. */
  #forget(name: string): void {
    this.#files.delete(name);
    this.drop(name);
  }

  #record(name: string, line: string): void {
    let r: { at?: string; session?: string; kind?: string; text?: string };
    try {
      r = JSON.parse(line);
    } catch {
      return;
    }
    if (!r.at || !r.kind || typeof r.text !== "string") return;
    let file = this.#files.get(name);
    if (!file) this.#files.set(name, (file = { id: r.session ?? name.replace(/\.jsonl$/, ""), started: r.at, cost: 0, turns: 0, deaths: 0, quests: 0, days: new Map() }));
    if (r.kind === "goal") file.goal = { at: r.at, text: clean(r.text).replace(/^Your goal:\s*/, "") };
    if (r.kind === "turn end") {
      file.turns++;
      const cost = Number(COST.exec(r.text)?.[1]);
      // The SDK's cost is the session's running total: what this turn added goes to its day.
      if (Number.isFinite(cost) && cost >= file.cost) {
        const day = dayOf(r.at);
        file.days.set(day, (file.days.get(day) ?? 0) + cost - file.cost);
        file.cost = cost;
      }
    }
    for (const e of normalise(r.kind, r.text)) {
      if (e.kind === "death") file.deaths++;
      if (e.kind === "quest") file.quests++;
      this.push(r.at, e.kind, e.text, name);
    }
  }

  /** The newest session's file record. */
  #current(): SessionFile | undefined {
    const newest = [...this.#files.keys()].sort().at(-1);
    return newest ? this.#files.get(newest) : undefined;
  }

  metrics(now = new Date()): Metrics {
    const m = emptyMetrics();
    const cur = this.#current();
    if (!cur) return m;
    // Lifetime: every session in the session files as they are now.
    let lifetime = 0, today = 0;
    const day = dayOf(now);
    for (const f of this.#files.values()) {
      lifetime += f.cost;
      today += f.days.get(day) ?? 0;
    }
    m.spend = { session: cur.cost, lifetime, today };
    m.turns = cur.turns;
    m.session = { id: cur.id, started: cur.started ?? "" };
    const from = cur.started ? Date.parse(cur.started) : 0;
    const scored = this.#judge?.since(from);
    const last = this.#windows.at(-1);
    const reflected = last && Date.parse(last.at) >= from ? last.score : undefined;
    if (scored) {
      Object.assign(m, { xpPerHour: scored.xpPerHour, deaths: scored.deaths, quests: scored.quests, measuredBy: "scorecard" });
    } else if (reflected) {
      const n = (k: string) => (typeof reflected[k] === "number" ? (reflected[k] as number) : null);
      Object.assign(m, { xpPerHour: n("session_xp_per_hour"), deaths: n("session_deaths"), quests: n("session_quests_done"), measuredBy: "reflections" });
    } else {
      Object.assign(m, { deaths: cur.deaths, quests: cur.quests, measuredBy: "log" });
    }
    return m;
  }

  notes(): HarnessNotes {
    const todos = readJson(join(this.notesDir, "todo.json"));
    const rules = readJson(join(this.notesDir, "rules.json"));
    const str = (v: unknown) => (typeof v === "string" ? v : "");
    return {
      todos: Array.isArray(todos) ? todos.map((t) => ({ text: str(t?.text), status: str(t?.status) || "pending" })) : [],
      rules: Array.isArray(rules)
        ? rules.map((r) => ({ id: String(r?.id ?? ""), rule: str(r?.rule), why: str(r?.why), at: str(r?.set_at) || null, dropped: !!r?.dropped }))
        : [],
      plan: null,
      journal: null,
      goal: [...this.#files.keys()].sort().reverse().map((f) => this.#files.get(f)!.goal).find(Boolean) ?? null,
      scores: this.#windows.slice(-100).map((w) => ({ at: w.at, ...w.score })),
    };
  }

  model(): string | null {
    return null;
  }

  override newestSample() {
    return this.#judge?.samples.at(-1);
  }
}
