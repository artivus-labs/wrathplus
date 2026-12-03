// Module hygiene: the agent's modules that change how the built-ins or the stock game behave, found
// cheaply in their source, for the reviews of both example harnesses. A lesson becomes a module, and
// nothing retires a module: a wrapped stock function (AcceptQuest declining quests), a built-in
// overridden or turned off, a built-in fact replaced, a blacklist. Each is a rule in code. This lists
// them with how long each has stood and asks whether each still earns its keep. Perception only:
// nothing here edits, disables or judges a module.
//
// What counts, in a module's code (lexed as Lua: comments skipped, string contents not read as code):
// - a stock function replaced: `AcceptQuest = function`, `function AcceptQuest(`,
//   `_G["AcceptQuest"] = ...`, `hooksecurefunc("AcceptQuest", ...)` (CamelCase globals);
// - a built-in's function replaced (`Survive.fits = function`, `function Survive.fits()`) or the
//   built-in turned off
//   (`Revive.on = false`);
// - a built-in fact replaced: `Goals.fact("needs_repair", ...)` for a fact the built-ins define;
// - a blacklist-like table (`blacklist = {`, `banned_titles = {`...) or a module named like one.
// A module's age is its first `-- rule:` header line's `set:`, else its file's last change.

import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { rulesInModule } from "./rules.ts";

/** The built-in Lua tables (crates/wrathplus-agent/lua/wp). */
export const BUILT_INS = [
  "Goals", "Quests", "Combat", "Rotation", "Move", "Upkeep", "Professions", "Revive", "Avoid", "Survive",
  "Agent", "Notice", "Taxi", "Character",
] as const;

const BUILT_IN_SOURCES = fileURLToPath(new URL("../../../crates/wrathplus-agent/lua/wp/", import.meta.url));

/** The facts the built-ins define (their `G.fact("name"` calls and goals.lua's BUILT_IN_FACTS),
 *  read from the built-ins' sources; empty when they are not beside this checkout. */
export function builtInFacts(dir: string = BUILT_IN_SOURCES): Set<string> {
  const out = new Set<string>();
  try {
    for (const name of readdirSync(dir)) {
      if (!name.endsWith(".lua")) continue;
      const text = readFileSync(join(dir, name), "utf8");
      for (const m of text.matchAll(/\bG\.fact\(\s*"([a-z_]+)"/g)) out.add(m[1]!);
      const table = /local BUILT_IN_FACTS = \{([\s\S]*?)\n\}/.exec(text)?.[1] ?? "";
      for (const m of table.matchAll(/^\s*\{\s*"([a-z_]+)"/gm)) out.add(m[1]!);
    }
  } catch {
    // Not a checkout with the built-ins: no fact is known as built-in.
  }
  return out;
}

const BUILT = BUILT_INS.join("|");
// CamelCase globals: the stock API's style (an own global helper so named is listed too).
const CAMEL = "[A-Z][A-Za-z0-9]*[a-z][A-Za-z0-9]*";
const STOCK = new RegExp(`(?:^|[^.\\w])(?<!\\blocal\\s+)(?:_G\\.)?(${CAMEL})\\s*=\\s*function\\b`, "gm");
const STOCK_DEF = new RegExp(`(?<!\\blocal\\s+)\\bfunction\\s+(${CAMEL})\\s*\\(`, "g");
// String arguments are matched as `code` leaves them: always double-quoted.
const STOCK_G = /_G\[\s*"([A-Z]\w*)"\s*\]\s*=/g;
const HOOK = /\bhooksecurefunc\(\s*"(\w+)"/g;
const BUILT_FN = new RegExp(`(?:^|[^.\\w])(${BUILT})\\.(\\w+)\\s*=\\s*function\\b`, "g");
const BUILT_DEF = new RegExp(`\\bfunction\\s+(${BUILT})[.:](\\w+)\\s*\\(`, "g");
const BUILT_OFF = new RegExp(`(?:^|[^.\\w])(${BUILT})\\.on\\s*=\\s*false\\b`, "g");
const FACT = /\bGoals\.fact\(\s*"([a-z_]+)"/g;
const BLACKLIST_WORDS = "blacklist|blocklist|denylist|banned|noaccept|no_accept|nogo";
const BLACKLIST = new RegExp(`(?:^|[^.\\w])(?:\\w+\\.)?(\\w*(?:${BLACKLIST_WORDS})\\w*)\\s*=\\s*\\{`, "gi");
const BLACKLIST_NAME = new RegExp(`(?:^|\\.)\\w*(?:${BLACKLIST_WORDS}|exclude)\\w*$`, "i");

const LONG_OPEN = /\[(=*)\[/y;

/** Where a long bracket opened at `at` (`[[`, `[==[`) ends, past its close, and where its
 *  contents start and end; undefined when `at` opens none. Unclosed: to the end. */
function longBracket(source: string, at: number): { from: number; to: number; end: number } | undefined {
  LONG_OPEN.lastIndex = at;
  const open = LONG_OPEN.exec(source);
  if (!open) return undefined;
  const from = at + open[0].length;
  const close = source.indexOf(`]${open[1]}]`, from);
  return close < 0 ? { from, to: source.length, end: source.length } : { from, to: close, end: close + open[0].length };
}

/** A string literal as the patterns see it: an identifier's text is kept, as `"Name"` (the
 *  arguments of `_G["X"]`, `hooksecurefunc("X")`, `Goals.fact("x")`); anything else is `""`,
 *  so code quoted in a string is not read as code. */
const literal = (text: string): string => (/^\w+$/.test(text) ? `"${text}"` : '""');

/**
 * A module's code as the patterns read it, lexed as Lua: comments (`--` lines, `--[[ ]]` and
 * `--[==[ ]==]` blocks) dropped, keeping their newlines; string literals (quoted, with escapes,
 * and long brackets) reduced by `literal`.
 */
export function code(source: string): string {
  let out = "";
  let i = 0;
  const newlines = (text: string) => text.replace(/[^\n]/g, "");
  while (i < source.length) {
    const c = source[i]!;
    if (c === "-" && source[i + 1] === "-") {
      const block = longBracket(source, i + 2);
      if (block) {
        out += ` ${newlines(source.slice(i, block.end))}`;
        i = block.end;
      } else {
        const eol = source.indexOf("\n", i);
        i = eol < 0 ? source.length : eol;
      }
    } else if (c === '"' || c === "'") {
      let j = i + 1;
      let text = "";
      while (j < source.length && source[j] !== c && source[j] !== "\n") {
        if (source[j] === "\\") {
          text += source.slice(j, j + 2);
          j += 2;
        } else text += source[j++];
      }
      out += literal(text) + newlines(text);
      i = j + 1;
    } else if (c === "[" && longBracket(source, i)) {
      const s = longBracket(source, i)!;
      const text = source.slice(s.from, s.to);
      out += literal(text) + newlines(text);
      i = s.end;
    } else {
      out += c;
      i++;
    }
  }
  return out;
}

/** What a module overrides or keeps out, in a few words each, deduplicated, grouped by kind. */
export function overridesInSource(source: string, module: string, facts: Set<string> = new Set()): string[] {
  const text = code(source);
  const out = new Set<string>();
  const all = (re: RegExp, f: (m: RegExpExecArray) => string | undefined) => {
    for (const m of text.matchAll(re)) {
      const said = f(m as RegExpExecArray);
      if (said) out.add(said);
    }
  };
  const builtIn = new Set<string>(BUILT_INS);
  all(STOCK, (m) => (builtIn.has(m[1]!) ? undefined : `replaces global ${m[1]}`));
  all(STOCK_DEF, (m) => (builtIn.has(m[1]!) ? undefined : `replaces global ${m[1]}`));
  all(STOCK_G, (m) => `replaces global ${m[1]}`);
  all(HOOK, (m) => `hooks stock ${m[1]}`);
  all(BUILT_FN, (m) => `overrides ${m[1]}.${m[2]}`);
  all(BUILT_DEF, (m) => `overrides ${m[1]}.${m[2]}`);
  all(BUILT_OFF, (m) => `turns ${m[1]} off`);
  all(FACT, (m) => (facts.has(m[1]!) ? `replaces built-in fact ${m[1]}` : undefined));
  all(BLACKLIST, (m) => `keeps a blacklist (${m[1]})`);
  if (![...out].some((w) => w.startsWith("keeps a blacklist")) && BLACKLIST_NAME.test(module)) out.add("named as a blacklist");
  return [...out];
}

/** A module that overrides or keeps something out, as a review lists it. */
export interface Override {
  module: string;
  what: string[];
  /** Its first header rule, as written (`-- rule: ...`), when it has one. */
  rule?: string;
  /** When it was put in place: the rule's `set:`, else the file's last change (ms). */
  since: number;
  /** Whether `since` is the rule's `set:` (else the file's last change). */
  fromRule: boolean;
}

/** Every module under the client's modules folder that overrides or keeps something out. */
export function overridesInFolder(folder: string, facts: Set<string> = builtInFacts()): Override[] {
  if (!existsSync(folder)) return [];
  const out: Override[] = [];
  const walk = (dir: string) => {
    for (const entry of readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      const path = join(dir, entry.name);
      if (entry.isDirectory()) walk(path);
      else if (entry.name.endsWith(".lua")) {
        const module = relative(folder, path).replace(/\.lua$/, "").split(/[\\/]/).join(".");
        try {
          const source = readFileSync(path, "utf8");
          const what = overridesInSource(source, module, facts);
          if (!what.length) continue;
          const rule = rulesInModule(source, module)[0];
          const set = rule?.setAt;
          out.push({
            module,
            what,
            ...(rule ? { rule: rule.rule } : {}),
            since: set ?? statSync(path).mtimeMs,
            fromRule: set !== undefined,
          });
        } catch {
          // A file being written: next time.
        }
      }
    }
  };
  walk(folder);
  return out;
}

const age = (ms: number): string => {
  const h = Math.max(0, ms) / 3_600_000;
  return h < 48 ? `${h.toFixed(1)} h` : `${(h / 24).toFixed(1)} d`;
};

/** The heading over the overrides in a review. */
export const OVERRIDES_HEAD =
  "Your modules that override built-ins, wrap stock functions or keep blacklists (oldest first). Each is a rule in code: does it still earn its keep? Retire a lesson that has served its purpose; give each you keep a `-- rule:` header line with its why.";

/** One line per override, oldest first, at most `max` (then how many more). */
export function overrideLines(overrides: Override[], now: number, max = 15): string[] {
  const sorted = [...overrides].sort((a, b) => a.since - b.since);
  const lines = sorted.slice(0, max).map((o) => {
    const when = o.fromRule ? `in place ${age(now - o.since)} (rule set)` : `unchanged for ${age(now - o.since)}`;
    const rule = o.rule ? `rule: ${o.rule}` : "no rule line";
    return `${o.module}: ${o.what.join("; ")}; ${rule}; ${when}`;
  });
  if (sorted.length > max) lines.push(`… and ${sorted.length - max} more`);
  return lines;
}

/** Said at a stall when the quest log is empty. */
export const EMPTY_QUEST_LOG =
  "Your quest log is empty: quests are your main progress. Pick up quests at your level (Quests.pick_up() at a quest giver; Goals.zones() for where to level) before anything else.";

/** Strip Lua line and block comments while keeping string literals intact (for scanning require()). */
function stripComments(source: string): string {
  let out = "";
  let i = 0;
  while (i < source.length) {
    const c = source[i]!;
    if (c === "-" && source[i + 1] === "-") {
      const block = longBracket(source, i + 2);
      if (block) {
        out += " ";
        i = block.end;
      } else {
        const eol = source.indexOf("\n", i);
        i = eol < 0 ? source.length : eol;
      }
    } else if (c === '"' || c === "'") {
      out += c;
      i++;
      while (i < source.length && source[i] !== c && source[i] !== "\n") {
        if (source[i] === "\\") {
          out += source.slice(i, i + 2);
          i += 2;
        } else out += source[i++];
      }
      if (i < source.length) out += source[i++];
    } else {
      out += c;
      i++;
    }
  }
  return out;
}

/** A one-line inventory warning when the modules folder has grown large (>= `warnAt`) or contains
 *  modules not directly referenced in `autoexec.lua` (a lexical hint, not proof of transitive
 *  disuse). Undefined when tidy. */
export function moduleInventory(folder: string, warnAt = 8): string | undefined {
  if (!existsSync(folder)) return undefined;
  const modules: string[] = [];
  const walk = (dir: string) => {
    for (const entry of readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      const path = join(dir, entry.name);
      if (entry.isDirectory()) walk(path);
      else if (entry.name.endsWith(".lua")) {
        const mod = relative(folder, path).replace(/\.lua$/, "").split(/[\\/]/).join(".");
        if (mod !== "autoexec") modules.push(mod);
      }
    }
  };
  walk(folder);
  if (!modules.length) return undefined;
  const autoexecPath = join(folder, "autoexec.lua");
  const hasAutoexec = existsSync(autoexecPath);
  const active = new Set<string>();
  if (hasAutoexec) {
    const text = stripComments(readFileSync(autoexecPath, "utf8"));
    for (const m of text.matchAll(/["']([A-Za-z0-9_]+(?:\.[A-Za-z0-9_]+)*)["']/g)) active.add(m[1]!);
  }
  const unused = hasAutoexec ? modules.filter((m) => !active.has(m)) : [];
  if (modules.length < warnAt && !unused.length) return undefined;
  const parts = [`${modules.length} custom module${modules.length === 1 ? "" : "s"} on disk`];
  if (!hasAutoexec) {
    parts.push("no autoexec.lua");
  } else if (unused.length) {
    const shown = unused.slice(0, 6).join(", ");
    const more = unused.length > 6 ? `, … +${unused.length - 6} more` : "";
    parts.push(`${unused.length} not directly referenced in autoexec.lua (${shown}${more})`);
  }
  return `Module inventory: ${parts.join("; ")}. Check whether any are unused (some may be required by other modules), and prefer retiring or fixing existing modules over adding another.`;
}
