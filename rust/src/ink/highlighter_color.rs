//! Luminance-aware OKLCH highlighter color and compositing engine (`INK-06`, `NAV-08`).
//!
//! Faithful Rust port of `src/annotations/highlighter-color.ts`:
//! calibrates highlighter pigment and effective compositing alpha in OKLCH so
//! pale, pastel, and vivid colors retain their exact perceptual hue across light
//! paper (`Normal`, `Sepia`, `Cream`) and dark/OLED paper (`SoftDark`, `OledDark`),
//! while keeping underlying PDF text readable.

use gpui::Rgba;

use super::settings::HighlighterBlendMode;

/// Calibrated RGBA paint parameters for a highlighter stroke.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct HighlighterPaintSpec {
    /// Calibrated pigment RGB in `[0..=255]`.
    pub r: u8,
    pub g: u8,
    pub b: u8,
    /// Effective compositing opacity in `[0.05..=0.95]`.
    pub alpha: f32,
    /// Expected rendered RGB `[0..=255]` over white or dark OLED paper.
    pub expected_paper_rgb: [u8; 3],
}

impl HighlighterPaintSpec {
    #[inline]
    pub fn to_gpui_rgba(self) -> Rgba {
        Rgba {
            r: f32::from(self.r) / 255.0,
            g: f32::from(self.g) / 255.0,
            b: f32::from(self.b) / 255.0,
            a: self.alpha,
        }
    }
}

#[inline]
fn srgb_to_linear(c: f64) -> f64 {
    let s = c.clamp(0.0, 1.0);
    if s <= 0.04045 {
        s / 12.92
    } else {
        ((s + 0.055) / 1.055).powf(2.4)
    }
}

#[inline]
fn linear_to_srgb(c: f64) -> f64 {
    let l = c.clamp(0.0, 1.0);
    if l <= 0.0031308 {
        12.92 * l
    } else {
        1.055 * l.powf(1.0 / 2.4) - 0.055
    }
}

pub fn relative_luminance(r: u8, g: u8, b: u8) -> f64 {
    let rl = srgb_to_linear(f64::from(r) / 255.0);
    let gl = srgb_to_linear(f64::from(g) / 255.0);
    let bl = srgb_to_linear(f64::from(b) / 255.0);
    0.2126 * rl + 0.7152 * gl + 0.0722 * bl
}

pub fn contrast_ratio(a: [u8; 3], b: [u8; 3]) -> f64 {
    let l1 = relative_luminance(a[0], a[1], a[2]);
    let l2 = relative_luminance(b[0], b[1], b[2]);
    let lighter = l1.max(l2);
    let darker = l1.min(l2);
    (lighter + 0.05) / (darker + 0.05)
}

/// Bjorn Ottosson OKLab / OKLCH forward transform from sRGB `[0..=255]`.
pub fn rgb_to_oklch(r255: u8, g255: u8, b255: u8) -> (f64, f64, f64) {
    let r = srgb_to_linear(f64::from(r255) / 255.0);
    let g = srgb_to_linear(f64::from(g255) / 255.0);
    let b = srgb_to_linear(f64::from(b255) / 255.0);

    let l = 0.4122214708 * r + 0.5363325363 * g + 0.0514459929 * b;
    let m = 0.2119034982 * r + 0.6806995451 * g + 0.1073969566 * b;
    let s = 0.0883024619 * r + 0.2817188376 * g + 0.6299787005 * b;

    let l_ = l.max(0.0).cbrt();
    let m_ = m.max(0.0).cbrt();
    let s_ = s.max(0.0).cbrt();

    let big_l = 0.2104542553 * l_ + 0.7936177850 * m_ - 0.0040720468 * s_;
    let a = 1.9779984951 * l_ - 2.4285922050 * m_ + 0.4505937099 * s_;
    let bk = 0.0259040371 * l_ + 0.7827717662 * m_ - 0.8086757660 * s_;

    let c = a.hypot(bk);
    let mut h = bk.atan2(a);
    if h < 0.0 {
        h += std::f64::consts::TAU;
    }
    (big_l, c, h)
}

fn oklab_to_linear_rgb(l_in: f64, a: f64, bk: f64) -> [f64; 3] {
    let l_ = l_in + 0.3963377774 * a + 0.2158037573 * bk;
    let m_ = l_in - 0.1055613458 * a - 0.0638541728 * bk;
    let s_ = l_in - 0.0894841775 * a - 1.2914855480 * bk;

    let l = l_ * l_ * l_;
    let m = m_ * m_ * m_;
    let s = s_ * s_ * s_;

    [
        4.0767416621 * l - 3.3077115913 * m + 0.2309699292 * s,
        -1.2684380046 * l + 2.6097574011 * m - 0.3413193965 * s,
        -0.0041960863 * l - 0.7034186147 * m + 1.7076147010 * s,
    ]
}

#[inline]
fn in_linear_gamut(rgb: [f64; 3]) -> bool {
    const EPS: f64 = -1e-4;
    const HI: f64 = 1.0 - EPS;
    rgb[0] >= EPS && rgb[0] <= HI && rgb[1] >= EPS && rgb[1] <= HI && rgb[2] >= EPS && rgb[2] <= HI
}

/// Converts OKLCH `(L, C, h)` into gamut-mapped normalized sRGB `[0..1]^3`
/// preserving exact perceptual lightness and hue angle.
pub fn oklch_to_srgb01(l: f64, c: f64, h: f64) -> [f64; 3] {
    let safe_l = l.clamp(0.0, 1.0);
    if safe_l <= 1e-4 {
        return [0.0, 0.0, 0.0];
    }
    if safe_l >= 1.0 - 1e-4 {
        return [1.0, 1.0, 1.0];
    }
    let safe_c = c.max(0.0);
    let (sin_h, cos_h) = h.sin_cos();

    let direct = oklab_to_linear_rgb(safe_l, safe_c * cos_h, safe_c * sin_h);
    if in_linear_gamut(direct) {
        return [
            linear_to_srgb(direct[0]),
            linear_to_srgb(direct[1]),
            linear_to_srgb(direct[2]),
        ];
    }

    let mut lo = 0.0;
    let mut hi = safe_c;
    for _ in 0..16 {
        let mid = (lo + hi) * 0.5;
        let probe = oklab_to_linear_rgb(safe_l, mid * cos_h, mid * sin_h);
        if in_linear_gamut(probe) {
            lo = mid;
        } else {
            hi = mid;
        }
    }
    let final_lin = oklab_to_linear_rgb(safe_l, lo * cos_h, lo * sin_h);
    [
        linear_to_srgb(final_lin[0]),
        linear_to_srgb(final_lin[1]),
        linear_to_srgb(final_lin[2]),
    ]
}

const DARK_BACKDROP_01: [f64; 3] = [20.0 / 255.0, 20.0 / 255.0, 24.0 / 255.0];

#[inline]
fn round_u8(v: f64) -> u8 {
    v.round().clamp(0.0, 255.0) as u8
}

/// Computes luminance-aware, hue-preserving paint parameters for highlighter
/// rendering on light/warm or dark reading tints.
///
/// `color_rgb` is packed `0xRRGGBB`, `user_opacity` is in `[0.05..=0.95]`.
pub fn resolve_highlighter_paint(
    color_rgb: u32,
    user_opacity: f32,
    dark_mode: bool,
    blend_mode: HighlighterBlendMode,
) -> HighlighterPaintSpec {
    let r_in = ((color_rgb >> 16) & 0xFF) as u8;
    let g_in = ((color_rgb >> 8) & 0xFF) as u8;
    let b_in = (color_rgb & 0xFF) as u8;

    let user_alpha = f64::from(if user_opacity.is_finite() {
        user_opacity.clamp(0.05, 0.95)
    } else {
        0.30
    });
    let opacity_norm = ((user_alpha - 0.05) / 0.85).clamp(0.0, 1.0);
    let (l0, c0, h0) = rgb_to_oklch(r_in, g_in, b_in);
    let is_neutral = c0 < 0.015;

    if dark_mode {
        let target_l =
            (0.50 + opacity_norm * 0.14 - if is_neutral { 0.04 } else { 0.0 }).clamp(0.45, 0.64);
        let target_c = if is_neutral {
            c0
        } else {
            let chroma_floor = 0.085 + opacity_norm * 0.045;
            let lifted_c = if c0 < chroma_floor {
                c0 + (chroma_floor - c0) * 0.75
            } else {
                c0
            };
            (lifted_c * (0.98 + 0.18 * opacity_norm)).clamp(0.03, 0.21)
        };
        let target_srgb = oklch_to_srgb01(target_l, target_c, h0);
        let out_r = target_srgb[0].max(DARK_BACKDROP_01[0] + 0.035);
        let out_g = target_srgb[1].max(DARK_BACKDROP_01[1] + 0.035);
        let out_b = target_srgb[2].max(DARK_BACKDROP_01[2] + 0.035);

        if blend_mode == HighlighterBlendMode::SourceOver {
            let eff_alpha = (0.28 + opacity_norm * 0.42).clamp(0.20, 0.72);
            let p_r =
                round_u8(((out_r - DARK_BACKDROP_01[0] * (1.0 - eff_alpha)) / eff_alpha) * 255.0);
            let p_g =
                round_u8(((out_g - DARK_BACKDROP_01[1] * (1.0 - eff_alpha)) / eff_alpha) * 255.0);
            let p_b =
                round_u8(((out_b - DARK_BACKDROP_01[2] * (1.0 - eff_alpha)) / eff_alpha) * 255.0);
            let exp_r = round_u8(
                (DARK_BACKDROP_01[0] * (1.0 - eff_alpha) + (f64::from(p_r) / 255.0) * eff_alpha)
                    * 255.0,
            );
            let exp_g = round_u8(
                (DARK_BACKDROP_01[1] * (1.0 - eff_alpha) + (f64::from(p_g) / 255.0) * eff_alpha)
                    * 255.0,
            );
            let exp_b = round_u8(
                (DARK_BACKDROP_01[2] * (1.0 - eff_alpha) + (f64::from(p_b) / 255.0) * eff_alpha)
                    * 255.0,
            );
            return HighlighterPaintSpec {
                r: p_r,
                g: p_g,
                b: p_b,
                alpha: eff_alpha as f32,
                expected_paper_rgb: [exp_r, exp_g, exp_b],
            };
        }

        // Screen-calibrated over dark backdrop #141418.
        let req_alpha = ((out_r - DARK_BACKDROP_01[0]) / (1.0 - DARK_BACKDROP_01[0]))
            .max((out_g - DARK_BACKDROP_01[1]) / (1.0 - DARK_BACKDROP_01[1]))
            .max((out_b - DARK_BACKDROP_01[2]) / (1.0 - DARK_BACKDROP_01[2]));
        let eff_alpha = user_alpha.max(0.32).max(req_alpha + 0.03).clamp(0.25, 0.92);
        let p_r = round_u8(
            ((out_r - DARK_BACKDROP_01[0]) / (eff_alpha * (1.0 - DARK_BACKDROP_01[0]))) * 255.0,
        );
        let p_g = round_u8(
            ((out_g - DARK_BACKDROP_01[1]) / (eff_alpha * (1.0 - DARK_BACKDROP_01[1]))) * 255.0,
        );
        let p_b = round_u8(
            ((out_b - DARK_BACKDROP_01[2]) / (eff_alpha * (1.0 - DARK_BACKDROP_01[2]))) * 255.0,
        );
        let exp_r = round_u8(
            (DARK_BACKDROP_01[0]
                + eff_alpha * (f64::from(p_r) / 255.0) * (1.0 - DARK_BACKDROP_01[0]))
                * 255.0,
        );
        let exp_g = round_u8(
            (DARK_BACKDROP_01[1]
                + eff_alpha * (f64::from(p_g) / 255.0) * (1.0 - DARK_BACKDROP_01[1]))
                * 255.0,
        );
        let exp_b = round_u8(
            (DARK_BACKDROP_01[2]
                + eff_alpha * (f64::from(p_b) / 255.0) * (1.0 - DARK_BACKDROP_01[2]))
                * 255.0,
        );
        return HighlighterPaintSpec {
            r: p_r,
            g: p_g,
            b: p_b,
            alpha: eff_alpha as f32,
            expected_paper_rgb: [exp_r, exp_g, exp_b],
        };
    }

    // Light/warm paper calibration.
    let white_cap_l = 0.952 - opacity_norm * 0.082;
    let paper_floor_l = 0.72 - opacity_norm * 0.18;
    let raw_blended_l = 1.0 - (0.42 + 0.58 * opacity_norm) * (1.0 - l0);
    let clamped_l = if is_neutral {
        raw_blended_l
            .min(0.928 - opacity_norm * 0.11)
            .clamp(0.56, 0.928)
    } else {
        raw_blended_l.clamp(paper_floor_l, white_cap_l)
    };

    let target_c = if is_neutral {
        c0
    } else {
        let min_visible_c = 0.055 + opacity_norm * 0.045;
        let boosted_c = if c0 < min_visible_c {
            c0 + (min_visible_c - c0) * 0.78
        } else {
            c0
        };
        let strength_scale = 0.92 + 0.24 * opacity_norm;
        (boosted_c * strength_scale).clamp(0.0, 0.28)
    };

    let target_srgb = oklch_to_srgb01(clamped_l, target_c, h0);

    if blend_mode == HighlighterBlendMode::SourceOver {
        let eff_alpha = (0.24 + opacity_norm * 0.44).clamp(0.16, 0.70);
        let min_ch = target_srgb[0].min(target_srgb[1]).min(target_srgb[2]);
        let safe_alpha = eff_alpha.max(1.0 - min_ch + 0.02).clamp(0.16, 0.88);
        let p_r = round_u8((1.0 - (1.0 - target_srgb[0]) / safe_alpha) * 255.0);
        let p_g = round_u8((1.0 - (1.0 - target_srgb[1]) / safe_alpha) * 255.0);
        let p_b = round_u8((1.0 - (1.0 - target_srgb[2]) / safe_alpha) * 255.0);
        return HighlighterPaintSpec {
            r: p_r,
            g: p_g,
            b: p_b,
            alpha: safe_alpha as f32,
            expected_paper_rgb: [
                round_u8(target_srgb[0] * 255.0),
                round_u8(target_srgb[1] * 255.0),
                round_u8(target_srgb[2] * 255.0),
            ],
        };
    }

    // Multiply-calibrated over white paper: T_c = 1 - alpha * (1 - P_c).
    let deficit = (1.0 - target_srgb[0])
        .max(1.0 - target_srgb[1])
        .max(1.0 - target_srgb[2]);
    let eff_alpha = user_alpha.max(0.24).max(deficit + 0.04).clamp(0.22, 0.92);
    let p_r = round_u8((1.0 - (1.0 - target_srgb[0]) / eff_alpha) * 255.0);
    let p_g = round_u8((1.0 - (1.0 - target_srgb[1]) / eff_alpha) * 255.0);
    let p_b = round_u8((1.0 - (1.0 - target_srgb[2]) / eff_alpha) * 255.0);
    let exp_r = round_u8((1.0 - eff_alpha * (1.0 - f64::from(p_r) / 255.0)) * 255.0);
    let exp_g = round_u8((1.0 - eff_alpha * (1.0 - f64::from(p_g) / 255.0)) * 255.0);
    let exp_b = round_u8((1.0 - eff_alpha * (1.0 - f64::from(p_b) / 255.0)) * 255.0);

    HighlighterPaintSpec {
        r: p_r,
        g: p_g,
        b: p_b,
        alpha: eff_alpha as f32,
        expected_paper_rgb: [exp_r, exp_g, exp_b],
    }
}

/// Composites straight-alpha sRGB `fg` at `alpha` over opaque `bg` via `source-over`.
#[inline]
pub fn composite_source_over_rgb(fg: [u8; 3], alpha: f32, bg: [u8; 3]) -> [u8; 3] {
    let a = f64::from(alpha.clamp(0.0, 1.0));
    let inv = 1.0 - a;
    [
        round_u8(f64::from(bg[0]) * inv + f64::from(fg[0]) * a),
        round_u8(f64::from(bg[1]) * inv + f64::from(fg[1]) * a),
        round_u8(f64::from(bg[2]) * inv + f64::from(fg[2]) * a),
    ]
}

#[inline]
fn source_over_text_contrast(fg: [u8; 3], alpha: f64, text_bg: [u8; 3], paper_bg: [u8; 3]) -> f64 {
    let a = alpha as f32;
    let text_out = composite_source_over_rgb(fg, a, text_bg);
    let paper_out = composite_source_over_rgb(fg, a, paper_bg);
    contrast_ratio(text_out, paper_out)
}

/// Finds the largest `alpha` in `[min_alpha..=desired_alpha]` that keeps actual
/// `source-over` composited text-vs-paper contrast `>= target_cr` across all
/// reference `(text, paper)` pairs.
fn bound_alpha_for_contrast(
    fg: [u8; 3],
    desired_alpha: f64,
    min_alpha: f64,
    target_cr: f64,
    pairs: &[([u8; 3], [u8; 3])],
) -> f64 {
    let check = |a: f64| {
        pairs
            .iter()
            .all(|&(text, paper)| source_over_text_contrast(fg, a, text, paper) >= target_cr)
    };
    if check(desired_alpha) {
        return desired_alpha;
    }
    if !check(min_alpha) {
        return min_alpha;
    }
    let mut lo = min_alpha;
    let mut hi = desired_alpha;
    for _ in 0..16 {
        let mid = (lo + hi) * 0.5;
        if check(mid) {
            lo = mid;
        } else {
            hi = mid;
        }
    }
    lo
}

/// Resolves the GPUI `Rgba` used for screen rendering in GPUI's `source-over`
/// path/image pipeline while honoring reading tint darkness and blend preference.
///
/// GPUI 0.3.0 composites primitives with `source-over` (no GPU `multiply` or
/// `screen` blend state). Naive high-opacity `source-over` washes black text
/// toward the highlight color on light paper and washes dark paper toward the
/// highlight on dark tints (`SoftDark` / `OledDark`), dropping text contrast
/// below WCAG AA (`4.5:1`).
///
/// This function optimizes the OKLCH pigment for `source-over` (deeper, higher-
/// chroma pigment on light paper; brighter, higher-chroma pigment on dark paper)
/// and enforces a contrast ceiling against actual tinted paper/text pairs
/// (`Normal`, `Sepia`, `SoftDark`, `OledDark`) so text stays readable (`>= 4.5:1`
/// for built-in swatches across `10%–90%`) while preserving exact perceptual hue
/// and monotonic density scaling.
pub fn resolve_gpui_highlighter_rgba(
    color_rgb: u32,
    user_opacity: f32,
    dark_mode: bool,
    blend_mode: HighlighterBlendMode,
) -> Rgba {
    let r_in = ((color_rgb >> 16) & 0xFF) as u8;
    let g_in = ((color_rgb >> 8) & 0xFF) as u8;
    let b_in = (color_rgb & 0xFF) as u8;

    let user_alpha = f64::from(if user_opacity.is_finite() {
        user_opacity.clamp(0.05, 0.95)
    } else {
        0.30
    });
    let opacity_norm = ((user_alpha - 0.05) / 0.85).clamp(0.0, 1.0);
    let (l0, c0, h0) = rgb_to_oklch(r_in, g_in, b_in);
    let is_neutral = c0 < 0.015;

    // Worst-case reference (text, paper) RGB pairs after `Tint::apply`:
    // - Normal: black [0, 0, 0] on white [255, 255, 255]
    // - Sepia:  [4, 4, 4] on warm sepia [239, 235, 223]
    // - SoftDark: [199, 199, 199] on dark gray [46, 46, 46] (raw CR ≈ 8.03:1)
    // - OledDark: [228, 228, 228] on near-black [14, 14, 14] (raw CR ≈ 15.18:1)
    const LIGHT_PAIRS: [([u8; 3], [u8; 3]); 2] =
        [([0, 0, 0], [255, 255, 255]), ([4, 4, 4], [239, 235, 223])];
    const DARK_PAIRS: [([u8; 3], [u8; 3]); 2] = [
        ([199, 199, 199], [46, 46, 46]),
        ([228, 228, 228], [14, 14, 14]),
    ];

    if dark_mode {
        // On dark paper with light text, a luminous high-chroma OKLCH pigment at
        // moderate alpha keeps light text bright while giving dark paper vivid hue.
        let target_l = if is_neutral {
            (0.66 + opacity_norm * 0.08).clamp(0.62, 0.76)
        } else {
            (0.74 + opacity_norm * 0.08).clamp(0.70, 0.84)
        };
        let target_c = if is_neutral {
            c0
        } else {
            (c0.max(0.12) * (1.28 + 0.30 * opacity_norm)).clamp(0.10, 0.32)
        };
        let srgb = oklch_to_srgb01(target_l, target_c, h0);
        let fg = [
            round_u8(srgb[0] * 255.0),
            round_u8(srgb[1] * 255.0),
            round_u8(srgb[2] * 255.0),
        ];
        let desired_alpha = match blend_mode {
            HighlighterBlendMode::Multiply => (0.19 + opacity_norm * 0.14).clamp(0.17, 0.34),
            HighlighterBlendMode::SourceOver => (0.21 + opacity_norm * 0.16).clamp(0.18, 0.38),
        };
        let safe_alpha = bound_alpha_for_contrast(fg, desired_alpha, 0.16, 4.60, &DARK_PAIRS);
        return Rgba {
            r: f32::from(fg[0]) / 255.0,
            g: f32::from(fg[1]) / 255.0,
            b: f32::from(fg[2]) / 255.0,
            a: safe_alpha as f32,
        };
    }

    // Light/warm paper: concentrate pigment saturation and deepen L moderately
    // as opacity increases so paper tints richly at moderate alpha while keeping
    // black text dark and razor-sharp under GPUI source-over.
    let target_l = if is_neutral {
        (0.74 - opacity_norm * 0.16).clamp(0.54, 0.78)
    } else {
        ((l0 * 0.90).clamp(0.62, 0.85) - opacity_norm * 0.15).clamp(0.48, 0.85)
    };
    let target_c = if is_neutral {
        c0
    } else {
        (c0.max(0.11) * (1.25 + 0.35 * opacity_norm)).clamp(0.08, 0.32)
    };
    let srgb = oklch_to_srgb01(target_l, target_c, h0);
    let fg = [
        round_u8(srgb[0] * 255.0),
        round_u8(srgb[1] * 255.0),
        round_u8(srgb[2] * 255.0),
    ];
    let desired_alpha = match blend_mode {
        HighlighterBlendMode::Multiply => (0.24 + opacity_norm * 0.24).clamp(0.18, 0.50),
        HighlighterBlendMode::SourceOver => (0.26 + opacity_norm * 0.28).clamp(0.20, 0.56),
    };
    let safe_alpha = bound_alpha_for_contrast(fg, desired_alpha, 0.16, 4.65, &LIGHT_PAIRS);
    Rgba {
        r: f32::from(fg[0]) / 255.0,
        g: f32::from(fg[1]) / 255.0,
        b: f32::from(fg[2]) / 255.0,
        a: safe_alpha as f32,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn pale_yellow_is_visible_on_both_light_and_dark_paper_with_readable_text() {
        let light =
            resolve_highlighter_paint(0xfef08a, 0.30, false, HighlighterBlendMode::Multiply);
        // Over white paper, yellow must stay perceptibly chromatic (B notably lower than R/G).
        assert!(light.expected_paper_rgb[0] > light.expected_paper_rgb[2] + 35);
        // Black text (#000000) against expected paper must retain high readability (>= 10:1).
        assert!(contrast_ratio([0, 0, 0], light.expected_paper_rgb) >= 10.0);

        let dark = resolve_highlighter_paint(0xfef08a, 0.30, true, HighlighterBlendMode::Multiply);
        // Over dark paper (#141418), highlight must lift noticeably brighter than backdrop
        // while keeping white text (#ebebf0) >= 3.5:1 contrast.
        assert!(dark.expected_paper_rgb[0] > 70);
        assert!(contrast_ratio([235, 235, 240], dark.expected_paper_rgb) >= 3.5);
    }

    #[test]
    fn opacity_scales_density_monotonically() {
        let low = resolve_highlighter_paint(0x7dd3fc, 0.15, false, HighlighterBlendMode::Multiply);
        let high = resolve_highlighter_paint(0x7dd3fc, 0.75, false, HighlighterBlendMode::Multiply);
        assert!(high.alpha > low.alpha);
        let lum_low = relative_luminance(
            low.expected_paper_rgb[0],
            low.expected_paper_rgb[1],
            low.expected_paper_rgb[2],
        );
        let lum_high = relative_luminance(
            high.expected_paper_rgb[0],
            high.expected_paper_rgb[1],
            high.expected_paper_rgb[2],
        );
        assert!(lum_high < lum_low);
    }
}
