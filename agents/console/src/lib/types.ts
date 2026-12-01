import type { LogSource } from "../../server/log-source";
export type { LogSource };

// The console API's shapes (served by agents/example/src/dashboard.ts). `Status` is the client's
// control-port `GET /status` body, passed through verbatim.

export type Badge = "offline" | "stale" | "dead" | "combat" | "login" | "world";
export type HarnessKind = "example" | "omp" | "none";

export interface Player {
  name: string; level: number; race: string; class: string; class_name: string;
  health: number; health_max: number; power: number; power_max: number;
  dead: boolean; combat: boolean; zone: string; subzone: string;
  map_x: number | null; map_y: number | null; target: string | null;
}

export interface Status {
  state: string; in_world: boolean; cinematic: boolean; ui_ready?: boolean; time: number;
  contract: string | null; nav?: { source: string; detail?: string };
  player: Player | null;
}

/** What a harness has measured this session; null until its adapter reports (later slices). */
export interface Session { xpPerHour: number | null; deaths: number | null; quests: number | null; cost: number | null }

/** What the console edits: the agent's agent.json harness (an attached client: its harness kind). */
export interface HarnessSettings { kind: HarnessKind; model: string | null; goal: string | null }

export interface AgentSummary {
  /** The launcher's account, or an attached client's lower-case id. */
  id: string;
  /** `launcher`: made by the launcher (account, secrets, registry); `attached`: a client started elsewhere. */
  source: "launcher" | "attached";
  name: string; account: string | null; port: number; url: string; group: string | null;
  /** The eval/training run (`runs/<run>.json`) it belongs to; its harness is the run's. */
  run: { id: string; label: string } | null;
  settings: HarnessSettings | null;
  /** What it launches with (run template, agent.json, defaults), each value's source named. */
  effective: Effective | null;
  /** Where its harness logs are (agent.json or the attached entry). */
  logs: LogSource | null;
  /** The agent's private folder (launcher agents). */
  folder: string | null;
  /** Where an attached client's token is: the path only, never the token. */
  attached: { tokenFile: string } | null;
  /** What drives it now (running.json while the example harness runs), else its effective settings. */
  harness: { kind: HarnessKind; model: string | null; goal: string | null; started: string | null };
  badge: Badge;
  /** When the client last answered `/status`; null if it never has since the console started. */
  seen: string | null;
  status: Status | null;
  session: Session;
  last: { at: string; text: string } | null;
}

/** A harness the console offers, with its models (`GET /api/harnesses`). */
export interface Harness { kind: HarnessKind; label: string; hint: string; models: string[] }

export type SettingSource = "flag" | "run" | "agent" | "default";
export interface Effective extends HarnessSettings {
  from: { kind: SettingSource; model: SettingSource; goal: SettingSource };
  run: { id: string; label: string } | null;
}

export interface AgentInput { name: string; port?: number; harness: HarnessSettings }
export interface AttachInput { name: string; url: string; tokenFile: string; logs: LogSource | null }
