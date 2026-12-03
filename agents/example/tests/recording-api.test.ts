import { afterAll, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MjpegParser } from "../../console/server/mjpeg.ts";
import { record } from "../src/cli.ts";
import { serveDashboard } from "../src/dashboard.ts";

// The console's live stream and recording routes over a fake control port (`/stream` with
// invented frames; a second client has none, as before the stream existed) and a fake ffmpeg
// that keeps what it is fed, so the routes and their guards are seen without encoding video.
const TOKEN = "fake-token-for-the-test";
const OLD_TOKEN = "fake-token-of-an-old-client";
const BARE_TOKEN = "fake-token-of-a-client-with-no-frames";
let shot = 0;
const enc = new TextEncoder();
const frame = (n: number) => {
  const jpeg = new Uint8Array([0xff, 0xd8, n, 0xff, 0xd9]);
  const head = enc.encode(`--f\r\nContent-Type: image/jpeg\r\nContent-Length: ${jpeg.length}\r\nX-Agent-Frame: {"frame":${n},"time":${n / 30},"width":64,"height":36}\r\n\r\n`);
  return new Uint8Array([...head, ...jpeg, 13, 10]);
};
let asked = "";
const client = Bun.serve({
  port: 0,
  hostname: "127.0.0.1",
  fetch(request) {
    const url = new URL(request.url);
    if (request.headers.get("Authorization") === `Bearer ${BARE_TOKEN}`) return new Response("not found", { status: 404 });
    // An old client: screenshots, no stream; two askers at once may share a capture.
    if (request.headers.get("Authorization") === `Bearer ${OLD_TOKEN}`) {
      if (url.pathname !== "/screenshot") return new Response("not found", { status: 404 });
      const n = Math.floor(++shot / 2);
      return new Response(new Uint8Array([0xff, 0xd8, n, 0xff, 0xd9]), { headers: { "Content-Type": "image/jpeg", "X-Agent-Frame": JSON.stringify({ frame: n, time: n / 10 }) } });
    }
    if (request.headers.get("Authorization") !== `Bearer ${TOKEN}`) return new Response("no", { status: 401 });
    if (url.pathname === "/status") return Response.json({ state: "InWorld", in_world: true, player: null });
    if (url.pathname !== "/stream") return new Response("not found", { status: 404 });
    asked = url.search;
    let n = 0;
    let timer: ReturnType<typeof setInterval>;
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        timer = setInterval(() => {
          try {
            controller.enqueue(frame(++n));
          } catch {
            clearInterval(timer);
          }
        }, 1000 / 30);
      },
      cancel() { clearInterval(timer); },
    });
    return new Response(body, { headers: { "Content-Type": "multipart/x-mixed-replace; boundary=f" } });
  },
});

const home = mkdtempSync(join(tmpdir(), "wp-console-rec-"));
mkdirSync(join(home, "agents", "AGENTREC"), { recursive: true });
mkdirSync(join(home, "agents", "AGENTOLD"), { recursive: true });
writeFileSync(join(home, "agents", "agents.json"), JSON.stringify([
  { name: "Rec", account: "AGENTREC", port: client.port },
  { name: "Old", account: "AGENTOLD", port: client.port },
  { name: "Bare", account: "AGENTBARE", port: client.port },
]));
mkdirSync(join(home, "agents", "AGENTBARE"), { recursive: true });
writeFileSync(join(home, "agents", "AGENTBARE", "token"), BARE_TOKEN);
writeFileSync(join(home, "agents", "AGENTREC", "token"), TOKEN);
writeFileSync(join(home, "agents", "AGENTOLD", "token"), OLD_TOKEN);
const fakeFfmpeg = join(home, "fake-ffmpeg");
writeFileSync(fakeFfmpeg, '#!/bin/sh\nfor a; do out=$a; done\ncat > "$out"\n');
chmodSync(fakeFfmpeg, 0o755);
process.env.WRATHPLUS_FFMPEG = fakeFfmpeg;
process.env.WRATHPLUS_RECORD_MAX_SECONDS = "3";

const dist = mkdtempSync(join(tmpdir(), "wp-console-rec-dist-"));
writeFileSync(join(dist, "index.html"), "<!doctype html><html><head><title>console</title></head><body></body></html>");
const server = serveDashboard(0, { home, dist });
const base = `http://127.0.0.1:${server.port}`;
afterAll(() => {
  server.stop(true);
  client.stop(true);
  delete process.env.WRATHPLUS_FFMPEG;
  delete process.env.WRATHPLUS_RECORD_MAX_SECONDS;
});
const page = await (await fetch(`${base}/`)).text();
const consoleToken = /name="console-token" content="([0-9a-f]+)"/.exec(page)![1]!;
const send = (method: string, path: string, body: unknown = {}, extra: Record<string, string> = {}) =>
  fetch(`${base}${path}`, { method, headers: { Origin: base, "X-Console-Token": consoleToken, "Content-Type": "application/json", ...extra }, body: JSON.stringify(body) });
const recordings = async (id: string) => (await (await fetch(`${base}/api/agents/${id}/recordings`)).json()) as Record<string, any>;

test("the page's stream is the client's, its token added by the server; an old client falls back", async () => {
  const response = await fetch(`${base}/api/agents/AGENTREC/stream?scale=0.5&fps=500`);
  expect(response.status).toBe(200);
  expect(response.headers.get("Content-Type")).toBe("multipart/x-mixed-replace; boundary=f");
  expect(asked).toBe("?fps=60&scale=0.5&quality=75");
  const parser = new MjpegParser("f");
  const reader = response.body!.getReader();
  const parts = [];
  while (parts.length < 2) parts.push(...parser.push((await reader.read()).value!));
  await reader.cancel();
  expect(parts[0]!.meta).toMatchObject({ width: 64, height: 36 });
  expect([...parts[0]!.jpeg.subarray(0, 2)]).toEqual([0xff, 0xd8]);

  const old = await fetch(`${base}/api/agents/AGENTOLD/stream`);
  expect(old.status).toBe(404);
  expect(await old.json()).toMatchObject({ fallback: true });
  expect((await fetch(`${base}/api/agents/NOBODY/stream`)).status).toBe(404);
  expect((await fetch(`${base}/api/agents/AGENTREC/recordings`)).headers.get("Content-Type")).toContain("json");
});

test("recording needs the console's page, like every change", async () => {
  expect((await send("POST", "/api/agents/AGENTREC/record", {}, { Origin: "http://evil.example" })).status).toBe(403);
  expect((await send("POST", "/api/agents/AGENTREC/record", {}, { "X-Console-Token": "0".repeat(48) })).status).toBe(403);
  expect((await send("POST", "/api/agents/AGENTREC/record", {}, { "Content-Type": "text/plain" })).status).toBe(415);
  expect((await send("DELETE", "/api/agents/AGENTREC/recordings/20261202T000000Z.mp4", {}, { Origin: "http://evil.example" })).status).toBe(403);
  expect((await recordings("AGENTREC")).active).toBeNull();
});

test("a clip is recorded, stopped, listed, served by range and deleted", async () => {
  expect((await send("POST", "/api/agents/AGENTREC/record", { seconds: 0 })).status).toBe(400);
  expect((await send("POST", "/api/agents/AGENTREC/record", { scale: 3 })).status).toBe(400);
  expect((await send("POST", "/api/agents/NOBODY/record")).status).toBe(404);
  expect((await send("POST", "/api/agents/AGENTREC/record/stop")).status).toBe(409);
  const started = await send("POST", "/api/agents/AGENTREC/record", { seconds: 60 });
  expect(started.status).toBe(201);
  // The console's limit (3 s here) caps what is asked.
  expect(await started.json()).toMatchObject({ seconds: 3 });
  expect((await send("POST", "/api/agents/AGENTREC/record")).status).toBe(409);
  await Bun.sleep(300);
  expect((await recordings("AGENTREC")).active.frames).toBeGreaterThan(0);
  const stopped = await send("POST", "/api/agents/AGENTREC/record/stop");
  const result = (await stopped.json()) as { clip: string; frames: number };
  expect(stopped.status).toBe(200);
  expect(result.clip).toMatch(/^\d{8}T\d{6}Z\.mp4$/);
  const listed = await recordings("AGENTREC");
  expect(listed.active).toBeNull();
  expect(listed.clips.map((c: { name: string }) => c.name)).toEqual([result.clip]);
  const file = join(home, "recordings", "AGENTREC", result.clip);
  // The fake ffmpeg kept the JPEGs it was fed, one per frame of the constant rate.
  const bytes = readFileSync(file);
  expect(bytes.length).toBe(result.frames * 5);

  const clip = await fetch(`${base}/api/agents/AGENTREC/recordings/${result.clip}?download=1`);
  expect(clip.headers.get("Content-Type")).toBe("video/mp4");
  expect(clip.headers.get("Content-Disposition")).toContain(result.clip);
  expect((await clip.arrayBuffer()).byteLength).toBe(bytes.length);
  const range = await fetch(`${base}/api/agents/AGENTREC/recordings/${result.clip}`, { headers: { Range: "bytes=2-6" } });
  expect(range.status).toBe(206);
  expect(range.headers.get("Content-Range")).toBe(`bytes 2-6/${bytes.length}`);
  expect([...new Uint8Array(await range.arrayBuffer())]).toEqual([...bytes.subarray(2, 7)]);
  expect((await fetch(`${base}/api/agents/AGENTREC/recordings/..%2Fagents.json`)).status).toBe(404);

  expect((await send("DELETE", `/api/agents/AGENTREC/recordings/${result.clip}`)).status).toBe(200);
  expect(existsSync(file)).toBe(false);
  expect((await send("DELETE", `/api/agents/AGENTREC/recordings/${result.clip}`)).status).toBe(404);
});

test("an old client is recorded from its screenshots, each capture once; a client with neither fails and says so", async () => {
  const old = await (await import("../../console/server/recordings.ts")).startRecording(
    { url: `http://127.0.0.1:${client.port}`, token: OLD_TOKEN }, join(home, "old.mp4"), { seconds: 1, ffmpeg: fakeFfmpeg }).done;
  expect(old).toMatchObject({ file: join(home, "old.mp4"), source: "screenshots", frames: 30 });
  // Frames 0.1 s apart fill three slots each of a 30 fps clip: no capture twice in a row more than that.
  expect(old.received).toBeLessThanOrEqual(11);
  expect((await send("POST", "/api/agents/AGENTBARE/record", { seconds: 2 })).status).toBe(201);
  let last: Record<string, any> = {};
  for (let i = 0; i < 50 && !last.last; i++) {
    await Bun.sleep(20);
    last = await recordings("AGENTBARE");
  }
  expect(last.active).toBeNull();
  expect(last.last).toMatchObject({ file: null });
  expect(last.last.error).toContain("no frame stream");
});

test("the CLI records a named agent into the state home, or to --out", async () => {
  await expect(record(["Nobody"], home)).rejects.toThrow('No agent "Nobody"');
  await expect(record(["Rec", "--scale", "4"], home)).rejects.toThrow("--scale");
  const said = await record(["rec", "--seconds", "1"], home);
  const file = said.split("\n")[0]!;
  expect(file.startsWith(join(home, "recordings", "AGENTREC"))).toBe(true);
  expect(said).toContain("30 frames");
  const out = join(home, "elsewhere", "clip.mp4");
  expect((await record(["AGENTREC", "--seconds", "1", "--out", out], home)).split("\n")[0]).toBe(out);
  expect(existsSync(out)).toBe(true);
});
