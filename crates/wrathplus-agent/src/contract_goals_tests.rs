//! The goal runner in contract mode (#232): the real `AgentServices`, `AgentPath` and
//! `AgentContract` of a `--agent-contract wrathbench` client under the built-in modules. Services
//! and portals are refused once per zone, never asked in a loop; the runner keeps playing on what
//! it sees, and a flight from a fight picks a spot without asking the navmesh.

use super::goals_tests::{goals, text, ticks};
use crate::contract::AgentContract::WrathBench;
use std::sync::Arc;
use wrathplus_ui::script::UiScript;

/// The stubbed walk `goals()` plays with, put back over the real ones `nav::install` sets.
const WALK: &str = r#"
AgentMoveTo = function(x, y) calls[#calls + 1] = "move" walking = true return {} end
AgentStop = function() walking = false end
AgentWalk = function() return { status = walking and "walking" or "arrived" } end
AgentInteract = function(g) calls[#calls + 1] = "interact " .. g end
AgentAvoid = function() end
"#;

fn under_contract() -> UiScript {
    let script = goals();
    let (world, _) = crate::world::link();
    world.snapshot.lock().unwrap().me = Some(crate::world::Me {
        pos: [0.0; 3],
        facing: 0.0,
        map: 0,
    });
    let events = Arc::new(crate::events::EventLog::new());
    let (nav, _) = crate::nav::link(events, std::time::Instant::now(), world.orders.clone());
    nav.set_contract(Some(WrathBench));
    let lua = script.lua();
    crate::contract::install(lua, Some(WrathBench)).unwrap();
    crate::nav::install(lua, &nav, &world).unwrap();
    crate::nav::install_services(lua, &nav, &world, &crate::zones::link().0).unwrap();
    script.run(WALK).unwrap();
    script
}

#[test]
fn the_goal_runner_plays_on_without_services_and_asks_once_a_zone() {
    let mut script = under_contract();
    assert_eq!(text(&script, "return AgentContract()"), "wrathbench");
    // Count the refusals each module meets.
    script
        .run(
            "asks = 0 local real = AgentServices \
             AgentServices = function(...) asks = asks + 1 return real(...) end \
             wolf.x, wolf.distance = 2, 2 units = { wolf } Goals.on = true",
        )
        .unwrap();
    ticks(&mut script, 30.0);
    let errors = script.take_errors();
    assert!(errors.is_empty(), "{errors:?}");
    let why = text(&script, "return Services.why");
    assert!(
        why.starts_with("off in contract mode (wrathbench): "),
        "{why}"
    );
    assert!(
        text(&script, "return tostring(Notice.portals_why)").starts_with("off in contract mode"),
        "the portals are refused too"
    );
    // One question from wp.services and one from wp.notice in the zone, not one a second.
    let asks: i64 = script.eval("return asks").unwrap();
    assert!(asks <= 2, "{asks} asks in 30 s");
    assert_eq!(text(&script, "return tostring(next(Goals.places))"), "nil");
    // What it sees it still acts on: the wolf in sight.
    assert_ne!(text(&script, "return doing()"), "idle");
}

#[test]
fn a_flight_from_a_fight_needs_no_path_query() {
    let script = under_contract();
    let (route, why): (mlua::Value, String) = script.eval("return AgentPath(10, 0)").unwrap();
    assert!(
        route.is_nil() && why.contains("does not query the navmesh"),
        "{why}"
    );
    let away: String = script
        .eval("local p = Survive.escape_point({ wolf }, {}) return p and string.format('%d', p.x) or 'none'")
        .unwrap();
    assert_ne!(away, "none", "a spot is picked without AgentPath");
    let errors = script.errors();
    assert!(errors.is_empty(), "{errors:?}");
}
