// Pluggable eval driver contract (`agents/example/src/evals/`): Claude first, with Codex, Gemini
// and OpenRouter drivers plugging into the same runner, live scorer and Console view.

import type { EvalDefinition, EvalRunRecord, EvalScore } from "../../../console/server/evals.ts";

export interface DriverProgress {
  turns: number;
  toolCalls: number;
  costUsd: number | null;
  tokens: { input: number; output: number; cacheRead: number } | null;
}

export interface DriverContext {
  runId: string;
  evalDef: EvalDefinition;
  model: string;
  effort?: "low" | "medium" | "high" | "max";
  /** Client control-port base URL, e.g. http://127.0.0.1:17980. */
  url: string;
  /** Client control-port bearer token (kept off argv via tokenFile). */
  token: string;
  /** Path to `agents/mcp/src/index.ts`. */
  mcpEntry: string;
  /** Enforced observation contract (`wrathbench` by default). */
  contract: string | null;
  /** Whether built-in `Goals.on` autoplay is allowed (false = direct driving). */
  autoplay: boolean;
  /** Directory for this run's `wrath-session/1` record (`WRATHPLUS_SESSION_DIR`). */
  sessionDir: string;
  /** Directory for MCP scratchpad/state (`WRATHPLUS_MCP_STATE_DIR`). */
  mcpStateDir: string;
  /** Optional shared party events JSONL file (`WRATHPLUS_PARTY_EVENTS_FILE`). */
  partyEventsFile?: string;
  /** Optional party role metadata for continuation prompts. */
  party?: EvalRunRecord["party"];
  /** Optional max turns cap (smoke runs). */
  maxTurns?: number;
  /** Aborted by the eval monitor when the goal completes, wall clock expires, or user stops. */
  signal: AbortSignal;
  /** Current live score snapshot, for concise turn-boundary nudges. */
  latestScore: () => EvalScore | null;
  /** Persist updated turns / tool calls / spend into run.json while running. */
  onProgress: (progress: DriverProgress) => void;
  /** Log a line to stdout / run log. */
  log: (line: string) => void;
}

export interface DriverResult extends DriverProgress {
  endReason: string;
  error?: string;
}

export interface EvalDriver {
  readonly id: string;
  readonly label: string;
  run(ctx: DriverContext): Promise<DriverResult>;
}

export type EvalRunnerSummary = {
  run: EvalRunRecord;
  score: EvalScore;
};
