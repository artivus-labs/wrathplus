// The map art cache, read-only, and the one way the console fills it: `wrathplus maps export`
// (crates/wrathplus-formats/src/world_map_art.rs, DESIGN.md 4.6). Hooked into the server
// (agents/example/src/dashboard.ts):
//
//   GET  /api/maps                    where the cache is, its index, and the export's state
//   GET  /api/maps/art/<Name>.png     one map's art, by a name the index lists
//   POST /api/maps/export             run the client's exporter into the cache (console-api.ts)
//
// Where the cache is, decided here and nowhere else in the console: `$WRATHPLUS_MAP_CACHE`, else
// `<state home>/cache/maps`. The client honours the same variable (`local_state::map_cache_dir`),
// and the console's own export passes `--out` with this folder, so what it reads is what was
// written whatever `$WRATHPLUS_HOME` or checkout the client binary resolves on its own. Exports
// into one folder take turns on the exporter's lock file; this server also runs one at a time.

import { existsSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";

/** One `WorldMapArea.dbc` row as the exporter writes it. `left`/`right` are world y and
 *  `top`/`bottom` world x at the art's edges; `image` is null for a row without art. */
export interface MapArea {
  id: number; name: string; map: number; area: number; kind: "continent" | "zone";
  continent: string | null; left: number; right: number; top: number; bottom: number;
  image: string | null; source: string | null;
}
export interface MapIndex { version: number; width: number; height: number; maps: MapArea[] }

export interface ExportState {
  running: boolean;
  started: string | null;
  /** The last finished export: whether it exited 0, and its last lines (the summary or why). */
  last: { ok: boolean; at: string; message: string } | null;
}

/** `GET /api/maps`. */
export interface MapsAnswer {
  /** The folder the console reads, and where it came from. */
  cache: string;
  from: "env" | "state home";
  /** The index, or null while there is none (never exported, or unreadable). */
  index: MapIndex | null;
  /** Why the index is missing or unusable, for the page to say. */
  problem: string | null;
  export: ExportState;
  /** Whether this server can run an export (a client binary was found), else why not. */
  canExport: boolean;
  exportHint: string | null;
}

/** The cache folder the console reads, and whether `$WRATHPLUS_MAP_CACHE` named it. */
export function mapCacheDir(home: string, env: Record<string, string | undefined> = process.env): { dir: string; from: "env" | "state home" } {
  const named = env.WRATHPLUS_MAP_CACHE?.trim();
  return named ? { dir: named, from: "env" } : { dir: join(home, "cache", "maps"), from: "state home" };
}

/** Art names are plain words (the exporter refuses anything else); a request for another is refused. */
export const ART_NAME = /^[A-Za-z0-9_-]{1,64}$/;

const num = (v: unknown) => typeof v === "number" && Number.isFinite(v);

/** A parsed `worldmaparea.json`, checked row by row; rows that do not fit are left out, and an
 *  index that is not one at all is an error with why. */
export function parseIndex(text: string): MapIndex {
  const raw = JSON.parse(text) as Partial<MapIndex>;
  if (raw?.version !== 1) throw new Error(`index version ${String(raw?.version)}, this console reads 1`);
  if (!num(raw.width) || !num(raw.height) || !Array.isArray(raw.maps)) throw new Error("not a map index");
  const maps = raw.maps.filter((m): m is MapArea =>
    !!m && typeof m.name === "string" && ART_NAME.test(m.name) && num(m.id) && num(m.map) && num(m.area) &&
    (m.kind === "continent" || m.kind === "zone") && num(m.left) && num(m.right) && num(m.top) && num(m.bottom) &&
    (m.image === null || m.image === `${m.name}.png`));
  return { version: 1, width: raw.width!, height: raw.height!, maps };
}

/** Runs a command and resolves with its exit code and output (tests replace it). */
export type Runner = (command: string[], env: Record<string, string>) => Promise<{ code: number; out: string }>;

const spawnRunner: Runner = async (command, env) => {
  const run = Bun.spawn(command, { env: { ...process.env, ...env }, stdin: "ignore", stdout: "pipe", stderr: "pipe" });
  const [out, err, code] = await Promise.all([new Response(run.stdout).text(), new Response(run.stderr).text(), run.exited]);
  return { code, out: `${out}\n${err}` };
};

/** How the export is run: the command (the client binary, `maps export --out` is added) and its
 *  environment (the install: WOW_DATA, profile, locale), or why it cannot be. */
export type ExportCommand = () => { command: string[]; env: Record<string, string> } | { error: string };

export class MapCache {
  readonly dir: string;
  readonly from: "env" | "state home";
  #index: { mtime: number; index: MapIndex | null; problem: string | null } | null = null;
  #state: ExportState = { running: false, started: null, last: null };

  constructor(home: string, private command: ExportCommand, private run: Runner = spawnRunner, env: Record<string, string | undefined> = process.env) {
    const where = mapCacheDir(home, env);
    this.dir = where.dir;
    this.from = where.from;
  }

  /** The index, reread only when its file changes. */
  index(): { index: MapIndex | null; problem: string | null } {
    const path = join(this.dir, "worldmaparea.json");
    if (!existsSync(path)) return { index: null, problem: "The map art has not been exported yet." };
    const mtime = statSync(path).mtimeMs;
    if (this.#index?.mtime !== mtime) {
      try {
        this.#index = { mtime, index: parseIndex(readFileSync(path, "utf8")), problem: null };
      } catch (error) {
        this.#index = { mtime, index: null, problem: `The map index could not be read: ${(error as Error).message}.` };
      }
    }
    return { index: this.#index.index, problem: this.#index.problem };
  }

  answer(): MapsAnswer {
    const how = this.command();
    return {
      cache: this.dir, from: this.from, ...this.index(), export: { ...this.#state },
      canExport: !("error" in how), exportHint: "error" in how ? how.error : null,
    };
  }

  /** A map's art file, when the index lists it with art and it is there. */
  art(file: string): string | null {
    const m = file.match(/^([A-Za-z0-9_-]{1,64})\.png$/);
    if (!m) return null;
    const area = this.index().index?.maps.find((a) => a.name === m[1] && a.image === file);
    const path = join(this.dir, file);
    return area && existsSync(path) ? path : null;
  }

  /** Start an export unless one is running; resolves when it has finished (callers need not wait). */
  start(): { started: boolean; error?: string; done?: Promise<void> } {
    if (this.#state.running) return { started: false, error: "An export is already running." };
    const how = this.command();
    if ("error" in how) return { started: false, error: how.error };
    this.#state = { ...this.#state, running: true, started: new Date().toISOString() };
    const done = this.run([...how.command, "maps", "export", "--out", this.dir], { ...how.env, WRATHPLUS_MAP_CACHE: this.dir })
      .catch((error: Error) => ({ code: -1, out: error.message }))
      .then(({ code, out }) => {
        const lines = out.split("\n").map((l) => l.trim()).filter(Boolean);
        this.#state = { running: false, started: this.#state.started, last: { ok: code === 0, at: new Date().toISOString(), message: lines.slice(-6).join("\n").slice(0, 1200) } };
        this.#index = null;
      });
    return { started: true, done };
  }

  /** `GET /api/maps[/art/<file>]`, or null for another path. */
  route(url: URL): Response | null {
    if (url.pathname === "/api/maps") return Response.json(this.answer(), { headers: { "Cache-Control": "no-store" } });
    const m = url.pathname.match(/^\/api\/maps\/art\/([^/]+)$/);
    if (!m) return null;
    const path = this.art(decodeURIComponent(m[1]!));
    if (!path) return Response.json({ error: "no such map art" }, { status: 404 });
    // The page asks with `?v=<source>` (the tiles' fingerprint), so a new export is a new URL.
    const cache = url.searchParams.has("v") ? "private, max-age=86400, immutable" : "no-cache";
    return new Response(Bun.file(path), { headers: { "Content-Type": "image/png", "Cache-Control": cache } });
  }
}
