import type { EvalRunRecord, EvalRunStatus, EvalRunView, EvalScore, RubricComponent } from "../../server/evals";
import type { EvalActivityItem } from "../../server/eval-live";
import type { LogSource } from "../../server/log-source";
import type { MapsAnswer } from "../../server/maps";
import type { NearbyAnswer, NearbyUnit } from "../../server/nearby";
export type { EvalActivityItem, EvalRunRecord, EvalRunStatus, EvalRunView, EvalScore, LogSource, MapsAnswer, NearbyAnswer, NearbyUnit, RubricComponent };

export interface EvalLiveView {
  live: boolean;
  badge: Badge;
  status: Status | null;
  activity: EvalActivityItem[];
}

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

/** `/status.world` (crates/wrathplus-agent/src/console.rs): the map id, world position and facing,
 *  the area under the player and its zone (`AreaTable.dbc` ids); null out of the world. A client
 *  built before it has no `world` key at all. */
export interface World { map: number; x: number; y: number; z: number; facing: number; area_id: number | null; zone_id: number | null }

export interface Status {
  state: string; in_world: boolean; cinematic: boolean; ui_ready?: boolean; time: number;
  contract: string | null; nav?: { source: string; detail?: string };
  player: Player | null;
  world?: World | null;
}

/** Spend in USD as the harness records it: its current session, since local midnight, and every
 *  session it has logged. null where the harness records none. */
export interface Spend { session: number | null; today: number | null; lifetime: number | null }
export type SpendPeriod = keyof Spend;

/** What the agent's harness has measured this session (its log adapter, agents/console/server);
 *  null where it has not (unmeasured is not zero). */
export interface Session { xpPerHour: number | null; deaths: number | null; quests: number | null; spend: Spend; turns: number | null }

export type LogKind = "planner" | "thinking" | "tool" | "wake" | "event" | "turn" | "death" | "level" | "quest" | "note";
/** One line of a harness's log, normalised (`GET /api/agents/:id/log`, `GET /api/feed`). A run of
 *  identical events written one after another comes as one line with the newest one's seq and time,
 *  `count` events in all from seq `from` (time `first`); `joins` marks a forward page's oldest line
 *  as more of the run the reader already shows as its newest. */
export interface LogEvent {
  agent: string; seq: number; at: string; kind: LogKind; text: string;
  count?: number; from?: number; first?: string; joins?: boolean;
}
export interface LogPage {
  harness: "example" | "omp" | null;
  /** The server's incarnation (new at each start): seqs and cursors belong to it. */
  incarnation: string;
  session: { id: string; started: string } | null;
  /** Newest first. */
  events: LogEvent[];
  /** The cursor for the next older page; null at the oldest event the server keeps. */
  before: number | null;
  /** The cursor to ask `after` next: with `after`, the page holds the earliest newer matching events
   *  and `more` says whether to ask again before the page is current. */
  after: number;
  more: boolean;
  /** The newest event's seq. */
  latest: number;
  /** Changes when lines already served were withdrawn (a log file was replaced): load afresh. */
  epoch: number;
  /** Lines newer than the asked `after` were dropped by the server before they were read. */
  gap: boolean;
  matched: number; kept: number; since: string | null;
}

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

/** The harness's notes (`GET /api/agents/:id/notes`): to-dos (example), plan and journal (OMP),
 *  the session's goal (example). */
export interface HarnessNotes {
  harness: "example" | "omp" | null;
  todos: { text: string; status: string }[];
  plan: string | null;
  journal: string | null;
  goal: { at: string; text: string } | null;
}

/** What playing under a rule cost (agents/mcp's rules.ts `Cost`). */
export interface RuleCost { hours: number; xp: number; quests: number; deaths: number; places?: number }

/** One rule (`GET /api/agents/:id/rules`, agents/console/server/rules.ts). */
export interface RuleView {
  id: string | null; rule: string; why: string | null; applies: string | null; where: string | null;
  state: "active" | "revised" | "dropped";
  set: string | null; setAt: number | null; recordedOnly: boolean;
  firstSet: string | null; revisions: number;
  ended: { at: string; why: string } | null; revisedBy: string | null;
  keeps: { count: number; last: { at: string | null; because: string; dropIf: string | null }[]; dropIf: string | null };
  /** From the lineage's first set for a revision (as the reflection counts), else from its set. */
  cost: RuleCost | null;
  /** A revision's own wording alone: from its set to its end. */
  own: RuleCost | null;
  /** The reflection's own line for the rule, as the agent reads it. */
  line: string;
}
export interface RuleGroup { root: string; active: boolean; rules: RuleView[] }
export interface RulesAnswer { harness: "example" | "omp" | null; sources: string[]; measured: boolean; groups: RuleGroup[] }

/** The quest log (`GET /api/agents/:id/quests`): the client's `/quests`, else the scorecard's newest
 *  sample (ids and completion only). */
export interface Quest {
  id: number | null; title: string | null; level: number | null; tag: string | null; daily: boolean; header: string | null;
  complete: boolean; failed: boolean; objectives: { text: string; done: boolean }[];
}
/** `error`: what the client said instead of its quest log (a Lua error, the UI loading). */
export interface QuestLog { source: "client" | "scorecard" | null; at: string | null; count: number | null; quests: Quest[]; error: string | null }

/** An agent's clips and recording (`GET /api/agents/:id/recordings`, console/server/recordings.ts). */
export interface Clip { name: string; bytes: number; created: string }
export interface Recordings {
  clips: Clip[];
  active: { started: string; seconds: number; frames: number; received: number; name: string } | null;
  /** How the last recording ended: `stalled` seconds at its end repeat the last frame (the client sent none). */
  last: { file: string | null; frames: number; received: number; seconds: number; source: "stream" | "screenshots" | null; stalled: number; error?: string } | null;
  maxSeconds: number;
  ffmpeg: boolean;
}
