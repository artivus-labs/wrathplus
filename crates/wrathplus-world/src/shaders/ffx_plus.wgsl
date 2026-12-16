// Plus world-only postprocess. Stock FFX shader remains untouched.
#import bevy_core_pipeline::fullscreen_vertex_shader::FullscreenVertexOutput

@group(0) @binding(0) var in_tex: texture_2d<f32>;
@group(0) @binding(1) var in_samp: sampler;
// Combine-pass bindings, unbound in the downsample and blur passes.
@group(0) @binding(2) var blur_tex: texture_2d<f32>;
struct FfxCombine {
    // x = zone glow weight `w` (both combines), y = FFXDeath gate (1 while a ghost, no ramp),
    // z = haze mix, w = deband dither on.
    lane: vec4<f32>,
    // xy = the GlowWave phases `(t mod 3174)/3174` and `(t mod 2805)/2805`, t in ms; zw unused.
    wave: vec4<f32>,
}
@group(0) @binding(3) var<uniform> ffx: FfxCombine;
// The 128×128 wave LUT and its repeat sampler: bound on every combine, sampled only underwater.
@group(0) @binding(4) var wave_tex: texture_2d<f32>;
@group(0) @binding(5) var wave_samp: sampler;



// Plus filters operate in linear light, never on UI or booth targets.
// Clamp gamma input to [0, 1] like stock 8-bit saturation so stacked additive spell bursts in the
// Rgba16Float target do not explode through pow(c, 2.4) into solid blown-out bloom discs.
fn decode_sample(uv: vec2<f32>) -> vec4<f32> {
    let c = textureSample(in_tex, in_samp, uv);
    return vec4<f32>(srgb_to_linear(clamp(c.rgb, vec3<f32>(0.0), vec3<f32>(1.0))), c.a);
}

@fragment
fn fs_downsample(in: FullscreenVertexOutput) -> @location(0) vec4<f32> {
    let texel = 1.0 / vec2<f32>(textureDimensions(in_tex));
    return (decode_sample(in.uv + vec2<f32>(-1.5, -1.5) * texel)
        + decode_sample(in.uv + vec2<f32>(0.5, -1.5) * texel)
        + decode_sample(in.uv + vec2<f32>(0.5, 0.5) * texel)
        + decode_sample(in.uv + vec2<f32>(-1.5, 0.5) * texel)) * 0.25;
}

// Separable 9-tap Gaussian via 5 bilinear taps for a wide, smooth optical bloom halo.
fn gauss9(uv: vec2<f32>, axis: vec2<f32>) -> vec4<f32> {
    let texel = axis / vec2<f32>(textureDimensions(in_tex));
    return textureSample(in_tex, in_samp, uv) * 0.22702703
        + (textureSample(in_tex, in_samp, uv - 1.3846154 * texel)
            + textureSample(in_tex, in_samp, uv + 1.3846154 * texel)) * 0.31621622
        + (textureSample(in_tex, in_samp, uv - 3.2307692 * texel)
            + textureSample(in_tex, in_samp, uv + 3.2307692 * texel)) * 0.07027027;
}

@fragment
fn fs_gauss_h(in: FullscreenVertexOutput) -> @location(0) vec4<f32> {
    return gauss9(in.uv, vec2<f32>(1.0, 0.0));
}

@fragment
fn fs_gauss_v(in: FullscreenVertexOutput) -> @location(0) vec4<f32> {
    return gauss9(in.uv, vec2<f32>(0.0, 1.0));
}

fn srgb_to_linear(c: vec3<f32>) -> vec3<f32> {
    let lo = c / 12.92;
    let hi = pow((c + vec3<f32>(0.055)) / 1.055, vec3<f32>(2.4));
    return select(hi, lo, c <= vec3<f32>(0.04045));
}

// Deviation, opt-in (`WOW_DITHER=1`): a dither against banding, which the reference's 8-bit
// framebuffer lacks. The hash is Bevy's `screen_space_dither`, copied here because Bevy applies
// it only in the tonemapping pass that `Tonemapping::None` skips.
fn screen_space_dither(frag_coord: vec2<f32>) -> vec3<f32> {
    var dither = vec3<f32>(dot(vec2<f32>(171.0, 231.0), frag_coord)).xxx;
    dither = fract(dither.rgb / vec3<f32>(103.0, 71.0, 97.0));
    return (dither - vec3<f32>(0.5)) / 255.0;
}

// The combine's exit: dither in gamma space, where the present-encode rounds, then the frame's
// one decode, which the sRGB present-encode reverses byte-exactly; none under `GAMMA_OUT`.
fn combine_out(outg: vec3<f32>, alpha: f32, frag_coord: vec2<f32>) -> vec4<f32> {
    let dithered = clamp(
        outg + screen_space_dither(frag_coord) * step(0.5, ffx.lane.w),
        vec3<f32>(0.0),
        vec3<f32>(1.0),
    );
#ifdef GAMMA_OUT
    // The UI camera's ground pass stores premultiplied bytes like `ui_quad.wgsl`; the lane decodes.
    return vec4<f32>(dithered * alpha, alpha);
#else
    return vec4<f32>(srgb_to_linear(dithered), alpha);
#endif
}

fn linear_to_srgb(c: vec3<f32>) -> vec3<f32> {
    return select(1.055 * pow(max(c, vec3<f32>(0.0)), vec3<f32>(1.0 / 2.4)) - 0.055,
        c * 12.92, c <= vec3<f32>(0.0031308));
}

// Neutral highlight-preserving filmic curve tuned for WoW's authored LDR [0, 1] art plus bloom:
// keeps shadows and daylight midtones faithful and crisp while rolling off bright highlights smoothly.
fn filmic(c: vec3<f32>) -> vec3<f32> {
    let x = max(c, vec3<f32>(0.0));
    let start = 0.78;
    let peak = max(x.r, max(x.g, x.b));
    if (peak <= start) {
        return x;
    }
    let span = 1.0 - start;
    let d = peak - start;
    let mapped_peak = start + span * (d / (d + span));
    var out = x * (mapped_peak / max(peak, 0.0001));
    // Subtle natural desaturation only in the hottest bloomed highlight cores.
    let hot = clamp((peak - 0.90) / 0.80, 0.0, 0.35);
    out = mix(out, vec3<f32>(mapped_peak), hot);
    return clamp(out, vec3<f32>(0.0), vec3<f32>(1.0));
}

fn combine_body(uv: vec2<f32>, frag_coord: vec2<f32>) -> vec4<f32> {
    let scene = textureSample(in_tex, in_samp, uv);
    let source = srgb_to_linear(clamp(scene.rgb, vec3<f32>(0.0), vec3<f32>(1.0)));
    let blur = max(textureSample(blur_tex, in_samp, uv).rgb, vec3<f32>(0.0));
    var colour = mix(source, blur, ffx.lane.z);
#ifdef PLUS_BLOOM
    // Selective highlight bloom: leaves normal daylight terrain/characters sharp while giving
    // bright emissives, lanterns, spells, crystals, and sunlit sky a soft hue-preserving halo.
    let brightness = max(blur.r, max(blur.g, blur.b));
    let knee = clamp(brightness - 0.68 + 0.22, 0.0, 0.44);
    let soft = knee * knee / 0.88;
    let contribution = max(brightness - 0.68, soft) / max(brightness, 0.0001);
    colour += blur * contribution * (0.18 + 0.14 * clamp(ffx.lane.x, 0.0, 1.0));
#endif
#ifdef PLUS_TONE_MAPPING
    colour = filmic(colour);
#endif
#ifdef PLUS_COLOUR_GRADING
    // Painterly fantasy grade: gentle selective vibrance, subtle cool shadow / warm sun split-tone,
    // and light micro-contrast with neutral overall brightness (no dimming).
    let luma = dot(colour, vec3<f32>(0.2126, 0.7152, 0.0722));
    let max_c = max(colour.r, max(colour.g, colour.b));
    let min_c = min(colour.r, min(colour.g, colour.b));
    let sat = (max_c - min_c) / max(max_c, 0.001);
    let vibrance = 1.0 + 0.10 * (1.0 - clamp(sat, 0.0, 1.0));
    colour = max(mix(vec3<f32>(luma), colour, vibrance), vec3<f32>(0.0));
    let split = mix(
        vec3<f32>(0.97, 0.99, 1.03),
        vec3<f32>(1.03, 1.01, 0.97),
        smoothstep(0.05, 0.75, clamp(luma, 0.0, 1.0)),
    );
    colour *= split;
    let c01 = clamp(colour, vec3<f32>(0.0), vec3<f32>(1.0));
    colour = mix(colour, c01 * c01 * (3.0 - 2.0 * c01), 0.08);
#endif
    var gamma = linear_to_srgb(max(colour, vec3<f32>(0.0)));
    if (ffx.lane.y > 0.0) {
        // Preserve the player's death-state identity after the world-only Plus look.
        let luma = clamp(dot(gamma, vec3<f32>(0.299, 0.587, 0.144)), 0.0, 1.0);
        gamma = vec3<f32>(luma) + vec3<f32>(83.0, 147.0, 168.0) / 255.0 * clamp(4.0 * luma * (1.0 - luma), 0.0, 1.0);
    }
    return combine_out(gamma, scene.a, frag_coord);
}

@fragment
fn fs_combine(in: FullscreenVertexOutput) -> @location(0) vec4<f32> {
    return combine_body(in.uv, in.position.xy);
}

// FFXGlowWave, the warp the reference runs instead of FFXGlow while the eye is in any liquid
// (`0x6cc630`, `0x6cb310`): the same combine, both texcoords displaced by a 128×128 sine LUT. The
// reference's per-vertex wave texcoord (`0x7bca80`) is affine in the screen UV, so per fragment
// is exact: uv' = uv · R(10°) · S(W/128, 0.88·H/128) · T(p1, p2), fixed to screen pixels.
const WAVE_ROT_RAD: f32 = 0.174532925; // 10°, the reference's rotation row
const WAVE_LUT_EDGE: f32 = 128.0; // the LUT is 128×128 texels ([0xce89a0])
const WAVE_V_SCALE: f32 = 0.88; // [0xce89c0]: the v axis only; u's scale is 1.0
const WAVE_AMPLITUDE_PX: f32 = 3.0; // full-res pixels, both samples

// The warp's screen-UV offset in UV units; `screen` is the full-res scene size in pixels.
fn wave_offset(uv: vec2<f32>, screen: vec2<f32>) -> vec2<f32> {
    let c = cos(WAVE_ROT_RAD);
    let s = sin(WAVE_ROT_RAD);
    let scale = vec2<f32>(screen.x, WAVE_V_SCALE * screen.y) / WAVE_LUT_EDGE;
    let tex = vec2<f32>(c * uv.x - s * uv.y, s * uv.x + c * uv.y) * scale + ffx.wave.xy;
    // Sampled, not evaluated: the reference's sine is a filtered LUT. The sampler must repeat,
    // as the texcoord spans about 10 cycles; the unbias matches the shipped ps_2_0 shader.
    let d = (textureSample(wave_tex, wave_samp, tex).rg - vec2<f32>(0.5)) * 2.0;
    return d * WAVE_AMPLITUDE_PX / screen;
}

@fragment
fn fs_combine_wave(in: FullscreenVertexOutput) -> @location(0) vec4<f32> {
    let screen = vec2<f32>(textureDimensions(in_tex));
    return combine_body(in.uv + wave_offset(in.uv, screen), in.position.xy);
}
