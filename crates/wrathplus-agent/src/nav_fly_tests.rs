//! 3D flying navigation tests for `AgentMoveTo` while `CAN_FLY` is granted (flying mounts and
//! Icecrown's Spectral Gryphon ghost).

use super::rig::Rig;
use super::walker::step;
use super::*;

#[test]
fn spectral_gryphon_ghost_flies_over_icecrown_cliff_without_navmesh() {
    let mut rig = Rig::new();
    let start = [6447.0, 2061.0, 564.0];
    let icc_door = [5772.0, 2063.0, 647.0];
    rig.feet.at = start;
    rig.feet.can_fly = true;
    {
        let mut snap = rig.world.snapshot.lock().unwrap();
        snap.me = Some(world::Me {
            pos: start,
            facing: 0.0,
            map: 571,
        });
        snap.can_fly = true;
    }

    let (complete, pts): (bool, usize) = rig
        .lua
        .load("local r, why = AgentMoveTo(5772, 2063, 647) assert(not why, why) return r.complete, #r.points")
        .eval()
        .unwrap();
    assert!(complete);
    assert_eq!(pts, 4, "start -> climb -> cruise -> descend");
    assert_eq!(rig.status(), "walking");

    rig.walk();
    let cruise_z = icc_door[2] + FLY_CRUISE_CLEARANCE;
    assert_eq!(
        rig.feet.flights,
        [
            [start[0], start[1], cruise_z],
            [icc_door[0], icc_door[1], cruise_z],
            icc_door,
        ]
    );
    assert!(
        rig.feet.clicks.is_empty(),
        "flying uses fly_to, not walk_to_ground"
    );
    assert_eq!(rig.status(), "arrived");
    assert_eq!(rig.events(), ["AGENT_WALK_DONE [\"arrived\"]"]);
}

#[test]
fn blocked_flight_climbs_over_obstacle_and_reaches_goal() {
    let mut rig = Rig::new();
    let start = [100.0, 200.0, 30.0];
    let goal = [200.0, 200.0, 30.0];
    let cruise_z = 30.0 + FLY_CRUISE_CLEARANCE;
    rig.feet.at = start;
    rig.feet.can_fly = true;
    rig.feet.wall = Some([goal[0], goal[1], cruise_z]);
    rig.world.snapshot.lock().unwrap().can_fly = true;

    rig.lua.load("AgentMoveTo(200, 200, 30)").exec().unwrap();
    rig.walk();

    assert_eq!(rig.status(), "arrived");
    assert_eq!(rig.nav.walk.lock().unwrap().replans, 1);
    let raised_z = cruise_z + 30.0;
    assert_eq!(
        rig.feet.flights,
        [
            [start[0], start[1], cruise_z],
            [goal[0], goal[1], cruise_z], // blocked by mountain ridge
            [start[0], start[1], raised_z],
            [goal[0], goal[1], raised_z],
            goal,
        ]
    );
}

#[test]
fn vertical_climb_progress_does_not_trigger_2d_stall() {
    let mut rig = Rig::new();
    rig.feet.can_fly = true;
    rig.feet.busy = true;
    rig.world.snapshot.lock().unwrap().can_fly = true;

    rig.lua.load("AgentMoveTo(100, 200, 120)").exec().unwrap();
    // Kick off first step while not busy, then hold busy during climb.
    rig.feet.busy = false;
    step(&rig.nav, &mut rig.feet, false);
    rig.feet.at = [100.0, 200.0, 35.0];
    rig.feet.busy = true;

    // 4 seconds of vertical-only ascent (dx=0, dy=0, dz=+20): must not stall.
    for z in [45.0, 55.0, 65.0, 75.0] {
        rig.later(1.0);
        rig.feet.at = [100.0, 200.0, z];
        step(&rig.nav, &mut rig.feet, false);
        assert_eq!(rig.status(), "walking");
    }
    assert_eq!(
        rig.feet.flights.len(),
        1,
        "still climbing the original corner"
    );
}

#[test]
fn losing_flight_grant_mid_flight_fails_cleanly() {
    let mut rig = Rig::new();
    rig.feet.can_fly = true;
    rig.feet.wall = Some([100.0, 200.0, 100.0]);
    rig.world.snapshot.lock().unwrap().can_fly = true;

    rig.lua.load("AgentMoveTo(100, 200, 100)").exec().unwrap();
    step(&rig.nav, &mut rig.feet, false);
    // Dismounted / left flyable zone before reaching the corner.
    rig.feet.can_fly = false;
    step(&rig.nav, &mut rig.feet, false);

    let (status, note) = rig.walk_status();
    assert_eq!(status, "failed");
    assert!(note.unwrap_or_default().contains("flight grant lost"));
}

#[test]
fn flight_in_contract_mode_hides_route_points_and_never_asks_realm() {
    let mut rig = Rig::in_world();
    rig.nav
        .set_contract(Some(crate::contract::AgentContract::WrathBench));
    rig.feet.can_fly = true;
    rig.world.snapshot.lock().unwrap().can_fly = true;

    let (complete, has_points): (bool, bool) = rig
        .lua
        .load("local r, why = AgentMoveTo(500, 600, 90) assert(not why, why) return r.complete, r.points ~= nil")
        .eval()
        .unwrap();
    assert!(complete);
    assert!(!has_points, "contract mode must not expose route corners");
    assert!(
        rig.realm(&[]).is_empty(),
        "contract mode must not ask realm"
    );
}
