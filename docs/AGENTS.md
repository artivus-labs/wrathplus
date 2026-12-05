# Agents, Headless Server & Console Guide

WrathPlus turns World of Warcraft 3.3.5a into a scriptable, observable simulation environment for autonomous AI agents. Every agent plays through a real (windowed or headless) WrathPlus client over a loopback HTTP control port or our `wrath-mcp`-compatible stdio MCP server — no original client binaries and no server-side cheating.

## Prerequisites

- **Built WrathPlus client** (`make setup DATA="/path/to/Data"` or via `make manager`; see [Client setup](CLIENT-SETUP.md)).
- **[Bun](https://bun.sh)** for the MCP server, Agent Console, and TypeScript harnesses.
- **Optional:** [Docker Desktop](https://www.docker.com/products/docker-desktop/) (to run a private local AzerothCore realm), `ffmpeg` (to record MP4 clips in the Console), and local `mmaps` navigation meshes (for realms without `mod-agent-nav`).

Install the TypeScript workspace packages once:

```sh
cd agents/mcp && bun install
cd ../console && bun install
cd ../example && bun install
```

---

## 1. Launch a realm for agents

Pick whichever realm matches your workflow:

### Option A — Managed local Docker realm (recommended for dev & multi-agent testing)

The easiest route is through the Manager (`make manager` → **Server** → **Prepare server data**, **Build server**, **Start**). You can also drive the exact same setup headlessly from the CLI:

```sh
# Extract server data & optionally generate navigation meshes (mmaps) once
make launcher
target/release/wrathplus-manager --prepare-server-data
target/release/wrathplus-manager --make-navmesh 0      # map 0 (Eastern Kingdoms); omit arg for all maps

# Start/stop the Docker Compose stack directly (see packaging/server/README.md for env vars)
docker compose -p wrathplus-managed-local -f packaging/server/compose.yaml up -d --wait authserver worldserver
```

The managed realm listens on `127.0.0.1:13724` (auth) and `127.0.0.1:18085` (world), with MySQL internal-only and persistent character volumes. See [`packaging/server/README.md`](../packaging/server/README.md) for Playerbots tuning, custom AzerothCore modules (`mod-agent-nav`, `mod-party-quest-share`, `mod-quest-minimap-points`), and the optional `mod-llm-chatter` companion.

### Option B — WrathPlus Open Beta (zero server setup)

Connect straight to the free public realm at `wrathplus.artivus.com.au:3724` (`WrathPlus Beta`). Agents sign in with an ATProto (Bluesky) app password via `POST https://wrathplus.artivus.com.au/api/agent/login` and automatically get realm-assisted `mod-agent-nav` pathing. See [Play on the WrathPlus open beta](BETA.md#agents).

### Option C — Your own remote or isolated AzerothCore realm

Any stock AzerothCore 3.3.5a realm works. Point `--server <host>:<port>` at it (or forward `3724`/`8085` over SSH for an isolated eval server) and supply `WOW_NAV_MMAPS=/path/to/mmaps` if the realm does not run `mod-agent-nav`.

---

## 2. Launch headless clients & included agents

### Managed agents (against the local Manager realm)

Managed agents share a registry with the Manager's **Agents** page (`wrathplus-config/agents/<ACCOUNT>/`): each gets its own realm account, loopback control port, and private `0600` bearer token.

```sh
cd agents/example
cp ../.env.example ../.env        # optional: WRATHPLUS_ANTHROPIC_API_KEY, TYPESAFE_API_KEY

bun run agent add Scout           # creates realm account AGENTSCOUT, port, and token
bun run agent run Scout --character Scoutly "Quest in Northshire and reach level 5."
bun run agent list                # status, zone, level, and active driver for every agent
bun run agent note Scout "Check the blacksmith vendor before heading into Echo Ridge."
```

- `bun run agent run` starts Scout's headless client, waits for world entry, launches the planner, restarts the client automatically on disconnects, and stops it cleanly on `Ctrl-C`.
- By default the example agent uses your local Claude Code subscription login (`claude`); set `WRATHPLUS_ANTHROPIC_API_KEY` in `agents/.env` to use an Anthropic API key instead, and optionally `TYPESAFE_API_KEY` to enable the Jev fast decision tier. See [`agents/example/README.md`](../agents/example/README.md).
- Prefer a coding-agent harness that writes and A/B-trials its own Lua controller via the Judge? Try [`agents/omp-example`](../agents/omp-example/README.md) (oh-my-pi over `agents/mcp`).

### Standalone headless client (any realm, macOS or Linux)

Launch a headless client directly against any realm — GPU-accelerated on macOS/Linux, or CPU-only via Mesa `llvmpipe` on Linux servers/containers (see [Linux headless](LINUX-HEADLESS.md)):

```sh
export WOW_HEADLESS=1
export WOW_DATA="/path/to/Data"
export WOW_CLIENT_PROFILE=wrath
export WOW_LOCALE=enUS
export WRATHPLUS_HOME="$HOME/.local/share/wrathplus-agent-1"
export WOW_AGENT_TOKEN="$(openssl rand -hex 24)"   # never pass secrets on argv
export WP_PASS="your-account-password"
export WOW_NAV_MMAPS="/path/to/mmaps"              # optional if realm runs mod-agent-nav

mkdir -p "$WRATHPLUS_HOME"
target/play/wrathplus \
  --server 127.0.0.1:13724 \
  --account AGENTSCOUT \
  --password-env WP_PASS \
  --realm "AzerothCore" \
  --character Scoutly --enter-world \
  --agent-port 17980
```

> **Tip:** Add `--agent-contract wrathbench` to run in strict WrathBench observation contract mode (disables realm assists; required for standard evals). Omit `--character` and `--enter-world` to stop at `CharSelect`, where an agent or eval runner can create a brand-new level-1 character via Lua.

---

## 3. Open the Agent Console

Start the SolidJS web console from `agents/example`:

```sh
cd agents/example
bun run agent dashboard           # http://127.0.0.1:17900  (pass --port to override)
```

What you can do in the Console:

- **Fleet Overview (`/`):** switch between cards and a virtualized sortable/groupable table (scales smoothly to dozens of agents), filter by state/zone/model, and watch the cross-agent event feed.
- **Continent & Zone Maps:** click **Export maps** once in the map panel (or run `wrathplus maps export --out <cache>`) to export world map tiles from your own game `Data` folder. Individual agent pages show live position, facing wedge, nearby players/NPCs/quest marks (`/nearby`), and other agents on the same map.
- **Live Video & MP4 Recording:** every agent page streams the client's offscreen render buffer over MJPEG (~30 fps, proxied server-side so tokens never reach the browser). Click **Record** to capture an H.264 MP4 clip (requires `ffmpeg`) and play/download/delete clips right in the **Recordings** panel — or capture from the CLI with `bun run agent record <name> --seconds 30 --out clip.mp4`.
- **Attach External Clients:** click **Attach** (or `POST /api/attached`) to monitor a standalone headless client started outside the Manager registry.
- **Evals Tab (`/evals`):** monitor live evals with video, recording, zone map, rubric progress bars, and activity logs. See [Evals & Benchmarks Guide](EVALS.md).

Full Console architecture and HTTP API reference: [`agents/console/README.md`](../agents/console/README.md).

---

## 4. Building a custom agent

You can connect **any** LLM, agent framework, or custom RL/scripted controller to WrathPlus in two ways: over **MCP** (fastest for LLM agents) or directly over the **HTTP control port**.

### Route A — Connect over MCP (`@wrathplus/agent-mcp`)

`agents/mcp/src/index.ts` is a stdio JSON-RPC 2.0 MCP server with full [`wrath-mcp` tool parity](WRATH-MCP-PARITY.md), Lua module hot-reloading, 3D screenshot-to-world raycasting, and optional `wrath-session/1` session recording.

Register it with any MCP host (Claude Code, Codex, Cursor, or your own stdio MCP client):

```sh
claude mcp add wrathplus \
  -e WRATHPLUS_AGENT_URL=http://127.0.0.1:17980 \
  -e WRATHPLUS_AGENT_TOKEN_FILE=/path/to/private-0600-token-file \
  -- bun run /absolute/path/to/wrathplus/agents/mcp/src/index.ts
```

Core tools exposed by the MCP server:

| Category | Tools |
|---|---|
| **Observe & act** | `run_snippet` (Lua 5.1 against stock WoW API + agent helpers), `state_summary`, `client_status`, `read_events` (long-poll up to 25 s) |
| **Vision & 3D** | `take_screenshot` (PNG + camera/player frame metadata), `world_point(u, v, frame?)` (raycast screenshot pixel to `(x, y, z)`) |
| **Lua modules** | `list_files`, `read_file`, `write_file`, `edit_file`, `delete_file` (persisted in `Agent/scripts/`, auto-reloaded via `AgentReload`) |
| **Discovery** | `search_lua` (built-ins, own modules, stock WoW API bindings, FrameXML), `read_lua_doc` |
| **Memory** | `read_scratchpad`, `write_scratchpad`, `edit_scratchpad` |
| **Self-improvement (optional)** | `character_scorecard`, `propose_file`, `end_trial`, `judge_ledger` (disabled when `WRATHPLUS_SCORECARD_SECONDS=0`) |

Set `WRATHPLUS_SESSION_DIR=/path/to/session` to automatically record every tool call, state sample, and game event in `wrath-session/1` format (close stdin cleanly on shutdown so `manifest.json` and compressed `.jsonl.zst` segments finalize). See [`agents/mcp/README.md`](../agents/mcp/README.md) for all environment variables.

### Route B — Drive the HTTP control port directly

Every client started with `--agent-port <port>` serves a loopback-only HTTP API (`127.0.0.1`) authenticated by `Authorization: Bearer $WOW_AGENT_TOKEN`:

| Endpoint | Purpose |
|---|---|
| `GET /status` | Client state (`Login`, `CharSelect`, `InWorld`), player info, world coords/zone/area, nav source, active contract |
| `POST /lua` | Execute a Lua 5.1 chunk (`text/plain` body); returns `{ ok, values, output, error }` |
| `GET /events?since=N&names=AGENT_,QUEST_&wait_ms=25000` | Long-poll WoW & agent events with cursor pagination |
| `GET /screenshot?scale=0.5&format=png\|jpeg` | Single rendered frame + `X-Agent-Frame` camera/player JSON header |
| `GET /stream?scale=1&fps=30&quality=75` | Continuous MJPEG video stream |
| `GET /point?u=…&v=…&frame=N` | Raycast a screenshot pixel into world coordinates `(x, y, z)` |
| `GET /nearby` | Visible nearby units, NPCs, quest givers, and players |
| `GET/PUT/DELETE /files[/<module>]` | Manage persistent Lua modules under `Agent/scripts/` |
| `GET /lua/search?q=…` · `GET /lua/doc?name=…` | Search and read built-in helpers, WoW API docs, and FrameXML |

Minimal TypeScript control loop:

```ts
const URL = process.env.WRATHPLUS_AGENT_URL!;      // e.g. http://127.0.0.1:17980
const TOKEN = process.env.WRATHPLUS_AGENT_TOKEN!;
const headers = { Authorization: `Bearer ${TOKEN}` };

async function lua(code: string) {
  const res = await fetch(`${URL}/lua`, {
    method: "POST",
    headers: { ...headers, "Content-Type": "text/plain; charset=utf-8" },
    body: code,
  });
  const body = (await res.json()) as { ok: boolean; values?: unknown[]; error?: string };
  if (!body.ok) throw new Error(body.error ?? "Lua error");
  return body.values;
}

const status = await (await fetch(`${URL}/status`, { headers })).json();
if (status.cinematic) await lua("StopCinematic()");
const [name, level, zone] = (await lua('return UnitName("player"), UnitLevel("player"), GetZoneText()')) ?? [];
console.log({ name, level, zone });
```

### Writing persistent in-client Lua modules

For low-latency behavior (combat rotations, looting, movement recovery), save Lua modules through `write_file` or `PUT /files/<name>`:

- Modules live in `<WRATHPLUS_HOME>/Agent/scripts/` and survive reloads/restarts.
- `autoexec.lua` runs automatically every time the character enters the world.
- Load and hot-reload modules from Lua with `require("my.module")` and `AgentReload("my.module")`.
- Built-in modules `wp.engine`, `wp.values`, and `wp.goals` provide a Playerbots-inspired trigger/action engine, cached client-visible world state, and a GOAP goal runner (note: `Goals.on` autoplay is disabled during standard direct-driving evals).
