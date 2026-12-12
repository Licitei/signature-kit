use core::f64::consts::{FRAC_PI_2, TAU};
use core::fmt::{Result as FmtResult, Write as _};

use signature_kit_pdf_core::failure::{Failure, Outcome};

pub const MIN_STROKE_WIDTH_PT: f64 = 0.2;
pub const MAX_STROKE_WIDTH_PT: f64 = 0.35;
pub const MIN_MICROTEXT_SIZE_PT: f64 = 3.0;
const MAX_RIBBONS: u32 = 32;
const MAX_REVOLUTIONS: u32 = 64;
const MAX_SAMPLES_PER_REV: usize = 2_048;

#[derive(Clone, Debug, PartialEq)]
#[expect(
    clippy::exhaustive_structs,
    reason = "hypotrochoid guilloche parameters form a stable composable contract"
)]
pub struct RingSpec {
    pub center: [f64; 2],
    pub color_rgb: [f64; 3],
    pub major_radius: f64,
    pub minor_radius: f64,
    pub pen_offset: f64,
    pub revolutions: u32,
    pub ribbons: u32,
    pub samples_per_revolution: usize,
    pub stroke_width: f64,
}

impl RingSpec {
    #[expect(
        clippy::missing_errors_doc,
        reason = "errors are returned through the crate Outcome contract"
    )]
    #[expect(
        clippy::missing_inline_in_public_items,
        reason = "release LTO chooses inlining across crate boundaries"
    )]
    pub fn generate_paths(&self) -> Outcome<Vec<Vec<[f64; 2]>>> {
        self.validate()?;
        let [cx, cy] = self.center;
        let diff = self.major_radius - self.minor_radius;
        let ratio = diff / self.minor_radius;
        let total_steps = usize::try_from(self.revolutions)
            .unwrap_or(1)
            .saturating_mul(self.samples_per_revolution);
        let max_angle = TAU * f64::from(self.revolutions);
        let step_angle = max_angle / float_usize(total_steps);
        let ribbon_count = self.ribbons;
        let mut paths = Vec::with_capacity(usize::try_from(ribbon_count).unwrap_or(1));

        for ribbon in 0..ribbon_count {
            let phase = TAU * f64::from(ribbon) / f64::from(ribbon_count);
            let mut points = Vec::with_capacity(total_steps);
            for step in 0..total_steps {
                let angle = step_angle * float_usize(step);
                let inner = ratio * angle + phase;
                let (sin_outer, cos_outer) = angle.sin_cos();
                let (sin_inner, cos_inner) = inner.sin_cos();
                let px = cx + diff * cos_outer + self.pen_offset * cos_inner;
                let py = cy + diff * sin_outer - self.pen_offset * sin_inner;
                points.push([px, py]);
            }
            paths.push(points);
        }
        Ok(paths)
    }

    #[must_use]
    #[inline]
    pub const fn security_ring(center: [f64; 2], radius: f64) -> Self {
        Self {
            center,
            color_rgb: [0.12_f64, 0.24_f64, 0.42_f64],
            major_radius: radius,
            minor_radius: radius * (3.0_f64 / 17.0_f64),
            pen_offset: radius * 0.14_f64,
            revolutions: 3,
            ribbons: 3,
            samples_per_revolution: 240,
            stroke_width: 0.25_f64,
        }
    }

    #[expect(
        clippy::missing_errors_doc,
        reason = "errors are returned through the crate Outcome contract"
    )]
    #[expect(
        clippy::missing_inline_in_public_items,
        reason = "release LTO chooses inlining across crate boundaries"
    )]
    pub fn to_pdf_ops(&self) -> Outcome<String> {
        let paths = self.generate_paths()?;
        let [red, green, blue] = self.color_rgb;
        let mut out = String::new();
        let _header: FmtResult = writeln!(
            out,
            "q {:.3} w 1 J 1 j {red:.3} {green:.3} {blue:.3} RG",
            self.stroke_width
        );
        for path in &paths {
            let Some(&[start_x, start_y]) = path.first() else {
                continue;
            };
            let _start: FmtResult = write!(out, "{start_x:.3} {start_y:.3} m ");
            for &[px, py] in path.iter().skip(1) {
                let _seg: FmtResult = write!(out, "{px:.3} {py:.3} l ");
            }
            out.push_str("h S\n");
        }
        out.push_str("Q\n");
        Ok(out)
    }

    #[expect(
        clippy::missing_errors_doc,
        reason = "errors are returned through the crate Outcome contract"
    )]
    #[expect(
        clippy::missing_inline_in_public_items,
        reason = "release LTO chooses inlining across crate boundaries"
    )]
    pub fn validate(&self) -> Outcome<()> {
        let finite = self.center.iter().all(|value| value.is_finite())
            && self
                .color_rgb
                .iter()
                .all(|value| value.is_finite() && (0.0_f64..=1.0_f64).contains(value))
            && self.major_radius.is_finite()
            && self.minor_radius.is_finite()
            && self.pen_offset.is_finite()
            && self.stroke_width.is_finite();
        if !finite
            || self.major_radius <= 0.0_f64
            || self.minor_radius <= 0.0_f64
            || self.minor_radius >= self.major_radius
            || self.pen_offset < 0.0_f64
        {
            return Err(Failure::request("Invalid guilloche geometry"));
        }
        if !(MIN_STROKE_WIDTH_PT..=MAX_STROKE_WIDTH_PT).contains(&self.stroke_width) {
            return Err(Failure::request(
                "Guilloche stroke width must stay within 0.2..=0.35 pt",
            ));
        }
        if self.revolutions == 0
            || self.revolutions > MAX_REVOLUTIONS
            || self.ribbons == 0
            || self.ribbons > MAX_RIBBONS
            || !(12..=MAX_SAMPLES_PER_REV).contains(&self.samples_per_revolution)
        {
            return Err(Failure::request("Invalid guilloche sampling bounds"));
        }
        Ok(())
    }
}

#[derive(Clone, Debug, PartialEq)]
#[expect(
    clippy::exhaustive_structs,
    reason = "circular microtext ring parameters form a stable composable contract"
)]
pub struct MicrotextRing {
    pub center: [f64; 2],
    pub color_rgb: [f64; 3],
    pub font_name: String,
    pub font_size: f64,
    pub radius: f64,
    pub text: String,
}

impl MicrotextRing {
    #[expect(
        clippy::missing_errors_doc,
        reason = "errors are returned through the crate Outcome contract"
    )]
    #[expect(
        clippy::missing_inline_in_public_items,
        reason = "release LTO chooses inlining across crate boundaries"
    )]
    pub fn to_pdf_ops(&self) -> Outcome<String> {
        self.validate()?;
        let chars: Vec<char> = self.text.chars().collect();
        let circumference = TAU * self.radius;
        let advance = self.font_size * 0.65_f64;
        let slots = count_usize((circumference / advance).floor()).max(chars.len());
        let step_angle = TAU / float_usize(slots);
        let [cx, cy] = self.center;
        let [red, green, blue] = self.color_rgb;
        let mut out = String::new();
        let _header: FmtResult = writeln!(
            out,
            "q {red:.3} {green:.3} {blue:.3} rg BT /{} {:.2} Tf",
            self.font_name, self.font_size
        );
        for slot in 0..slots {
            let Some(&ch) = chars.get(slot.checked_rem(chars.len()).unwrap_or(0)) else {
                continue;
            };
            let theta = FRAC_PI_2 - step_angle * float_usize(slot);
            let (sin_pos, cos_pos) = theta.sin_cos();
            let px = cx + self.radius * cos_pos;
            let py = cy + self.radius * sin_pos;
            let tangent = theta - FRAC_PI_2;
            let (sin_tan, cos_tan) = tangent.sin_cos();
            let _glyph: FmtResult = write!(
                out,
                "{cos_tan:.4} {sin_tan:.4} {:.4} {cos_tan:.4} {px:.3} {py:.3} Tm (",
                -sin_tan
            );
            push_pdf_escaped(&mut out, ch);
            out.push_str(") Tj\n");
        }
        out.push_str("ET Q\n");
        Ok(out)
    }

    #[expect(
        clippy::missing_errors_doc,
        reason = "errors are returned through the crate Outcome contract"
    )]
    #[expect(
        clippy::missing_inline_in_public_items,
        reason = "release LTO chooses inlining across crate boundaries"
    )]
    pub fn validate(&self) -> Outcome<()> {
        let valid_color = self
            .color_rgb
            .iter()
            .all(|value| value.is_finite() && (0.0_f64..=1.0_f64).contains(value));
        if !self.center.iter().all(|value| value.is_finite())
            || !valid_color
            || !self.radius.is_finite()
            || self.radius <= 0.0_f64
            || !self.font_size.is_finite()
            || self.font_size < MIN_MICROTEXT_SIZE_PT
            || self.font_name.is_empty()
            || self.text.trim().is_empty()
        {
            return Err(Failure::request(
                "Invalid microtext ring (font size must be >= 3.0 pt)",
            ));
        }
        Ok(())
    }
}

#[derive(Clone, Debug, PartialEq)]
#[expect(
    clippy::exhaustive_structs,
    reason = "security seal combines guilloche rings and optional circular microtext"
)]
pub struct SecuritySeal {
    pub microtext: Option<MicrotextRing>,
    pub rings: Vec<RingSpec>,
}

impl SecuritySeal {
    #[expect(
        clippy::missing_errors_doc,
        reason = "errors are returned through the crate Outcome contract"
    )]
    #[expect(
        clippy::missing_inline_in_public_items,
        reason = "release LTO chooses inlining across crate boundaries"
    )]
    pub fn to_pdf_ops(&self) -> Outcome<String> {
        let mut out = String::new();
        for ring in &self.rings {
            out.push_str(&ring.to_pdf_ops()?);
        }
        if let Some(micro) = &self.microtext {
            out.push_str(&micro.to_pdf_ops()?);
        }
        Ok(out)
    }
}

#[must_use]
#[inline]
pub const fn closure_revolutions(major_parts: u32, minor_parts: u32) -> u32 {
    if major_parts == 0 || minor_parts == 0 {
        return 0;
    }
    let divisor = gcd(major_parts, minor_parts);
    match minor_parts.checked_div(divisor) {
        Some(value) => value,
        None => 0,
    }
}

const fn gcd(mut left: u32, mut right: u32) -> u32 {
    while right != 0 {
        let rem = match left.checked_rem(right) {
            Some(value) => value,
            None => 0,
        };
        left = right;
        right = rem;
    }
    left
}

fn push_pdf_escaped(out: &mut String, ch: char) {
    match ch {
        '(' | ')' | '\\' => {
            out.push('\\');
            out.push(ch);
        }
        other if other.is_ascii() && !other.is_ascii_control() => out.push(other),
        _ => out.push(' '),
    }
}

#[expect(
    clippy::as_conversions,
    clippy::cast_precision_loss,
    reason = "sample counts stay well below 2^52"
)]
const fn float_usize(value: usize) -> f64 {
    value as f64
}

#[expect(
    clippy::as_conversions,
    clippy::cast_possible_truncation,
    clippy::cast_sign_loss,
    reason = "positive ring slot counts saturate cleanly to usize"
)]
const fn count_usize(value: f64) -> usize {
    value as usize
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn hypotrochoid_closes_seamlessly_and_respects_stroke_bounds() {
        assert_eq!(closure_revolutions(17, 3), 3);
        assert_eq!(closure_revolutions(12, 4), 1);

        let spec = RingSpec::security_ring([100.0_f64, 100.0_f64], 36.0_f64);
        let paths = spec.generate_paths().unwrap();
        assert_eq!(paths.len(), 3);
        for path in &paths {
            assert_eq!(path.len(), 720);
            let first = path[0];
            let last = path[path.len().saturating_sub(1)];
            let dx = first[0] - last[0];
            let dy = first[1] - last[1];
            let gap = (dx * dx + dy * dy).sqrt();
            assert!(gap < 3.0_f64, "gap={gap}");
        }

        let ops = spec.to_pdf_ops().unwrap();
        assert!(ops.contains("0.250 w"));
        assert_eq!(ops.matches("h S\n").count(), 3);

        let mut too_thin = spec.clone();
        too_thin.stroke_width = 0.1_f64;
        let _err_thin = too_thin.validate().unwrap_err();

        let mut too_thick = spec;
        too_thick.stroke_width = 0.5_f64;
        let _err_thick = too_thick.validate().unwrap_err();
    }

    #[test]
    fn microtext_ring_enforces_minimum_size_and_emits_rotated_glyphs() {
        let mut ring = MicrotextRing {
            center: [100.0_f64, 100.0_f64],
            color_rgb: [0.1_f64, 0.2_f64, 0.3_f64],
            font_name: "F1".to_owned(),
            font_size: 2.5_f64,
            radius: 32.0_f64,
            text: "SIGNATUREKIT VERIFIED * ".to_owned(),
        };
        let _too_small = ring.validate().unwrap_err();

        ring.font_size = 3.2_f64;
        let seal = SecuritySeal {
            rings: vec![RingSpec::security_ring([100.0_f64, 100.0_f64], 36.0_f64)],
            microtext: Some(ring),
        };
        let ops = seal.to_pdf_ops().unwrap();
        assert!(ops.contains("/F1 3.20 Tf"));
        assert!(ops.contains(" Tm ("));
        assert!(ops.contains(") Tj"));
    }
}
