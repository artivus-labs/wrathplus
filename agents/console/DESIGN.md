# WrathPlus agent console: design (E1, issue #238)

Status: design reviewed by Shannon on 2026-11-30; decisions recorded in section 0. Slices 1,
2 and 4 to 8 are built (section 5). The design was drawn as a separate, uncommitted mockup (a SolidJS
SPA on a fixture-backed server: the two live agents plus an invented 40-agent raid eval and
20-agent battleground, to design for scale). This file is the text of that design, kept current as
slices land; game-derived files (map art, frames, captures, screenshots) are never committed.

## 0. Decisions (2026-11-30)

1. **SolidJS + Vite**, and **one server**: the console replaces `agents/example/src/dashboard.ts`
   in place (section 4.1).
2. **Config-first agent records**: a per-agent config file is the source of truth and the UI edits
   it; attached (externally run) agents go in a console-owned list (section 4.3).
3. **Accounts through `wrathplus-manager`'s CLI** (an `agents` subcommand), never reimplemented in
   TypeScript.
4. **Map art** is exported locally wherever the client is launched, into a local cache; never
   shipped. Painted maps first.
5. **Read-only control-port routes** for the console (`/nearby`, `/quests`, and what else it needs):
   for the dashboard, not the agent, and served under contract mode too.
6. **Bench tab** stays a placeholder; Shannon will raise WrathBench's embed mode with Shard.
7. **Fraunces** for display headings, for now.
8. **Spend is per agent, visible and sortable**, and the landing page **scales to 40–100 agents**
   (raids, battlegrounds, eval runs): dense sortable rows, grouping with totals, a map that copes
   with dozens of markers (section 2.1).

## 1. Who it is for, and the main flow

The person running agents wants, in order: **is anything wrong?** (dead, stale, crashed must
stand out without reading); **where is everyone and how is each run going?** (location, level,
XP/h, deaths, spend, per group); **what exactly is this one doing, and why?** (its view, map,
plan, log, rules).

```
Agents (landing)  ──row / card / map marker / feed──▶  Agent (detail, tabbed)
   │  New agent (drawer: writes a config)                │  Edit (drawer), Remove (dialog)
   │  ⋯ Edit / Remove                                    │  Start / Stop
   └─ Bench (placeholder)                               └─ Overview · Planner log · Quests & plan ·
                                                           Rules · Scores · Settings
```

Routes: `/`, `/agents/:id?tab=…`, `/bench`. Tab state is in the URL.

## 2. Page specs

### 2.1 Landing: Agents

- **Header**: realm, title, KPIs over every agent (playing n/N, need attention, XP/h, deaths,
  spend) and **New agent**.
- **Toolbar**: search (name, account, group, character, zone, class, race, model, harness; `/`
  focuses it), filter with counts (All, Playing, Attention, Offline), **Group by** (run / raid /
  party, harness, model, state, zone, none), the sort control in the cards view, and the
  cards/rows switch.
- **Default view by count**: cards up to 12 agents, rows above that; once the user picks one, it is
  remembered (localStorage), as are sorts and grouping.
- **Rows (the fleet table)**: columns State, Character (class dot, name, level, race, class), Group
  (hidden when grouping by group), Zone (subzone · zone), Health (bar + %), XP/h, Deaths, Quests,
  Spend, Model, Seen. Click a header to sort by it (again to reverse); **shift-click adds a further
  sort key** (numbered ▲▼ marks); numbers sort biggest first. Group headers collapse and carry
  their count, a state breakdown (playing, combat, dead, stale, offline) and summed XP/h, deaths,
  quests and spend; a sticky footer totals everything shown. Rows are **virtualised**: only those
  in view (plus a margin) are in the DOM, so 100 or 1,000 rows scroll the same. Row height 40 px.
- **Cards** (small fleets): class sigil, character name (registry name beside it when different),
  level/race/class, state badge, subzone and zone, target, health and power bars, the planner's
  last line, model chip, XP/h, spend, last seen, `⋯` menu. Grouped like the table, each group with
  its header totals. Coloured edge for dead, combat, stale.
- **World map** (right): continent tabs with agent counts. Markers closer than 30 px **cluster**
  into a ring showing the members' state mix as a conic gradient with the count inside; hovering
  shows the cluster's group and state counts. **Clicking a cluster zooms to it and selects its
  agents**: the table filters to them (a "40 on the map · Raid eval r3" chip clears it). Zooming
  in splits clusters; past 5× each zone with agents gets its own painted art laid over its world
  rect (blended at the edges), and at the deepest zoom nothing clusters. Single markers show
  labels only while there are few; with many they are dots that label on hover. **Hovering a row
  or card highlights its marker, or the cluster holding it**, and hovering a marker highlights its
  row. "Whole continent" resets.
- **Across agents**: the newest planner lines and notable events (deaths first, in red).
- **Empty state**: what an agent is, **Create your first agent**, and that launcher-made and
  eval-config agents appear here too.

### 2.2 Agent detail

Unchanged from the first review: degraded-state banners (stale, offline) with "last known"
greying; header (sigil, name, badge, level/race/class, place and coordinates, agent/account/
port/harness/model/uptime, Start/Stop, Edit); stat strip (health and power, target, XP/h, kills ·
deaths · quests, spend and turns); tabs Overview (live frame, activity timeline, zoomable zone
map with nearby agents/players/NPCs, Now, quests), Planner log (search, kind toggles), Quests &
plan, Rules, Scores (preview), Settings. **Raw view** is dropped: the client's own `/view` page
carries its token, so the console does not link to it.

### 2.3 CRUD

New/Edit share a drawer that edits the agent's config (name, harness, model, goal; account
preview uses the launcher's rule `AGENT<NAME>`, but the CLI decides). New runs
`wrathplus-manager agents add` and then writes `agent.json`; it opens the new agent's Settings.
Edit cannot rename (a new name is a new account). Remove asks first; deleting the agent's files is
an opt-in checkbox. Removal fails closed: only a confirmed stopped agent goes, meaning a refused
connection on its control port and no live harness process (`running.json`'s pid). A client that
answers, a port that accepts but does not answer, a timeout or a live harness all refuse with the
reason; the dialog says to stop it first (the console has no Start/Stop, and no force, yet). Agents that belong to an eval run show their run; the
drawer locks their harness fields and the server refuses the edit (409), pointing at
`runs/<run>.json`, rather than diverging one member (section 4.3).

**Attach** (header button and empty state) records a client started elsewhere: name, control port
(`http://127.0.0.1:<port>` or `localhost`; the console sends that address a token, so loopback
only for now), the full path of its token file, its harness kind and its log paths by name
(section 4.3): example needs the notes folder (state and judge optional); OMP needs the state
folder or the agent log (usage, notes, judge optional); None has no logs. Edit changes the
record; Remove becomes **Forget**, which only drops the record.

The detail page has two tabs for now, Overview and **Settings** (`?tab=settings`): the saved
settings as the agent launches with them (account, port, harness, model, goal, each marked when it
comes from the run or the harness's default; run, folder, log paths; for an attached client its
address, token file, harness and log paths) with Edit, and a Remove/Forget panel. The other tabs arrive with their
slices.

### 2.4 Narrow widths (390 px)

One column; a List/Map toggle replaces the side map. The table keeps State (a dot), Character,
Health and Spend, with group headers and totals. The detail page reorders to frame → Now → map →
activity → quests.

## 3. Visual language

- **Neutrals and accent are WrathBench's** (near-black slate, accent `#7aa2f7`), so a framed Bench
  tab reads as one app. **Gold** `#d9b26a` is ours (brand, active tab, selection, rule numbers);
  the **game's class colours** are the only identity colours.
- **Status colours are reserved**, always with an icon and a label: in world `#9ece6a` (pulse),
  combat `#e0af68` (swords), dead `#f7768e` (skull), logging in `#7dcfff` (door), stale `#a49bd0`
  (clock), offline `#6b7482` (unplugged). Cluster rings use the same tones.
- **Type**: Fraunces (display only), Inter (UI, tabular numbers), JetBrains Mono (tool calls,
  events, times); all OFL and bundled. Scale (rem): 11, 12, 13, 14, 16, 20, 28, 36.
- **Surfaces** `#0f1216` / `#13171c` / `#181c22` / `#1e232a`; lines `#262c35` / `#323945`; ink
  `#e4e8ee` / `#b4bcc8` / `#858f9e` / `#5b6472`. 4 px spacing scale; radii 6 / 10 / 14.
- **Map art** quietened (desaturated, darkened, vignetted) so markers carry the contrast.
- **Charts**: one series and one axis per chart, a 2 px accent line, recessive grid, crosshair
  readout.

## 4. Architecture

### 4.1 One server: the console replaces `dashboard.ts`

Today `bun run agent dashboard [--port 17900]` (agents/example) serves a page of iframes, one per
running client, each pointing at the client's own `/view?token=…`, plus `/api/agents` built from
the shared registry (`manager.ts`: `loadAgents`, `tokenOf`, `answering`, `runningOf`) and each
agent's newest session lines (`recentLines`).

**Reused, unchanged in role:**

- The **entry command and port**: `bun run agent dashboard [--port 17900]`, 127.0.0.1 only.
- The **server module**, `agents/example/src/dashboard.ts`, and its registry reads through
  `manager.ts` (`loadAgents`, `tokenOf`, `answering`, `runningOf`, `agentDir`) and
  `recentLines`.
- The **frame path**: the control port's `/screenshot` JPEG stream, which `view.html` already
  polls with three requests in flight. The console's frame loop does the same, but through the
  server (`GET /api/agents/:id/frame?scale=` → the client's `/screenshot?format=jpeg`), so the
  token stays server-side.
- `/api/agents` stays the list endpoint, its shape extended (below).

**Removed:**

- The inline HTML/JS page in `dashboard.ts` and its iframes of `/view`.
- The `view` field in `/api/agents` (a URL with `?token=` in it): nothing sent to the browser
  contains a token any more.

**Added:** the Solid app in `agents/console/` (its own package, lockfile, typecheck and tests,
like `agents/mcp`), built to `agents/console/dist`, which `dashboard.ts` serves with an SPA
fallback. If `dist` is missing or older than the app's sources, `dashboard` builds it first (when
the package is installed) or says the one command to run. `/api/agents/:id` (detail),
`/api/agents/:id/frame` and later the CRUD, events and map routes are added to the same server.
The client's own `/view` is untouched and still serves a single client without the console.

When the OMP adapter arrives (slice 4) the server is no longer example-specific; it can then move
to `agents/console/server/` with `dashboard` delegating to it, still one server on one port.

Security: the server reads token files and calls control ports itself; nothing it sends the page
holds a control-port token. Any page in the same browser can reach 127.0.0.1, so (slice 2, in
`agents/example/src/console-api.ts`):

- every request must carry `Host: 127.0.0.1:<port>` or `localhost:<port>` (else 421), against DNS
  rebinding;
- each server start makes a random console token and writes it into the served `index.html`
  (`<meta name="console-token">`, `Cache-Control: no-store`); other origins cannot read the page;
- every mutating route needs that token in `X-Console-Token` (constant-time compare), an `Origin`
  of the console itself, and `Content-Type: application/json` (a form cannot send it, and a
  cross-origin JSON request needs a preflight the server never grants); bodies are capped at 16 KB
  and every field is validated; responses never echo a token.

`bun run dev` (Vite) gets no token, so it is read-only.

Badge derivation (one function, unit-tested): `offline` without a client process or answer;
`stale` when the last answer is over 30 s old; `login` when not in the world; then `dead`,
`combat`, `world`.

### 4.2 `/api/agents` shape

```ts
{ id, source, name, account, port, url, group, run,     // registry or attached.json, + runs/
  settings, effective, logs, folder, attached,          // agent.json harness; resolved; logs
  harness: { kind, model, goal, started },              // running.json, else effective
  badge, running, seen, status,                         // last good /status body, verbatim
  session: { xpPerHour, deaths, kills, quests, cost, turns },  // harness adapter (later slices)
  last: { at, text } }                                  // newest planner line
```

### 4.3 Config-first agent records

- **Per-agent config**, `<state home>/agents/<ACCOUNT>/agent.json`, is the source of truth for
  everything about an agent except its secrets:
  `{ name, character: { name, race, class }, harness: { kind, model, goal, options }, contract,
  group: { kind: "eval" | "raid" | "party" | "bg", id, label }, budget, notes }`.
  The UI's New/Edit drawer writes it (atomically, preserving keys it does not know); the
  harnesses read it as their defaults; nothing else stores these values.
- **Effective settings** are decided in one place, `effectiveSettings` (agents/example/src/
  agent-config.ts), used both by the console to show them and by the example launcher
  (`bun run agent run`) to run them, so what the console shows is what launches. Layers, each over
  the last: the harness's defaults; `agent.json`; the run template (`runs/<run>.json`) for a run's
  member, so members stay alike whatever their own files say; then launch flags. A layer's model
  and goal count only when its kind is the effective kind; each value carries its source. OMP's
  launcher does not use it yet.
- **Log sources** (one contract, `agents/console/server/log-source.ts`, shared by the forms, the
  server's validation, the records and the log adapters):
  `logs: { kind: "example" | "omp", paths: { notes?, state?, log?, usage?, judge? } }`, named
  fields, never a list. Stored as `logs` in a launcher agent's `agent.json` and on each attached
  entry; the server's targets carry it as `target.logs` for both. Without one, a launcher agent's
  example notes folder is found by its place.
- **Eval and training runs** are configs too (`<state home>/runs/<run>.json`: a template and a
  roster, e.g. 40 raid members):
  `{ label, kind: "eval" | "raid" | "party" | "bg" | "training", template: { harness }, members:
  [account or attached id, ...] }`, the run's id being its file name. The run tooling writes one
  `agent.json` per member with `group.kind = "eval"`; the console reads the runs for grouping (a
  member's `group` is its run's label) and refuses per-member harness edits, which go to the run
  config (a run's members stay identical by design). Editing a run in the console comes with the
  slice that runs evals.
- The shared `agents.json` list keeps its current shape (`name, account, port`); the launcher
  rewrites it whole and would drop any new field, which is why the config is a separate file.
- **Attached agents** (clients started elsewhere, like today's two) live in
  `<state home>/console/attached.json`: `{ id, name, url, tokenFile, logs? }` (`logs` as below),
  no account management; Remove only forgets them. Ids are lower case (from the name), so one never
  equals a launcher account.
- **Accounts and secrets**: `wrathplus-manager agents list | add <name> [--port N] | remove <name>
  [--delete-files]` (`crates/wrathplus-manager/src/agents/command.rs`) does the realm admin-port
  work, the 0600 secrets, the port and the registry, and prints one JSON document (a result or
  `{"error"}`; exit 0, 1 failed, 2 usage); secrets never reach its output or a command line.
  Every change (the CLI's and the Manager's Agents page's) holds an exclusive OS lock on
  `agents/agents.lock` from reading the registry through the realm account, the secrets and the
  port to publishing it, so concurrent adds and removes take turns; the registry is published by
  writing a temporary file and renaming it over `agents.json`, so readers never see part of it. The
  console runs it with `--repo <checkout>` (the binary: `WRATHPLUS_MANAGER`, else a release or
  debug build in the Manager's target folder); `bun run agent add` uses it too. The example
  harness's TypeScript account code is gone, so there is one implementation.

### 4.4 Harness log adapters

Interface per harness kind: `lines(since)`, `todos()`, `rules()`, `scores()`, `usage()`,
`running()`. **example**: `notes/sessions/*.jsonl`, `todo.json`, `rules.json`,
`reflections.jsonl` (score windows), `running.json`. **omp**: `agent.log` text lines,
`usage.jsonl` (model, tokens, cost), `work/notes/plan.md` and `journal.md`. **none**: game events
only. Score windows and the judge ledger are read through `agents/mcp`'s `scorecard.ts`/`judge.ts`.

As built (slice 4, `agents/console/server/`): each adapter tails its files and keeps the newest
5,000 events per agent, normalised to `{agent, seq, at, kind, text}` (kinds planner, thinking,
tool, wake, event, turn, death, level, quest, note), and one metrics shape `{xpPerHour, deaths,
quests, spend: {session, today, lifetime}, turns}`. XP/h, deaths and quests come from the
scorecard's samples, else the example harness's reflections, else the log. The adapters read the
target's `logs` (`server/log-source.ts`, section 4.3), and a launcher agent with none falls back
to the example notes in its folder. Live updates poll forward from a cursor
(`/api/agents/:id/log?after=`), drained until caught up; a cursor belongs to the server
incarnation that issued it.

**Spend periods.** *Session*: the harness's current planner session. *Today*: since local
midnight. *All time* ("lifetime"): every record in the harness's log files **as they are now**
(`usage.jsonl` for OMP, the session logs for the example harness). Totals are kept per file, so a
log file that is deleted, truncated or replaced takes its records out of every total (and a
reread never counts one twice). All time is therefore not a historical ledger: rotating a log
away lowers it. The table shows session spend unless the user picks another period.

### 4.5 Read-only control-port routes (Rust, `crates/wrathplus-agent`)

For the console, not the agent, and served under contract mode like `GET /status`, with the same
bearer token (as built in slice 5, `crates/wrathplus-agent/src/console.rs`):

- `/status` gains `world: { map, x, y, z, facing, area_id, zone_id }` (`null` out of the world):
  the map id, world position and facing from the world snapshot, `area_id` the finest
  `AreaTable.dbc` area under the player (the client's `GetAreaID`) and `zone_id` its zone (the
  area's parent, itself at the top). This part reads no Lua.
- `GET /nearby[?yards=N]` returns `{ me, yards, total, truncated, cinematic, objects }`: the
  objects the client knows within `N` yards (100 by default, at most 1,000), nearest first, at
  most 300, each with the fields `AgentNearby` gives the agent (`guid, kind, name, level, x, y, z,
  distance, reaction, dead, npc, quest, …`). Read from the snapshot on the port's own thread; the
  game loop is not asked.
- `GET /quests` returns `{ count, quests: [{ id, title, level, tag, group, daily, header,
  complete, failed, objectives: [{ text, type, done }] }] }`: the whole log, quests under a
  collapsed header included. It runs the stock quest-log bindings by index in the UI's Lua,
  outside the agent's port calls and unlogged, so nothing is selected, folded or seen by the
  agent's modules.

The console never runs Lua of its own on an agent.

### 4.6 Map art

`WorldMapArea.dbc` gives each continent and zone map its art folder and world rect; zone fraction
→ world → any other map of the same `map` id. Art is `Interface\WorldMap\<Area>\<Area>1..12.blp`
(4×3 tiles, top-left 1002×668 used), decoded with `wrathplus-mpq` + `wrathplus-blp`: a throwaway
exporter did 18 maps in about a second. The client, wherever it is launched, exports into a local
cache (`<state home>/cache/maps/<Area>.png` + `worldmaparea.json`) with `wrathplus maps export`;
running it on first need (the launcher, the console) is a later slice. Never shipped, never
committed. Painted maps first; WrathBench's minimap canvas (MIT, `mapview.ts`) later if close zoom
and trails prove worth it, with credit.

**As built (slice 6, `crates/wrathplus-formats/src/world_map_art.rs`):** `wrathplus maps export
[--out <dir>]` reads the user's own install (`WOW_DATA`, else the client's usual places, with the
client's data profile) and exits; it opens no window and does not log in. The default folder is
the client's state folder (`wrathplus-config`, or `$WRATHPLUS_HOME`) under `cache/maps/`, which is
git-ignored; `--out` puts it anywhere else. The cache layout:

```
<state home>/cache/maps/
  worldmaparea.json     { version: 1, width: 1002, height: 668, maps: [ ... ] }
  <Name>.png            one per map with all twelve tiles, 1002×668, RGBA, unaltered art
```

Each `maps` entry is one `WorldMapArea.dbc` row, in file order: `{ id, name, map, area, kind,
continent, left, right, top, bottom, image, source }`. `id` is the row id, `map` the `Map.dbc` id,
`area` the `AreaTable.dbc` zone (0 for a continent), `kind` `"continent"` or `"zone"`, `continent`
the art name of the same map's continent row. `left`/`right` are world **y** and `top`/`bottom`
world **x** at the image's edges, so a world point `(x, y)` is at pixel
`((left − y) / (left − right) × width, (top − x) / (top − bottom) × height)`. `image` is the PNG's
file name, or `null` for a row without art (instance floor maps and the like); `source`
fingerprints its tiles. A second run decodes nothing whose tiles and PNG are unchanged, and
rewrites the index only when it differs (files are written under a temporary name and renamed).
The console's quietening (desaturate, darken, vignette) is applied when drawing, not in the cache.
The cache's folder is `$WRATHPLUS_MAP_CACHE` when set, on both sides (the client's
`local_state::map_cache_dir`, the console's `server/maps.ts`), else `cache/maps` under each side's
state home. Those agree for a dev checkout (the client resolves a linked worktree to its primary
checkout, as the console's `stateHome` does), but not for a client run under an agent's own
`$WRATHPLUS_HOME` or an installed binary whose build resolves another checkout; so the console's
own export always passes `--out` with the folder it reads.
Art the install holds but cannot read (a corrupt archive, a malformed tile: not twelve 256×256
tiles) is a failure, named with its reason, and the command exits 1; an earlier export's PNG of it
stays in the index. Missing art (instance floor maps) is the expected "without art".
An export holds an exclusive OS lock on `<cache>/.export.lock` for its whole run, so exports into
one cache (by hand, the console's Export maps, two installs or profiles) take turns and never
leave a set of PNGs and an index from different runs; the second says it is waiting. The OS drops
the lock when its holder exits.

**As built (slice 7, `server/maps.ts`, `server/nearby.ts`, `src/lib/map/`, `src/components/`):**
the console serves the cache read-only (`GET /api/maps`: the folder, its index and the export's
state; `GET /api/maps/art/<Name>.png`, only names the index lists with art) and, when it is
missing, offers **Export maps** (`POST /api/maps/export`, a guarded change: the client binary the
Manager would launch, on its install, one export at a time). Both maps draw in one world-pixel
space per map id, WrathBench's minimap grid (`worldmap.ts`, MIT, `third_party/wrathbench/`): the
painted art is laid over its world rect, which puts every point where the exporter's formula does
(`tests/map.test.ts`), and a minimap tile source can be added as another `GroundSource` on the same
grid. Two canvases (the art, redrawn only when the view or an image changes; the marks, when one
moved half a pixel), DOM buttons for agents and clusters over them. The landing's map is section
2.1 as designed, with one limit: an agent is placed on its map id's continent art only where that
art covers it, so the blood elf and draenei starting lands (Eversong, Ghostlands, Azuremyst,
Bloodmyst: map 530, but outside Outland's art; the game draws them on Eastern Kingdoms and
Kalimdor through `WorldMapTransforms.dbc`, which the export does not carry) and instances are
listed under "Not on a map" there. Their own zone map on the agent page still shows them. The agent page's map shows the zone under the player (`world.zone_id`, else the
smallest zone whose art holds it, else the continent), the agent with its facing, `/nearby`'s
units and players (120 yd, every 2 s while the page is shown; players who are console agents
are drawn as agents), and the other console agents on the same map; it follows the agent only when
it leaves the middle. `/nearby` answers belong to the agent and the map they were asked on
(`src/lib/map/nearbyfeed.ts`): a switch of agent or map drops what is held (and the hovered unit),
an answer to a request made before the switch is discarded when it lands, and one whose
`/nearby.me` is on another map or more than 60 yd from the status position is not applied; an
agent going offline or stale clears it. The marks redraw when any unit's look changes (name, class,
reaction, liveness, quest mark) or a mark moves half a pixel. The art images are shared by every
map on the page, each told when one lands, and a failed image is retried (2 s, doubling to a
minute) while a map still wants it. A client without `world` in `/status` gets no map and says why; one without
`/nearby` (404, believed five minutes, as `/quests`) shows agents only.

### 4.7 Bench tab

A placeholder until WrathBench has an embed mode (Shannon to raise with Shard) and our clients
write their session records (A2).

### 4.8 Charts (later)

Scores tab: per agent small multiples over score windows, the judge's verdicts as a strip, tokens
and cost per hour. Across agents: a Runs page and per-group charts (a raid's XP/h spread, deaths
over time), legend plus ≤4 direct labels, a table view.

## 5. Slice plan (each a separate PR to main)

1. **Console skeleton** (this design's first PR): `agents/console` (Solid + Vite) served by
   `dashboard.ts` in place of its page; `/status` proxied with tokens server-side; landing rows +
   cards with sort (multi-key), filter, group and totals; detail header + stat strip; frame
   proxy. Tests for badge, sorting, grouping, totals and the server's routes; CI job.
2. **Config + CRUD** (built): `agent.json`, `wrathplus-manager agents` subcommand,
   New/Edit/Remove, Settings tab, mutating-route guards; `manager.ts` uses the CLI. Attaching
   clients and reading run configs for grouping came along, being cheap. **Start/Stop** moved to
   a later slice (the console cannot stop a client the launcher started; it refuses to remove a
   running one instead), as did the cards' `⋯` menu.
3. **Run configs in the console**: editing a run, a Runs view.
4. **Harness adapters**: example + OMP, planner log, activity feed, session numbers (XP/h, deaths,
   spend), SSE events; server moves under `agents/console/server/`.
5. **Control-port reads** (Rust, built): `world` (with `area_id`, `zone_id`), `/nearby`, `/quests`.
6. **Map export** (Rust, built) into the local cache: `wrathplus maps export` (section 4.6).
7. **Maps in the console** (built): clustered world map with table sync; zone map with nearby
   units; the cache served read-only, Export maps, the exporter's lock.
8. **Quests & plan, Rules tabs** (built): the quest log from the client's `/quests`, falling back
   to the scorecard's newest sample; rules by lineage with keeps and costs (`server/rules.ts`);
   repeated log lines folded with a count.
9. **Launcher link**: Open console / Watch.
10. **Scores tab**, then per-group charts.
11. **Bench tab**, once WrathBench's embed mode exists.

## 6. Open questions

1. Run configs: `<state home>/runs/<run>.json` is defined and read for grouping (section 4.3); does
   the eval harness write it, or keep its own configs and only set `group` in `agent.json`?
2. Should the rows threshold (12) and the 30 s stale cut be settings?
3. ~~Spend: session, lifetime or per day?~~ All three, the table defaulting to session (4.4).
