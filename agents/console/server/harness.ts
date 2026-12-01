// The console server's harness logs: which files each agent's harness writes, one adapter per
// agent (kept between requests, so each read only takes what the files gained), and the routes
// that serve them. Hooked into the server (agents/example/src/dashboard.ts) by `route` and `view`;
// where an agent's log paths come from is decided here, by `sourceOf`, and nowhere else.
//
//   GET /api/agents/:id/log?q=&kinds=&before=&after=&limit=   a page of events, newest first
//   GET /api/agents/:id/metrics                                XP/h, deaths, quests, spend, turns
//   GET /api/agents/:id/notes                                  to-dos, rules, plan, journal, scores
//   GET /api/agents/:id/rules                                  every rule by lineage, with keeps and cost
//   GET /api/agents/:id/quests                                 the quest log (`quests`: it asks the client)
//   GET /api/feed?limit=                                       the newest notable events across agents
//
// Live updates are by polling with `after` (the newest seq the page has): the console already polls
// `/api/agents` every 2 s and an agent every 1 s, the adapters only read files when asked, and a
// poll that finds nothing new costs a stat per file, so no stream has to be kept open per page.

import { existsSync } from "node:fs";
import { join } from "node:path";
import { type Adapter, emptyMetrics, feed, type Metrics, page, parseKinds, rounded } from "./events.ts";
import { ExampleAdapter } from "./example.ts";
import { type LogSource, logSourceOf } from "./log-source.ts";
import { OmpAdapter } from "./omp.ts";
import { type ClientGet, QuestReader } from "./quests.ts";
import { rulesOf, SamplesFile } from "./rules.ts";

/** What the server knows of an agent (the dashboard's target): its account, and `logs`
 *  (`log-source.ts`) when its record gives them, the same for launcher and attached agents. */
export interface AgentRecord { account: string; name: string; logs?: unknown; attached?: unknown }

/** What the agent list shows of a harness: its kind, model, numbers and last words. */
export interface HarnessView {
  kind: LogSource["kind"];
  /** The agent's record names this harness (rather than its notes merely being there). */
  declared: boolean;
  model: string | null;
  metrics: Metrics;
  last: { at: string; text: string } | null;
}

/** Where an agent's harness logs are: the target's `logs` (from a launcher agent's agent.json or
 *  an attached client's entry), else, for a launcher agent, the example harness's notes in its
 *  folder when there are any. */
export function sourceOf(home: string, agent: AgentRecord): { source: LogSource; declared: boolean } | null {
  const declared = logSourceOf(agent.logs);
  if (declared) return { source: declared, declared: true };
  if (agent.attached) return null;
  const dir = join(home, "agents", agent.account);
  const notes = join(dir, "notes");
  if (!existsSync(join(notes, "sessions"))) return null;
  const judge = join(dir, "home", "Agent", "judge");
  return { source: { kind: "example", paths: { notes, ...(existsSync(judge) ? { judge } : {}) } }, declared: false };
}

/** An adapter for a source, whatever said where it is. */
export function adapterFor(agent: string, source: LogSource): Adapter {
  const p = source.paths;
  if (source.kind === "example") return new ExampleAdapter(agent, p.notes!, p.judge);
  const state = p.state ?? "";
  const over = { ...(p.log ? { log: p.log } : {}), ...(p.usage ? { usage: p.usage } : {}), ...(p.notes ? { notes: p.notes } : {}), ...(p.judge ? { judge: p.judge } : {}) };
  return new OmpAdapter(agent, OmpAdapter.pathsIn(state, over));
}

export class HarnessLogs {
  #adapters = new Map<string, { key: string; adapter: Adapter; declared: boolean }>();
  #samples = new Map<string, SamplesFile>();
  #quests = new QuestReader();
  /** This server's incarnation: new at every start, sent with every log page and metrics. A seq
   *  is only meaningful with the incarnation that numbered it (a restarted server numbers the same
   *  lines afresh, possibly to the same or higher seqs). */
  readonly incarnation = crypto.randomUUID();

  constructor(readonly home: string) {}

  /** The agent's adapter, brought up to date, or null when it has no harness logs. */
  adapter(agent: AgentRecord, now = Date.now()): { adapter: Adapter; declared: boolean } | null {
    const found = sourceOf(this.home, agent);
    if (!found) {
      this.#adapters.delete(agent.account);
      return null;
    }
    const key = JSON.stringify(found.source);
    let held = this.#adapters.get(agent.account);
    if (held?.key !== key) {
      held = { key, adapter: adapterFor(agent.account, found.source), declared: found.declared };
      this.#adapters.set(agent.account, held);
    }
    held.adapter.refresh(now);
    return held;
  }

  view(agent: AgentRecord): HarnessView | null {
    const held = this.adapter(agent);
    if (!held) return null;
    const { adapter } = held;
    let last: HarnessView["last"] = null;
    for (let i = adapter.events.length - 1; i >= 0; i--) {
      const e = adapter.events[i]!;
      if (e.kind === "planner") { last = { at: e.at, text: e.text.slice(0, 600) }; break; }
    }
    return { kind: adapter.kind, declared: held.declared, model: adapter.model(), metrics: rounded(adapter.metrics()), last };
  }

  /** A harness-log route's answer, or null when the path is not one of them. */
  route(url: URL, agents: () => AgentRecord[]): Response | null {
    if (url.pathname === "/api/feed") {
      const all = agents().flatMap((a) => {
        const held = this.adapter(a);
        return held ? [held.adapter.events] : [];
      });
      const limit = Number(url.searchParams.get("limit")) || 30;
      return Response.json(feed(all, Math.min(200, limit)));
    }
    const m = url.pathname.match(/^\/api\/agents\/([^/]+)\/(log|metrics|notes|rules)$/);
    if (!m) return null;
    const account = decodeURIComponent(m[1]!);
    const agent = agents().find((a) => a.account === account);
    if (!agent) return Response.json({ error: "no such agent" }, { status: 404 });
    const held = this.adapter(agent);
    const kind = held?.adapter.kind ?? null;
    switch (m[2]) {
      case "rules": {
        const source = sourceOf(this.home, agent)?.source ?? null;
        let samples = this.#samples.get(agent.account);
        if (!samples) this.#samples.set(agent.account, (samples = new SamplesFile()));
        return Response.json(rulesOf(source, samples));
      }
      case "metrics":
        return Response.json({ harness: kind, incarnation: this.incarnation, ...(held ? rounded(held.adapter.metrics()) : emptyMetrics()) });
      case "notes":
        return Response.json({ harness: kind, ...(held ? held.adapter.notes() : { todos: [], rules: [], plan: null, journal: null, goal: null, scores: [] }) });
      default: {
        const p = url.searchParams;
        const num = (k: string) => {
          const v = Number(p.get(k) ?? "");
          return p.get(k) && Number.isFinite(v) ? v : undefined;
        };
        const query = {
          q: p.get("q") ?? "",
          ...(parseKinds(p.get("kinds")) ? { kinds: parseKinds(p.get("kinds"))! } : {}),
          ...(num("before") !== undefined ? { before: num("before")! } : {}),
          ...(num("after") !== undefined ? { after: num("after")! } : {}),
          ...(num("limit") !== undefined ? { limit: num("limit")! } : {}),
        };
        const a = held?.adapter;
        return Response.json({ harness: kind, incarnation: this.incarnation, session: a?.metrics().session ?? null, ...page(a?.events ?? [], query, { epoch: a?.epoch ?? 0, trimmed: a?.trimmed ?? 0 }) });
      }
    }
  }

  /** `GET /api/agents/:id/quests`, or null for another path: the client's `/quests` through `get`
   *  (which adds the token), else the scorecard's newest sample (`quests.ts`). */
  async quests<T extends AgentRecord>(url: URL, agents: () => T[], get: (agent: T) => ClientGet): Promise<Response | null> {
    const m = url.pathname.match(/^\/api\/agents\/([^/]+)\/quests$/);
    if (!m) return null;
    const account = decodeURIComponent(m[1]!);
    const agent = agents().find((a) => a.account === account);
    if (!agent) return Response.json({ error: "no such agent" }, { status: 404 });
    const held = this.adapter(agent);
    return Response.json(await this.#quests.read(account, get(agent), () => held?.adapter.newestSample()));
  }
}
