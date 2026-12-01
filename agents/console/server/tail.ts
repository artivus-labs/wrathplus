// Reading a log as it grows: each `read` hands over the complete lines written since the last one,
// in chunks, so a large file is never held whole. A file that was replaced (a new inode), shrank,
// or went away, or whose first 256 bytes changed, starts a new generation: `reset` is called, and
// every line of the new file is handed over again, so a reader that drops what it took from the
// old generation on `reset` never counts a line twice.
//
// The guarantee is for append-only logs, which every harness log is. The rewrite check is a prefix
// check: an edit in place that keeps the size (or grows the file) and leaves the first 256 bytes
// alone is not seen, and the lines already read are not read again. Rotation, truncation and a
// rewrite that changes the start are seen.

import { closeSync, fstatSync, openSync, readSync, statSync } from "node:fs";
import { StringDecoder } from "node:string_decoder";

const CHUNK = 1 << 20;
/** How much of the file's start is remembered, to notice a rewrite in place. */
const HEAD = 256;

export class Tail {
  #offset = 0;
  #ino = -1;
  #head: Buffer | null = null;
  #partial = "";
  // A character split across two chunks (or two reads) is held until its last byte arrives.
  #decoder = new StringDecoder("utf8");

  constructor(readonly path: string) {}

  #restart(ino: number, reset?: () => void): void {
    if (this.#ino !== -1) reset?.();
    this.#ino = ino;
    this.#offset = 0;
    this.#head = null;
    this.#partial = "";
    this.#decoder = new StringDecoder("utf8");
  }

  /** Call `line` for every complete line added since the last read; false when the file is missing
   *  (after `reset`, when it was there before). */
  read(line: (text: string) => void, reset?: () => void): boolean {
    let size: number, ino: number;
    try {
      ({ size, ino } = statSync(this.path));
    } catch {
      this.#restart(-1, reset);
      return false;
    }
    let fd: number;
    try {
      fd = openSync(this.path, "r");
    } catch {
      return false;
    }
    try {
      if (ino !== this.#ino || size < this.#offset || !this.#sameHead(fd)) this.#restart(ino, reset);
      const end = fstatSync(fd).size;
      if (end <= this.#offset) return true;
      const buffer = Buffer.alloc(Math.min(CHUNK, Math.max(1, end - this.#offset)));
      while (this.#offset < end) {
        const n = readSync(fd, buffer, 0, Math.min(buffer.length, end - this.#offset), this.#offset);
        if (n <= 0) break;
        if (this.#offset === 0) this.#head = Buffer.from(buffer.subarray(0, Math.min(HEAD, n)));
        this.#offset += n;
        const text = this.#partial + this.#decoder.write(buffer.subarray(0, n));
        const lines = text.split("\n");
        this.#partial = lines.pop() ?? "";
        for (const l of lines) if (l.trim()) line(l.replace(/\r$/, ""));
      }
    } finally {
      closeSync(fd);
    }
    return true;
  }

  /** Does the file still start with the bytes read from it first? */
  #sameHead(fd: number): boolean {
    if (!this.#head) return true;
    const now = Buffer.alloc(this.#head.length);
    const n = readSync(fd, now, 0, now.length, 0);
    return n === now.length && now.equals(this.#head);
  }
}
