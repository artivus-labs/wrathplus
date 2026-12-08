// The console's mutating routes (agents/console/DESIGN.md, 2.3 and 4.3), served by dashboard.ts:
//
//   POST   /api/agents                 { name, port?, harness }   a launcher agent, through the CLI
//   PUT    /api/agents/:account        { harness }                its agent.json
//   DELETE /api/agents/:account        { deleteFiles }            through the CLI
//   POST   /api/attached               { name, url, tokenFile, logs }
//   PUT    /api/attached/:id           the same
//   DELETE /api/attached/:id           forget it (nothing else is touched)
//   POST   /api/maps/export            run `wrathplus maps export` into the map cache (maps.ts)
//   POST   /api/agents/:id/record      { seconds?, scale? }       record its client (recordings.ts)
//   POST   /api/agents/:id/record/stop                            finish the clip
//   DELETE /api/agents/:id/recordings/:name                       delete a clip
//
// Accounts, passwords, tokens and the registry belong to the launcher's CLI (`wrathplus-manager
// agents`); this file only edits the console's own records (agent-config.ts). Any page in the
// browser can send requests to 127.0.0.1, so every route here needs the console token the server
// put in the page, an Origin of the console itself, and a JSON body (which a plain form cannot
// send). Nothing here returns a token.

import { timingSafeEqual } from "node:crypto";
import { existsSync, readFileSync, statSync } from "node:fs";
import { isAbsolute } from "node:path";
import {
  type Attached,
  HARNESSES,
  type HarnessKind,
  type HarnessSettings,
  loadAttached,
  loadRuns,
  runOf,
  saveAttached,
  writeConfig,
} from "./agent-config.ts";
import { checkLogSource } from "../../console/server/log-source.ts";
import { readEvalRun } from "../../console/server/evals.ts";
import { evalRecordingsDir } from "../../console/server/eval-live.ts";
import { addAgent, canonicalClientUrl, loadAgents, removeAgent } from "./manager.ts";
import { deleteClip, deleteClipInDir, type Recorder } from "../../console/server/recordings.ts";
import type { SourceOf } from "../../console/server/video.ts";

export interface ApiContext {
  home: string;
  /** The console server's own port, for the Origin check. */
  port: number;
  consoleToken: string;
  /** Replaces the `wrathplus-manager` binary (tests). */
  manager?: string[];
  /** Why the agent may still be running, or null once its client is confirmed stopped (nothing
   *  listening on its port) and no harness process of its is alive. Removal fails closed on it. */
  stillRunning: (account: string) => Promise<string | null>;
  /** `POST /api/maps/export`: start `wrathplus maps export` into the console's map cache. */
  exportMaps?: () => Response;
  /** The agents' recordings and where each agent's client is (video.ts); without them, no
   *  recording routes. */
  recorder?: Recorder;
  sourceOf?: SourceOf;
  /** Active eval run control port + token resolver (only returns a source while the eval is running). */
  evalSourceOf?: SourceOf;
}

const MAX_BODY = 16 * 1024;
const fail = (status: number, error: string) => Response.json({ error }, { status });

/** Why a mutating request is refused, or null to let it through. */
export function refusal(request: Request, port: number, consoleToken: string): Response | null {
  const origin = request.headers.get("Origin");
  if (origin !== `http://127.0.0.1:${port}` && origin !== `http://localhost:${port}`) return fail(403, "Changes are only accepted from the console's own page.");
  const given = Buffer.from(request.headers.get("X-Console-Token") ?? "");
  const wanted = Buffer.from(consoleToken);
  if (given.length !== wanted.length || !timingSafeEqual(given, wanted)) return fail(403, "Missing or wrong console token: reload the console.");
  if (!(request.headers.get("Content-Type") ?? "").startsWith("application/json")) return fail(415, "Send JSON.");
  return null;
}

class Invalid extends Error {}

async function body(request: Request): Promise<Record<string, unknown>> {
  const text = await request.text();
  if (text.length > MAX_BODY) throw new Invalid("The request is too large.");
  if (!text.trim()) return {};
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    throw new Invalid("The request is not JSON.");
  }
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Invalid("Send a JSON object.");
  return value as Record<string, unknown>;
}

const KINDS = HARNESSES.map((h) => h.kind);

/** A harness choice: a known kind, a model id of plain characters, a goal of at most 2,000. */
export function harnessOf(value: unknown): HarnessSettings {
  const h = (value ?? {}) as Record<string, unknown>;
  if (!KINDS.includes(h.kind as HarnessKind)) throw new Invalid(`Harness: one of ${KINDS.join(", ")}.`);
  const kind = h.kind as HarnessKind;
  if (kind === "none") return { kind, model: null, goal: null };
  const model = h.model == null || h.model === "" ? null : h.model;
  if (model !== null && (typeof model !== "string" || !/^[A-Za-z0-9._/:-]{1,100}$/.test(model))) throw new Invalid("Model: an id such as claude-sonnet-5-5.");
  const goal = h.goal == null ? "" : h.goal;
  if (typeof goal !== "string" || goal.length > 2000) throw new Invalid("Goal: text of at most 2,000 characters.");
  return { kind, model, goal: goal.trim() || null };
}

/** New agents' names: letters and digits, 3 to 16, starting with a letter. */
export const NAME = /^[A-Za-z][A-Za-z0-9]{2,15}$/;

function portOf(value: unknown): number | undefined {
  if (value == null || value === "") return undefined;
  if (typeof value !== "number" || !Number.isInteger(value) || value < 1024 || value > 65535) throw new Invalid("Port: a whole number from 1024 to 65535.");
  return value;
}

/** An attached client: loopback only (the console sends it a token), a token file that holds one
 *  short line, and its harness logs by name (log-source.ts), or none for a bare client. */
export function attachedOf(value: Record<string, unknown>, id: string): Attached {
  const name = typeof value.name === "string" ? value.name.trim() : "";
  if (!name || name.length > 32 || /[\u0000-\u001f]/.test(name)) throw new Invalid("Name: 1 to 32 characters.");
  let url: URL;
  try {
    url = new URL(String(value.url ?? ""));
  } catch {
    throw new Invalid("Address: a URL such as http://127.0.0.1:17981.");
  }
  if (url.protocol !== "http:" || !["127.0.0.1", "localhost"].includes(url.hostname) || !url.port || url.pathname !== "/" || url.search || url.username) {
    throw new Invalid("Address: a client on this computer, http://127.0.0.1:<port>.");
  }
  const tokenFile = typeof value.tokenFile === "string" ? value.tokenFile.trim() : "";
  if (!isAbsolute(tokenFile) || !existsSync(tokenFile) || !statSync(tokenFile).isFile()) throw new Invalid("Token file: the full path of an existing file.");
  if (statSync(tokenFile).size > 1024 || !/^\S+$/.test(readFileSync(tokenFile, "utf8").trim())) throw new Invalid("Token file: it should hold the control-port token alone.");
  if (value.logs == null) return { id, name, url: url.origin, tokenFile };
  const logs = checkLogSource(value.logs);
  if (!logs.ok) throw new Invalid(logs.error);
  return { id, name, url: url.origin, tokenFile, logs: logs.source };
}

/** An id for a new attached client from its name: lower case, so it never equals an account. */
export function attachedId(name: string, taken: string[]): string {
  const base = `${name.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 24) || "client"}`;
  const stem = /[a-z]/.test(base) ? base : `client-${base}`;
  let id = stem;
  for (let n = 2; taken.some((t) => t.toLowerCase() === id); n++) id = `${stem}-${n}`;
  return id;
}

async function launcherRoute(request: Request, account: string | null, ctx: ApiContext): Promise<Response> {
  const input = await body(request);
  if (request.method === "POST" && account === null) {
    const name = typeof input.name === "string" ? input.name.trim() : "";
    if (!NAME.test(name)) throw new Invalid("Name: letters and digits, 3 to 16, starting with a letter.");
    const harness = harnessOf(input.harness);
    const port = portOf(input.port);
    let agent;
    try {
      agent = await addAgent(ctx.home, name, port, ctx.manager);
    } catch (error) {
      return fail(422, (error as Error).message);
    }
    writeConfig(ctx.home, agent.account, { name: agent.name, harness });
    return Response.json({ id: agent.account, name: agent.name, account: agent.account, port: agent.port }, { status: 201 });
  }
  const agent = account === null ? undefined : loadAgents(ctx.home).find((a) => a.account === account);
  if (!agent) return fail(404, "No such agent.");
  if (request.method === "PUT") {
    const run = runOf(loadRuns(ctx.home), agent.account);
    if (run) return fail(409, `${agent.name} is part of the run “${run.label ?? run.id}”: its harness comes from runs/${run.id}.json, so its members stay alike.`);
    const config = writeConfig(ctx.home, agent.account, { harness: harnessOf(input.harness) });
    return Response.json({ id: agent.account, harness: config.harness });
  }
  if (request.method === "DELETE") {
    const running = await ctx.stillRunning(agent.account);
    if (running) return fail(409, `${agent.name} was not removed: ${running}`);
    try {
      await removeAgent(ctx.home, agent.account, input.deleteFiles === true, ctx.manager);
    } catch (error) {
      return fail(422, (error as Error).message);
    }
    return Response.json({ removed: agent.account, deletedFiles: input.deleteFiles === true });
  }
  return fail(405, "Method not allowed.");
}

function attachedRoute(request: Request, id: string | null, input: Record<string, unknown>, ctx: ApiContext): Response {
  const list = loadAttached(ctx.home);
  if (request.method === "POST" && id === null) {
    const taken = [...list.map((a) => a.id), ...loadAgents(ctx.home).map((a) => a.account)];
    const made = attachedOf(input, attachedId(String(input.name ?? ""), taken));
    saveAttached(ctx.home, [...list, made]);
    return Response.json({ id: made.id }, { status: 201 });
  }
  const at = list.findIndex((a) => a.id === id);
  if (at < 0) return fail(404, "No such attached client.");
  if (request.method === "PUT") {
    const next = attachedOf(input, list[at]!.id);
    saveAttached(ctx.home, list.map((a, i) => (i === at ? next : a)));
    return Response.json({ id: next.id });
  }
  if (request.method === "DELETE") {
    saveAttached(ctx.home, list.filter((_, i) => i !== at));
    return Response.json({ removed: id });
  }
  return fail(405, "Method not allowed.");
}

/** Recording: start (`seconds` up to the console's limit, `scale` 0.1-1), stop, delete a clip. */
async function videoRoute(request: Request, id: string, rest: string, ctx: ApiContext): Promise<Response> {
  const source = ctx.sourceOf?.(id);
  if (!ctx.recorder || !source) return fail(404, "No such agent.");
  const input = await body(request);
  if (request.method === "POST" && rest === "record") {
    const seconds = input.seconds == null ? undefined : Number(input.seconds);
    if (seconds !== undefined && !(Number.isFinite(seconds) && seconds >= 1)) throw new Invalid("Seconds: a number of at least 1.");
    const scale = input.scale == null ? undefined : Number(input.scale);
    if (scale !== undefined && !(scale >= 0.1 && scale <= 1)) throw new Invalid("Scale: from 0.1 to 1.");
    const started = ctx.recorder.start(id, source, { seconds, scale });
    if (typeof started === "string") return fail(409, started);
    return Response.json({ recording: started.file.split("/").pop(), seconds: started.seconds }, { status: 201 });
  }
  if (request.method === "POST" && rest === "record/stop") {
    const result = await ctx.recorder.stop(id);
    if (!result) return fail(409, "Nothing is being recorded.");
    return Response.json({ clip: result.file?.split("/").pop() ?? null, frames: result.frames, seconds: result.seconds, stalled: result.stalled ?? null, error: result.error ?? null });
  }
  const clip = rest.match(/^recordings\/([^/]+)$/);
  if (request.method === "DELETE" && clip) {
    return deleteClip(ctx.home, id, decodeURIComponent(clip[1]!)) ? Response.json({ deleted: clip[1] }) : fail(404, "No such clip.");
  }
  return fail(405, "Method not allowed.");
}

/** Eval recording: start while running (auto-stopped when eval ends), stop, or delete a saved clip. */
async function evalVideoRoute(request: Request, id: string, rest: string, ctx: ApiContext): Promise<Response> {
  if (!ctx.recorder || !readEvalRun(ctx.home, id)) return fail(404, "No such eval run.");
  const input = await body(request);
  const key = `eval:${id}`;
  if (request.method === "POST" && rest === "record") {
    const source = ctx.evalSourceOf?.(id);
    if (!source) return fail(409, "This eval run is not currently live.");
    const seconds = input.seconds == null ? undefined : Number(input.seconds);
    if (seconds !== undefined && !(Number.isFinite(seconds) && seconds >= 1)) throw new Invalid("Seconds: a number of at least 1.");
    const scale = input.scale == null ? undefined : Number(input.scale);
    if (scale !== undefined && !(scale >= 0.1 && scale <= 1)) throw new Invalid("Scale: from 0.1 to 1.");
    const pinnedCanonical = canonicalClientUrl(source.url);
    const started = ctx.recorder.start(key, source, {
      seconds,
      scale,
      dir: evalRecordingsDir(ctx.home, id),
      keepAlive: () => {
        const current = ctx.evalSourceOf?.(id);
        return current !== null && current !== undefined && canonicalClientUrl(current.url) === pinnedCanonical;
      },
    });
    if (typeof started === "string") return fail(409, started);
    return Response.json({ recording: started.file.split("/").pop(), seconds: started.seconds }, { status: 201 });
  }
  if (request.method === "POST" && rest === "record/stop") {
    const result = await ctx.recorder.stop(key);
    if (!result) return fail(409, "Nothing is being recorded.");
    return Response.json({ clip: result.file?.split("/").pop() ?? null, frames: result.frames, seconds: result.seconds, stalled: result.stalled ?? null, error: result.error ?? null });
  }
  const clip = rest.match(/^recordings\/([^/]+)$/);
  if (request.method === "DELETE" && clip) {
    return deleteClipInDir(evalRecordingsDir(ctx.home, id), decodeURIComponent(clip[1]!))
      ? Response.json({ deleted: clip[1] })
      : fail(404, "No such clip.");
  }
  return fail(405, "Method not allowed.");
}

/** A mutating `/api/...` request: its response, or null when no route here matches. */
export async function mutate(request: Request, path: string, ctx: ApiContext): Promise<Response | null> {
  const launcher = path.match(/^\/api\/agents(?:\/([^/]+))?$/);
  const attached = path.match(/^\/api\/attached(?:\/([^/]+))?$/);
  const maps = path === "/api/maps/export" && ctx.exportMaps;
  const video = path.match(/^\/api\/agents\/([^/]+)\/(record|record\/stop|recordings\/[^/]+)$/);
  const evalVideo = path.match(/^\/api\/evals\/([^/]+)\/(record|record\/stop|recordings\/[^/]+)$/);
  if (!launcher && !attached && !maps && !video && !evalVideo) return null;
  const refused = refusal(request, ctx.port, ctx.consoleToken);
  if (refused) return refused;
  if (maps) return request.method === "POST" ? maps() : fail(405, "Method not allowed.");
  const key = (launcher ?? attached ?? video ?? evalVideo)![1];
  try {
    const id = key === undefined ? null : decodeURIComponent(key);
    if (video) return await videoRoute(request, id!, video[2]!, ctx);
    if (evalVideo) return await evalVideoRoute(request, id!, evalVideo[2]!, ctx);
    if (launcher) return await launcherRoute(request, id, ctx);
    return attachedRoute(request, id, await body(request), ctx);
  } catch (error) {
    if (error instanceof Invalid) return fail(400, error.message);
    throw error;
  }
}
