import type { AgentSummary } from "./types";

async function get<T>(path: string): Promise<T> {
  const r = await fetch(path);
  if (!r.ok) throw new Error(`${r.status} ${path}`);
  return r.json() as Promise<T>;
}

export const api = {
  agents: () => get<AgentSummary[]>("/api/agents"),
  agent: (id: string) => get<AgentSummary>(`/api/agents/${encodeURIComponent(id)}`),
  /** A frame from the agent's client, through the console server (which holds the token). */
  frame: (id: string, scale: number) => `/api/agents/${encodeURIComponent(id)}/frame?scale=${scale}`,
};
