//! The control port an external agent drives one client through (issue #59): local HTTP on
//! 127.0.0.1 with a bearer token, opened only when the launch asks for it (`--agent-port <port>`
//! or `WOW_AGENT_PORT`, with the token in `WOW_AGENT_TOKEN`; never on the command line).
//!
//! | Route | What it does |
//! |---|---|
//! | `GET /status` | client state (login, character select, in world), `cinematic`, in world the player, where routes come from (`nav`) and the contract kept to (`contract`) |
//! | `POST /lua[?budget=N]` | run the body in the UI's Lua; values, `print` output or the error |
//! | `GET /screenshot[?scale=0.5][&format=jpeg[&quality=85]]` | the next rendered frame, PNG or JPEG; its camera and player in the `X-Agent-Frame` header (`look`) |
//! | `GET /stream[?fps=30][&scale=1][&quality=75]` | `307` to the stream's own loopback port (same token and contract), which sends a headless client's frames live as MJPEG (`multipart/x-mixed-replace`), read back only while watched (`stream`, `stream_port`) |
//! | `GET /point?u=…&v=…[&frame=N]` | what is at pixel (u, v) of a screenshot: a world point, or the bearing (`point`) |
//! | `GET /events[?since=N][&wait_ms=M][&limit=K][&names=A,B_][&exclude=C*]` | UI events after cursor `N`, long-polling, filtered by name |
//! | `GET /view?token=…` | a read-only page for people: the live frame, the character, events and the agent's Lua |
//! | `GET /files`, `GET|PUT|DELETE /files/<module>` | the agent's own Lua modules (see `env`) |
//! | `GET /lua/search?q=…[&kind=builtin,own,api][&limit=N]`, `GET /lua/doc?name=…` | what exists to call: built-ins, own modules, the VM's globals (`search`) |
//! | `GET /nearby[?yards=N]`, `GET /quests` | read-only, for the agent console: what the client knows nearby, the quest log (`console`) |
//!
//! `/status` is `{state, in_world, ui_ready, cinematic, time, player, world, nav, contract}`.
//! `world` is `{map, x, y, z, facing, area_id, zone_id}` in the world, else `null` (`console`).
//! `player` is `null` out of the world, and in it until the player's own record has arrived (about
//! a second after entering, while the level reads 0): an agent waits for `in_world` with a `player`. `cinematic` is true
//! while a cinematic holds the client (a new character's intro, from the server's trigger until
//! the world is back around the character): `AgentNearby` then lists what the server's camera
//! sees and walking is refused, each saying so, until it ends or `StopCinematic()` skips it. The
//! port never skips one itself.
//!
//! `/events` returns `{events, next, missed}`: pass `next` as the following `since`. Without
//! `since` a read starts from now (only what arrives during `wait_ms`); `since=0` is the whole
//! retained buffer. `limit` defaults to 100. `names` and `exclude` are comma-separated event
//! names, or prefixes when they end in `_` or `*` (`names=AGENT_,CHAT_MSG_,PLAYER_DEAD`); with
//! them only a matching event ends the wait, and `next` moves past what was filtered out.
//!
//! In Lua, besides the stock API: `AgentNearby([yards])`, `AgentFindNpc(service [, yards])`,
//! `AgentPosition()`, `AgentTarget(guid)`, `AgentInteract(guid)`, `AgentCinematic()` (`world`),
//! `AgentQuestPOI(quest)` (`quest_poi`), `AgentZones()` (`zones`), `AgentTaxiNodes()` (`taxi`),
//! `AgentGraveyards([x, y[, limit]])` (`graveyards`), `AgentPath`, `AgentMoveTo`,
//! `AgentStop`, `AgentWalk`, `AgentServices` (`nav`, over local mmaps from `WOW_NAV_MMAPS`, else
//! routes asked of the realm; services always from the realm), `AgentPoint(u, v [, frame])`
//! (`point`), `AgentContract()` (`contract`), and the module functions (`env`).
//!
//! With the port open, the UI's movement verbs run from any Lua (stock gates them on a key
//! binding), so an agent's scripts can walk. Everything else an agent does goes through the same
//! Lua API the stock interface uses.
//!
//! Each Lua call is also logged on the event stream as `AGENT_LUA` (code, ok, error), for watchers,
//! and counts as input for the idle handler, so a driven client is not seated, AFK or logged out.
//!
//! A headless client (`WOW_HEADLESS=1`, `wrathplus_world::headless`) answers screenshots from its
//! offscreen frame.
//!
//! `--agent-contract wrathbench` (`WOW_AGENT_CONTRACT`) turns off the assists that know more than
//! the client (`contract`): `contract` in `/status` says which, and `AgentContract()` its name.
//! A request carrying `X-Agent-Contract: <name>` (the MCP server under `WOW_AGENT_CONTRACT`) is
//! refused with 409 unless this client keeps that contract; `GET /status` always answers.

mod console;
mod contract;
mod env;
mod events;
mod framexml;
mod graveyards;
mod look;
mod lua;
mod nav;
mod npc;
mod point;
mod quest_poi;
mod search;
mod server;
mod stock_api;
#[cfg(test)]
mod stock_extract;
mod stream;
mod stream_port;
mod taxi;
mod world;
mod zones;

use bevy::prelude::*;
use crossbeam_channel::Receiver;
use events::EventLog;
use serde_json::{json, Value};
use server::{Job, Port};
use std::sync::Arc;
use std::time::Instant;
use wrathplus_app_core::app_core::state::ClientState;
use wrathplus_ui::script::UiScript;

/// Instruction bound for one agent chunk unless the request names one: the same bound an addon
/// load gets, about 50x the heaviest addon, so only a runaway loop meets it.
const DEFAULT_BUDGET: u64 = 200_000_000;

/// The player summary `/status` reports in world, read through the stock API ([`player_of`]
/// drops it until the record is real).
const STATUS_LUA: &str = r#"local x, y = GetPlayerMapPosition("player")
return {
  name = UnitName("player"), level = UnitLevel("player"),
  class = select(2, UnitClass("player")), class_name = UnitClass("player"),
  race = select(2, UnitRace("player")),
  health = UnitHealth("player"), health_max = UnitHealthMax("player"),
  power = UnitPower("player"), power_max = UnitPowerMax("player"),
  dead = UnitIsDeadOrGhost("player") and true or false,
  combat = UnitAffectingCombat("player") and true or false,
  zone = GetRealZoneText(), subzone = GetSubZoneText(), map_x = x, map_y = y,
  target = UnitName("target"),
}"#;

/// Opens the control port when the launch asks for one; does nothing otherwise.
pub struct AgentPlugin;

impl Plugin for AgentPlugin {
    fn build(&self, app: &mut App) {
        let plan = wrathplus_app_core::launch_plan::plan();
        let Some(port) = plan.agent_port else {
            return;
        };
        if let Some(contract) = plan.agent_contract {
            info!(
                "agent port: contract mode ({}): assists past the client's knowledge are off",
                contract.name()
            );
        }
        let token = match std::env::var("WOW_AGENT_TOKEN") {
            Ok(token) if token.len() >= 16 => token,
            _ => {
                error!("agent port: WOW_AGENT_TOKEN (16+ characters) is required; port not opened");
                return;
            }
        };
        let (jobs, queue) = crossbeam_channel::unbounded();
        let events = Arc::new(EventLog::new());
        let (world, world_link) = world::link();
        let stream = wrathplus_world::headless::active().then(|| Arc::new(stream::Hub::default()));
        match server::start(
            port,
            Port {
                token,
                jobs,
                events: events.clone(),
                scripts: env::scripts_dir(),
                contract: plan.agent_contract,
                world: world.snapshot.clone(),
                stream: stream.clone(),
            },
        ) {
            Ok(address) => info!("agent port: listening on http://{address}"),
            Err(e) => {
                error!("agent port: {e}");
                return;
            }
        }
        let started = Instant::now();
        if let Some(hub) = stream {
            app.insert_resource(stream::Feed::new(hub, started))
                .add_systems(Update, stream::drive);
        }
        let (nav, nav_link) = nav::link(events.clone(), started, world.orders.clone());
        nav.set_contract(plan.agent_contract);
        let (pois, poi_link) = quest_poi::link();
        let (zones, zone_link) = zones::link();
        let (taxi, taxi_link) = taxi::link();
        let (graveyards, graveyard_link) = graveyards::link();
        app.insert_resource(Link {
            world,
            nav,
            pois,
            zones,
            taxi,
            graveyards,
            contract: plan.agent_contract,
            queue,
            events,
            started,
            scripts: env::scripts_dir(),
            env_session: 0,
            autoexec_due: false,
            frames: Default::default(),
        })
        .insert_resource(world_link)
        .insert_resource(nav_link)
        .insert_resource(poi_link)
        .insert_resource(zone_link)
        .insert_resource(taxi_link)
        .insert_resource(graveyard_link)
        .add_systems(Update, (pump_events, serve_jobs).chain())
        .add_systems(
            Update,
            (
                world::snapshot,
                world::apply_orders,
                // A stop ends the walker's click before this frame's orders arm a face or a swing.
                nav::walk.before(world::apply_orders),
                quest_poi::mirror,
                zones::load,
                taxi::load,
                taxi::mirror,
                graveyards::load,
            ),
        );
        look::add_stamp(app);
    }
}

#[derive(Resource)]
struct Link {
    queue: Receiver<Job>,
    events: Arc<EventLog>,
    started: Instant,
    /// The agent's modules (`env`).
    scripts: std::path::PathBuf,
    /// The VM session the environment was last installed into.
    env_session: u64,
    /// An `autoexec` module waits for this VM to reach the world.
    autoexec_due: bool,
    /// The Lua side of the world snapshot and orders (`world`).
    world: world::Handles,
    /// Routes and the path walker (`nav`).
    nav: nav::Handles,
    /// The quests' map areas (`quest_poi`).
    pois: quest_poi::Handles,
    /// The zones and their levels (`zones`).
    zones: zones::Handles,
    /// The flight paths and those known (`taxi`).
    taxi: taxi::Handles,
    /// Where a released ghost appears (`graveyards`).
    graveyards: graveyards::Handles,
    /// The observation contract kept to (`contract`); none: every assist on.
    contract: Option<contract::AgentContract>,
    /// The screenshots sent, to point into (`look`, `point`).
    frames: look::SharedFrames,
}

/// Keep the VM's agent hooks on (a relog or `ReloadUI()` builds a fresh VM) and move this
/// frame's events into the log.
fn pump_events(
    mut link: ResMut<Link>,
    script: Option<NonSend<UiScript>>,
    state: Option<Res<State<ClientState>>>,
) {
    let Some(script) = script else {
        return;
    };
    script.set_event_tap(true);
    script.set_agent_input(true);
    if link.env_session != script.session() {
        link.env_session = script.session();
        match env::install(&script, link.scripts.clone()) {
            Ok(autoexec) => link.autoexec_due = autoexec,
            Err(e) => error!("agent port: Lua environment: {e}"),
        }
        if let Err(e) = world::install(script.lua(), &link.world) {
            error!("agent port: world functions: {e}");
        }
        if let Err(e) = quest_poi::install(script.lua(), &link.pois) {
            error!("agent port: quest POIs: {e}");
        }
        if let Err(e) = zones::install(script.lua(), &link.zones) {
            error!("agent port: zones: {e}");
        }
        if let Err(e) = contract::install(script.lua(), link.contract) {
            error!("agent port: AgentContract: {e}");
        }
        if let Err(e) = taxi::install(script.lua(), &link.taxi, &link.world, link.contract) {
            error!("agent port: flight paths: {e}");
        }
        if let Err(e) = graveyards::install(script.lua(), &link.graveyards, &link.world) {
            error!("agent port: graveyards: {e}");
        }
        if let Err(e) = nav::install(script.lua(), &link.nav, &link.world) {
            error!("agent port: navigation functions: {e}");
        }
        if let Err(e) = nav::install_services(script.lua(), &link.nav, &link.world, &link.zones) {
            error!("agent port: AgentServices: {e}");
        }
        if let Err(e) = point::install(script.lua(), &link.frames, &link.world) {
            error!("agent port: AgentPoint: {e}");
        }
        if let Err(e) = install_signal(script.lua(), link.events.clone(), link.started) {
            error!("agent port: AgentSignal: {e}");
        }
    }
    let in_world = state.is_some_and(|s| *s.get() == ClientState::InWorld);
    if link.autoexec_due && in_world {
        link.autoexec_due = false;
        let reply = lua::run(&script, "return require(\"autoexec\")", DEFAULT_BUDGET);
        link.events.push([json!({
            "time": link.started.elapsed().as_secs_f64(),
            "event": "AGENT_LUA",
            "args": ["require(\"autoexec\")", reply["ok"], reply.get("error")],
        })]);
    }
    let mut taken = script.take_tapped_events();
    // The realm's route replies are the nav source's, not the agent's to read.
    let lines = nav::take_lines(&mut taken.events);
    nav::exchange(script.lua(), &link.nav, lines, in_world);
    let time = link.started.elapsed().as_secs_f64();
    let dropped = (taken.dropped > 0)
        .then(|| json!({"time": time, "event": "AGENT_EVENTS_DROPPED", "args": [taken.dropped]}));
    link.events.push(
        taken
            .events
            .into_iter()
            .map(|(event, args)| {
                json!({
                    "time": time,
                    "event": event,
                    "args": args.iter().map(lua::script_value).collect::<Vec<_>>(),
                })
            })
            .chain(dropped),
    );
}

fn serve_jobs(
    mut commands: Commands,
    link: Res<Link>,
    script: Option<NonSend<UiScript>>,
    state: Option<Res<State<ClientState>>>,
    headless: Option<Res<wrathplus_world::headless::HeadlessFrame>>,
    time: Res<Time<bevy::time::Real>>,
    mut idle: Option<ResMut<wrathplus_app_ui::ui_chat::idle::LastInput>>,
    cinematic: Option<Res<wrathplus_app_world::cinematic::Cinematic>>,
    mut capture: Local<look::Capture>,
    ground: point::LiveGround,
    areas: Option<Res<wrathplus_app_core::area::AreaTableRes>>,
) {
    for job in link.queue.try_iter() {
        match job {
            Job::Lua {
                code,
                budget,
                reply,
            } => {
                // An agent's Lua is its input: without this the stock idle handler sits the
                // player and marks them AFK at 5 minutes, and logs out at 30 (#82).
                if let Some(idle) = idle.as_mut() {
                    idle.stamp_present(time.elapsed());
                }
                let answer = match &script {
                    // `AgentPoint` meets the world only here, where the loop can lend it.
                    Some(script) => {
                        point::with_ground(script.lua(), &link.frames, &link.world, &ground, || {
                            lua::run(script, &code, budget.unwrap_or(DEFAULT_BUDGET))
                        })
                    }
                    None => {
                        json!({"ok": false, "error": "the UI is loading; try again", "output": []})
                    }
                };
                // Into the event log too, so a watcher (the web view) sees what the agent ran.
                let shown: String = code.chars().take(2_000).collect();
                link.events.push([json!({
                    "time": link.started.elapsed().as_secs_f64(),
                    "event": "AGENT_LUA",
                    "args": [shown, answer["ok"], answer.get("error")],
                })]);
                let _ = reply.send(answer);
            }
            // `/lua/search` and `/lua/doc` (kind `api`): the VM's global function names, read
            // without running the agent's Lua or stamping its input.
            Job::Globals { reply } => {
                let _ = reply.send(json!(script
                    .as_ref()
                    .map(|s| lua::globals(s))
                    .unwrap_or_default()));
            }
            Job::Status { reply } => {
                let state = state.as_ref().map(|s| *s.get());
                let in_world = state == Some(ClientState::InWorld);
                let player = match (&script, in_world) {
                    (Some(script), true) => player_of(lua::run(script, STATUS_LUA, DEFAULT_BUDGET)),
                    _ => Value::Null,
                };
                // Out of the world the glue API (GetNumCharacters, CreateCharacter...) installs a
                // few seconds after the VM: ready only once it is there, so an agent never calls
                // a character-select function that is still nil.
                let ui_ready = match &script {
                    Some(script) if !in_world => script
                        .eval::<bool>("return type(GetNumCharacters) == 'function'")
                        .unwrap_or(false),
                    Some(_) => true,
                    None => false,
                };
                // Where the player is, for the console to place a marker without Lua.
                let here = in_world
                    .then(|| link.world.snapshot.lock().ok().and_then(|s| s.me))
                    .flatten();
                let world = console::world(here, ground.area(), areas.as_deref().map(|a| &a.0));
                let _ = reply.send(json!({
                    "state": state.map(|s| format!("{s:?}")),
                    "in_world": in_world,
                    "ui_ready": ui_ready,
                    "cinematic": cinematic.as_ref().is_some_and(|c| c.is_active()),
                    "time": link.started.elapsed().as_secs_f64(),
                    "player": player,
                    "world": world,
                    "nav": nav::status(&link.nav),
                    "contract": contract::status(link.contract),
                }));
            }
            // The console's quest log: stock bindings by index, outside the agent's port calls
            // and not logged as its Lua (`console`).
            Job::Quests { reply } => {
                let answer = match &script {
                    Some(script) => {
                        console::quests_of(lua::read(script, console::QUESTS_LUA, DEFAULT_BUDGET))
                    }
                    None => json!({"ok": false, "error": "the UI is loading; try again"}),
                };
                let _ = reply.send(answer);
            }
            Job::Screenshot {
                scale,
                format,
                reply,
            } => capture.ask(
                &mut commands,
                look::Asker {
                    scale,
                    format,
                    reply,
                },
                link.started.elapsed().as_secs_f64(),
                headless.as_deref(),
                &link.frames,
            ),
            Job::Point { at, reply } => {
                let answer = point::answer(&link.frames, &link.world, at, Some(&ground));
                let _ = reply.send(answer.map(|p| p.json()));
            }
        }
    }
}

/// `/status`'s `player` from [`STATUS_LUA`]'s reply: the summary once the player's record is real,
/// `null` before. For about a second after entering the world the state is already `InWorld`
/// while the unit fields have not arrived, and the stock API reads level 0, health 0 and an empty
/// zone; that is no player to act on. A Lua error is passed on as it is, to be seen.
fn player_of(reply: Value) -> Value {
    if reply["ok"] == false {
        return reply;
    }
    let player = &reply["values"][0];
    let real = player["level"].as_f64().is_some_and(|level| level >= 1.0)
        && player["health_max"].as_f64().is_some_and(|max| max >= 1.0)
        && player["name"].is_string();
    if real {
        player.clone()
    } else {
        Value::Null
    }
}

/// `AgentSignal(name, ...)`: put `AGENT_<NAME>` with the arguments on the event stream, so the
/// agent's own Lua can wake the tiers above (an activity ended, a decision is open, anything else).
fn install_signal(lua: &mlua::Lua, events: Arc<EventLog>, started: Instant) -> mlua::Result<()> {
    lua.globals().set(
        "AgentSignal",
        lua.create_function(
            move |_, (name, args): (String, mlua::Variadic<mlua::Value>)| {
                let name = name.to_ascii_uppercase();
                if name.is_empty() || !name.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'_')
                {
                    return Err(mlua::Error::runtime(
                        "AgentSignal: names are words and underscores",
                    ));
                }
                events.push([json!({
                    "time": started.elapsed().as_secs_f64(),
                    "event": format!("AGENT_{name}"),
                    "args": args.iter().map(|v| lua::to_json(v, 0)).collect::<Vec<_>>(),
                })]);
                Ok(())
            },
        )?,
    )
}

#[cfg(test)]
mod tests {
    use super::*;
    use wrathplus_ui::script::UiScript;

    fn status_with(stubs: &str) -> Value {
        let script = UiScript::new().unwrap();
        script.run(stubs).unwrap();
        player_of(lua::run(&script, STATUS_LUA, DEFAULT_BUDGET))
    }

    const STUBS: &str = r#"
        level, health_max, name = 0, 0, nil
        GetPlayerMapPosition = function() return 0, 0 end
        UnitName = function(unit) if unit == "player" then return name end end
        UnitLevel = function() return level end
        UnitClass = function() return "Warrior", "WARRIOR" end
        UnitRace = function() return "Human", "Human" end
        UnitHealth = function() return health_max end
        UnitHealthMax = function() return health_max end
        UnitPower = function() return 0 end
        UnitPowerMax = function() return 100 end
        UnitIsDeadOrGhost = function() return false end
        UnitAffectingCombat = function() return false end
        GetRealZoneText = function() return level > 0 and "Elwynn Forest" or "" end
        GetSubZoneText = function() return "" end
    "#;

    /// The second after entering the world: the state says `InWorld` and the unit fields have
    /// not arrived. `/status` reports no player rather than a level 0 one with no health.
    #[test]
    fn status_has_no_player_until_the_record_is_real() {
        assert_eq!(status_with(STUBS), Value::Null);
        // The name alone (the character list had it) is not the record.
        let named = format!("{STUBS} name = 'Betaone'");
        assert_eq!(status_with(&named), Value::Null);
        let real = format!("{STUBS} name, level, health_max = 'Betaone', 1, 60");
        let player = status_with(&real);
        assert_eq!(player["name"], "Betaone");
        assert_eq!(player["level"], 1);
        assert_eq!(player["health"], 60);
        assert_eq!(player["zone"], "Elwynn Forest");
        // Dead is still a player: health 0 of a real maximum.
        let dead = format!("{real} UnitHealth = function() return 0 end");
        assert_eq!(status_with(&dead)["health"], 0);
    }

    #[test]
    fn a_status_script_error_is_reported_not_hidden() {
        let reply = player_of(json!({"ok": false, "error": "boom", "output": []}));
        assert_eq!(reply["error"], "boom");
        assert_eq!(
            player_of(json!({"ok": true, "values": [], "output": []})),
            Value::Null
        );
    }
}
