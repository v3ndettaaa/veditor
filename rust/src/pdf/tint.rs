//! Document reading tints for opaque BGRA8 PDF tile buffers.
//!
//! Matches the 5 presets and Canvas2D `ctx.filter` + multiply `paperWash` pipeline
//! defined in `src/core/reading-tint.ts`.

/// Reading tint mode applied to rendered opaque BGRA8 PDF tiles.
#[derive(Copy, Clone, Debug, PartialEq, Eq, Default)]
pub enum Tint {
    #[default]
    Normal,
    Sepia,
    Cream,
    SoftDark,
    OledDark,
}

impl Tint {
    /// Returns `true` for inverted dark reading tints (`SoftDark` and `OledDark`),
    /// which switch highlighters to screen-calibrated OKLCH colors and adapt
    /// drawing cursor ring contrast.
    #[inline]
    pub const fn is_dark(self) -> bool {
        matches!(self, Self::SoftDark | Self::OledDark)
    }

    /// Apply this reading tint in-place to an opaque BGRA8 pixel buffer.
    ///
    /// Complete 4-byte `[B, G, R, A]` pixels are transformed and kept opaque (`A = 255`).
    /// `Tint::Normal` is a no-op.
    pub fn apply(self, pixels: &mut [u8]) {
        match self {
            Self::Normal => {}
            Self::Sepia => apply_warm(
                pixels,
                0.32,
                0.95,
                0.96,
                0.97,
                [243.0 / 255.0, 229.0 / 255.0, 195.0 / 255.0],
                0.24,
            ),
            Self::Cream => apply_warm(
                pixels,
                0.13,
                0.94,
                0.985,
                0.97,
                [250.0 / 255.0, 243.0 / 255.0, 223.0 / 255.0],
                0.16,
            ),
            Self::SoftDark => apply_dark(pixels, 0.84, 0.96, 0.92),
            Self::OledDark => apply_dark(pixels, 0.92, 0.95, 1.05),
        }
    }
}

#[inline]
fn clamp01(v: f32) -> f32 {
    v.clamp(0.0, 1.0)
}

#[inline]
fn to_u8(v: f32) -> u8 {
    (clamp01(v) * 255.0).round() as u8
}

/// Applies `sepia(amount) saturate(sat) brightness(bright) contrast(contrast)`
/// followed by a `multiply` paper wash over opaque BGRA8 pixels.
fn apply_warm(
    pixels: &mut [u8],
    sepia_amount: f32,
    sat: f32,
    bright: f32,
    contrast: f32,
    wash_rgb: [f32; 3],
    wash_alpha: f32,
) {
    let inv_sepia = 1.0 - sepia_amount;
    let sr0 = 0.393 + 0.607 * inv_sepia;
    let sr1 = 0.769 * sepia_amount;
    let sr2 = 0.189 * sepia_amount;
    let sg0 = 0.349 * sepia_amount;
    let sg1 = 0.686 + 0.314 * inv_sepia;
    let sg2 = 0.168 * sepia_amount;
    let sb0 = 0.272 * sepia_amount;
    let sb1 = 0.534 * sepia_amount;
    let sb2 = 0.131 + 0.869 * inv_sepia;

    let sat_r0 = 0.213 + 0.787 * sat;
    let sat_r1 = 0.715 - 0.715 * sat;
    let sat_r2 = 0.072 - 0.072 * sat;
    let sat_g0 = 0.213 - 0.213 * sat;
    let sat_g1 = 0.715 + 0.285 * sat;
    let sat_g2 = 0.072 - 0.072 * sat;
    let sat_b0 = 0.213 - 0.213 * sat;
    let sat_b1 = 0.715 - 0.715 * sat;
    let sat_b2 = 0.072 + 0.928 * sat;

    let wash_mul_r = 1.0 - wash_alpha + wash_alpha * wash_rgb[0];
    let wash_mul_g = 1.0 - wash_alpha + wash_alpha * wash_rgb[1];
    let wash_mul_b = 1.0 - wash_alpha + wash_alpha * wash_rgb[2];

    const INV_255: f32 = 1.0 / 255.0;

    for px in pixels.as_chunks_mut::<4>().0 {
        let b = f32::from(px[0]) * INV_255;
        let g = f32::from(px[1]) * INV_255;
        let r = f32::from(px[2]) * INV_255;

        // 1. sepia(amount)
        let r1 = clamp01(sr0 * r + sr1 * g + sr2 * b);
        let g1 = clamp01(sg0 * r + sg1 * g + sg2 * b);
        let b1 = clamp01(sb0 * r + sb1 * g + sb2 * b);

        // 2. saturate(sat)
        let r2 = clamp01(sat_r0 * r1 + sat_r1 * g1 + sat_r2 * b1);
        let g2 = clamp01(sat_g0 * r1 + sat_g1 * g1 + sat_g2 * b1);
        let b2 = clamp01(sat_b0 * r1 + sat_b1 * g1 + sat_b2 * b1);

        // 3. brightness(bright)
        let r3 = clamp01(r2 * bright);
        let g3 = clamp01(g2 * bright);
        let b3 = clamp01(b2 * bright);

        // 4. contrast(contrast)
        let r4 = clamp01((r3 - 0.5) * contrast + 0.5);
        let g4 = clamp01((g3 - 0.5) * contrast + 0.5);
        let b4 = clamp01((b3 - 0.5) * contrast + 0.5);

        // 5. multiply paperWash
        px[0] = to_u8(b4 * wash_mul_b);
        px[1] = to_u8(g4 * wash_mul_g);
        px[2] = to_u8(r4 * wash_mul_r);
        px[3] = 255;
    }
}

/// Applies `invert(amount) hue-rotate(180deg) brightness(bright) contrast(contrast)`
/// over opaque BGRA8 pixels.
fn apply_dark(pixels: &mut [u8], invert_amount: f32, bright: f32, contrast: f32) {
    let inv_slope = 1.0 - 2.0 * invert_amount;
    const INV_255: f32 = 1.0 / 255.0;

    for px in pixels.as_chunks_mut::<4>().0 {
        let b = f32::from(px[0]) * INV_255;
        let g = f32::from(px[1]) * INV_255;
        let r = f32::from(px[2]) * INV_255;

        // 1. invert(amount)
        let r1 = clamp01(invert_amount + inv_slope * r);
        let g1 = clamp01(invert_amount + inv_slope * g);
        let b1 = clamp01(invert_amount + inv_slope * b);

        // 2. hue-rotate(180deg) (W3C Filter Effects Level 1 matrix at cos=-1, sin=0)
        let r2 = clamp01(-0.574 * r1 + 1.430 * g1 + 0.144 * b1);
        let g2 = clamp01(0.426 * r1 + 0.430 * g1 + 0.144 * b1);
        let b2 = clamp01(0.426 * r1 + 1.430 * g1 - 0.856 * b1);

        // 3. brightness(bright)
        let r3 = clamp01(r2 * bright);
        let g3 = clamp01(g2 * bright);
        let b3 = clamp01(b2 * bright);

        // 4. contrast(contrast)
        let r4 = clamp01((r3 - 0.5) * contrast + 0.5);
        let g4 = clamp01((g3 - 0.5) * contrast + 0.5);
        let b4 = clamp01((b3 - 0.5) * contrast + 0.5);

        px[0] = to_u8(b4);
        px[1] = to_u8(g4);
        px[2] = to_u8(r4);
        px[3] = 255;
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn apply_single(tint: Tint, bgra: [u8; 4]) -> [u8; 4] {
        let mut buf = bgra;
        tint.apply(&mut buf);
        buf
    }

    #[test]
    fn default_is_normal_and_noop() {
        assert_eq!(Tint::default(), Tint::Normal);
        let original = [10, 20, 30, 255, 200, 150, 100, 255];
        let mut buf = original;
        Tint::Normal.apply(&mut buf);
        assert_eq!(buf, original);
    }

    #[test]
    fn sepia_and_cream_warm_white_paper_and_preserve_alpha() {
        let white = [255, 255, 255, 255];

        let sepia = apply_single(Tint::Sepia, white);
        assert_eq!(sepia[3], 255);
        // Warm paper: R >= G > B, and dimmer than pure white.
        assert!(sepia[2] >= sepia[1] && sepia[1] > sepia[0]);
        assert!((234..=244).contains(&sepia[2]), "sepia R={}", sepia[2]);
        assert!((230..=240).contains(&sepia[1]), "sepia G={}", sepia[1]);
        assert!((218..=228).contains(&sepia[0]), "sepia B={}", sepia[0]);

        let cream = apply_single(Tint::Cream, white);
        assert_eq!(cream[3], 255);
        // Cream is lighter and subtler than sepia while still warmer than white.
        assert!(cream[2] >= cream[1] && cream[1] > cream[0]);
        assert!(cream[0] > sepia[0]);
        assert!((244..=252).contains(&cream[2]), "cream R={}", cream[2]);
        assert!((242..=250).contains(&cream[1]), "cream G={}", cream[1]);
        assert!((235..=245).contains(&cream[0]), "cream B={}", cream[0]);
    }

    #[test]
    fn dark_tints_invert_luminance_and_oled_has_deeper_black() {
        let white = [255, 255, 255, 255];
        let black = [0, 0, 0, 255];

        let soft_white = apply_single(Tint::SoftDark, white);
        let soft_black = apply_single(Tint::SoftDark, black);
        let oled_white = apply_single(Tint::OledDark, white);
        let oled_black = apply_single(Tint::OledDark, black);

        assert_eq!(soft_white[3], 255);
        assert_eq!(soft_black[3], 255);
        assert_eq!(oled_white[3], 255);
        assert_eq!(oled_black[3], 255);

        // White paper becomes dark; OLED Dark is darker than Soft Dark.
        assert_eq!(soft_white[0], soft_white[1]);
        assert_eq!(soft_white[1], soft_white[2]);
        assert!(
            (42..=50).contains(&soft_white[0]),
            "soft_white={soft_white:?}"
        );

        assert_eq!(oled_white[0], oled_white[1]);
        assert_eq!(oled_white[1], oled_white[2]);
        assert!(
            (10..=18).contains(&oled_white[0]),
            "oled_white={oled_white:?}"
        );
        assert!(oled_white[0] < soft_white[0]);

        // Black text becomes light; OLED Dark has higher contrast than Soft Dark.
        assert!(
            (194..=204).contains(&soft_black[0]),
            "soft_black={soft_black:?}"
        );
        assert!(
            (223..=233).contains(&oled_black[0]),
            "oled_black={oled_black:?}"
        );
        assert!(oled_black[0] > soft_black[0]);
    }

    #[test]
    fn dark_tints_preserve_hue_via_hue_rotate_180() {
        // Pure red in BGRA is [0, 0, 255, 255].
        let red_bgra = [0, 0, 255, 255];
        for tint in [Tint::SoftDark, Tint::OledDark] {
            let out = apply_single(tint, red_bgra);
            assert_eq!(out[3], 255);
            // Red channel (index 2) must remain dominant over G and B after invert + hue-rotate(180deg).
            assert!(
                out[2] > out[1] + 40 && out[2] > out[0] + 40,
                "{tint:?} did not preserve red hue: {out:?}"
            );
        }

        // Pure blue in BGRA is [255, 0, 0, 255].
        let blue_bgra = [255, 0, 0, 255];
        for tint in [Tint::SoftDark, Tint::OledDark] {
            let out = apply_single(tint, blue_bgra);
            assert_eq!(out[3], 255);
            assert!(
                out[0] > out[1] + 40 && out[0] > out[2] + 40,
                "{tint:?} did not preserve blue hue: {out:?}"
            );
        }
    }

    #[test]
    fn handles_empty_and_non_multiple_of_four_buffers_safely() {
        for tint in [
            Tint::Normal,
            Tint::Sepia,
            Tint::Cream,
            Tint::SoftDark,
            Tint::OledDark,
        ] {
            let mut empty = [];
            tint.apply(&mut empty);

            let mut trailing = [255, 255, 255, 255, 42, 99];
            tint.apply(&mut trailing);
            assert_eq!(&trailing[4..], &[42, 99]);
            assert_eq!(trailing[3], 255);
        }
    }
}
