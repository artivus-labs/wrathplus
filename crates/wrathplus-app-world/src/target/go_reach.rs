//! GameObject surface-reach geometry from `GameObjectDisplayInfo.dbc` `GeoBox` bounds.
//!
//! Large GameObjects (for example the Irradiated Power Crystal in Silverline Lake, `scale = 3.74`
//! with an underwater origin and ~9.6 yd wall radius) cannot be approached within 5 yd of their
//! origin. Measuring interact and spell-targeting distance to the nearest point on the GameObject's
//! scaled, oriented `GeoBox` matches 3.3.5a/AzerothCore reach checks while falling back to the
//! object's origin whenever no `GeoBox` is available.

use bevy::prelude::*;
use wrathplus_assets::coords::wow_to_bevy;

use crate::app_core::session::ObjectStore;
use crate::go_templates::GameObjectBounds;

/// Nearest point in Bevy world space on a GameObject's scaled, oriented `GeoBox` to `from`, or the
/// object's origin (`go_tf.translation`) when no `GeoBox` applies.
pub(crate) fn go_nearest_point(
    go_tf: &Transform,
    store: Option<&ObjectStore>,
    bounds: Option<&GameObjectBounds>,
    from: Vec3,
) -> Vec3 {
    let Some(display_id) = store
        .and_then(|s| s.0.gameobject_displayid())
        .and_then(|id| u32::try_from(id).ok())
    else {
        return go_tf.translation;
    };
    let Some((min_wow, max_wow)) = bounds.and_then(|b| b.get(display_id)) else {
        return go_tf.translation;
    };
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
    let clamped = local_from.clamp(bmin, bmax);
    go_tf.translation + go_tf.rotation * clamped
}

/// Squared distance in yards from `from` to the nearest point on a GameObject's scaled, oriented
/// `GeoBox` (or to its origin when no `GeoBox` applies).
pub(crate) fn go_dist_sq(
    go_tf: &Transform,
    store: Option<&ObjectStore>,
    bounds: Option<&GameObjectBounds>,
    from: Vec3,
) -> f32 {
    from.distance_squared(go_nearest_point(go_tf, store, bounds, from))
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
