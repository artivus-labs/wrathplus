//! Where services are, asked of the realm (`mod-agent-nav`): the vendors, repairers, the
//! character's class trainer, profession trainers, flight masters, innkeepers, bankers,
//! auctioneers, mailboxes, quest hubs and portals on its map, nearest first, as a player knows a
//! town. Not a route, so it works with local mmaps too, as long as the realm runs the module.
//!
//! Lua: `AgentServices([kinds [, radius]])` (kinds: a list or comma string of
//! [`services::KINDS`]: vendor, repair, trainer, flightmaster, innkeeper, banker,
//! questgiver-hub, trainer_cooking, trainer_first_aid, trainer_profession, auctioneer, mailbox,
//! portal, hunt; none for every kind but hunt; radius in yards, none for the realm's) →
//! `{pending = true}` while the realm is
//! asked; `AGENT_SERVICES_READY` (`true, count` or `false, why`) fires when it answers, and the
//! next call for the same kinds returns the places,
//! `{ { kind, entry, name, x, y, z, map, zone, distance, members, profession, event,
//! event_active, house }, ... }`, nearest first: `distance` in yards on the ground (as the realm
//! measures) from where the character stands at that call, `zone` from the client's own world map
//! (`zones::Handles::name_at`), `members` the quest givers in a hub, `profession` the skill a
//! profession trainer teaches. `event` is true for a spawn a game event brings out (a holiday's
//! vendors, the generic "Mage Trainer"s by Anvilmar, a fair's mailbox) and false for a standing
//! one; `event_active` (event spawns only, else nil) says whether its event had it out when the
//! realm answered. Event spawns are told, not left out: one whose event is off is likely not
//! there. `house` (auctioneers only, else nil) is the auction house it serves: `"alliance"`,
//! `"horde"` or `"neutral"` (Booty Bay, Gadgetzan, Everlook: a smaller market both sides share,
//! with a higher cut; every house is neutral on a realm that lets both sides trade). The other
//! side's auctioneers are not told, as no hostile NPC is. A mailbox is a game object: its `entry`
//! is the gameobject's, and it has no faction. `nil, why` when it cannot be asked.
//!
//! A `portal` is an area trigger that teleports (the Deeprun Tram's entrances, an instance's door
//! and its way out, the Rut'theran portal to Darnassus): not a unit nor a game object, so
//! `AgentNearby` never shows one. Its `entry` is the `AreaTrigger.dbc` id, `x, y, z` the volume's
//! centre, `name` the destination map's ("Deeprun Tram", "The Deadmines", "Eastern Kingdoms" for a
//! way out). It adds `radius` (a sphere, yards) or `box = { length, width, height, yaw }` (full
//! extents, yaw in radians), `to_map, to_x, to_y, to_z` (where it puts you), `to_zone` (the
//! destination's zone, from the client's own world map, when it knows that map), `level` and
//! `level_max` (the levels the realm asks for, nil for none) and `needs` (nil, or a list of
//! `"raid"` for a raid group, `"quest:<id>"`, `"item:<id>"`, `"achievement:<id>"`,
//! `"item_level:<n>"`: of your side, at your dungeon or raid difficulty). Portals are told
//! whatever their level and needs. **To use one, walk into it**: `AgentMoveTo(x, y, z)` to its
//! centre (or `Move.to`); the client sends `CMSG_AREATRIGGER` on entering the volume, once per
//! entry, and the realm teleports you when you meet its requirement (a loading screen, then
//! another map). Leaving the volume re-arms it.
//!
//! A `hunt` place is a hunting spot for the character's level, as the realm counts it when asked:
//! a cluster of standing spawns of normal (not elite, rare or boss) creatures that are no critter,
//! offer no service, belong to neither side and are not friendly to the character, whose levels
//! reach into its level - 2 to + 1. `x, y, z` is the spawn nearest the cluster's middle, `members`
//! how many mobs, `entry` the most common creature, `name` their names (most common first),
//! `level` and `level_max` their levels. Ask for it by name (`AgentServices({ "hunt" })`, which
//! `wp.hunt` does): a realm without it refuses the whole question. `go_hunt` walks to one.
//!
//! Several questions of different kinds may be out at once (`wp.services`' town and
//! `wp.notice`'s portals), each answered and kept for its own kinds.
//!
//! The realm's defaults: every place within 2000 yards, at most 20 (its `AgentNav.ServiceRadius`
//! and `AgentNav.MaxServices`; a smaller radius may be asked for). Trainers are the exception:
//! the nearest two of your class trainers, and of the Cooking and First Aid trainers, on the map
//! (not hostile, not a game event's that is off) are told whenever those kinds are asked for,
//! however far and whatever the cap, so a character in a quiet zone still knows where to train
//! (their `distance` says how far). An answer is given back, without asking again, for
//! [`FRESH`] seconds while the character stays within [`NEAR`] yards of where it asked and on the
//! same map; the order is kept nearest first from where it stands at each call.
//!
//! In contract mode (`contract`) it answers `nil, why` for every kind: where the realm's NPCs,
//! mailboxes and portals stand, its game events and its far trainers are server knowledge.

use super::realm::{Ask, Purpose, Realm, NO_SERVICES};
use super::{level, Handles};
use crate::{world, zones};
use mlua::{Lua, Table, Value};
use wrathplus_nav::remote::services::{self, Place};

/// How long an answer is given back for the same kinds, and how far (yards) the character may
/// have moved since it was asked.
const FRESH: f64 = 120.0;
const NEAR: f32 = 100.0;

struct Answer {
    kinds: Vec<String>,
    from: [f32; 3],
    map: u32,
    at: f64,
    result: Result<Vec<Place>, String>,
}

/// The most questions of different kinds out at once, and answers kept: `wp.services`' towns and
/// `wp.notice`'s portals, and the planner's own.
const MAX_ASKED: usize = 4;
const MAX_ANSWERS: usize = 4;

/// The questions out (their kinds and map), and the last answer for each kinds.
#[derive(Default)]
pub(super) struct State {
    asked: Vec<(Vec<String>, u32)>,
    answers: Vec<Answer>,
}

/// The kinds from Lua: nil (all), a comma string, or a list of strings; sorted, without repeats,
/// so the same question is recognised however it is written.
fn kinds(value: Value) -> Result<Vec<String>, String> {
    let mut out: Vec<String> = match value {
        Value::Nil => Vec::new(),
        Value::String(s) => s
            .to_string_lossy()
            .split(',')
            .map(|k| k.trim().to_string())
            .filter(|k| !k.is_empty())
            .collect(),
        Value::Table(t) => t
            .sequence_values::<String>()
            .collect::<mlua::Result<_>>()
            .map_err(|e| format!("kinds: {e}"))?,
        _ => return Err("kinds: a list of names or a comma string".into()),
    };
    if let Some(unknown) = out.iter().find(|k| !services::KINDS.contains(&k.as_str())) {
        return Err(format!(
            "unknown service kind {unknown:?} (known: {})",
            services::KINDS.join(", ")
        ));
    }
    out.sort();
    out.dedup();
    Ok(out)
}

/// The places for `kinds` when a fresh answer is in (`Some`), else the realm is asked (`None`).
fn ask(
    nav: &Handles,
    me: world::Me,
    kinds: Vec<String>,
    radius: Option<u32>,
) -> Result<Option<Vec<Place>>, String> {
    let now = nav.now();
    let mut mesh = nav.mesh.lock().map_err(|_| "navmesh lock".to_string())?;
    if let Some(contract) = mesh.contract {
        return Err(crate::contract::off(contract, crate::contract::SERVICES));
    }
    match mesh.remote.realm {
        Realm::Available(_) | Realm::Probing { .. } => {}
        Realm::Unknown => return Err("the realm is only asked once in the world".into()),
        Realm::Absent => return Err(NO_SERVICES.into()),
    }
    let state = &mut mesh.services;
    let fits = |a: &Answer| {
        a.kinds == kinds && a.map == me.map && now - a.at < FRESH && level(a.from, me.pos) < NEAR
    };
    if let Some(at) = state.answers.iter().position(fits) {
        match &state.answers[at].result {
            Ok(places) => return Ok(Some(places.clone())),
            // A refusal is told once; the next call asks again.
            Err(_) => {
                state.answers.remove(at).result?;
            }
        }
    }
    if state.asked.contains(&(kinds.clone(), me.map)) {
        return Ok(None);
    }
    // One out for these kinds from elsewhere (another map) is replaced, as the realm's queue
    // replaces it.
    state.asked.retain(|(k, _)| *k != kinds);
    if state.asked.len() >= MAX_ASKED {
        return Err(format!(
            "{MAX_ASKED} services questions of other kinds are out; wait for AGENT_SERVICES_READY"
        ));
    }
    state.asked.push((kinds.clone(), me.map));
    mesh.remote.ask(
        Ask {
            purpose: Purpose::Services,
            from: me.pos,
            to: me.pos,
            avoid: Vec::new(),
            any_height: false,
            kinds,
            radius,
            generation: 0,
        },
        now,
    );
    Ok(None)
}

/// The realm's answer (or why there is none), kept for the next `AgentServices` call.
pub(super) fn answered(nav: &Handles, ask: Ask, result: Result<Vec<Place>, String>) {
    let said = match &result {
        Ok(places) => serde_json::json!([true, places.len()]),
        Err(note) => serde_json::json!([false, note]),
    };
    if let Ok(mut mesh) = nav.mesh.lock() {
        let state = &mut mesh.services;
        let map = state
            .asked
            .iter()
            .position(|(k, _)| *k == ask.kinds)
            .map_or(0, |at| state.asked.remove(at).1);
        state.answers.retain(|a| a.kinds != ask.kinds);
        if state.answers.len() >= MAX_ANSWERS {
            state.answers.remove(0);
        }
        state.answers.push(Answer {
            kinds: ask.kinds,
            from: ask.from,
            map,
            at: nav.now(),
            result,
        });
    }
    nav.announce("AGENT_SERVICES_READY", said);
}

/// Yards on the ground from `me` to the place, as the realm measures them.
fn ground(me: [f32; 3], p: &Place) -> f32 {
    (p.pos[0] - me[0]).hypot(p.pos[1] - me[1])
}

/// The places nearest first from `me` (the realm sorted them from where it was asked, which an
/// answer kept for [`FRESH`] seconds may no longer be), each with its distance.
fn nearest_first(places: &[Place], me: [f32; 3]) -> Vec<(&Place, f32)> {
    let mut out: Vec<(&Place, f32)> = places.iter().map(|p| (p, ground(me, p))).collect();
    out.sort_by(|a, b| a.1.total_cmp(&b.1));
    out
}

fn place_table(
    lua: &Lua,
    (p, distance): (&Place, f32),
    map: u32,
    zones: &zones::Handles,
) -> mlua::Result<Table> {
    let t = lua.create_table()?;
    t.set("kind", p.kind.as_str())?;
    t.set("entry", p.entry)?;
    t.set("name", p.name.as_str())?;
    t.set("x", p.pos[0])?;
    t.set("y", p.pos[1])?;
    t.set("z", p.pos[2])?;
    t.set("map", map)?;
    t.set("zone", zones.name_at(map, p.pos[0], p.pos[1]))?;
    // Rounded in f64, so 14.1 reads 14.1 and not 14.100000381.
    t.set("distance", (f64::from(distance) * 10.0).round() / 10.0)?;
    t.set("members", p.members)?;
    t.set("profession", p.profession.clone())?;
    t.set("event", p.event.is_some())?;
    t.set("event_active", p.event)?;
    t.set("house", p.house.as_deref())?;
    if let Some(portal) = &p.portal {
        portal_fields(lua, &t, portal, zones)?;
    }
    if let Some((low, high)) = p.level {
        t.set("level", low)?;
        t.set("level_max", high)?;
    }
    Ok(t)
}

/// A portal's own fields on its place table (see the module docs).
fn portal_fields(
    lua: &Lua,
    t: &Table,
    portal: &services::Portal,
    zones: &zones::Handles,
) -> mlua::Result<()> {
    match portal.area {
        services::Area::Sphere { radius } => t.set("radius", radius)?,
        services::Area::Box { size, yaw } => {
            let b = lua.create_table()?;
            b.set("length", size[0])?;
            b.set("width", size[1])?;
            b.set("height", size[2])?;
            b.set("yaw", yaw)?;
            t.set("box", b)?;
        }
    }
    let [x, y, z] = portal.to;
    t.set("to_map", portal.to_map)?;
    t.set("to_x", x)?;
    t.set("to_y", y)?;
    t.set("to_z", z)?;
    t.set("to_zone", zones.name_at(portal.to_map, x, y))?;
    t.set("level", portal.level_min)?;
    t.set("level_max", portal.level_max)?;
    if !portal.needs.is_empty() {
        t.set(
            "needs",
            lua.create_sequence_from(portal.needs.iter().map(String::as_str))?,
        )?;
    }
    Ok(())
}

pub(crate) fn install(
    lua: &Lua,
    nav: &Handles,
    world: &world::Handles,
    zones: &zones::Handles,
) -> mlua::Result<()> {
    let (n, w, z) = (nav.clone(), world.clone(), zones.clone());
    lua.globals().set(
        "AgentServices",
        lua.create_function(move |lua, (list, radius): (Value, Option<f64>)| {
            let me = w.snapshot.lock().ok().and_then(|s| s.me);
            let asked = me
                .ok_or_else(|| "not in the world yet".to_string())
                .and_then(|me| {
                    let radius = radius.filter(|r| *r > 0.0).map(|r| r.round() as u32);
                    ask(&n, me, kinds(list)?, radius).map(|places| (places, me))
                });
            match asked {
                Ok((Some(places), me)) => {
                    let out = lua.create_table()?;
                    for place in nearest_first(&places, me.pos) {
                        out.push(place_table(lua, place, me.map, &z)?)?;
                    }
                    Ok((Value::Table(out), None))
                }
                Ok((None, _)) => {
                    let pending = lua.create_table()?;
                    pending.set("pending", true)?;
                    Ok((Value::Table(pending), None))
                }
                Err(why) => Ok((Value::Nil, Some(why))),
            }
        })?,
    )
}
