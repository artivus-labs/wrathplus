# wrath-mcp tool parity (A1)

The spec for [#230](https://github.com/artivus-labs/wrathplus/issues/230): our MCP server
(`agents/mcp`) offers [wrath-mcp](https://github.com/Shard/wrath-mcp)'s tool surface, under
wrath-mcp's names, on top of our own tools, so WrathBench's evals can drive a WrathPlus client.
The plan it belongs to is [WrathBench integration](https://github.com/artivus-labs/wrathplus/wiki/WrathBench-Integration)
(epic [#240](https://github.com/artivus-labs/wrathplus/issues/240)). The facts about their
stack come from the spike, [#229](https://github.com/artivus-labs/wrathplus/issues/229).

**Decided (2026-11-29):** we use wrath-mcp's tool names and offer a superset. Our tools are
renamed and their old names get no aliases, because the project keeps no compat shims. A tool of ours that does
what a wrath-mcp tool does takes that tool's name. The rest get names in their style.

## Pinned sources

| What | Commit | Read |
|---|---|---|
| wrath-mcp (SDK 0.2.0, module protocol 1) | [`dbda5d27`](https://github.com/Shard/wrath-mcp/tree/dbda5d27c3559033b8949b1d360851a2d41c5736) | `mcp/src/tools.ts`, `mcp/src/host.ts`, `mcp/src/fanout.ts`, `sdk/API.md`, `docs/CONTRACTS.md`, `docs/SESSION-FORMAT.md`, `module/PROTOCOL.md` |
| WrathBench (pins wrath-mcp at `dbda5d27`) | [`af4f7544`](https://github.com/Shard/WrathBench/tree/af4f75443c2b6695e0cfc777e030fe93127cf213) | `runner/src/mcp.ts`, `runner/src/tools.ts`, `runner/src/prompt.ts` |
| WrathPlus | `3cfe26bf` | `agents/mcp/src/tools.ts`, `crates/wrathplus-agent/src/lib.rs` |

Both upstream projects are MIT. This page summarises them and links to the source. Their schemas
are restated only where we must match them exactly. When either pin moves, re-diff
`mcp/src/tools.ts`, `mcp/src/fanout.ts` and the runner's `tools.ts`, and update the tables below.

## What wrath-mcp serves

`hostToolSpecs` in `mcp/src/host.ts` decides which tools are listed, from two launch options:

| Surface | Tools, in served order |
|---|---|
| default | `run_snippet recent_events state_summary write_scratchpad edit_scratchpad` |
| `--program` | `run_snippet` (now a one-off) `read_file write_file edit_file delete_file start_routine stop_routine recent_events state_summary write_scratchpad edit_scratchpad` |
| `--max-characters N --accounts a,b,…` (fan-out) | as above, plus `login_character logout_character list_characters`. `run_snippet`, `recent_events`, `state_summary` and the routine tools take `character?` |

Every input schema is a strict object (`additionalProperties: false`). Every result is text,
with `isError` set on a refusal. Each tool also has argument aliases (for example
`replace_all` → `replaceAll`) and a `help` line it returns on a schema error. Ours copy both.

WrathBench's runner serves its own MCP server (`runner/src/mcp.ts`). It reuses wrath-mcp's core
tools with its own rendering and adds harness tools: `search_reference`, `reflect`,
`log_status`, `read_log`, and `yield` in the program loop. Its episode prompt
(`runner/src/prompt.ts`) names these tools and many `sdk.*` helpers. An episode run unchanged
therefore needs all of them.

## Per wrath-mcp tool

"Route" is what our server calls. The facade is the module-protocol facade described under
[The snippet path](#the-snippet-path).

### Core (default surface)

| Tool | Input | Output | How we implement it | Differences |
|---|---|---|---|---|
| `run_snippet` | `{code: string (min 1)}`, `character?` at fan-out | text: `ok (Nms)` or `error (Nms)`, `=> value`, hint and notes, the error, `--- console ---` lines, an action-hint block; `isError` when not ok. 30 s limit; top-level bindings persist; ambient `sdk state events connect() sleep(ms) scratchpad signal` | `language: "typescript"` (the default from PR 3): wrath-mcp's own `SandboxHost` from a pinned `@wrathbench/mcp`, with `moduleUrl` set to the client's facade. `language: "lua"`: `POST /lua` | **Closed** for TypeScript: it is their code running against our facade. Lua has no `await` and runs within one frame under an instruction budget, not 30 s. Accepted, because Lua is an extra language. Lua results move to their text layout in PR 1 |
| `recent_events` | `{limit?: int 1–200 (default 50, clamped), includeMovement?: bool (default false)}`, `character?` at fan-out | text, oldest first: `#seq OPCODE {json}`, one per line; ambient packets (`SMSG_MONSTER_MOVE`, `MSG_MOVE_*`, party stats, threat, world state) folded out with a trailing `(+N … folded …)` note; `no events yet` | PR 2: over `/events` (UI events), with their schema, fold and line format. PR 3: from the sandbox's packet stream through the facade, as theirs | **Closed in PR 3.** Between PR 2 and PR 3 the vocabulary is client UI events, not `SMSG_*`. "Ambient" there means other units' `COMBAT_LOG_EVENT_UNFILTERED` and `UNIT_*` |
| `state_summary` | `{}`, `character?` at fan-out | text: JSON `{sessionLive, self, xp, money, questLog, eventCount, lastSeq, observation, move}` (their plain rendering). At fan-out with no `character`, a roll-up | PR 1: built from `/status` plus one Lua read (XP, money, quest log, recent chat, missed events), with the same top-level keys. PR 3: the sandbox's state snapshot, as theirs | PR 1's `self` holds our fields, not the SDK's `{value, seq, ts}` cells, and `observation`/`move` are partial. **Closed in PR 3** |
| `write_scratchpad` | `{content: string}`; `path`/`file` ignored | `written (N chars)`; over 32,000 chars it refuses and writes nothing | MCP-server local: one `scratchpad.md` per character in the server's state dir (0700). PR 3 hands the same file to the sandbox as its ambient `scratchpad` | None. The texts and the cap are theirs |
| `edit_scratchpad` | `{old: string, new: string, replaceAll?: bool}` | `edited (N replacement(s); C chars, L lines)`; refusals for empty `old`, identical, not found, ambiguous, over the cap | MCP-server local, the same file | None. We copy their refusal sentences |

### Program surface (`--program`)

| Tool | Input | Output | How we implement it | Differences |
|---|---|---|---|---|
| `read_file` | `{path, offset?: int ≥1, limit?: int ≥1}` | the file's text, or a line range under a header line; `API.md` is the SDK reference | One workspace. `*.ts` files are the sandbox program's (their `Workspace`, PR 3). `*.lua` files are our modules: `grind/loop.lua` is module `grind.loop` (`GET /files/<name>`) | Module names must match `[A-Za-z0-9_]+`, joined by dots. A `.lua` path that maps to no valid name is refused |
| `write_file` | `{path, content}` | the write's result; a change to `main.ts` or its imports loads the program and says which routines restarted. 32,000 chars a file, 1 MiB a workspace | `.ts`: theirs (PR 3). `.lua`: `PUT /files/<name>`, then `AgentReload(name)` if the module is loaded. That replaces `save_module`'s "saving does not run it" | We **close** the reload difference: a write reloads a loaded module, as theirs reloads the program. `autoexec.lua` plays the part of `main.ts`. We apply their limits to `.lua` files too |
| `edit_file` | `{path, old, new, replaceAll?}` | as `edit_scratchpad`, and it loads as `write_file` does | `.ts`: theirs. `.lua`: read, replace, then as `write_file` | None |
| `delete_file` | `{path}` | refused when the file is missing; deleting `main.ts` or one of its imports is a failed load, and running code keeps running | `.ts`: theirs. `.lua`: `DELETE /files/<name>`; a loaded module stays loaded | The spike missed the route. `DELETE /files/<module>` exists |
| `start_routine` | `{name, args?: object (JSON text accepted)}`, `character?` at fan-out | the state of every routine; a name already running is refused | TypeScript only (PR 3): their `ProgramHost` runs an export of `main.ts` | Lua routines are **not in scope**: a Lua chunk cannot outlive its frame, and our long-running Lua is frame scripts and `autoexec`. Open question 4 |
| `stop_routine` | `{name}`, `character?` at fan-out | the state of every routine | TypeScript only (PR 3) | As above |

With `--program`, `run_snippet` becomes a one-off: nothing it declares outlives it, workspace
files import by relative path, and a `memory` ambient is added. We serve whichever description
and semantics the surface calls for, as theirs does.

### Fan-out (`--max-characters N`)

| Tool | Input | Output | How we implement it | Differences |
|---|---|---|---|---|
| `login_character` | `{name, race?: 1–11, class?: 1–11, gender?: 0–1}`; race and class are needed only to create | `logged in: <name> (guid <guid>). n of N characters logged in.`; refused (`login_character failed: …`) at the cap, when every granted account already has a character in, or when the character's account is in use | The supervisor (PR 4) starts one headless client for a free account in the grant, waits for `ui_ready` at character select, enters the world as that character or creates it through Lua, then waits for `in_world` with a `player` | The SDK's guids are decimal strings and ours are `0x…`. The facade serves decimal (protocol: "u64 values are decimal strings"). It takes a client start, about 45 s to character select on lavapipe, not the module's 20 s |
| `logout_character` | `{character}` | `logged out: <name>. n of N characters logged in.` | `Logout()` through Lua, wait for character select, then stop that client process | None the model sees |
| `list_characters` | `{}` | one line per character in the world (level, health, where), the cap, and the characters known but logged out | each client's `/status`, plus the roster file | None |
| `character` on `run_snippet` / `recent_events` / `state_summary` / routines | `string`: a name as `list_characters` shows it | that character's view. With no `character`: `state_summary` gives a roll-up, `recent_events` one merged feed with "seen by" counts, and `run_snippet` gets `chars` with every character's `sdk`, `state` and `events` | Lua: routed to that character's client port. TypeScript: their fan-out code against the supervisor's facade | Lua has no `chars` across clients, so a Lua snippet with no `character` is refused at fan-out |

### WrathBench runner tools

These are the runner's, not wrath-mcp's. An unchanged episode prompt names them, so they belong
in parity. They come in PR 5, which can also land with the reference agent,
[#235](https://github.com/artivus-labs/wrathplus/issues/235).

| Tool | Input | Output | How we implement it |
|---|---|---|---|
| `search_reference` | `{query, limit?: 1–20 (default 8)}` | `# Title` blocks with infobox lead lines and snippets; repeat-search notes; `reference bundle unavailable …` when there is no bundle | Read WrathBench's wiki bundle (`data/wiki/bundle.sqlite`) with `bun:sqlite`. Port `runner/src/wiki.ts` or depend on it (open question 2). Not served when the run sets no wiki, as theirs |
| `reflect` | `{}` | a fixed set of review questions, available only while resting or in flight, once per rest visit or flight | the rest and flight gate from `IsResting()` / `UnitOnTaxi("player")` through Lua (TypeScript: the snapshot), with their wording |
| `log_status` | `{text}` | `logged (entry N, C chars)`; append-only, stamped by the harness with turn, level and zone | a JSONL episodic log in the server's state dir |
| `read_log` | `{order?: newest\|oldest, offset?, limit?, minLevel?, maxLevel?, zone?}` | `showing a-b of N` and one line per entry; only while reflecting | the same log |
| `yield` | `{seconds?: 1–300 (default 300)}` | the `[wake]` block | program loop only, after PR 3. The wake sources are their `ProgramHost`'s |

## Per WrathPlus tool: the rename list

| Today | New name | Kind | Contract mode (A3, [#232](https://github.com/artivus-labs/wrathplus/issues/232)) |
|---|---|---|---|
| `lua` | `run_snippet` with `language: "lua"` | same capability (the way to act), another language | the `language` field is not served; TypeScript only |
| `events` | `read_events` | extra: cursor, long-poll, name filters over UI and `AGENT_*` events; `recent_events` is the parity tool | off |
| `status` | `client_status` | extra: client phase, `ui_ready`, cinematic, nav source; `state_summary` is the parity tool | off |
| `modules` | `list_files` (list); reading one is `read_file` | `read_file` is the parity tool; `list_files` is an extra, since theirs shows the workspace in the turn context | `list_files` off |
| `save_module` | `write_file` (a `.lua` path) | same capability | allowed for `.ts` only |
| (none) | `edit_file`, `delete_file` | parity | as theirs |
| `screenshot` | `take_screenshot` | extra | off (their lane is packets, not pixels) |
| `point` | `world_point` | extra (an assist) | off: one of #232's named assists |
| `lua_search` | `search_lua` | extra | off |
| `lua_doc` | `read_lua_doc` | extra | off |
| `scorecard` | `character_scorecard` | extra (our judge) | off |
| `propose_module` | `propose_file` (`{path, content, claim}`, matching `write_file`) | extra (our judge) | off |
| `ledger` | `judge_ledger` | extra (our judge) | off |

The naming rule: snake_case, `verb_object` for actions (`run_snippet`, `take_screenshot`) and
`adjective_noun` or `noun_noun` for reads (`recent_events`, `world_point`). Descriptions that
name a renamed tool (`lua` names `events`, `point`, `lua_search`, `save_module`) are updated in
the same PR, and so are `agents/example`, `agents/omp-example` and their prompts.

**Contract mode, in short.** The server lists exactly wrath-mcp's tools for the surface, with
their names, schemas and descriptions, plus the runner tools when it stands in for the runner.
Every WrathPlus extra is off and `run_snippet` takes TypeScript only. Inside the facade the
assists are off as well: no realm routes (`mod-agent-nav`) and no `AgentServices`. Navigation
comes from local mmaps. A3 owns the switch and its refusals. This table is its input.

## The snippet path

The model acts only through `run_snippet`. Their version runs TypeScript against
`@wrathbench/sdk` (`sdk/API.md`: about 150 helpers, raw actions, `state.*` reads and
`events`). The SDK talks to `mod-wrathbench` over `module/PROTOCOL.md`: `GET /health`,
`POST /lease`, `POST|DELETE /session`, `POST /action`, and a `/events` WebSocket of whitelisted
`SMSG_*` packets as JSON, plus 12 module-made `WB_*` events. Our version runs Lua in the client's
UI VM. The episode prompt teaches `sdk.killTarget`, `state.units(…)`, `await scratchpad.read()`
and more, so a Lua-only `run_snippet` cannot run it unchanged.

| Option | What it is | For | Against |
|---|---|---|---|
| A. `language` field only | `run_snippet {code, language: "lua"}`; no TypeScript | cheap; done in PR 1 | does not meet #230's "done when": every SDK call in the prompt fails |
| B. Our own SDK-shaped shim | a TypeScript library with the SDK's names, written over `/lua` and `/events` | no Rust work | it has to mirror about 18k lines (`client.ts` and `state.ts`, of 27k in the SDK) whose `StateCache` folds packet shapes we would never send. It drifts with every SDK release, and semantics drift silently |
| C. Module-protocol facade | the client serves `PROTOCOL.md` itself (`/health`, `/lease`, `/session`, `/action`, `/events`), converting its own decoded `SMSG_*` traffic to the whitelisted JSON shapes and sending actions as the client's own `CMSG_*`. Their unmodified SDK, sandbox (`SandboxHost`, Landlock) and program host run against it | exact `run_snippet` semantics: their code is ours to run. Their tests (`infra/smoke/module-slice.ts`) and a stub run check it. It comes with `recent_events`, `state_summary`, programs, routines, fan-out and `wrath-session/1` records ([#231](https://github.com/artivus-labs/wrathplus/issues/231)) through their `SessionWriter`. The runner itself can point `moduleUrl` at it. Actions really leave a client, which is closer to their contract than the module is | Rust work: about 241 whitelisted opcodes to shape, the `WB_*` events, and the reattach replay. It is versioned by `protocol` (1 today), so a protocol bump is our work |

**Recommendation: A now, C for TypeScript, and both stay.** One tool, `run_snippet`, with
`language: "typescript" | "lua"`. In PR 1 only `"lua"` exists and is the default. PR 3 adds
`"typescript"` over the facade and makes it the default, so an unchanged prompt's `{code}` is
TypeScript as it expects. This default flip is intended and has no shim. Lua stays as the
WrathPlus extra for agents built on our helpers (`Combat.engage`, `wp.engine`). B is rejected.

Facade notes for PR 3:

- **Where:** under `/wb` on the control port (`moduleUrl = http://127.0.0.1:<port>/wb`; the SDK
  appends paths to its base URL and derives the WebSocket URL from it). The bearer for operator
  routes is the agent token. `POST /lease` mints per-session secrets as the module does. The
  sandbox child gets only a lease secret, never the agent token.
- **Source of truth:** the client's inbound packet reader, the same tap the dev packet recorder
  uses, after decode. The facade applies their whitelist exactly. A packet the client receives
  but the whitelist leaves out is not served, so nothing beyond their observation contract
  reaches the model.
- **Actions:** `say`, `move_to` (along local mmaps, with their `WB_MOVE_*` progress and result
  events and the `target_off_mesh` nearest-point hint within 20 yd), `stop`, `face`, `jump`, the
  single-opcode actions, and `raw` limited to their allowlist of client opcodes (at most 512 bytes of body). All of them go
  through the client's own send path, so its UI sees the answers too.
- **`/session`:** the client is already logged into its account. `POST /session` for a
  character on that account enters the world (or creates the character first). Another account
  is refused. `DELETE /session` logs out to character select.
- **Audit:** the facade can write their audit-log rows (`{ts, session, kind, payload}`) for its
  sessions. That is self-reported, not server-attested, which is the wiki's open question on
  auditing a client lane.

## Multi-character

One client per character: a client holds one world session, and so does the module per
account. PR 4 adds a supervisor to `agents/mcp`:

- **Grant:** `--max-characters N --accounts a,b,…` as theirs. Passwords come from one 0600 file
  keyed by account, never from argv or the environment of a listed process. Each client gets a
  fresh 24-byte agent token and `--agent-port 0`. The supervisor reads the port from the
  client's `agent port: listening on` line.
- **Roster:** a 0600 `roster.json` in the state dir (character → account, `in`), as their
  `ROSTER_FILE`. On restart the supervisor logs back in the characters that were in.
- **TypeScript:** the supervisor serves one facade URL that routes by session token to each
  client's `/wb`. Their `CharacterRoster` leases and logs in through it unchanged, and
  `POST /session` starts a client for a free account when needed.
- **Cost:** a headless client at 1280x720 and 5 fps used 2.42 cores and 2.6 GiB RSS beside the
  full stack on a cx33 (#229). The supervisor refuses `N` above what the host can take and says
  why (open question 5 asks whether 640x360 is acceptable for packet-lane runs).

## Implementation plan

Small PRs, each green on CI and each with its own tests against the fake control port in
`agents/mcp/tests`. A Rust PR also passes the client's gates.

1. **Renames and easy wraps** (`agents/mcp`, docs). Rename every tool in the table above, and
   update descriptions, README, `agents/example` and `agents/omp-example`. Add `run_snippet`
   with `language: "lua"` (results in their text layout). Add `state_summary` (the PR 1 shape),
   `write_scratchpad` and `edit_scratchpad` (their caps, texts and aliases), and
   `read_file`/`write_file`/`edit_file`/`delete_file`/`list_files` over `.lua` paths.
   *Accept:* `tools/list` shows the new names and none of the old ones; schema tests pin each
   parity tool's input schema to the pinned wrath-mcp's; the scratchpad refusals match theirs
   word for word; a write to a loaded module reloads it.
2. **Events alignment** (`agents/mcp`). `recent_events` over UI events with `limit` (clamped
   1–200), `includeMovement`, their fold note and their line format. `read_events` keeps the
   cursor reader. *Accept:* fold tests (an all-ambient buffer says so; `limit` counts after the
   fold); a live headless run shows chat and quest events in `recent_events` with combat-log
   noise folded.
3. **Snippet path: the facade** (Rust `wrathplus-agent`, then `agents/mcp`), as three PRs:
   - 3a: `/wb/health`, `/wb/lease`, `/wb/session`, and `/wb/events` with self, update-object,
     chat, quest and the `WB_SESSION_STATE`/`WB_AREA` events.
   - 3b: actions (`say`, `move_to`, `stop`, `face`, `jump`, the single-opcode actions).
   - 3c: `raw`, the rest of the whitelist, the remaining `WB_*` events and the reattach replay.

   Then `agents/mcp` takes a pinned `@wrathbench/mcp` and serves `language: "typescript"` as the
   default, moving `recent_events` and `state_summary` to the sandbox and adding the program
   surface (`--program`: `.ts` files, `start_routine`, `stop_routine`).
   *Accept:* WrathBench's `infra/smoke/module-slice.ts` passes against our facade (create
   character, in world, say, chat event, logout); its `stub-live-check.json` stub run completes
   against our client with `moduleUrl` set to the facade; a per-opcode JSON test compares the
   facade's shapes with recorded module output.
4. **Multi-character** (`agents/mcp`). The supervisor, `login_character`, `logout_character`,
   `list_characters`, and `character` on the core and routine tools (Lua routed per client;
   TypeScript through the supervisor's facade). *Accept:* two headless clients on two accounts,
   a roll-up and merged feed with "seen by" counts, the cap refusal, and a restart that brings
   the roster back.
5. **Runner tools** (`agents/mcp`, or with #235). `search_reference`, `reflect`, `log_status`,
   `read_log`, `yield`. *Accept:* an unmodified WrathBench episode prompt (`e90`) drives a
   headless WrathPlus client through our server for one episode, with no tool-not-found or
   schema errors in the trajectory. That is #230's "done when".

Contract mode (A3, #232) can land any time after PR 1, since it only switches the extras off.
It is complete only after PR 3, when TypeScript exists.

## Open questions for Shard

1. Is a third-party implementation of `module/PROTOCOL.md` welcome? Would a conformance suite,
   or `module-slice` as one, be the agreed check, and will `protocol` bumps be announced in the
   changelog early enough for us to follow?
2. Can `runner/src/wiki.ts` (and `reflect`, the episodic log) become an exported package, so we
   depend on it rather than port it? The same question applies to the runner's
   `formatStateSummary`, if our `state_summary` should match the runner's HUD rather than
   wrath-mcp's plain rendering.
3. `WB_PORTALS` names the destination map from the server's `areatrigger_teleport` table, which
   a client does not have. Is the facade allowed to omit `toMap`, or to take it from a realm
   module when present (B, [#234](https://github.com/artivus-labs/wrathplus/issues/234))?
4. Lua routines: is a WrathPlus lane where `start_routine` runs a Lua export (a coroutine the
   client resumes each frame) worth comparing, or should routines stay TypeScript-only?
5. How is a client lane labelled in the comparability tuple: TypeScript over a facade on a real
   client versus TypeScript over the module? Is 640x360 rendering acceptable when pixels are not
   observed?
6. Fan-out timing: `login_character` on our side includes a client start (about 45 s on
   lavapipe). Does any episode or runner timeout assume the module's 20 s?
