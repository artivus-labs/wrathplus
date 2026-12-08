// Five-minute UTC-aligned segment writer for one `wrath-session/1` stream (trace, events, calls):
// opens every segment with a `key` row, compresses closed segments with zstd, and scrubs secrets.

import { createHash, randomBytes } from "node:crypto";
import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { type ManifestSegment, scrubSecretsValue, SEGMENT_MS, type StreamName } from "./format.ts";

export interface SegmentWriterOptions {
  dir: string;
  stream: StreamName;
  /** Enforce non-decreasing timestamps within a segment (`trace`). */
  ordered?: boolean;
  /** Secrets redacted from every written JSONL line. */
  secrets?: readonly string[];
  /** Produce the opening `key` row for a newly opened segment at `ts`. */
  makeKey: (ts: number) => Record<string, unknown>;
}

const SEG_RE = /^(\d{13})(?:-(\d+))?\.jsonl(\.zst)?$/;

/** Five-minute UTC window start (`t0`) for an epoch millisecond timestamp. */
export function windowStart(ts: number): number {
  return Math.floor(ts / SEGMENT_MS) * SEGMENT_MS;
}

/** Pick an unused segment stem for window `t0` (`<t0>.jsonl`, else `<t0>-1.jsonl`, ...). */
function nextSegmentStem(streamDir: string, t0: number): string {
  const base = String(t0).padStart(13, "0");
  if (!existsSync(join(streamDir, `${base}.jsonl`)) && !existsSync(join(streamDir, `${base}.jsonl.zst`))) {
    return `${base}.jsonl`;
  }
  for (let n = 1; ; n++) {
    const stem = `${base}-${n}.jsonl`;
    if (!existsSync(join(streamDir, stem)) && !existsSync(join(streamDir, `${stem}.zst`))) return stem;
  }
}

/** Compress a closed plain `.jsonl` segment atomically to `.jsonl.zst` and unlink the plain file. */
function compressSegment(plainPath: string): string {
  const zstPath = `${plainPath}.zst`;
  const tmp = `${zstPath}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
  const compressed = Bun.zstdCompressSync(readFileSync(plainPath));
  writeFileSync(tmp, compressed, { mode: 0o600 });
  renameSync(tmp, zstPath);
  unlinkSync(plainPath);
  return zstPath;
}

export class SegmentWriter {
  readonly streamDir: string;
  readonly stream: StreamName;
  readonly #ordered: boolean;
  readonly #secrets: readonly string[];
  readonly #makeKey: (ts: number) => Record<string, unknown>;

  #t0: number | null = null;
  #stem: string | null = null;
  #lastTs = -Infinity;
  #closed = false;

  constructor(options: SegmentWriterOptions) {
    this.stream = options.stream;
    this.streamDir = join(options.dir, options.stream);
    this.#ordered = options.ordered ?? false;
    this.#secrets = options.secrets ?? [];
    this.#makeKey = options.makeKey;
    mkdirSync(this.streamDir, { recursive: true, mode: 0o700 });
  }

  /** Append one row, opening or rolling the 5-minute segment first when needed. */
  write(row: Record<string, unknown> & { ts: number }): void {
    if (this.#closed) return;
    const rawTs = Math.trunc(row.ts);
    const ts = this.#ordered && rawTs < this.#lastTs ? this.#lastTs : rawTs;
    const win = windowStart(ts);
    if (this.#t0 === null || win > this.#t0) {
      this.#roll(win, ts);
    }
    const finalRow = ts === row.ts ? row : { ...row, ts };
    this.#appendLine(finalRow);
    if (this.#ordered) this.#lastTs = ts;
  }

  /** Ensure at least one segment exists (used if a stream had no rows before close). */
  ensureOpen(ts: number): void {
    if (this.#closed || this.#t0 !== null) return;
    const t = Math.trunc(ts);
    this.#roll(windowStart(t), t);
  }

  /** Close and zstd-compress the active segment; returns manifest entries for every segment on disk. */
  close(): ManifestSegment[] {
    if (!this.#closed) {
      this.#closed = true;
      if (this.#stem !== null) {
        const plain = join(this.streamDir, this.#stem);
        if (existsSync(plain)) compressSegment(plain);
        this.#stem = null;
        this.#t0 = null;
      }
    }
    return this.manifestEntries();
  }

  /** All segment files currently in this stream directory, sorted in segment order. */
  manifestEntries(): ManifestSegment[] {
    if (!existsSync(this.streamDir)) return [];
    const files = readdirSync(this.streamDir)
      .filter((f) => SEG_RE.test(f))
      .sort((a, b) => {
        const ma = SEG_RE.exec(a)!;
        const mb = SEG_RE.exec(b)!;
        const tDiff = Number(ma[1]) - Number(mb[1]);
        if (tDiff !== 0) return tDiff;
        return Number(ma[2] ?? 0) - Number(mb[2] ?? 0);
      });
    return files.map((file) => {
      const full = join(this.streamDir, file);
      const bytes = statSync(full).size;
      const sha256 = createHash("sha256").update(readFileSync(full)).digest("hex");
      return { stream: this.stream, file, bytes, sha256 };
    });
  }

  #roll(win: number, ts: number): void {
    if (this.#stem !== null) {
      const prev = join(this.streamDir, this.#stem);
      if (existsSync(prev)) compressSegment(prev);
    }
    this.#t0 = win;
    this.#stem = nextSegmentStem(this.streamDir, win);
    const keyRow = this.#makeKey(ts);
    this.#appendLine(keyRow);
    if (this.#ordered && typeof keyRow.ts === "number") this.#lastTs = keyRow.ts;
  }

  #appendLine(row: Record<string, unknown>): void {
    if (this.#stem === null) throw new Error(`${this.stream}: no active segment`);
    const scrubbed = scrubSecretsValue(row, this.#secrets);
    const line = JSON.stringify(scrubbed);
    appendFileSync(join(this.streamDir, this.#stem), `${line}\n`, { mode: 0o600 });
  }
}
