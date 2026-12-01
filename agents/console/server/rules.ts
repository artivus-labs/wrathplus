// The rules an agent set itself, for the Rules tab: every rule, grouped by lineage (a rule and its
// revisions), each with its why, when it was first set, how often it was revised and kept (the last
// reasons, what would make the agent drop it), what playing under it has cost, and the line the
// agent itself is shown at each review. Read the way the harnesses read them (agents/mcp/src/
// rules.ts): the example harness's store (`rules.json`, with revisions, keeps and drops), and for
// both harnesses the `-- rule:` lines in module headers; OMP also keeps `rule:` lines in
// notes/rules.md, whose only keep is the line's `kept:` field. The cost is the reflection's own
// (`costFromSamples` over the scorecard's samples, `ruleLine` for the words), never recomputed here.

import { existsSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import {
  costFromSamples, costStart, type Cost, latestSamplesFile, readSamples, revisionChain, type Rule, ruleLine, type RuleRecord,
  ruleStep, rulesInFolder, rulesInNotes, sharedRule,
} from "../../mcp/src/rules.ts";
import type { Sample } from "../../mcp/src/scorecard.ts";
import type { LogSource } from "./log-source.ts";
import { effectivePaths } from "./paths.ts";
import { MAX_GAP_MS } from "./scores.ts";

/** One rule as the Rules tab shows it. */
export interface RuleView {
  /** The store's id (example), else null. */
  id: string | null;
  rule: string;
  why: string | null;
  applies: string | null;
  /** Where it lives: the module that enforces it, or the notes file. */
  where: string | null;
  /** In force; replaced by a revision (`revisedBy`); or dropped for good. */
  state: "active" | "revised" | "dropped";
  /** When it was made (or recorded, `recordedOnly`), as written, and in ms. */
  set: string | null;
  setAt: number | null;
  recordedOnly: boolean;
  /** For a revision: when its first rule was set, and how often the chain was revised up to it. */
  firstSet: string | null;
  revisions: number;
  /** Why it stopped: the drop's reason (a revision's reason names the new wording). */
  ended: { at: string; why: string } | null;
  revisedBy: string | null;
  /** Every reasoned keep along its lineage: how many, the last two, and the latest drop-if. */
  keeps: { count: number; last: { at: string | null; because: string; dropIf: string | null }[]; dropIf: string | null };
  /** What playing under it cost, from the scorecard, until now (or until it ended), counted the
   *  way the reflection counts it: for a revision, from its LINEAGE's first set (every wording up
   *  to this one); else from when it was set (or recorded). */
  cost: Cost | null;
  /** For a revision only: what this wording alone cost, from its own set (or record) to its end. */
  own: Cost | null;
  /** The reflection's own line for it, as the agent reads it. */
  line: string;
}

/** A rule and its revisions, newest first. */
export interface RuleGroup { root: string; active: boolean; rules: RuleView[] }

export interface RulesAnswer {
  harness: LogSource["kind"] | null;
  /** Where the rules were read from (shown as the source of the list). */
  sources: string[];
  /** Whether costs come from the scorecard's samples (false: none found). */
  measured: boolean;
  groups: RuleGroup[];
}


/** The latest character's samples file, read whole (the reflection reads it whole too) and reread
 *  only when it changed. */
export class SamplesFile {
  #key = "";
  #samples: Sample[] = [];

  read(judge: string | undefined): Sample[] {
    const path = judge ? latestSamplesFile(judge) : undefined;
    if (!path) return [];
    let key: string;
    try {
      const s = statSync(path);
      key = `${path}:${s.size}:${s.mtimeMs}`;
    } catch {
      return [];
    }
    if (key !== this.#key) {
      this.#samples = readSamples(path);
      this.#key = key;
    }
    return this.#samples;
  }
}

function readStore(path: string): RuleRecord[] {
  try {
    const all = existsSync(path) ? (JSON.parse(readFileSync(path, "utf8")) as unknown) : [];
    return Array.isArray(all) ? (all as RuleRecord[]).filter((r) => r && typeof r.id === "number" && typeof r.rule === "string") : [];
  } catch {
    return [];
  }
}

/** The cost from `from` to `end` (when the rule was dropped or revised; now while it stands). */
function costOf(from: number | undefined, samples: Sample[], end?: number): Cost | undefined {
  if (from === undefined || !samples.length) return undefined;
  return costFromSamples(end === undefined ? samples : samples.filter((s) => s.at <= end), from, MAX_GAP_MS);
}

function view(rule: Rule, samples: Sample[], extra: Partial<RuleView> = {}): RuleView {
  const ended = extra.ended ?? null;
  const end = ended ? Date.parse(ended.at) : undefined;
  const until = end !== undefined && Number.isFinite(end) ? end : undefined;
  // The reflection's span (from the lineage's first set), and for a revision its own wording's span.
  const cost = costOf(costStart(rule), samples, until);
  const own = rule.lineage ? costOf(rule.setAt ?? rule.recordedAt, samples, until) : undefined;
  const keeps = rule.keeps ?? (rule.kept ? [rule.kept] : []);
  return {
    id: rule.id ?? null,
    rule: rule.rule,
    why: rule.why ?? null,
    applies: rule.applies ?? null,
    where: rule.where ?? null,
    state: "active",
    set: rule.set ?? rule.recorded ?? null,
    setAt: rule.setAt ?? rule.recordedAt ?? null,
    recordedOnly: rule.setAt === undefined && rule.recordedAt !== undefined,
    firstSet: rule.lineage?.first ?? null,
    revisions: rule.lineage?.revisedAt.length ?? 0,
    ended,
    revisedBy: null,
    keeps: {
      count: keeps.length,
      last: keeps.slice(-2).reverse().map((k) => ({ at: k.at ?? null, because: k.because, dropIf: k.dropIf ?? null })),
      dropIf: keeps.findLast((k) => k.dropIf)?.dropIf ?? null,
    },
    cost: cost ?? null,
    own: own ?? null,
    line: ruleLine(rule, cost),
    ...extra,
  };
}

/** The example store's rules, grouped by lineage: each chain's root, its rules newest first. */
export function storeGroups(records: RuleRecord[], samples: Sample[]): RuleGroup[] {
  const steps = records.map(ruleStep);
  const revisedBy = new Map<string, string>();
  for (const r of records) if (r.replaces !== undefined) revisedBy.set(String(r.replaces), String(r.id));
  const groups = new Map<string, RuleView[]>();
  for (const r of records) {
    const root = revisionChain(steps, String(r.id))[0]?.id ?? String(r.id);
    const next = revisedBy.get(String(r.id)) ?? null;
    const state: RuleView["state"] = !r.dropped ? "active" : next ? "revised" : "dropped";
    const v = view(sharedRule(r, records), samples, { state, ended: r.dropped ?? null, revisedBy: state === "revised" ? next : null });
    groups.set(root, [...(groups.get(root) ?? []), v]);
  }
  return [...groups].map(([root, rules]) => ({ root, active: rules.some((v) => v.state === "active"), rules: rules.reverse() }));
}

/** Rules in force first, then the newest first. */
function order(groups: RuleGroup[]): RuleGroup[] {
  const newest = (g: RuleGroup) => Math.max(...g.rules.map((r) => r.setAt ?? 0));
  return groups.sort((a, b) => Number(b.active) - Number(a.active) || newest(b) - newest(a));
}

/** Every rule an agent's harness has, from its log source. */
export function rulesOf(source: LogSource | null, samplesFile = new SamplesFile()): RulesAnswer {
  if (!source) return { harness: null, sources: [], measured: false, groups: [] };
  // The same files the adapters read: default judge folder, its modules, overrides first.
  const p = effectivePaths(source);
  const samples = samplesFile.read(p.judge);
  const modules = p.modules;
  const sources: string[] = [];
  const groups: RuleGroup[] = [];
  if (p.kind === "example" && p.notes) {
    sources.push("notes/rules.json");
    groups.push(...storeGroups(readStore(join(p.notes, "rules.json")), samples));
  }
  const loose: Rule[] = [];
  if (modules) {
    sources.push("module headers");
    loose.push(...rulesInFolder(modules));
  }
  if (p.kind === "omp") {
    const file = join(p.notes, "rules.md");
    if (existsSync(file)) {
      sources.push("notes/rules.md");
      try {
        loose.push(...rulesInNotes(readFileSync(file, "utf8"), "notes/rules.md"));
      } catch {
        // Being written: next time.
      }
    }
  }
  // A rule line has no history of its own: each is its own group, its `kept:` its one keep.
  groups.push(...loose.map((r, i) => ({ root: `${r.where ?? "rule"}#${i}`, active: true, rules: [view(r, samples)] })));
  return { harness: source.kind, sources, measured: samples.length > 1, groups: order(groups) };
}
