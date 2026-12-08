// The agent console's server (`bun run agent dashboard`, http://127.0.0.1:17900): the Solid app
// built in agents/console, and the API it reads. One server for every agent: it reads the shared
// registry (`manager.ts`), asks each client's control port for `/status` and proxies its
// `/stream` and `/screenshot` frames (agents/console/server/video.ts), so a control-port token
// never reaches the browser; it also records clips (`recordings.ts`). Agents are the
// launcher's (the registry) and attached clients (`agent-config.ts`); changes go through
// `console-api.ts`, which needs the console token this server writes into the page.

import { randomBytes } from "node:crypto";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { createConnection } from "node:net";
import { extname, join, normalize, sep } from "node:path";
import { type LogSource, logSourceOf } from "../../console/server/log-source.ts";
import { listEvalRuns, readEvalRun } from "../../console/server/evals.ts";
import { evalRecordingsDir, readEvalActivity, readEvalClientLink, readEvalLastPose } from "../../console/server/eval-live.ts";
import { type Attached, effectiveSettings, HARNESSES, loadAttached, loadRuns, readConfig, type RunConfig } from "./agent-config.ts";
import { mutate } from "./console-api.ts";
import { HarnessLogs, type HarnessView } from "../../console/server/harness.ts";
import { type ExportCommand, MapCache, type Runner } from "../../console/server/maps.ts";
import { NearbyReader, yardsOf } from "../../console/server/nearby.ts";
import { clipFileInDir, listClipsInDir, Recorder, type Source } from "../../console/server/recordings.ts";
import { proxyStream, serveClip, videoRoute } from "../../console/server/video.ts";
import { agentDir, canonicalClientUrl, loadAgents, type ManagedAgent, mapExportCommand, runningOf, stateHome, tokenOf, urlOf } from "./manager.ts";

/** An agent the console shows: a launcher agent, or an attached client (its id as `account`), and
 *  where its harness logs are (`logs` in its agent.json or its attached entry; log-source.ts). */
export type Target = ManagedAgent & { attached?: Attached; logs: LogSource | null };

/** Every agent: the launcher's, then the attached clients. */
export function targets(home: string): Target[] {
  const managed = loadAgents(home).map((a) => ({ ...a, logs: logSourceOf(readConfig(home, a.account)?.logs) }));
  const attached = loadAttached(home).map((a) => ({ name: a.name, account: a.id, port: Number(new URL(a.url).port), attached: a, logs: logSourceOf(a.logs) }));
  return [...managed, ...attached];
}

/** Is anything listening on a local port? `closed` only for a refused connection; a timeout or
 *  any other error is `unknown`. */
export function portState(port: number, timeoutMs = 1500): Promise<"closed" | "open" | "unknown"> {
  return new Promise((resolve) => {
    const socket = createConnection({ host: "127.0.0.1", port });
    const done = (state: "closed" | "open" | "unknown") => { clearTimeout(timer); socket.destroy(); resolve(state); };
    const timer = setTimeout(() => done("unknown"), timeoutMs);
    socket.once("connect", () => done("open"));
    socket.once("error", (e: NodeJS.ErrnoException) => done(e.code === "ECONNREFUSED" ? "closed" : "unknown"));
  });
}

/** Why a launcher agent may still be running, or null when it is confirmed stopped: a live
 *  harness process (running.json), or anything but a refused connection on its control port. */
export async function stillRunning(home: string, agent: ManagedAgent): Promise<string | null> {
  const harness = runningOf(home, agent);
  if (harness) return `its harness is running (process ${harness.pid}); stop it first.`;
  const port = await portState(agent.port);
  if (port === "open") return `something is listening on its control port ${agent.port}; stop its client first.`;
  if (port === "unknown") return `its control port ${agent.port} could not be checked; try again once its client is stopped.`;
  return null;
}

/** The control-port token: the launcher's private file, or the file an attached client named. */
export function tokenFor(home: string, target: Target): string {
  return target.attached ? readFileSync(target.attached.tokenFile, "utf8").trim() : tokenOf(home, target);
}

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

/** One agent as the console lists it (agents/console/src/lib/types.ts, `AgentSummary`); `logs` is
 *  what its harness's log adapter reads (agents/console/server/harness.ts). */
export function summary(agent: Target, read: Probe, last: { status: Status; at: number } | undefined, home: string, runs: RunConfig[] = [], logs?: HarnessView | null) {
  const attached = agent.attached;
  const running = attached ? null : runningOf(home, agent);
  const config = attached ? null : readConfig(home, agent.account);
  // What the console edits (agent.json's harness), and what it launches with (run template,
  // agent.json, defaults: `effectiveSettings`, as the launcher resolves them).
  const settings = config?.harness ? { kind: config.harness.kind, model: config.harness.model ?? null, goal: config.harness.goal ?? null } : null;
  const effective = attached ? null : effectiveSettings(home, agent.account, {}, process.env, runs);
  const run = effective?.run ?? null;
  const m = logs?.metrics;
  return {
    id: agent.account,
    source: attached ? ("attached" as const) : ("launcher" as const),
    name: agent.name,
    account: attached ? null : agent.account,
    port: agent.port,
    url: attached?.url ?? urlOf(agent),
    group: run ? run.label : (config?.group?.label ?? null),
    run,
    settings,
    effective,
    logs: agent.logs,
    folder: attached ? null : agentDir(home, agent.account),
    attached: attached ? { tokenFile: attached.tokenFile } : null,
    harness: running
      ? { kind: "example" as const, model: running.model, goal: running.goal, started: running.started }
      : effective
        ? { kind: effective.kind, model: effective.model, goal: effective.goal, started: null }
        : { kind: agent.logs?.kind ?? ("none" as const), model: logs?.model ?? null, goal: null, started: m?.session?.started ?? null },
    badge: badgeOf(read),
    seen: last ? new Date(last.at).toISOString() : null,
    status: read.ok ? read.status : (last?.status ?? null),
    // What the harness measured: its log adapter's numbers (agents/console/server).
    session: {
      xpPerHour: m?.xpPerHour ?? null, deaths: m?.deaths ?? null, quests: m?.quests ?? null,
      spend: m?.spend ?? { session: null, lifetime: null, today: null }, turns: m?.turns ?? null,
    },
    last: logs ? logs.last : attached ? null : lastSaid(join(agentDir(home, agent.account), "notes")),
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

export interface DashboardOptions {
  home?: string;
  dist?: string;
  /** Replaces the `wrathplus-manager` binary for agent changes (tests). */
  manager?: string[];
  /** Replace how `wrathplus maps export` is found and run (tests). */
  mapExport?: ExportCommand;
  mapRunner?: Runner;
}

const recorders = new Set<Recorder>();

/** On Ctrl-C or a stop signal, finish the recordings running (their clips kept) before exiting. */
function finishOnSignal(recorder: Recorder): void {
  if (recorders.size === 0) {
    for (const signal of ["SIGINT", "SIGTERM"] as const) {
      process.once(signal, () => {
        const finishing = Promise.all([...recorders].map((r) => r.stopAll()));
        void Promise.race([finishing, Bun.sleep(5000)]).finally(() => process.exit(signal === "SIGINT" ? 130 : 143));
      });
    }
  }
  recorders.add(recorder);
}

/** The app's page with the console token in it, which mutating routes require. */
export function pageWithToken(html: string, token: string): string {
  return html.replace("</head>", `<meta name="console-token" content="${token}">\n</head>`);
}

export function serveDashboard(port: number, options: DashboardOptions = {}) {
  const home = options.home ?? stateHome();
  const dist = options.dist ?? join(CONSOLE_DIR, "dist");
  // The last good `/status` per account, so a client that stops answering keeps its last state.
  const lastGood = new Map<string, { status: Status; at: number }>();
  // Per server start; only the console's own page carries it (see `console-api.ts`).
  const consoleToken = randomBytes(24).toString("hex");
  const logs = new HarnessLogs(home);
  // The map art cache (`$WRATHPLUS_MAP_CACHE`, else <state home>/cache/maps) and the zone maps' reads.
  const maps = new MapCache(home, options.mapExport ?? (() => mapExportCommand(home)), options.mapRunner);
  const nearby = new NearbyReader();
  // Clips of the agents (recordings.ts); their ffmpeg finishes when the server is stopped.
  const recorder = new Recorder(home);
  finishOnSignal(recorder);
  const sourceOf = (id: string): Source | null => {
    const agent = targets(home).find((a) => a.account === id);
    if (!agent) return null;
    try {
      return { url: urlOf(agent), token: tokenFor(home, agent) };
    } catch {
      return null;
    }
  };
  const lastEvalStatus = new Map<string, Status>();
  const evalSourceOf = (runId: string): Source | null => {
    const view = readEvalRun(home, runId);
    if (!view || view.run.status !== "running") return null;
    const link = readEvalClientLink(home, runId);
    if (link) {
      // Recorded canonical client origin is authoritative: never redirect to a different client
      // if a mutable attached/managed registry id is retargeted after the eval started.
      const pinnedCanonical = canonicalClientUrl(link.url);
      if (link.tokenFile && existsSync(link.tokenFile)) {
        try {
          const token = readFileSync(link.tokenFile, "utf8").trim();
          if (token) return { url: link.url, token };
        } catch {
          // Fall through to canonical-matched registry target.
        }
      }
      const registryId = link.agentId ?? view.run.agentId;
      if (registryId) {
        const byId = targets(home).find((t) => t.account === registryId);
        if (byId && canonicalClientUrl(urlOf(byId)) === pinnedCanonical) {
          try {
            return { url: link.url, token: tokenFor(home, byId) };
          } catch {
            return null;
          }
        }
      }
      const matched = targets(home).find((t) => canonicalClientUrl(urlOf(t)) === pinnedCanonical);
      if (matched) {
        try {
          return { url: link.url, token: tokenFor(home, matched) };
        } catch {
          return null;
        }
      }
      return null;
    }
    return view.run.agentId ? sourceOf(view.run.agentId) : null;
  };
  async function probeSource(source: Source): Promise<Probe> {
    try {
      const response = await fetch(`${source.url}/status`, {
        headers: { Authorization: `Bearer ${source.token}` },
        signal: AbortSignal.timeout(STATUS_TIMEOUT_MS),
      });
      return response.ok ? { ok: true, status: (await response.json()) as Status } : { ok: false, why: "error" };
    } catch (error) {
      return { ok: false, why: error instanceof Error && error.name === "TimeoutError" ? "timeout" : "refused" };
    }
  }
  async function proxyFrame(source: Source, scale: string | null): Promise<Response> {
    const s = Math.min(1, Math.max(0.1, Number(scale) || 0.5));
    try {
      const response = await fetch(`${source.url}/screenshot?format=jpeg&quality=85&scale=${s}`, {
        headers: { Authorization: `Bearer ${source.token}` },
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

  async function check(agent: Target): Promise<Probe> {
    let token: string;
    try {
      token = tokenFor(home, agent);
    } catch {
      return { ok: false, why: "refused" };
    }
    const result = await probe(agent, token);
    if (result.ok) lastGood.set(agent.account, { status: result.status, at: Date.now() });
    return result;
  }

  async function read(agent: Target, runs = loadRuns(home)) {
    return summary(agent, await check(agent), lastGood.get(agent.account), home, runs, logs.view(agent));
  }

  async function frame(agent: Target, scale: string | null): Promise<Response> {
    try {
      return await proxyFrame({ url: urlOf(agent), token: tokenFor(home, agent) }, scale);
    } catch {
      return new Response(null, { status: 502 });
    }
  }

  /** A read-only control-port GET with the token added here; null without a token to send. */
  function clientGet(agent: Target, path: string): Promise<Response> | null {
    let token: string;
    try {
      token = tokenFor(home, agent);
    } catch {
      return null;
    }
    return fetch(`${urlOf(agent)}${path}`, { headers: { Authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(5_000) });
  }

  return Bun.serve({
    port,
    hostname: "127.0.0.1",
    error() {
      return Response.json({ error: "The console server failed; see its terminal." }, { status: 500 });
    },
    async fetch(request, server) {
      const url = new URL(request.url);
      const path = url.pathname;
      // A page elsewhere that rebinds its own name to 127.0.0.1 is still not this console.
      const host = request.headers.get("Host");
      if (host !== `127.0.0.1:${server.port}` && host !== `localhost:${server.port}`) return new Response("Wrong host", { status: 421 });
      if (request.method !== "GET") {
        const running = async (account: string) => {
          const agent = loadAgents(home).find((a) => a.account === account);
          return agent ? stillRunning(home, agent) : "it is not in the registry.";
        };
        const exportMaps = () => {
          const run = maps.start();
          return run.started ? Response.json(maps.answer(), { status: 202 }) : Response.json({ error: run.error }, { status: 409 });
        };
        const done = await mutate(request, path, { home, port: server.port!, consoleToken, manager: options.manager, stillRunning: running, exportMaps, recorder, sourceOf, evalSourceOf });
        return done ?? new Response("Method not allowed", { status: 405 });
      }
      if (path === "/api/harnesses") return Response.json(HARNESSES);
      if (path === "/api/evals") {
        return Response.json(listEvalRuns(home), { headers: { "Cache-Control": "no-store" } });
      }
      const evalMatch = path.match(/^\/api\/evals\/([^/]+)(?:\/(live|stream|frame|nearby|recordings)(?:\/([^/]+))?)?$/);
      if (evalMatch) {
        const runId = decodeURIComponent(evalMatch[1]!);
        const sub = evalMatch[2];
        const arg = evalMatch[3];
        const found = readEvalRun(home, runId);
        if (!found) return Response.json({ error: "no such eval run" }, { status: 404 });
        if (!sub) return Response.json(found, { headers: { "Cache-Control": "no-store" } });
        if (sub === "recordings") {
          const dir = evalRecordingsDir(home, runId);
          if (!arg) {
            return Response.json(
              { clips: listClipsInDir(dir), ...recorder.status(`eval:${runId}`) },
              { headers: { "Cache-Control": "no-store" } },
            );
          }
          const name = decodeURIComponent(arg);
          const file = clipFileInDir(dir, name);
          if (!file) return Response.json({ error: "no such clip" }, { status: 404 });
          return serveClip(file, name, request, url.searchParams.get("download") === "1");
        }
        if (arg) return Response.json({ error: "not found" }, { status: 404 });
        const source = evalSourceOf(runId);
        if (sub === "stream") {
          if (!source) return Response.json({ error: "eval client not live" }, { status: 404 });
          const pinnedCanonical = canonicalClientUrl(source.url);
          return proxyStream(source, url, request.signal, () => {
            const current = evalSourceOf(runId);
            return current !== null && canonicalClientUrl(current.url) === pinnedCanonical;
          });
        }
        if (sub === "frame") {
          return source ? proxyFrame(source, url.searchParams.get("scale")) : new Response(null, { status: 404 });
        }
        if (sub === "nearby") {
          if (!source) return Response.json({ state: "offline", units: [] }, { headers: { "Cache-Control": "no-store" } });
          const read = await nearby.read(
            `eval:${runId}`,
            (p) => fetch(`${source.url}${p}`, { headers: { Authorization: `Bearer ${source.token}` }, signal: AbortSignal.timeout(5_000) }),
            yardsOf(url.searchParams.get("yards")),
          );
          return Response.json(read, { headers: { "Cache-Control": "no-store" } });
        }
        // GET /api/evals/:id/live
        const limit = Number(url.searchParams.get("limit") ?? 80);
        const activity = readEvalActivity(home, runId, Number.isFinite(limit) ? limit : 80);
        if (source) {
          const read = await probeSource(source);
          if (read.ok) lastEvalStatus.set(runId, read.status);
          const status = read.ok ? read.status : (lastEvalStatus.get(runId) ?? null);
          return Response.json(
            { live: read.ok, badge: badgeOf(read), status, activity },
            { headers: { "Cache-Control": "no-store" } },
          );
        }
        const pose = readEvalLastPose(home, runId);
        const fallbackStatus = pose
          ? {
              state: "Recorded",
              in_world: true,
              player: {
                name: found.run.character?.name ?? found.run.model,
                class: found.run.character?.class ?? undefined,
                level: found.score?.metrics.level ?? 1,
              },
              world: pose,
            }
          : null;
        return Response.json(
          { live: false, badge: "offline" as Badge, status: fallbackStatus, activity },
          { headers: { "Cache-Control": "no-store" } },
        );
      }
      if (path === "/api/agents") {
        const runs = loadRuns(home);
        return Response.json(await Promise.all(targets(home).map((a) => read(a, runs))));
      }
      const harness = logs.route(url, () => targets(home));
      if (harness) return harness;
      const map = maps.route(url);
      if (map) return map;
      const near = path.match(/^\/api\/agents\/([^/]+)\/nearby$/);
      if (near) {
        const agent = targets(home).find((a) => a.account === decodeURIComponent(near[1]!));
        if (!agent) return Response.json({ error: "no such agent" }, { status: 404 });
        const read = await nearby.read(agent.account, (p) => clientGet(agent, p), yardsOf(url.searchParams.get("yards")));
        return Response.json(read, { headers: { "Cache-Control": "no-store" } });
      }
      const quests = await logs.quests(url, () => targets(home), (agent) => (path) => clientGet(agent, path));
      if (quests) return quests;
      const video = await videoRoute(request, url, home, recorder, sourceOf);
      if (video) return video;
      const match = path.match(/^\/api\/agents\/([^/]+)(\/frame)?$/);
      if (match) {
        const account = decodeURIComponent(match[1]!);
        const agent = targets(home).find((a) => a.account === account);
        if (!agent) return Response.json({ error: "no such agent" }, { status: 404 });
        return match[2] ? frame(agent, url.searchParams.get("scale")) : Response.json(await read(agent));
      }
      if (path.startsWith("/api/")) return Response.json({ error: "not found" }, { status: 404 });
      const found = staticFile(dist, path);
      if (!found) return new Response("Not found", { status: 404 });
      if (found.file === join(dist, "index.html")) {
        const page = pageWithToken(readFileSync(found.file, "utf8"), consoleToken);
        return new Response(page, { headers: { "Content-Type": found.type, "Cache-Control": "no-store" } });
      }
      return new Response(Bun.file(found.file), { headers: { "Content-Type": found.type } });
    },
  });
}
