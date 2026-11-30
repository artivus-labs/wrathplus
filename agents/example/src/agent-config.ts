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
 *  and its harness's logs (read by later slices). */
export interface Attached {
  id: string;
  name: string;
  url: string;
  tokenFile: string;
  logs: { kind: HarnessKind; paths: string[] };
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
