use super::super::state::{MoveSpeed, PlayerRide};
use super::*;
use bevy::ecs::system::RunSystemOnce;
use wrathplus_protocol::types::ObjectFields;

const fn object(verb: ApproachVerb) -> Toward {
    Toward::Object { verb, guid: 0 }
}

const POINT: Anchor = Anchor {
    at: Vec3::ZERO,
    frame: None,
};

#[test]
fn talk_stops_inside_the_service_reach_and_never_scales() {
    let talk = object(ApproachVerb::Talk);
    assert!((TALK_STOP - 2.777_777_7).abs() < 1e-5);
    assert_eq!(arrive_distance(talk, TALK_STOP, 14.0), TALK_STOP);
    let loot = object(ApproachVerb::Loot);
    assert_eq!(arrive_distance(loot, 5.0, 7.0), 5.0);
    assert_eq!(arrive_distance(loot, 5.0, 14.0), 10.0);
    let usage = object(ApproachVerb::Use);
    assert_eq!(arrive_distance(usage, 5.0, 3.5), 5.0);
    assert_eq!(arrive_distance(usage, 5.0, 0.0), 5.0, "at rest");
}

/// `0x610ae8`: the melee walk's stop is Talk's kind, never scaled; the ground's is.
#[test]
fn the_ground_stop_scales_with_speed_and_the_melee_stop_does_not() {
    assert_eq!(
        arrive_distance(Toward::Ground(POINT), GROUND_STOP, 7.0),
        0.5
    );
    assert_eq!(
        arrive_distance(Toward::Ground(POINT), GROUND_STOP, 14.0),
        1.0
    );
    assert_eq!(arrive_distance(Toward::Melee(POINT), 1.9, 14.0), 1.9);
}

#[test]
fn the_goal_flattens_only_inside_the_snap_radius() {
    let usage = object(ApproachVerb::Use);
    let above = Vec3::new(0.3, 4.0, 0.3);
    assert!((goal_distance_sq(usage, 0.0, above, 7.0, false) - 0.18).abs() < 1e-5);
    assert!((goal_distance_sq(usage, 0.0, above, 7.0, true) - 16.18).abs() < 1e-4);
    let far = Vec3::new(3.0, 4.0, 0.0);
    assert_eq!(goal_distance_sq(usage, 0.0, far, 7.0, false), 25.0);
}

/// `0x610eaf`: the melee walk snaps to the ground within its stop, not half a yard, unscaled.
#[test]
fn the_melee_goal_flattens_within_its_stop() {
    let melee = Toward::Melee(POINT);
    let above = Vec3::new(1.5, 4.0, 0.0);
    assert!((goal_distance_sq(melee, 1.9, above, 14.0, false) - 2.25).abs() < 1e-5);
    let beyond = Vec3::new(2.0, 4.0, 0.0);
    assert!((goal_distance_sq(melee, 1.9, beyond, 14.0, false) - 20.0).abs() < 1e-4);
}

/// `0x6101b9`-`0x61022c`.
#[test]
fn the_sky_swim_pitch_clamps_steep_and_levels_shallow() {
    assert_eq!(sky_pitch(0.9), FRAC_PI_2);
    assert_eq!(sky_pitch(-0.9), -FRAC_PI_2);
    assert!((sky_pitch(0.5) - 0.5_f32.asin()).abs() < 1e-6);
    assert_eq!(sky_pitch(0.1), 0.0);
}

const ME: u64 = 0x1;
const VENDOR: u64 = 0xF00D;
const DT: f32 = 1.0 / 60.0;

/// Our body at the origin facing -Z, alive (and seated when `stand_state` is set), a vendor at
/// `at`, and both steers chained as the plugin runs them.
fn world(at: Vec3, stand_state: u32) -> App {
    let mut app = App::new();
    app.init_resource::<Time>()
        .init_resource::<Approach>()
        .init_resource::<FollowState>()
        .init_resource::<Player>()
        .init_resource::<GuidIndex>()
        .init_resource::<ButtonInput<MouseButton>>()
        .init_resource::<crate::app_core::state::BindingsState>()
        .init_resource::<super::super::camera::CameraControl>()
        .init_resource::<super::super::view_subject::ViewSubject>()
        .insert_resource(MoveSpeed {
            value: 7.0,
            env_override: false,
        })
        .add_message::<super::super::StandStateRequest>()
        .add_systems(Update, (follow::steer_follow, steer_approach).chain());
    app.world_mut().resource_mut::<Approach>().enabled = true;
    app.world_mut().spawn((
        SelfPlayer,
        Guid(ME),
        ObjectStore(ObjectFields::from_fields(&[
            (wrathplus_protocol::types::Field::UnitHealth, 100),
            (wrathplus_protocol::types::Field::UnitMaxHealth, 100),
            (wrathplus_protocol::types::Field::UnitBytes1, stand_state),
        ])),
    ));
    let vendor = app
        .world_mut()
        .spawn((Guid(VENDOR), Transform::from_translation(at)))
        .id();
    app.world_mut()
        .resource_mut::<GuidIndex>()
        .0
        .insert(VENDOR, vendor);
    app
}

fn start(app: &mut App, verb: ApproachVerb, subject: Subject, at: Vec3) -> Result<(), Refused> {
    app.world_mut()
        .run_system_once(move |mut auto: AutoMove| auto.start(verb, VENDOR, subject, at, TALK_STOP))
        .unwrap()
}

/// One frame: the steers, then the controller's walk along the facing while forward is held.
fn frame(app: &mut App, walks: bool) {
    app.world_mut()
        .resource_mut::<Time>()
        .advance_by(std::time::Duration::from_secs_f32(DT));
    app.update();
    let mut player = app.world_mut().resource_mut::<Player>();
    if walks && player.auto_forward {
        let forward = Quat::from_rotation_y(player.face_yaw) * Vec3::NEG_Z;
        player.pos += forward * 7.0 * DT;
    }
}

#[test]
fn a_vendor_out_of_reach_is_walked_to_and_owed_the_talk() {
    let at = Vec3::new(14.0, 0.0, 0.0);
    let mut app = world(at, 0);
    assert_eq!(
        start(
            &mut app,
            ApproachVerb::Talk,
            Subject::Unit { dead: false },
            at
        ),
        Ok(())
    );
    frame(&mut app, true);
    assert!(
        app.world().resource::<Player>().auto_forward,
        "forward from the first frame"
    );
    let mut frames = 1;
    while app.world().resource::<Approach>().arrived.is_none() {
        assert!(frames < 300, "never arrived");
        frame(&mut app, true);
        frames += 1;
    }
    let player = app.world().resource::<Player>();
    let left = player.pos.distance(at);
    assert!(
        left <= TALK_STOP && left > TALK_STOP - 7.0 * DT - 1e-3,
        "stopped {left} yd off, not at the 2.78 yd stop"
    );
    assert!(!player.auto_forward, "forward let go at the stop");
    assert!(
        (follow::wrap_pi(player.face_yaw - follow::bearing_to(at - player.pos))).abs() < 1e-4,
        "facing the vendor"
    );
    let approach = app.world().resource::<Approach>();
    assert_eq!(approach.arrived, Some((ApproachVerb::Talk, VENDOR)));
    assert!(!approach.active());
}

#[test]
fn the_arm_ends_a_follow_and_refuses_past_80_yards() {
    let near = Vec3::new(14.0, 0.0, 0.0);
    let mut app = world(near, 0);
    app.world_mut()
        .resource_mut::<FollowState>()
        .start(0xBEEF, "Friend".into());
    assert_eq!(
        start(
            &mut app,
            ApproachVerb::Talk,
            Subject::Unit { dead: false },
            near
        ),
        Ok(())
    );
    assert!(
        app.world().resource::<FollowState>().guid.is_none(),
        "one auto-move cell"
    );

    let far = Vec3::new(80.0, 0.0, 0.0);
    assert_eq!(
        start(
            &mut app,
            ApproachVerb::Talk,
            Subject::Unit { dead: false },
            far
        ),
        Err(Refused::TooFar)
    );
    assert!(
        !app.world().resource::<Approach>().active(),
        "the arm cancelled the last walk"
    );
}

#[test]
fn the_gate_admits_each_verb_its_own_kind_of_target() {
    let at = Vec3::new(14.0, 0.0, 0.0);
    let mut app = world(at, 0);
    for (verb, subject, ok) in [
        (ApproachVerb::Talk, Subject::Unit { dead: false }, true),
        (ApproachVerb::Talk, Subject::GameObject, false),
        (ApproachVerb::Loot, Subject::Unit { dead: true }, true),
        (ApproachVerb::Loot, Subject::Unit { dead: false }, false),
        (ApproachVerb::Loot, Subject::Corpse, true),
        (ApproachVerb::Skin, Subject::Unit { dead: false }, false),
        (ApproachVerb::Use, Subject::GameObject, true),
        (ApproachVerb::Use, Subject::Unit { dead: false }, false),
    ] {
        let got = start(&mut app, verb, subject, at);
        assert_eq!(got.is_ok(), ok, "{verb:?} at {subject:?}: {got:?}");
    }
}

#[test]
fn a_seated_player_stands_to_walk() {
    let at = Vec3::new(14.0, 0.0, 0.0);
    let mut app = world(at, 1);
    assert_eq!(
        start(
            &mut app,
            ApproachVerb::Talk,
            Subject::Unit { dead: false },
            at
        ),
        Ok(())
    );
    let asks: Vec<u8> = app
        .world_mut()
        .resource_mut::<Messages<super::super::StandStateRequest>>()
        .drain()
        .map(|m| m.state)
        .collect();
    assert_eq!(asks, vec![0]);
}

#[test]
fn the_players_own_movement_cancels_the_walk() {
    let at = Vec3::new(14.0, 0.0, 0.0);
    let mut app = world(at, 0);
    assert_eq!(
        start(
            &mut app,
            ApproachVerb::Talk,
            Subject::Unit { dead: false },
            at
        ),
        Ok(())
    );
    frame(&mut app, true);
    app.world_mut()
        .resource_mut::<ButtonInput<MouseButton>>()
        .press(MouseButton::Forward);
    frame(&mut app, true);
    let approach = app.world().resource::<Approach>();
    assert!(!approach.active() && approach.arrived.is_none());
}

#[test]
fn a_walk_that_cannot_move_gives_up_once_lined_up() {
    let at = Vec3::new(14.0, 0.0, 0.0);
    let mut app = world(at, 0);
    assert_eq!(
        start(&mut app, ApproachVerb::Use, Subject::GameObject, at),
        Ok(())
    );
    frame(&mut app, false);
    frame(&mut app, false);
    assert!(
        app.world().resource::<Approach>().active(),
        "still turning, where standing still is not stuck"
    );
    for _ in 0..60 {
        frame(&mut app, false);
    }
    let approach = app.world().resource::<Approach>();
    assert!(!approach.active(), "stuck against a wall");
    assert!(approach.arrived.is_none(), "nothing owed");
}

#[test]
fn the_first_turn_picks_the_wide_rate_past_120_degrees() {
    assert_eq!(turn_rate(0.5), 800f32.to_radians());
    assert_eq!(turn_rate(-2.0 * PI / 3.0), 800f32.to_radians());
    assert_eq!(turn_rate(2.2), 1200f32.to_radians());
    assert_eq!(turn_rate(-PI), 1200f32.to_radians());
}

fn run_until_idle(app: &mut App, frames: usize) -> usize {
    for n in 0..frames {
        if !app.world().resource::<Approach>().active() {
            return n;
        }
        frame(app, true);
    }
    frames
}

/// `0x6102b0`: the ground walk stops half a yard short at walking pace and owes nothing.
#[test]
fn a_ground_walk_stops_half_a_yard_short_and_owes_nothing() {
    let point = Vec3::new(0.0, 0.0, -10.0);
    let mut app = world(Vec3::new(40.0, 0.0, 0.0), 0);
    assert!(app
        .world_mut()
        .run_system_once(move |mut auto: AutoMove| auto.walk_to_ground(point))
        .unwrap());
    assert!(run_until_idle(&mut app, 300) < 300, "never arrived");
    let left = app.world().resource::<Player>().pos.distance(point);
    assert!(left <= 0.5 && left > 0.5 - 7.0 * DT - 1e-3, "{left}");
    assert!(app.world().resource::<Approach>().arrived.is_none());
}

/// The ground row has no leash (`0x860a8c` = 0): a point past 80 yd still walks.
#[test]
fn a_ground_walk_has_no_leash() {
    let mut app = world(Vec3::new(14.0, 0.0, 0.0), 0);
    let far = Vec3::new(0.0, 0.0, -120.0);
    assert!(app
        .world_mut()
        .run_system_once(move |mut auto: AutoMove| auto.walk_to_ground(far))
        .unwrap());
    for _ in 0..30 {
        frame(&mut app, true);
    }
    assert!(app.world().resource::<Approach>().active());
}

/// `0x60f900`: with the option off, neither world walk arms.
#[test]
fn the_world_walks_need_click_to_move() {
    let mut app = world(Vec3::new(14.0, 0.0, 0.0), 0);
    app.world_mut().resource_mut::<Approach>().enabled = false;
    let armed = app
        .world_mut()
        .run_system_once(|mut auto: AutoMove| {
            auto.walk_to_ground(Vec3::new(0.0, 0.0, -10.0))
                || auto.walk_toward_sky(Vec3::new(1.0, 0.5, 0.0))
        })
        .unwrap();
    assert!(!armed);
}

/// `0x610100`: the sky walk turns to the ray's heading and holds forward with no stop (row 8's
/// `+9` flag, `0x610a93`).
#[test]
fn a_sky_walk_turns_to_the_ray_and_keeps_going() {
    let mut app = world(Vec3::new(14.0, 0.0, 0.0), 0);
    assert!(app
        .world_mut()
        .run_system_once(|mut auto: AutoMove| auto.walk_toward_sky(Vec3::new(1.0, 0.4, 0.0)))
        .unwrap());
    for _ in 0..600 {
        frame(&mut app, true);
    }
    let player = app.world().resource::<Player>();
    let want = follow::bearing_to(Vec3::X);
    assert!(follow::wrap_pi(player.face_yaw - want).abs() < 1e-3);
    assert!(player.auto_forward);
    assert!(player.pos.x > 60.0, "walked {}", player.pos.x);
    assert!(app.world().resource::<Approach>().active());
}

/// `0x7c4a00` and `0x7c4930`: a ground point on a deck rides the deck.
#[test]
fn a_ground_point_on_a_transport_rides_it() {
    let mut app = world(Vec3::new(40.0, 0.0, 0.0), 0);
    let boat = app.world_mut().spawn(Transform::default()).id();
    app.world_mut().resource_mut::<Player>().ride = Some(PlayerRide {
        entity: boat,
        guid: 0xB0A7,
        local_pos: Vec3::ZERO,
        boat_yaw: 0.0,
    });
    let point = Vec3::new(0.0, 0.0, -10.0);
    assert!(app
        .world_mut()
        .run_system_once(move |mut auto: AutoMove| auto.walk_to_ground(point))
        .unwrap());
    app.world_mut()
        .entity_mut(boat)
        .insert(Transform::from_xyz(-6.0, 0.0, 0.0));
    assert!(run_until_idle(&mut app, 300) < 300, "never arrived");
    let left = app
        .world()
        .resource::<Player>()
        .pos
        .distance(Vec3::new(-6.0, 0.0, -10.0));
    assert!(left <= 0.5, "{left}");
}

/// `0x60fcc0` → mode 10: the walk stops at its stop, unscaled, owes nothing and does not turn
/// to face on arrival.
#[test]
fn a_melee_walk_stops_at_its_stop_and_owes_nothing() {
    let at = Vec3::new(0.0, 0.0, -10.0);
    let stop = (5.0_f32 - 1.333_333_3).sqrt();
    let mut app = world(Vec3::new(40.0, 0.0, 0.0), 0);
    assert_eq!(
        app.world_mut()
            .run_system_once(move |mut auto: AutoMove| auto.walk_into_melee(at, stop))
            .unwrap(),
        Ok(())
    );
    assert!(run_until_idle(&mut app, 300) < 300, "never arrived");
    let left = app.world().resource::<Player>().pos.distance(at);
    assert!(left <= stop && left > stop - 7.0 * DT - 1e-3, "{left}");
    assert!(app.world().resource::<Approach>().arrived.is_none());
}

/// `0x6100a0` → mode 2: ends a follow, turns to the enemy and is done, never walking.
#[test]
fn a_face_turns_to_the_enemy_ends_a_follow_and_never_walks() {
    let mut app = world(Vec3::new(14.0, 0.0, 0.0), 0);
    app.world_mut()
        .resource_mut::<FollowState>()
        .start(0xBEEF, "Friend".into());
    let enemy = Vec3::new(3.0, 0.0, 0.0);
    assert!(app
        .world_mut()
        .run_system_once(move |mut auto: AutoMove| auto.face(enemy))
        .unwrap());
    assert!(app.world().resource::<FollowState>().guid.is_none());
    let mut walked = false;
    let frames = (0..120)
        .take_while(|_| {
            frame(&mut app, true);
            walked |= app.world().resource::<Player>().auto_forward;
            app.world().resource::<Approach>().active()
        })
        .count();
    assert!(frames < 119, "never lined up");
    assert!(!walked);
    let player = app.world().resource::<Player>();
    assert_eq!(player.pos, Vec3::ZERO);
    assert!(follow::wrap_pi(player.face_yaw - follow::bearing_to(enemy)).abs() < 1e-3);
}

/// `0x7c4930` on a turning deck: the point turns with it.
#[test]
fn a_ground_point_on_a_turning_transport_turns_with_it() {
    let mut app = world(Vec3::new(40.0, 0.0, 0.0), 0);
    let boat = app.world_mut().spawn(Transform::default()).id();
    app.world_mut().resource_mut::<Player>().ride = Some(PlayerRide {
        entity: boat,
        guid: 0xB0A7,
        local_pos: Vec3::ZERO,
        boat_yaw: 0.0,
    });
    let point = Vec3::new(0.0, 0.0, -10.0);
    assert!(app
        .world_mut()
        .run_system_once(move |mut auto: AutoMove| auto.walk_to_ground(point))
        .unwrap());
    app.world_mut()
        .entity_mut(boat)
        .insert(Transform::from_rotation(Quat::from_rotation_y(FRAC_PI_2)));
    assert!(run_until_idle(&mut app, 300) < 300, "never arrived");
    let left = app
        .world()
        .resource::<Player>()
        .pos
        .distance(Vec3::new(-10.0, 0.0, 0.0));
    assert!(left <= 0.5, "{left}");
}

/// `0x6101b9`: swimming, the sky walk pitches along its ray.
#[test]
fn a_swimming_sky_walk_pitches_along_the_ray() {
    let mut app = world(Vec3::new(14.0, 0.0, 0.0), 0);
    app.world_mut().resource_mut::<Player>().swimming = true;
    assert!(app
        .world_mut()
        .run_system_once(|mut auto: AutoMove| auto.walk_toward_sky(Vec3::new(1.0, 1.0, 0.0)))
        .unwrap());
    frame(&mut app, false);
    let pitch = app.world().resource::<Player>().mover_pitch;
    assert!(
        (pitch - std::f32::consts::FRAC_PI_4).abs() < 1e-5,
        "{pitch}"
    );
}
