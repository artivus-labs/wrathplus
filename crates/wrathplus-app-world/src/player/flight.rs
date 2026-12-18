//! Build 12340 flight (`MOVEMENTFLAG_FLYING`, with `CAN_FLY` granted by `SMSG_MOVE_SET_CAN_FLY`).
//! The mover flies gravity-free through the swim resolver with no waterline: forward along the
//! pitched facing, strafe level, and the ascend and descend keys straight up and down (`Wow.exe`
//! `0x9898e0`), at the server's flight speeds. `https://github.com/artivus-labs/wrathplus/wiki/WRATH-FLIGHT` has the native trace.
//!
//! Take-off is `0x989890`: CAN_FLY, no pending root, and it clears FALLING. Which input queues it
//! (the drain's event `0x2d`) was not traced in the one Ghidra round; here it is the ascend key
//! held while airborne, so a jump held into the air takes off. Landing is `0x98c240`: ground
//! contact while not rising, entering the water, a knockback, or the grant's loss.

use avian3d::prelude::*;
use bevy::prelude::*;

use super::mover::Outcome;
use super::swim::{swim_step, SwimFrame};
use super::Player;

/// Stock `MOVE_FLIGHT` and `MOVE_FLIGHT_BACK` (AzerothCore `baseMoveSpeed`, yd/s): the fallback
/// until the server's speeds stream in, and under the `$WOW_MOVE_SPEED` run override.
pub(super) const FLIGHT_SPEED: f32 = 7.0;
pub(super) const FLIGHT_BACK_SPEED: f32 = 4.5;
/// Auto-flight pitch clamp (±85°, inside the ±89° mouse-look clamp).
const FLY_PITCH_LIMIT: f32 = 85.0_f32 * std::f32::consts::PI / 180.0;
/// Horizontal radius inside which auto-flight climbs or descends straight vertically.
const FLY_VERTICAL_RADIUS: f32 = 0.75;

/// Whether auto-flight wants a take-off jump this frame.
pub(super) fn auto_takeoff(player: &Player) -> bool {
    player.auto_ascend && player.modes.can_fly && !player.flying && !player.swimming
}

/// Jump intent combining player jump binding and auto-flight takeoff: `(auto_takeoff, want_jump)`.
pub(super) fn jump_intent(
    binds: &crate::app_core::state::BindingsState,
    player: &Player,
    may_translate: bool,
) -> (bool, bool) {
    let takeoff = auto_takeoff(player);
    let jump = (binds.fired(crate::app_core::state::Input::Jump) || takeoff) && may_translate;
    (takeoff, jump)
}

/// Ascend and descend holds combining player bindings and auto-flight.
pub(super) fn vertical_inputs(
    binds: &crate::app_core::state::BindingsState,
    player: &Player,
    may_translate: bool,
) -> (bool, bool) {
    use crate::app_core::state::Input;
    (
        (binds.pressed(Input::Ascend) || player.auto_ascend) && may_translate,
        (binds.pressed(Input::Descend) || player.auto_descend) && may_translate,
    )
}

/// Clears all auto-move holds when a hard movement limit fires.
pub(super) fn clear_auto(player: &mut Player) {
    player.auto_forward = false;
    player.auto_ascend = false;
    player.auto_descend = false;
}

/// Outcome of one 3D auto-flight steering frame ([`steer_fly`]).
#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub(super) enum FlyStep {
    Arrived,
    Abort,
    Takeoff,
    Vertical,
    Cruise,
}

/// Drives 3D auto-flight (`Toward::Fly`) toward `delta = target - player.pos`.
pub(super) fn steer_fly(player: &mut Player, delta: Vec3, arrive: f32, hold: bool) -> FlyStep {
    if !player.modes.can_fly {
        player.mover_pitch = 0.0;
        return FlyStep::Abort;
    }
    let flat = delta.x.hypot(delta.z);
    if delta.length_squared() <= arrive * arrive
        || (!player.flying && flat <= arrive.max(2.0) && (-4.0..=0.5).contains(&delta.y))
    {
        player.mover_pitch = 0.0;
        return FlyStep::Arrived;
    }
    if !player.flying {
        player.auto_ascend = hold;
        return FlyStep::Takeoff;
    }
    if flat < FLY_VERTICAL_RADIUS {
        player.mover_pitch = 0.0;
        player.auto_ascend = hold && delta.y > 0.0;
        player.auto_descend = hold && delta.y < 0.0;
        return FlyStep::Vertical;
    }
    player.mover_pitch = delta.y.atan2(flat).clamp(-FLY_PITCH_LIMIT, FLY_PITCH_LIMIT);
    FlyStep::Cruise
}

/// The vertical key this frame: +1 ascend, -1 descend, 0 neither or both (`0x9898e0` sets one
/// bit, and a second key replaces the first; both held cancel here).
pub(super) fn vertical(ascend: bool, descend: bool) -> f32 {
    f32::from(i8::from(ascend) - i8::from(descend))
}

/// Whether the mover takes off this frame (`0x989890`): granted, airborne, not rooted, and the
/// ascend key held. Swimming takes off nowhere: `0x989890` would clear SWIMMING, but the water's
/// own ascend is not modelled.
pub(super) fn takes_off(player: &Player, airborne: bool, ascend: bool) -> bool {
    player.modes.can_fly
        && !player.flying
        && !player.swimming
        && !player.modes.rooted
        && airborne
        && ascend
}

/// Clears flight (`0x98c240`); the pitch stays as mouse look left it, since the mover pitch is live
/// in every mode, but the wire sends none without FLYING.
pub(super) fn land(player: &mut Player) {
    player.flying = false;
}

/// One flying frame. `basis` is the level `(forward, right)` pair, `amounts` the netted
/// `(fwd, side)` translation (as swimming nets it) and `vertical` the ascend/descend key.
#[allow(clippy::too_many_arguments)]
pub(super) fn drive_step(
    player: &mut Player,
    time: &Time,
    collide: &wrathplus_world::collision::WorldCollision<'_, '_>,
    capsule: &Collider,
    basis: (Vec3, Vec3),
    amounts: (f32, f32),
    vertical: f32,
    speeds: Option<wrathplus_protocol::MoveSpeeds>,
    move_speed: &super::MoveSpeed,
) -> SwimFrame {
    let (fwd, side) = amounts;
    let pitch = player.mover_pitch;
    let (sp, cp) = pitch.sin_cos();
    let fwd_axis = basis.0 * cp + Vec3::Y * sp;
    let v = fwd_axis * fwd + basis.1 * side + Vec3::Y * vertical;
    let dir = v.normalize_or_zero();
    let (flight, flight_back) = match speeds {
        Some(s) if !move_speed.env_override => (s.flight, s.flight_back),
        _ => (FLIGHT_SPEED, FLIGHT_BACK_SPEED),
    };
    // `GetCurrentSpeed`'s flight arm, as the swim arm: backward takes the smaller.
    let speed = if fwd < 0.0 {
        flight_back.min(flight)
    } else {
        flight
    };
    let input_vel = dir * speed;
    // No waterline: the resolver's cap is open and nothing settles the flier.
    let out = swim_step(player, time, collide, capsule, input_vel, None, |_| None);
    // Ground contact lands a flier that is not rising.
    if out.grounded && input_vel.y <= 0.0 {
        land(player);
    }
    SwimFrame {
        outcome: Outcome {
            held: false,
            grounded: out.grounded,
            jumped: false,
            knocked: false,
            air_nudged: false,
            ground: None,
        },
        pitch,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_vertical_key_is_one_direction_or_none() {
        assert_eq!(vertical(true, false), 1.0);
        assert_eq!(vertical(false, true), -1.0);
        assert_eq!(vertical(true, true), 0.0);
        assert_eq!(vertical(false, false), 0.0);
    }

    #[test]
    fn take_off_needs_the_grant_the_air_and_the_ascend_key() {
        let mut player = Player::default();
        assert!(!takes_off(&player, true, true), "no CAN_FLY");
        player.modes.can_fly = true;
        assert!(takes_off(&player, true, true));
        assert!(
            !takes_off(&player, false, true),
            "on the ground the key jumps"
        );
        assert!(
            !takes_off(&player, true, false),
            "a plain fall stays a fall"
        );
        player.modes.rooted = true;
        assert!(
            !takes_off(&player, true, true),
            "0x989890 refuses a pending root"
        );
        player.modes.rooted = false;
        player.swimming = true;
        assert!(!takes_off(&player, true, true));
        player.swimming = false;
        player.flying = true;
        assert!(!takes_off(&player, true, true), "already flying");
    }

    #[test]
    fn auto_takeoff_and_steer_fly_cover_takeoff_vertical_cruise_and_landing() {
        let mut player = Player::default();
        assert_eq!(
            steer_fly(&mut player, Vec3::new(0.0, 20.0, 0.0), 1.0, true),
            FlyStep::Abort,
            "without CAN_FLY auto-flight aborts"
        );

        player.modes.can_fly = true;
        assert_eq!(
            steer_fly(&mut player, Vec3::new(0.0, 50.0, 0.0), 1.0, true),
            FlyStep::Takeoff
        );
        assert!(player.auto_ascend && auto_takeoff(&player));

        player.flying = true;
        player.auto_ascend = false;
        assert_eq!(
            steer_fly(&mut player, Vec3::new(0.1, 40.0, 0.0), 1.0, true),
            FlyStep::Vertical
        );
        assert!(player.auto_ascend && !player.auto_descend);
        assert_eq!(player.mover_pitch, 0.0);

        player.auto_ascend = false;
        assert_eq!(
            steer_fly(&mut player, Vec3::new(0.0, -25.0, 0.0), 1.0, true),
            FlyStep::Vertical
        );
        assert!(player.auto_descend && !player.auto_ascend);

        assert_eq!(
            steer_fly(&mut player, Vec3::new(10.0, 10.0, 0.0), 1.0, true),
            FlyStep::Cruise
        );
        assert!((player.mover_pitch - std::f32::consts::FRAC_PI_4).abs() < 1e-4);

        // Arriving levels out pitch.
        assert_eq!(
            steer_fly(&mut player, Vec3::new(0.3, 0.2, 0.0), 1.0, true),
            FlyStep::Arrived
        );
        assert_eq!(player.mover_pitch, 0.0);

        // Landing slightly above target floor while descending counts as arrived.
        player.flying = false;
        assert_eq!(
            steer_fly(&mut player, Vec3::new(0.4, -1.5, 0.3), 1.0, true),
            FlyStep::Arrived
        );
    }
}
