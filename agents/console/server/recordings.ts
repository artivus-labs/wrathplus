// Video clips of an agent: its client's `/stream` (mjpeg.ts) piped into ffmpeg as H.264 MP4
// (yuv420p, faststart), at a constant frame rate laid out from the frames' own times. Clips live
// in the state home, `recordings/<agent>/<UTC time>.mp4`, never in a checkout; a clip is written
// as `.mp4.part` and renamed once ffmpeg has finished it, so a list never shows half a file.
// Served by the console (agents/example/src/dashboard.ts, console-api.ts) and the CLI
// (`bun run agent record`).
//
// Bounds: one recording per agent, at most `WRATHPLUS_RECORD_MAX_SECONDS` (default 600) each, none
// started with under 1 GiB free; ffmpeg is stopped with the recording, and a `.part` left by a
// crash is swept when the next server starts.

import { spawn as spawnChild } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, renameSync, statfsSync, statSync, unlinkSync } from "node:fs";
import { join } from "node:path";
import { boundaryOf, CaptureOrder, ConstantRate, type Part, partsOf } from "./mjpeg.ts";

export const DEFAULT_MAX_SECONDS = 600;
const MIN_FREE_BYTES = 1024 ** 3;
const AGENT = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const CLIP = /^\d{8}T\d{6}Z(?:-\d+)?\.mp4$/;

/** The longest recording: `WRATHPLUS_RECORD_MAX_SECONDS`, else 10 minutes. */
export function maxSeconds(env: Record<string, string | undefined> = process.env): number {
  const asked = Number(env.WRATHPLUS_RECORD_MAX_SECONDS);
  return Number.isFinite(asked) && asked >= 1 ? Math.min(Math.floor(asked), 4 * 3600) : DEFAULT_MAX_SECONDS;
}

/** ffmpeg: `WRATHPLUS_FFMPEG`, else on the PATH, else Homebrew's; null when there is none. */
export function ffmpegBinary(env: Record<string, string | undefined> = process.env): string | null {
  if (env.WRATHPLUS_FFMPEG) return existsSync(env.WRATHPLUS_FFMPEG) ? env.WRATHPLUS_FFMPEG : null;
  return Bun.which("ffmpeg") ?? ["/opt/homebrew/bin/ffmpeg", "/usr/local/bin/ffmpeg"].find((p) => existsSync(p)) ?? null;
}

export function recordingsDir(home: string, agent: string): string {
  if (!AGENT.test(agent)) throw new Error(`not an agent id: ${agent}`);
  return join(home, "recordings", agent);
}

/** A clip's file name from when it started: `20261202T101530Z.mp4`, `-2` on a clash. */
export function clipName(dir: string, at = new Date()): string {
  const stem = at.toISOString().replace(/[-:]/g, "").replace(/\.\d+Z$/, "Z");
  let name = `${stem}.mp4`;
  for (let n = 2; existsSync(join(dir, name)) || existsSync(join(dir, `${name}.part`)); n++) name = `${stem}-${n}.mp4`;
  return name;
}

export interface Clip { name: string; bytes: number; created: string }

/** Finished clips inside an explicit directory, newest first. */
export function listClipsInDir(dir: string): Clip[] {
  if (!existsSync(dir)) return [];
  return readdirSync(dir)
    .filter((f) => CLIP.test(f))
    .map((name) => {
      const stat = statSync(join(dir, name));
      return { name, bytes: stat.size, created: stat.mtime.toISOString() };
    })
    .sort((a, b) => b.name.localeCompare(a.name));
}

/** An agent's finished clips, newest first. */
export function listClips(home: string, agent: string): Clip[] {
  return listClipsInDir(recordingsDir(home, agent));
}

/** A finished clip's path inside `dir`, or null for a name that is not a clip filename. */
export function clipFileInDir(dir: string, name: string): string | null {
  if (!CLIP.test(name)) return null;
  const file = join(dir, name);
  return existsSync(file) ? file : null;
}

/** A finished clip's path, or null for a name that is not one (nothing outside the folder). */
export function clipFile(home: string, agent: string, name: string): string | null {
  if (!AGENT.test(agent)) return null;
  return clipFileInDir(recordingsDir(home, agent), name);
}

export function deleteClipInDir(dir: string, name: string): boolean {
  const file = clipFileInDir(dir, name);
  if (!file) return false;
  unlinkSync(file);
  return true;
}

export function deleteClip(home: string, agent: string, name: string): boolean {
  const file = clipFile(home, agent, name);
  if (!file) return false;
  unlinkSync(file);
  return true;
}

function sweepDirPartials(dir: string, olderThanMs: number): number {
  if (!existsSync(dir) || !statSync(dir).isDirectory()) return 0;
  let swept = 0;
  for (const f of readdirSync(dir).filter((f) => f.endsWith(".mp4.part"))) {
    const file = join(dir, f);
    if (Date.now() - statSync(file).mtimeMs > olderThanMs) {
      unlinkSync(file);
      swept++;
    }
  }
  return swept;
}

/** Remove `.part` files nobody has written to for a minute: a recorder that died. */
export function sweepPartials(home: string, olderThanMs = 60_000): number {
  let swept = 0;
  const root = join(home, "recordings");
  if (existsSync(root)) {
    for (const agent of readdirSync(root)) swept += sweepDirPartials(join(root, agent), olderThanMs);
  }
  const evalsRoot = join(home, "evals");
  if (existsSync(evalsRoot)) {
    for (const runId of readdirSync(evalsRoot)) swept += sweepDirPartials(join(evalsRoot, runId, "recordings"), olderThanMs);
  }
  return swept;
}

/** A client's control port and its token (the server reads it; it never reaches a page). */
export interface Source { url: string; token: string }

export interface RecordOptions {
  seconds: number;
  /** Output frames a second, and what the client is asked to send (default 30). */
  fps?: number;
  scale?: number;
  quality?: number;
  ffmpeg?: string;
}

export interface RecordResult {
  /** The finished clip, or null when nothing was recorded. */
  file: string | null;
  /** Frames in the clip (a constant rate: copies fill the gaps). */
  frames: number;
  /** Frames the client sent. */
  received: number;
  seconds: number;
  /** Where the frames came from: the client's `/stream`, or polled screenshots (an older client). */
  source: "stream" | "screenshots" | null;
  /** Seconds at the clip's end with no frame from the client, its last frame repeated: 0 when
   *  the frames came to the end (a gap of two frames or less is not a stall). */
  stalled: number;
  error?: string;
}

export interface Recording {
  file: string;
  started: number;
  seconds: number;
  readonly frames: number;
  readonly received: number;
  /** End it now; the clip is kept. */
  stop(): void;
  /** End it and drop the clip (ffmpeg killed, the `.part` removed). */
  kill(): void;
  done: Promise<RecordResult>;
}

const LOOPBACK = ["127.0.0.1", "localhost", "[::1]"];

/**
 * A client's `GET /stream`: the control port redirects (307) to the client's own stream port,
 * where every write has a deadline (crates/wrathplus-agent/src/stream_port.rs). The redirect is
 * followed here, by hand, so the token goes with it, and only to this computer. A client that
 * streams on the control port itself (none now) or has no stream answers as it is.
 */
export async function openStream(source: Source, query: URLSearchParams, signal: AbortSignal): Promise<Response> {
  const headers = { Authorization: `Bearer ${source.token}` };
  const first = await fetch(`${source.url}/stream?${query}`, { headers, signal, redirect: "manual" });
  if (![301, 302, 303, 307, 308].includes(first.status)) return first;
  await first.body?.cancel();
  let to: URL | null = null;
  try {
    to = new URL(first.headers.get("Location") ?? "", source.url);
  } catch {
    to = null;
  }
  if (!to || to.protocol !== "http:" || !LOOPBACK.includes(to.hostname)) {
    return Response.json({ error: "the client's stream redirect does not stay on this computer" }, { status: 502 });
  }
  return fetch(to, { headers, signal, redirect: "error" });
}

/**
 * Whether a `/stream` answer means "use screenshots": a client without a stream (404, 501), or
 * one that declined this stream and says so (503 with `fallback: "/screenshot"`, e.g. no write
 * deadline could be set on the connection). Reads (and so ends) the answer's body.
 */
export async function screenshotsInstead(response: Response): Promise<boolean> {
  if (response.status === 404 || response.status === 501) {
    await response.body?.cancel();
    return true;
  }
  if (response.status !== 503) {
    await response.body?.cancel();
    return false;
  }
  const said = (await response.json().catch(() => null)) as { fallback?: unknown } | null;
  return said?.fallback === "/screenshot";
}

/** A client's frames: its `/stream`, else (a client built before it) screenshots polled three at a
 *  time, about 9 a second, each new capture once. `said` hears which. */
async function* framesOf(source: Source, asked: { fps: number; scale: number; quality: number }, signal: AbortSignal, said: (from: "stream" | "screenshots") => void): AsyncGenerator<Part> {
  const headers = { Authorization: `Bearer ${source.token}` };
  const query = new URLSearchParams({ fps: String(asked.fps), scale: String(asked.scale), quality: String(asked.quality) });
  const response = await openStream(source, query, signal);
  const boundary = boundaryOf(response.headers.get("Content-Type"));
  if (response.ok && boundary && response.body) {
    said("stream");
    yield* partsOf(response.body, boundary);
    return;
  }
  if (!(await screenshotsInstead(response))) throw new Error(`the client answered ${response.status}`);
  said("screenshots");
  const waiting: (Part & { asked: number })[] = [];
  let asks = 0;
  let wake: (() => void) | null = null;
  let failure: Error | null = null;
  const worker = async () => {
    while (!signal.aborted && !failure) {
      const n = asks++;
      try {
        const r = await fetch(`${source.url}/screenshot?format=jpeg&quality=${asked.quality}&scale=${asked.scale}`, { headers, signal });
        if (!r.ok) throw new Error(`the client has no frame stream and answered ${r.status} to a screenshot`);
        const meta = JSON.parse(r.headers.get("X-Agent-Frame") ?? "null") as Part["meta"];
        waiting.push({ jpeg: new Uint8Array(await r.arrayBuffer()), meta, asked: n });
      } catch (e) {
        if (!signal.aborted) failure = e instanceof Error ? e : new Error(String(e));
      }
      wake?.();
    }
  };
  // Not awaited: the workers end with the recording's abort.
  for (let i = 0; i < 3; i++) void worker();
  const order = new CaptureOrder();
  while (!signal.aborted) {
    const part = waiting.shift();
    if (!part) {
      if (failure) throw failure;
      await new Promise<void>((resolve) => { wake = resolve; signal.addEventListener("abort", () => resolve(), { once: true }); });
      wake = null;
      continue;
    }
    if (typeof part.meta?.time !== "number" || !order.keep(part.asked, part.meta.time)) continue;
    yield part;
  }
}

interface FfmpegProc {
  write(chunk: Uint8Array): Promise<void>;
  end(): Promise<void>;
  kill(): void;
  readonly exited: Promise<number>;
  stderrText(): Promise<string>;
}

const MAX_STDERR_BYTES = 16_384;

/** Spawn ffmpeg in its own process group on POSIX so terminal Ctrl+C (`SIGINT`) to the parent
 *  does not abort ffmpeg before `stop()` closes stdin and flushes the MP4 moov atom. */
function spawnFfmpeg(bin: string, args: string[]): FfmpegProc {
  const detached = process.platform !== "win32";
  const child = spawnChild(bin, args, {
    detached,
    stdio: ["pipe", "ignore", "pipe"],
  });
  const stdin = child.stdin!;
  const stderr = child.stderr!;
  stdin.on("error", () => {
    // Broken pipe on early ffmpeg exit is surfaced through `exited` and `stderrText`.
  });

  let stderrBuf = "";
  stderr.setEncoding("utf8");
  stderr.on("data", (chunk: string) => {
    stderrBuf += chunk;
    if (stderrBuf.length > MAX_STDERR_BYTES) stderrBuf = stderrBuf.slice(-MAX_STDERR_BYTES);
  });

  let spawnError: string | null = null;
  const exited = new Promise<number>((resolve) => {
    let settled = false;
    const finish = (code: number) => {
      if (settled) return;
      settled = true;
      resolve(code);
    };
    child.on("error", (err) => {
      spawnError = err.message;
      finish(1);
    });
    child.on("close", (code, signal) => {
      finish(code ?? (signal ? 128 : 1));
    });
  });

  return {
    write(chunk: Uint8Array): Promise<void> {
      if (stdin.destroyed || stdin.writableEnded) return Promise.resolve();
      if (stdin.write(chunk)) return Promise.resolve();
      return new Promise<void>((resolve) => {
        const done = () => {
          stdin.off("drain", done);
          stdin.off("close", done);
          stdin.off("error", done);
          resolve();
        };
        stdin.on("drain", done);
        stdin.on("close", done);
        stdin.on("error", done);
      });
    },
    end(): Promise<void> {
      if (stdin.destroyed || stdin.writableEnded) return Promise.resolve();
      return new Promise<void>((resolve) => {
        const done = () => {
          stdin.off("close", done);
          stdin.off("error", done);
          resolve();
        };
        stdin.on("close", done);
        stdin.on("error", done);
        stdin.end(done);
      });
    },
    kill(): void {
      if (detached && typeof child.pid === "number" && child.pid > 0) {
        try {
          process.kill(-child.pid, "SIGKILL");
          return;
        } catch {
          // Process group already gone; fall through to direct kill.
        }
      }
      try {
        child.kill("SIGKILL");
      } catch {
        // Already exited.
      }
    },
    exited,
    async stderrText(): Promise<string> {
      await exited;
      return stderrBuf || spawnError || "";
    },
  };
}

/** Record `source` into `file` for `options.seconds`, or until stopped or the stream ends. */
export function startRecording(source: Source, file: string, options: RecordOptions): Recording {
  const fps = Math.min(60, Math.max(1, options.fps ?? 30));
  const maxFrames = Math.max(1, Math.round(options.seconds * fps));
  const part = `${file}.part`;
  const abort = new AbortController();
  // Until the first frame: the duration and 5 s more; from it, the duration exactly.
  let timer = setTimeout(() => abort.abort(), options.seconds * 1000 + 5000);
  let first: number | null = null;
  let lastArrival = 0;
  let ended: "duration" | "stopped" | "stream" | "error" = "stream";
  let ffmpeg: FfmpegProc | null = null;
  let killed = false;
  const rate = new ConstantRate(fps);
  let received = 0;
  let from: RecordResult["source"] = null;
  let previous: Uint8Array | null = null;

  const spawn = () => {
    mkdirSync(join(file, ".."), { recursive: true });
    return spawnFfmpeg(options.ffmpeg ?? ffmpegBinary() ?? "ffmpeg", [
      "-hide_banner", "-loglevel", "error", "-nostdin",
      "-f", "image2pipe", "-c:v", "mjpeg", "-framerate", String(fps), "-i", "pipe:0",
      "-vf", "scale=trunc(iw/2)*2:trunc(ih/2)*2:out_range=tv,format=yuv420p", "-c:v", "libx264", "-preset", "veryfast", "-crf", "23",
      "-pix_fmt", "yuv420p", "-r", String(fps), "-movflags", "+faststart", "-f", "mp4", "-y", part,
    ]);
  };

  const run = async (): Promise<RecordResult> => {
    let error: string | undefined;
    try {
      const asked = { fps, scale: options.scale ?? 1, quality: options.quality ?? 80 };
      for await (const { jpeg, meta } of framesOf(source, asked, abort.signal, (s) => { from = s; })) {
        received++;
        lastArrival = performance.now();
        if (first === null) {
          first = lastArrival;
          clearTimeout(timer);
          timer = setTimeout(() => { ended = "duration"; abort.abort(); }, options.seconds * 1000);
        }
        const { fill, take } = rate.place(typeof meta?.time === "number" ? meta.time : performance.now() / 1000);
        if (!take) continue;
        ffmpeg ??= spawn();
        const frames = Math.min(fill + 1, maxFrames - (rate.written - fill - 1));
        for (let i = 0; i < frames; i++) await ffmpeg.write(i < frames - 1 && previous ? previous : jpeg);
        previous = jpeg;
        if (rate.written >= maxFrames) { ended = "duration"; break; }
      }
      // The screenshot fallback ends quietly on the abort.
      if (abort.signal.aborted && ended === "stream") ended = "stopped";
    } catch (e) {
      if (!abort.signal.aborted) { error = e instanceof Error ? e.message : String(e); ended = "error"; }
      else if (ended === "stream") ended = "stopped";
    } finally {
      clearTimeout(timer);
      abort.abort();
    }
    // The timeline runs on without frames: a stall repeats the last frame to the clip's end (the
    // duration, or when it was stopped or the stream ended), and says so.
    let stalled = 0;
    if (ffmpeg && previous && first !== null && !killed) {
      const end = ended === "duration" ? first + options.seconds * 1000 : performance.now();
      const pad = rate.padTo(Math.min(maxFrames, Math.round(((end - first) / 1000) * fps)));
      for (let i = 0; i < pad; i++) await ffmpeg.write(previous);
      // From the same two timestamps as the padding, so the frames repeated and `stalled` agree.
      const quiet = Math.max(0, end - lastArrival) / 1000;
      if (quiet * fps > 2) stalled = Math.round(quiet * 10) / 10;
    }
    if (ended === "stream" && !error && first !== null && rate.written < maxFrames) {
      error = `the client's stream ended after ${(rate.written / fps).toFixed(1)} s`;
    }
    const frames = Math.min(rate.written, maxFrames);
    if (!ffmpeg) return { file: null, frames: 0, received, seconds: 0, source: from, stalled, error: error ?? "the client sent no frame" };
    if (killed) {
      ffmpeg.kill();
      await ffmpeg.exited;
      if (existsSync(part)) unlinkSync(part);
      return { file: null, frames, received, seconds: frames / fps, source: from, stalled, error: "stopped and discarded" };
    }
    await ffmpeg.end();
    const code = await ffmpeg.exited;
    if (code !== 0 || !existsSync(part)) {
      const why = (await ffmpeg.stderrText()).trim().split("\n").slice(-3).join(" ");
      if (existsSync(part)) unlinkSync(part);
      return { file: null, frames, received, seconds: frames / fps, source: from, stalled, error: `ffmpeg failed (${code}): ${why}` };
    }
    renameSync(part, file);
    return { file, frames, received, seconds: frames / fps, source: from, stalled, ...(error ? { error } : {}) };
  };

  const done = run();
  return {
    file,
    started: Date.now(),
    seconds: options.seconds,
    get frames() { return Math.min(rate.written, maxFrames); },
    get received() { return received; },
    stop: () => abort.abort(),
    kill: () => { killed = true; abort.abort(); },
    done,
  };
}

/** The console's recordings: at most one per agent. */
export class Recorder {
  private readonly active = new Map<string, Recording>();
  /** How the last recording of each agent ended, for the page to say. */
  private readonly ended = new Map<string, RecordResult>();

  constructor(readonly home: string, readonly env: Record<string, string | undefined> = process.env) {
    sweepPartials(home);
  }

  /** Start recording `agent` (or a scoped key with explicit `dir`); why not as a string. */
  start(
    agent: string,
    source: Source,
    asked: { seconds?: number; scale?: number; dir?: string; keepAlive?: () => boolean; checkMs?: number },
  ): Recording | string {
    if (this.active.has(agent)) return "This stream is already being recorded.";
    if (asked.keepAlive && !asked.keepAlive()) return "The stream is no longer active.";
    const ffmpeg = ffmpegBinary(this.env);
    if (!ffmpeg) return "ffmpeg was not found: install it (brew install ffmpeg) or set WRATHPLUS_FFMPEG.";
    const limit = maxSeconds(this.env);
    const seconds = Math.min(limit, Math.max(1, Math.round(asked.seconds ?? limit)));
    const dir = asked.dir ?? recordingsDir(this.home, agent);
    mkdirSync(dir, { recursive: true });
    try {
      const free = statfsSync(dir);
      if (free.bavail * free.bsize < MIN_FREE_BYTES) return "Less than 1 GiB of disk is free; not recording.";
    } catch {
      // No statfs here: go on.
    }
    const recording = startRecording(source, join(dir, clipName(dir)), { seconds, scale: asked.scale, ffmpeg });
    this.active.set(agent, recording);
    this.ended.delete(agent);
    let keepTimer: ReturnType<typeof setInterval> | undefined;
    if (asked.keepAlive) {
      keepTimer = setInterval(() => {
        if (!asked.keepAlive!()) {
          if (keepTimer) {
            clearInterval(keepTimer);
            keepTimer = undefined;
          }
          recording.stop();
        }
      }, asked.checkMs ?? 250);
    }
    void recording.done.then((result) => {
      if (keepTimer) {
        clearInterval(keepTimer);
        keepTimer = undefined;
      }
      this.active.delete(agent);
      this.ended.set(agent, result);
    });
    return recording;
  }

  /** Stop `agent`'s recording and wait for its clip; null when none runs. */
  async stop(agent: string): Promise<RecordResult | null> {
    const recording = this.active.get(agent);
    if (!recording) return null;
    recording.stop();
    return recording.done;
  }

  /** What the page shows: the recording running, or how the last one ended. */
  status(agent: string) {
    const r = this.active.get(agent);
    const active = r ? { started: new Date(r.started).toISOString(), seconds: r.seconds, frames: r.frames, received: r.received, name: r.file.split("/").pop()! } : null;
    return { active, last: this.ended.get(agent) ?? null, maxSeconds: maxSeconds(this.env), ffmpeg: ffmpegBinary(this.env) !== null };
  }

  /** Finish every recording (keeping the clips), for a clean shutdown. */
  async stopAll(): Promise<void> {
    await Promise.all([...this.active.keys()].map((a) => this.stop(a)));
  }
}
