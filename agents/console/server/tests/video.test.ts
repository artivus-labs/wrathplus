import { afterAll, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { boundaryOf, ConstantRate, MjpegParser } from "../mjpeg.ts";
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
  expect(sweepPartials(home)).toBe(1);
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
const client = Bun.serve({
  port: 0,
  hostname: "127.0.0.1",
  fetch(request) {
    if (request.headers.get("Authorization") !== `Bearer ${TOKEN}`) return new Response("no", { status: 401 });
    if (new URL(request.url).pathname !== "/stream") return new Response("not found", { status: 404 });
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
