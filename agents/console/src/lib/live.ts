// The live frame's feed (components/Frame.tsx): one agent's frames from its client's `/stream`
// through the console server, else, for a client without one, its screenshots polled three at a
// time. What a client can do is learnt per agent: every `start` (a new agent, a new size) tries the
// stream first, and a polled client is asked again every `reprobeMs`, up to `reprobes` times, so a
// client upgraded in place is streamed without a reload.

import { boundaryOf, type FrameMeta, partsOf } from "../../server/mjpeg";

export type Mode = "stream" | "polled";
export type Fetcher = (url: string, init?: { signal?: AbortSignal }) => Promise<Response>;

export interface FeedUrls {
  stream(id: string, scale: number): string;
  frame(id: string, scale: number): string;
}

export interface FeedOptions {
  /** Whether the client is up: the feed waits while it is not. */
  live(): boolean;
  frame(blob: Blob, meta: FrameMeta | null): void;
  mode(mode: Mode): void;
  fetch?: Fetcher;
  reprobeMs?: number;
  reprobes?: number;
}

/** Wait `ms`, or less if `signal` aborts first; the abort listener goes with the timer. */
export function sleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal.aborted) return resolve();
    const done = () => { clearTimeout(timer); signal.removeEventListener("abort", done); resolve(); };
    const timer = setTimeout(done, ms);
    signal.addEventListener("abort", done);
  });
}

const metaOf = (header: string | null): FrameMeta | null => {
  try {
    return JSON.parse(header ?? "null") as FrameMeta | null;
  } catch {
    return null;
  }
};

export class LiveFeed {
  private abort: AbortController | null = null;
  private readonly fetch: Fetcher;

  constructor(private readonly urls: FeedUrls, private readonly options: FeedOptions) {
    this.fetch = options.fetch ?? ((url, init) => fetch(url, init));
  }

  /** Show agent `id` at `scale`, stopping whatever was shown before. */
  start(id: string, scale: number): void {
    this.stop();
    const abort = new AbortController();
    this.abort = abort;
    void this.run(id, scale, abort.signal);
  }

  stop(): void {
    this.abort?.abort();
    this.abort = null;
  }

  private async run(id: string, scale: number, signal: AbortSignal): Promise<void> {
    let reprobes = this.options.reprobes ?? 20;
    while (!signal.aborted) {
      this.options.mode("stream");
      if ((await this.stream(id, scale, signal)) !== "fallback") return;
      this.options.mode("polled");
      // Poll until a reprobe finds a stream (then stream), or the feed stops.
      const polling = new AbortController();
      const stop = () => polling.abort();
      signal.addEventListener("abort", stop);
      void this.poll(id, scale, polling.signal);
      let upgraded = false;
      while (!signal.aborted && !upgraded && reprobes > 0) {
        await sleep(this.options.reprobeMs ?? 30_000, signal);
        if (signal.aborted) break;
        reprobes--;
        upgraded = await this.probe(id, scale, signal);
      }
      if (!upgraded) await new Promise<void>((resolve) => (signal.aborted ? resolve() : signal.addEventListener("abort", () => resolve(), { once: true })));
      polling.abort();
      signal.removeEventListener("abort", stop);
    }
  }

  /** Stream until the feed stops; "fallback" when the client has no stream. */
  private async stream(id: string, scale: number, signal: AbortSignal): Promise<"fallback" | "stopped"> {
    while (!signal.aborted) {
      if (!this.options.live()) { await sleep(1000, signal); continue; }
      try {
        const r = await this.fetch(this.urls.stream(id, scale), { signal });
        const boundary = boundaryOf(r.headers.get("Content-Type"));
        if (r.status === 404 && ((await r.json().catch(() => ({}))) as { fallback?: boolean }).fallback) return "fallback";
        if (!r.ok || !boundary || !r.body) { await r.body?.cancel(); await sleep(2000, signal); continue; }
        for await (const part of partsOf(r.body, boundary)) {
          if (signal.aborted) break;
          this.options.frame(new Blob([part.jpeg as Uint8Array<ArrayBuffer>], { type: "image/jpeg" }), part.meta);
        }
      } catch {
        await sleep(1000, signal);
      }
    }
    return "stopped";
  }

  /** Whether the client streams now (the answer's body is not read). */
  private async probe(id: string, scale: number, signal: AbortSignal): Promise<boolean> {
    try {
      const r = await this.fetch(this.urls.stream(id, scale), { signal });
      const ok = r.ok && boundaryOf(r.headers.get("Content-Type")) !== null;
      await r.body?.cancel();
      return ok;
    } catch {
      return false;
    }
  }

  /** Screenshots, three requests in flight; only a reply newer than the one shown replaces it. */
  private async poll(id: string, scale: number, signal: AbortSignal): Promise<void> {
    let asked = 0, shown = 0;
    const loop = async () => {
      while (!signal.aborted) {
        const started = performance.now();
        if (!this.options.live()) { await sleep(1000, signal); continue; }
        const seq = ++asked;
        try {
          const r = await this.fetch(this.urls.frame(id, scale), { signal });
          if (r.ok && seq > shown) {
            const meta = metaOf(r.headers.get("X-Agent-Frame"));
            const blob = await r.blob();
            // A newer reply may have landed while this body was read.
            if (seq > shown && !signal.aborted) {
              shown = seq;
              this.options.frame(blob, meta);
            }
          } else {
            await r.body?.cancel();
          }
        } catch {
          await sleep(1000, signal);
        }
        await sleep(Math.max(0, 100 - (performance.now() - started)), signal);
      }
    };
    await Promise.all([loop(), loop(), loop()]);
  }
}
