// Live eval inspection helpers (server-side only):
//   - private client link (`<evalDir>/client.json`, mode 0600, stores url + tokenFile path, NEVER raw token)
//   - merged activity feed (`activity.jsonl` + `session/calls` + `session/events`)
//   - latest world pose from `session/trace` (so finished evals still render on the zone map)

import { randomBytes } from "node:crypto";
import { appendFileSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { evalRunDir, NORTHSHIRE_GOLDSHIRE, readStreamRows } from "./evals.ts";

export interface EvalActivityItem {
  id: string;
  at: string;
  ts: number;
  kind: "planner" | "tool" | "quest" | "level" | "death" | "zone" | "eval";
  text: string;
  detail?: string;
  error?: boolean;
}

export interface EvalClientLink {
  url: string;
  tokenFile?: string | null;
  agentId?: string | null;
}

export interface EvalWorldPose {
  map: number;
  x: number;
  y: number;
  z: number;
  facing: number;
  zone_id: number | null;
  area_id: number | null;
}

const QUEST_TITLES = new Map<number, string>();
for (const q of NORTHSHIRE_GOLDSHIRE.quests) {
  QUEST_TITLES.set(q.id, q.title);
  if (q.aliases) {
    for (const a of q.aliases) QUEST_TITLES.set(a, q.title);
  }
}

const AREA_NAMES: Record<number, string> = {
  9: "Northshire Valley",
  24: "Northshire Abbey",
  34: "Echo Ridge Mine",
  59: "Northshire Vineyards",
  87: "Goldshire",
  210: "Icecrown",
  1581: "The Deadmines",
  4812: "Icecrown Citadel",
  4889: "Light's Hammer",
};

export function normalizeLoopbackOrigin(raw: string): string | null {
  try {
    const parsed = new URL(raw.trim());
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null;
    if (parsed.username || parsed.password || parsed.search || parsed.hash) return null;
    if (parsed.pathname !== "/" && parsed.pathname !== "") return null;
    const host = parsed.hostname.toLowerCase();
    if (host !== "127.0.0.1" && host !== "localhost" && host !== "::1" && host !== "[::1]") return null;
    return parsed.origin;
  } catch {
    return null;
  }
}

/** Folder for MP4 clips recorded from a live eval run (`<home>/evals/<runId>/recordings`). */
export function evalRecordingsDir(home: string, runId: string): string {
  return join(evalRunDir(home, runId), "recordings");
}

/** Save a server-private pointer to the eval's control client (normalized origin + tokenFile path, never raw token). */
export function writeEvalClientLink(home: string, runId: string, link: EvalClientLink): void {
  const origin = normalizeLoopbackOrigin(link.url);
  if (!origin) return;
  const dir = evalRunDir(home, runId);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const path = join(dir, "client.json");
  const tmp = `${path}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
  writeFileSync(
    tmp,
    `${JSON.stringify({ url: origin, tokenFile: link.tokenFile ?? null, agentId: link.agentId ?? null }, null, 2)}\n`,
    { mode: 0o600 },
  );
  renameSync(tmp, path);
}

/** Read the private client link for an eval run (returns null if missing or not a strict loopback origin). */
export function readEvalClientLink(home: string, runId: string): EvalClientLink | null {
  if (!/^[A-Za-z0-9._-]+$/.test(runId)) return null;
  const path = join(evalRunDir(home, runId), "client.json");
  if (!existsSync(path)) return null;
  try {
    const parsed = JSON.parse(readFileSync(path, "utf8")) as Partial<EvalClientLink>;
    if (typeof parsed.url !== "string") return null;
    const origin = normalizeLoopbackOrigin(parsed.url);
    if (!origin) return null;
    return {
      url: origin,
      tokenFile: typeof parsed.tokenFile === "string" && parsed.tokenFile.trim() ? parsed.tokenFile.trim() : null,
      agentId: typeof parsed.agentId === "string" && parsed.agentId.trim() ? parsed.agentId.trim() : null,
    };
  } catch {
    return null;
  }
}

/** Append a single narration or lifecycle line to `<evalDir>/activity.jsonl`. */
export function appendEvalActivity(
  home: string,
  runId: string,
  entry: { ts: number; kind: "planner" | "eval"; text: string },
): void {
  const dir = evalRunDir(home, runId);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  appendFileSync(join(dir, "activity.jsonl"), `${JSON.stringify(entry)}\n`, { mode: 0o600 });
}

function collapseOneLine(text: string, max = 140): string {
  const compact = text.replace(/\s+/g, " ").trim();
  return compact.length > max ? `${compact.slice(0, max - 1)}…` : compact;
}

function summarizeCall(tool: string, args: unknown): string {
  const name = tool.replace(/^mcp__wrathplus__/, "");
  const a = args && typeof args === "object" && !Array.isArray(args) ? (args as Record<string, unknown>) : {};
  if (name === "run_snippet" && typeof a.code === "string") {
    return `run_snippet: ${collapseOneLine(a.code, 130)}`;
  }
  if (name === "read_events") {
    const names = Array.isArray(a.names) ? a.names.map(String).join(", ") : "";
    const wait = typeof a.wait_ms === "number" ? ` (${Math.round(a.wait_ms / 1000)}s wait)` : "";
    return `read_events${names ? `: ${names}` : ""}${wait}`;
  }
  if (name === "search_lua" && typeof a.query === "string") return `search_lua: "${collapseOneLine(a.query, 80)}"`;
  if (name === "read_lua_doc" && typeof a.name === "string") return `read_lua_doc: ${a.name}`;
  if ((name === "write_file" || name === "read_file" || name === "edit_file" || name === "delete_file") && typeof a.path === "string") {
    return `${name}: ${a.path}`;
  }
  if (name === "write_scratchpad" || name === "edit_scratchpad") {
    const preview = typeof a.content === "string" ? a.content : typeof a.new_string === "string" ? a.new_string : "";
    return preview ? `${name}: ${collapseOneLine(preview, 90)}` : name;
  }
  const keys = Object.keys(a);
  if (keys.length === 0) return name;
  return `${name} ${collapseOneLine(JSON.stringify(a), 100)}`;
}

function summarizeResult(text: string, error: boolean, durationMs: number | null): string {
  const dur = durationMs != null ? `${durationMs}ms` : "";
  const lines = text.split("\n").map((l) => l.trim()).filter(Boolean);
  // Skip generic "ok (12ms)" first line when a value line follows.
  const useful = lines.length > 1 && /^ok \(\d+ms\)/.test(lines[0]!) ? lines.slice(1).join(" ") : lines.join(" ");
  const short = collapseOneLine(useful || text, 140);
  if (error) return dur ? `error (${dur}): ${short}` : `error: ${short}`;
  return dur && short ? `${dur} · ${short}` : dur || short;
}

/** Merge newest-first activity for an eval run from `activity.jsonl`, `session/calls`, and `session/events`. */
export function readEvalActivity(home: string, runId: string, limit = 80): EvalActivityItem[] {
  if (!/^[A-Za-z0-9._-]+$/.test(runId)) return [];
  const dir = evalRunDir(home, runId);
  if (!existsSync(dir)) return [];

  const items: EvalActivityItem[] = [];

  // 1. Driver narration and eval lifecycle log (`activity.jsonl`).
  const actPath = join(dir, "activity.jsonl");
  if (existsSync(actPath)) {
    const lines = readFileSync(actPath, "utf8").split("\n");
    lines.forEach((raw, idx) => {
      const trimmed = raw.trim();
      if (!trimmed) return;
      try {
        const row = JSON.parse(trimmed) as { ts?: number; kind?: string; text?: string };
        if (typeof row.ts !== "number" || typeof row.text !== "string" || !row.text.trim()) return;
        const kind = row.kind === "eval" ? "eval" : "planner";
        items.push({
          id: `log:${row.ts}:${idx}`,
          at: new Date(row.ts).toISOString(),
          ts: row.ts,
          kind,
          text: row.text.trim(),
        });
      } catch {
        // Ignore partial line while being written.
      }
    });
  }

  // 2. Recorded MCP tool calls and results (`session/calls`).
  const sessionDir = join(dir, "session");
  if (existsSync(sessionDir)) {
    const callRows = readStreamRows(sessionDir, "calls");
    const resultsById = new Map<number, { text: string; error: boolean; durationMs: number | null }>();
    for (const r of callRows) {
      if (r.kind === "result" && typeof r.id === "number") {
        resultsById.set(r.id, {
          text: typeof r.text === "string" ? r.text : "",
          error: Boolean(r.error),
          durationMs: typeof r.durationMs === "number" ? r.durationMs : null,
        });
      }
    }
    for (const r of callRows) {
      if (r.kind !== "call" || typeof r.ts !== "number" || typeof r.tool !== "string") continue;
      const id = typeof r.id === "number" ? r.id : r.ts;
      const res = resultsById.get(id);
      items.push({
        id: `call:${id}`,
        at: new Date(r.ts).toISOString(),
        ts: r.ts,
        kind: "tool",
        text: summarizeCall(r.tool, r.args),
        ...(res ? { detail: summarizeResult(res.text, res.error, res.durationMs), error: res.error } : { detail: "running…" }),
      });
    }

    // 3. Recorded gameplay milestones (`session/events`).
    const eventRows = readStreamRows(sessionDir, "events");
    eventRows.forEach((r, idx) => {
      if (typeof r.ts !== "number" || typeof r.kind !== "string") return;
      if (r.kind === "quest" && typeof r.id === "number") {
        const title = QUEST_TITLES.get(r.id);
        items.push({
          id: `ev:${r.ts}:q:${r.id}:${idx}`,
          at: new Date(r.ts).toISOString(),
          ts: r.ts,
          kind: "quest",
          text: title ? `Completed quest: ${title} (#${r.id})` : `Completed quest #${r.id}`,
        });
      } else if (r.kind === "level" && typeof r.to === "number") {
        items.push({
          id: `ev:${r.ts}:lvl:${r.to}:${idx}`,
          at: new Date(r.ts).toISOString(),
          ts: r.ts,
          kind: "level",
          text: `Reached level ${r.to}`,
        });
      } else if (r.kind === "death") {
        items.push({
          id: `ev:${r.ts}:death:${idx}`,
          at: new Date(r.ts).toISOString(),
          ts: r.ts,
          kind: "death",
          text: "Character died",
          error: true,
        });
      } else if (r.kind === "area" && typeof r.to === "number") {
        const areaName = AREA_NAMES[r.to] ?? `Area #${r.to}`;
        items.push({
          id: `ev:${r.ts}:area:${r.to}:${idx}`,
          at: new Date(r.ts).toISOString(),
          ts: r.ts,
          kind: "zone",
          text: `Entered ${areaName}`,
        });
      }
    });
  }

  return items
    .sort((a, b) => b.ts - a.ts || b.id.localeCompare(a.id))
    .slice(0, Math.max(1, Math.min(500, limit)));
}

/** Latest world position + zone/area recorded in `session/trace` (fallback map pose after run ends). */
export function readEvalLastPose(home: string, runId: string): EvalWorldPose | null {
  if (!/^[A-Za-z0-9._-]+$/.test(runId)) return null;
  const sessionDir = join(evalRunDir(home, runId), "session");
  if (!existsSync(sessionDir)) return null;
  const rows = readStreamRows(sessionDir, "trace");
  let pos: { map: number; x: number; y: number; z: number; facing: number } | null = null;
  let zoneId: number | null = null;
  let areaId: number | null = null;
  for (const r of rows) {
    if (
      (r.kind === "pos" || r.kind === "key") &&
      typeof r.map === "number" &&
      typeof r.x === "number" &&
      typeof r.y === "number" &&
      typeof r.z === "number"
    ) {
      pos = { map: r.map, x: r.x, y: r.y, z: r.z, facing: typeof r.o === "number" ? r.o : 0 };
    }
    if ((r.kind === "key" || r.kind === "state") && r.data && typeof r.data === "object") {
      const d = r.data as Record<string, unknown>;
      if (typeof d.zone === "number") zoneId = d.zone;
      if (typeof d.area === "number") areaId = d.area;
    }
  }
  return pos ? { ...pos, zone_id: zoneId, area_id: areaId } : null;
}
