import { expect, test } from "bun:test";
import { LiveFeed, type Mode, sleep } from "../src/lib/live";

// The page's feed against a fake console server: agent "old" has no stream (404 with fallback)
// and is polled; agent "new" streams. Frames carry their agent in the image bytes.
const enc = new TextEncoder();
const urls = {
  stream: (id: string, scale: number) => `/api/agents/${id}/stream?scale=${scale}`,
  frame: (id: string, scale: number) => `/api/agents/${id}/frame?scale=${scale}`,
};

function fakeServer(streaming: Set<string>, delays: Record<number, number> = {}) {
  const asked: string[] = [];
  let shots = 0;
  const fetcher = async (url: string, init?: { signal?: AbortSignal }) => {
    asked.push(url);
    const [, id, kind] = url.match(/^\/api\/agents\/([^/]+)\/(stream|frame)/)!;
    if (kind === "frame") {
      const n = ++shots;
      // A delayed reply answers at once but its body comes late.
      const bytes = enc.encode(`${id}:${n}`);
      const body = delays[n]
        ? new ReadableStream<Uint8Array>({ async start(c) { await Bun.sleep(delays[n]!); c.enqueue(bytes); c.close(); } })
        : bytes;
      return new Response(body, { headers: { "X-Agent-Frame": JSON.stringify({ frame: n, width: 64, height: 36 }) } });
    }
    if (!streaming.has(id!)) return Response.json({ error: "no stream", fallback: true }, { status: 404 });
    let n = 0;
    let timer: ReturnType<typeof setInterval>;
    const body = new ReadableStream<Uint8Array>({
      start(c) {
        timer = setInterval(() => {
          const jpeg = enc.encode(`${id}:${++n}`);
          try {
            c.enqueue(new Uint8Array([...enc.encode(`--f\r\nContent-Length: ${jpeg.length}\r\nX-Agent-Frame: {"frame":${n},"width":1280,"height":720}\r\n\r\n`), ...jpeg, 13, 10]));
          } catch {
            clearInterval(timer);
          }
        }, 10);
        init?.signal?.addEventListener("abort", () => { clearInterval(timer); try { c.close(); } catch {} });
      },
      cancel() { clearInterval(timer); },
    });
    return new Response(body, { headers: { "Content-Type": "multipart/x-mixed-replace; boundary=f" } });
  };
  return { asked, fetcher };
}

function feedOf(server: ReturnType<typeof fakeServer>, extra: { reprobeMs?: number } = {}) {
  const shown: string[] = [];
  const modes: Mode[] = [];
  const feed = new LiveFeed(urls, {
    live: () => true,
    frame: (blob) => void blob.text().then((t) => shown.push(t)),
    mode: (m) => modes.push(m),
    fetch: server.fetcher,
    ...extra,
  });
  return { feed, shown, modes };
}

test("a polled agent does not make the next one polled: B is asked for its stream and shown", async () => {
  const server = fakeServer(new Set(["new"]));
  const { feed, shown, modes } = feedOf(server);
  feed.start("old", 1);
  await Bun.sleep(150);
  expect(modes).toEqual(["stream", "polled"]);
  expect(shown.some((t) => t.startsWith("old:"))).toBe(true);
  feed.start("new", 1);
  await Bun.sleep(150);
  feed.stop();
  expect(server.asked).toContain("/api/agents/new/stream?scale=1");
  expect(server.asked.some((u) => u.startsWith("/api/agents/new/frame"))).toBe(false);
  expect(modes.at(-1)).toBe("stream");
  const after = shown.slice(shown.findIndex((t) => t.startsWith("new:")));
  expect(after.length).toBeGreaterThan(3);
  await Bun.sleep(50);
  // Nothing of the old agent arrives once the new one is shown.
  expect(shown.slice(shown.findIndex((t) => t.startsWith("new:"))).every((t) => t.startsWith("new:"))).toBe(true);
});

test("a polled client upgraded in place is streamed after a reprobe", async () => {
  const streaming = new Set<string>();
  const server = fakeServer(streaming);
  const { feed, shown, modes } = feedOf(server, { reprobeMs: 100 });
  feed.start("a", 1);
  await Bun.sleep(60);
  expect(modes).toEqual(["stream", "polled"]);
  streaming.add("a");
  await Bun.sleep(250);
  feed.stop();
  expect(modes).toEqual(["stream", "polled", "stream"]);
  expect(shown.at(-1)).toMatch(/^a:/);
});

test("a slower older screenshot never replaces a newer one", async () => {
  // The first reply's body is slow: the second and third land first.
  const server = fakeServer(new Set(), { 1: 80 });
  const { feed, shown } = feedOf(server);
  feed.start("old", 1);
  await Bun.sleep(150);
  feed.stop();
  const numbers = shown.map((t) => Number(t.split(":")[1]));
  expect(numbers).not.toContain(1);
  expect(numbers).toEqual([...numbers].sort((a, b) => a - b));
});

test("sleep lets go of its abort listener when the timer ends", async () => {
  const abort = new AbortController();
  let added = 0, removed = 0;
  const add = abort.signal.addEventListener.bind(abort.signal);
  const remove = abort.signal.removeEventListener.bind(abort.signal);
  abort.signal.addEventListener = ((...a: Parameters<typeof add>) => { added++; add(...a); }) as typeof add;
  abort.signal.removeEventListener = ((...a: Parameters<typeof remove>) => { removed++; remove(...a); }) as typeof remove;
  for (let i = 0; i < 5; i++) await sleep(1, abort.signal);
  expect([added, removed]).toEqual([5, 5]);
});
