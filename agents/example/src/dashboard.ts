// The agent console's server (`bun run agent dashboard`, http://127.0.0.1:17900): the Solid app
// built in agents/console, and the API it reads. One server for every agent: it reads the shared
// registry (`manager.ts`), asks each client's control port for `/status` and proxies its
// `/screenshot` stream, so a control-port token never reaches the browser.

import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { extname, join, normalize, sep } from "node:path";
import { agentDir, loadAgents, type ManagedAgent, runningOf, stateHome, tokenOf, urlOf } from "./manager.ts";

/** The console app's folder: agents/console beside this package. */
export const CONSOLE_DIR = join(import.meta.dir, "..", "..", "console");
/** No answer from a client that is up for this long and it shows as stale. */
export const STATUS_TIMEOUT_MS = 1500;

export type Badge = "offline" | "stale" | "dead" | "combat" | "login" | "world";
type Status = { state?: string; in_world?: boolean; player?: { dead?: boolean; combat?: boolean } | null } & Record<string, unknown>;

/** One `/status` read: the body, or why there is none. A refused connection means no client;
 *  a timeout or an error status means a client that is up but not answering. */
export type Probe = { ok: true; status: Status } | { ok: false; why: "refused" | "timeout" | "error" };

export async function probe(agent: ManagedAgent, token: string): Promise<Probe> {
  try {
    const response = await fetch(`${urlOf(agent)}/status`, {
      headers: { Authorization: `Bearer ${token}` },
      signal: AbortSignal.timeout(STATUS_TIMEOUT_MS),
    });
    return response.ok ? { ok: true, status: (await response.json()) as Status } : { ok: false, why: "error" };
  } catch (error) {
    return { ok: false, why: error instanceof Error && error.name === "TimeoutError" ? "timeout" : "refused" };
  }
}

/** The state an agent shows as: no client, a client not answering, not in the world, then dead,
 *  fighting or playing. */
export function badgeOf(read: Probe): Badge {
  if (!read.ok) return read.why === "refused" ? "offline" : "stale";
  const { status } = read;
  if (!status.in_world || !status.player) return "login";
  if (status.player.dead) return "dead";
  if (status.player.combat) return "combat";
  return "world";
}

interface SessionLine { at: string; kind: string; text: string }

/** The newest session log's lines (the example agent's `notes/sessions/*.jsonl`), oldest first. */
export function sessionLines(notes: string, tail = 200): SessionLine[] {
  const dir = join(notes, "sessions");
  if (!existsSync(dir)) return [];
  const newest = readdirSync(dir).filter((f) => f.endsWith(".jsonl")).sort().pop();
  if (!newest) return [];
  const lines: SessionLine[] = [];
  for (const raw of readFileSync(join(dir, newest), "utf8").trim().split("\n").slice(-tail)) {
    try {
      const entry = JSON.parse(raw) as SessionLine;
      lines.push({ at: entry.at, kind: entry.kind, text: entry.text.split("\n[Now:")[0]!.trim() });
    } catch {
      // A line being written.
    }
  }
  return lines;
}

/** What the planner last said in words: not a tool call (`→ …`) or its thinking. */
export function lastSaid(notes: string): { at: string; text: string } | null {
  const said = sessionLines(notes).filter((l) => l.kind === "planner" && !l.text.startsWith("→") && !l.text.startsWith("(thinking)"));
  const last = said.at(-1);
  return last ? { at: last.at, text: last.text.slice(0, 600) } : null;
}

/** One agent as the console lists it (agents/console/src/lib/types.ts, `AgentSummary`). */
export function summary(agent: ManagedAgent, read: Probe, last: { status: Status; at: number } | undefined, home: string) {
  const running = runningOf(home, agent);
  return {
    id: agent.account,
    name: agent.name,
    account: agent.account,
    port: agent.port,
    group: null,
    harness: running
      ? { kind: "example" as const, model: running.model, goal: running.goal, started: running.started }
      : { kind: "none" as const, model: null, goal: null, started: null },
    badge: badgeOf(read),
    seen: last ? new Date(last.at).toISOString() : null,
    status: read.ok ? read.status : (last?.status ?? null),
    // What the harness measured (XP/h, deaths, quests, spend) comes with its log adapter.
    session: { xpPerHour: null, deaths: null, quests: null, cost: null },
    last: lastSaid(join(agentDir(home, agent.account), "notes")),
  };
}

const TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8", ".js": "text/javascript", ".css": "text/css",
  ".woff2": "font/woff2", ".woff": "font/woff", ".svg": "image/svg+xml", ".png": "image/png",
};

/** A file of the built app, or index.html for the app's own routes; never outside `dist`. */
export function staticFile(dist: string, path: string): { file: string; type: string } | null {
  const file = normalize(join(dist, decodeURIComponent(path)));
  if (!file.startsWith(dist + sep)) return null;
  if (existsSync(file) && statSync(file).isFile()) return { file, type: TYPES[extname(file)] ?? "application/octet-stream" };
  if (extname(path)) return null;
  const index = join(dist, "index.html");
  return existsSync(index) ? { file: index, type: TYPES[".html"]! } : null;
}

/** Is the built app older than its sources (or missing)? */
export function needsBuild(consoleDir = CONSOLE_DIR): boolean {
  const built = join(consoleDir, "dist", "index.html");
  if (!existsSync(built)) return true;
  const newest = (path: string): number =>
    statSync(path).isDirectory() ? Math.max(0, ...readdirSync(path).map((f) => newest(join(path, f)))) : statSync(path).mtimeMs;
  return Math.max(newest(join(consoleDir, "src")), newest(join(consoleDir, "index.html"))) > statSync(built).mtimeMs;
}

/** Build the app if it is stale; it needs `bun install` in agents/console once. */
export function ensureBuilt(consoleDir = CONSOLE_DIR): void {
  if (!needsBuild(consoleDir)) return;
  if (!existsSync(join(consoleDir, "node_modules"))) {
    throw new Error(`The console app is not built. Once: cd ${consoleDir} && bun install && bun run build`);
  }
  const build = Bun.spawnSync(["bun", "run", "build"], { cwd: consoleDir, stdout: "inherit", stderr: "inherit" });
  if (build.exitCode !== 0) throw new Error("Building the console app failed (see above).");
}

export interface DashboardOptions { home?: string; dist?: string }

export function serveDashboard(port: number, options: DashboardOptions = {}) {
  const home = options.home ?? stateHome();
  const dist = options.dist ?? join(CONSOLE_DIR, "dist");
  // The last good `/status` per account, so a client that stops answering keeps its last state.
  const lastGood = new Map<string, { status: Status; at: number }>();

  async function read(agent: ManagedAgent) {
    let token: string;
    try {
      token = tokenOf(home, agent);
    } catch {
      return summary(agent, { ok: false, why: "refused" }, lastGood.get(agent.account), home);
    }
    const result = await probe(agent, token);
    if (result.ok) lastGood.set(agent.account, { status: result.status, at: Date.now() });
    return summary(agent, result, lastGood.get(agent.account), home);
  }

  async function frame(agent: ManagedAgent, scale: string | null): Promise<Response> {
    const s = Math.min(1, Math.max(0.1, Number(scale) || 0.5));
    try {
      const response = await fetch(`${urlOf(agent)}/screenshot?format=jpeg&quality=85&scale=${s}`, {
        headers: { Authorization: `Bearer ${tokenOf(home, agent)}` },
        signal: AbortSignal.timeout(10_000),
      });
      if (!response.ok) return new Response(null, { status: 502 });
      const headers = new Headers({ "Content-Type": "image/jpeg", "Cache-Control": "no-store" });
      const meta = response.headers.get("X-Agent-Frame");
      if (meta) headers.set("X-Agent-Frame", meta);
      return new Response(response.body, { headers });
    } catch {
      return new Response(null, { status: 502 });
    }
  }

  return Bun.serve({
    port,
    hostname: "127.0.0.1",
    async fetch(request) {
      const url = new URL(request.url);
      const path = url.pathname;
      if (request.method !== "GET") return new Response("Method not allowed", { status: 405 });
      if (path === "/api/agents") return Response.json(await Promise.all(loadAgents(home).map(read)));
      const match = path.match(/^\/api\/agents\/([^/]+)(\/frame)?$/);
      if (match) {
        const account = decodeURIComponent(match[1]!);
        const agent = loadAgents(home).find((a) => a.account === account);
        if (!agent) return Response.json({ error: "no such agent" }, { status: 404 });
        return match[2] ? frame(agent, url.searchParams.get("scale")) : Response.json(await read(agent));
      }
      if (path.startsWith("/api/")) return Response.json({ error: "not found" }, { status: 404 });
      const found = staticFile(dist, path);
      if (!found) return new Response("Not found", { status: 404 });
      return new Response(Bun.file(found.file), { headers: { "Content-Type": found.type } });
    },
  });
}
