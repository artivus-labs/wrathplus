// The shared scorecard's samples (agents/mcp/src/scorecard.ts), read for a session's XP per hour,
// deaths and quests handed in, scored the way the scorecard and the judge score them. The judge
// folder holds one samples file per character; the one written last is the character playing.

import { latestSamplesFile } from "../../mcp/src/rules.ts";
import { type Sample, score } from "../../mcp/src/scorecard.ts";
import { Tail } from "./tail.ts";

/** A gap longer than this between samples is time away, not play (the rules' cost lines agree). */
export const MAX_GAP_MS = 90_000;
/** Samples kept: about a week at the sampler's 30 s. */
export const KEEP_SAMPLES = 20_000;

export interface SessionScore { xpPerHour: number | null; deaths: number; quests: number; hours: number }

export class JudgeSamples {
  #file: string | undefined;
  #tail: Tail | undefined;
  #samples: Sample[] = [];
  #cache: { key: string; value: SessionScore } | undefined;

  constructor(readonly judgeDir: string, readonly keep = KEEP_SAMPLES) {}

  get samples(): readonly Sample[] {
    return this.#samples;
  }

  poll(): void {
    const file = latestSamplesFile(this.judgeDir);
    if (file !== this.#file) {
      this.#file = file;
      this.#tail = file ? new Tail(file) : undefined;
      this.#samples = [];
    }
    this.#tail?.read(
      (line) => {
        try {
          const s = JSON.parse(line) as Sample;
          if (typeof s.at === "number") this.#samples.push(s);
        } catch {
          // A line being written.
        }
        if (this.#samples.length > this.keep * 1.25) this.#samples = this.#samples.slice(-this.keep);
      },
      () => { this.#samples = []; },
    );
  }

  /** The score since `from` (ms), or null with no samples in it. */
  since(from: number): SessionScore | null {
    const last = this.#samples.at(-1);
    if (!last || last.at < from) return null;
    const key = `${from}:${this.#samples.length}:${last.at}`;
    if (this.#cache?.key === key) return this.#cache.value;
    let i = this.#samples.length;
    while (i > 0 && this.#samples[i - 1]!.at >= from) i--;
    const w = score(this.#samples.slice(i), [], { maxGapMs: MAX_GAP_MS });
    const value = { xpPerHour: w.rates.xp_per_hour, deaths: w.deaths, quests: w.quests_done, hours: w.hours };
    this.#cache = { key, value };
    return value;
  }
}
