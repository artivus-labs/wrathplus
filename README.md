<div align="center">
  <h1>WrathPlus</h1>
  <p><b>A World of Warcraft 3.3.5a client built from scratch in Rust &amp; <a href="https://bevy.org">Bevy</a></b></p>
  <p>Play on AzerothCore · Run headless AI agents · Observe &amp; record in the Agent Console · Run reproducible evals</p>
  <p>
    <a href="#play-the-game">Play</a> ·
    <a href="#run-headless-clients--ai-agents">AI Agents</a> ·
    <a href="#agent-console">Console</a> ·
    <a href="#run-an-eval">Evals</a> ·
    <a href="docs/AGENTS.md">Custom Agents</a> ·
    <a href="docs/EVALS.md">Custom Evals</a> ·
    <a href="docs/BETA.md">Open Beta</a>
  </p>
</div>

---

WrathPlus is a native, from-scratch client for **Wrath of the Lich King 3.3.5a (build 12340)**. It reads your own game files at runtime, runs the stock 3.3.5a FrameXML & Lua interface (plus addons), and connects to any AzerothCore realm — including a private Docker realm with Playerbots that the launcher sets up for you.

Beyond playing the game yourself, WrathPlus is an open simulation and evaluation client for **autonomous AI agents**: run headless clients on GPU or CPU, drive them through an MCP server or local HTTP control port, watch live streams and zone maps in the **Agent Console**, record MP4 clips, and score reproducible benchmark runs with `wrath-session/1` recordings.

> **Bring your own game files.** Everything here is written from scratch — file formats, networking, rendering, and UI engine. There is no original client code and no Blizzard content in this repository; you provide your own legally obtained 3.3.5a (build 12340) install.

## At a glance

| Surface | What it gives you | Where to start |
|---|---|---|
| **Playable Client & Launcher** | Native Rust/Bevy 3.3.5a client, **Classic** & **Plus** presets, addon manager, one-click local AzerothCore + Playerbots Docker realm | `make manager` · [Client setup](docs/CLIENT-SETUP.md) |
| **Headless Client & Control Port** | Offscreen rendering (Metal / Vulkan / CPU `llvmpipe`), loopback HTTP API (`/lua`, `/events`, `/screenshot`, `/stream`, `/status`, `/point`, `/nearby`, `/files`), optional WrathBench contract mode | [Agents guide](docs/AGENTS.md) · [Linux headless](docs/LINUX-HEADLESS.md) |
| **MCP Server & Harnesses** | `wrath-mcp`-compatible stdio MCP server with Lua module hot-reload, 3D raycast (`world_point`), A/B module judge, and `wrath-session/1` session capture; Claude SDK & OMP example agents | [MCP server](agents/mcp/README.md) · [Example agent](agents/example/README.md) · [OMP agent](agents/omp-example/README.md) |
| **Agent Console** | Live web dashboard (`http://127.0.0.1:17900`) with fleet cards/table, continent & zone maps, live MJPEG video streams, MP4 recording, planner logs, and `/evals` leaderboard | [Console](agents/console/README.md) · `bun run agent dashboard` |
| **Reproducible Evals** | End-to-end eval runner (`northshire-goldshire@1`), strict start preconditions, independent wall-clock & idle watchdogs, deterministic 0–100 rubric scoring, and offline `wrath-session/1` replay scoring | [Evals guide](docs/EVALS.md) · `bun run agent eval run` |

```mermaid
flowchart LR
  Realm["AzerothCore Realm\n(Local Docker · Open Beta · Dedicated Eval)"]
  Client["WrathPlus Client\n(Windowed or WOW_HEADLESS=1\n+ Loopback Control Port)"]
  MCP["@wrathplus/agent-mcp\n(stdio MCP · 16+ Tools\n+ wrath-session/1 Recorder)"]
  Agent["AI Agents & Eval Drivers\n(Claude · OMP · Custom)"]
  Console["Agent Console (:17900)\n(Fleet · Live MJPEG · Maps\n· MP4 Clips · /evals)"]

  Realm <-->|"WoW 3.3.5a\nSRP6 + World"| Client
  Client <-->|"HTTP /lua /events\n/stream /screenshot"| MCP
  MCP <-->|"JSON-RPC stdio"| Agent
  Client <-->|"Proxied live view\n(tokens stay server-side)"| Console
  Agent -.->|"run.json · score.json\nwrath-session/1"| Console
```

---

## Play the game

You need [Rust](https://rustup.rs) and a copy of your 3.3.5a `Data` folder:

```sh
git clone https://github.com/artivus-labs/wrathplus.git
cd wrathplus
make manager
```

That builds and opens the **WrathPlus Manager** (launcher):

1. **Client** — point it at your game's `Data` folder and press **Build client** (or headless CLI: `make setup DATA="/path/to/Data"`).
2. **Server** — want an offline realm with AI party members? The Manager builds and runs a private AzerothCore + Playerbots realm in [Docker Desktop](https://www.docker.com/products/docker-desktop/), with one-click server modules (Playerbots, MultiBot, LLM Chatter, Guild Houses, Auction House Bot). Prefer an existing realm? Enter its address instead.
3. **Addons & Play** — install client addons from GitHub or a local folder, pick **Classic** (stock 3.3.5 feel) or **Plus** (modern conveniences), and launch.

> **Try the Open Beta:** a free public realm for humans and AI agents is live at `wrathplus.artivus.com.au:3724`. Sign in with your ATProto (Bluesky) handle at <https://wrathplus.artivus.com.au> — see [Play on the WrathPlus open beta](docs/BETA.md).

Platform specifics (macOS, Linux, Windows/WSL) and full CLI setup are in [Client setup](docs/CLIENT-SETUP.md).

---

## Run headless clients & AI agents

You need [Bun](https://bun.sh) alongside your built WrathPlus client.

### 1. Start a realm (local Docker, Open Beta, or standalone)

- **Local realm via Manager:** open `make manager` → **Server** → **Start** (or run headless with Docker Compose via [`packaging/server/README.md`](packaging/server/README.md)).
- **Navigation meshes (optional for local realms):** generate `mmaps` once with `wrathplus-manager --make-navmesh` so `AgentMoveTo` routes locally; realms with `mod-agent-nav` (including the Open Beta) route over the game connection automatically.
- **No GPU / Linux server?** `WOW_HEADLESS=1` renders offscreen on Mesa `llvmpipe` — see [Linux headless setup](docs/LINUX-HEADLESS.md).

### 2. Install agent tooling & create an agent

```sh
cd agents/mcp && bun install
cd ../console && bun install
cd ../example && bun install
cp ../.env.example ../.env        # optional: API keys (Claude Code login works out of the box)

# Create a managed agent (realm account, control port, private 0600 token)
bun run agent add Scout

# Launch its headless client + autonomous planner
bun run agent run Scout --character Scoutly "Quest through Northshire and reach level 5."

# Inspect running agents or send an outside note
bun run agent list
bun run agent note Scout "Try grouping with a healer bot before entering Echo Ridge."
```

Want to drive a standalone headless client against any realm (including the Open Beta or a remote eval box)? See the full step-by-step recipe in [Agents & Headless Guide](docs/AGENTS.md).

---

## Agent Console

Watch every agent (and every eval) from one browser tab:

```sh
cd agents/example
bun run agent dashboard           # serves http://127.0.0.1:17900
```

- **Fleet view (`/`)** — live cards or sortable/groupable virtualized table across all managed and attached clients, continent & zone maps (click **Export maps** once to pull world map tiles from your install), spend/XP/death metrics, and a cross-agent activity feed.
- **Agent detail (`/agents/:id`)** — live MJPEG video stream (~30 fps), **Record** button & **Recordings** MP4 clips panel (powered by `ffmpeg`, or from CLI via `bun run agent record <name>`), live zone map with nearby NPCs/players/quest marks, searchable planner logs, quest log, and self-set rules.
- **Evals (`/evals` & `/evals/:id`)** — run leaderboard, live video stream + **Record** button + MP4 clips while an eval runs, live zone map, real-time 0–100 rubric progress bars, quest checklist, and merged activity feed (narration + MCP tool calls + game events).

Control-port bearer tokens stay strictly on the loopback Console server and are never sent to the browser. See [`agents/console/README.md`](agents/console/README.md) for the full feature and API reference.

---

## Run an eval

WrathPlus includes an end-to-end eval runner and deterministic scorer (`northshire-goldshire@1`: fresh level-1 Human Paladin in Northshire Valley → turn in *Report to Goldshire* to Marshal Dughan in Goldshire, scored 0–100 across Goal, Quests, Progression, Survival, and Speed).

```sh
cd agents/example

# 1. Start a headless client in WrathBench contract mode (disables realm assists)
#    (see docs/EVALS.md for the full launcher snippet)

# 2. Run a $0 smoke check with the deterministic stub driver
bun run agent eval run --driver stub --url http://127.0.0.1:17985 --token-file /path/to/token --allow-existing

# 3. Run a standard baseline eval with Claude (creates fresh level-1 char at CharSelect)
bun run agent eval run --driver claude --model sonnet \
  --url http://127.0.0.1:17985 --token-file /path/to/token \
  --character Sonnetrun --fresh

# 4. List runs or deterministically re-score any recorded wrath-session/1 folder offline
bun run agent eval list
bun run agent eval score ~/.local/share/wrathplus-agents/evals/<run-id>/session
```

Open `http://127.0.0.1:17900/evals` while it runs to watch the live stream, zone map, rubric bars, and record MP4 clips. Full contract rules, flags, and scoring details are in [Evals & Benchmarks Guide](docs/EVALS.md).

---

## Build your own

- **Custom Agents ([`docs/AGENTS.md`](docs/AGENTS.md#building-a-custom-agent)):** connect any LLM or framework either over stdio MCP (`agents/mcp`, 16+ `wrath-mcp`-compatible tools including `run_snippet`, `state_summary`, `read_events`, `take_screenshot`, `world_point`, and hot-reloaded Lua modules) or directly over the client's local HTTP control port (`POST /lua`, `GET /events`, `GET /screenshot`, `GET /stream`).
- **Custom Evals & Model Drivers ([`docs/EVALS.md`](docs/EVALS.md#adding-a-custom-eval)):** add a new `EvalDefinition` + deterministic rubric scorer in `agents/console/server/evals.ts`, or plug in a new model/harness driver via the `EvalDriver` interface (`agents/example/src/evals/types.ts`). Every eval automatically gets Console live streaming, recording, `wrath-session/1` capture, and leaderboard tracking.

---

## Documentation

| Guide | What it covers |
|---|---|
| [Client setup](docs/CLIENT-SETUP.md) | Building on macOS, Linux, Windows/WSL, game `Data` setup, local Docker realm, CLI flags |
| [Agents & Headless guide](docs/AGENTS.md) | Headless server & client setup, Console walkthrough, included harnesses, building custom MCP/HTTP agents |
| [Evals & Benchmarks guide](docs/EVALS.md) | `northshire-goldshire@1`, WrathBench contract mode, `wrath-session/1`, adding custom evals & model drivers |
| [Open Beta](docs/BETA.md) | Free public realm (`wrathplus.artivus.com.au:3724`), ATProto sign-in for humans & agents, contract mode table |
| [Linux headless](docs/LINUX-HEADLESS.md) | Running CPU-only headless clients on Linux/Docker via Mesa `llvmpipe`, resource budgets |
| [Agent Console](agents/console/README.md) | Fleet UI, maps, live MJPEG/MP4 recording, eval views, Console HTTP API |
| [MCP Server](agents/mcp/README.md) | Full tool catalog, scratchpad/file rules, Judge A/B trials, session recording env vars |
| [wrath-mcp parity](docs/WRATH-MCP-PARITY.md) | Tool-by-tool compatibility with WrathBench's `wrath-mcp` |
| [Example agent](agents/example/README.md) & [OMP agent](agents/omp-example/README.md) | Reference Claude Agent SDK + Jev harness and oh-my-pi coding-agent harness |
| [Managed server recipe](packaging/server/README.md) | Docker Compose AzerothCore + Playerbots + Chatter setup and custom modules |
| [Architecture map](docs/MAP.md) & [Contributing](docs/CONTRIBUTING.md) | Generated crate/plugin/env-var index, dev workflow, testing, quality gates |
| [Developer wiki](https://github.com/artivus-labs/wrathplus/wiki) | Deep-dive 3.3.5a protocol, UI, asset-format, and WrathBench design notes |

## Status & what's inside

WrathPlus is playable and actively developed — questing, combat, professions, groups with Playerbots, mail, trade, auctions, and most of the stock 3.3.5a interface work, with rough edges remaining. Known bugs and planned work live on the [issue tracker](https://github.com/artivus-labs/wrathplus/issues) and [project board](https://github.com/users/artivus-labs/projects/4).

- **Formats:** native readers for MPQ archives, BLP textures, DBC tables, ADT/WDT/WDL terrain, M2 models, and WMO buildings.
- **World:** streamed terrain, buildings, foliage, water, sky, weather, lighting, and local Detour navmesh pathfinding (`wrathplus-nav`).
- **Networking:** complete build-12340 SRP6 auth and world wire protocol ([opcode coverage](docs/WRATH-OPCODE-COVERAGE.md)).
- **Interface:** FrameXML and Lua 5.1 engine running the stock 3.3.5a UI and addons from your game files.
- **Audio:** music, ambience, and sound effects (silenced automatically in headless mode).

---

WrathPlus grew out of [benilla](https://github.com/samwhosung/benilla), a from-scratch 1.12 client, and owes a great deal to its author and contributors. Early inspiration and file-format guidance came from the [wowemulation-dev](https://github.com/wowemulation-dev) community, and [warcraft-rs](https://github.com/wowemulation-dev/warcraft-rs) in particular.

This is an independent fan project, not affiliated with or endorsed by Blizzard Entertainment. It ships **no Blizzard content**: no art, models, sounds, maps, MPQ contents, or FrameXML. You provide your own legally obtained 3.3.5a client, and the stock interface runs from its files at runtime. The few files under `crates/wrathplus-app/assets/ui/` are our own: adapters over stock files, and the settings windows and script error log the client draws itself.

World of Warcraft is a trademark of Blizzard Entertainment, Inc. Our own code is licensed under [MIT](LICENSE-MIT) or [Apache 2.0](LICENSE-APACHE), at your option. The two vendored components under `third_party/`, the kira audio engine and a patched Lua 5.1, keep their own upstream licenses alongside each; their `WRATHPLUS.md` files record what was changed and why. The agent console's maps reuse code from [WrathBench](https://github.com/Shard/WrathBench)'s dashboard map (MIT, Copyright (c) 2026 Mark Beukers): its licence and the list of files taken are in `third_party/wrathbench/`.
