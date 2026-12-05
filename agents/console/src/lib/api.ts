import { type LogQuery, logQuery } from "./logfeed";
import type { AgentInput, AgentSummary, AttachInput, EvalLiveView, EvalRunView, Harness, HarnessNotes, HarnessSettings, LogEvent, LogPage, MapsAnswer, NearbyAnswer, QuestLog, Recordings, RulesAnswer } from "./types";

async function get<T>(path: string): Promise<T> {
  const r = await fetch(path);
  if (!r.ok) throw new Error(`${r.status} ${path}`);
  return r.json() as Promise<T>;
}

/** The console token the server wrote into this page: changes are refused without it. */
const consoleToken = () => document.querySelector<HTMLMetaElement>('meta[name="console-token"]')?.content ?? "";

/** A change: JSON with the console token; the server's own error message on failure. */
async function send<T>(method: "POST" | "PUT" | "DELETE", path: string, body: unknown): Promise<T> {
  const r = await fetch(path, {
    method,
    headers: { "Content-Type": "application/json", "X-Console-Token": consoleToken() },
    body: JSON.stringify(body),
  });
  const answer = (await r.json().catch(() => ({}))) as { error?: string };
  if (!r.ok) throw new Error(answer.error ?? `${r.status} ${path}`);
  return answer as T;
}

const at = (id: string) => encodeURIComponent(id);

export const api = {
  agents: () => get<AgentSummary[]>("/api/agents"),
  agent: (id: string) => get<AgentSummary>(`/api/agents/${at(id)}`),
  harnesses: () => get<Harness[]>("/api/harnesses"),
  /** A frame from the agent's client, through the console server (which holds the token). */
  frame: (id: string, scale: number) => `/api/agents/${at(id)}/frame?scale=${scale}`,
  /** The client's live MJPEG stream, through the console server; 404 with `fallback` for a client without one. */
  stream: (id: string, scale: number) => `/api/agents/${at(id)}/stream?scale=${scale}&fps=30&quality=75`,
  /** The agent's clips and the recording running. */
  recordings: (id: string) => get<Recordings>(`/api/agents/${at(id)}/recordings`),
  clip: (id: string, name: string, download = false) => `/api/agents/${at(id)}/recordings/${at(name)}${download ? "?download=1" : ""}`,
  record: (id: string, seconds?: number) => send<{ recording: string; seconds: number }>("POST", `/api/agents/${at(id)}/record`, seconds ? { seconds } : {}),
  stopRecording: (id: string) => send<{ clip: string | null; error: string | null }>("POST", `/api/agents/${at(id)}/record/stop`, {}),
  deleteClip: (id: string, name: string) => send<unknown>("DELETE", `/api/agents/${at(id)}/recordings/${at(name)}`, {}),
  /** A launcher agent: the server runs `wrathplus-manager agents add`, then writes its agent.json. */
  create: (input: AgentInput) => send<{ id: string }>("POST", "/api/agents", input),
  update: (id: string, harness: HarnessSettings) => send<{ id: string }>("PUT", `/api/agents/${at(id)}`, { harness }),
  remove: (id: string, deleteFiles: boolean) => send<unknown>("DELETE", `/api/agents/${at(id)}`, { deleteFiles }),
  attach: (input: AttachInput) => send<{ id: string }>("POST", "/api/attached", input),
  reattach: (id: string, input: AttachInput) => send<{ id: string }>("PUT", `/api/attached/${at(id)}`, input),
  detach: (id: string) => send<unknown>("DELETE", `/api/attached/${at(id)}`, {}),
  /** A page of the agent's harness log, newest first; `after` pages forward from a cursor. */
  log: (id: string, query: LogQuery) => get<LogPage>(`/api/agents/${at(id)}/log?${logQuery(query)}`),
  /** The newest notable lines across agents: planner words, deaths, levels, quests. */
  feed: (limit = 12) => get<LogEvent[]>(`/api/feed?limit=${limit}`),
  /** To-dos, plan, journal and session goal, as the harness keeps them. */
  notes: (id: string) => get<HarnessNotes>(`/api/agents/${at(id)}/notes`),
  /** Every rule the agent set itself, by lineage, with its keeps and cost. */
  rules: (id: string) => get<RulesAnswer>(`/api/agents/${at(id)}/rules`),
  /** The quest log: the client's, else the scorecard's newest sample. */
  quests: (id: string) => get<QuestLog>(`/api/agents/${at(id)}/quests`),
  /** The map art cache: where it is, its index, and the export's state. */
  maps: () => get<MapsAnswer>("/api/maps"),
  /** Run `wrathplus maps export` into the cache (the server finds the client and the install). */
  exportMaps: () => send<MapsAnswer>("POST", "/api/maps/export", {}),
  /** The units and players around the agent, from its client's `/nearby`. */
  nearby: (id: string, yards: number) => get<NearbyAnswer>(`/api/agents/${at(id)}/nearby?yards=${yards}`),
  /** Recorded eval runs and rubric scores (`<state home>/evals/`). */
  evals: () => get<EvalRunView[]>("/api/evals"),
  evalRun: (id: string) => get<EvalRunView>(`/api/evals/${at(id)}`),
  evalLive: (id: string, limit = 80) => get<EvalLiveView>(`/api/evals/${at(id)}/live?limit=${limit}`),
  evalFrame: (id: string, scale: number) => `/api/evals/${at(id)}/frame?scale=${scale}`,
  evalStream: (id: string, scale: number) => `/api/evals/${at(id)}/stream?scale=${scale}&fps=30&quality=75`,
  evalNearby: (id: string, yards: number) => get<NearbyAnswer>(`/api/evals/${at(id)}/nearby?yards=${yards}`),
  evalRecordings: (id: string) => get<Recordings>(`/api/evals/${at(id)}/recordings`),
  evalClip: (id: string, name: string, download = false) => `/api/evals/${at(id)}/recordings/${at(name)}${download ? "?download=1" : ""}`,
  evalRecord: (id: string, seconds?: number) => send<{ recording: string; seconds: number }>("POST", `/api/evals/${at(id)}/record`, seconds ? { seconds } : {}),
  evalStopRecording: (id: string) => send<{ clip: string | null; error: string | null }>("POST", `/api/evals/${at(id)}/record/stop`, {}),
  evalDeleteClip: (id: string, name: string) => send<unknown>("DELETE", `/api/evals/${at(id)}/recordings/${at(name)}`, {}),
};
