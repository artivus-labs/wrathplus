import { afterAll, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { boundaryOf, CaptureOrder, ConstantRate, MjpegParser } from "../mjpeg.ts";
import { proxyStream, videoRoute } from "../video.ts";
import { clipFile, clipName, deleteClip, ffmpegBinary, listClips, maxSeconds, Recorder, startRecording, sweepPartials } from "../recordings.ts";

const enc = new TextEncoder();
const part = (body: Uint8Array, meta: object | null, length = true) =>
  Buffer.concat([
    enc.encode(`--b\r\nContent-Type: image/jpeg\r\n${length ? `Content-Length: ${body.length}\r\n` : ""}${meta ? `X-Agent-Frame: ${JSON.stringify(meta)}\r\n` : ""}\r\n`),
    body,
    enc.encode("\r\n"),
  ]);

test("a multipart stream is cut into parts however its bytes arrive", () => {
  expect(boundaryOf("multipart/x-mixed-replace; boundary=wrathplus-frame")).toBe("wrathplus-frame");
  expect(boundaryOf('multipart/x-mixed-replace;boundary="--b"')).toBe("b");
  expect(boundaryOf("image/jpeg")).toBeNull();
  const bytes = Buffer.concat([
    part(new Uint8Array([0xff, 0xd8, 1, 2, 0xff, 0xd9]), { frame: 1, time: 0.5, width: 4, height: 2 }),
    // A body holding CRLF and the boundary's dashes is still read by its length.
    part(enc.encode("x\r\n--b\r\ny"), { frame: 2, time: 0.55 }),
    part(new Uint8Array([7, 8, 9]), null, false),
    enc.encode("--b\r\n"),
  ]);
  for (const size of [1, 3, 7, bytes.length]) {
    const parser = new MjpegParser("b");
    const parts = [];
    for (let i = 0; i < bytes.length; i += size) parts.push(...parser.push(bytes.subarray(i, i + size)));
    expect(parts.map((p) => [...p.jpeg])).toEqual([[0xff, 0xd8, 1, 2, 0xff, 0xd9], [...enc.encode("x\r\n--b\r\ny")], [7, 8, 9]]);
    expect(parts.map((p) => p.meta?.frame ?? null)).toEqual([1, 2, null]);
  }
  expect(() => new MjpegParser("b").push(enc.encode("--b\r\nContent-Length: 999999999\r\n\r\n"))).toThrow();
});

test("frames take the slot of their own time: gaps are filled, extras left out, a restart carries on", () => {
  const rate = new ConstantRate(10);
  expect(rate.place(5.0)).toEqual({ fill: 0, take: true });
  expect(rate.place(5.1)).toEqual({ fill: 0, take: true });
  expect(rate.place(5.12)).toEqual({ fill: 0, take: false });
  // A 0.3 s stall: two copies of the frame before, then this one.
  expect(rate.place(5.4)).toEqual({ fill: 2, take: true });
  expect(rate.written).toBe(5);
  // The client restarted: its clock is back near zero.
  expect(rate.place(0.2)).toEqual({ fill: 0, take: true });
  expect(rate.place(0.3)).toEqual({ fill: 0, take: true });
  expect(rate.written).toBe(7);
});

test("clips are named by time, listed newest first, and nothing outside the folder is served or deleted", () => {
  const home = mkdtempSync(join(tmpdir(), "wp-rec-"));
  const dir = join(home, "recordings", "AGENT1");
  mkdirSync(dir, { recursive: true });
  const at = new Date("2026-12-02T10:15:30.123Z");
  expect(clipName(dir, at)).toBe("20261202T101530Z.mp4");
  writeFileSync(join(dir, "20261202T101530Z.mp4"), "a");
  expect(clipName(dir, at)).toBe("20261202T101530Z-2.mp4");
  writeFileSync(join(dir, "20261203T000000Z.mp4"), "bb");
  writeFileSync(join(dir, "notes.txt"), "x");
  writeFileSync(join(dir, "20261204T000000Z.mp4.part"), "x");
  expect(listClips(home, "AGENT1").map((c) => [c.name, c.bytes])).toEqual([["20261203T000000Z.mp4", 2], ["20261202T101530Z.mp4", 1]]);
  expect(listClips(home, "nobody")).toEqual([]);
  expect(clipFile(home, "AGENT1", "../agents.json")).toBeNull();
  expect(clipFile(home, "AGENT1", "notes.txt")).toBeNull();
  expect(clipFile(home, "..", "20261203T000000Z.mp4")).toBeNull();
  expect(deleteClip(home, "AGENT1", "20261203T000000Z.mp4")).toBe(true);
  expect(deleteClip(home, "AGENT1", "20261203T000000Z.mp4")).toBe(false);
  // A fresh `.part` may be someone recording; an old one is a recorder that died.
  expect(sweepPartials(home)).toBe(0);
  utimesSync(join(dir, "20261204T000000Z.mp4.part"), new Date(Date.now() - 120_000), new Date(Date.now() - 120_000));
  const evalRecDir = join(home, "evals", "northshire-goldshire-claude-opus-2026-12-05-090921-90d86e", "recordings");
  mkdirSync(evalRecDir, { recursive: true });
  writeFileSync(join(evalRecDir, "20261205T000000Z.mp4.part"), "x");
  utimesSync(join(evalRecDir, "20261205T000000Z.mp4.part"), new Date(Date.now() - 120_000), new Date(Date.now() - 120_000));
  expect(sweepPartials(home)).toBe(2);
  expect(maxSeconds({})).toBe(600);
  expect(maxSeconds({ WRATHPLUS_RECORD_MAX_SECONDS: "45" })).toBe(45);
  expect(maxSeconds({ WRATHPLUS_RECORD_MAX_SECONDS: "nope" })).toBe(600);
});

// A stand-in control port: `/stream` sends `jpeg` every 1/`fps` s with the right token; a second
// port has no stream (an old client).
const TOKEN = "fake-token-for-the-test";
const ffmpeg = ffmpegBinary();
const jpeg = ffmpeg
  ? new Uint8Array(Bun.spawnSync([ffmpeg, "-hide_banner", "-loglevel", "error", "-f", "lavfi", "-i", "color=c=0x3366cc:s=64x36", "-frames:v", "1", "-f", "mjpeg", "-"]).stdout)
  : new Uint8Array([0xff, 0xd8, 0xff, 0xd9]);
let served = 0;
let asked = 0;
let declinedShots = 0;
const client = Bun.serve({
  port: 0,
  hostname: "127.0.0.1",
  async fetch(request) {
    if (request.headers.get("Authorization") !== `Bearer ${TOKEN}`) return new Response("no", { status: 401 });
    const path = new URL(request.url).pathname;
    // As the client's control port answers: 307 to its stream port (here this same server), or
    // a redirect off this computer, which must not be followed with the token.
    if (path === "/redirect/stream") {
      return new Response(null, { status: 307, headers: { Location: `${new URL(request.url).origin}/stream${new URL(request.url).search}` } });
    }
    // A client that declines this stream (no write deadline) and names the fallback.
    if (path === "/declined/stream") return Response.json({ error: "no write deadline", fallback: "/screenshot" }, { status: 503 });
    if (path === "/declined/screenshot") {
      const n = ++declinedShots;
      return new Response(jpeg, { headers: { "X-Agent-Frame": JSON.stringify({ frame: n, time: n / 10 }) } });
    }
    if (path === "/busy/stream") return Response.json({ error: "busy" }, { status: 503 });
    if (path === "/away/stream") return new Response(null, { status: 307, headers: { Location: "http://example.invalid/stream" } });
    // One frame, then the response stays open with nothing more (a client that stalled).
    if (path === "/stall/stream") {
      const body = new ReadableStream<Uint8Array>({ start(c) { c.enqueue(new Uint8Array(part(jpeg, { frame: 1, time: 5, width: 64, height: 36 }))); } });
      return new Response(body, { headers: { "Content-Type": "multipart/x-mixed-replace; boundary=b" } });
    }
    // An old client restarting: screenshots at uptime 100 s, then from 0; reply 5 (asked before
    // the restart) comes late, after replies from the new session.
    if (path === "/reset/screenshot") {
      const n = asked++;
      if (n === 5) await Bun.sleep(400);
      const time = n < 6 ? 100 + n * 0.1 : (n - 6) * 0.1 + 0.05;
      return new Response(new Uint8Array([0xff, 0xd8, n, 0xff, 0xd9]), { headers: { "X-Agent-Frame": JSON.stringify({ frame: n, time }) } });
    }
    if (path !== "/stream") return new Response("not found", { status: 404 });
    let frame = 0;
    let timer: ReturnType<typeof setInterval>;
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        timer = setInterval(() => {
          frame++;
          served++;
          try {
            controller.enqueue(new Uint8Array(part(jpeg, { frame, time: 100 + frame / 30, width: 64, height: 36 })));
          } catch {
            clearInterval(timer);
          }
        }, 1000 / 30);
      },
      cancel() {
        clearInterval(timer);
      },
    });
    return new Response(body, { headers: { "Content-Type": "multipart/x-mixed-replace; boundary=b" } });
  },
});
const source = { url: `http://127.0.0.1:${client.port}`, token: TOKEN };
afterAll(() => client.stop(true));

test("a client without a stream records nothing and says why", async () => {
  const home = mkdtempSync(join(tmpdir(), "wp-rec-"));
  const file = join(home, "clip.mp4");
  const result = await startRecording({ ...source, url: `${source.url}/old` }, file, { seconds: 2, ffmpeg: ffmpeg ?? "ffmpeg" }).done;
  expect(result.file).toBeNull();
  expect(result.error).toContain("no frame stream");
  expect(existsSync(file) || existsSync(`${file}.part`)).toBe(false);
});

test.skipIf(!ffmpeg)("a stream becomes an H.264 MP4 at a constant rate, faststart, and the recorder keeps one per agent", async () => {
  const home = mkdtempSync(join(tmpdir(), "wp-rec-"));
  const file = join(home, "out", "clip.mp4");
  const result = await startRecording(source, file, { seconds: 1, ffmpeg: ffmpeg! }).done;
  expect(result.error).toBeUndefined();
  expect(result.file).toBe(file);
  expect(result.frames).toBe(30);
  expect(existsSync(`${file}.part`)).toBe(false);
  const bytes = readFileSync(file);
  // faststart: the index (moov) comes before the media (mdat).
  expect(bytes.indexOf("moov")).toBeGreaterThan(0);
  expect(bytes.indexOf("moov")).toBeLessThan(bytes.indexOf("mdat"));
  const probe = join(ffmpeg!, "..", "ffprobe");
  if (existsSync(probe)) {
    const info = Bun.spawnSync([probe, "-v", "error", "-select_streams", "v:0", "-count_frames", "-show_entries", "stream=codec_name,pix_fmt,width,height,nb_read_frames,r_frame_rate", "-of", "json", file]);
    const stream = (JSON.parse(info.stdout.toString()) as { streams: Record<string, unknown>[] }).streams[0]!;
    expect(stream).toMatchObject({ codec_name: "h264", pix_fmt: "yuv420p", width: 64, height: 36, nb_read_frames: "30", r_frame_rate: "30/1" });
  }

  const recorder = new Recorder(home, { WRATHPLUS_FFMPEG: ffmpeg!, WRATHPLUS_RECORD_MAX_SECONDS: "20" });
  const started = recorder.start("AGENT1", source, { seconds: 60 });
  expect(typeof started).not.toBe("string");
  expect(recorder.start("AGENT1", source, {})).toContain("already");
  expect(recorder.status("AGENT1").active?.seconds).toBe(20);
  await Bun.sleep(400);
  const stopped = await recorder.stop("AGENT1");
  expect(stopped?.file).toBeTruthy();
  expect(stopped!.frames).toBeGreaterThan(3);
  expect(recorder.status("AGENT1")).toMatchObject({ active: null, maxSeconds: 20, ffmpeg: true });
  expect(listClips(home, "AGENT1")).toHaveLength(1);
  expect(await recorder.stop("AGENT1")).toBeNull();
  expect(served).toBeGreaterThan(30);
});

test("without ffmpeg the recorder says how to get it", () => {
  const recorder = new Recorder(mkdtempSync(join(tmpdir(), "wp-rec-")), { WRATHPLUS_FFMPEG: "/nonexistent/ffmpeg" });
  expect(recorder.start("AGENT1", source, {})).toContain("ffmpeg was not found");
});

test("screenshots are kept once each, late replies dropped, and a client restart starts a new session", () => {
  const order = new CaptureOrder();
  expect([order.keep(0, 10), order.keep(1, 10), order.keep(2, 10.1), order.keep(3, 10.05)]).toEqual([true, false, true, false]);
  // Asked after the newest kept, a second and more back: the client restarted.
  expect(order.keep(5, 0.2)).toBe(true);
  // Asked before the restart was seen, however new its time looks: from the old session.
  expect(order.keep(4, 10.2)).toBe(false);
  expect([order.keep(6, 0.3), order.keep(7, 0.25)]).toEqual([true, false]);
});

// A fake ffmpeg that keeps what it is fed, so the frames' order can be read back.
const fakeFfmpeg = join(mkdtempSync(join(tmpdir(), "wp-rec-ff-")), "ffmpeg");
writeFileSync(fakeFfmpeg, '#!/bin/sh\nfor a; do out=$a; done\ncat > "$out"\n');
chmodSync(fakeFfmpeg, 0o755);
const fed = (file: string) => [...readFileSync(file)].filter((_, i) => i % 5 === 2);

test("a restart seen through the three-request screenshot fallback carries on in a new session", async () => {
  const file = join(mkdtempSync(join(tmpdir(), "wp-rec-")), "reset.mp4");
  const result = await startRecording({ ...source, url: `${source.url}/reset` }, file, { seconds: 1, ffmpeg: fakeFfmpeg }).done;
  expect(result).toMatchObject({ source: "screenshots", frames: 30 });
  const order = fed(file);
  const restart = order.findIndex((n) => n >= 6);
  expect(restart).toBeGreaterThan(0);
  // Nothing from before the restart after it (reply 5 came late), and the new session in order.
  expect(order.slice(restart).every((n) => n >= 6)).toBe(true);
  expect(new Set(order.slice(restart)).size).toBeGreaterThanOrEqual(5);
  expect(order).not.toContain(5);
});

test("a stall after the first frame repeats it to the clip's end and says so", async () => {
  const dir = mkdtempSync(join(tmpdir(), "wp-rec-"));
  const started = performance.now();
  const timed = await startRecording({ ...source, url: `${source.url}/stall` }, join(dir, "a.mp4"), { seconds: 1, ffmpeg: fakeFfmpeg }).done;
  // Not the 5 s grace a recording without frames gets.
  expect(performance.now() - started).toBeLessThan(4500);
  // One frame, then nothing: the whole second repeats it, however late the frame came.
  expect(timed).toMatchObject({ file: join(dir, "a.mp4"), frames: 30, seconds: 1, received: 1, stalled: 1 });
  expect(readFileSync(join(dir, "a.mp4")).length).toBe(30 * jpeg.length);

  const recording = startRecording({ ...source, url: `${source.url}/stall` }, join(dir, "b.mp4"), { seconds: 10, ffmpeg: fakeFfmpeg });
  await Bun.sleep(1500);
  recording.stop();
  const stopped = await recording.done;
  expect(stopped.file).toBe(join(dir, "b.mp4"));
  expect(stopped.error).toBeUndefined();
  // Up to the stop, all of it the one frame: the clip's length is the stall, to the 0.1 s it is
  // reported in (both from the recorder's own timestamps, whenever the first frame landed).
  expect(stopped.stalled).toBeGreaterThan(0.5);
  expect(Math.abs(stopped.seconds - stopped.stalled)).toBeLessThanOrEqual(0.05 + 1 / 30);
  // About 2.6 s of real time; a loaded machine stretches the waits around it.
}, 20_000);

test("the control port's redirect to the stream port is followed with the token, and only on this computer", async () => {
  const dir = mkdtempSync(join(tmpdir(), "wp-rec-"));
  const followed = await startRecording({ ...source, url: `${source.url}/redirect` }, join(dir, "r.mp4"), { seconds: 0.5, ffmpeg: fakeFfmpeg }).done;
  expect(followed).toMatchObject({ file: join(dir, "r.mp4"), source: "stream", frames: 15 });
  const away = await startRecording({ ...source, url: `${source.url}/away` }, join(dir, "a.mp4"), { seconds: 0.5, ffmpeg: fakeFfmpeg }).done;
  expect(away.file).toBeNull();
  expect(away.error).toContain("502");
});

test("a stream declined with the screenshot fallback is recorded and shown from screenshots; a bare 503 is not", async () => {
  const dir = mkdtempSync(join(tmpdir(), "wp-rec-"));
  const declined = await startRecording({ ...source, url: `${source.url}/declined` }, join(dir, "d.mp4"), { seconds: 0.5, ffmpeg: fakeFfmpeg }).done;
  expect(declined).toMatchObject({ file: join(dir, "d.mp4"), source: "screenshots", frames: 15 });
  const busy = await startRecording({ ...source, url: `${source.url}/busy` }, join(dir, "b.mp4"), { seconds: 0.5, ffmpeg: fakeFfmpeg }).done;
  expect(busy.file).toBeNull();
  expect(busy.error).toContain("503");

  const recorder = new Recorder(dir, { WRATHPLUS_FFMPEG: fakeFfmpeg });
  const page = (url: string) => {
    const at = new URL(`http://127.0.0.1/api/agents/A/stream`);
    return videoRoute(new Request(at.href), at, dir, recorder, () => ({ ...source, url }));
  };
  const toPage = (await page(`${source.url}/declined`))!;
  expect(toPage.status).toBe(404);
  expect(await toPage.json()).toMatchObject({ fallback: true });
  expect((await page(`${source.url}/busy`))!.status).toBe(502);
});

test("proxyStream preserves downstream backpressure for a stalled consumer and cancels cleanly on abort", async () => {
  let pulled = 0;
  let upstreamCancelled = false;
  let signalAborted = false;
  const chunk = new Uint8Array(64 * 1024);
  const ac = new AbortController();

  const res = await proxyStream(
    { url: "http://127.0.0.1:1", token: "tok" },
    new URL("http://127.0.0.1/api/evals/x/stream?scale=1&fps=30"),
    ac.signal,
    undefined,
    250,
    async (_src, _q, sig) => {
      sig.addEventListener("abort", () => { signalAborted = true; }, { once: true });
      const upstream = new ReadableStream<Uint8Array>({
        pull(controller) {
          if (pulled >= 1000) {
            controller.close();
            return;
          }
          pulled++;
          controller.enqueue(chunk);
        },
        cancel() {
          upstreamCancelled = true;
        },
      });
      return new Response(upstream, { headers: { "Content-Type": "multipart/x-mixed-replace; boundary=b" } });
    },
  );

  expect(res.status).toBe(200);
  // Leave the downstream response completely unread; demand-driven pull() must NOT eagerly drain 1000 chunks.
  await Bun.sleep(120);
  expect(pulled).toBeLessThanOrEqual(2);

  // Reading one chunk pulls only on demand, then abort cancels upstream and closes downstream cleanly.
  const reader = res.body!.getReader();
  const first = await reader.read();
  expect(first.done).toBe(false);
  expect(first.value?.length).toBe(64 * 1024);
  expect(pulled).toBeLessThanOrEqual(3);

  ac.abort();
  const drain = (async () => {
    for (;;) {
      const { done } = await reader.read();
      if (done) return "eof";
    }
  })();
  expect(await Promise.race([drain, Bun.sleep(500).then(() => "timeout")])).toBe("eof");
  await Bun.sleep(20);
  expect(signalAborted).toBe(true);
  expect(upstreamCancelled).toBe(true);
});

test("proxyStream cancels stalled upstream headers promptly when eval keepAlive flips false", async () => {
  let upstreamAborted = false;
  let markHeaderHit!: () => void;
  const headerHit = new Promise<void>((resolve) => { markHeaderHit = resolve; });
  let markAborted!: () => void;
  const aborted = new Promise<void>((resolve) => { markAborted = resolve; });

  const slow = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    async fetch(req) {
      markHeaderHit();
      await new Promise<void>((resolve) => {
        if (req.signal.aborted) {
          upstreamAborted = true;
          markAborted();
          return resolve();
        }
        req.signal.addEventListener("abort", () => {
          upstreamAborted = true;
          markAborted();
          resolve();
        }, { once: true });
      });
      return new Response("late", { status: 200 });
    },
  });

  try {
    let alive = true;
    const browserAc = new AbortController();
    const t0 = Date.now();
    const pending = proxyStream(
      { url: `http://127.0.0.1:${slow.port}`, token: "tok" },
      new URL("http://127.0.0.1/api/evals/x/stream?scale=1"),
      browserAc.signal,
      () => alive,
      25,
    );
    await headerHit;
    alive = false;
    const res = await pending;
    const elapsed = Date.now() - t0;
    expect(res.status).toBe(404);
    expect(elapsed).toBeLessThan(400);
    await Promise.race([aborted, Bun.sleep(500)]);
    expect(upstreamAborted).toBe(true);
  } finally {
    slow.stop(true);
  }
});

test("ffmpeg runs in its own POSIX process group so foreground SIGINT lets stop() finalize the clip", async () => {
  if (process.platform === "win32") return;
  const dir = mkdtempSync(join(tmpdir(), "wp-rec-pgid-"));
  const pgidFile = join(dir, "pgid.txt");
  const script = join(dir, "pgid-ffmpeg");
  writeFileSync(
    script,
    `#!/bin/sh\nfor a; do out=$a; done\nps -o pid=,pgid= -p $$ > "${pgidFile}"\ncat > "$out"\n`,
  );
  chmodSync(script, 0o755);

  const file = join(dir, "clip.mp4");
  const rec = startRecording(source, file, { seconds: 5, ffmpeg: script });
  await Bun.sleep(250);
  rec.stop();
  const res = await rec.done;
  expect(res.file).toBe(file);
  expect(res.error).toBeUndefined();
  expect(existsSync(file)).toBe(true);
  const [childPid, childPgid] = readFileSync(pgidFile, "utf8").trim().split(/\s+/).map(Number);
  expect(childPid).toBeGreaterThan(0);
  expect(childPgid).toBe(childPid);
  expect(childPgid).not.toBe(process.pid);
});
