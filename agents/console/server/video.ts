// The console server's video routes (hooked into agents/example/src/dashboard.ts; the changes,
// recording and deleting, are in agents/example/src/console-api.ts):
//
//   GET /api/agents/:id/stream?scale=&fps=&quality=   the client's MJPEG `/stream`, token added here;
//                                                     404 with `fallback: true` for a client without one
//   GET /api/agents/:id/recordings                    the clips, and the recording running
//   GET /api/agents/:id/recordings/:name[?download=1] one clip (byte ranges, for seeking)

import { clipFile, listClips, openStream, type Recorder, screenshotsInstead, type Source } from "./recordings.ts";

/** An agent's control port and token, or null for no such agent (or no token to send). */
export type SourceOf = (id: string) => Source | null;

const ROUTE = /^\/api\/agents\/([^/]+)\/(stream|recordings)(?:\/([^/]+))?$/;

function clamp(value: string | null, min: number, max: number, fallback: number): string {
  const n = Number(value);
  return String(value !== null && Number.isFinite(n) ? Math.min(max, Math.max(min, n)) : fallback);
}

export async function proxyStream(
  source: Source,
  url: URL,
  signal: AbortSignal,
  keepAlive?: () => boolean,
  checkMs = 250,
): Promise<Response> {
  const query = new URLSearchParams({
    fps: clamp(url.searchParams.get("fps"), 1, 60, 30),
    scale: clamp(url.searchParams.get("scale"), 0.1, 1, 1),
    quality: clamp(url.searchParams.get("quality"), 30, 95, 75),
  });
  const streamAbort = new AbortController();
  const onReqAbort = () => streamAbort.abort();
  if (signal.aborted) streamAbort.abort();
  else signal.addEventListener("abort", onReqAbort, { once: true });

  let upstream: Response;
  try {
    upstream = await openStream(source, query, streamAbort.signal);
  } catch {
    signal.removeEventListener("abort", onReqAbort);
    return Response.json({ error: "the client did not answer" }, { status: 502 });
  }
  if (!upstream.ok && (await screenshotsInstead(upstream))) {
    signal.removeEventListener("abort", onReqAbort);
    return Response.json({ error: "this client has no frame stream for this page", fallback: true }, { status: 404 });
  }
  if (!upstream.ok || !upstream.body) {
    signal.removeEventListener("abort", onReqAbort);
    await upstream.body?.cancel().catch(() => {});
    return Response.json({ error: `the client answered ${upstream.status}` }, { status: 502 });
  }
  if (keepAlive && !keepAlive()) {
    streamAbort.abort();
    signal.removeEventListener("abort", onReqAbort);
    await upstream.body.cancel().catch(() => {});
    return Response.json({ error: "eval client not live" }, { status: 404 });
  }

  const reader = upstream.body.getReader();
  let timer: ReturnType<typeof setInterval> | undefined;
  let closed = false;
  const finish = (controller?: ReadableStreamDefaultController<Uint8Array>) => {
    if (closed) return;
    closed = true;
    if (timer) {
      clearInterval(timer);
      timer = undefined;
    }
    signal.removeEventListener("abort", onReqAbort);
    if (!streamAbort.signal.aborted) streamAbort.abort();
    void reader.cancel().catch(() => {});
    if (controller) {
      try {
        controller.close();
      } catch {
        // Already closed.
      }
    }
  };

  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      const stop = () => finish(controller);
      streamAbort.signal.addEventListener("abort", stop, { once: true });
      if (keepAlive) {
        timer = setInterval(() => {
          if (!keepAlive()) stop();
        }, checkMs);
      }
      void (async () => {
        try {
          while (!closed && !streamAbort.signal.aborted) {
            const { done, value } = await reader.read();
            if (done || closed || streamAbort.signal.aborted) break;
            if (keepAlive && !keepAlive()) break;
            if (value) controller.enqueue(value);
          }
        } catch {
          // Upstream aborted or closed.
        } finally {
          finish(controller);
        }
      })();
    },
    cancel() {
      finish();
    },
  });

  return new Response(body, {
    headers: {
      "Content-Type": upstream.headers.get("Content-Type") ?? "multipart/x-mixed-replace",
      "Cache-Control": "no-store",
      "X-Accel-Buffering": "no",
    },
  });
}

/** A clip, whole or the byte range asked for. */
function clip(file: string, name: string, request: Request, download: boolean): Response {
  const whole = Bun.file(file);
  const headers = new Headers({ "Content-Type": "video/mp4", "Accept-Ranges": "bytes", "Cache-Control": "no-store" });
  if (download) headers.set("Content-Disposition", `attachment; filename="${name}"`);
  const range = request.headers.get("Range")?.match(/^bytes=(\d*)-(\d*)$/);
  if (!range || (!range[1] && !range[2])) return new Response(whole, { headers });
  const size = whole.size;
  const start = range[1] ? Number(range[1]) : Math.max(0, size - Number(range[2]));
  const end = range[1] && range[2] ? Math.min(Number(range[2]), size - 1) : size - 1;
  if (start >= size || start > end) return new Response(null, { status: 416, headers: { "Content-Range": `bytes */${size}` } });
  headers.set("Content-Range", `bytes ${start}-${end}/${size}`);
  return new Response(whole.slice(start, end + 1), { status: 206, headers });
}

/** A video GET's response, or null when the path is not one. */
export async function videoRoute(request: Request, url: URL, home: string, recorder: Recorder, sourceOf: SourceOf): Promise<Response | null> {
  const match = url.pathname.match(ROUTE);
  if (!match || request.method !== "GET") return null;
  const id = decodeURIComponent(match[1]!);
  const source = sourceOf(id);
  if (!source) return Response.json({ error: "no such agent" }, { status: 404 });
  if (match[2] === "stream") return match[3] ? null : proxyStream(source, url, request.signal);
  if (!match[3]) return Response.json({ clips: listClips(home, id), ...recorder.status(id) });
  const name = decodeURIComponent(match[3]);
  const file = clipFile(home, id, name);
  if (!file) return Response.json({ error: "no such clip" }, { status: 404 });
  return clip(file, name, request, url.searchParams.get("download") === "1");
}
