# Agent console

Every agent at a glance, and each one up close (issue #238). A SolidJS app, built here and served
by the example agent's `dashboard` command, which is the console's one server:

```sh
cd agents/console && bun install          # once
cd ../example && bun run agent dashboard  # http://127.0.0.1:17900, rebuilds the app if its sources changed
```

For work on the app itself, `bun run dev` here serves it with hot reload and sends `/api` to a
running `bun run agent dashboard`. `bun run typecheck`, `bun test` and `bun run build` are what CI
runs.

## What it shows

- **Agents**: every agent in the shared registry (the Manager's Agents page and
  `bun run agent add`). Up to 12 it opens on cards, above that on a dense table; the choice, the
  sort and the grouping are remembered. Filter (playing, needing attention, offline), search, group
  (run, harness, model, state, zone) with totals per group and overall. Click a column to sort by
  it, again to reverse it, shift-click to add a further sort key. Only the rows in view are drawn,
  so a 40-agent raid or a 100-agent event scrolls the same as three agents.
- **An agent**: its state, place, health and power, target, what its planner last said, and what
  it sees: the client's frames live, through the server (its `/stream`, about 30 fps; a client
  built before the stream is polled for screenshots, about 9 fps; the rate and size shown are the
  frames the page actually showed). *Record* on the live frame makes an MP4 of it, listed under
  *Recordings* to play, download or delete. *Overview* adds its recent activity; *Planner
  log* is the harness's log, newest first: searched (matches marked), filtered by kind (planner,
  thinking, tool calls, wake-ups, game events, deaths, levels, quests, turn ends, notes), paged
  back with "Older lines", and kept current while open. A run of identical lines written one after
  another (a game event repeated forty times) shows as one line with its count, in the log, the
  activity and the feed alike. *Quests & plan* has the quest log (the client's `/quests`, else the
  scorecard's newest sample: ids only) beside the planner's plan (the example harness's to-dos and
  session goal, OMP's `notes/plan.md`). *Rules* lists every rule the planner set itself, grouped
  by lineage (a rule and its revisions): its why, when it was first set, its revisions and keeps
  (the last reasons, its drop-if), what it has cost since (or while it stood), and the line the
  agent itself reads at each review; revised and dropped rules are struck through with why.
- **Maps** (beside the list, and on an agent's Overview): each agent placed from its client's
  `/status.world` on the world map art your own install provides. On the landing: continent tabs
  with counts, markers in their state's colour; markers closer than 30 px join a ring showing their
  state mix and count, and clicking one zooms in and filters the list to its agents (the chip in
  the toolbar clears it); the blood elf and draenei starting lands (map 530, off Outland's art) and
  instances are listed as not on a map there, though their zone map shows them; past 5x zones with agents get their own art; hovering a row or card
  lights its marker and the other way round. On an agent's page: its zone, the agent with its
  facing, what its client sees around it (only for the agent and map it was asked on: switching
  either drops it, and a late or misplaced answer is ignored) (`/nearby`: players, friendly, neutral and hostile NPCs,
  quest marks) and the other agents on the same map; drag, wheel or pinch to pan and zoom. The art
  is exported once into a local cache (**Export maps** on the map, or
  `wrathplus maps export --out <cache>`); a client too old to report its position says so.
- **Evals** (`/evals` and `/evals/:id`): leaderboard of every recorded eval run (`northshire-goldshire@1` and custom evals) with driver/model, status, score, quests completed, level, deaths, duration, and spend. Opening a run shows its live MJPEG video stream (while running) with a **Record** button and **Recordings** MP4 clips panel (auto-stopping cleanly when the eval finishes), live zone map (`ZoneMap` with nearby NPCs/creatures), real-time 0–100 rubric breakdown, quest checklist, and a merged activity feed (driver narration + `wrath-session/1` MCP calls + game events). See [docs/EVALS.md](../../docs/EVALS.md).
- **Across agents** (beside the list): the newest planner lines, levels and quests from every
  agent, a death in the last half hour on top in red.
- **Numbers per agent**: XP per hour, deaths and quests handed in this session; spend this
  session, today (since local midnight) and all time, with the table, cards and totals showing the
  one picked under *Spend* (this session unless changed; remembered). **All time** means every
  call recorded in the harness's log files as they are now (`usage.jsonl`; the example harness's
  session logs): a log file deleted or replaced takes its records with it, so it is not a
  historical ledger.
- **States**: *offline* (nothing listening on the agent's control port), *stale* (the port is up but
  `/status` does not answer within 1.5 s; the last known state is shown greyed), *logging in*,
  *dead*, *in combat*, *in world*. Always an icon and a word, never colour alone.

A value the harness has not measured shows as "–" and counts as nothing in the totals.

## How it is put together

- `agents/example/src/dashboard.ts` is the server (127.0.0.1 only): it reads the registry through
  `manager.ts`, asks each client's control port for `GET /status` with the agent's token, and
  proxies the client's `GET /stream` (MJPEG) for the live frame, `GET /screenshot?format=jpeg` for
  a client without one (`server/video.ts`). Tokens stay on the server; nothing sent to the page
  holds one.
  - `GET /api/agents`: every agent (`src/lib/types.ts`, `AgentSummary`), with the client's
    `/status` body verbatim.
  - `GET /api/agents/:account`: one agent.
  - `GET /api/agents/:account/frame?scale=0.5`: one JPEG frame, with the client's `X-Agent-Frame`.
  - `GET /api/agents/:account/stream?scale=1&fps=30&quality=75`: the client's `/stream`; 404 with
    `fallback: true` for a client without one.
  - Recordings (`server/recordings.ts`): `POST /api/agents/:account/record` `{seconds?, scale?}`,
    `POST …/record/stop`, `GET …/recordings` (clips and the recording running),
    `GET …/recordings/:name[?download=1]` (byte ranges), `DELETE …/recordings/:name`. The stream
    goes into ffmpeg (`WRATHPLUS_FFMPEG`, else the PATH or Homebrew's) as H.264 MP4, yuv420p,
    faststart, at a constant 30 fps laid out from the frames' own times. A stall repeats the last
    frame, at the end too (to the duration or the stop, reported as `stalled` seconds), and a
    stream that ends early is reported. A client without `/stream` is recorded from polled
    screenshots (about 9 a second; a client restart starts a new session).
    Clips are `recordings/<agent>/<UTC time>.mp4` in the state home; one recording per
    agent, at most `WRATHPLUS_RECORD_MAX_SECONDS` (default 600) each, none started with under
    1 GiB free. Stopping the server finishes the clips running. From a terminal:
    `bun run agent record <agent> [--seconds 30] [--out clip.mp4] [--scale 1]`.
  - Evals (`server/evals.ts`, `server/eval-live.ts`, `server/recordings.ts`): `GET /api/evals`, `GET /api/evals/:id`, plus live-only proxies while a run is active (`GET /api/evals/:id/status`, `/frame`, `/stream`, `/nearby`, `/activity`) and clip recording (`POST /api/evals/:id/record`, `POST …/record/stop`, `GET …/recordings`, `GET …/recordings/:name[?download=1]`, `DELETE …/recordings/:name`), stored under `<state home>/evals/<run-id>/recordings/`. Client URLs and token-file paths live in server-private `client.json` (loopback origins only) and are never sent to the browser.
  - `GET /api/harnesses`: the harnesses and their models, for the New/Edit drawer.
  - Changes (`agents/example/src/console-api.ts`): `POST /api/agents` (the launcher's
    `wrathplus-manager agents add`, then the agent's `agent.json`), `PUT /api/agents/:account`
    (its `agent.json`), `DELETE /api/agents/:account` (`agents remove`, `deleteFiles` opt-in;
    refused while its client answers); `POST`/`PUT`/`DELETE /api/attached[/:id]` for clients started
    elsewhere. They need the console token the server writes into the page, the console's own
    `Origin` and a JSON body; see DESIGN.md 4.1. The launcher binary is `WRATHPLUS_MANAGER`, else
    a release or debug build in the Manager's target folder
    (`cargo build --release -p wrathplus-manager`).
  - `GET /api/agents/:account/log?q=&kinds=&before=&after=&limit=`: a page of the harness's log,
    newest first (`LogPage`), each run of identical consecutive lines folded into one with
    `count`, `from` (its oldest seq, the next `before` cursor) and `first`. `before` pages back; `after` pages forward: the earliest matching
    lines newer than it, up to `limit`, with `more` and the next `after` cursor, so a follower
    drains every new line before moving on; a run that grew since the last poll comes back as its
    new lines marked `joins`, to add to the line already shown. `epoch` changes when lines already served were
    withdrawn (a log file was replaced) and `incarnation` at each server start: either means load
    afresh.
  - `GET /api/agents/:account/metrics`, `GET /api/agents/:account/notes` (to-dos, rules, plan,
    journal, session goal, score windows) and `GET /api/feed?limit=`.
  - `GET /api/agents/:account/rules` (`server/rules.ts`): every rule by lineage, with its keeps
    and its cost from the scorecard's samples (agents/mcp's `costFromSamples` and `ruleLine`, as
    the reflections use them): the example harness's `rules.json`, `-- rule:` lines in module
    headers (the `scripts` folder beside the judge folder) and OMP's `notes/rules.md`, found by the
    same path resolution the log adapters use (`server/paths.ts`: named paths win, then the harness's
    defaults, e.g. `<state>/home/Agent/judge`). A revision carries two costs: from its lineage's
    first set (`cost`, as the reflection counts it) and its own wording's span (`own`).
  - `GET /api/maps` (`server/maps.ts`): the map cache (`$WRATHPLUS_MAP_CACHE`, else
    `<state home>/cache/maps`), its `worldmaparea.json` and the export's state;
    `GET /api/maps/art/<Name>.png` one map's art, only by a name the index lists with art;
    `POST /api/maps/export` (a guarded change) runs the client's `maps export --out <cache>` with
    the Manager's install (`WRATHPLUS_CLIENT`, `WOW_DATA` override), one at a time.
  - `GET /api/agents/:account/nearby?yards=` (`server/nearby.ts`): the units and players around the
    agent from its client's `GET /nearby` (game objects left out); a client without the route says
    `unsupported` (its 404 believed for five minutes).
  - `GET /api/agents/:account/quests` (`server/quests.ts`): the client's `GET /quests` when it
    has the route (`{count, quests}` as `crates/wrathplus-agent/src/console.rs` answers it; its
    `error` is passed on); a 404 is believed for five minutes, and meanwhile (or while the client does not
    answer) the quests come from the scorecard's newest sample, ids and completion only.
  - Everything else is the built app, with its routes falling back to `index.html`.
- `server/` reads the harness logs (`server/harness.ts` hooks into `dashboard.ts`): one adapter per
  harness kind turns its files into one event shape (`{agent, at, kind, text}`) and one metrics
  shape, tailing each file from where it last stopped and keeping only the newest 5,000 events per
  agent (older lines stay in the files). Each total is kept per file: a file that is replaced (new
  inode), truncated, rewritten in place (its first bytes change) or removed takes its events and
  its share of every total with it, and is read again from the start, so a reread never counts a
  record twice. The rewrite check looks at the first 256 bytes only: it is made for append-only
  logs, and an in-place edit further in that keeps the size is not noticed (`server/tail.ts`).
  - **example** (`agents/example`): `notes/sessions/*.jsonl`; spend is the Agent SDK's running cost
    at each turn's end; to-dos, rules and score windows from `todo.json`, `rules.json`,
    `reflections.jsonl`.
  - **omp** (`agents/omp-example`): the state folder's `launcher.log` (or the `agent.log` its run
    script tees), `usage.jsonl` (cost per model call) and `work/notes/` (plan, journal, rules).
  - XP/h, deaths and quests come from the shared scorecard's samples (`agents/mcp`, the judge
    folder) when there are any, scored as the judge scores them; else from the example harness's
    reflections; else deaths from the log.
  - Where an agent's logs are (`server/log-source.ts`, the contract shared with the agent records and the Attach form):
    `logs: { kind: "example" | "omp", paths: { notes?, state?, log?, usage?, judge? } }`, stored in
    `agents/<ACCOUNT>/agent.json` and on each `console/attached.json` entry, and handed to the
    adapters as the dashboard target's `logs`; a launcher agent with none falls back to the
    example harness's notes in its folder (`<state home>/agents/<ACCOUNT>/notes`).
  - The page polls (`src/lib/logfeed.ts`: forward from the last seq it has, drained page by page,
    one poll at a time, unique by seq) rather than holding a stream open: the console already
    polls, and the adapters only touch the files when asked.
- `src/lib/fleet.ts` holds the sorting, filtering, grouping and totals (unit-tested); the table
  (`src/components/FleetTable.tsx`) and the cards only draw what it returns.
- One hand-written stylesheet on tokens (`src/styles.css`). Neutrals and the blue accent follow
  WrathBench's dashboard so the two can sit side by side; gold is ours; the game's class colours
  are the only identity colours; status colours are reserved. Fraunces for display headings,
  Inter for the interface, JetBrains Mono for code and times, all bundled (OFL), so the console
  works offline.

Agents are config-first: `agent.json` beside each agent's secrets, `console/attached.json` for
attached clients and `runs/<run>.json` for eval runs, all under the state home (DESIGN.md 4.3).

The maps' projection, view maths and canvas drawing are adapted from WrathBench's dashboard map
(MIT, Copyright (c) 2026 Mark Beukers; `third_party/wrathbench/` has the licence and what was
taken): `src/lib/map/worldmap.ts`, `src/lib/map/mapview.ts`, `src/components/MapCanvas.tsx` and the
unit drawing in `src/components/ZoneMap.tsx`.

Next, each its own PR: Start/Stop and run editing, then scores.
