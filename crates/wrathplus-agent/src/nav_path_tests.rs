//! `AgentPath`'s answers from the realm: kept per target, still read once the character has moved
//! on (an agent walks or fights at 7 yd a second; the realm answers in a round trip), and every
//! request ends in an `AGENT_PATH_READY` naming its target, a dropped one with why.

use super::rig::{Rig, HELLO};
use super::*;

/// `AgentPath(...)`'s answer: (pending, stale, complete, from's x).
type Answer = (Option<bool>, Option<bool>, Option<bool>, Option<f32>);

fn path(rig: &Rig, args: &str) -> Answer {
    let ask = format!(
        "local r = AgentPath({args}) return r.pending, r.stale, r.complete, r.from and r.from[1]"
    );
    rig.lua.load(ask).eval().unwrap()
}

fn stand(rig: &Rig, pos: [f32; 3]) {
    rig.world.snapshot.lock().unwrap().me = Some(world::Me {
        pos,
        facing: 0.0,
        map: 0,
    });
}

const PENDING: Answer = (Some(true), None, None, None);
const ROUTE: Answer = (None, None, Some(true), None);

/// The live failure: an agent asked for a route while fighting, the answer came back after it
/// had moved on, and every later call asked again and read `{ pending = true }`, for hours.
#[test]
fn an_answer_survives_moving_on_marked_stale_while_a_fresh_one_is_asked() {
    let rig = Rig::in_world();
    assert_eq!(path(&rig, "150, 260, 31"), PENDING);
    assert_eq!(rig.realm(&[]), ["P 1 - 100.0 200.0 30.0 150.0 260.0 31.0"]);
    rig.realm(&["r 1 1 1 c 1000,2000,300 500,600,10"]);
    // Four seconds of running: 30 yd on.
    rig.later(4.0);
    stand(&rig, [130.0, 200.0, 30.0]);
    assert_eq!(
        path(&rig, "150, 260, 31"),
        (None, Some(true), Some(true), Some(100.0))
    );
    assert_eq!(rig.realm(&[]), ["P 2 - 130.0 200.0 30.0 150.0 260.0 31.0"]);
    // Asked again while that is out: the same answer, and no second request.
    rig.later(0.5);
    assert_eq!(path(&rig, "150, 260, 31").1, Some(true));
    assert!(rig.realm(&[]).is_empty());
    rig.realm(&["r 2 1 1 c 1300,2000,300 200,600,10"]);
    assert_eq!(path(&rig, "150, 260, 31"), ROUTE);
    assert_eq!(
        rig.events(),
        [
            "AGENT_PATH_READY [true,true,150.0,260.0,31.0]",
            "AGENT_PATH_READY [true,true,150.0,260.0,31.0]"
        ]
    );
    // Past the realm's start limit (100 yd) a route from there cannot be walked: asked afresh.
    rig.later(3.0);
    stand(&rig, [240.0, 200.0, 30.0]);
    assert_eq!(path(&rig, "150, 260, 31"), PENDING);
}

#[test]
fn two_callers_asking_for_different_targets_both_get_their_answer() {
    let rig = Rig::in_world();
    assert_eq!(path(&rig, "150, 260, 31"), PENDING);
    assert_eq!(path(&rig, "90, 180"), PENDING);
    assert_eq!(rig.realm(&[]), ["P 1 - 100.0 200.0 30.0 150.0 260.0 31.0"]);
    rig.realm(&["r 1 1 1 c 1000,2000,300 500,600,10"]);
    rig.later(realm::SPACING);
    assert_eq!(rig.realm(&[]), ["P 2 h 100.0 200.0 30.0 90.0 180.0 30.0"]);
    rig.realm(&["r 2 1 1 c 1000,2000,300 -100,-200,0"]);
    assert_eq!(
        rig.events(),
        [
            "AGENT_PATH_READY [true,true,150.0,260.0,31.0]",
            "AGENT_PATH_READY [true,true,90.0,180.0]"
        ]
    );
    assert_eq!(path(&rig, "150, 260, 31"), ROUTE);
    assert_eq!(path(&rig, "90, 180"), ROUTE);
}

#[test]
fn a_request_pushed_out_of_the_queue_fails_with_the_reason() {
    let rig = Rig::in_world();
    // A walk's request holds the line; five targets wait behind it, one more than may.
    rig.lua.load("AgentMoveTo(110, 200, 30)").exec().unwrap();
    assert_eq!(rig.realm(&[]).len(), 1);
    for x in [200, 210, 220, 230, 240] {
        assert_eq!(path(&rig, &format!("{x}, 200, 30")), PENDING);
    }
    rig.realm(&[]);
    let why = format!(
        "replaced by a newer AgentPath (at most {} wait to be sent)",
        realm::PATHS_WAITING
    );
    assert_eq!(
        rig.events(),
        [format!("AGENT_PATH_READY [false,{why:?},200.0,200.0,30.0]")]
    );
    // Nothing was held for it: the next call asks again.
    assert_eq!(path(&rig, "200, 200, 30"), PENDING);
}

#[test]
fn a_request_not_sent_in_time_fails_and_says_so() {
    let rig = Rig::in_world();
    rig.lua.load("AgentMoveTo(110, 200, 30)").exec().unwrap();
    assert_eq!(rig.realm(&[]).len(), 1);
    assert_eq!(path(&rig, "200, 200, 30"), PENDING);
    rig.later(realm::QUEUE_TIMEOUT + 0.1);
    rig.realm(&[]);
    let events = rig.events();
    assert!(
        events.contains(
            &"AGENT_PATH_READY [false,\"timed out waiting to be sent (8 s)\",200.0,200.0,30.0]"
                .to_string()
        ),
        "{events:?}"
    );
    assert!(events.contains(&"AGENT_WALK_DONE [\"failed\"]".to_string()));
}

/// A flight from a fight looks at sixteen spots a tick. With the realm routing, asking it for
/// each could never be answered within the tick, and each ask pushed out the agent's own.
#[test]
fn a_flight_picks_its_spot_without_asking_the_realm() {
    let rig = Rig::in_world();
    let script = crate::env::goals_tests::goals();
    let lua = script.lua();
    install(lua, &rig.nav, &rig.world).unwrap();
    let source: String = script.eval("return AgentNavSource()").unwrap();
    assert_eq!(source, "realm");
    let away: String = script
        .eval(
            "asks = 0 local real = AgentPath \
             AgentPath = function(...) asks = asks + 1 return real(...) end \
             local p = Survive.escape_point({ wolf }, {}) \
             return p and string.format('%d', p.x) or 'none'",
        )
        .unwrap();
    assert_ne!(away, "none");
    assert_eq!(script.eval::<i64>("return asks").unwrap(), 0);
    assert!(rig.realm(&[]).is_empty());
    let errors = script.errors();
    assert!(errors.is_empty(), "{errors:?}");
}

/// `AgentPath(...)`'s route length, or nil.
fn length(rig: &Rig, args: &str) -> Option<f32> {
    let ask = format!("local r = AgentPath({args}) return r.length");
    rig.lua.load(ask).eval().unwrap()
}

fn on_map(rig: &Rig, map: u32) {
    rig.world.snapshot.lock().unwrap().me.as_mut().unwrap().map = map;
}

/// A target is its point, whether its height was given, and that height within
/// [`realm::SAME_HEIGHT`]: two floors of one spot, and the spot without a height, are three
/// targets, asked and kept apart.
#[test]
fn floors_of_one_spot_are_asked_and_kept_apart() {
    let rig = Rig::in_world();
    assert_eq!(path(&rig, "150, 260, 31"), PENDING);
    assert_eq!(path(&rig, "150, 260, 45"), PENDING);
    assert_eq!(path(&rig, "150, 260"), PENDING);
    // A yard off the first floor's height is the first floor: it joins that request.
    assert_eq!(path(&rig, "150, 260, 32"), PENDING);
    assert_eq!(rig.realm(&[]), ["P 1 - 100.0 200.0 30.0 150.0 260.0 31.0"]);
    rig.realm(&["r 1 1 1 c 1000,2000,300 500,600,10"]);
    rig.later(realm::SPACING);
    assert_eq!(rig.realm(&[]), ["P 2 - 100.0 200.0 30.0 150.0 260.0 45.0"]);
    rig.realm(&["r 2 1 1 c 1000,2000,300 500,600,150"]);
    rig.later(realm::SPACING);
    assert_eq!(rig.realm(&[]), ["P 3 h 100.0 200.0 30.0 150.0 260.0 30.0"]);
    rig.realm(&["r 3 1 1 c 1000,2000,300 500,600,650"]);
    assert!(rig.realm(&[]).is_empty());
    assert_eq!(
        rig.events(),
        [
            "AGENT_PATH_READY [true,true,150.0,260.0,31.0]",
            "AGENT_PATH_READY [true,true,150.0,260.0,45.0]",
            "AGENT_PATH_READY [true,true,150.0,260.0]"
        ]
    );
    // Each reads its own route: to z 31, 45 and the floor found at 95.
    assert_eq!(length(&rig, "150, 260, 31"), Some(78.1));
    assert_eq!(length(&rig, "150, 260, 32"), Some(78.1));
    assert_eq!(length(&rig, "150, 260, 45"), Some(79.5));
    assert_eq!(length(&rig, "150, 260"), Some(101.6));
}

#[test]
fn an_answer_for_one_floor_is_not_read_for_another_or_for_the_spot_without_a_height() {
    let rig = Rig::in_world();
    assert_eq!(path(&rig, "150, 260"), PENDING);
    rig.realm(&[]);
    rig.realm(&["r 1 1 1 c 1000,2000,300 500,600,650"]);
    assert_eq!(path(&rig, "150, 260"), ROUTE);
    assert_eq!(path(&rig, "150, 260, 95"), PENDING);
    rig.later(realm::SPACING);
    assert_eq!(rig.realm(&[]), ["P 2 - 100.0 200.0 30.0 150.0 260.0 95.0"]);
    rig.realm(&["r 2 1 1 c 1000,2000,300 500,600,100"]);
    assert_eq!(path(&rig, "150, 260, 40"), PENDING);
    assert_eq!(length(&rig, "150, 260, 95"), Some(78.7));
    assert_eq!(length(&rig, "150, 260"), Some(101.6));
}

/// The realm answers after the player has gone through a portal to another map: the request
/// ended with the change, the new map's ask is its own, and the late reply is read by nobody.
#[test]
fn a_reply_delayed_past_a_map_change_is_never_read_on_the_new_map() {
    let rig = Rig::in_world();
    assert_eq!(path(&rig, "150, 260, 31"), PENDING);
    assert_eq!(rig.realm(&[]).len(), 1);
    on_map(&rig, 1);
    assert!(rig.realm(&[]).is_empty());
    let ended = "AGENT_PATH_READY [false,\"the map changed before the realm's route arrived\",150.0,260.0,31.0]";
    assert_eq!(rig.events(), [ended]);
    rig.later(realm::SPACING);
    assert_eq!(path(&rig, "150, 260, 31"), PENDING);
    assert_eq!(rig.realm(&[]), ["P 2 - 100.0 200.0 30.0 150.0 260.0 31.0"]);
    rig.realm(&["r 1 1 1 c 1000,2000,300 500,600,10"]);
    assert_eq!(path(&rig, "150, 260, 31"), PENDING);
    assert_eq!(rig.events(), [ended]);
    rig.realm(&["r 2 1 1 c 1000,2000,300 500,600,10"]);
    assert_eq!(path(&rig, "150, 260, 31"), ROUTE);
}

/// An ask still waiting on the old map ends with the change, even when the new map's ask comes
/// before the frame's exchange notices: it is never joined, and never sent.
#[test]
fn an_old_map_ask_still_waiting_ends_and_is_never_sent() {
    let rig = Rig::in_world();
    rig.lua.load("AgentMoveTo(110, 200, 30)").exec().unwrap();
    assert_eq!(rig.realm(&[]).len(), 1);
    assert_eq!(path(&rig, "200, 200, 30"), PENDING);
    on_map(&rig, 1);
    rig.later(realm::SPACING);
    assert_eq!(path(&rig, "200, 200, 30"), PENDING);
    assert_eq!(rig.realm(&[]), ["P 2 - 100.0 200.0 30.0 200.0 200.0 30.0"]);
    let events = rig.events();
    assert!(
        events.contains(&"AGENT_PATH_READY [false,\"the map changed before the realm's route arrived\",200.0,200.0,30.0]".to_string()),
        "{events:?}"
    );
    assert!(events.contains(&"AGENT_WALK_DONE [\"failed\"]".to_string()));
    // The walk's reply, from the old map: nothing reads it, nothing more is sent.
    rig.realm(&["r 1 1 1 c 1000,2000,300 100,0,0"]);
    assert_eq!(rig.status(), "failed");
    assert!(rig.realm(&[]).is_empty());
}

/// Leaving the world (a logout, a loading screen) and coming back to the same map: what was held
/// is forgotten, what was asked ends, and a reply to it is read by nobody.
#[test]
fn leaving_and_entering_the_world_again_forgets_what_was_held_and_asked() {
    let rig = Rig::in_world();
    assert_eq!(path(&rig, "150, 260, 31"), PENDING);
    rig.realm(&[]);
    rig.realm(&["r 1 1 1 c 1000,2000,300 500,600,10"]);
    assert_eq!(path(&rig, "150, 260, 31"), ROUTE);
    rig.later(1.0);
    assert_eq!(path(&rig, "90, 180, 30"), PENDING);
    assert_eq!(rig.realm(&[]).len(), 1);
    assert!(pump(&rig.nav, Vec::new(), None).is_empty());
    assert_eq!(rig.realm(&[]), ["H 1"]);
    rig.realm(&[HELLO]);
    rig.realm(&["r 2 1 1 c 1000,2000,300 -100,-200,0"]);
    assert_eq!(
        rig.events(),
        [
            "AGENT_PATH_READY [true,true,150.0,260.0,31.0]",
            "AGENT_PATH_READY [false,\"left the world before the realm's route arrived\",90.0,180.0,30.0]"
        ]
    );
    assert_eq!(path(&rig, "150, 260, 31"), PENDING);
    assert_eq!(path(&rig, "90, 180, 30"), PENDING);
}

#[test]
fn partial_and_distance_capped_paths_say_why_in_note() {
    let rig = Rig::in_world();
    // Past the realm's distance limit (HELLO advertises 1500 yd): realm routes a leg.
    assert_eq!(path(&rig, "2200, 200, 30"), PENDING);
    let sent = rig.realm(&[]);
    assert_eq!(sent.len(), 1);
    assert!(sent[0].starts_with("P 1 n "), "leg request: {}", sent[0]);
    rig.realm(&["r 1 1 1 c 1000,2000,300 13500,0,0"]);
    let (complete, leg, note): (Option<bool>, Option<bool>, Option<String>) = rig
        .lua
        .load("local r = AgentPath(2200, 200, 30) return r.complete, r.leg, r.note")
        .eval()
        .unwrap();
    assert_eq!((complete, leg), (Some(false), Some(true)));
    assert!(
        note.as_deref()
            .is_some_and(|n| n.contains("distance limit") && n.contains("AgentMoveTo")),
        "{note:?}"
    );
    // Within range, a partial navmesh reply says partial and does not set leg.
    rig.later(realm::SPACING);
    assert_eq!(path(&rig, "150, 260, 31"), PENDING);
    assert_eq!(rig.realm(&[]).len(), 1);
    rig.realm(&["r 2 1 1 - 1000,2000,300 200,200,0"]);
    let (complete, leg, note): (Option<bool>, Option<bool>, Option<String>) = rig
        .lua
        .load("local r = AgentPath(150, 260, 31) return r.complete, r.leg, r.note")
        .eval()
        .unwrap();
    assert_eq!((complete, leg), (Some(false), None));
    assert!(
        note.as_deref().is_some_and(|n| n.contains("partial route")),
        "{note:?}"
    );
}
