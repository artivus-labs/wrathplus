// The MCP tools an agent plays through, under wrath-mcp's names (docs/WRATH-MCP-PARITY.md, PR 1):
// run_snippet (Lua), state_summary, the scratchpad and the file tools over Lua modules, then our
// extras: events, client status, screenshots and the world point at a pixel, the Lua search, and
// the judge's tools.

import { join } from "node:path";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import type { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { z } from "zod";
import { AgentError, type AgentClient } from "./client.ts";
import { type Contract, contractNote } from "./contract.ts";
import { LuaFiles, resolveLuaPath, type FileAnswer, FILE_MAX_CHARS, WORKSPACE_MAX_BYTES } from "./files.ts";
import { type EarlyKeep, type Judge, trials } from "./judge.ts";
import { stateDir } from "./monitor.ts";
import { characterKey, type SampleStore, type Sampler, scorecard } from "./scorecard.ts";
import { EDIT_REFUSALS, overCapText, Scratchpad } from "./scratchpad.ts";
import type { SessionWriter } from "./session/writer.ts";
import { STATE_SUMMARY_DESCRIPTION, stateSummary } from "./summary.ts";
import { booleanish, declared, textResult, type ToolCallObserver, type ToolSpec, toolServer } from "./toolset.ts";

/** The agent helpers an outside agent needs, and which of them finish in the background. Every
 *  claim here is checked against crates/wrathplus-agent (src/world.rs, src/nav.rs, lua/wp/*.lua);
 *  keep it under 1500 characters. */
export const HELPERS = `Helpers (guids: "0x..." strings). Walks and fights return at once, ending as an AGENT_* event (read_events names=["AGENT_"]).
- AgentNearby([yards]), nearest first: {guid, name, kind, distance, x, y, z, level, health, dead, reaction, creature_type, quest, npc, lootable}. AgentPosition(): {x, y, z, map}. AgentTarget(guid).
- AgentMoveTo(x, y[, z] | guid): walks a navmesh route; returns the route, {pending = true} while the realm routes it, or nil, why. AgentWalk(): {status = idle|routing|walking|arrived|stopped|failed|stuck, note, cinematic}, ending as AGENT_WALK_DONE(status). AgentStop(). A later walk or fight replaces it.
- AgentInteract(guid): talk to, loot, use or attack it; walks there. A vendor's window opens a moment later; Upkeep may sell junk.
- Combat.engage(guid): true if in sight; chases, fights, loots: AGENT_COMBAT_DONE(guid, killed|lost|stopped|died|fled|no_progress[, why]). Combat.engaged(guid): over, won, outcome. Combat.stop().
- Quests.pick_up(), Quests.hand_in(): visit givers within 30 yd: AGENT_QUESTS_DONE(kind asked, picked, handed), one per call. Quests.list().
- Move.to(unit | x, y[, z]): AGENT_MOVE_DONE(target, arrived|lost|failed). Move.follow(unit), Move.free().
- Goals.on = true levels alone. Goals.list(), Goals.facts(), Goals.state; Goals.push{name, why, priority, want}; Goals.hold{reason, seconds} pauses it. Agent.activity(): {name, seconds}, nil between actions.
- StopCinematic() skips a cinematic (client_status); a new character starts in one.`;

/** run_snippet's words for the assists contract mode turns off (`contract.ts`): where services
 *  are, from the realm, and the route preview. */
const REALM_ASSISTS = `AgentServices([kinds[, radius]]) (where services are on your map, from the realm: {pending = true} first, then after AGENT_SERVICES_READY the places with their distance, nearest first, a game-event spawn marked event = true with event_active saying whether its event has it out, an auctioneer with house = "alliance", "horde" or "neutral", mailboxes too (kinds "auctioneer", "mailbox"), and portals (kind "portal": area triggers that teleport, such as the Deeprun Tram and instance doors, never in AgentNearby; name the destination, radius or box, to_map/to_x/to_y/to_z, level, needs; walk in with AgentMoveTo(x, y, z) to use one); 2000 yd and 20 places by default; the answer is reused for 120 s within 100 yd), AgentPath (a route preview; {pending = true} first when the realm routes, then the route after AGENT_PATH_READY(ok, complete or why, x, y[, z]), which names the target asked for; once you have moved on the answer comes back with stale = true and from while a fresh one is asked; AgentNavSource() says "local", "realm" or "none"), `;

const RUN_SNIPPET_DESCRIPTION = `Run Lua in the WrathPlus game client's UI VM (the WoW 3.3.5a addon API) to read game state and act.
language is "lua", the only one for now. It is the stock World of Warcraft 3.3.5a (build 12340) API as an addon sees it: read (UnitName("player"), UnitHealth("target"), GetQuestLogTitle(i), GetContainerItemInfo(bag, slot), ...) and act (CastSpellByName, UseContainerItem, SendChatMessage, ...). Movement verbs work from here (MoveForwardStart/MoveForwardStop, TurnLeftStart/TurnLeftStop, JumpOrAscendStart, ...): start one, stop it in a later call.
A bare expression (\`UnitLevel("player")\`) returns its values; otherwise use \`return a, b\`. The result is text: \`ok (Nms)\` or \`error (Nms)\`, then \`=> \` and the values as JSON (comma-separated), the Lua error, and what print()ed under \`--- console ---\`.
A chunk runs to completion inside one game frame: never loop waiting for the world to change. Return, then call again or wait with read_events.
${HELPERS}
Search before writing a helper or deciding something can't be done: search_lua finds what exists (built-ins, your modules, the stock API with its docs, the stock UI's code) and read_lua_doc reads one.
For code that runs by itself every frame, write a file (write_file grind/loop.lua is module grind.loop) and require("grind.loop") it; a write reloads a module that is loaded, and autoexec.lua runs on entering the world. Frames work as in addons: CreateFrame("Frame"):SetScript("OnUpdate", fn) ticks, :RegisterEvent(...) reacts.
Also: AgentPoint(u, v[, frame]) (what is at a pixel of a screenshot: {x, y, z, hit, distance, bearing, turn}, or nil, why and the bearing; see world_point), AgentFindNpc(service[, yards]) (the nearest "repair", "vendor", "classtrainer", "innkeeper"... in sight), Taxi.known() (your flight paths on this map) and Move.travel(x, y[, z]) (Move.to that flies a long trip when that beats the walk: AGENT_FLIGHT_DONE(ok, why)), ${REALM_ASSISTS}Rotation.list (what Combat casts), Agent.intent(name, {when, run}) and Agent.decide(name, {question, options, on}) for a fast decision loop when one runs, Agent.ask(question, context, on[, {timeout, default}]) to hand a messy moment (someone talking, an odd mechanic, a hard choice) to you, the planner: it signals AGENT_ASK(id, question, context, digest of recent events), so wait on AGENT_ASK with read_events and answer with Agent.answer(id, value), which calls on(value); Agent.open_asks() lists the unanswered ones, require("wp.engine") (a Playerbots-style decision engine) and require("wp.values") (health, power, auras, cooldowns, range, threat, bags).`;

/** run_snippet's description: in contract mode without the assists that are off, and saying so. */
export function runSnippetDescription(contract?: Contract): string {
  return contract ? RUN_SNIPPET_DESCRIPTION.replace(REALM_ASSISTS, "") + contractNote(contract) : RUN_SNIPPET_DESCRIPTION;
}

const SEARCH_LUA_DESCRIPTION = `Search the Lua you can call before writing your own or deciding it can't be done.
builtin: the built-in modules' functions (Quests.pick_up, Goals.push, wp.values.health...) and the Agent* functions, each with its signature, doc and file:line. own: your modules (your .lua files), the lines that match. api: the global functions in the game's Lua (the stock 3.3.5a addon API and anything defined since); a stock function WrathPlus binds carries the note above its binding (what it returns, from the 3.3.5a client) and where it is bound, and matches on that note too. framexml: lines of the stock interface's own Lua and XML, read from your install (FrameXML and the Blizzard_* addons), each with its file:line and the lines around it: how the stock UI calls the API.
Case-insensitive; names that match come first, then docs, then source lines; framexml hits last. All four kinds by default. Read one in full with read_lua_doc.`;

const READ_LUA_DOC_DESCRIPTION = `Read one Lua function or module in full.
For a built-in, its signature, doc and source; for one of your modules, its source; for a stock API function WrathPlus binds, the note above its binding (its returns), where it is bound and the binding's Rust source (a binding with no note says so). From the stock UI: a function it defines (QuestLog_Update: its source), a file (QuestLogFrame.lua: its functions with their lines) or a line (QuestLogFrame.lua:195: the lines around it).
Give the name search_lua returned (Quests.pick_up, AgentMoveTo, grind.loop, GetQuestLogTitle); a bare function name works when only one function has it. Nothing by that name: an error with the nearest names.`;

const TAKE_SCREENSHOT_DESCRIPTION = `Capture the next rendered frame of the WrathPlus game client as a PNG image. scale (0-1, default 0.5) shrinks it; use 1 for full resolution when reading small text.
With it comes the frame as JSON: {frame, width, height, camera {x, y, z, yaw, pitch, fov_v, fov_h}, player {x, y, z, facing, map}}, world coordinates, angles in radians as AgentPosition().facing counts them (0 north, counter-clockwise). Pass frame to world_point (or AgentPoint in run_snippet) to turn a pixel of this image into a world point.`;

const WORLD_POINT_DESCRIPTION = `Find the world point at a pixel of a screenshot, to walk to what you see.
u, v are pixels of that screenshot's image as you received it (from its top-left corner); frame is the number take_screenshot reported (the newest without it). The camera ray of that frame meets the world: {x, y, z, hit, distance, range, bearing, turn, pitch, frame}. hit is terrain, wmo (a building), doodad (a tree, a fence, a rock) or other; distance is yards from you, range from the camera; bearing is the direction from you as AgentPosition().facing counts it, turn how far to turn from your facing (radians, positive left). Units and water surfaces are not met. Nothing met (sky, beyond the loaded world): {why, bearing, turn, pitch}. Then AgentMoveTo(x, y, z) in run_snippet, and look again.`;

const READ_EVENTS_DESCRIPTION = `Read game UI events after cursor \`since\` (omit it to start from now), optionally filtered by name.
They are the events addons receive (PLAYER_TARGET_CHANGED, CHAT_MSG_SAY, UNIT_HEALTH, COMBAT_LOG_EVENT_UNFILTERED, ...) plus the agent's own AGENT_* signals. Returns JSON {events:[{seq, time, event, args}], next, missed}: pass \`next\` as \`since\` on the following call.
Without \`since\` the read starts from now: nothing already logged comes back, only \`next\` to carry on from. since=0 reads the whole retained buffer (up to 10000 events, mostly other units' COMBAT_LOG_EVENT and UNIT_* noise: filter it).
names keeps only these events and exclude drops them: whole names ("PLAYER_DEAD"), or prefixes when they end in "_" or "*" (["AGENT_", "CHAT_MSG_", "QUEST_", "UI_ERROR_MESSAGE"]).
limit caps how many come back (default 100, oldest first); when it cuts a read short, \`next\` carries on after the last one returned. \`missed\` counts events that dropped out of the retained window before you read them.`;

/** The longest wait the tool passes on: under the 30 s at which hosts time a tool call out. */
export const MAX_WAIT_MS = 25_000;

const READ_EVENTS_WAIT = `\nwait_ms long-polls until an event arrives (with names or exclude: one that matches), for at most ${MAX_WAIT_MS} ms; a longer wait is cut to that, because hosts time a tool call out at about 30 s. No event in time is an empty read: call again with \`next\`. To wait for the end of something you start (a walk, a fight), read \`next\` first, start it, then wait with since=next and names=["AGENT_"]: an event that fires before a from-now read begins is not in it.`;

const CLIENT_STATUS_DESCRIPTION = `Report the WrathPlus client's state: {state, in_world, ui_ready, cinematic, time, player, nav}.
state is the client phase (Login, CharSelect, InWorld, ...). ui_ready means its Lua answers, and out of the world that the login and character-select API (GetNumCharacters, CreateCharacter, EnterWorld...) is installed, so wait for it before calling those. At character select go by name: Character.list(), Character.create{ name = "Name", race = "Dwarf", class = "Paladin", sex = "male" } (names or ChrRaces/ChrClasses ids, never list positions; true or nil, why; the new character then appears in Character.list()) and Character.enter("Name"), not the raw SetSelectedRace/SetSelectedClass/SelectCharacter, which take list positions.
player is null out of the world, and for about a second after entering it, until the character's own record has arrived: wait for in_world with a player before acting. Then it summarises name, level, class, race, health, power, dead, combat, zone, subzone, map position and target.
cinematic is true while a cinematic holds the client (a new character's intro fly-by): nothing is near (AgentNearby) and walking is refused until it ends by itself or StopCinematic() (run_snippet) skips it.
nav says where walking routes (AgentMoveTo, AgentPath) come from: source "local" (the client's own mmaps), "realm" (asked of the realm over the game connection: a walk is "routing" until its route arrives) or "none" (no walking routes: detail says how to get them).
contract is null, or the observation contract the client keeps to (--agent-contract): {name, off: [{assist, why}]}, the assists it turns off and why; each answers nil, "off in contract mode (<name>): <why>".`;

const LIST_FILES_DESCRIPTION = `List your Lua files: one path per line, grind/loop.lua being module grind.loop.
They persist across reloads and restarts of the client. Read one with read_file; write_file, edit_file and delete_file change them.`;

const READ_FILE_DESCRIPTION =
  "Return one of your Lua files, its text exactly as stored. The path is relative to your files and ends in .lua: autoexec.lua, or grind/loop.lua for module grind.loop. " +
  "offset and limit, both optional, return part of it instead: limit lines from line offset (counted from 1), under one line saying which lines of how many they are.";

const WRITE_FILE_DESCRIPTION =
  "Create one of your Lua files, or replace a file's whole content. Paths are relative to your files and end in .lua (grind/loop.lua is module grind.loop, for require(\"grind.loop\")); folders are created as needed, and .. or an absolute path is refused. " +
  `Each file holds at most ${FILE_MAX_CHARS} characters and your files at most ${WORKSPACE_MAX_BYTES} bytes: a write past a limit is refused and nothing is written. ` +
  "A write to a module that is loaded reloads it at once, and the result says so (or why the reload failed); one that is not loaded waits for require. autoexec.lua runs whenever the client enters the world.";

const WRITE_FILE_JUDGED = " To have a change judged against the current version before it is kept, use propose_file instead.";

const EDIT_FILE_DESCRIPTION =
  "Replace exact text in one of your Lua files: `old` with `new`. `old` must match the file exactly, whitespace included, and appear exactly once unless replaceAll is set; a miss or a second match is refused and nothing changes. " +
  "An empty `new` deletes the text. Held to write_file's limits, and it reloads a loaded module as write_file does.";

const DELETE_FILE_DESCRIPTION =
  "Delete one of your Lua files; one that does not exist is refused. If the module is loaded, its stop() is called and it is unloaded.";

const WRITE_SCRATCHPAD_DESCRIPTION =
  "Replace the entire scratchpad with new markdown. Keep it current: plan, progress, durable facts. It survives restarts; conversation history does not.";

// Ours: wrath-mcp's harness shows the pad in every turn's context, and nothing shows it in ours.
const READ_SCRATCHPAD_DESCRIPTION =
  "Return the scratchpad as it is now, the markdown write_scratchpad and edit_scratchpad keep. " +
  "Read it when a session starts and before an edit whose text you do not have in front of you.";

const EDIT_SCRATCHPAD_DESCRIPTION =
  "Change part of the scratchpad in place: replace the exact text `old` with `new`. " +
  "Use this for ordinary upkeep — striking a done item, correcting a coordinate, adding a line under a heading — " +
  "and write_scratchpad only to start the pad or rewrite it wholesale. " +
  "`old` must match the pad byte for byte, whitespace included, and must appear exactly once unless replaceAll is set.";

export interface ToolOptions {
  /** Offer read_events' wait_ms long-poll (default true). A host that wakes its agent on events
   *  itself turns it off, so the agent ends its turn instead of sleeping inside one. */
  longPoll?: boolean;
  /** The scorecard and the judge: with them, character_scorecard, propose_file, end_trial and judge_ledger. */
  judging?: () => Judging | string;
  /** The server's state folder (the scratchpad): WRATHPLUS_MCP_STATE_DIR, else `mcp` beside the
   *  client's modules folder. */
  stateDir?: string;
  /** Optional `wrath-session/1` writer recording every MCP tool call and result. */
  session?: SessionWriter;
}

export interface Judging {
  judge: Judge;
  store: SampleStore;
  sampler: Sampler;
  /** A gap between samples longer than this is not counted (ms). */
  maxGapMs: number;
  now?: () => number;
}

const SCORECARD_DESCRIPTION = `Your character's scorecard: many goals at once, sampled from the client and kept on disk.
It samples about every 30 s while you are in the world.
current: level, xp, money (copper), gear (average equipped item level), professions (rank, max), spells known, zone, zones and subzones visited, quests done (handed in) and accepted, deaths.
needs: targets that rise with level, each a gap (0 = met): every known profession's skill near five a level, average item level near your level, a gold reserve. Falling behind on them is a regression the judge and your reviews see.
trends: the last 15, 60 and 240 minutes and all of it, as counts and rates per hour: xp, gold, quests, exploration (new zones and subzones), profession skill-ups, deaths, idle share (sampled: alive, out of combat, still, not casting and full), needs gap per hour; breaks lists restarts and gaps.`;

const PROPOSE_DESCRIPTION = `Propose a change to one of your Lua files, to be judged before it is kept.
Give the file's path and whole new content, as write_file takes them, and the claim it should bear out ("pulls two mobs at a time: more xp/h"). The candidate is kept as a new version but not loaded. A deterministic judge then trials it against the module as it stands (the champion) in alternating windows of play (by default 12 minutes each, 3 pairs), loading one or the other between windows, and scores each window on the scorecard's objectives. The candidate is promoted only if it improves at least one objective and regresses none beyond that objective's tolerance; otherwise the champion is put back. Deaths/h is reported but does not decide, since a death already costs every rate the time it takes. Read the outcome with judge_ledger.
A hand write_file or edit_file of the same file mid-trial stops the trial; to stop one on purpose (a stall outranks an unfinished trial), use end_trial. A loaded module that returns a table with a stop() function has it called before each swap; make the module safe to reload.`;

const END_TRIAL_DESCRIPTION = `End a judge's trial early, by your own call, and say why.
Measurement serves progress: when the character is stalled, waiting out a trial is a choice, not a duty. A running trial keeps what you name loaded, and that becomes the champion: keep "candidate" (the change under trial), "champion" (the version before it), or "as_is" (the client's copy as it stands, e.g. after your own edit). A queued trial is withdrawn. The ledger records it as "ended early by the agent: <reason>", with the numbers so far.`;

const LEDGER_DESCRIPTION = `The judge's ledger: every module change proposed, how its trial went and the verdict.
For each: the claim, the trial windows (arm, start, end, void and why, rates), and the verdict with each objective's champion and candidate values, the mean difference, the tolerance and the effect size (t, d), and the reasons. Also the trial running now and the queue.`;

function json(value: unknown, isError = false): CallToolResult {
  return textResult(JSON.stringify(value, null, 2), isError);
}

function failure(error: unknown): CallToolResult {
  if (error instanceof AgentError && error.details !== undefined) {
    return json({ message: error.message, status: error.status, details: error.details }, true);
  }
  const message = error instanceof AgentError || error instanceof Error ? error.message : String(error);
  return textResult(message, true);
}

async function guarded(run: () => Promise<CallToolResult>): Promise<CallToolResult> {
  try {
    return await run();
  } catch (error) {
    return failure(error);
  }
}

const fileResult = (a: FileAnswer): CallToolResult => textResult(a.text, !a.ok);

/** A /lua answer in wrath-mcp's snippet layout: verdict and time, `=> values`, the error, then
 *  what was printed under `--- console ---`. */
export function snippetText(answer: unknown, ms: number): { text: string; ok: boolean } {
  const a = (answer ?? {}) as { ok?: unknown; values?: unknown; error?: unknown; output?: unknown };
  const ok = a.ok !== false;
  const lines = [`${ok ? "ok" : "error"} (${Math.round(ms)}ms)`];
  if (Array.isArray(a.values) && a.values.length > 0) lines.push(`=> ${a.values.map((v) => JSON.stringify(v) ?? "nil").join(", ")}`);
  if (typeof a.error === "string") lines.push(a.error);
  if (Array.isArray(a.output) && a.output.length > 0) {
    lines.push("--- console ---");
    for (const line of a.output) lines.push(`[log] ${typeof line === "string" ? line : JSON.stringify(line)}`);
  }
  return { text: lines.join("\n"), ok };
}

const PATH_ALIASES = { file: "path", file_path: "path", filePath: "path" } as const;
const EDIT_ALIASES = {
  old_string: "old",
  oldString: "old",
  old_text: "old",
  search: "old",
  new_string: "new",
  newString: "new",
  new_text: "new",
  replace: "new",
  replace_all: "replaceAll",
  replaceall: "replaceAll",
} as const;

const strictObject = (properties: Record<string, unknown>, required: string[] = []) => ({
  type: "object" as const,
  properties,
  ...(required.length ? { required } : {}),
  additionalProperties: false,
});

/** Every tool, in served order. */
export function buildTools(client: AgentClient, options: ToolOptions = {}): ToolSpec[] {
  const longPoll = options.longPoll ?? true;
  // The client holds every request to its contract (`client.ts`); the tools only say so.
  const contract = client.contract;
  const files = new LuaFiles(client);
  let pad: Scratchpad | undefined;
  const scratchpad = async (): Promise<Scratchpad> => {
    if (pad) return pad;
    // The folder, configured or not, is checked against the modules folder, where a module path
    // could reach it: the client says where that is, once.
    const listing = (await client.modules()) as { folder?: unknown };
    if (typeof listing.folder !== "string") throw new Error("GET /files named no modules folder, so the state folder cannot be checked");
    pad = new Scratchpad(join(stateDir(listing.folder, options.stateDir), "scratchpad.md"));
    return pad;
  };

  const tools: ToolSpec[] = [
    {
      name: "run_snippet",
      title: "Run a snippet (Lua)",
      description: runSnippetDescription(contract),
      inputSchema: strictObject(
        {
          code: { type: "string", description: "The Lua chunk or bare expression to run." },
          language: { type: "string", enum: ["lua"], description: 'The snippet\'s language: "lua" (the default, and the only one for now).' },
          budget: { type: "integer", exclusiveMinimum: 0, description: "Lua only: instruction budget for this chunk; the default only stops runaway loops." },
        },
        ["code"],
      ),
      schema: z.strictObject({
        code: z.string().min(1),
        language: z.literal("lua").default("lua"),
        budget: z.coerce.number().int().positive().optional(),
      }),
      help: 'run_snippet expects { code: string, language?: "lua", budget?: number } — the Lua source to run, its language (only "lua" for now) and an optional instruction budget.',
      aliases: { cmd: "code", snippet: "code", source: "code", script: "code", ts: "code" },
      run: ({ code, budget }: { code: string; budget?: number }) =>
        guarded(async () => {
          const start = performance.now();
          const answer = await client.lua(code, budget);
          const { text, ok } = snippetText(answer, performance.now() - start);
          return textResult(text, !ok);
        }),
    },
    {
      name: "state_summary",
      title: "State summary",
      description: STATE_SUMMARY_DESCRIPTION,
      inputSchema: strictObject({}),
      schema: z.strictObject({}),
      help: "state_summary takes no parameters ({}).",
      annotations: { readOnlyHint: true },
      run: () => guarded(async () => textResult(JSON.stringify(await stateSummary(client)))),
    },
    {
      name: "write_scratchpad",
      title: "Write the scratchpad",
      description: WRITE_SCRATCHPAD_DESCRIPTION,
      inputSchema: strictObject({ content: { type: "string", description: "The full new scratchpad content (markdown)." } }, ["content"]),
      schema: z.strictObject({ content: z.string() }),
      help: "write_scratchpad expects { content: string } — the full new scratchpad markdown.",
      aliases: { text: "content", markdown: "content" },
      ignored: ["path", "file"],
      run: ({ content }: { content: string }) =>
        guarded(async () => {
          const res = (await scratchpad()).write(content);
          return res.ok ? textResult(`written (${res.chars} chars)`) : textResult(overCapText("write_scratchpad", res.chars), true);
        }),
    },
    {
      name: "edit_scratchpad",
      title: "Edit the scratchpad",
      description: EDIT_SCRATCHPAD_DESCRIPTION,
      inputSchema: strictObject(
        {
          old: { type: "string", description: "The exact existing text to replace, copied from the scratchpad." },
          new: { type: "string", description: "What to put in its place. Empty string deletes the text." },
          replaceAll: { type: "boolean", description: "Replace every occurrence instead of requiring a unique one. Default false." },
        },
        ["old", "new"],
      ),
      // `old` is not `.min(1)`: an empty `old` is a refusal with its own sentence.
      schema: z.strictObject({ old: z.string(), new: z.string(), replaceAll: booleanish.default(false) }),
      help:
        "edit_scratchpad expects { old: string, new: string, replaceAll?: boolean } — the exact existing text to " +
        "replace, what to put there, and whether to replace every occurrence (default false, which requires old to " +
        "appear exactly once).",
      aliases: EDIT_ALIASES,
      ignored: ["path", "file"],
      run: (a: { old: string; new: string; replaceAll: boolean }) =>
        guarded(async () => {
          const res = (await scratchpad()).edit(a.old, a.new, a.replaceAll);
          if (!res.ok) {
            return textResult(res.reason === "over_cap" ? overCapText("edit_scratchpad", res.chars) : EDIT_REFUSALS[res.reason](res.matches), true);
          }
          const where = res.replaced === 1 ? "1 replacement" : `${res.replaced} replacements`;
          return textResult(`edited (${where}; ${res.chars} chars, ${res.lines} lines)`);
        }),
    },
    {
      name: "read_file",
      title: "Read a Lua file",
      description: READ_FILE_DESCRIPTION,
      inputSchema: strictObject(
        {
          path: { type: "string", description: "Path relative to your files, ending in .lua, e.g. autoexec.lua or grind/loop.lua." },
          offset: { type: "integer", minimum: 1, description: "The first line to return, counted from 1. Omit to start at the first line." },
          limit: { type: "integer", minimum: 1, description: "How many lines to return. Omit to read to the last line." },
        },
        ["path"],
      ),
      schema: z.strictObject({
        path: z.string(),
        offset: z.coerce.number().int().min(1).optional(),
        limit: z.coerce.number().int().min(1).optional(),
      }),
      help: "read_file expects { path: string, offset?: number, limit?: number } — a path such as autoexec.lua or grind/loop.lua, and optionally the first line (from 1) and how many lines.",
      aliases: { ...PATH_ALIASES, start: "offset", from: "offset", line: "offset", lines: "limit", count: "limit" },
      annotations: { readOnlyHint: true },
      run: (a: { path: string; offset?: number; limit?: number }) => guarded(async () => fileResult(await files.read(a.path, a.offset, a.limit))),
    },
    {
      name: "write_file",
      title: "Write a Lua file",
      description: WRITE_FILE_DESCRIPTION + (options.judging ? WRITE_FILE_JUDGED : ""),
      inputSchema: strictObject(
        {
          path: { type: "string", description: "Path relative to your files, ending in .lua, e.g. autoexec.lua or grind/loop.lua." },
          content: { type: "string", description: "The file's whole new content. May be empty." },
        },
        ["path", "content"],
      ),
      schema: z.strictObject({ path: z.string(), content: z.string() }),
      help: "write_file expects { path: string, content: string } — a path such as grind/loop.lua and the file's whole new content.",
      aliases: { ...PATH_ALIASES, text: "content", code: "content" },
      run: (a: { path: string; content: string }) => guarded(async () => fileResult(await files.write(a.path, a.content))),
    },
    {
      name: "edit_file",
      title: "Edit a Lua file",
      description: EDIT_FILE_DESCRIPTION,
      inputSchema: strictObject(
        {
          path: { type: "string", description: "Path of the file to edit, e.g. grind/loop.lua." },
          old: { type: "string", description: "The exact existing text to replace, copied from the file." },
          new: { type: "string", description: "What to put in its place. Empty string deletes the text." },
          replaceAll: { type: "boolean", description: "Replace every occurrence instead of requiring a unique one. Default false." },
        },
        ["path", "old", "new"],
      ),
      schema: z.strictObject({ path: z.string(), old: z.string(), new: z.string(), replaceAll: booleanish.default(false) }),
      help:
        "edit_file expects { path: string, old: string, new: string, replaceAll?: boolean } — the file, the exact existing text to " +
        "replace, what to put there, and whether to replace every occurrence (default false, which requires old to appear exactly once).",
      aliases: { ...PATH_ALIASES, ...EDIT_ALIASES },
      run: (a: { path: string; old: string; new: string; replaceAll: boolean }) =>
        guarded(async () => fileResult(await files.edit(a.path, a.old, a.new, a.replaceAll))),
    },
    {
      name: "delete_file",
      title: "Delete a Lua file",
      description: DELETE_FILE_DESCRIPTION,
      inputSchema: strictObject({ path: { type: "string", description: "Path of the file to delete, e.g. grind/loop.lua." } }, ["path"]),
      schema: z.strictObject({ path: z.string() }),
      help: "delete_file expects { path: string } — the path of the file to delete, e.g. grind/loop.lua.",
      aliases: PATH_ALIASES,
      run: (a: { path: string }) => guarded(async () => fileResult(await files.delete(a.path))),
    },
    {
      name: "list_files",
      title: "List your Lua files",
      description: LIST_FILES_DESCRIPTION,
      ...declared({}),
      annotations: { readOnlyHint: true },
      run: () =>
        guarded(async () => {
          const paths = await files.list();
          return textResult(paths.length ? paths.join("\n") : "You have no files yet.");
        }),
    },
    {
      name: "read_scratchpad",
      title: "Read the scratchpad",
      description: READ_SCRATCHPAD_DESCRIPTION,
      ...declared({}),
      annotations: { readOnlyHint: true },
      run: () =>
        guarded(async () => {
          const text = (await scratchpad()).read();
          return textResult(text.length ? text : "The scratchpad is empty: write_scratchpad starts it.");
        }),
    },
    {
      name: "read_events",
      title: "Read UI events",
      description: READ_EVENTS_DESCRIPTION + (longPoll ? READ_EVENTS_WAIT : ""),
      ...declared({
        since: z
          .number()
          .int()
          .min(0)
          .optional()
          .describe("Cursor: the `next` of the last call. Omit to start from now; 0 reads the whole buffer."),
        names: z
          .array(z.string().min(1))
          .optional()
          .describe('Only these events: names, or prefixes ending in "_" or "*", e.g. ["AGENT_", "CHAT_MSG_"].'),
        exclude: z
          .array(z.string().min(1))
          .optional()
          .describe('Never these events, in the same form, e.g. ["COMBAT_LOG*", "UNIT_"].'),
        ...(longPoll
          ? {
              wait_ms: z
                .number()
                .int()
                .min(0)
                .optional()
                .describe(`Long-poll up to this many ms for a (matching) event; capped at ${MAX_WAIT_MS}.`),
            }
          : {}),
        limit: z.number().int().min(1).max(10_000).optional().describe("Most events to return (default 100)."),
      }),
      annotations: { readOnlyHint: true },
      run: ({ since, wait_ms, limit, names, exclude }: { since?: number; wait_ms?: number; limit?: number; names?: string[]; exclude?: string[] }) =>
        guarded(async () =>
          json(
            await client.events({
              since,
              wait_ms: longPoll && wait_ms !== undefined ? Math.min(wait_ms, MAX_WAIT_MS) : undefined,
              limit,
              names,
              exclude,
            }),
          ),
        ),
    },
    {
      name: "client_status",
      title: "Client status",
      description: CLIENT_STATUS_DESCRIPTION,
      ...declared({}),
      annotations: { readOnlyHint: true },
      run: () =>
        guarded(async () => {
          const status = await client.status();
          // The server's own contract beside the client's, so a host sees both settings.
          return json(contract ? { ...(status as object), mcp_contract: contract } : status);
        }),
    },
    {
      name: "take_screenshot",
      title: "Screenshot",
      description: TAKE_SCREENSHOT_DESCRIPTION,
      ...declared({
        scale: z.number().gt(0).max(1).optional().describe("Downscale factor, 0-1 (default 0.5)."),
      }),
      annotations: { readOnlyHint: true },
      run: ({ scale }: { scale?: number }) =>
        guarded(async () => {
          const { png, frame } = await client.screenshot(scale ?? 0.5);
          return {
            content: [
              { type: "image", data: Buffer.from(png).toString("base64"), mimeType: "image/png" },
              ...(frame ? [{ type: "text" as const, text: JSON.stringify(frame) }] : []),
            ],
          };
        }),
    },
    {
      name: "world_point",
      title: "World point at a pixel",
      description: WORLD_POINT_DESCRIPTION,
      ...declared({
        u: z.number().min(0).describe("Pixels from the image's left edge."),
        v: z.number().min(0).describe("Pixels from the image's top edge."),
        frame: z.number().int().positive().optional().describe("The screenshot's frame number (default: the newest)."),
      }),
      annotations: { readOnlyHint: true },
      run: ({ u, v, frame }: { u: number; v: number; frame?: number }) => guarded(async () => json(await client.point(u, v, frame))),
    },
    {
      name: "search_lua",
      title: "Search the Lua you can call",
      description: SEARCH_LUA_DESCRIPTION,
      ...declared({
        query: z.string().describe("Words to look for in names, docs and source (case-insensitive)."),
        kinds: z
          .array(z.enum(["builtin", "own", "api"]))
          .optional()
          .describe("Where to look (default all four)."),
        limit: z.number().int().min(1).max(200).optional().describe("Most results (default 20)."),
      }),
      annotations: { readOnlyHint: true },
      run: ({ query, kinds, limit }: { query: string; kinds?: string[]; limit?: number }) =>
        guarded(async () => json(await client.luaSearch(query, kinds, limit))),
    },
    {
      name: "read_lua_doc",
      title: "Read a Lua function or module",
      description: READ_LUA_DOC_DESCRIPTION,
      ...declared({
        name: z
          .string()
          .min(1)
          .describe("A name from search_lua (Quests.pick_up, AgentMoveTo, grind.loop, GetQuestLogTitle, QuestLog_Update) or a stock UI file[:line]."),
      }),
      annotations: { readOnlyHint: true },
      run: ({ name }: { name: string }) => guarded(async () => json(await client.luaDoc(name))),
    },
  ];
  if (options.judging) tools.push(...judgingTools(options.judging));
  return tools;
}

/** The scorecard and the judge's tools. Nothing here writes the judge's config or ledger but a
 *  proposal or an early end, which only append. */
function judgingTools(ready: () => Judging | string): ToolSpec[] {
  // The judge is set up once the client has said where its modules live; until then, why not.
  const withJudging = (run: (j: Judging) => Promise<CallToolResult>) =>
    guarded(async () => {
      const j = ready();
      return typeof j === "string" ? failure(new Error(j)) : run(j);
    });
  return [
    {
      name: "character_scorecard",
      title: "Character scorecard",
      description: SCORECARD_DESCRIPTION,
      ...declared({ sample: z.boolean().optional().describe("Take a fresh sample first (default false).") }),
      annotations: { readOnlyHint: true },
      run: ({ sample }: { sample?: boolean }) =>
        withJudging(async ({ store, sampler, maxGapMs, now }) => {
          if (sample) await sampler.tick();
          const last = sampler.last;
          if (!last) return json({ note: sampler.lastSkip ?? "no sample yet" });
          const card = scorecard(store, characterKey(last.name, last.realm), (now ?? Date.now)(), { maxGapMs });
          return json(sampler.lastSkip ? { ...card, note: `latest attempt: ${sampler.lastSkip}` } : card);
        }),
    },
    {
      name: "propose_file",
      title: "Propose a file change",
      description: PROPOSE_DESCRIPTION,
      ...declared({
        path: z.string().describe("The file, as write_file takes it, e.g. grind/loop.lua."),
        content: z.string().describe("The candidate's whole content."),
        claim: z.string().min(1).describe("What it should improve, and what it should not make worse."),
      }),
      aliases: { ...PATH_ALIASES, text: "content", code: "content" },
      run: ({ path, content, claim }: { path: string; content: string; claim: string }) =>
        withJudging(async ({ judge }) => {
          const r = resolveLuaPath(path);
          return r.ok ? json(judge.propose(r.module, content, claim)) : textResult(r.error, true);
        }),
    },
    {
      name: "end_trial",
      title: "End a trial early",
      description: END_TRIAL_DESCRIPTION,
      ...declared({
        trial: z.number().int().min(1).describe("The trial's number, from judge_ledger."),
        keep: z.enum(["candidate", "champion", "as_is"]).describe("What stays loaded and becomes the champion (ignored for a queued trial)."),
        reason: z.string().min(1).describe("Why you end it now, in a sentence."),
      }),
      run: ({ trial, keep, reason }: { trial: number; keep: EarlyKeep; reason: string }) =>
        withJudging(async ({ judge }) => json(await judge.endEarly(trial, keep, reason))),
    },
    {
      name: "judge_ledger",
      title: "Judge ledger",
      description: LEDGER_DESCRIPTION,
      ...declared({
        module: z.string().optional().describe("Only this module's trials (dotted, e.g. grind.loop)."),
        limit: z.number().int().min(1).max(200).optional().describe("Most recent trials (default 20)."),
      }),
      annotations: { readOnlyHint: true },
      run: ({ module, limit }: { module?: string; limit?: number }) =>
        withJudging(async ({ judge }) =>
          json({ ...judge.status(), trials: trials(judge.ledger.entries(), module).slice(-(limit ?? 20)) }),
        ),
    },
  ];
}

export function createServer(client: AgentClient, options: ToolOptions = {}): Server {
  const observer: ToolCallObserver | undefined = options.session
    ? {
        onStart: (tool, args) => options.session!.callStart(tool, args),
        onEnd: (id, text, isError, durationMs) => options.session!.callEnd(id, text, isError, durationMs),
      }
    : undefined;
  return toolServer(buildTools(client, options), undefined, observer);
}
