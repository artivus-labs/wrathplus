//! Routes and walking for agents (#68): paths over the realm's mmaps navmesh, walked through the
//! client's click-to-move one corner at a time, so the character moves as a player clicking along
//! the way would.
//!
//! The navmesh is local when the client has one: the mmaps folder in `WOW_NAV_MMAPS` (the launcher
//! passes `<server data>/mmaps`), searched by `wrathplus-nav` with the server's own Detour.
//! Without one, or for a map it lacks, the realm is asked (`realm`: `mod-agent-nav` answers route
//! requests over the game connection, probed on entering the world); the same search runs there.
//! A realm route takes a round trip, so the walk is `routing` until it arrives. `/status` says
//! which source is in use.
//!
//! Lua (`api`): `AgentPath(x, y[, z] | guid)` → `{complete, length, points = {{x, y, z}, ...}}`
//! (without `z` the floor is looked for: the player's height first, then others, see `heights`;
//! a realm asked for the route runs the same search; its answer comes as `AGENT_PATH_READY(ok,
//! complete | why, x, y[, z])` and is kept per target, returned `stale` with its `from` once the
//! player has moved on, see [`PATH_KEEP`]); `AgentNavSource()` says where routes come from
//! (`local`, `realm`, `none`); `AgentMoveTo(x, y[, z] | guid)` starts
//! walking; `AgentInteract(guid)` from farther than a few
//! yards walks the route, then interacts; `AgentStop()`; `AgentWalk()` → `{status,
//! remaining, goal, asked, any_height, note, route, interact}` (`route`: the corners still ahead; `interact`: the
//! guid the walk ends talking to) with status `idle`, `routing` (the realm's route is on its way),
//! `walking`, `arrived`, `stopped`, `failed` (refused, or no route) or `stuck` (a corner not
//! reached). Each end but `stopped` is put on the event stream as `AGENT_WALK_DONE` with the
//! status. `AgentAvoid({{x, y, radius}, ...})` gives circles every later route goes round when a
//! fair detour exists (an agent's hostile mobs); `AgentAvoid({})` clears.
//!
//! While a cinematic holds the client (`world::CINEMATIC_NOTE`), `AgentMoveTo` refuses (`nil`, the
//! reason; the walk reads `failed`, announced once however often it is asked), `AgentInteract`
//! takes the straight approach, and `AgentWalk()` carries the reason in `note` with
//! `cinematic = true`. A walk already under way, or a realm route that arrives meanwhile, waits:
//! the walker takes no step until the cinematic ends, then carries on.
//!
//! In contract mode (`contract`) routes come from local mmaps alone (the realm is never probed or
//! asked), `AgentPath` answers `nil, why`, and a walk's corners are not shown: `AgentMoveTo`
//! returns `{complete}` without `points` or `length`, and `AgentWalk()` has no `route` and its
//! `goal` is the point asked for, never the route's end.
//!
//! A corner click-to-move falls short of is tried again after a push (forward held with a jump),
//! then the walk is routed round the spot, twice at most, before it ends as `stuck` (`walker`).

mod api;
mod realm;
mod services;
mod walker;

#[cfg(test)]
use api::pump;
pub(crate) use api::{exchange, install, status, take_lines};
pub(crate) use services::install as install_services;
pub(crate) use walker::walk;
use walker::{PUSH_END, SETTLE};

use crate::world;
use bevy::prelude::*;
use realm::{Ask, Outcome, Purpose, Remote, Source};
use std::collections::VecDeque;
use std::path::PathBuf;
use std::sync::atomic::{AtomicU32, Ordering};
use std::sync::{Arc, Mutex};
use wrathplus_nav::{NavMesh, Route};

#[derive(Default)]
pub(crate) struct Walk {
    queue: VecDeque<[f32; 3]>,
    goal: Option<[f32; 3]>,
    /// Where the walk was asked to go, as asked: `goal` becomes the route's end, which in contract
    /// mode is the navmesh's and not shown (`AgentWalk().goal` is this instead).
    asked: Option<[f32; 3]>,
    status: &'static str,
    note: Option<String>,
    stop: bool,
    /// The corner click-to-move is walking to, and whether it is the second try.
    corner: Option<[f32; 3]>,
    retried: bool,
    /// Interact with this object on arrival (`AgentInteract` from afar).
    then_interact: Option<u64>,
    /// A walk that failed in Lua (no route), to announce from the walker.
    failed: bool,
    /// The map the route is on, and how often a stuck walk has been routed again from where the
    /// player stood.
    map: u32,
    replans: u8,
    /// Which walk this is: a realm route asked for an earlier one is dropped when it arrives.
    ticket: u32,
    /// The route under way is a leg toward a goal past the realm's distance limit, begun here.
    leg: bool,
    leg_from: Option<[f32; 3]>,
    /// The route awaited replaces one the walk was already on (a stuck corner, the next leg).
    rerouting: bool,
    /// The goal's height is the player's, a guess: the route search may look on other levels.
    any_height: bool,
    /// Whether the caller omitted `z` (`AgentMoveTo(x, y)`), kept across the whole walk for
    /// `AgentWalk().any_height` so resuming the walk preserves floor search.
    asked_any_height: bool,
    /// Where this walk bumped into something the navmesh does not know (`[x, y, radius]`): each
    /// fresh route goes round them, with `AgentAvoid`'s circles.
    bumps: Vec<[f32; 3]>,
    /// Frames a new walk's first step may still be refused before the walk fails ([`walker::SETTLE`]).
    settle: u8,
    /// When the push before a second try ends ([`walker::PUSH`]), on [`Handles::now`]'s clock;
    /// forward is held until then.
    pushing: Option<f64>,
    /// Where click-to-move last gained ground and when, for [`walker::stalled`].
    gained: Option<([f32; 3], f64)>,
    /// A new walk whose first corner is not clicked yet ([`walker::step`]).
    fresh: bool,
    /// True while walking a 3D flight route via `AutoMove::fly_to` (`CAN_FLY` granted).
    flying: bool,
}

/// One of `AgentPath`'s answers from the realm, kept for the calls that read it.
struct PathAnswer {
    from: [f32; 3],
    /// The target as [`realm::same_target`] knows it: the point, and whether its height was given.
    to: [f32; 3],
    any_height: bool,
    /// The world it was asked in ([`Remote::generation`]).
    generation: u32,
    at: f64,
    /// True when the target was past the realm's distance limit and this is the first leg.
    leg: bool,
    result: Result<Route, String>,
}

pub(crate) struct Mesh {
    dir: Option<PathBuf>,
    mesh: Option<NavMesh>,
    /// The map the local folder was last found not to cover, and why.
    missing: Option<(u32, String)>,
    /// `AgentAvoid`'s circles, WoW `[x, y, radius]`, applied to each route.
    avoid: Vec<[f32; 3]>,
    remote: Remote,
    /// `AgentPath`'s answers from the realm, one per target, the last read first
    /// ([`PATH_ANSWERS`] at most), all from the world the client is in.
    paths: VecDeque<PathAnswer>,
    /// `AgentServices`: the question out and the last answer.
    services: services::State,
    /// The observation contract kept to (`contract`): no realm routes, services or path queries.
    contract: Option<crate::contract::AgentContract>,
}

/// Everything the Lua functions, the walker and the realm pump share.
#[derive(Clone)]
pub(crate) struct Handles {
    walk: Arc<Mutex<Walk>>,
    mesh: Arc<Mutex<Mesh>>,
    tickets: Arc<AtomicU32>,
    /// Milliseconds added to the clock: tests move time on with it.
    ahead: Arc<AtomicU32>,
    /// Where a walk's end is announced (`AGENT_WALK_DONE`), to wake the tiers above.
    events: Arc<crate::events::EventLog>,
    started: std::time::Instant,
    /// The world's orders, for the interaction a walk ends in.
    orders: crossbeam_channel::Sender<world::Order>,
    /// The world's snapshot (set by [`install`]): which map the player is on, for [`pump`].
    world: Arc<std::sync::OnceLock<world::Handles>>,
}

#[derive(Resource)]
pub(crate) struct NavLink(Handles);

pub(crate) fn link(
    events: Arc<crate::events::EventLog>,
    started: std::time::Instant,
    orders: crossbeam_channel::Sender<world::Order>,
) -> (Handles, NavLink) {
    let handles = Handles {
        walk: Arc::new(Mutex::new(Walk {
            status: "idle",
            ..Default::default()
        })),
        mesh: Arc::new(Mutex::new(Mesh {
            dir: std::env::var_os("WOW_NAV_MMAPS").map(PathBuf::from),
            mesh: None,
            missing: None,
            avoid: Vec::new(),
            remote: Remote::new(),
            paths: VecDeque::new(),
            services: services::State::default(),
            contract: None,
        })),
        tickets: Arc::new(AtomicU32::new(0)),
        ahead: Arc::new(AtomicU32::new(0)),
        events,
        started,
        orders,
        world: Arc::default(),
    };
    (handles.clone(), NavLink(handles))
}

impl Handles {
    /// Keep to `contract` (`--agent-contract`), before the Lua functions are installed.
    pub(crate) fn set_contract(&self, contract: Option<crate::contract::AgentContract>) {
        if let Ok(mut mesh) = self.mesh.lock() {
            mesh.contract = contract;
        }
    }

    fn contract(&self) -> Option<crate::contract::AgentContract> {
        self.mesh.lock().ok().and_then(|m| m.contract)
    }

    fn now(&self) -> f64 {
        self.started.elapsed().as_secs_f64()
            + f64::from(self.ahead.load(Ordering::Relaxed)) / 1000.0
    }

    fn ticket(&self) -> u32 {
        self.tickets.fetch_add(1, Ordering::Relaxed) + 1
    }

    /// Put a walk's end on the event stream.
    fn announce(&self, event: &str, args: serde_json::Value) {
        self.events.push([serde_json::json!({
            "time": self.now(),
            "event": event,
            "args": args,
        })]);
    }

    fn walk_done(&self, status: &str) {
        self.announce("AGENT_WALK_DONE", serde_json::json!([status]));
    }
}

/// World coordinates to Bevy (x right, y up, z back), as `wrathplus_assets::coords::wow_to_bevy`.
fn to_bevy(p: [f32; 3]) -> Vec3 {
    Vec3::new(-p[1], p[2], -p[0])
}

fn to_wow(b: Vec3) -> [f32; 3] {
    [-b.z, -b.x, b.y]
}

fn level(a: [f32; 3], b: [f32; 3]) -> f32 {
    (a[0] - b[0]).hypot(a[1] - b[1])
}

fn dist3d(a: [f32; 3], b: [f32; 3]) -> f32 {
    let (dx, dy, dz) = (a[0] - b[0], a[1] - b[1], a[2] - b[2]);
    (dx * dx + dy * dy + dz * dz).sqrt()
}

/// Horizontal distance past which a 3D flight climbs to a cruise altitude before cruising.
pub(super) const FLY_CRUISE_MIN_DIST: f32 = 15.0;
/// Altitude added above `max(start.z, goal.z)` for a cruise leg, clearing cliffs and walls.
pub(super) const FLY_CRUISE_CLEARANCE: f32 = 25.0;
/// Grounded fliers stay on the ground navmesh for short, flat walks within these bounds.
pub(super) const FLY_DIRECT_MAX_DIST: f32 = 25.0;
pub(super) const FLY_DIRECT_MAX_DZ: f32 = 8.0;

/// Builds a client-local 3D flight route from `from` to `to`: direct for short hops, or
/// climb → cruise → descend over cliffs and obstacles.
pub(super) fn flight_route(from: [f32; 3], to: [f32; 3]) -> Route {
    let mut points = vec![from];
    if level(from, to) > FLY_CRUISE_MIN_DIST {
        let cruise_z = from[2].max(to[2]) + FLY_CRUISE_CLEARANCE;
        if from[2] < cruise_z - 2.0 {
            points.push([from[0], from[1], cruise_z]);
        }
        points.push([to[0], to[1], cruise_z]);
    }
    points.push(to);
    Route {
        points,
        complete: true,
        steep: false,
    }
}

/// Peeks a local mmaps endpoint height for a 2D target without touching the realm.
pub(super) fn local_height(mesh: &Mutex<Mesh>, me: world::Me, to: [f32; 3]) -> Option<f32> {
    let mut mesh = mesh.lock().ok()?;
    let nav = mesh.local(me.map).ok()?;
    nav.set_avoid(&[]);
    if let Ok(r) = nav.route(me.pos, to) {
        if r.complete {
            return r.points.last().map(|p| p[2]);
        }
    }
    heights(to[2])
        .filter_map(|z| nav.route(me.pos, [to[0], to[1], z]).ok())
        .find(|r| r.complete)
        .and_then(|r| r.points.last().map(|p| p[2]))
}

/// A route now (local mmaps or cached realm answer), or asked of the realm: its [`Outcome`] comes
/// through [`pump`]. The `bool` is `leg`: true when the target is past the realm's distance limit.
#[derive(Debug)]
pub(crate) enum Plan {
    Ready(Route, bool),
    /// `AgentPath` only: the realm's answer for this target, from a while ago or from `from`, a
    /// few yards back; a fresh one has been asked for.
    Held(Route, [f32; 3], bool),
    Asked,
}

/// How long `AgentPath`'s answer from the realm is fresh, and how far (yards) the player may have
/// moved from where it was asked. Past either it is still returned, marked `stale`, while a fresh
/// one is asked for (no more often than every [`PATH_REASK`] seconds).
const PATH_FRESH: f64 = 30.0;
const PATH_NEAR: f32 = 5.0;
const PATH_REASK: f64 = 2.0;
/// How far (yards) from where it was asked an answer is kept: the realm's `AgentNav.MaxStartDistance`
/// (`mod-agent-nav`'s default, 100; the probe's answer does not carry it), past which a route
/// starts too far from the character to be walked.
const PATH_KEEP: f32 = 100.0;
/// How many targets' answers are kept, the least recently read dropped first.
const PATH_ANSWERS: usize = 12;

/// What is known for `AgentPath` to `to` from `at`.
enum Held {
    /// Nothing: ask the realm.
    None,
    Fresh(Result<Route, String>, bool),
    /// An answer from `from`, or older than [`PATH_FRESH`]; `reask`: time to ask again.
    Stale {
        result: Result<Route, String>,
        leg: bool,
        from: [f32; 3],
        reask: bool,
    },
}

impl Mesh {
    /// The answer kept for `to`, made the most recently read; answers past [`PATH_KEEP`] from
    /// `at`'s are forgotten, and any from another world (cleared on the change by [`pump`]).
    fn held_path(&mut self, at: [f32; 3], to: [f32; 3], any_height: bool, now: f64) -> Held {
        let generation = self.remote.generation();
        self.paths
            .retain(|p| p.generation == generation && level(p.from, at) <= PATH_KEEP);
        let same = |p: &PathAnswer| realm::same_target(p.to, p.any_height, to, any_height);
        let Some(i) = self.paths.iter().position(same) else {
            return Held::None;
        };
        let answer = self.paths.remove(i).expect("found above");
        let result = answer.result.clone();
        let (from, age, leg) = (answer.from, now - answer.at, answer.leg);
        self.paths.push_front(answer);
        if age < PATH_FRESH && level(from, at) < PATH_NEAR {
            return Held::Fresh(result, leg);
        }
        Held::Stale {
            result,
            leg,
            from,
            reask: age >= PATH_REASK,
        }
    }

    /// Keep `AgentPath`'s answer for `ask`'s target, in place of an older one; an answer to an ask
    /// from another world is not kept.
    fn keep_path(&mut self, ask: &realm::Ask, at: f64, result: Result<Route, String>, leg: bool) {
        if ask.generation != self.remote.generation() {
            return;
        }
        self.paths
            .retain(|p| !realm::same_target(p.to, p.any_height, ask.to, ask.any_height));
        self.paths.push_front(PathAnswer {
            from: ask.from,
            to: ask.to,
            any_height: ask.any_height,
            generation: ask.generation,
            at,
            leg,
            result,
        });
        self.paths.truncate(PATH_ANSWERS);
    }
}

impl Mesh {
    /// Open the local navmesh for `map`; `Err` says why there is none (`None`: no folder set).
    fn local(&mut self, map: u32) -> Result<&mut NavMesh, Option<String>> {
        if let Some((_, why)) = self.missing.as_ref().filter(|(m, _)| *m == map) {
            return Err(Some(why.clone()));
        }
        if self.mesh.as_ref().is_none_or(|m| m.map() != map) {
            let dir = self.dir.clone().ok_or(None)?;
            match NavMesh::open(&dir, map) {
                Ok(mesh) => self.mesh = Some(mesh),
                Err(why) => {
                    self.missing = Some((map, why.clone()));
                    return Err(Some(why));
                }
            }
        }
        Ok(self.mesh.as_mut().expect("opened above"))
    }
}

/// How far apart, and how many each way, the heights tried for a target given without one.
const HEIGHT_STEP: f32 = 15.0;
const HEIGHT_TRIES: u8 = 10;

/// The heights to try for a target given as `x, y` alone, after the player's own: the nearest
/// first, up then down. A quest's map area, a zone's centre and a remembered spot are flat
/// points, and in a town on several levels the floor under one is rarely at the height the walk
/// starts from: from Goldshire (z 58) the Dwarven District's smithy floor (z 95) is not what the
/// search box finds first, and the route ends 148 yards short on another level. `mod-agent-nav`
/// tries the same heights (`AgentNavRoute.h`, `Heights`) for a request marked `h`.
pub(crate) fn heights(z: f32) -> impl Iterator<Item = f32> {
    (1..=HEIGHT_TRIES).flat_map(move |i| {
        let d = HEIGHT_STEP * f32::from(i);
        [z + d, z - d]
    })
}

/// A route over the map's navmesh, round `AgentAvoid`'s circles and `bumps` (a walk's own): at
/// once from local mmaps, or asked of the realm for `purpose`. With `any_height` the target's
/// height is a guess (the player's own): when no complete route ends there, other heights are
/// tried ([`heights`]), and the first that gives one is taken; the realm does the same.
fn route_in(
    mesh: &Mutex<Mesh>,
    me: world::Me,
    to: [f32; 3],
    bumps: &[[f32; 3]],
    any_height: bool,
    purpose: Purpose,
    now: f64,
) -> Result<Plan, String> {
    let mut mesh = mesh
        .lock()
        .map_err(|_| "navmesh lock poisoned".to_string())?;
    let avoid: Vec<[f32; 3]> = mesh.avoid.iter().chain(bumps).copied().collect();
    let why = match mesh.local(me.map) {
        Ok(nav) => {
            nav.set_avoid(&avoid);
            let route = nav.route(me.pos, to);
            if !any_height || route.as_ref().is_ok_and(|r| r.complete) {
                return route.map(|r| Plan::Ready(r, false));
            }
            return heights(to[2])
                .filter_map(|z| nav.route(me.pos, [to[0], to[1], z]).ok())
                .find(|r| r.complete)
                .map_or(route, Ok)
                .map(|r| Plan::Ready(r, false));
        }
        Err(why) => why,
    };
    if let Some(contract) = mesh.contract {
        return Err(contract_no_navmesh(contract, why.as_deref()));
    }
    if realm::choose(false, &mesh.remote.realm) != Source::Realm {
        return Err(mesh.remote.no_navmesh(why.as_deref()));
    }
    // `AgentPath` asked before: the answer, fresh, or stale while a fresh one is on its way (a
    // character walking or fighting has moved on by the time the realm answers).
    // Another map is another world first: nothing asked on the last is joined or read.
    let was = mesh.remote.generation();
    mesh.remote.on_map(me.map);
    if mesh.remote.generation() != was {
        mesh.paths.clear();
    }
    let mut held = None;
    if purpose == Purpose::Path {
        match mesh.held_path(me.pos, to, any_height, now) {
            Held::None => {}
            Held::Fresh(result, leg) => return result.map(|r| Plan::Ready(r, leg)),
            Held::Stale {
                result,
                leg,
                from,
                reask,
            } => {
                let plan = result.map(|route| Plan::Held(route, from, leg));
                if !reask {
                    return plan;
                }
                held = Some(plan);
            }
        }
    }
    let from = me.pos;
    mesh.remote.ask(
        Ask {
            purpose,
            from,
            to,
            avoid,
            any_height,
            kinds: Vec::new(),
            radius: None,
            generation: 0,
        },
        now,
    );
    held.unwrap_or(Ok(Plan::Asked))
}

/// Why there is no route under a contract: the realm is never asked, and the local mmaps are
/// missing (`None`: no folder set) or do not cover the map.
fn contract_no_navmesh(contract: crate::contract::AgentContract, local: Option<&str>) -> String {
    let local = match local {
        None => "no local navmesh is set (start the client with WOW_NAV_MMAPS=<server data>/mmaps)"
            .to_string(),
        Some(e) => format!("the local navmesh failed ({e}; check WOW_NAV_MMAPS)"),
    };
    let off = crate::contract::off(contract, crate::contract::REALM_ROUTES);
    format!("{off}; {local}")
}

/// The route to `to` for a new walk or `AgentPath`; `any_height` as [`route_in`]'s.
fn route_to(
    nav: &Handles,
    me: world::Me,
    to: [f32; 3],
    any_height: bool,
    purpose: Purpose,
) -> Result<Plan, String> {
    if let (Purpose::Walk { .. }, Ok(mut walk)) = (purpose, nav.walk.lock()) {
        walk.map = me.map;
    }
    route_in(&nav.mesh, me, to, &[], any_height, purpose, nav.now())
}

fn note_for(route: &Route, leg: bool) -> Option<String> {
    if leg {
        Some("a long way: the realm routes it a leg at a time".to_string())
    } else if !route.complete {
        Some("partial route: walking as far as the navmesh reaches".to_string())
    } else if route.steep {
        Some("the only route crosses steep ground, which may not be climbable".to_string())
    } else {
        None
    }
}

/// Note attached to an `AgentPath` preview when it is a leg, partial or steep, so callers do not
/// mistake a distance-capped leg for broken routing.
pub(super) fn path_note_for(route: &Route, leg: bool) -> Option<&'static str> {
    if leg {
        Some("past the realm's distance limit: this is the first leg (AgentMoveTo walks multi-leg routes a leg at a time)")
    } else if !route.complete {
        Some("partial route: the navmesh stopped short of the target")
    } else if route.steep {
        Some("the only route crosses steep ground, which may not be climbable")
    } else {
        None
    }
}

/// A new walk: what the one before it left behind is cleared, its push included (`lua` lets
/// forward go).
fn renew(lua: &mlua::Lua, walk: &mut Walk, then_interact: Option<u64>, ticket: u32) {
    if walk.pushing.take().is_some() {
        let _ = lua.load(PUSH_END).exec();
    }
    (walk.stop, walk.fresh) = (false, true);
    walk.corner = None;
    walk.retried = false;
    walk.replans = 0;
    walk.bumps.clear();
    walk.settle = SETTLE;
    walk.gained = None;
    walk.asked_any_height = false;
    walk.flying = false;
    walk.then_interact = then_interact;
    walk.ticket = ticket;
    (walk.leg, walk.leg_from, walk.rerouting) = (false, None, false);
}

/// Start walking (or 3D flying) a route asked for `asked`, and interact with `then_interact` on arrival.
#[allow(clippy::too_many_arguments)]
fn start(
    lua: &mlua::Lua,
    nav: &Handles,
    route: &Route,
    asked: [f32; 3],
    any_height: bool,
    then_interact: Option<u64>,
    ticket: u32,
    flying: bool,
) {
    let Ok(mut walk) = nav.walk.lock() else {
        return;
    };
    renew(lua, &mut walk, then_interact, ticket);
    // The first corner is where we stand.
    walk.queue = route.points.iter().skip(1).copied().collect();
    walk.goal = route.points.last().copied();
    walk.asked = Some(asked);
    walk.any_height = false;
    walk.asked_any_height = any_height;
    walk.flying = flying;
    walk.status = "walking";
    walk.note = if flying { None } else { note_for(route, false) };
}

/// The realm has been asked for the walk's route: `routing` until [`pump`] brings it.
fn begin_routing(
    lua: &mlua::Lua,
    nav: &Handles,
    goal: [f32; 3],
    any_height: bool,
    then_interact: Option<u64>,
    ticket: u32,
) {
    let Ok(mut walk) = nav.walk.lock() else {
        return;
    };
    renew(lua, &mut walk, then_interact, ticket);
    walk.queue.clear();
    walk.goal = Some(goal);
    walk.asked = Some(goal);
    walk.any_height = any_height;
    walk.asked_any_height = any_height;
    walk.status = "routing";
    walk.note = None;
}

/// Whether the realm is already being asked for this very walk (callers ask again every tick a
/// walk is not `walking`).
fn routing_to(nav: &Handles, goal: [f32; 3], then_interact: Option<u64>) -> bool {
    nav.walk.lock().is_ok_and(|w| {
        w.status == "routing"
            && !w.stop
            && w.then_interact == then_interact
            && w.goal.is_some_and(|g| level(g, goal) < 1.0)
    })
}

/// `AGENT_PATH_READY`'s arguments: `ok`, then `complete` (a route) or why not, then the target
/// asked for, `x, y[, z]` (`z` when it was given), so a caller asking for several can tell them
/// apart.
fn path_ready(ask: &realm::Ask, ok: bool, said: impl Into<serde_json::Value>) -> serde_json::Value {
    let mut args = vec![ok.into(), said.into(), ask.to[0].into(), ask.to[1].into()];
    if !ask.any_height {
        args.push(ask.to[2].into());
    }
    serde_json::Value::Array(args)
}

/// Put the realm's answer where it was wanted: the waiting walk, or `AgentPath`'s next calls.
fn apply(nav: &Handles, outcome: Outcome) {
    let (ask, result, leg) = match outcome {
        Outcome::Services { ask, places } => return services::answered(nav, ask, Ok(places)),
        Outcome::Failed { ask, note } if ask.purpose == Purpose::Services => {
            return services::answered(nav, ask, Err(note));
        }
        Outcome::Dropped { ask, note } if ask.purpose == Purpose::Services => {
            return services::answered(nav, ask, Err(note));
        }
        Outcome::Route { ask, route, leg } => (ask, Ok(route), leg),
        Outcome::Failed { ask, note } => (ask, Err(note), false),
        // Never answered: an `AgentPath` caller hears why, and keeps what it held for the target.
        Outcome::Dropped { ask, note } if ask.purpose == Purpose::Path => {
            return nav.announce("AGENT_PATH_READY", path_ready(&ask, false, note));
        }
        Outcome::Dropped { ask, note } => (ask, Err(note), false),
    };
    let Purpose::Walk { ticket } = ask.purpose else {
        let said = match &result {
            Ok(route) => path_ready(&ask, true, route.complete),
            Err(note) => path_ready(&ask, false, note.as_str()),
        };
        if let Ok(mut mesh) = nav.mesh.lock() {
            mesh.keep_path(&ask, nav.now(), result, leg);
        }
        return nav.announce("AGENT_PATH_READY", said);
    };
    let Ok(mut walk) = nav.walk.lock() else {
        return;
    };
    if walk.status != "routing" || walk.ticket != ticket {
        return;
    }
    match result {
        Ok(route) => {
            walk.queue = route.points.iter().skip(1).copied().collect();
            walk.status = "walking";
            walk.note = note_for(&route, leg);
            if !leg {
                // The realm found the floor: the goal's height is known from here on.
                walk.goal = route.points.last().copied();
                walk.any_height = false;
            }
            if !std::mem::take(&mut walk.rerouting) {
                walk.replans = 0;
            }
            walk.leg = leg;
        }
        Err(note) => {
            // An interaction falls back to the straight approach, as without a navmesh.
            let interact = walk.then_interact.take();
            walker::end(&mut walk, "failed", note);
            match interact {
                Some(guid) => {
                    walk.status = "idle";
                    let _ = nav.orders.send(world::Order::Interact(guid));
                }
                None => nav.walk_done("failed"),
            }
        }
    }
}

#[cfg(test)]
#[path = "nav_contract_tests.rs"]
mod contract_tests;
#[cfg(test)]
#[path = "nav_fly_tests.rs"]
mod fly_tests;
#[cfg(test)]
#[path = "nav_path_tests.rs"]
mod path_tests;
#[cfg(test)]
#[path = "nav_rig_tests.rs"]
mod rig;
#[cfg(test)]
#[path = "nav_services_tests.rs"]
mod services_tests;
#[cfg(test)]
#[path = "nav_tests.rs"]
mod tests;
#[cfg(test)]
#[path = "nav_walk_tests.rs"]
mod walk_tests;
