// The file tools over the agent's Lua modules (docs/WRATH-MCP-PARITY.md, "Program surface"): a
// `.lua` path names a module, `grind/loop.lua` being `grind.loop`, read and written through the
// control port's `/files`. The path refusals, the limits and the edit's refusals are wrath-mcp's
// (mcp/src/workspace.ts at dbda5d27, MIT). A write or edit reloads a module that is loaded, as
// theirs reloads the program; a delete leaves a loaded module loaded. Mutations on one workspace
// run one at a time, from the first read to the reload (`LuaFiles.#serial`).

import { AgentError, type AgentClient } from "./client.ts";

/** The limits wrath-mcp holds workspace files to, held here to `.lua` modules too. */
export const FILE_MAX_CHARS = 32_000;
export const WORKSPACE_MAX_BYTES = 1_048_576;

const MODULE_PART = /^[A-Za-z0-9_]+$/;
const CONTROL_CHARS = /[\u0000-\u001f\u007f]/;

export type Resolved = { ok: true; rel: string; module: string } | { ok: false; error: string };

/** The `.lua` path of a module: `grind.loop` is `grind/loop.lua`. */
export function modulePath(module: string): string {
  return `${module.split(".").join("/")}.lua`;
}

/** The module a model-supplied path names, or why it names none. Refusals name the path as given. */
export function resolveLuaPath(path: string): Resolved {
  const shown = JSON.stringify(path);
  if (path.length === 0) return { ok: false, error: "path is empty; name a file such as autoexec.lua or grind/loop.lua" };
  if (CONTROL_CHARS.test(path)) return { ok: false, error: `path ${shown} contains a control character` };
  if (path.includes("\\")) return { ok: false, error: `path ${shown} uses \\; the separator is /` };
  if (path.startsWith("/") || path.startsWith("~") || /^[A-Za-z]:/.test(path)) {
    return { ok: false, error: `path ${shown} is absolute; paths are relative to your files, e.g. autoexec.lua or grind/loop.lua` };
  }
  const parts = path.split("/");
  if (parts.includes("..")) return { ok: false, error: `path ${shown} contains ..; paths stay inside your files` };
  if (path.endsWith("/")) return { ok: false, error: `path ${shown} names a directory, not a file` };
  const rel = parts.filter((p) => p !== "" && p !== ".").join("/");
  if (rel.length === 0) return { ok: false, error: `path ${shown} names your files' folder itself, not a file` };
  if (rel.endsWith(".ts")) {
    return { ok: false, error: `path ${shown} is a TypeScript file; this server holds only .lua modules (TypeScript comes with run_snippet's typescript language)` };
  }
  if (!rel.endsWith(".lua")) return { ok: false, error: `path ${shown} is not a .lua file; your files are Lua modules, e.g. grind/loop.lua` };
  const words = rel.slice(0, -".lua".length).split("/");
  if (!words.every((w) => MODULE_PART.test(w))) {
    return {
      ok: false,
      error: `path ${shown} names no module: each folder and the file's name are letters, digits and _ (grind/loop.lua is module grind.loop)`,
    };
  }
  return { ok: true, rel, module: words.join(".") };
}

type Port = Pick<AgentClient, "modules" | "readModule" | "saveModule" | "deleteModule" | "lua">;

export interface FileAnswer {
  ok: boolean;
  text: string;
}

const refused = (text: string): FileAnswer => ({ ok: false, text });

function lineRange(rel: string, text: string, offset = 1, limit?: number): FileAnswer {
  const lines = text.replace(/\n$/, "").split("\n");
  const total = text.length === 0 ? 0 : lines.length;
  if (offset > total) return refused(`${rel} has ${total} line${total === 1 ? "" : "s"}; offset ${offset} is past its end`);
  const last = limit === undefined ? total : Math.min(total, offset + limit - 1);
  return { ok: true, text: `${rel}, lines ${offset}-${last} of ${total}:\n${lines.slice(offset - 1, last).join("\n")}` };
}

/** The Lua chunk that reloads `module` if it is loaded, answering "reloaded", "not loaded",
 *  or ("reloaded_stop_error", error) when the previous instance's `stop()` threw. */
export function reloadLua(module: string): string {
  const name = JSON.stringify(module);
  return `if not (__wp_loaded and __wp_loaded[${name}] ~= nil) then return "not loaded" end local _, err = AgentReload(${name}) if err ~= nil then return "reloaded_stop_error", tostring(err) end return "reloaded"`;
}

/** The Lua chunk that stops and unloads `module` if it is loaded, answering "unloaded",
 *  "not loaded", or ("stop_error", error). */
export function unloadLua(module: string): string {
  const name = JSON.stringify(module);
  return `local unloaded, err = AgentUnload(${name}) if not unloaded then return "not loaded" end if err ~= nil then return "stop_error", tostring(err) end return "unloaded"`;
}

/** One queue per workspace (the port that reaches it): every mutation, from its read to its
 *  reload, runs alone, so neither a file's edit nor the files' total can race another. */
const QUEUES = new WeakMap<object, Promise<unknown>>();

export class LuaFiles {
  constructor(readonly port: Port) {}

  /** Every module's path, sorted. */
  async list(): Promise<string[]> {
    const listing = (await this.port.modules()) as { modules?: unknown };
    const names = Array.isArray(listing.modules) ? listing.modules.filter((m): m is string => typeof m === "string") : [];
    return names.map(modulePath).sort();
  }

  async #source(module: string): Promise<string | undefined> {
    try {
      return await this.port.readModule(module);
    } catch (error) {
      if (error instanceof AgentError && error.status === 404) return undefined;
      throw error;
    }
  }

  async #missing(rel: string): Promise<string> {
    const there = await this.list();
    return `no such file: ${rel}. ${there.length === 0 ? "You have no files yet." : `Files: ${there.join(", ")}.`}`;
  }

  async read(path: string, offset?: number, limit?: number): Promise<FileAnswer> {
    const r = resolveLuaPath(path);
    if (!r.ok) return refused(r.error);
    const text = await this.#source(r.module);
    if (text === undefined) return refused(await this.#missing(r.rel));
    return offset === undefined && limit === undefined ? { ok: true, text } : lineRange(r.rel, text, offset, limit);
  }

  /** Run `mutation` after every earlier one on this workspace; a failure frees the queue. */
  #serial(mutation: () => Promise<FileAnswer>): Promise<FileAnswer> {
    const run = (QUEUES.get(this.port) ?? Promise.resolve()).then(mutation);
    QUEUES.set(this.port, run.catch(() => undefined));
    return run;
  }

  write(path: string, content: string): Promise<FileAnswer> {
    return this.#serial(() => this.#write(path, content));
  }

  edit(path: string, old: string, replacement: string, replaceAll: boolean): Promise<FileAnswer> {
    return this.#serial(() => this.#edit(path, old, replacement, replaceAll));
  }

  delete(path: string): Promise<FileAnswer> {
    return this.#serial(() => this.#delete(path));
  }

  async #write(path: string, content: string): Promise<FileAnswer> {
    const r = resolveLuaPath(path);
    if (!r.ok) return refused(r.error);
    const before = await this.#source(r.module);
    return this.#commit(r, content, `${before === undefined ? "created" : "wrote"} ${r.rel}`);
  }

  async #edit(path: string, old: string, replacement: string, replaceAll: boolean): Promise<FileAnswer> {
    const r = resolveLuaPath(path);
    if (!r.ok) return refused(r.error);
    const current = await this.#source(r.module);
    if (current === undefined) return refused(`${r.rel} does not exist; create it with write_file`);
    if (old.length === 0) return refused("old was empty, so there is nothing to match; to replace a whole file use write_file");
    if (old === replacement) return refused("old and new are the same text, so this edit would change nothing");
    const at: number[] = [];
    for (let i = current.indexOf(old); i !== -1; i = current.indexOf(old, i + old.length)) at.push(i);
    if (at.length === 0) {
      return refused(`old was not found in ${r.rel}; copy the text exactly, whitespace included (read_file shows the file as it is now)`);
    }
    if (at.length > 1 && !replaceAll) {
      const lines = at.map((i) => current.slice(0, i).split("\n").length);
      return refused(`old matches ${at.length} places in ${r.rel}, at lines ${lines.join(", ")}; include more surrounding text or set replaceAll`);
    }
    const first = at[0]!;
    const next = replaceAll
      ? current.split(old).join(replacement)
      : current.slice(0, first) + replacement + current.slice(first + old.length);
    const n = replaceAll ? at.length : 1;
    return this.#commit(r, next, `edited ${r.rel} (${n} replacement${n === 1 ? "" : "s"})`);
  }

  async #delete(path: string): Promise<FileAnswer> {
    const r = resolveLuaPath(path);
    if (!r.ok) return refused(r.error);
    try {
      await this.port.deleteModule(r.module);
    } catch (error) {
      if (error instanceof AgentError && error.status === 404) return refused(await this.#missing(r.rel));
      throw error;
    }
    try {
      const answer = (await this.port.lua(unloadLua(r.module))) as {
        ok?: boolean;
        values?: unknown[];
        error?: string;
      };
      if (answer?.ok === false) {
        return {
          ok: true,
          text: `deleted ${r.rel}, but unloading ${r.module} failed (${answer.error ?? "unknown error"}); if it was loaded, callbacks or frames it registered may still be running`,
        };
      }
      const status = answer?.values?.[0];
      if (status === "unloaded") {
        return { ok: true, text: `deleted ${r.rel}; ${r.module} was stopped and unloaded` };
      }
      if (status === "stop_error") {
        const reason = typeof answer?.values?.[1] === "string" ? answer.values[1] : "unknown error";
        return {
          ok: true,
          text: `deleted ${r.rel}; ${r.module} was unloaded, but stop() failed (${reason}) — callbacks or frames it registered may still be running`,
        };
      }
      if (status === "not loaded") {
        return { ok: true, text: `deleted ${r.rel}` };
      }
      return {
        ok: true,
        text: `deleted ${r.rel}, but unload status for ${r.module} was unexpected (${JSON.stringify(status ?? null)}); if it was loaded, callbacks or frames it registered may still be running`,
      };
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      return {
        ok: true,
        text: `deleted ${r.rel}, but could not unload ${r.module} (${reason}); if it was loaded, callbacks or frames it registered may still be running`,
      };
    }
  }

  /** The limits, the write, then the reload of a loaded module. */
  async #commit(r: { rel: string; module: string }, content: string, head: string): Promise<FileAnswer> {
    if (content.length > FILE_MAX_CHARS) {
      return refused(`${r.rel} would be ${content.length} chars, over the ${FILE_MAX_CHARS}-char limit of a file. Nothing was written.`);
    }
    let total = Buffer.byteLength(content, "utf8");
    for (const other of await this.list()) {
      if (other === r.rel) continue;
      const module = resolveLuaPath(other);
      if (module.ok) total += Buffer.byteLength((await this.#source(module.module)) ?? "", "utf8");
    }
    if (total > WORKSPACE_MAX_BYTES) {
      return refused(`your files would total ${total} bytes, over their ${WORKSPACE_MAX_BYTES}-byte limit. Nothing was written.`);
    }
    await this.port.saveModule(r.module, content);
    const done = `${head} (${content.length} chars)`;
    const answer = (await this.port.lua(reloadLua(r.module))) as { ok?: boolean; values?: unknown[]; error?: string };
    if (answer?.ok === false) {
      return refused(`${done}, but reloading ${r.module} failed, so it is not loaded now: ${answer.error ?? "unknown error"}`);
    }
    if (answer?.values?.[0] === "reloaded_stop_error") {
      const reason = typeof answer.values[1] === "string" ? answer.values[1] : "unknown error";
      return {
        ok: true,
        text: `${done}; ${r.module} was reloaded, but the previous instance's stop() failed (${reason}) — callbacks or frames it registered may still be running`,
      };
    }
    return answer?.values?.[0] === "reloaded"
      ? { ok: true, text: `${done}; ${r.module} was loaded and is reloaded` }
      : { ok: true, text: `${done}; ${r.module} is not loaded: require("${r.module}") loads it` };
  }
}
