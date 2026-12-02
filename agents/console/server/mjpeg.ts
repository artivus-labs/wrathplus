// A client's `GET /stream` (crates/wrathplus-agent/src/stream.rs): MJPEG as
// `multipart/x-mixed-replace`, each part a JPEG with its `X-Agent-Frame: {frame, time, width,
// height}`. Read by the console server (recording) and by the page (the live frame); no Node or
// DOM here.

/** A frame's header: its number, the client's time in seconds, its size. */
export interface FrameMeta { frame?: number; time?: number; width?: number; height?: number }
export interface Part { jpeg: Uint8Array; meta: FrameMeta | null }

/** The boundary of a `multipart/x-mixed-replace` content type, or null for anything else. */
export function boundaryOf(contentType: string | null): string | null {
  if (!contentType || !/^multipart\/x-mixed-replace\b/i.test(contentType)) return null;
  const match = contentType.match(/boundary="?([^";]+)"?/i);
  return match ? match[1]!.replace(/^--/, "") : null;
}

const CRLF2 = [13, 10, 13, 10];

function indexOf(haystack: Uint8Array, needle: ArrayLike<number>, from = 0): number {
  const first = needle[0];
  outer: for (let i = haystack.indexOf(first as number, from); i >= 0 && i + needle.length <= haystack.length; i = haystack.indexOf(first as number, i + 1)) {
    for (let j = 1; j < needle.length; j++) if (haystack[i + j] !== needle[j]) continue outer;
    return i;
  }
  return -1;
}

/** Cuts a byte stream into parts as bytes arrive; a part is given once it is whole. */
export class MjpegParser {
  private buffer: Uint8Array<ArrayBufferLike> = new Uint8Array(0);
  private readonly delimiter: Uint8Array;
  /** Parts larger than this are a broken stream, not a frame. */
  static readonly MAX_PART = 32 * 1024 * 1024;

  constructor(boundary: string) {
    this.delimiter = new TextEncoder().encode(`--${boundary}`);
  }

  push(chunk: Uint8Array): Part[] {
    const joined = new Uint8Array(this.buffer.length + chunk.length);
    joined.set(this.buffer);
    joined.set(chunk, this.buffer.length);
    this.buffer = joined;
    const parts: Part[] = [];
    for (;;) {
      const start = indexOf(this.buffer, this.delimiter);
      if (start < 0) break;
      const headEnd = indexOf(this.buffer, CRLF2, start);
      if (headEnd < 0) break;
      const head = new TextDecoder().decode(this.buffer.subarray(start + this.delimiter.length, headEnd));
      const headers = new Map<string, string>();
      for (const line of head.split("\r\n")) {
        const colon = line.indexOf(":");
        if (colon > 0) headers.set(line.slice(0, colon).trim().toLowerCase(), line.slice(colon + 1).trim());
      }
      const bodyStart = headEnd + 4;
      let bodyEnd: number;
      const length = Number(headers.get("content-length"));
      if (Number.isInteger(length) && length >= 0) {
        if (length > MjpegParser.MAX_PART) throw new Error(`a part of ${length} bytes`);
        bodyEnd = bodyStart + length;
        if (this.buffer.length < bodyEnd) break;
      } else {
        // No length: the part runs to the next delimiter.
        const next = indexOf(this.buffer, this.delimiter, bodyStart);
        if (next < 0) break;
        bodyEnd = next >= 2 && this.buffer[next - 2] === 13 ? next - 2 : next;
      }
      let meta: FrameMeta | null = null;
      try {
        meta = JSON.parse(headers.get("x-agent-frame") ?? "null") as FrameMeta | null;
      } catch {
        meta = null;
      }
      parts.push({ jpeg: this.buffer.slice(bodyStart, bodyEnd), meta });
      this.buffer = this.buffer.slice(bodyEnd);
    }
    if (this.buffer.length > MjpegParser.MAX_PART) throw new Error("no part boundary in 32 MiB");
    return parts;
  }
}

/** Every part of a stream's body until it ends. */
export async function* partsOf(body: ReadableStream<Uint8Array>, boundary: string): AsyncGenerator<Part> {
  const parser = new MjpegParser(boundary);
  const reader = body.getReader();
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) return;
      yield* parser.push(value);
    }
  } finally {
    reader.releaseLock();
  }
}

/**
 * A constant frame rate from the frames' own times: each frame takes the output slot its time
 * falls in, a gap is filled with copies of the frame before it, and a second frame in a slot
 * already written is left out. A time that goes backwards (the client restarted) re-anchors.
 */
export class ConstantRate {
  private start: number | null = null;
  private last = -Infinity;
  /** Output frames so far. */
  written = 0;

  constructor(readonly fps: number) {}

  /** For a frame at `time` (seconds): copies of the previous frame to write first, and whether
   *  to write this one. */
  place(time: number): { fill: number; take: boolean } {
    if (this.start === null || time < this.last - 1) {
      // First frame, or the clock went back: carry on from the frames written.
      this.start = time - this.written / this.fps;
      this.last = time;
      this.written += 1;
      return { fill: 0, take: true };
    }
    this.last = Math.max(this.last, time);
    const slot = Math.round((time - this.start) * this.fps);
    if (slot < this.written) return { fill: 0, take: false };
    const fill = slot - this.written;
    this.written = slot + 1;
    return { fill, take: true };
  }

  /** Copies of the last frame written to reach `frames` (none when there already). */
  padTo(frames: number): number {
    const pad = Math.max(0, frames - this.written);
    this.written += pad;
    return pad;
  }
}

/**
 * Which polled screenshots to keep (`/screenshot` replies, numbered in the order they were asked):
 * each capture once (askers in flight together share one, with one time), a reply slower than a
 * newer one dropped, and a client clock gone back by more than a second, in a reply asked after
 * the newest kept one, taken as a new session (the client restarted): it is kept, and replies
 * asked before it are dropped from then on, however late they come.
 */
export class CaptureOrder {
  private last = -Infinity;
  private lastAsked = -1;
  private floor = 0;

  keep(asked: number, time: number): boolean {
    if (asked < this.floor) return false;
    if (time > this.last) {
      this.last = time;
      this.lastAsked = Math.max(this.lastAsked, asked);
      return true;
    }
    if (time < this.last - 1 && asked > this.lastAsked) {
      this.last = time;
      this.lastAsked = asked;
      this.floor = asked;
      return true;
    }
    return false;
  }
}
