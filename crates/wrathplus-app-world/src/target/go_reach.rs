//! GameObject surface-reach geometry from `GameObjectDisplayInfo.dbc` `GeoBox` bounds.
//!
//! Large GameObjects (for example the Irradiated Power Crystal in Silverline Lake, `scale = 3.74`
//! with an underwater origin and ~9.6 yd wall radius) cannot be approached within 5 yd of their
//! origin.
//!
//! Two distinct predicates are provided:
//! - [`go_in_interact_reach`] / [`go_in_range_bounds`]: expanded oriented-box containment matching
//!   AzerothCore's `GameObject::IsAtInteractDistance` / `GameObject::IsInRange` (each scaled local
//!   bound expanded by `radius`), with origin-distance fallback when no `GeoBox` is available.
//! - [`go_nearest_point`] / [`approach_target`]: nearest clamped point on the scaled oriented
//!   `GeoBox`, used for approach steering so walking to a large solid prop stops outside its hull.

use bevy::prelude::*;
use wrathplus_assets::coords::wow_to_bevy;

use crate::app_core::session::ObjectStore;
use crate::go_templates::GameObjectBounds;

/// Local-space `(from, bmin, bmax)` in the GameObject's rotated Bevy frame (in yards, scaled by
/// `OBJECT_FIELD_SCALE_X`), or `None` when the object has no `GeoBox` entry.
fn go_local_box(
    go_tf: &Transform,
    store: Option<&ObjectStore>,
    bounds: Option<&GameObjectBounds>,
    from: Vec3,
) -> Option<(Vec3, Vec3, Vec3)> {
    let display_id = store
        .and_then(|s| s.0.gameobject_displayid())
        .and_then(|id| u32::try_from(id).ok())?;
    let (min_wow, max_wow) = bounds.and_then(|b| b.get(display_id))?;
    let scale = store
        .and_then(|s| s.0.object_scale_x())
        .filter(|s| s.is_finite() && *s > 0.0)
        .or_else(|| {
            let s = go_tf.scale.x.abs();
            (s.is_finite() && s > 0.0).then_some(s)
        })
        .unwrap_or(1.0);
    // `wow_to_bevy` maps `(wx, wy, wz) -> (-wy, wz, -wx)` so X and Z invert sign; take componentwise
    // min/max after conversion so the AABB stays ordered in Bevy local space.
    let c1 = wow_to_bevy(min_wow) * scale;
    let c2 = wow_to_bevy(max_wow) * scale;
    let bmin = c1.min(c2);
    let bmax = c1.max(c2);
    let local_from = go_tf.rotation.inverse() * (from - go_tf.translation);
    Some((local_from, bmin, bmax))
}

fn in_expanded_box(local_from: Vec3, bmin: Vec3, bmax: Vec3, radius: f32) -> bool {
    radius.is_finite()
        && radius >= 0.0
        && local_from.x >= bmin.x - radius
        && local_from.x <= bmax.x + radius
        && local_from.y >= bmin.y - radius
        && local_from.y <= bmax.y + radius
        && local_from.z >= bmin.z - radius
        && local_from.z <= bmax.z + radius
}

fn strictly_inside_expanded_box(local_from: Vec3, bmin: Vec3, bmax: Vec3, radius: f32) -> bool {
    radius.is_finite()
        && radius > 0.0
        && local_from.x > bmin.x - radius
        && local_from.x < bmax.x + radius
        && local_from.y > bmin.y - radius
        && local_from.y < bmax.y + radius
        && local_from.z > bmin.z - radius
        && local_from.z < bmax.z + radius
}

/// Whether `from` is within `max_radius_sq` of the GameObject: expanded oriented-box containment
/// (`[bmin - r, bmax + r]`) when `GeoBox` bounds exist, falling back to origin distance otherwise.
pub(crate) fn go_in_interact_reach(
    go_tf: &Transform,
    store: Option<&ObjectStore>,
    bounds: Option<&GameObjectBounds>,
    from: Vec3,
    max_radius_sq: f32,
) -> bool {
    if let Some((local_from, bmin, bmax)) = go_local_box(go_tf, store, bounds, from) {
        in_expanded_box(local_from, bmin, bmax, max_radius_sq.sqrt())
    } else {
        from.distance_squared(go_tf.translation) <= max_radius_sq
    }
}

/// Whether `from` satisfies `(min, max)` spell range bounds against the GameObject's scaled,
/// oriented `GeoBox` (expanded-box containment for `max`, excluding strictly inside `min`), or
/// `None` when the GameObject has no `GeoBox` so the caller uses its origin-distance evaluator.
pub(crate) fn go_in_range_bounds(
    go_tf: &Transform,
    store: Option<&ObjectStore>,
    bounds: Option<&GameObjectBounds>,
    from: Vec3,
    (min, max): (f32, f32),
) -> Option<bool> {
    let (local_from, bmin, bmax) = go_local_box(go_tf, store, bounds, from)?;
    if !min.is_finite() || !max.is_finite() || !local_from.is_finite() {
        return Some(false);
    }
    let within_max = in_expanded_box(local_from, bmin, bmax, max);
    let outside_min = min <= 0.0 || !strictly_inside_expanded_box(local_from, bmin, bmax, min);
    Some(within_max && outside_min)
}

/// Nearest point in Bevy world space on a GameObject's scaled, oriented `GeoBox` to `from`, or the
/// object's origin (`go_tf.translation`) when no `GeoBox` applies. Used for approach steering.
pub(crate) fn go_nearest_point(
    go_tf: &Transform,
    store: Option<&ObjectStore>,
    bounds: Option<&GameObjectBounds>,
    from: Vec3,
) -> Vec3 {
    let Some((local_from, bmin, bmax)) = go_local_box(go_tf, store, bounds, from) else {
        return go_tf.translation;
    };
    let clamped = local_from.clamp(bmin, bmax);
    go_tf.translation + go_tf.rotation * clamped
}

/// Steering target for an object approach: a GameObject uses its nearest `GeoBox` point so large
/// solid props stop at their surface rather than their interior origin.
pub(crate) fn approach_target(
    tf: &Transform,
    store: Option<&ObjectStore>,
    kind: Option<&crate::net::NetEntity>,
    bounds: Option<&GameObjectBounds>,
    from: Vec3,
) -> Vec3 {
    if kind.is_some_and(|k| k.kind == wrathplus_protocol::EntityKind::GameObject) {
        go_nearest_point(tf, store, bounds, from)
    } else {
        tf.translation
    }
}

#[cfg(test)]
#[path = "go_reach_tests.rs"]
mod tests;
