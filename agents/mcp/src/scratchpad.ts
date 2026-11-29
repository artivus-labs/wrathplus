// The scratchpad: one markdown file in the server's state folder, shared by everything this server
// serves (wrath-mcp keeps one per client, not one per character). Its cap, refusals and texts are
// wrath-mcp's (mcp/src/scratchpad.ts and mcp/src/tools.ts at dbda5d27, MIT): the cap refuses and
// never cuts, and an edit refuses an absent or ambiguous `old` rather than guess. One sentence
// differs (NOT_FOUND): their harness shows the pad in every turn, and ours has read_scratchpad.

import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

/** Hard cap. A scratchpad is notes, not a database. */
export const SCRATCHPAD_MAX_CHARS = 32_000;

/** The refusal of a write that would leave the pad over the cap (`op` names the tool). */
export function overCapText(op: string, chars: number): string {
  return (
    `${op} refused: the scratchpad would be ${chars} chars, over its ${SCRATCHPAD_MAX_CHARS}-char cap. ` +
    `Nothing was saved. Condense the scratchpad, then try again.`
  );
}

const NOT_FOUND =
  // Theirs ends "The scratchpad as last written is in this turn's context.": their harness puts it
  // there, and nothing puts it in ours, so ours names read_scratchpad, our extra.
  "edit_scratchpad: old was not found in the scratchpad; copy the text exactly, whitespace included. read_scratchpad shows the scratchpad as it is now.";

/** Why an edit was refused, in wrath-mcp's words. */
export const EDIT_REFUSALS: Record<"empty_old" | "identical" | "not_found" | "ambiguous", (matches: number) => string> = {
  empty_old: () =>
    "edit_scratchpad: old was empty. There is nothing to match — use write_scratchpad to start a pad, then edit it.",
  identical: () => "edit_scratchpad: old and new are the same text, so this edit would change nothing.",
  not_found: () => NOT_FOUND,
  ambiguous: (matches) => `edit_scratchpad: old matches ${matches} places; include more surrounding text or set replaceAll.`,
};

type Refusal = { ok: false; reason: "over_cap"; chars: number };

export class Scratchpad {
  constructor(readonly path: string) {
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  }

  read(): string {
    return existsSync(this.path) ? readFileSync(this.path, "utf8") : "";
  }

  /** Replace the whole pad, or refuse when the result is over the cap and larger than now (a pad
   *  already over the cap can always be condensed). */
  write(content: string): { ok: true; chars: number } | Refusal {
    if (content.length > SCRATCHPAD_MAX_CHARS && content.length > this.read().length) {
      return { ok: false, reason: "over_cap", chars: content.length };
    }
    writeFileSync(this.path, content, { encoding: "utf8", mode: 0o600 });
    return { ok: true, chars: content.length };
  }

  /** Replace one exact substring (every one with `replaceAll`). Plain string operations: `old`
   *  and `new` are model text. */
  edit(
    old: string,
    replacement: string,
    replaceAll = false,
  ):
    | { ok: true; chars: number; lines: number; replaced: number }
    | { ok: false; reason: "empty_old" | "identical" | "not_found" | "ambiguous"; matches: number }
    | Refusal {
    if (old.length === 0) return { ok: false, reason: "empty_old", matches: 0 };
    if (old === replacement) return { ok: false, reason: "identical", matches: 0 };
    const current = this.read();
    const matches = current.split(old).length - 1;
    if (matches === 0) return { ok: false, reason: "not_found", matches: 0 };
    if (matches > 1 && !replaceAll) return { ok: false, reason: "ambiguous", matches };
    const at = current.indexOf(old);
    const next = replaceAll
      ? current.split(old).join(replacement)
      : current.slice(0, at) + replacement + current.slice(at + old.length);
    const res = this.write(next);
    if (!res.ok) return res;
    return {
      ok: true,
      chars: res.chars,
      lines: res.chars === 0 ? 0 : next.replace(/\n$/, "").split("\n").length,
      replaced: replaceAll ? matches : 1,
    };
  }
}
