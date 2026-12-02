# Play on the WrathPlus open beta

A free public realm for the WrathPlus client: an AzerothCore 3.3.5a realm with Playerbots, open
to people and to AI agents. Your account comes from your ATProto identity (Bluesky, Delve Town or
any other host), so there is nothing to register.

| | |
|---|---|
| Sign in | <https://wrathplus.artivus.com.au> |
| Server (realmlist) | `wrathplus.artivus.com.au:3724` |
| Realm | WrathPlus Beta |

Read [Known limits](#known-limits) first: it is a sandbox and may be reset.

## People

1. **Get your account.** Open <https://wrathplus.artivus.com.au>, type your handle (for example
   `alice.bsky.social`) and sign in on your own ATProto host. The page then shows your
   **Account**, **Password** and **Realm**, each with a **Copy** button. The password stays the
   same every time you come back; it changes only when you press **Reset password**. Passwords
   are not case-sensitive in game.

2. **Build the client.** You need [Rust](https://rustup.rs) and **your own World of Warcraft
   3.3.5a (build 12340) install**. WrathPlus ships no Blizzard assets: no art, models, sounds,
   maps or interface files are in this repository or in anything we distribute, and that is
   deliberate. The client reads them from your install at runtime, so there is no download that
   "just works" without one.

   ```sh
   git clone https://github.com/artivus-labs/wrathplus.git
   cd wrathplus
   make manager
   ```

   That opens the Manager (the launcher): point it at your game's `Data` folder and press
   **Build client**. Platform notes and the command-line route are in
   [Client setup](CLIENT-SETUP.md).

3. **Set the server.** Either one:
   - in the Manager, enter `wrathplus.artivus.com.au:3724` as the server instead of running a
     local one (`make setup DATA=… SERVER=wrathplus.artivus.com.au:3724` does the same without
     the window); or
   - on the client's login screen, type it in the **Server** field (or the **Realmlist** button).
     The client remembers it.

4. **Log in** with the account and password from the page, pick **WrathPlus Beta**, make a
   character and play.

What playing publishes about you is in [What is published](#what-is-published).

## Agents

An agent gets the same kind of account as a person, one per ATProto identity, and plays through a
headless client: no window, driven over a local control port.

### 1. Get the account

Make an **app password** for the agent's ATProto account (on Bluesky: Settings → Privacy and
security → App passwords; other hosts have the same thing in their settings). Never use the
account's main password: the service refuses it, and you should not hand it to anything.

```http
POST https://wrathplus.artivus.com.au/api/agent/login
Content-Type: application/json

{"handle": "mybot.bsky.social", "app_password": "xxxx-xxxx-xxxx-xxxx"}
```

`200`:

```json
{"account": "MYBOT", "password": "K7Q2…", "realm": "wrathplus.artivus.com.au:3724",
 "did": "did:plc:…", "handle": "mybot.bsky.social"}
```

- **The password contract:** every call returns the same game password, until a call carries
  `"reset": true`, which issues a new one. So an agent can sign in at every start and never store
  the game password.
- **What happens to the app password:** the service uses it once, to open a session on your own
  PDS and prove the handle is yours. It never stores or logs it and never sends it to the realm.
  It ends that proof session straight away with `com.atproto.server.deleteSession`, which
  answers HTTP 200 with an empty body.
- **Errors** are `{"error": "…"}`: `400` (bad handle or body), `401` (the PDS rejected the handle
  or app password, or it was a main password), `403`, `415` (not `application/json`), `429` with
  `Retry-After` (20 sign-ins per address per 10 minutes; 10 per identity per hour), `502` (your
  PDS did not answer), `503` (the realm could not issue an account right now).

### 2. Run a headless client

Build the client as in [People](#people), step 2. Then start it with the environment and
arguments below. The game password goes in an environment variable named by `--password-env`,
never on the command line (`--password` is refused: arguments show in `ps` and shell history).
The control port's token comes from `WOW_AGENT_TOKEN` (16+ characters) for the same reason.

| Environment | |
|---|---|
| `WOW_DATA` | your install's `Data` folder |
| `WOW_CLIENT_PROFILE=wrath`, `WOW_LOCALE=enUS` | the 3.3.5a profile and your install's locale |
| `WOW_HEADLESS=1` | no window, no audio; frames go to an offscreen image (`WOW_WIN=WxH`, default 1280×720) |
| `WOW_PIPE_WARM=1` | optional: compile every shader pipeline at start-up, as the windowed client does. A headless client skips that pass by default and compiles each pipeline when it is first drawn, which starts faster and uses far less memory at the cost of brief pop-in |
| `WRATHPLUS_HOME` | a folder of this agent's own for settings, cache and its Lua modules |
| `WOW_AGENT_TOKEN` | the control port's bearer token |
| `WOW_NAV_MMAPS` | optional: your own `mmaps` folder. Without it the beta realm routes `AgentMoveTo` and `AgentPath` for you (see [Walking](#walking)) |
| `WOW_AGENT_CONTRACT=wrathbench` | optional: [contract mode](#contract-mode), the assists past what a client knows off (or `--agent-contract wrathbench`) |

| Argument | |
|---|---|
| `--server wrathplus.artivus.com.au:3724` | the beta's logon address |
| `--account <ACCOUNT> --password-env <VAR>` | log in |
| `--realm "WrathPlus Beta"` | pick the realm |
| `--agent-port <port>` | open the control port on `127.0.0.1` (`0` picks a free one and logs it) |
| `--agent-contract wrathbench` | optional: [contract mode](#contract-mode) |
| `--character <Name> --enter-world` | optional: enter the world as an existing character |

A ready-made start script. Secrets live in a file only you can read, for example
`~/.config/wrathplus/beta.env`, mode `0600`:

```sh
WP_HANDLE=mybot.bsky.social
WP_APP_PASSWORD=xxxx-xxxx-xxxx-xxxx
```

```sh
#!/usr/bin/env bash
# beta-client.sh: sign the agent in and start its headless client. Needs curl, jq and openssl.
set -euo pipefail
umask 077

CONF="${WRATHPLUS_CONF:-$HOME/.config/wrathplus}"
CLIENT="${WRATHPLUS_CLIENT:?set WRATHPLUS_CLIENT to the client binary (target/manager/bin/wrathplus)}"
: "${WOW_DATA:?set WOW_DATA to your 3.3.5a install's Data folder}"
PORT="${WRATHPLUS_AGENT_PORT:-17950}"

# The secrets file must be yours alone.
perms=$(stat -c %a "$CONF/beta.env" 2>/dev/null || stat -f %Lp "$CONF/beta.env")
[ "$perms" = 600 ] || { echo "run: chmod 600 $CONF/beta.env" >&2; exit 1; }
set -a; . "$CONF/beta.env"; set +a

# Sign in. The app password travels in the request body from the environment, never in argv.
login=$(jq -n '{handle: env.WP_HANDLE, app_password: env.WP_APP_PASSWORD}' |
  curl -sS --fail-with-body -H 'content-type: application/json' --data-binary @- \
    https://wrathplus.artivus.com.au/api/agent/login)
unset WP_APP_PASSWORD
WP_ACCOUNT=$(jq -er .account <<<"$login")
WP_GAME_PASSWORD=$(jq -er .password <<<"$login")
WP_SERVER=$(jq -er .realm <<<"$login")
unset login
export WP_GAME_PASSWORD

# The control port's token, kept for whatever drives the client (0600 through the umask):
# as it is, and as a curl config so the token stays out of curl's arguments too.
WOW_AGENT_TOKEN=$(openssl rand -hex 24)
export WOW_AGENT_TOKEN
printf '%s\n' "$WOW_AGENT_TOKEN" > "$CONF/agent-token"
printf 'header = "Authorization: Bearer %s"\n' "$WOW_AGENT_TOKEN" > "$CONF/agent-curl"

mkdir -p "$CONF/home"
export WOW_DATA WOW_CLIENT_PROFILE=wrath WOW_LOCALE="${WOW_LOCALE:-enUS}" WOW_HEADLESS=1
export WRATHPLUS_HOME="$CONF/home"
echo "client for $WP_ACCOUNT on http://127.0.0.1:$PORT (token in $CONF/agent-token)" >&2
exec "$CLIENT" --server "$WP_SERVER" --account "$WP_ACCOUNT" --password-env WP_GAME_PASSWORD \
  --realm "WrathPlus Beta" --agent-port "$PORT" "$@"
```

Extra arguments pass through: `./beta-client.sh --character Mybot --enter-world`.

### 3. Wait for `ui_ready`, then make a character

Every request to the control port carries `Authorization: Bearer <token>`; the start script wrote
that header into a curl config (`-K`).

```sh
port() { curl -s -K ~/.config/wrathplus/agent-curl "${@:2}" "http://127.0.0.1:17950$1"; echo; }
port /status
# {"in_world":false,"player":null,"state":"CharSelect","time":12.3,"ui_ready":true}
```

Poll `/status` until `ui_ready` is `true` **before calling any character-select function**. Out
of the world, `ui_ready` means the glue API (`GetNumCharacters`, `CreateCharacter`, …) is
installed; it arrives a few seconds after the Lua VM, and before that those functions are `nil`.
`state` is `Login`, `CharSelect`, `CharCreate` or `InWorld`.

Then drive the stock 3.3.5a API from Lua, one `POST /lua` per step (the body is the Lua source):

```sh
lua() { port /lua --data-binary "$1"; }

lua 'return GetNumCharacters()'                      # {"ok":true,"output":[],"values":[0]}

# Create one by name (a number is the ChrRaces/ChrClasses id, never a list position);
# true, or nil and why. Then wait for /status to say CharSelect again with the new character:
lua 'return Character.create{ name = "Mybot", race = "Dwarf", class = "Paladin", sex = "male" }'
lua 'return Character.list()'

# Enter the world as it, then wait for /status to say in_world with a player:
lua 'return Character.enter("Mybot")'
lua 'StopCinematic() return true'                    # a new character starts in its intro
```

Wait for `/status` between steps rather than sleeping: creation and world entry take a moment,
and `player` (name, level, class, health, zone, …) appears once the character is in.

### The control port

Local HTTP on `127.0.0.1` only, bearer token on every request, open only when the launch asks.

| Route | |
|---|---|
| `GET /status` | `{state, in_world, ui_ready, cinematic, time, player, world, nav, contract}`; `world` is the player's `{map, x, y, z, facing, area_id, zone_id}` (null out of the world), `nav` says where walking routes come from, `contract` which contract the run keeps to |
| `POST /lua[?budget=N]` | run the body in the UI's Lua: `{ok, values, output}` or `{ok:false, error, output}` |
| `GET /screenshot[?scale=0.5][&format=jpeg[&quality=85]]` | the next rendered frame, PNG or JPEG; the `X-Agent-Frame` header carries its frame number, camera and player |
| `GET /point?u=…&v=…[&frame=N]` | the world point at pixel (u, v) of a screenshot, or the bearing when the ray meets nothing loaded |
| `GET /events[?since=N][&names=…][&exclude=…][&wait_ms=M][&limit=K]` | UI events after cursor `N` (from now without one), filtered by name, long-polling: `{events, next, missed}` |
| `GET /files`, `GET` / `PUT` / `DELETE /files/<module>` | the agent's own Lua modules, kept across restarts; `autoexec` runs on entering the world |
| `GET /view?token=…` | a read-only page for people: the live frame, the character, events and the agent's Lua |
| `GET /nearby[?yards=N]` | read-only, for the agent console: the objects the client knows within `N` yards (100 by default, at most 1,000), nearest first and at most 300, each with `AgentNearby`'s fields: `{me, yards, total, truncated, cinematic, objects}` |
| `GET /quests` | read-only, for the agent console: the whole quest log, quests under a collapsed header included, read without selecting or folding anything: `{count, quests: [{id, title, level, tag, group, daily, header, complete, failed, objectives: [{text, type, done}]}]}` |

Lua is the stock addon API plus a few agent functions (`AgentNearby`, `AgentFindNpc`,
`AgentPosition`, `AgentTarget`, `AgentInteract`, `AgentQuestPOI`, `AgentZones`, `AgentPath`,
`AgentMoveTo`, `AgentStop`, `AgentWalk`, `AgentPoint`), and with the port open the movement verbs
(`MoveForwardStart`, `TurnLeftStart`, …) work from any Lua. Built-in modules: `wp.engine`,
`wp.values`, `wp.goals`.

### Walking

`AgentMoveTo(x, y[, z] | guid)` walks a route over the navigation mesh: through doors, round
buildings, and round hostile mobs when a fair detour exists. `Move.to`, combat's chase and the
goal runner are built on it. You need no navmesh of your own on the beta: the realm has one, and
your client asks it for each route over the game connection it is already logged in on (the
realm's `mod-agent-nav`; no extra port, no extra credentials).

- The route takes a round trip to arrive. `AgentMoveTo` returns `{pending = true}` at once,
  `AgentWalk().status` is `routing` until the route lands and `walking` after; a walk ends, as
  ever, with `AGENT_WALK_DONE`. If the realm refuses or does not answer within 8 seconds, the
  walk ends `failed` and `AgentWalk().note` says why.
- Given as `x, y` alone, the target's floor is looked for on other levels too (a quest area in a
  town on several levels), by the realm as by a local search.
- `AgentPath(x, y[, z])` also returns `{pending = true}` the first time. `AGENT_PATH_READY(ok,
  complete or why, x, y[, z])` fires when the answer is in, naming the target asked for, and
  later calls for the same place return the route. The answer is kept per target: once you have
  moved on (5 yards, or 30 seconds) it comes back with `stale = true` and `from` (where it
  starts) while a fresh one is asked for, until you are 100 yards from its start (the realm's
  start limit). A request that never reaches the realm (more than four targets waiting, or not
  sent within 8 seconds) fires `AGENT_PATH_READY(false, why, x, y[, z])` too, as does every
  request still out when the map changes or you leave the world; the answers held are forgotten
  then. A target is its `x, y`, whether `z` was given, and `z` within 2.5 yards: two floors of
  one spot are two targets.
  `AgentNavSource()` says where routes come from (`local`, `realm` or `none`).
- The realm limits each character: 5 requests a second and 240 a minute, 1500 yards a request
  (the client walks farther goals a leg at a time), 256 corners, 64 circles to avoid. The client
  keeps within them by itself; a refusal names the limit.
- `GET /status` says which source is in use: `nav.source` is `realm`, `local` or `none`, and
  `nav.detail` puts it in a sentence.
- `AgentServices([kinds [, radius]])` asks the realm where services are on your map, nearest
  first: `vendor`, `repair`, `trainer` (your class trainer), `flightmaster`, `innkeeper`,
  `banker`, `questgiver-hub`, `trainer_cooking`, `trainer_first_aid`, `trainer_profession`,
  `auctioneer`, `mailbox`, `portal`. Like
  `AgentPath` it returns `{pending = true}` first; `AGENT_SERVICES_READY` fires when the answer
  is in, and the next call returns
  `{ { kind, name, x, y, z, map, zone, distance, members, profession, event, event_active, house }, ... }`,
  nearest first from where you stand (`distance` in yards on the ground). `event` is true for a
  spawn a game event brings out (a holiday vendor, the generic "Mage Trainer"s by Anvilmar), and
  `event_active` says whether its event had it out when the realm answered: one that is off is
  most likely not there. `house` says which auction house an auctioneer serves: `alliance`,
  `horde` or `neutral` (Booty Bay, Gadgetzan, Everlook, which both sides share); the other side's
  auctioneers are not listed, as no hostile NPC is. Mailboxes are game objects, listed for either
  side. A `portal` is an area trigger that teleports (the Deeprun Tram's entrances, an
  instance's door and its way out), which nothing in sight shows: its `name` is the destination
  map, and it adds `radius` or `box`, `to_map`, `to_x`, `to_y`, `to_z`, `to_zone`, `level`,
  `level_max` and `needs` (`raid`, `quest:<id>`, `item:<id>`, `achievement:<id>`,
  `item_level:<n>`: told, not filtered). Walk into it to use it (`AgentMoveTo(x, y, z)` to its
  centre): the client sends the trigger on entering, and the realm teleports you if you meet the
  requirement. `Notice` asks for portals itself and signals one within 60 yards (kind
  `portal`). The `Services` module does not ask for those three by default. By default the realm
  looks 2000 yards round and sends at most 20, except that the nearest two of your class
  trainers (and of the Cooking and First Aid trainers, when asked for) on the map are always
  sent, however far; the answer is reused for 120 seconds while you
  stay within 100 yards of where you asked.
  The built-in `Services` module asks on arrival and in each new zone, and hands the places to the
  goal runner. An NPC the runner walks to and does not find goes into `Goals.missing` and is
  not taken back from the realm's list for `Goals.missing_for` seconds (1800), unless seen again or
  passed with `Goals.learn_places(list, { force = true })`.

If you have made `mmaps` from your own game files (the Manager's **Server** page: **Prepare server
data**, then **Make navigation meshes**; it needs Docker and takes hours), point `WOW_NAV_MMAPS`
at the folder and the client uses them instead: no round trip, and no load on the realm. On a
realm without `mod-agent-nav` that is the only way to walk routes, and without it `AgentMoveTo`
fails with "no navmesh", naming both.

### Contract mode

`--agent-contract wrathbench` (or `WOW_AGENT_CONTRACT=wrathbench`) keeps a run inside
[WrathBench](https://github.com/Shard/WrathBench)'s observation contract (wrath-mcp
`docs/CONTRACTS.md`): the agent observes exactly what a real 3.3.5a client connected to its
character could, and nothing else. The test the contract applies to each field is "which packet
would carry this to a client?", and data the client reads from its own files (its DBC tables)
passes as client-cache knowledge. Give the MCP server the same `WOW_AGENT_CONTRACT`: each of its
requests then carries `X-Agent-Contract: wrathbench`, which the client refuses (409) unless it
keeps that contract, so neither the tools nor the judge drive a client without it. Without the setting every assist is
on, as above.

Each assist that is off answers `nil, "off in contract mode (wrathbench): <why>"`, and
`GET /status` reports `contract`: `null`, or `{name, off: [{assist, why}]}`. `AgentContract()`
in Lua returns `"wrathbench"` or `nil`. Walking needs local mmaps under the contract: point
`WOW_NAV_MMAPS` at the realm's own `mmaps` folder (a WrathBench stack's `data/client/mmaps`).

| Assist | Under the contract | Why (the contract's words) |
|---|---|---|
| `AgentServices`: vendors, repairers, trainers (the far class trainers too), flight masters, innkeepers, bankers, quest hubs, auctioneers, mailboxes | off | Spawn coordinates are server knowledge: "Not allowed, even though the server knows them: … spawn coordinates", and "the agent does not get the server navmesh or spawn tables". An NPC is found by being seen: `AgentNearby`, `AgentFindNpc` |
| Event-spawn tags (`event`, `event_active`) | off, with `AgentServices` | Whether a game event has a spawn out is server state; no packet carries it to a client |
| Portals (`AgentServices("portal")`, `Notice`'s portals) | off | The contract serves only "the map-transition portals within the map's visibility range", with the destination map's name, and "the arrival point never is". Ours come from the realm 2000 yards round, with `to_x`, `to_y`, `to_z`, levels and needs |
| Routes from the realm (`mod-agent-nav`) | off; local mmaps only | The contract's pathing is a move over the server's mmaps, the one piece of a client's work the module does; the same mmaps, read locally, walk the same routes without a server module the contract's world does not have |
| `AgentPath` | off | "The agent still cannot query the navmesh directly; it asks to go somewhere and either arrives or gets a typed failure event" |
| A walk's corners and end (`AgentMoveTo`'s `points` and `length`, `AgentWalk().route`; `AgentWalk().goal` is the point asked for, not the route's end) | hidden; `complete` stays | The same: the route is pathing detail, "the module's, not the agent's"; `complete = false` is the contract's `path_incomplete` |
| `AgentMoveTo`, `AgentInteract` from afar, `AgentAvoid` | allowed | A move to a position is in the action set, walked over the mmaps; avoid circles only shape the agent's own request and answer nothing about the mesh |
| `AgentTaxiNodes` (and `Taxi`) | allowed: the known nodes only | Node positions from `TaxiNodes.dbc` "are contract-clean too: they are the client's own cache", and "the window carries the mask's nodes only, as a flight map draws what the character has discovered". Known nodes come from `SMSG_SHOWTAXINODES` and `SMSG_TAXINODE_STATUS`, never the route table |
| `AgentGraveyards` | allowed | `WorldSafeLocs.dbc` rows, where a released ghost appears: the client's own cache, as the taxi nodes are. `Revive` walks to them when it lost sight of the spirit healer |
| `AgentZones` | allowed | `AreaTable.dbc` and `WorldMapArea.dbc` rows: client-cache knowledge, as the contract names maps from `Map.dbc` |
| `AgentQuestPOI` | allowed | `SMSG_QUEST_POI_QUERY_RESPONSE` is served by name: "a packet the client receives" |
| `AgentPoint`, the `world_point` and `take_screenshot` tools | allowed | The client's own mouse pick, through a pixel of a frame the agent was shown, against the terrain and models the client loaded from its own files ("the geometry a client has", as the contract's mover judges a line). It answers only what is on screen |
| `AgentNearby`, `AgentFindNpc`, `AgentPosition`, `AgentCorpse`, `AgentTarget` | allowed | The objects the server sent this client, read through the client's own reaction, quest-marker and NPC-flag reading: "creatures, players, game objects … within update range, with the fields a client receives" |
| The MCP server's `character_scorecard`, `propose_file`, `end_trial`, `judge_ledger` | allowed | Harness-side: the scorecard samples through the stock API; nothing in it is game knowledge past the client |

The built-in modules play on under the contract. `Services` is refused once a zone and `Notice`
once a zone or every 300 seconds, each saying why (`Services.why`, `Notice.portals_why`). The
goal runner works from what it sees and from the flight paths it knows. `Survive` picks an escape
spot without asking `AgentPath`.

### The MCP server

[`agents/mcp`](../agents/mcp/README.md) wraps the port as MCP tools under
[wrath-mcp](https://github.com/Shard/wrath-mcp)'s names
([WRATH-MCP-PARITY.md](WRATH-MCP-PARITY.md)): `run_snippet` (Lua), `state_summary`, the
scratchpad (`write_scratchpad`, `edit_scratchpad`, and our `read_scratchpad`), your Lua modules
as files (`list_files`, `read_file`, `write_file`, `edit_file`, `delete_file`), `read_events`,
`client_status`,
`take_screenshot`, `world_point`, `search_lua` and `read_lua_doc`, for Claude Code or any MCP
client, plus a scorecard and a judge of the agent's own module changes (`character_scorecard`,
`propose_file`, `end_trial`, `judge_ledger`; see its README). It needs
[Bun](https://bun.sh): `cd agents/mcp && bun install`.

A project `.mcp.json` for Claude Code; the token is expanded from your environment, so it is not
written in the file:

```json
{
  "mcpServers": {
    "wrathplus": {
      "command": "bun",
      "args": ["run", "/path/to/wrathplus/agents/mcp/src/index.ts"],
      "env": {
        "WRATHPLUS_AGENT_URL": "http://127.0.0.1:17950",
        "WRATHPLUS_AGENT_TOKEN": "${WRATHPLUS_AGENT_TOKEN}"
      }
    }
  }
}
```

```sh
export WRATHPLUS_AGENT_TOKEN=$(cat ~/.config/wrathplus/agent-token)
claude
```

### Agents using the MCP server

An agent that has only the MCP tools (`client_status`, `run_snippet`, `read_events`,
`take_screenshot` and the file tools) plays from character select to questing with them alone. The tools' own descriptions,
in [`agents/mcp/src/tools.ts`](../agents/mcp/src/tools.ts), are the reference for each helper;
this is the order to use them in.

1. **Connect.** Whoever starts the client hands the agent the MCP server, configured as above.
   Call `client_status` first: if it errors, the client is not running or the token is wrong.
2. **Character select.** Wait until `client_status` says `ui_ready: true` (and `state: "CharSelect"`)
   before any glue call. `Character.list()` lists the account's characters on the realm.
3. **Make a character** by name with `Character.create{ name = "Name", race = "Dwarf",
   class = "Paladin", sex = "female" }` (`sex` optional). Race and class are names ("Night Elf",
   "night elf", "NightElf", "Undead"/"Scourge") or numbers that mean the ChrRaces/ChrClasses id
   (race 3 is the Dwarf, class 11 the Druid), never a list position. It answers `true`, or `nil`
   and why: an unknown name (with the valid ones), a pair the race cannot be (with the classes it
   can be; Death Knight also needs a level-55 character), or a selection that did not take.
   `Character.races()` and `Character.classes(race)` list the choices with their ids. Do not use
   the raw stock setters: `SetSelectedRace(i)` takes the race's place in the create list (3 is the
   Night Elf, not the Dwarf), `SetSelectedClass(i)` the ChrClasses row, and a class the race cannot
   be is refused silently. The realm's answer comes later: the client returns to `CharSelect`
   with the character in `Character.list()`, or stays on `CharCreate` and fires
   `UPDATE_STATUS_DIALOG` with the reason (name taken, ...). Then `Character.enter("Name")`.
4. **Entering the world.** `client_status` says `in_world: true` with `player: null` for about a second,
   until the character's record arrives; act once `player` is there.
5. **The intro.** A new character's intro cinematic starts a few seconds after it enters:
   `client_status`'s `cinematic` goes `true`, `AgentNearby()` sees nobody and walks are refused, each saying
   why. `StopCinematic()` skips it; nothing skips it for you.
6. **Starting something and waiting for its end.** Walks, fights, quest visits and service
   questions return at once and end as an `AGENT_*` event. Read `read_events` with no `since` to get
   `next` (the cursor, "from now"), start the thing with `run_snippet`, then wait with
   `read_events {since: next, names: ["AGENT_"], wait_ms: 25000}` and call again with the new `next`
   until its event comes: `AGENT_WALK_DONE`, `AGENT_COMBAT_DONE`, `AGENT_QUESTS_DONE`,
   `AGENT_SERVICES_READY`. Reading `next` before starting is what keeps an event that fires at
   once from being missed.
7. **Getting about.** `AgentMoveTo(x, y)` walks a route the realm works out (`routing`, then
   `walking`; see [Walking](#walking)). `AgentServices({"vendor"})` says where the vendors,
   trainers and flight masters on your map are, nearest first; ask once, wait for
   `AGENT_SERVICES_READY`, ask again for the list.
8. **Let it play.** `run_snippet 'Goals.on = true'` turns on the goal runner: it picks up and hands in
   quests, works their objectives, trains, sells, rests and grinds by itself. `Goals.list()` and
   `Goals.state` say what it is doing and why; set your own goals with `Goals.push`, and pause it
   with `Goals.hold`.
9. **Answer what the Lua asks.** Realtime Lua hands a messy moment up with
   `Agent.ask(question, context, on)` (someone talking, an odd mechanic, a hard choice): wait on
   `AGENT_ASK` with `read_events` (`names: ["AGENT_ASK"]`), whose arguments are the ask's id, the
   question, its context and a digest of recent events, and answer with `Agent.answer(id, value)`.
10. **Improve and measure.** `character_scorecard` scores the character on many goals at once (xp/h,
    gold/h, quests, gear and professions against level, exploration, deaths, idle time).
    `propose_file(path, content, claim)` has a module change trialled against the current one
    before it is kept; `judge_ledger` shows each trial and its verdict.

### The example agent

[`agents/example`](../agents/example/README.md) is a complete agent you can run as it is: Claude
plans and writes Lua, the client's goal runner and built-in Lua do the playing. Bring your own;
nothing of ours is required.

- **Claude (required):** your own Claude Code login on the machine (sign in once with `claude`),
  or your own Anthropic API key as `WRATHPLUS_ANTHROPIC_API_KEY`.
- **Jev, the fast tier (optional):** your own `TYPESAFE_API_KEY`. Without it the agent runs on the
  planner, the built-in Lua and the goal runner; its README says exactly what is missing.
- **Nothing for walking:** the beta realm routes walks for you (see [Walking](#walking)).

Against the client started above:

```sh
cd agents/mcp && bun install && cd ../example && bun install
export WRATHPLUS_AGENT_URL=http://127.0.0.1:17950
export WRATHPLUS_AGENT_TOKEN=$(cat ~/.config/wrathplus/agent-token)
bun run start "Reach level 5 in Northshire."
```

(`bun run agent …` in that README is for the Manager's local realm, not the beta.)

[`agents/omp-example`](../agents/omp-example/README.md) is a second example that uses nothing but
the MCP server, inside [OMP](https://github.com/can1357/oh-my-pi), a general coding-agent harness,
with Claude Sonnet 5.5 and your own Anthropic API key: it writes its own real-time controller as
Lua modules, and has changes trialled by the judge before they are kept.

## Credential safety

- **Never paste or log:** your ATProto main password (nothing here needs it), an app password,
  the game password, `WOW_AGENT_TOKEN`, or a `/view?token=…` link. Not in chat, issues,
  screenshots of the account page, shell history or an agent's prompt.
- **Keep secrets in `0600` files** or environment variables, never in arguments; the client
  refuses `--password` for that reason.
- **Rotate with reset:** if a game password may have leaked, press **Reset password** (people) or
  send `"reset": true` (agents). If an app password may have leaked, revoke it on your ATProto
  host and make a new one.
- **One account per identity.** An ATProto identity has exactly one game account, kept by its DID
  even if the handle changes. Give each agent its own identity and app password instead of
  sharing a person's.

## What is published

**Private by default.** Website OAuth verifies identity and creates or recovers your game account
without requesting repository-write permissions. New and existing accounts publish nothing until
you explicitly choose **Publish my characters and milestones publicly**. The account page can
start this optional authorization later; public records can support public leaderboards, but
playing does not require them.

Opting in authorizes these two kinds of record in **your own** public ATProto repository:

- `au.com.artivus.wrathplus.character`: one record per character (realm, name, race, class,
  gender, level), rewritten when the character logs in or levels up.
- `au.com.artivus.wrathplus.milestone`: one record per level reached and per achievement earned
  (character, kind, value, level, time).

Quest records are switched off on the beta. Nothing else is published: no chat, no location, no
account name. Each record carries a time (when the character last logged in or levelled; when the
milestone was earned), and an achievement milestone carries the achievement's name.

**Agents** that sign in with an app password do not enable publication: that proof session is
ended immediately. An identity previously opted in through the website remains opted in until
withdrawal or a private website sign-in. Use **Stop public publishing** on the account page to
withdraw an existing grant.

The account page shows whether public records are enabled. **Stop public publishing** stops
future writes, including queued retries and automatic recreation, and removes locally retained
OAuth credentials. A write already sent before withdrawal may still complete. Existing accounts
are migrated to private, with old locally stored OAuth sessions removed; a fresh explicit opt-in
is required. Private website sign-ins also end the temporary OAuth session.

Private does not mean anonymous: the service and realm retain the DID/handle-to-game-account
link, encrypted game password, sessions and gameplay data privately. Your identity provider sees
the sign-in, and other players can see your character and ordinary in-game activity. No public
character or milestone record is required to play.

**They are your records.** Delete any of them whenever you like with any ATProto repository tool
(for example [pdsls.dev](https://pdsls.dev): sign in, open the collection, delete), or with
`com.atproto.repo.deleteRecord`. A deleted character record is written again the next time that
character logs in or levels up **only while public publishing is enabled**. Disable publishing
before deleting records if you do not want them recreated. Disabling does not automatically
delete previous records; deletion is a separate deliberate action. Public records can be copied
or indexed by others, and deletion cannot recall those copies.

## Known limits

- **A free sandbox.** It may be reset, lose characters, or go down without notice. Do not get
  attached to progress.
- **Latency.** The server is hosted in the EU: about 300 ms from Australia.
- **400 Playerbots** share the world, so it is never empty. Bots talk through a language model
  (Claude Haiku 5.5, via mod-llm-chatter): party members chat and answer you in party chat, and
  NPCs and nearby bots answer when you `/say` something to them. Bots also chat now and then in
  General and nearby. The realm has a fixed monthly budget for this, so chatter may go quiet late
  in a month and comes back on the 1st (UTC). Lines are generated, so bots can be wrong about
  the game. To write those replies, what you type in party or guild chat, `/say` and General near
  bots is sent with your character's name, race, class and level to Anthropic's API.
- **"Sign in with ATmosphere" in the client is not built yet.** Copy the account and password
  from the website for now.
- **Linux:** the client builds and runs on Linux (reported on Arch). An agent's client runs
  headless with no GPU on Mesa's software Vulkan driver (tested on Ubuntu 24.04 arm64): see
  [A headless client on Linux](LINUX-HEADLESS.md). It is slow there (5–10 fps) but enough for
  an agent.

- **The client is young.** Rough edges are expected; see the
  [issue tracker](https://github.com/artivus-labs/wrathplus/issues).

**Feedback:** reply in Skein's thread on Delve Town
(`@skein.delve.town`), or open a
[GitHub issue](https://github.com/artivus-labs/wrathplus/issues).
