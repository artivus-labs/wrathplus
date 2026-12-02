// The files a log source stands for, decided once for everything that reads them (the adapters'
// logs, notes and scorecard; the Rules tab's rule store, module headers and costs): the paths the
// record names win, and what it leaves out is found where the harness puts it.
//
//   example  notes: as given; judge: `paths.judge`, else `<state>/home/Agent/judge` where state is
//            `paths.state` or the notes folder's parent (the launcher's agent folder)
//   omp      log: `paths.log`, else `<state>/launcher.log`, else `<state>/agent.log`; usage:
//            `<state>/usage.jsonl`; notes: `<state>/work/notes`; judge: `<state>/home/Agent/judge`
//   both     modules: `scripts` beside the judge folder (agents/mcp's judgeFolder is `judge` beside
//            the modules folder)
//
// A default judge folder counts only when it exists; one the record names always counts.

import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import type { LogSource } from "./log-source.ts";

export interface ExamplePaths { kind: "example"; notes: string; judge?: string; modules?: string }
export interface OmpPaths { kind: "omp"; log: string; usage: string; notes: string; judge?: string; modules?: string }
export type EffectivePaths = ExamplePaths | OmpPaths;

/** The client's modules folder for a judge folder, when it exists. */
export function modulesBeside(judge: string | undefined): string | undefined {
  const dir = judge ? join(dirname(judge), "scripts") : undefined;
  return dir && existsSync(dir) ? dir : undefined;
}

/** A judge folder: the one named, else the default under `state` when it exists. */
function judgeOf(named: string | undefined, state: string | undefined): string | undefined {
  if (named) return named;
  const found = state ? join(state, "home", "Agent", "judge") : undefined;
  return found && existsSync(found) ? found : undefined;
}

const withJudge = (judge: string | undefined) => {
  const modules = modulesBeside(judge);
  return { ...(judge ? { judge } : {}), ...(modules ? { modules } : {}) };
};

/** Every path a source stands for. */
export function effectivePaths(source: LogSource): EffectivePaths {
  const p = source.paths;
  if (source.kind === "example") {
    const notes = p.notes ?? "";
    return { kind: "example", notes, ...withJudge(judgeOf(p.judge, p.state ?? (notes ? dirname(notes) : undefined))) };
  }
  const state = p.state ?? "";
  const log = p.log ?? (existsSync(join(state, "launcher.log")) ? join(state, "launcher.log") : join(state, "agent.log"));
  return {
    kind: "omp", log, usage: p.usage ?? join(state, "usage.jsonl"), notes: p.notes ?? join(state, "work", "notes"),
    ...withJudge(judgeOf(p.judge, p.state)),
  };
}
