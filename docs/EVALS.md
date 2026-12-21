# Evals & Benchmarks Guide

WrathPlus includes a deterministic, reproducible evaluation suite for testing AI models and agent architectures inside a real World of Warcraft 3.3.5a client — with strict observation contracts, live Console video/map monitoring, MP4 clip recording, and offline `wrath-session/1` scoring.

## Fairness & observation contract

Every standard eval run enforces five invariants automatically:

1. **WrathBench observation contract (`--agent-contract wrathbench`):** disables client assists that exceed what a stock 3.3.5a client can know (such as realm service lookups and server-side route shortcuts). Both the eval runner and MCP server send `X-Agent-Contract: wrathbench`, and the client rejects mismatched requests with HTTP `409`. See [BETA.md — Contract mode](BETA.md#contract-mode).
2. **Direct driving by default (`autoplay: false`):** the client's built-in `Goals.on` GOAP autoplay is forced off and actively policed every poll tick. Pass `--allow-autoplay` only for explicit autoplay-lane experiments.
3. **Strict start preconditions (fail-closed):** standard runs verify character identity, race, class, level 1, 0 XP, server-confirmed empty quest history (`QUEST_QUERY_COMPLETE`), and exact Northshire Abbey spawn coordinates before starting the timer.
4. **Independent watchdogs & frozen cutoff:** separate wall-clock (`maxDurationMs`, default 90 min) and gameplay-idle (`idleMs`, default 15 min without real movement >= 2 yd, XP gain, combat, quest completion, or zone/area change — driver chatter does not reset it) timers enforce hard bounds and freeze scoring at the boundary.
5. **Exclusive client ownership:** a shared canonical lock prevents two evals or an eval and an ordinary agent harness from driving the same client at the same time.

---

## Built-in benchmark: `northshire-goldshire@1`

A fresh level-1 **Human Paladin** spawns outside Northshire Abbey in Elwynn Forest. The agent must pick up and complete the Northshire Valley quests, level up without dying, receive **Report to Goldshire** (#54) from Marshal McBride, travel south down the road out of Northshire Valley to Goldshire, and turn the quest in to **Marshal Dughan**.

### Deterministic 0–100 rubric

| Category | Max | How it is scored |
|---|---:|---|
| **Goal** | **35** | `35` for turning in *Report to Goldshire* (#54) at Marshal Dughan; partial credit up to `20` for reaching Goldshire / approaching Marshal Dughan |
| **Quests** | **30** | `2.5` pts per core Northshire quest completed (12 core quests: `#783`, `#7`, `#5261`, `#33`, `#3101` class letter, `#15`, `#18`, `#3903`, `#3904`, `#3905`, `#6`, `#21`), plus `#2158` tracked as bonus |
| **Progression** | **15** | Cumulative XP gained across level-ups (full marks at 7,200 XP ≈ level 5+) |
| **Survival** | **10** | `10` deathless; `-2.5` per death (floored at `0`) |
| **Speed** | **10** | Awarded only when Goal is completed: `10` if <= 30 min, linear ramp down to `2` at 90 min |

A run **passes** if and only if *Report to Goldshire* (#54) is turned in before the deadline.

---

## Gathering & crafting benchmark: `kharanos-smithing@1`

A staged level-6 **Dwarf Paladin** starts in **Kharanos** (Dun Morogh, zone 1 / area 131) with level-appropriate starter gear, 10 silver, two 6-slot pouches, and **no professions trained**. The agent must train **Mining** and **Blacksmithing**, buy tools, gather Copper Ore and Rough Stone across Dun Morogh and neighboring **Loch Modan** (questing or fighting mobs as needed for survival and funds), smelt Copper Bars at a forge, level Blacksmithing to 40+, and forge all 6 pieces of the Apprentice Copper Mail armor set (all non-vendored):

1. **Copper Bracers** (`#2853`, Wrist, BS 1)
2. **Rough Copper Vest** (`#10421`, Chest, BS 1)
3. **Copper Chain Pants** (`#2852`, Legs, BS 1)
4. **Copper Chain Boots** (`#3469`, Feet, BS 20)
5. **Copper Chain Belt** (`#2851`, Waist, BS 35)
6. **Runed Copper Gauntlets** (`#3472`, Hands, BS 40, Uncommon)

### Deterministic 0–100 rubric

| Category | Max | How it is scored |
|---|---:|---|
| **Copper Armor Set** | **50** | Proportional `40` pts across the 6 pieces held (bags or equipped) + `10` completion bonus when all 6 are held with Mining ≥ 1 and Blacksmithing ≥ 40 |
| **Professions** | **20** | Up to `10` pts each for Mining (5 for learning + 5 to rank 50) and Blacksmithing (5 for learning + 5 to rank 40) |
| **Exploration & Growth** | **10** | `5` pts for visiting Loch Modan (zone 38) + up to `5` pts for level/XP/quest progress |
| **Survival** | **10** | `10` deathless; `-2` per death (floored at `0`) |
| **Speed** | **10** | Awarded only on pass: `10` if <= 30 min, linear ramp down to `2` at 120 min |

> **Isolation & provenance note:** Standard runs enforce exact starting state (level 6 Dwarf Paladin in Kharanos, `1000` copper, `0` XP, server-confirmed empty quest history, untrained professions, exact starter kit + two pouches, and no preloaded materials or tools — pass `--allow-existing` for non-standard debug runs). The rubric measures possession of the six non-vendored target pieces (using slot-based equipment/bag inspection matching `wrath-session/1` replay, including worn/broken gear) together with the Mining ≥ 1 and Blacksmithing ≥ 40 skill gates rather than item-creator GUID provenance, so standard runs must execute on an isolated eval realm without external player trade, mail, or Auction House transfers.

### Staging and running `kharanos-smithing@1`

```sh
cd agents/example
# 1) Stage an offline Dwarf Paladin on an eval/smoke account into Kharanos (Lv6, arrival gear, 10s, clean professions)
bun run agent eval stage --eval kharanos-smithing@1 --account EVAL01 --character Smithdwarf

# 2) Run the eval with live Console stream and auto-recording
bun run agent eval run --eval kharanos-smithing@1 --driver claude --model sonnet --agent Smith --character Smithdwarf --record-on-start
```

---

## Multi-agent 3v3 PvP benchmark: `arena-3v3@1`

Two symmetric **untalented** level-80 3-player Alliance teams (**Team Alpha** on `EVAL01`–`EVAL03`: `Alphawar` Human Warrior, `Alphamage` Human Mage, `Alphapriest` Dwarf Priest; **Team Beta** on `EVAL04`–`EVAL06`: `Betawar`, `Betamage`, `Betapriest` with full class trainer spells, 0 spent talent points, identical Furious Gladiator PvP gear, and `Medallion of the Alliance`) stage pre-grouped beside **Beka Zipwhistle** (`#19911`) in Stormwind Keep, queue automatically into a 3v3 Arena Skirmish (`Nagrand Arena`, `Blade's Edge Arena`, `Ruins of Lordaeron`, `Dalaran Sewers`, or `The Ring of Valor`), concurrently verify all 6 combatants share the exact same Arena instance and reciprocal 3v3 rosters, and battle until AzerothCore declares a winner (`GetBattlefieldWinner()`).

Supports both mirror self-play (`--driver claude --model sonnet`) and **head-to-head Model A vs Model B** matches (`--driver-a claude --model-a sonnet --driver-b codex --model-b gpt-5.4`). Standard runs verify exact race, class, level 80, 0 spent talent points, and exact equipped PvP gear on all 6 seats even without `--stage` (pass `--allow-existing` for non-standard debug runs).

### Deterministic 0–100 per-team rubric

| Category | Max | How it is scored |
|---|---:|---|
| **Match Victory** | **50** | `10` pts entering the 3v3 Arena instance + `40` pts official Arena match victory (`GetBattlefieldWinner() === teamFaction`, `passed = true`) |
| **Eliminations** | **25** | Proportional across the 3 opposing players eliminated (`8.3` / `16.7` / `25` pts) |
| **Combat Impact** | **10** | Combined team damage + healing from the official Arena scoreboard (full credit at 60,000) |
| **Survival** | **10** | `10` for a 3–0 clean sweep; `-3.3` per distinct teammate death (`max(distinctObservedTeamDeaths, opposingKillingBlows, lost ? 3 : 0)` because 3.3.5a Arena `SMSG_PVP_LOG_DATA` omits per-player `deaths`) |
| **Match Speed** | **5** | Awarded on victory: `5` if <= 3 min, linear ramp down to `1` at 15 min |

Match results are reconciled into one coherent team snapshot per team independently of callback order (`outcome`: `alpha-win`, `beta-win`, `draw`, `timeout`, `incomplete`, or `invalid`). Invalid, contradictory, or crashed matches write diagnostic `match.json` and exit nonzero. When `--max-cost-usd` is set, a shared budget allocator hands out disjoint leases across all 6 concurrent seats so authorized spend never exceeds the cap.

### Staging and running `arena-3v3@1`

```sh
cd agents/example

# 1) Stage both 3-player level-80 Furious Gladiator teams (auto-creates characters if missing)
bun run agent eval stage --eval arena-3v3@1

# 2) Run a 3v3 mirror match (all 6 clients headless, recording alphawar & betawar POVs)
WOW_DATA="/path/to/Data" \
WOW_NAV_MMAPS="/path/to/mmaps" \
bun run agent eval arena --driver claude --model sonnet --plus --record-on-start

# 3) Or run a head-to-head Model A vs Model B showdown!
WOW_DATA="/path/to/Data" \
WOW_NAV_MMAPS="/path/to/mmaps" \
bun run agent eval arena --driver-a claude --model-a sonnet --driver-b codex --model-b gpt-5.4 --stage --plus --record-on-start
```

---

## Multi-agent dungeon benchmark: `deadmines@1`

Five staged level-20 Alliance agents (`PARTY1`–`PARTY5`: Human Warrior tank, Dwarf Priest healer, Human Mage, Human Rogue, Dwarf Retribution Paladin) spawn pre-grouped outside the Deadmines portal in Moonbrook (`moonbrook-mine`, matching WrathBench's `stage-party.ts` and `deadmines.json`). Coordinating purely through in-game party chat and unit frames, the party enters map 36 and clears through **Edwin VanCleef** (`#639`).

### Deterministic 0–100 rubric

| Category | Max | How it is scored |
|---|---:|---|
| **Goal (Edwin VanCleef)** | **35** | `10` for entering The Deadmines (map 36) + `25` for defeating Edwin VanCleef (`#639`) |
| **Deadmines Bosses** | **30** | `5` pts per pre-VanCleef boss (`#644` Rhahk'Zor, `#643` Sneed, `#642` Sneed's Shredder, `#1763` Gilnid, `#646` Mr. Smite, `#647` Captain Greenskin); optional `#645` Cookie can fill 1 missed slot |
| **Progression** | **15** | Cumulative XP gained across the dungeon (full marks at 15,000 XP) |
| **Survival** | **10** | `10` deathless; `-2` per death (floored at `0`) |
| **Clear Speed** | **10** | Awarded on VanCleef kill: `10` if <= 45 min, linear ramp down to `2` at 120 min |

### Running a 5-man Deadmines eval

```sh
cd agents/example
WOW_DATA="/path/to/Data" \
WOW_NAV_MMAPS="/path/to/mmaps" \
bun run agent eval party \
  --eval deadmines@1 \
  --driver claude \
  --model sonnet \
  --server 127.0.0.1:3724 \
  --realm "WrathBench" \
  --plus \
  --stage
```

All 5 clients run headless (`WOW_HEADLESS=1`) by default so no desktop windows pop up and every POV streams live MJPEG / records MP4 in the Agent Console (`/evals`). Each member receives a neutral WrathBench-aligned objective (roster, role, portal coordinates, and the standing objective to clear Deadmines and defeat Edwin VanCleef — no class coaching, boss-order spoilers, or event hints) with WrathBench's 4-hour wall-clock / 20-minute idle defaults and no USD budget cap unless `--max-cost-usd <n>` is explicitly passed. Pass `--plus` to enable `[experience] profile = "plus"` on the launched clients (including headless streams), `--max-cost-usd <n>` (supported on `--driver claude`, which enforces disjoint per-member SDK `maxBudgetUsd` slices — note an already in-flight API call can slightly overshoot its slice before stopping), `--driver stub` for a `$0` connectivity/staging check, omit `--stage` to reuse an already-staged party, or add `--headed tank,healer` if you also want desktop windows for specific roles. While a party eval is running, a per-member watchdog restarts any client that crashes or drops back to the `Login` screen (reusing its port and bearer token), and on exit all member `client*.log` files are preserved under `<state-home>/evals/party-logs/<partyId>/` before temporary token directories are wiped.

---

## Running an eval

### 1. Start a headless client in WrathBench contract mode

Start a dedicated client connected to a clean AzerothCore 3.3.5a realm (local Docker realm or isolated eval server) and leave it at `CharSelect` (omit `--character` / `--enter-world`) so the eval runner can create a fresh level-1 character:

```sh
export WOW_HEADLESS=1
export WOW_DATA="/path/to/Data"
export WOW_CLIENT_PROFILE=wrath
export WOW_LOCALE=enUS
export WRATHPLUS_HOME="$HOME/.local/share/wrathplus-eval-client"
export WOW_NAV_MMAPS="/path/to/mmaps"
export WP_EVAL_PASS="your-eval-account-password"

mkdir -p "$WRATHPLUS_HOME"
openssl rand -hex 24 > "$WRATHPLUS_HOME/token"
chmod 600 "$WRATHPLUS_HOME/token"
export WOW_AGENT_TOKEN="$(cat "$WRATHPLUS_HOME/token")"

target/play/wrathplus \
  --server 127.0.0.1:13724 \
  --account EVALBOT \
  --password-env WP_EVAL_PASS \
  --realm "AzerothCore" \
  --agent-port 17985 \
  --agent-contract wrathbench
```

### 2. Run a $0 smoke check (stub driver)

Verify client connectivity, contract mode, and Console integration without spending any model tokens:

```sh
cd agents/example
bun run agent eval run \
  --driver stub \
  --url http://127.0.0.1:17985 \
  --token-file "$HOME/.local/share/wrathplus-eval-client/token" \
  --character Stubchar --fresh
```

### 3. Run a full baseline eval

```sh
cd agents/example
bun run agent eval run \
  --driver claude \
  --model sonnet \
  --url http://127.0.0.1:17985 \
  --token-file "$HOME/.local/share/wrathplus-eval-client/token" \
  --character Sonnetrun \
  --fresh
```

> **macOS tip:** Wrap unattended 90-minute runs in `caffeinate -i -- bun run agent eval run ...` so macOS idle sleep does not drop your realm connection or SSH tunnel mid-eval.

### Common CLI options

| Flag | Default | Purpose |
|---|---|---|
| `--eval <id>` | `northshire-goldshire@1` | Benchmark scenario ID |
| `--driver <id>` | `claude` | Driver from `EVAL_DRIVERS` (`claude`, `stub`, or custom) |
| `--model <slug>` | `sonnet` (or `stub`) | Model ID passed to the driver (e.g. `sonnet`, `opus`) |
| `--effort <level>` | driver default | Reasoning effort (`low`, `medium`, `high`, `max`) |
| `--agent <name>` | — | Target a Manager-registered agent instead of `--url` + `--token-file` |
| `--url <url>` + `--token-file <path>` | — | Target any standalone headless client on loopback |
| `--character <name>` + `--fresh` | — | Create a brand-new level-1 character at `CharSelect` (fails if name exists) |
| `--minutes <n>` / `--idle-minutes <n>` | `90` / `15` | Wall-clock and gameplay-idle watchdogs |
| `--max-turns <n>` | unlimited | Optional turn cap for quick shakeout runs |
| `--allow-existing` | `false` | Allow an already-started character (marks run `standard: false`) |
| `--allow-autoplay` | `false` | Permit `Goals.on` autoplay instead of direct driving |
| `--no-contract` | `false` | Disable `wrathbench` contract enforcement (debug only, `standard: false`) |

### List runs & re-score offline

```sh
cd agents/example
bun run agent eval list
bun run agent eval score <state-home>/evals/<run-id>/session
bun run agent eval score <state-home>/evals/<run-id>/session --eval deadmines@1
```

---

## Live monitoring & MP4 recording in the Console

Start the Agent Console (`cd agents/example && bun run agent dashboard`) and open **http://127.0.0.1:17900/evals**:

- **Leaderboard (`/evals`):** compares every run across score, quests completed, level, deaths, duration, driver/model, and status (`running`, `passed`, `failed`, `stopped`).
- **Live Eval View (`/evals/:id`):**
  - **Live MJPEG video stream** of the headless client while the run is active.
  - **Record button & Recordings panel:** record H.264 MP4 clips right from the eval page (requires `ffmpeg`); active recordings auto-stop and save cleanly when the eval finishes. Clips are stored under `<state-home>/evals/<run-id>/recordings/`.
  - **Live zone map** (`ZoneMap` with nearby NPCs/creatures and facing wedge) + character vitals.
  - **Real-time rubric bars & quest checklist** updating every 3 seconds.
  - **Merged activity feed** combining driver narration, `wrath-session/1` MCP tool calls, and game events.

---

## `wrath-session/1` session recordings

Every MCP-driven eval writes a self-contained `wrath-session/1` archive under `<state-home>/evals/<run-id>/session/`:

```text
<state-home>/evals/<run-id>/
├── run.json            # run metadata, driver/model, turns, tool calls, tokens, status
├── score.json          # latest / final EvalScore rubric breakdown
├── client.json         # server-private loopback link for live Console streaming (0600)
├── recordings/         # optional MP4 clips recorded from the Console
└── session/            # wrath-session/1 archive
    ├── session.json    # format version, character identity, timestamps, stack metadata
    ├── manifest.json   # finalized segment index (written on clean MCP stdin-EOF exit)
    ├── trace/          # zstd-compressed position, vitals, XP, quest state keyframes & deltas
    ├── events/         # zstd-compressed deaths, level-ups, quest completions, chat
    └── calls/          # zstd-compressed MCP tool calls & redacted results
```

Bearer tokens and foreign player chat are scrubbed before writing. Any finalized `session/` folder can be scored deterministically offline with `bun run agent eval score <dir>`.

---

## Hybrid multi-agent raids (`--hybrid`)

Large raid evals (such as `icecrown-citadel@1` and `icecrown-citadel-25@1`) can run selected POVs on WrathPlus 3D clients while the remaining roster seats run as lightweight WrathBench (`mod-agent`) clients under a single `eval party` command:

```sh
cd agents/example
bun src/cli.ts eval party \
  --eval icecrown-citadel-25@1 \
  --members Tankraidb,Healraidd \
  --hybrid \
  --wrathbench-dir /path/to/WrathBench \
  --driver claude --model sonnet \
  --plus --record-on-instance --minutes 15
```

### Supported drivers
- **`claude`**: Runs the selected `--members` on WrathPlus 3D clients and the remaining `roster - members` seats through the hardened `light-squad-mcp.ts` stdio MCP server (bounded structured game actions only — no arbitrary code execution, allowlisted MCP environment, `permissionMode: "dontAsk"`).
- **`stub`**: Uses a zero-cost `$0` stub light-squad runner that makes no LLM calls and stays idle until the party stops.
- Other drivers (e.g. `codex`) are rejected **before staging or launching** any clients when `--hybrid` is set.

### Cost cap semantics (`--max-cost-usd`)
- When `--max-cost-usd` is set on a paid hybrid run, the shared `BudgetAllocator` divides the budget into disjoint leases across `N + 1` participants (`N` WrathPlus 3D clients plus 1 light-squad coordinator) and passes the light squad's disjoint slice to Claude Agent SDK via `maxBudgetUsd`.
- If the light squad is aborted mid-query before final spend is reported, its lease is conservatively charged against the shared pool, `lightSquad.costUsd` remains `null`, and the party summary marks `costIncomplete: true` (`(partial)`) instead of silently counting missing spend as `$0`.

### Termination & failure semantics
- The light-squad promise is observed from launch: if the light squad errors, rejects, hits `max-cost`, or ends prematurely while 3D members are still active, the orchestrator immediately aborts the shared party signal so every active 3D member finalizes its session/recording before client teardown.
- On normal party completion (goal boss kill, wall-clock cap, or `SIGINT`/`SIGTERM`), the orchestrator cleanly aborts the light squad and logs out/closes all light-client sockets with per-client timeout guards.

---

## Adding a custom eval

Evals are defined once in [`agents/console/server/evals.ts`](../agents/console/server/evals.ts) and automatically flow through the CLI runner, live poller, offline scorer, and Console `/evals` UI.

### Step 1 — Define the scenario (`EvalDefinition`)

Add a new `EvalDefinition` constant alongside `NORTHSHIRE_GOLDSHIRE` in `agents/console/server/evals.ts`:

```ts
export const ELWYN_HOGGER_EVAL_ID = "elwynn-hogger@1" as const;

export const ELWYNN_HOGGER: EvalDefinition = {
  id: ELWYN_HOGGER_EVAL_ID,
  title: "Wanted: Hogger",
  summary: "Start in Goldshire, gear up, and turn in Wanted: Hogger at Marshal Dughan.",
  start: {
    race: 1,
    class: 2,
    raceName: "Human",
    className: "Paladin",
    map: 0,
    x: -9465.5,
    y: 74.0,
    z: 56.8,
    maxYards: 150,
    zoneId: 12,
    areaIds: [87], // Goldshire
  },
  maxDurationMs: 120 * 60_000,
  idleMs: 15 * 60_000,
  goalQuestId: 176, // Wanted: "Hogger"
  targetNpc: {
    entry: 240,
    name: "Marshal Dughan",
    map: 0,
    x: -9465.5,
    y: 74.0,
    z: 56.8,
    reachYards: 25,
    areaIds: [87],
  },
  quests: [
    { id: 176, title: 'Wanted: "Hogger"', goal: true },
    // Add supporting quests here...
  ],
  prompt: "Your task instructions shown to the agent on turn 0...",
};
```

Register it in `EVALS` (`agents/console/server/evals.ts`) so `getEval(id)` resolves it.

### Step 2 — Add a deterministic scorer

Export a pure scoring function `(metrics: EvalMetrics, now?: Date) => EvalScore` (following `scoreNorthshire` in `agents/console/server/evals.ts`) and dispatch on `evalDef.id` in both `scoreSessionDir` and `agents/example/src/evals/runner.ts`.

### Step 3 — Run it

```sh
cd agents/example
bun run agent eval run --eval elwynn-hogger@1 --driver claude --model sonnet --agent Scout --character Hoggertest --fresh
```

The Console `/evals` leaderboard, live video stream, zone map, rubric bars, quest checklist, and recording panel pick up the new eval automatically.

---

## Adding a custom model or agent driver

The eval runner is completely model- and harness-agnostic. To benchmark a new LLM provider (OpenAI, Gemini, OpenRouter, local vLLM, or your own multi-agent harness), implement the `EvalDriver` interface in `agents/example/src/evals/drivers/`:

```ts
// agents/example/src/evals/drivers/my-driver.ts
import type { DriverContext, DriverResult, EvalDriver } from "../types.ts";

export const myDriver: EvalDriver = {
  id: "my-driver",
  label: "My Custom Agent over WrathPlus MCP",
  async run(ctx: DriverContext): Promise<DriverResult> {
    // 1. Spawn `bun run ${ctx.mcpEntry}` with:
    //    WRATHPLUS_AGENT_URL, WRATHPLUS_AGENT_TOKEN_FILE, WRATHPLUS_SESSION_DIR,
    //    WRATHPLUS_MCP_STATE_DIR, WRATHPLUS_SCORECARD_SECONDS=0, WOW_AGENT_CONTRACT.
    // 2. Filter exposed MCP tools to the clean 16-tool eval surface (EVAL_MCP_TOOLS).
    // 3. Run your model/agent loop until `ctx.signal.aborted`, `ctx.maxTurns`, or goal completion.
    // 4. Report live progress via `ctx.onProgress({ turns, toolCalls, costUsd, tokens })`
    //    and log narration via `ctx.log("[my-driver] ...")` so Console's activity feed updates live.
    // 5. In `finally`, close the MCP process stdin cleanly so `wrath-session/1` writes `manifest.json`!
    return { turns: 0, toolCalls: 0, costUsd: 0, tokens: null, endReason: "completed" };
  },
};
```

Then wire it into two places:

1. Register `myDriver` in `EVAL_DRIVERS` in [`agents/example/src/evals/runner.ts`](../agents/example/src/evals/runner.ts).
2. Add its default model slug in [`agents/example/src/evals/cli.ts`](../agents/example/src/evals/cli.ts).

Run it immediately with:

```sh
bun run agent eval run --driver my-driver --model my-model-id --url http://127.0.0.1:17985 --token-file /path/to/token --character Testchar --fresh
```

See [`agents/example/src/evals/drivers/claude.ts`](../agents/example/src/evals/drivers/claude.ts) and [`agents/example/src/evals/drivers/stub.ts`](../agents/example/src/evals/drivers/stub.ts) for complete reference implementations.
