//! Click to Move's walks (`AutoInteract`, "Toggles auto-move to interact target"). With the option
//! on, a right-click on an NPC, a body to loot or skin, or a GameObject beyond the verb's reach
//! walks the player there and the verb runs on arrival; a right-click on the ground walks to the
//! point (mode 4), one on the sky walks that way until stopped (mode 8), and an attack on an enemy
//! out of melee walks to where it stood (mode 10). It is [`super::follow`]'s auto-move: one cell
//! holds either (mode `0xc4d888`, guid `0xc4d980`), so arming one ends the other (`0x611130` calls
//! the canceller `0x60fb60` first), the same input cancels both, and nothing goes on the wire but
//! the movement; an attack on an enemy already in melee only turns to face it (mode 2).

use std::f32::consts::{FRAC_PI_2, PI};

use bevy::ecs::system::SystemParam;
use bevy::prelude::*;

use wrathplus_protocol::EntityKind;

use crate::app_core::session::{Embodied, ObjectStore, SelfPlayer};
use crate::net::{Guid, GuidIndex, NetEntity, UnitSpeeds};
use crate::target::go_reach;

use super::follow::{self, FollowInput, FollowState};
use super::state::Player;

/// The verb an approach owes, by its mode in `0xc4d888`; the pending dispatcher `0x60fa20` runs it
/// at the stop.
#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub enum ApproachVerb {
    /// Mode 5: the NPC-service dispatch `0x5f0130`.
    Talk,
    /// Mode 6: the unit loot `0x5df2a0`.
    Loot,
    /// Mode 7: the GameObject use `0x5f86b0`.
    Use,
    /// Mode 9: the skin cast `0x5f05e0`.
    Skin,
}

/// What the start gate (`0x60fed0`) checks the target for.
#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub enum Subject {
    Unit { dead: bool },
    Corpse,
    GameObject,
}

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub enum Refused {
    Silent,
    /// `ERR_AUTOFOLLOW_TOO_FAR` (`0x126`, `0x61110c`).
    TooFar,
}

/// Talk stops at half the 5.5556 yd service reach (`0x60e680`).
pub const TALK_STOP: f32 = 5.555_555_3 * 0.5;
/// Use and Skin stop at this fraction of the verb's range (`0x804588`).
pub const RANGE_STOP_FRACTION: f32 = 0.9;
/// The ground walk stops half a yard short (`0x60e740`).
const GROUND_STOP: f32 = 0.5;
/// No approach starts or lasts at 80 yd or more: the rows of modes 5-7, 9 and 10 in `0x860a58`
/// (`0x60e5d1`); the ground and sky rows have none.
const LEASH_SQ: f32 = 6400.0;
/// Within this many yards on the ground the goal's height is ignored (`0x80c4c8`).
const FLAT_SNAP: f32 = 0.5;
/// The sky walk's swim pitch: straight up or down past this sine (`0x80c4d4`), level within the
/// next (`0x80c4d8`).
const SKY_PITCH_STEEP: f32 = 0.866_02;
const SKY_PITCH_LEVEL: f32 = 0.173_64;
/// `automoveturnspeednarrow` and `automoveturnspeedwide`, deg/s (`0x6039e9`, `0x6039ca`).
const TURN_NARROW: f32 = 800.0;
const TURN_WIDE: f32 = 1200.0;
/// Less ground than this in a frame while lined up and holding forward is stuck (`0x80c4dc`).
const STUCK: f32 = 1.0 / 360.0;

/// The approach in flight, and the verb an arrival owes.
#[derive(Resource, Default)]
pub struct Approach {
    /// `AutoInteract`, `CanAutoInteract`'s last term (`0x60f925`).
    pub(crate) enabled: bool,
    goal: Option<Goal>,
    /// The pending cells `0x60f940` fills (`0xc4da28`, `0xc4da78`, `0xc4d950`, `0xc4da20`).
    pub(crate) arrived: Option<(ApproachVerb, u64)>,
}

/// What a walk heads for, by its mode in `0xc4d888`.
#[derive(Clone, Copy, PartialEq, Debug)]
enum Toward {
    /// Modes 5-7 and 9: the object's live position.
    Object { verb: ApproachVerb, guid: u64 },
    /// Mode 4.
    Ground(Anchor),
    /// 3D auto-flight toward a world point (agent nav while `CAN_FLY` is granted).
    Fly(Anchor),
    /// Mode 10.
    Melee(Anchor),
    /// Mode 8: a facing (`0xc4d9a8`), with no stop.
    Sky(f32),
    /// Mode 2: a facing, turned to and done.
    Face(f32),
}

/// A point fixed at the arm (`0xc4d890`), held in the frame of the transport the player stands on
/// (`0x7c4a00`) and carried back to the world each frame (`0x7c4930`).
#[derive(Clone, Copy, PartialEq, Debug)]
struct Anchor {
    at: Vec3,
    frame: Option<Entity>,
}

impl Toward {
    fn is_talk(self) -> bool {
        matches!(
            self,
            Toward::Object {
                verb: ApproachVerb::Talk,
                ..
            }
        )
    }

    /// Talk's and the melee walk's arrive and snap radii never scale with speed (`0x610ae8`,
    /// `0x610ff1`).
    fn unscaled(self) -> bool {
        self.is_talk() || matches!(self, Toward::Melee(_))
    }

    fn leashed(self) -> bool {
        matches!(self, Toward::Object { .. } | Toward::Melee(_))
    }
}

struct Goal {
    toward: Toward,
    /// `0xc4d910`.
    stop: f32,
    /// Latched by the first turn (`0x61042c`).
    turn_rate: Option<f32>,
    /// Bit 1 of `0xc4da48`: the facing has lined up once.
    aligned: bool,
    /// Last frame's position (`0xc4da84`).
    last_pos: Vec3,
    held: bool,
    /// The swim pitch the sky arm sets (`0x6101ee`), applied on the walk's first frame.
    pitch: Option<f32>,
}

impl Approach {
    /// The reference's `0x6103a0` for this mode family: an approach is in flight.
    pub fn active(&self) -> bool {
        self.goal.is_some()
    }

    pub(crate) fn stop(&mut self) {
        self.goal = None;
    }

    #[cfg(test)]
    pub(crate) fn stop_distance(&self) -> Option<f32> {
        self.goal.as_ref().map(|g| g.stop)
    }

    #[cfg(test)]
    pub(crate) fn facing(&self) -> bool {
        self.goal
            .as_ref()
            .is_some_and(|g| matches!(g.toward, Toward::Face(_)))
    }
}

/// `CanAutoInteract` (`0x60f900`): alive, driving our own body, and the option on.
pub fn can_auto_interact(enabled: bool, me: Option<&ObjectStore>, player: &Player) -> bool {
    enabled
        && me.is_some_and(|s| s.0.unit_health().unwrap_or(0) > 0)
        && player.foreign_mover.is_none()
        && !player.control_lost
}

/// The start: the gates (`0x60fed0`, `0x610300`, `CanAutoInteract` for the rest) and the arm
/// `0x611130`.
#[derive(SystemParam)]
pub struct AutoMove<'w, 's> {
    pub(crate) approach: ResMut<'w, Approach>,
    follow: ResMut<'w, FollowState>,
    pub(crate) player: Res<'w, Player>,
    me: Query<'w, 's, (&'static Guid, &'static ObjectStore), With<SelfPlayer>>,
    stand: MessageWriter<'w, super::StandStateRequest>,
    transports: Query<'w, 's, &'static Transform>,
}

impl AutoMove<'_, '_> {
    pub(crate) fn can_auto_interact(&self) -> bool {
        can_auto_interact(
            self.approach.enabled,
            self.me.single().ok().map(|(_, s)| s),
            &self.player,
        )
    }

    /// The interaction walks' gate (`0x60fed0`): the verb's own kind of target, never ourselves.
    pub(crate) fn start(
        &mut self,
        verb: ApproachVerb,
        guid: u64,
        subject: Subject,
        at: Vec3,
        stop: f32,
    ) -> Result<(), Refused> {
        let Ok((me, store)) = self.me.single() else {
            return Err(Refused::Silent);
        };
        let admitted = match (verb, subject) {
            (ApproachVerb::Talk, Subject::Unit { .. }) => true,
            (ApproachVerb::Loot | ApproachVerb::Skin, Subject::Corpse) => true,
            (ApproachVerb::Loot | ApproachVerb::Skin, Subject::Unit { dead }) => dead,
            (ApproachVerb::Use, Subject::GameObject) => true,
            _ => false,
        };
        if !admitted
            || guid == me.0
            || self.player.foreign_mover.is_some()
            || self.player.control_lost
            || store.0.unit_health().unwrap_or(0) == 0
        {
            return Err(Refused::Silent);
        }
        self.arm(Toward::Object { verb, guid }, at, stop)
    }

    /// `0x6102b0`, the right-click on the ground (`0x5e0378`). Public for the agent port's path walker.
    pub fn walk_to_ground(&mut self, at: Vec3) -> bool {
        if !self.can_auto_interact() {
            return false;
        }
        let anchor = self.anchor(at);
        self.arm(Toward::Ground(anchor), at, GROUND_STOP).is_ok()
    }

    /// 3D auto-flight toward `at` while `CAN_FLY` is granted. Public for the agent port's path walker.
    pub fn fly_to(&mut self, at: Vec3) -> bool {
        if !self.can_auto_interact() || !self.player.modes.can_fly {
            return false;
        }
        let anchor = self.anchor(at);
        self.arm(Toward::Fly(anchor), at, GROUND_STOP).is_ok()
    }

    /// `0x610100`, the right-click on the sky (`0x492dca`), along the press's ray.
    pub(crate) fn walk_toward_sky(&mut self, ray: Vec3) -> bool {
        let dir = ray.normalize_or_zero();
        if dir == Vec3::ZERO || !self.can_auto_interact() {
            return false;
        }
        let facing = follow::bearing_to(Vec3::new(dir.x, 0.0, dir.z));
        let at = self.player.pos;
        if self.arm(Toward::Sky(facing), at, 0.0).is_err() {
            return false;
        }
        if let Some(goal) = self.approach.goal.as_mut() {
            goal.pitch = self.player.swimming.then(|| sky_pitch(dir.y));
        }
        true
    }

    /// `0x60fcc0`'s walk, for an attack on an enemy out of melee: to where it stands, stopping
    /// `stop` short.
    /// Deviation: the reference re-projects the point's height onto the first walkable facet a
    /// zero-size box gather finds at the enemy (`0x60fe25`-`0x60fe51`); here it keeps the enemy's
    /// height. The snap radius is the stop, so the two differ only while swimming or on a steep facet.
    /// Deviation: the reference stores the world point unconverted and reads it back as deck-local
    /// (`0x60fe6c`, `0x610e95`), so on a transport it walks astray; here it rides the deck.
    pub(crate) fn walk_into_melee(&mut self, at: Vec3, stop: f32) -> Result<(), Refused> {
        if !self.can_auto_interact() {
            return Err(Refused::Silent);
        }
        let anchor = self.anchor(at);
        self.arm(Toward::Melee(anchor), at, stop)
    }

    /// `0x6100a0`, for an attack on an enemy in melee: turn to face `at` (also the agent port).
    pub fn face(&mut self, at: Vec3) -> bool {
        if !self.can_auto_interact() {
            return false;
        }
        let delta = at - self.player.pos;
        let facing = follow::bearing_to(Vec3::new(delta.x, 0.0, delta.z));
        self.arm(Toward::Face(facing), at, 0.0).is_ok()
    }

    /// Deviation: the reference converts back through the transport the player stands on each
    /// frame (`0x610e6b`), so stepping off mid-walk sends the point astray; here the deck is fixed
    /// at the arm.
    fn anchor(&self, at: Vec3) -> Anchor {
        let frame = self.player.ride.as_ref().map(|r| r.entity);
        match frame.and_then(|e| self.transports.get(e).ok().map(|tf| (e, tf))) {
            Some((e, tf)) => Anchor {
                at: tf.compute_affine().inverse().transform_point3(at),
                frame: Some(e),
            },
            None => Anchor { at, frame: None },
        }
    }

    /// `0x611130`: the canceller, then the leash on the world point `at`, then the goal.
    fn arm(&mut self, toward: Toward, at: Vec3, stop: f32) -> Result<(), Refused> {
        let standing = self
            .me
            .single()
            .is_ok_and(|(_, s)| s.0.unit_stand_state() == 0);
        self.follow.stop();
        self.approach.stop();
        if toward.leashed() && self.player.pos.distance_squared(at) >= LEASH_SQ {
            return Err(Refused::TooFar);
        }
        info!("approach: {toward:?}, stopping {stop:.2} yd short");
        self.approach.goal = Some(Goal {
            toward,
            stop,
            turn_rate: None,
            aligned: false,
            last_pos: self.player.pos,
            held: false,
            pitch: None,
        });
        if !standing {
            self.stand.write(super::StandStateRequest { state: 0 });
        }
        Ok(())
    }
}

/// The swim pitch the sky walk takes from its ray (`0x6101b9`-`0x61022c`).
fn sky_pitch(y: f32) -> f32 {
    if y.abs() > SKY_PITCH_STEEP {
        FRAC_PI_2.copysign(y)
    } else if y.abs() > SKY_PITCH_LEVEL {
        y.asin()
    } else {
        0.0
    }
}

fn speed_scale(speed: f32) -> f32 {
    (speed / follow::SPEED_NORM).max(1.0)
}

/// The goal distance, squared (`0x610e40`'s tail): on the ground alone once inside the snap
/// radius, unless swimming. The melee walk's snap radius is its stop (`0x610eaf`).
fn goal_distance_sq(toward: Toward, stop: f32, delta: Vec3, speed: f32, swimming: bool) -> f32 {
    let base = if matches!(toward, Toward::Melee(_)) {
        stop
    } else {
        FLAT_SNAP
    };
    let snap = if toward.unscaled() {
        base
    } else {
        base * speed_scale(speed)
    };
    let flat = delta.x * delta.x + delta.z * delta.z;
    if !swimming && flat <= snap * snap {
        flat
    } else {
        delta.length_squared()
    }
}

/// The arrive distance (`0x610add`-`0x610b07`): the stop distance scaled by the mover's current
/// speed over 7 (`0x987570`, 0 at rest), never below 1×.
fn arrive_distance(toward: Toward, stop: f32, speed: f32) -> f32 {
    if toward.unscaled() {
        stop
    } else {
        stop * speed_scale(speed)
    }
}

/// The rate the first turn latches, rad/s: wide for a turn of more than 120° (`0x61043f`).
fn turn_rate(remaining: f32) -> f32 {
    let deg = if remaining.abs() > 2.0 * PI / 3.0 {
        TURN_WIDE
    } else {
        TURN_NARROW
    };
    deg.to_radians()
}

/// Steer toward the goal and hold forward; on arrival at an object face it and owe its verb. After
/// [`follow::steer_follow`], which clears [`Player::auto_forward`].
pub(super) fn steer_approach(
    time: Res<Time>,
    mut approach: ResMut<Approach>,
    mut player: ResMut<Player>,
    mover: Query<&UnitSpeeds, With<Embodied>>,
    index: Res<GuidIndex>,
    targets: Query<(&Transform, Option<&ObjectStore>, Option<&NetEntity>)>,
    go_bounds: Option<Res<crate::go_templates::GameObjectBounds>>,
    input: FollowInput,
) {
    let Some(goal) = approach.goal.as_mut() else {
        return;
    };
    // `GetCurrentSpeed` on last frame's word, as the reference reads the mover's own.
    let speed = mover
        .single()
        .map_or(0.0, |s| crate::net::current_speed(&s.0, player.move_flags));
    if input.cancels(&player) {
        info!("approach: cancelled by the player's own movement input");
        if matches!(goal.toward, Toward::Fly(_)) {
            player.mover_pitch = 0.0;
        }
        approach.stop();
        return;
    }
    let toward = goal.toward;
    if let Some(pitch) = goal.pitch.take() {
        player.mover_pitch = pitch;
    }
    let target = match toward {
        Toward::Object { verb, guid } => {
            let Some((tf, store, kind)) = index.0.get(&guid).and_then(|e| targets.get(*e).ok())
            else {
                info!("approach: the target is gone");
                approach.stop();
                return;
            };
            // `0x610f13`-`0x610f40`: a unit on a taxi ends it, a dead one too unless the verb
            // wants a body.
            if kind.is_some_and(|k| matches!(k.kind, EntityKind::Unit | EntityKind::Player)) {
                let s = store.map(|s| &s.0);
                let taxi = s.is_some_and(|s| s.unit_flags() & super::UNIT_FLAG_TAXI_FLIGHT != 0);
                let dead = s.is_none_or(|s| s.unit_health().unwrap_or(0) == 0);
                if taxi || (dead && !matches!(verb, ApproachVerb::Loot | ApproachVerb::Skin)) {
                    info!("approach: the target left reach (taxi {taxi}, dead {dead})");
                    approach.stop();
                    return;
                }
            }
            let b = go_bounds.as_deref();
            Some(go_reach::approach_target(tf, store, kind, b, player.pos))
        }
        Toward::Ground(anchor) | Toward::Fly(anchor) | Toward::Melee(anchor) => {
            match anchor.frame {
                None => Some(anchor.at),
                Some(frame) => {
                    let Ok((tf, ..)) = targets.get(frame) else {
                        info!("approach: the transport is gone");
                        approach.stop();
                        return;
                    };
                    Some(tf.transform_point(anchor.at))
                }
            }
        }
        Toward::Sky(_) | Toward::Face(_) => None,
    };
    let delta = target.map(|t| t - player.pos);
    let is_fly = matches!(toward, Toward::Fly(_));
    let d2 =
        delta.map(|d| goal_distance_sq(toward, goal.stop, d, speed, player.swimming || is_fly));
    if let (Toward::Fly(_), Some(delta)) = (toward, delta) {
        let hold = !player.modes.rooted;
        let arrive = arrive_distance(toward, goal.stop, speed);
        match super::flight::steer_fly(&mut player, delta, arrive, hold) {
            super::flight::FlyStep::Arrived | super::flight::FlyStep::Abort => {
                approach.stop();
                return;
            }
            super::flight::FlyStep::Takeoff => {
                goal.last_pos = player.pos;
                goal.held = false;
                return;
            }
            super::flight::FlyStep::Vertical => {
                if goal.held && player.pos.distance_squared(goal.last_pos) < STUCK * STUCK {
                    info!("approach: flight stuck");
                    player.mover_pitch = 0.0;
                    approach.stop();
                    return;
                }
                goal.last_pos = player.pos;
                goal.held = hold;
                return;
            }
            super::flight::FlyStep::Cruise => {}
        }
    }
    if toward.leashed() && d2.is_some_and(|d2| d2 >= LEASH_SQ) {
        info!("approach: beyond 80 yd");
        approach.stop();
        return;
    }
    // `0x61073c`: once lined up, a frame that ends farther off than the last aborts, but not Talk.
    if let Some(target) = target {
        if goal.aligned
            && !toward.is_talk()
            && goal.last_pos.distance_squared(target) < player.pos.distance_squared(target)
        {
            info!("approach: no longer closing");
            if is_fly {
                player.mover_pitch = 0.0;
            }
            approach.stop();
            return;
        }
    }
    let bearing = match (toward, delta) {
        (Toward::Sky(facing) | Toward::Face(facing), _) => facing,
        (_, Some(d)) => follow::bearing_to(Vec3::new(d.x, 0.0, d.z)),
        (_, None) => player.face_yaw,
    };
    let remaining = follow::wrap_pi(bearing - player.face_yaw);
    let turning = remaining.abs() > follow::TURN_DEADZONE;
    if turning {
        let rate = *goal.turn_rate.get_or_insert_with(|| turn_rate(remaining));
        player.face_yaw = follow::steer(player.face_yaw, bearing, rate, time.delta_secs());
    } else if let Toward::Face(_) = toward {
        // `0x6108c3`: the facing walk ends once lined up, never holding forward.
        approach.goal = None;
        return;
    } else {
        goal.aligned = true;
    }
    if let Toward::Face(_) = toward {
        return;
    }
    if let (Some(d2), Some(delta)) = (d2, delta) {
        let arrive = arrive_distance(toward, goal.stop, speed);
        if d2 <= arrive * arrive {
            info!("approach: arrived at {:.2} yd", d2.sqrt());
            // The canceller faces the armed guid (`0x60fbe8`): the object, and none for the ground.
            // Deviation: the melee arm names the player's own guid (`0x60fe5f`), so the reference
            // turns to face itself, a fixed heading; here the melee walk does not turn.
            if let Toward::Object { verb, guid } = toward {
                if delta.x * delta.x + delta.z * delta.z > f32::EPSILON {
                    player.face_yaw = bearing;
                }
                approach.arrived = Some((verb, guid));
            }
            if is_fly {
                player.mover_pitch = 0.0;
            }
            approach.goal = None;
            return;
        }
    }
    // Rooted, the reference lets go of forward (`0x610b4a`), which also spares the stuck test.
    let hold = !player.modes.rooted;
    if !turning && goal.held && player.pos.distance_squared(goal.last_pos) < STUCK * STUCK {
        info!("approach: stuck");
        if is_fly {
            player.mover_pitch = 0.0;
        }
        approach.stop();
        return;
    }
    if delta.is_some_and(follow::vertically_degenerate) {
        info!("approach: the target is straight overhead");
        approach.stop();
        return;
    }
    goal.last_pos = player.pos;
    goal.held = hold;
    player.auto_forward = hold;
}

fn on_cvar(ev: On<crate::cvars::CvarChanged>, mut approach: ResMut<Approach>) {
    if ev.is("AutoInteract") {
        approach.enabled = ev.flag();
    }
}

pub(super) fn plugin(app: &mut App) {
    app.init_resource::<Approach>().add_observer(on_cvar);
}

/// The CVar rows this feature owns ([`crate::cvars::RegisterCvars`]), each with the
/// reference's register site and its default's standing ([`crate::cvars::Registered`]).
pub const CVARS: &[crate::cvars::Registered] = {
    use crate::cvars::same;
    &[
        // `AutoInteract` (`0x603390`, record `[0xc4d9a4]`), Click-to-Move (`UIOptionsFrame.lua:7`):
        // "1" on koKR alone (`0x603368`). The knob is [`crate::player::Approach`].
        same("AutoInteract", "0"),
    ]
};

#[cfg(test)]
#[path = "approach_tests.rs"]
mod tests;
