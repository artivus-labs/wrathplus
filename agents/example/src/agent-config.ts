// The console's own records beside the launcher's registry (agents/console/DESIGN.md, 4.3):
//
//   <state home>/agents/<ACCOUNT>/agent.json   an agent's settings: harness, model, goal, group...
//                                              The source of truth the console edits and the
//                                              harnesses read as their defaults. Never secrets.
//   <state home>/console/attached.json         clients the console did not make (started elsewhere)
//   <state home>/runs/<run>.json               an eval or training run: its members, shown as a group
//
// The launcher rewrites `agents/agents.json` whole (name, account, port), which is why none of this
// lives there.

import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { type LogSource } from "../../console/server/log-source.ts";
import { agentDir } from "./manager.ts";

export type HarnessKind = "example" | "omp" | "none";

export interface HarnessSettings { kind: HarnessKind; model: string | null; goal: string | null }

/** `agent.json`. Keys this version does not know are kept as they are. */
export interface AgentConfig {
  name?: string;
  character?: { name?: string; race?: string; class?: string };
  harness?: HarnessSettings & { options?: Record<string, unknown> };
  contract?: string | null;
  group?: { kind: "eval" | "raid" | "party" | "bg"; id: string; label: string } | null;
  budget?: unknown;
  notes?: string;
  /** Where its harness logs are, when not the example harness's own notes folder. */
  logs?: LogSource;
  [key: string]: unknown;
}

/** The harnesses an agent can have, and the models each offers (the example agent's ids are the
 *  Agent SDK's; OMP's are its provider-qualified selectors). */
export const HARNESSES: { kind: HarnessKind; label: string; hint: string; models: string[] }[] = [
  { kind: "example", label: "Example", hint: "Claude Agent SDK planner with a fast loop (agents/example)", models: ["claude-haiku-5-5", "claude-sonnet-5-5"] },
  { kind: "omp", label: "OMP", hint: "Oh-my-pi coding agent that writes its own modules (agents/omp-example)", models: ["anthropic/claude-sonnet-5-5", "anthropic/claude-haiku-5-5"] },
  { kind: "none", label: "None", hint: "Just the client: drive it yourself or from an outside agent over MCP", models: [] },
];

export const configPath = (home: string, account: string) => join(agentDir(home, account), "agent.json");

function readJson<T>(path: string): T | null {
  if (!existsSync(path)) return null;
  try {
    return JSON.parse(readFileSync(path, "utf8")) as T;
  } catch {
    return null;
  }
}

/** Write through a temporary file and a rename, so a reader never sees half a file. */
function writeJson(path: string, value: unknown): void {
  mkdirSync(dirname(path), { recursive: true });
  const temporary = `${path}.${process.pid}.tmp`;
  writeFileSync(temporary, JSON.stringify(value, null, 2) + "\n");
  renameSync(temporary, path);
}

export function readConfig(home: string, account: string): AgentConfig | null {
  const config = readJson<AgentConfig>(configPath(home, account));
  return config && typeof config === "object" && !Array.isArray(config) ? config : null;
}

/** Merge `changes` into the agent's config (top-level keys; `harness` replaced whole except its
 *  `options`), keeping every key it does not name. */
export function writeConfig(home: string, account: string, changes: Partial<AgentConfig>): AgentConfig {
  const current = readConfig(home, account) ?? {};
  const next: AgentConfig = { ...current, ...changes };
  if (changes.harness && current.harness?.options) next.harness = { ...changes.harness, options: current.harness.options };
  writeJson(configPath(home, account), next);
  return next;
}

/** A client the console did not make: where it answers, the file holding its control-port token,
 *  and where its harness writes its logs (none for a bare client). */
export interface Attached {
  id: string;
  name: string;
  url: string;
  tokenFile: string;
  logs?: LogSource;
}

const attachedPath = (home: string) => join(home, "console", "attached.json");

export function loadAttached(home: string): Attached[] {
  const list = readJson<Attached[]>(attachedPath(home));
  return Array.isArray(list) ? list : [];
}

export function saveAttached(home: string, list: Attached[]): void {
  writeJson(attachedPath(home), list);
}

/** `runs/<run>.json`: an eval or training run, its members by account (or attached id). The run
 *  tooling owns these; the console reads them to group a run's agents. */
export interface RunConfig {
  id: string;
  label?: string;
  kind?: "eval" | "raid" | "party" | "bg" | "training";
  template?: { harness?: HarnessSettings };
  members: string[];
}

export function loadRuns(home: string): RunConfig[] {
  const dir = join(home, "runs");
  if (!existsSync(dir)) return [];
  return readdirSync(dir)
    .filter((f) => f.endsWith(".json"))
    .sort()
    .flatMap((f) => {
      const run = readJson<RunConfig>(join(dir, f));
      return run && Array.isArray(run.members) ? [{ ...run, id: f.slice(0, -5) }] : [];
    });
}

/** The run an agent belongs to, if any (the first by file name). */
export const runOf = (runs: RunConfig[], id: string) => runs.find((r) => r.members.includes(id)) ?? null;

/** The example harness's defaults, when nothing else names a model or goal. */
export const EXAMPLE_MODELS: Record<string, string> = { haiku: "claude-haiku-5-5", sonnet: "claude-sonnet-5-5" };
export const DEFAULT_GOAL = "Play your character: quest, level up and explore, as a thoughtful player would.";

export type SettingSource = "flag" | "run" | "agent" | "default";

/** What an agent launches with, and where each value came from. */
export interface Effective extends HarnessSettings {
  from: { kind: SettingSource; model: SettingSource; goal: SettingSource };
  run: { id: string; label: string } | null;
}

/** The harness's own defaults (the example agent's: `WRATHPLUS_AGENT_MODEL`, else Haiku). */
function defaults(kind: HarnessKind, env: Record<string, string | undefined>): { model: string | null; goal: string | null } {
  if (kind === "example") return { model: env.WRATHPLUS_AGENT_MODEL || EXAMPLE_MODELS.haiku!, goal: DEFAULT_GOAL };
  if (kind === "omp") return { model: env.WRATHPLUS_OMP_MODEL || "anthropic/claude-sonnet-5-5", goal: null };
  return { model: null, goal: null };
}

/**
 * The one place an agent's effective harness settings are decided, used by the console to show
 * them and by the example launcher to run them, so what the console shows is what launches.
 * Layers, each over the last: the harness's defaults; the agent's `agent.json`; the run template
 * (`runs/<run>.json`) for a run's member, so a run's members stay alike whatever their own files
 * say; then the launch flags (`flags.harness` is the harness being launched, which wins the kind).
 * A layer's model and goal count only when its kind is the effective kind.
 */
export function effectiveSettings(
  home: string,
  account: string,
  flags: { harness?: HarnessKind; model?: string; goal?: string } = {},
  env: Record<string, string | undefined> = process.env,
  runs: RunConfig[] = loadRuns(home),
): Effective {
  const run = runOf(runs, account);
  const layers: [SettingSource, Partial<HarnessSettings> | undefined][] = [
    ["agent", readConfig(home, account)?.harness],
    ["run", run?.template?.harness],
  ];
  let kind: HarnessKind = "none";
  let kindFrom: SettingSource = "default";
  for (const [from, layer] of layers) if (layer?.kind) [kind, kindFrom] = [layer.kind, from];
  if (flags.harness) [kind, kindFrom] = [flags.harness, "flag"];
  const base = defaults(kind, env);
  let model: [string | null, SettingSource] = [base.model, "default"];
  let goal: [string | null, SettingSource] = [base.goal, "default"];
  for (const [from, layer] of layers) {
    if (!layer || (layer.kind && layer.kind !== kind)) continue;
    if (layer.model) model = [layer.model, from];
    if (layer.goal?.trim()) goal = [layer.goal.trim(), from];
  }
  if (flags.model) model = [EXAMPLE_MODELS[flags.model] ?? flags.model, "flag"];
  if (flags.goal?.trim()) goal = [flags.goal.trim(), "flag"];
  return {
    kind,
    model: model[0],
    goal: goal[0],
    from: { kind: kindFrom, model: model[1], goal: goal[1] },
    run: run ? { id: run.id, label: run.label ?? run.id } : null,
  };
}
