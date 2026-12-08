# @wrathplus/agent-mcp

A small [MCP](https://modelcontextprotocol.io) server (stdio) that lets an LLM agent play WrathPlus
through the client's agent control port (`crates/wrathplus-agent`). It adds no game logic: each
tool is one or a few HTTP calls to the port.

The tools take [wrath-mcp](https://github.com/Shard/wrath-mcp)'s names, and its tools are served
on top of ours: see [wrath-mcp tool parity](../../docs/WRATH-MCP-PARITY.md). Their schemas are
wrath-mcp's with our additions (`language` and `budget` on `run_snippet`, `.lua` paths on the file
tools): strict objects, with the argument aliases models send (`file_path` for `path`,
`replace_all` for `replaceAll`...) and, on a schema error, a line restating the parameters.

wrath-mcp's tools, in served order:

| Tool | Port route | Returns |
|---|---|---|
| `run_snippet(code, language?, budget?)` | `POST /lua[?budget=N]` | text: `ok (Nms)` or `error (Nms)` (a tool error), `=> ` and the values as JSON, the Lua error, and what was printed under `--- console ---`. `language` is `"lua"`, the default and for now the only one |
| `state_summary()` | `GET /status`, `GET /events`, one `POST /lua` | JSON `{sessionLive, self, xp, money, questLog, eventCount, lastSeq, observation, move}`: wrath-mcp's keys, with our `client_status` player as `self` |
| `write_scratchpad(content)` | (none) | `written (N chars)`; over 32,000 chars it refuses and writes nothing |
| `edit_scratchpad(old, new, replaceAll?)` | (none) | `edited (N replacement(s); C chars, L lines)`, or wrath-mcp's refusal |
| `read_file(path, offset?, limit?)` | `GET /files/<module>` | the file's text, or lines `offset`.. under a header line |
| `write_file(path, content)` | `PUT /files/<module>`, then `AgentReload` if loaded | `created`/`wrote <path> (N chars)` and whether the module was reloaded |
| `edit_file(path, old, new, replaceAll?)` | `GET`, then as `write_file` | `edited <path> (N replacement(s)) (N chars)`, or a refusal |
| `delete_file(path)` | `DELETE /files/<module>`, then `AgentUnload` if loaded | `deleted <path>` and whether a loaded module was stopped and unloaded (or any stop/unload error) |

Ours:

| Tool | Port route | Returns |
|---|---|---|
| `list_files()` | `GET /files` | your `.lua` files, one path per line |
| `read_scratchpad()` | (none) | the scratchpad as it is now |
| `read_events(since?, names?, exclude?, wait_ms?, limit?)` | `GET /events` | `{events, next, missed}`; pass `next` as the next `since` |
| `client_status()` | `GET /status` | `{state, in_world, ui_ready, cinematic, time, player, world, nav, contract}` (`world`: map id, position, facing, area and zone ids; `nav`: where walking routes come from; `contract`: the contract the client keeps to) |
| `take_screenshot(scale?)` | `GET /screenshot?scale=S` | PNG image content, scale 0.5 by default, and its frame as text (the `X-Agent-Frame` header): `{frame, width, height, camera, player}` |
| `world_point(u, v, frame?)` | `GET /point?u=…&v=…&frame=N` | the world point at pixel (u, v) of that screenshot: `{x, y, z, hit, distance, range, bearing, turn, pitch, frame}`, or `{why, bearing, turn, pitch, frame}` when the ray meets nothing loaded |
| `search_lua(query, kinds?, limit?)` | `GET /lua/search?q=…&kind=…&limit=…` | what exists to call, by kind: `builtin` helpers (signature, doc, file:line), your modules' matching lines (`own`), the stock API's functions with the note above each binding (`api`: what it returns, where it is bound), and lines of the stock UI's own Lua and XML from your install with the lines around them (`framexml`); all four by default, framexml hits last |
| `read_lua_doc(name)` | `GET /lua/doc?name=…` | one built-in's signature, doc and source; a module's source; a stock API function's binding note, place and Rust source; or from the stock UI a function's source, a file's functions, or `File.lua:line` with the lines around it |
| `character_scorecard(sample?)` | (the judge's samples) | current values, needs (gaps) and trends; see [Scorecard and judge](#scorecard-and-judge) |
| `propose_file(path, content, claim)` | (the judge) | `{trial, version, ahead}`: a candidate, trialled before it is kept |
| `end_trial(trial, keep, reason)` | (the judge) | ends a running trial early, keeping `candidate`, `champion` or `as_is` (the client's copy) as the champion, or withdraws a queued one; logged as "ended early by the agent: <reason>" |
| `judge_ledger(module?, limit?)` | (the judge) | the running trial, the queue, and every trial with its windows and verdict |

Lua runs in the UI's VM against the stock WoW 3.3.5a API. With the port open, the movement
functions (`MoveForwardStart`, `TurnLeftStart`, ...) work from any Lua. HTTP failures (401, 504,
...) and unreachable ports come back as MCP tool errors carrying the port's error text.
**Files.** Your files are the agent's Lua modules, kept in the client's `Agent/scripts` folder
across reloads and restarts. A path ends in `.lua`, its folders and name being letters, digits
and `_`: `grind/loop.lua` is module `grind.loop`, for `require("grind.loop")`, and `autoexec.lua`
runs whenever the client enters the world. A path that names no module (`..`, an absolute path,
`grind.loop.lua`, a `.ts` file) is refused before the port is asked. A file holds at most 32,000
characters and all of them 1 MiB, as wrath-mcp's workspace files; a write past either is refused.
A write or edit to a module that is loaded reloads it (`AgentReload`) and says so, or says that the
reload failed and the module is no longer loaded. Writes, edits and deletes on one client run one
at a time, each from its first read to its reload, so two edits to a file both land and two writes
cannot pass the 1 MiB together; a failed one frees the next. (The judge's own swaps during a trial
write through the port directly; a hand change mid-trial ends the trial, as before.) Two modules
are built in: `wp.engine`, a Playerbots-style decision engine, and `wp.values`, client-visible
world state.

**The scratchpad** is one markdown file, `scratchpad.md` in the server's state folder (mode
0700), shared by everything the server serves, as wrath-mcp keeps one per client and not one per
character. Its cap, refusals and aliases are wrath-mcp's; `path` and `file` are ignored. Their
harness shows the pad in every turn's context and ours does not, so `read_scratchpad` (ours)
returns it, and the one refusal that says "in this turn's context" names `read_scratchpad`
instead. The state folder, configured or not, may not lie inside the modules folder: the first
scratchpad call asks the client where that is (`GET /files`).

`read_events` is built for a language model's context. Without `since` a read starts from now (it
returns only the cursor, or what arrives during `wait_ms`); `since: 0` asks for the whole retained
buffer, which is mostly other units' combat log and `UNIT_*` noise. `names` and `exclude` take
event names, or prefixes when they end in `_` or `*` (`["AGENT_", "CHAT_MSG_", "QUEST_"]`); with
them only a matching event ends a wait. `limit` defaults to 100. `wait_ms` is cut to 25000,
because hosts time a tool call out at about 30 s.

`client_status` reports `player: null` for about a second after entering the world, until the
character's record has arrived (wait for `in_world` with a `player`), and `cinematic: true` while
a cinematic holds the client: a new character starts in its intro, during which nothing is near
and walking is refused. `StopCinematic()` in Lua skips it; the tools never skip one themselves.

`take_screenshot` returns, beside the image, the frame it shows: its number, the image's size as
sent, the camera (world position, `yaw` and `pitch`, vertical and horizontal field of view
`fov_v`/`fov_h`) and the player (position, `facing`, map), read in the frame the image was
rendered from. Angles are radians as `AgentPosition().facing` counts them: 0 north (+x),
counter-clockwise. A headless client (`WOW_HEADLESS=1`) reports the same from its offscreen frame.

`world_point` (or `AgentPoint(u, v[, frame])` in Lua) turns a pixel of that image into a world point:
`u`, `v` are pixels of the image as received, from its top-left corner, and `frame` the number
the screenshot reported (the newest without it; the client keeps the last 16, and a person's
`/view` page takes screenshots too, so pass it). The ray is that frame's camera's through the
pixel, the same unprojection as the mouse pick, met against the world as it is now: the pick's
occluders (terrain, building faces, static doodad hulls such as trees, fences and rocks) and,
farther out, the terrain heightfield. `hit` says which: `terrain`, `wmo`, `doodad` or `other`.
`distance` is yards from the player, `range` from the camera, `bearing` the direction from the
player and `turn` how far to turn from the player's facing (positive left). Creatures and water
surfaces are not met (the ray stops on the lake bed). When it meets nothing loaded (sky, past the
streamed tiles) the answer is the ray's `bearing`, `turn` and `pitch` with `why`. The point is a
place to walk to with `AgentMoveTo(x, y, z)`; look again to see where you got. `AgentPoint`
traces the world only in a control-port call (`run_snippet`, `/point`); from a frame script it
answers the bearing alone.

`run_snippet`'s description carries a short reference of the agent helpers (`AgentNearby`,
`AgentMoveTo`, `Combat.engage`, `Quests`, `Move`, `Goals`...) and which of them finish in the
background as `AGENT_*` events.

`Agent.ask(question, context, on[, {timeout, default}])` in Lua hands a messy moment (someone
talking, an odd mechanic, a hard choice) to the planner: it signals `AGENT_ASK(id, question,
context, digest)`, the digest being recent events as lines, and the planner answers with
`Agent.answer(id, value)`, which calls `on(value, "answered")`; a timeout calls `on(default,
"timeout")` and signals `AGENT_ASK_EXPIRED(id)`. A planner waits on it with
`read_events {names: ["AGENT_ASK"]}`; `Agent.open_asks()` lists those not yet answered.

## Scorecard and judge

The server scores the character on many goals at once, so no single number can be gamed (endless
safe grinding, never dying): every 30 s in the world it reads, through the stock API only, level
and experience, money, the quest log, equipped item levels (`GetItemInfo` on each slot's link),
profession skill lines, the spellbook's size, zone and subzone, and whether the character is idle
(alive, out of combat, still, not casting, health and mana full). Deaths come from `PLAYER_DEAD`
events. Each sample is a line in `<judge dir>/characters/<realm>-<name>/samples.jsonl`. A quest
that leaves the log complete counts as handed in. If the agent's Lua replaces one of the stock
functions read, the sample says so (`tampered`) and the stretch it is in is not trusted.

**Needs** (`src/needs.ts`, one table) are targets that rise with level: each known profession
within 25 of five skill a level, the equipped average item level within 5 of the level, and a gold
reserve of 25 x level² copper. Each is a gap (0 = met) and a share of its target; the shares sum
to one needs number whose change per hour is an objective.

**Self-imposed rules** (`src/rules.ts`, a library for the harnesses, not a tool): an agent's own
`-- rule: what | why: reason | set: YYYY-MM-DD HH:MM` lines (module headers, notes; `set:` is
when the rule was made, an optional `recorded:` when it was written), the cost since each was
made from these samples (from its record, worded "since recorded", when no `set` is known), and
stall detection over a harness's review windows.
Both example harnesses use it; nothing in it enforces or removes a rule. Beside it,
`src/hygiene.ts` finds the modules that are rules in code (a built-in overridden or turned off, a
built-in fact replaced, a stock function wrapped, a blacklist), for the reviews to list with their
age.

**The judge** (`src/judge.ts`) decides which module changes are kept. `propose_file` keeps the
candidate as a version in the judge's folder and queues a trial. The champion is the module as
the judge last kept it, or as the client holds it at the first trial (no file: the champion is the
module's absence). With the character in the world the judge runs the two in alternating windows,
pairs in ABBA order so drift cancels, loading one or the other between windows (writing the file
and calling `AgentReload`, or deleting the file and calling `AgentUnload` when the arm is the
module's absence; both stop the previously loaded instance once, and a `stop()` error aborts the
trial and pauses further trials until a UI reload or client restart restores VM isolation). The
first seconds of a window
settle and are not scored. Each window is scored on these objectives:

| Objective | Better | Tolerance (larger of) |
|---|---|---|
| `xp_per_hour` | higher | 10% of the champion |
| `quests_per_hour` | higher | 1/h, 15% |
| `gold_per_hour` | higher | 1000 copper/h, 15% |
| `exploration_per_hour` (new zones and subzones) | higher | 2/h, 20% |
| `skill_per_hour` (profession skill-ups) | higher | 2/h, 15% |
| `deaths_per_hour` (reported, not deciding) | lower | 1/h, and 2 deaths apart |
| `idle_share` | lower | 0.05 |
| `needs_gap_per_hour` | lower | 0.05/h |

The verdict is Pareto-style: the candidate is promoted if at least one deciding objective improves
and none regresses, each beyond its tolerance and with the mean pair difference at least one standard error
from zero (`min_t`); otherwise the champion is put back. With fewer valid pairs than
`min_valid_pairs` the trial is inconclusive and the champion stays. The ledger keeps, per
objective, both means, the mean difference, its share of the champion, the tolerance, `n`, `sd`,
`t` and `d` (Cohen's d of the pair differences).

The deciding objectives are xp/h, quests/h, gold/h, exploration/h, skill-ups/h, idle share and the
needs gap: any of them improving can promote, and any of them regressing vetoes. xp/h and
quests/h are listed first, which is presentation order only: the rule above weighs every deciding
objective alike. Deaths/h is `report_only`: computed, kept in the ledger and named in the reasons
("regressed (reported, not deciding)"), but it neither promotes nor vetoes. A death already costs
every rate the time it takes, so a veto on deaths/h counted it twice and turned away bolder
modules that level faster.

`report_only` defaults to `true` for deaths/h even under a `judge.json` that customises its
`abs`, `rel` or `better` and says nothing of `report_only` (overrides are laid over the default
field by field). To keep the old veto, say so: `"deaths_per_hour": { "report_only": false }`.

A window is void when the client restarts, the UI reloads, the samples stop for long, another
character plays or a stock function is replaced: what can't be measured. A void pair is replaced
by a spare (`extra_pairs`). A death does not void its window: its deaths count in deaths/h (reported) and the
time it cost (dying, the corpse run) in every rate. (`void_on_death: true` in `judge.json` voids
such windows for the rates, still counting their deaths.) A module written by hand during a
trial stops it, leaving the module as saved. The agent may also end a trial on purpose with
`end_trial`, as at a stall, where progress outranks an unfinished measurement: what it keeps
becomes the champion, and the ledger's `ended` entry (`ended_early`) carries its reason and the
verdict the windows so far would give (`provisional`). If this server restarts mid-trial the trial is
abandoned and the champion put back; queued proposals resume.

Defaults (window 12 min, settle 30 s, 3 pairs, 2 spare, 2 needed, `min_t` 1, tolerances above)
are overridden by `<judge dir>/judge.json`, read at each trial's start and recorded with it:

```json
{ "window_minutes": 15, "pairs": 4, "objectives": { "xp_per_hour": { "rel": 0.05 } } }
```

The judge's folder is out of the agent's reach: no tool writes it but `propose_file` and `end_trial`,
which only append, Lua has no file access, and the server refuses a folder inside the modules folder. Every
proposal, window and verdict is a line in `<judge dir>/ledger.jsonl`, read with `judge_ledger`.

## Environment

| Variable | Meaning |
|---|---|
| `WRATHPLUS_AGENT_URL` | the port's base URL, e.g. `http://127.0.0.1:17950` |
| `WRATHPLUS_AGENT_TOKEN` | the bearer token: the same value as the client's `WOW_AGENT_TOKEN` |
| `WRATHPLUS_AGENT_TOKEN_FILE` | instead of `WRATHPLUS_AGENT_TOKEN`: a file holding the token, for hosts that put a server's environment on a command line (the Claude Agent SDK does), where `ps` shows it to every local user |
| `WRATHPLUS_SCORECARD_SECONDS` | how often the scorecard samples (default 30; `0` turns the scorecard and judge off) |
| `WRATHPLUS_JUDGE_DIR` | the judge's folder (default `judge` beside the client's modules folder: `<client home>/Agent/judge`) |
| `WRATHPLUS_MCP_STATE_DIR` | the server's state folder, which holds the scratchpad (default `mcp` beside the client's modules folder: `<client home>/Agent/mcp`) |
| `WOW_AGENT_CONTRACT` | `wrathbench`: [contract mode](#contract-mode), the same setting as the client's (unset: every assist on) |
| `WRATHPLUS_SESSION_DIR` | optional: record a `wrath-session/1` trace (`session.json`, `trace/`, `events/`, `calls/`, finalized to `manifest.json` on clean stdin-EOF exit) into this directory |
| `WRATHPLUS_SESSION_INTERVAL_MS` | optional: `wrath-session/1` state sampler cadence in ms (default `2000`, minimum `250`) |
| `WRATHPLUS_SESSION_FRESH` | optional: set `1` when starting from a brand-new level-1 character so initial baseline quests stay empty |
| `WRATHPLUS_SESSION_WORLD` | optional: world label recorded in `session.json` |

The server exits at startup if the URL or the token is missing, or the contract is unknown. It
never prints the token.

## Contract mode

With `WOW_AGENT_CONTRACT=wrathbench` the run keeps to WrathBench's observation contract: start
the client with the same setting (`--agent-contract wrathbench`), which turns off its assists that
know more than a 3.3.5a client could. The decision for each assist, with the contract's reason,
is the table in [docs/BETA.md, "Contract mode"](../../docs/BETA.md#contract-mode). Here:

- `run_snippet`'s description leaves out `AgentServices` and `AgentPath`, and says what contract
  mode turns off; the client answers each with `nil, "off in contract mode (wrathbench): <why>"`.
- Every request the server makes to the client, from the tools, the scorecard and the judge
  alike (trials, rollback, recovery), carries `X-Agent-Contract: wrathbench`, and the client
  refuses it (409) unless it keeps the same contract. Before sending, the server also checks that
  `/status` reports the contract (again every 30 s, at once after a refusal, an unreachable client
  or a client restart), so a client too old to know the header is not driven either.
- `client_status` adds `mcp_contract`, this server's setting, beside the client's `contract`.
- No tool is hidden. `world_point` and `take_screenshot` are the client's own rendering and mouse pick over
  its own files, inside the contract; the scorecard and judge are harness-side.

## Start the client with the port open

The port listens on 127.0.0.1 only, and only when the launch asks for it. The token (16+
characters) comes from the environment, never the command line:

```sh
export WOW_AGENT_TOKEN="$(openssl rand -hex 24)"
wrathplus --agent-port 17950            # or WOW_AGENT_PORT=17950
```

`--agent-port 0` picks a free port; the client logs `agent port: listening on http://...`.

## Register with Claude Code

```sh
cd agents/mcp && bun install
claude mcp add wrathplus \
  -e WRATHPLUS_AGENT_URL=http://127.0.0.1:17950 \
  -e WRATHPLUS_AGENT_TOKEN="$WOW_AGENT_TOKEN" \
  -- bun run /path/to/wrathplus/agents/mcp/src/index.ts
```

## Development

```sh
bun install --frozen-lockfile
bun run typecheck   # tsc --noEmit
bun test            # against a fake control port (Bun.serve on port 0)
```
