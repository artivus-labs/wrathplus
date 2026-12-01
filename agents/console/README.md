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
  it sees: the client's frames, through the server.
- **States**: *offline* (nothing listening on the agent's control port), *stale* (the port is up but
  `/status` does not answer within 1.5 s; the last known state is shown greyed), *logging in*,
  *dead*, *in combat*, *in world*. Always an icon and a word, never colour alone.

XP/h, deaths, quests and spend show as "–" until the harness log adapters report them; the
columns, sorting and totals are already in place for them.

## How it is put together

- `agents/example/src/dashboard.ts` is the server (127.0.0.1 only): it reads the registry through
  `manager.ts`, asks each client's control port for `GET /status` with the agent's token, and
  proxies `GET /screenshot?format=jpeg` for the live frame. Tokens stay on the server; nothing sent
  to the page holds one.
  - `GET /api/agents`: every agent (`src/lib/types.ts`, `AgentSummary`), with the client's
    `/status` body verbatim.
  - `GET /api/agents/:account`: one agent.
  - `GET /api/agents/:account/frame?scale=0.5`: one JPEG frame, with the client's `X-Agent-Frame`.
  - `GET /api/harnesses`: the harnesses and their models, for the New/Edit drawer.
  - Changes (`agents/example/src/console-api.ts`): `POST /api/agents` (the launcher's
    `wrathplus-manager agents add`, then the agent's `agent.json`), `PUT /api/agents/:account`
    (its `agent.json`), `DELETE /api/agents/:account` (`agents remove`, `deleteFiles` opt-in;
    refused while its client answers); `POST`/`PUT`/`DELETE /api/attached[/:id]` for clients started
    elsewhere. They need the console token the server writes into the page, the console's own
    `Origin` and a JSON body; see DESIGN.md 4.1. The launcher binary is `WRATHPLUS_MANAGER`, else
    a release or debug build in the Manager's target folder
    (`cargo build --release -p wrathplus-manager`).
  - Everything else is the built app, with its routes falling back to `index.html`.
- `src/lib/fleet.ts` holds the sorting, filtering, grouping and totals (unit-tested); the table
  (`src/components/FleetTable.tsx`) and the cards only draw what it returns.
- One hand-written stylesheet on tokens (`src/styles.css`). Neutrals and the blue accent follow
  WrathBench's dashboard so the two can sit side by side; gold is ours; the game's class colours
  are the only identity colours; status colours are reserved. Fraunces for display headings,
  Inter for the interface, JetBrains Mono for code and times, all bundled (OFL), so the console
  works offline.

Agents are config-first: `agent.json` beside each agent's secrets, `console/attached.json` for
attached clients and `runs/<run>.json` for eval runs, all under the state home (DESIGN.md 4.3).

Next, each its own PR: Start/Stop and run editing, the harness log adapters (planner log, XP/h, spend), the
read-only control-port routes and maps, then scores.
