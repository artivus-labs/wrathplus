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

fn smoothstep(edge0: f32, edge1: f32, x: f32) -> f32 {
    let t = ((x - edge0) / (edge1 - edge0)).clamp(0.0, 1.0);
    t * t * (3.0 - 2.0 * t)
}

/// Continuously extends clear outdoor fog toward `farclip` under Plus while fading smoothly to
/// 1.0x across storm (`start_frac <= 0`) and dense/cave/underwater (`end <= 220`) boundaries.
/// Always keeps `end <= farclip` so surfaces converge cleanly into WDL at the far-clip wall.
fn extend_scene_fog(start: f32, end: f32, farclip: f32) -> (f32, f32) {
    if farclip <= end || end <= 0.0 {
        return (start, end);
    }
    let start_frac = start / end;
    let clear_w = smoothstep(0.0, 0.15, start_frac);
    let open_w = smoothstep(220.0, 340.0, end);
    let scale = 1.0 + 0.75 * clear_w * open_w;
    let plus_end = (end * scale).min(farclip);
    (start_frac * plus_end, plus_end)
}

/// Occupies only previously zero spare lanes (plus continuous clear-weather Plus fog extension
/// bounded by `farclip`, propagated through the interior crossfade's scene share). Classic is a
/// byte-identical no-op.
/// Also packs the shadow opt-in into row 12.w; all disabled lanes stay untouched.
/// Height is relative to the eye, avoiding a sea-level assumption on elevated continents.
pub(crate) fn pack_fog(
    rows: &mut [[f32; 4]; 21],
    policy: ModernLighting,
    eye_y: f32,
    wmo_fog_weight: f32,
) {
    if policy.shadows {
        rows[12][3] = 1.0;
    }
    if policy.fog {
        let (start, end, farclip) = (rows[5][0], rows[5][1], rows[5][3]);
        let (plus_start, plus_end) = extend_scene_fog(start, end, farclip);
        let d_start = plus_start - start;
        let d_end = plus_end - end;
        rows[5][0] = plus_start;
        rows[5][1] = plus_end;
        // Derive interior fallback/crossfade from the extended scene span while preserving any
        // authored MFOG target: wmo_plus = (1 - k) * plus + k * authored = wmo + (1 - k) * delta.
        let scene_share = 1.0 - wmo_fog_weight.clamp(0.0, 1.0);
        rows[19][0] += d_start * scene_share;
        rows[19][1] += d_end * scene_share;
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
        pack_fog(&mut rows, ModernLighting::default(), 100.0, 0.0);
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
        pack_fog(&mut rows, policy, 100.0, 0.0);
        assert_eq!(rows, expected);
        assert!(!policy.post_process());
        // The world pack starts from zero each frame, so disabling clears the lane.
        let mut fresh = [[0.0; 4]; 21];
        pack_fog(&mut fresh, ModernLighting::default(), 100.0, 0.0);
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
            0.0,
        );
        assert_eq!(rows[5], [0.0, 0.0, 1.0, 0.0]);
        assert_eq!(rows[19], [0.0, 0.0, 88.0, 0.008]);
        rows[5][2] = 0.0;
        rows[19][2] = 0.0;
        rows[19][3] = 0.0;
        assert_eq!(rows, [[0.0; 4]; 21]);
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
            0.0,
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

    #[test]
    fn plus_fog_extends_continuously_across_weather_and_dense_thresholds() {
        let plus = ModernLighting {
            fog: true,
            ..default()
        };
        let farclip = 1277.0;

        // Endpoints: clear 125..500 -> 218.75..875, capped 200..900 -> 1277, storm/dense untouched.
        let mut clear = [[0.0; 4]; 21];
        clear[5] = [125.0, 500.0, 0.0, farclip];
        clear[19] = [125.0, 500.0, 0.0, 0.0];
        pack_fog(&mut clear, plus, 100.0, 0.0);
        assert!((clear[5][1] - 875.0).abs() < 1e-3);
        assert!((clear[5][0] - 218.75).abs() < 1e-3);
        assert!(clear[5][1] <= farclip);

        let mut capped = [[0.0; 4]; 21];
        capped[5] = [200.0, 900.0, 0.0, farclip];
        pack_fog(&mut capped, plus, 100.0, 0.0);
        assert!((capped[5][1] - farclip).abs() < 1e-3);

        // Sweep Elwynn clear (frac 0.25, end 500) -> storm (frac -0.5, end 278) across start=0
        // (at storm=1/3): packed end must change continuously with zero jump.
        let mut prev_end: Option<f32> = None;
        for step in 0..=200 {
            let s = step as f32 / 200.0;
            let end = 500.0 + (278.0 - 500.0) * s;
            let frac = 0.25 + (-0.5 - 0.25) * s;
            let start = frac * end;
            let mut rows = [[0.0; 4]; 21];
            rows[5] = [start, end, 0.0, farclip];
            pack_fog(&mut rows, plus, 100.0, 0.0);
            let packed_end = rows[5][1];
            assert!(packed_end <= farclip);
            if let Some(prev) = prev_end {
                assert!(
                    (packed_end - prev).abs() < 15.0,
                    "abrupt jump during weather blend at s={s:.3}: {prev:.2} -> {packed_end:.2}"
                );
            }
            if s == 1.0 {
                assert!((packed_end - 278.0).abs() < 1e-3);
                assert!((rows[5][0] - (-139.0)).abs() < 1e-3);
            }
            prev_end = Some(packed_end);
        }

        // Sweep dense -> open fog end across [100, 600] at positive start_frac = 0.25: continuous,
        // untouched below 220 yd, full 1.75x above 340 yd, zero jump across the boundary.
        let mut prev_end: Option<f32> = None;
        for step in 0..=200 {
            let end = 100.0 + 500.0 * (step as f32 / 200.0);
            let start = 0.25 * end;
            let mut rows = [[0.0; 4]; 21];
            rows[5] = [start, end, 0.0, farclip];
            pack_fog(&mut rows, plus, 100.0, 0.0);
            let packed_end = rows[5][1];
            if end <= 220.0 {
                assert!((packed_end - end).abs() < 1e-3, "dense fog {end} untouched");
            }
            if let Some(prev) = prev_end {
                assert!(
                    packed_end >= prev - 1e-4 && (packed_end - prev) < 15.0,
                    "abrupt jump at end={end:.1}: {prev:.2} -> {packed_end:.2}"
                );
            }
            prev_end = Some(packed_end);
        }
    }

    #[test]
    fn plus_fog_propagates_to_interior_fallback_and_crossfade_while_preserving_authored_mfog() {
        let plus = ModernLighting {
            fog: true,
            ..default()
        };
        let (scene_start, scene_end, farclip) = (125.0, 500.0, 1277.0);
        let (ext_start, ext_end) = (218.75, 875.0);
        let (mfog_start, mfog_end) = (20.0, 120.0);

        // 1) No authored interior target (wmo_fog_weight = 0): row 19 matches extended scene span.
        let mut fallback = [[0.0; 4]; 21];
        fallback[5] = [scene_start, scene_end, 0.0, farclip];
        fallback[19] = [scene_start, scene_end, 0.0, 0.0];
        pack_fog(&mut fallback, plus, 100.0, 0.0);
        assert!((fallback[19][0] - fallback[5][0]).abs() < 1e-3);
        assert!((fallback[19][1] - fallback[5][1]).abs() < 1e-3);
        assert!((fallback[19][1] - ext_end).abs() < 1e-3);

        // 2) Partial crossfade (k = 0.4) toward authored MFOG: matches blend from extended scene.
        let k = 0.4_f32;
        let mut ramp = [[0.0; 4]; 21];
        ramp[5] = [scene_start, scene_end, 0.0, farclip];
        ramp[19] = [
            scene_start + (mfog_start - scene_start) * k,
            scene_end + (mfog_end - scene_end) * k,
            0.0,
            0.0,
        ];
        pack_fog(&mut ramp, plus, 100.0, k);
        let want_start = ext_start + (mfog_start - ext_start) * k;
        let want_end = ext_end + (mfog_end - ext_end) * k;
        assert!((ramp[19][0] - want_start).abs() < 1e-3);
        assert!((ramp[19][1] - want_end).abs() < 1e-3);

        // 3) Fully inside authored MFOG (k = 1.0): authored interior span is preserved verbatim.
        let mut interior = [[0.0; 4]; 21];
        interior[5] = [scene_start, scene_end, 0.0, farclip];
        interior[19] = [mfog_start, mfog_end, 0.0, 0.0];
        pack_fog(&mut interior, plus, 100.0, 1.0);
        assert!((interior[19][0] - mfog_start).abs() < 1e-3);
        assert!((interior[19][1] - mfog_end).abs() < 1e-3);
        assert!((interior[5][1] - ext_end).abs() < 1e-3);
    }
}
