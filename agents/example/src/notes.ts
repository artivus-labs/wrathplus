// The agent's own notes, kept in its home folder between sessions: a to-do list, a MEMORY.md for
// whatever it wants to remember, and a JSONL log of every session it can search. Plain files,
// nothing clever: the point is a consistent agent that keeps its bearings across restarts and
// compactions.
//
//   <home>/MEMORY.md            free-form notes
//   <home>/todo.json            [{ id, text, status: pending | in_progress | done, note? }]
//   <home>/sessions/*.jsonl     one line per message: { at, session, kind, text }
//   <home>/rules.json           rules it set itself: [{ id, rule, why, set_at, since?, enforced_by?, keeps?, dropped?, replaces? }]
//                               (set_at: when recorded; since: when the agent says it made it;
//                               keeps: every reasoned keep; replaces: the rule a revision revised)

import { createSdkMcpServer, tool } from "@anthropic-ai/claude-agent-sdk";
import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { lineageOf, parseWhen, revisionChain, type Rule, type RuleStep } from "../../mcp/src/rules.ts";

export interface Todo {
  id: number;
  text: string;
  status: "pending" | "in_progress" | "done";
  note?: string;
}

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

const MEMORY_LIMIT = 20_000;

const minute = (iso: string) => `${iso.slice(0, 16).replace("T", " ")}Z`;

const keepsOf = (r: RuleRecord): RuleKeep[] => r.keeps ?? (r.kept ? [r.kept] : []);

/** A record as a step of its chain of revisions (agents/mcp/src/rules.ts). */
function step(r: RuleRecord): RuleStep {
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

/** A record as the shared rule shape (agents/mcp/src/rules.ts), for the reflection's cost lines.
 *  With every record (`all`), a revision gets its lineage: its cost counts from the first rule
 *  of its chain, and the keeps of the whole chain are its keeps. */
export function sharedRule(r: RuleRecord, all: RuleRecord[] = [r]): Rule {
  const sinceAt = parseWhen(r.since);
  const chain = revisionChain(all.map(step), String(r.id));
  return {
    id: String(r.id),
    rule: r.rule,
    why: r.why,
    ...(r.since && sinceAt !== undefined ? { set: r.since, setAt: sinceAt } : {}),
    recorded: minute(r.set_at),
    ...(Number.isFinite(Date.parse(r.set_at)) ? { recordedAt: Date.parse(r.set_at) } : {}),
    ...(r.applies ? { applies: r.applies } : {}),
    ...(r.enforced_by ? { where: r.enforced_by } : {}),
    ...lineageOf(chain.length ? chain : [step(r)]),
  };
}

export class Notes {
  readonly sessions: string;
  #log: string | undefined;
  #session = "";

  constructor(readonly home: string) {
    this.sessions = join(home, "sessions");
    mkdirSync(this.sessions, { recursive: true });
  }

  memory(): string {
    const path = join(this.home, "MEMORY.md");
    return existsSync(path) ? readFileSync(path, "utf8") : "";
  }

  writeMemory(text: string): string {
    if (text.length > MEMORY_LIMIT) {
      return `Not saved: MEMORY.md would be ${text.length} characters; keep it under ${MEMORY_LIMIT} by summarising older notes.`;
    }
    writeFileSync(join(this.home, "MEMORY.md"), text);
    return `MEMORY.md saved (${text.length} characters).`;
  }

  appendMemory(text: string): string {
    const current = this.memory();
    return this.writeMemory(`${current}${current && !current.endsWith("\n") ? "\n" : ""}${text.trim()}\n`);
  }

  todos(): Todo[] {
    const path = join(this.home, "todo.json");
    if (!existsSync(path)) return [];
    try {
      return JSON.parse(readFileSync(path, "utf8")) as Todo[];
    } catch {
      return [];
    }
  }

  writeTodos(items: Omit<Todo, "id">[]): Todo[] {
    const todos = items.map((item, i) => ({ ...item, id: i + 1 }));
    writeFileSync(join(this.home, "todo.json"), JSON.stringify(todos, null, 2));
    return todos;
  }

  /** Every rule ever recorded, dropped ones included. */
  ruleRecords(): RuleRecord[] {
    const path = join(this.home, "rules.json");
    if (!existsSync(path)) return [];
    try {
      const all = JSON.parse(readFileSync(path, "utf8")) as unknown;
      return Array.isArray(all) ? (all as RuleRecord[]) : [];
    } catch {
      return [];
    }
  }

  /** The rules in force. */
  rules(): RuleRecord[] {
    return this.ruleRecords().filter((r) => !r.dropped);
  }

  /** The rules in force in the shared shape, each with its lineage and keep history. */
  sharedRules(): Rule[] {
    const all = this.ruleRecords();
    return all.filter((r) => !r.dropped).map((r) => sharedRule(r, all));
  }

  #saveRules(all: RuleRecord[]): void {
    writeFileSync(join(this.home, "rules.json"), JSON.stringify(all, null, 2));
  }

  /** Record a rule (and drop the one it revises). */
  setRule(
    input: { rule: string; why: string; since?: string; applies?: string; enforced_by?: string; replaces?: number },
    now = new Date(),
  ): RuleRecord | string {
    const all = this.ruleRecords();
    const at = now.toISOString();
    const since = input.since?.trim();
    if (since) {
      const sinceAt = parseWhen(since);
      if (sinceAt === undefined) return `Not recorded: since "${since}" is not a date (YYYY-MM-DD, YYYY-MM-DD HH:MM, or an ISO time).`;
      if (sinceAt > now.getTime() + 60_000) return `Not recorded: since ${since} is in the future; give when you first made the rule.`;
    }
    if (input.replaces !== undefined) {
      const old = all.find((r) => r.id === input.replaces && !r.dropped);
      if (!old) return `No rule #${input.replaces} in force to revise (rules lists them).`;
      old.dropped = { at, why: `revised as: ${input.rule}` };
    }
    const record: RuleRecord = {
      id: all.reduce((max, r) => Math.max(max, r.id), 0) + 1,
      rule: input.rule.trim(),
      why: input.why.trim(),
      set_at: at,
      ...(since ? { since } : {}),
      ...(input.applies?.trim() ? { applies: input.applies.trim() } : {}),
      ...(input.enforced_by?.trim() ? { enforced_by: input.enforced_by.trim() } : {}),
      ...(input.replaces !== undefined ? { replaces: input.replaces } : {}),
    };
    all.push(record);
    this.#saveRules(all);
    return record;
  }

  /** Keep a rule after looking at its cost, with the reason (and what would make the agent drop
   *  it): added to the rule's keeps, which the next stall review shows back. */
  keepRule(id: number, because: string, now = new Date(), dropIf?: string): string {
    const all = this.ruleRecords();
    const rule = all.find((r) => r.id === id && !r.dropped);
    if (!rule) return `No rule #${id} in force (rules lists them).`;
    const keep: RuleKeep = { at: now.toISOString(), because: because.trim(), ...(dropIf?.trim() ? { drop_if: dropIf.trim() } : {}) };
    rule.keeps = [...keepsOf(rule), keep];
    delete rule.kept;
    this.#saveRules(all);
    const kept = sharedRule(rule, all).keeps?.length ?? 1;
    return `Kept rule #${id}: ${rule.rule} (because ${keep.because}${keep.drop_if ? `; drop if ${keep.drop_if}` : ""}). Kept ${kept === 1 ? "once" : `${kept} times`} so far, revisions included.`;
  }

  /** Drop a rule: it stays in rules.json as history. */
  dropRule(id: number, why: string, now = new Date()): string {
    const all = this.ruleRecords();
    const rule = all.find((r) => r.id === id && !r.dropped);
    if (!rule) return `No rule #${id} in force (rules lists them).`;
    rule.dropped = { at: now.toISOString(), why: why.trim() };
    this.#saveRules(all);
    const by = rule.enforced_by ? ` Undo what carries it out too: ${rule.enforced_by}.` : "";
    return `Dropped rule #${id}: ${rule.rule}.${by}`;
  }

  /** The rules in force, one line each. */
  describeRules(): string {
    const rules = this.sharedRules();
    if (!rules.length) return "No rules recorded.";
    return rules
      .map((s) => {
        const first = s.lineage ? `first set ${s.lineage.first} as #${s.lineage.rootId}, revised ${s.lineage.revisedAt.length === 1 ? "once" : `${s.lineage.revisedAt.length} times`}; ` : "";
        const when = s.set ? `set ${s.set}; recorded ${s.recorded}` : `recorded ${s.recorded}`;
        const last = s.keeps?.at(-1);
        const kept = last
          ? ` · kept ${s.keeps!.length > 1 ? `${s.keeps!.length} times, last ` : ""}${last.at} because ${last.because}${last.dropIf ? ` (drop if: ${last.dropIf})` : ""}`
          : "";
        return `#${s.id} ${s.rule} (${first}${when}; why: ${s.why}${s.applies ? `; applies to ${s.applies}` : ""}${s.where ? `; in ${s.where}` : ""})${kept}`;
      })
      .join("\n");
  }

  /** Start logging a session (the SDK's session id). */
  begin(session: string): void {
    this.#session = session;
    const stamp = new Date().toISOString().replace(/[:.]/g, "-");
    this.#log = join(this.sessions, `${stamp}-${session.slice(0, 8)}.jsonl`);
  }

  /** One line in the session log. */
  record(kind: string, text: string): void {
    if (!this.#log || !text.trim()) return;
    appendFileSync(
      this.#log,
      `${JSON.stringify({ at: new Date().toISOString(), session: this.#session, kind, text: text.slice(0, 4000) })}\n`,
    );
  }

  /** Search past sessions with ripgrep (case-insensitive), newest files first; in-process without it. */
  search(query: string, limit = 30): string {
    const files = readdirSync(this.sessions).filter((f) => f.endsWith(".jsonl")).sort().reverse();
    if (!files.length) return "No sessions recorded yet.";
    let lines: string[];
    if (Bun.which("rg")) {
      const run = Bun.spawnSync(["rg", "--no-heading", "-i", "-m", String(limit), "--", query, ...files], {
        cwd: this.sessions,
      });
      if (run.exitCode === 1) return `No matches for "${query}".`;
      if (run.exitCode !== 0 && run.exitCode !== null) return `Search failed: ${run.stderr.toString().slice(0, 300)}`;
      lines = run.stdout.toString().trim().split("\n").slice(0, limit);
    } else {
      // Without ripgrep: the same regex, case-insensitive, in-process.
      let pattern: RegExp;
      try {
        pattern = new RegExp(query, "i");
      } catch (error) {
        return `Search failed: ${(error as Error).message}`;
      }
      lines = files
        .flatMap((file) =>
          readFileSync(join(this.sessions, file), "utf8")
            .split("\n")
            .filter((line) => pattern.test(line))
            .slice(0, limit)
            .map((line) => `${file}:${line}`),
        )
        .slice(0, limit);
      if (!lines.length) return `No matches for "${query}".`;
    }
    return lines
      .map((line) => {
        const at = line.indexOf(":");
        try {
          const entry = JSON.parse(line.slice(at + 1)) as { at: string; kind: string; text: string };
          return `${entry.at} [${entry.kind}] ${entry.text.slice(0, 400)}`;
        } catch {
          return line.slice(0, 400);
        }
      })
      .join("\n");
  }

  /** The tail of the most recent earlier session, for picking up where it left off. */
  lastSession(lines = 15): string {
    const files = readdirSync(this.sessions).filter((f) => f.endsWith(".jsonl")).sort();
    const previous = files.filter((f) => join(this.sessions, f) !== this.#log).pop();
    if (!previous) return "";
    return readFileSync(join(this.sessions, previous), "utf8")
      .trim()
      .split("\n")
      .slice(-lines)
      .map((line) => {
        try {
          const entry = JSON.parse(line) as { kind: string; text: string };
          return `[${entry.kind}] ${entry.text.slice(0, 300)}`;
        } catch {
          return "";
        }
      })
      .filter(Boolean)
      .join("\n");
  }

  /** What the planner sees at the start of a session (and after a compaction). */
  briefing(): string {
    const memory = this.memory().trim();
    const open = this.todos().filter((t) => t.status !== "done");
    const last = this.lastSession();
    const rules = this.rules();
    return [
      memory ? `Your MEMORY.md:\n${memory}` : "Your MEMORY.md is empty.",
      rules.length ? `Rules you set yourself (rules; each reflection shows what they cost):\n${this.describeRules()}` : "",
      open.length
        ? `Your open to-dos:\n${open.map((t) => `${t.id}. [${t.status}] ${t.text}${t.note ? ` (${t.note})` : ""}`).join("\n")}`
        : "You have no open to-dos.",
      last ? `The end of your last session:\n${last}` : "",
    ]
      .filter(Boolean)
      .join("\n\n");
  }
}

export const NOTE_TOOLS = [
  "todo_read",
  "todo_write",
  "memory_read",
  "memory_append",
  "memory_write",
  "session_search",
  "rules",
  "rule_set",
  "rule_keep",
  "rule_drop",
].map(
  (name) => `mcp__notes__${name}`,
);

const text = (value: string) => ({ content: [{ type: "text" as const, text: value }] });

/** The planner's tools over its notes. */
export function notesServer(notes: Notes) {
  return createSdkMcpServer({
    name: "notes",
    version: "0.1.0",
    tools: [
      tool("todo_read", "Your to-do list: what you plan to do, are doing and have done.", {}, async () =>
        text(JSON.stringify(notes.todos(), null, 2)),
      ),
      tool(
        "todo_write",
        "Replace your to-do list. Keep it current: one item in_progress at a time, mark items done as soon as they are, add what you discover. It survives restarts and compactions.",
        {
          todos: z.array(
            z.object({
              text: z.string(),
              status: z.enum(["pending", "in_progress", "done"]),
              note: z.string().optional(),
            }),
          ),
        },
        async ({ todos }) => text(`Saved ${notes.writeTodos(todos).length} to-dos.`),
      ),
      tool("memory_read", "Read your MEMORY.md: the notes you keep across sessions.", {}, async () =>
        text(notes.memory() || "(empty)"),
      ),
      tool(
        "memory_append",
        "Add a note to MEMORY.md: something worth knowing next time (how the game or the client behaves, what worked in your Lua, where things are, what went wrong). Short and specific.",
        { note: z.string() },
        async ({ note }) => text(notes.appendMemory(note)),
      ),
      tool(
        "memory_write",
        "Replace MEMORY.md with a reorganised version (to tidy, merge or drop stale notes). Keep everything still true.",
        { content: z.string() },
        async ({ content }) => text(notes.writeMemory(content)),
      ),
      tool(
        "session_search",
        "Search everything you said and did in past sessions (case-insensitive; ripgrep regex). Use it to recall how you did something before, coordinates, names, errors.",
        { query: z.string(), limit: z.number().int().min(1).max(100).optional() },
        async ({ query, limit }) => text(notes.search(query, limit)),
      ),
      tool(
        "rules",
        "The rules you set yourself that are in force, with their ids. Rules in a module's header (`-- rule: ...`) are shown in reflections too.",
        {},
        async () => text(notes.describeRules()),
      ),
      tool(
        "rule_set",
        "Record a rule you set yourself: a limit on your own play (a road or area you will not enter, a zone you skip, a mob you refuse, a quest you abandon, a fact you override, a hold you keep), with why and what carries it out (a module, a fact override, a MEMORY.md note). Every reflection lists your rules with what playing under each has cost since it was set. Recording a rule you made earlier (it is in your notes or memory): give since, when you first made it (YYYY-MM-DD or YYYY-MM-DD HH:MM, your local time), so its cost counts from then and not from now. Revising a rule: give replaces (its id); a revision is the same rule, so its cost still counts from when its first version was set, and its keeps carry over. A rule a module enforces can instead be a header line in that module: `-- rule: what | why: reason | set: YYYY-MM-DD HH:MM` (the why or set field is required there).",
        {
          rule: z.string().min(1),
          why: z.string().min(1),
          since: z.string().optional(),
          applies: z.string().optional(),
          enforced_by: z.string().optional(),
          replaces: z.number().int().optional(),
        },
        async (input) => {
          const r = notes.setRule(input);
          return text(typeof r === "string" ? r : `Rule #${r.id} recorded: ${r.rule}${r.since ? ` (made ${r.since})` : ""}.`);
        },
      ),
      tool(
        "rule_keep",
        "You looked at a rule's cost and keep it: record why, and (drop_if) what would make you drop it. At a stall a concrete change is the expected answer and a keep is the exception: it needs an argument, and one that names something different from your last keep's reason. Every keep is kept, revisions included: the next stall review shows how often you have kept or rewritten the rule during the stall, your last reasons, and asks whether your drop_if is true now.",
        { id: z.number().int(), because: z.string().min(1), drop_if: z.string().optional() },
        async ({ id, because, drop_if }) => text(notes.keepRule(id, because, new Date(), drop_if)),
      ),
      tool(
        "rule_drop",
        "Drop a rule you no longer hold to, with why. Undo what carries it out too (the module, the fact override, the note). It stays in rules.json as history.",
        { id: z.number().int(), why: z.string().min(1) },
        async ({ id, why }) => text(notes.dropRule(id, why)),
      ),
    ],
  });
}
