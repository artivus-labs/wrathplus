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

export interface AgentSummary {
  id: string; name: string; account: string; port: number; group: string | null;
  harness: { kind: HarnessKind; model: string | null; goal: string | null; started: string | null };
  badge: Badge;
  /** When the client last answered `/status`; null if it never has since the console started. */
  seen: string | null;
  status: Status | null;
  session: Session;
  last: { at: string; text: string } | null;
}
