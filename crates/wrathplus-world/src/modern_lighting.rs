//! Renderer policy, deliberately independent of the app's Experience registry.
//! The plain renderer defaults to Classic; the app publishes resolved typed features each frame.

use bevy::prelude::*;
use bevy::render::extract_resource::ExtractResource;

#[derive(Resource, Clone, Copy, Debug, Default, PartialEq, Eq, ExtractResource)]
pub struct ModernLighting {
    pub shadows: bool,
    pub fog: bool,
    pub bloom: bool,
    pub tone_mapping: bool,
    pub colour_grading: bool,
}

impl ModernLighting {
    pub fn post_process(self) -> bool {
        self.bloom || self.tone_mapping || self.colour_grading
    }
}

/// Occupies only previously zero spare lanes. Classic is a byte-identical no-op.
/// Also packs the shadow opt-in into row 12.w; all disabled lanes stay untouched.
/// Height is relative to the eye, avoiding a sea-level assumption on elevated continents.
pub(crate) fn pack_fog(rows: &mut [[f32; 4]; 21], policy: ModernLighting, eye_y: f32) {
    if policy.shadows {
        rows[12][3] = 1.0;
    }
    if policy.fog {
        rows[5][2] = 1.0;
        rows[19][2] = eye_y - 12.0;
        rows[19][3] = 0.008;
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn classic_does_not_touch_a_single_light_byte() {
        let mut rows = [[3.0; 4]; 21];
        let before = rows;
        pack_fog(&mut rows, ModernLighting::default(), 100.0);
        assert_eq!(rows, before);
        assert!(!ModernLighting::default().post_process());
    }

    #[test]
    fn shadows_touch_only_row_12_w_and_do_not_enable_postprocess() {
        let mut rows = [[3.0; 4]; 21];
        let mut expected = rows;
        expected[12][3] = 1.0;
        let policy = ModernLighting {
            shadows: true,
            ..default()
        };
        pack_fog(&mut rows, policy, 100.0);
        assert_eq!(rows, expected);
        assert!(!policy.post_process());
        // The world pack starts from zero each frame, so disabling clears the lane.
        let mut fresh = [[0.0; 4]; 21];
        pack_fog(&mut fresh, ModernLighting::default(), 100.0);
        assert_eq!(fresh[12][3], 0.0);
    }

    #[test]
    fn fog_uses_only_spare_lanes_and_not_postprocess_switches() {
        let mut rows = [[0.0; 4]; 21];
        pack_fog(
            &mut rows,
            ModernLighting {
                fog: true,
                ..default()
            },
            100.0,
        );
        assert_eq!(rows[5], [0.0, 0.0, 1.0, 0.0]);
        assert_eq!(rows[19], [0.0, 0.0, 88.0, 0.008]);
        rows[5][2] = 0.0;
        rows[19][2] = 0.0;
        rows[19][3] = 0.0;
        assert_eq!(rows, [[0.0; 4]; 21]);
    }

    fn smoothstep(edge0: f32, edge1: f32, x: f32) -> f32 {
        let t = ((x - edge0) / (edge1 - edge0)).clamp(0.0, 1.0);
        t * t * (3.0 - 2.0 * t)
    }

    /// Reference implementation of the unified Plus scene-fog law shared by all five shaders.
    fn plus_fog_factor(
        distance: f32,
        fog_start: f32,
        fog_end: f32,
        midpoint_y: f32,
        eye_y: f32,
    ) -> f32 {
        let mut rows = [[0.0; 4]; 21];
        pack_fog(
            &mut rows,
            ModernLighting {
                fog: true,
                ..default()
            },
            eye_y,
        );
        let denom = (fog_end - fog_start).max(0.001);
        let density = (-rows[19][3] * (midpoint_y - rows[19][2]))
            .clamp(-0.45, 0.45)
            .exp();
        let t = ((distance - fog_start) / denom).clamp(0.0, 1.0);
        let horizon_fade = 1.0 - smoothstep(0.70, 1.0, t);
        ((-t * 1.65 * density).exp() * horizon_fade).clamp(0.0, 1.0)
    }

    #[test]
    fn plus_fog_factor_converges_to_horizon_and_is_monotonic() {
        let (start, end, eye_y) = (60.0, 400.0, 100.0);
        for midpoint_y in [-200.0, 40.0, 88.0, 100.0, 260.0] {
            assert_eq!(
                plus_fog_factor(0.0, start, end, midpoint_y, eye_y),
                1.0,
                "foreground before fog_start stays completely clear"
            );
            assert_eq!(
                plus_fog_factor(start, start, end, midpoint_y, eye_y),
                1.0,
                "continuous at fog_start"
            );
            let mut prev = 1.0_f32;
            for step in 1..=40 {
                let d = start + (end - start) * (step as f32 / 40.0);
                let f = plus_fog_factor(d, start, end, midpoint_y, eye_y);
                assert!(
                    f < prev,
                    "fog factor must strictly decrease across the span (y={midpoint_y}, d={d})"
                );
                prev = f;
            }
            assert_eq!(
                plus_fog_factor(end, start, end, midpoint_y, eye_y),
                0.0,
                "must reach exact horizon colour at fog_end (y={midpoint_y})"
            );
            assert_eq!(
                plus_fog_factor(end + 250.0, start, end, midpoint_y, eye_y),
                0.0,
                "must stay at exact horizon colour past fog_end (y={midpoint_y})"
            );
        }
        // Low valleys carry gentler extra mist than high peaks, without washing out mid-distance.
        let valley = plus_fog_factor(230.0, start, end, 30.0, eye_y);
        let level = plus_fog_factor(230.0, start, end, 100.0, eye_y);
        let ridge = plus_fog_factor(230.0, start, end, 220.0, eye_y);
        assert!(valley < level && level < ridge);
        assert!(valley > 0.25, "valley mist stays readable, got {valley}");
    }

    #[test]
    fn all_five_scene_fog_shaders_share_one_plus_fog_law() {
        let root = std::path::Path::new(env!("CARGO_MANIFEST_DIR"))
            .parent()
            .unwrap();
        let shaders = [
            "wrathplus-assets/src/shaders/terrain.wgsl",
            "wrathplus-assets/src/shaders/wow_model.wgsl",
            "wrathplus-assets/src/shaders/liquid.wgsl",
            "wrathplus-world/src/shaders/static_gx.wgsl",
            "wrathplus-world/src/shaders/wow_effect.wgsl",
        ];
        for rel in shaders {
            let src = std::fs::read_to_string(root.join(rel))
                .unwrap_or_else(|e| panic!("read {rel}: {e}"));
            assert!(
                src.contains("clamp(-wow_light.wmo_fog_params.w * (midpoint_y - wow_light.wmo_fog_params.z), -0.45, 0.45)"),
                "{rel} must use bounded Plus height density clamp [-0.45, 0.45]"
            );
            assert!(
                src.contains("let horizon_fade = 1.0 - smoothstep(0.70, 1.0, t);"),
                "{rel} must use the unified horizon convergence fade"
            );
            assert!(
                src.contains("factor = clamp(exp(-t * 1.65 * density) * horizon_fade, 0.0, 1.0);"),
                "{rel} must use the unified Plus optical depth law"
            );
            assert!(
                !src.contains("-4.0, 4.0") && !src.contains("* 3.0 / denom"),
                "{rel} must not retain the legacy uncalibrated height-fog law"
            );
        }
        // Effect shader keeps per-blend fog colours and separate forced rain fog intact.
        let effect =
            std::fs::read_to_string(root.join("wrathplus-world/src/shaders/wow_effect.wgsl"))
                .unwrap();
        assert!(effect.contains("if (wow_params.fog.y > 0.5)"));
        assert!(effect.contains("RAIN_FOG_GREY"));
    }
}
