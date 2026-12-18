//! Contract mode in `nav` (#232): the realm never probed nor asked, services and path queries
//! refused with the reason, a walk's corners not shown; without a contract, all as before.

use super::rig::{Rig, HELLO};
use super::*;
use crate::contract::AgentContract::WrathBench;
use mlua::{Table, Value};

fn under_contract() -> Rig {
    let rig = Rig::new();
    rig.nav.set_contract(Some(WrathBench));
    rig
}

/// `call`'s `nil, why`, the `why`.
fn refusal(rig: &Rig, call: &str) -> String {
    let (answer, why): (Value, Option<String>) =
        rig.lua.load(format!("return {call}")).eval().unwrap();
    assert!(answer.is_nil(), "{call} answered");
    why.unwrap_or_else(|| panic!("{call}: no reason"))
}

const OFF: &str = "off in contract mode (wrathbench): ";

#[test]
fn the_realm_is_never_probed_and_a_walk_without_local_mmaps_says_why() {
    let rig = under_contract();
    // Entering the world probes the realm (`H 1`) without a contract; with one nothing is sent,
    // and a realm's hello is not heard either.
    assert!(rig.realm(&[]).is_empty());
    assert!(rig.realm(&[HELLO]).is_empty());
    rig.later(20.0);
    assert!(rig.realm(&[]).is_empty());
    let why = refusal(&rig, "AgentMoveTo(110, 200, 30)");
    assert!(why.starts_with(OFF), "{why}");
    assert!(
        why.contains("never the realm's mod-agent-nav") && why.contains("WOW_NAV_MMAPS"),
        "{why}"
    );
    assert!(rig.realm(&[]).is_empty(), "no route asked");
    assert_eq!(rig.walk_status(), ("failed".to_string(), Some(why.clone())));
    let nav = status(&rig.nav);
    assert_eq!(nav["source"], "none");
    assert!(nav["detail"].as_str().unwrap().starts_with(OFF), "{nav}");
}

#[test]
fn services_of_every_kind_and_path_queries_are_refused_with_the_reason() {
    let rig = under_contract();
    rig.realm(&[]);
    for call in [
        "AgentServices()",
        "AgentServices('portal')",
        "AgentServices({ 'trainer', 'vendor' }, 50)",
    ] {
        let why = refusal(&rig, call);
        assert!(why.starts_with(OFF) && why.contains("spawn"), "{why}");
    }
    let why = refusal(&rig, "AgentPath(110, 200)");
    assert!(
        why.starts_with(OFF) && why.contains("does not query the navmesh"),
        "{why}"
    );
    assert!(rig.realm(&[]).is_empty(), "nothing asked of the realm");
    assert!(
        rig.events().iter().all(|e| !e.starts_with("AGENT_")),
        "{:?}",
        rig.events()
    );
}

#[test]
fn a_walks_corners_and_the_routes_end_are_not_shown_under_a_contract() {
    let rig = under_contract();
    let route = Route {
        points: vec![
            [100.0, 200.0, 30.0],
            [105.0, 200.0, 30.0],
            [110.0, 200.0, 30.0],
        ],
        complete: false,
        steep: false,
    };
    // Asked for (130, 200, 30); the navmesh reaches only (110, 200, 30).
    start(
        &rig.lua,
        &rig.nav,
        &route,
        [130.0, 200.0, 30.0],
        true,
        None,
        1,
        false,
    );
    let goal = |rig: &Rig| -> Vec<f32> {
        let walk: Table = rig.lua.load("return AgentWalk()").eval().unwrap();
        walk.get("goal").unwrap()
    };
    let walk: Table = rig.lua.load("return AgentWalk()").eval().unwrap();
    assert_eq!(walk.get::<String>("status").unwrap(), "walking");
    assert!(walk.get::<bool>("any_height").unwrap());
    assert!(walk.get::<Value>("route").unwrap().is_nil());
    assert_eq!(
        goal(&rig),
        [130.0, 200.0, 30.0],
        "the point asked for, not the end reached"
    );
    let shown = api::route_table(&rig.lua, &route, true, false).unwrap();
    assert!(
        !shown.get::<bool>("complete").unwrap(),
        "path_incomplete is told"
    );
    assert!(shown.get::<Value>("points").unwrap().is_nil());
    assert!(shown.get::<Value>("length").unwrap().is_nil());
    // Without the contract both are as ever.
    rig.nav.set_contract(None);
    let walk: Table = rig.lua.load("return AgentWalk()").eval().unwrap();
    assert_eq!(walk.get::<Table>("route").unwrap().raw_len(), 2);
    assert_eq!(goal(&rig), [110.0, 200.0, 30.0]);
    let shown = api::route_table(&rig.lua, &route, false, false).unwrap();
    assert_eq!(shown.get::<Table>("points").unwrap().raw_len(), 3);
    assert_eq!(shown.get::<f64>("length").unwrap(), 10.0);
}

#[test]
fn without_a_contract_the_realm_is_probed_and_asked_as_before() {
    let rig = Rig::in_world();
    let (services, _): (Table, Option<String>) = rig
        .lua
        .load("return AgentServices('vendor')")
        .eval()
        .unwrap();
    assert_eq!(services.get::<Option<bool>>("pending").unwrap(), Some(true));
    let (path, _): (Table, Option<String>) =
        rig.lua.load("return AgentPath(110, 200)").eval().unwrap();
    assert_eq!(path.get::<Option<bool>>("pending").unwrap(), Some(true));
    assert_eq!(status(&rig.nav)["source"], "realm");
}

#[test]
fn status_with_local_mmaps_says_so_once_and_that_the_realm_is_not_asked() {
    let rig = under_contract();
    rig.nav.mesh.lock().unwrap().dir = Some(std::env::temp_dir());
    let nav = status(&rig.nav);
    assert_eq!(nav["source"], "local");
    let detail = nav["detail"].as_str().unwrap();
    assert_eq!(detail.matches("local mmaps").count(), 1, "{detail}");
    assert!(
        detail.contains(
            "off in contract mode (wrathbench): the realm's mod-agent-nav is never asked"
        ),
        "{detail}"
    );
}
