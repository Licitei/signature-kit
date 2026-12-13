#![forbid(unsafe_code)]
#![expect(
    clippy::arithmetic_side_effects,
    clippy::indexing_slicing,
    reason = "validated image lengths, bounded crops and up to 1000 line indices"
)]

use crate::db::{CAPACITY, INVALID, scalar};
use crate::{CtcToken, Line, Point, Quad, VisionResult};
use core::cmp::Ordering;
use core::mem;

#[derive(Clone, Copy, Debug)]
pub struct Crop {
    across: Point,
    along: Point,
    origin: Point,
    perspective: Point,
    width: usize,
}

impl Crop {
    fn project(self, x: f32, y: f32) -> Point {
        let delta = self.along * x + self.across * y;
        if self.perspective == Point::default() {
            self.origin + delta
        } else {
            self.origin + delta * (1.0 / (1.0 + self.perspective.dot(Point(x, y))))
        }
    }

    #[inline]
    #[must_use]
    pub const fn width(&self) -> usize {
        self.width
    }

    /// # Errors
    /// Rejects timesteps outside the recognized crop.
    #[inline]
    pub fn words<F>(&self, tokens: &[CtcToken], space: u32, mut emit: F) -> VisionResult<()>
    where
        F: FnMut(&[CtcToken], Quad),
    {
        let fraction = |step: u32| -> VisionResult<f32> {
            let offset = usize::try_from(step)
                .map_err(|_err| INVALID)?
                .checked_mul(4)
                .ok_or(INVALID)?;
            if offset > self.width {
                return Err(INVALID);
            }
            Ok(((scalar(offset) - 8.0) / scalar(self.width - 16)).clamp(0.0, 1.0))
        };
        for group in tokens.split(|token| token.class_id == space) {
            if let (Some(first), Some(last)) = (group.first(), group.last()) {
                let left = fraction(first.timestep)?;
                let right = fraction(last.timestep.checked_add(1).ok_or(INVALID)?)?;
                if right < left {
                    return Err(INVALID);
                }
                let corners = [(left, 0.0), (right, 0.0), (right, 1.0), (left, 1.0)];
                emit(group, corners.map(|(x, y)| self.project(x, y)));
            }
        }
        Ok(())
    }
}

#[derive(Debug, Default)]
pub struct LineScratch {
    crop: Option<Crop>,
    decoded: Vec<CtcToken>,
    segment: Vec<f32>,
    strip: Vec<f32>,
    tokens: Vec<CtcToken>,
}

impl LineScratch {
    #[inline]
    #[must_use]
    pub const fn new() -> Self {
        Self {
            crop: None,
            decoded: Vec::new(),
            segment: Vec::new(),
            strip: Vec::new(),
            tokens: Vec::new(),
        }
    }

    /// # Errors
    /// Rejects invalid rasters, degenerate quads and strips exceeding the coordinate range.
    #[inline]
    pub fn prepare(&mut self, gray: &[u8], size: [u16; 2], quad: Quad) -> VisionResult<()> {
        self.crop = None;
        let (crop, inner) = line_geometry::<true>(gray, size, quad)?;
        self.strip.resize(crop.width * 48, 0.0);
        sample_line(gray, size, crop, inner, &mut self.strip)?;
        self.crop = Some(crop);
        Ok(())
    }

    /// # Errors
    /// Requires a prepared line and a compatible CTC recognizer.
    #[inline]
    pub fn recognize(
        &mut self,
        model: &crate::SkvmModel,
        workspace: &mut crate::InferenceWorkspace,
    ) -> VisionResult<(Crop, &[CtcToken])> {
        let crop = self.crop.ok_or(INVALID)?;
        let width = crop.width;
        if width <= 1600 {
            let logits = model
                .forward_chw(48, width, &self.strip, workspace)?
                .tensor(0)?;
            crate::decode_ctc_into(&logits, &mut self.tokens)?;
        } else {
            self.tokens.clear();
            let mut start = 0;
            while start < width {
                let end = if width - start <= 1024 {
                    width
                } else {
                    valley(&self.strip, width, start) + 32
                };
                let span = end - start;
                self.segment.clear();
                for row in self.strip.chunks_exact(width) {
                    self.segment.extend_from_slice(&row[start..end]);
                }
                let logits = model
                    .forward_chw(48, span, &self.segment, workspace)?
                    .tensor(0)?;
                crate::decode_ctc_into(&logits, &mut self.decoded)?;
                stitch(
                    &mut self.tokens,
                    &mut self.decoded,
                    u32::try_from(start.div_euclid(4)).map_err(|_err| CAPACITY)?,
                )?;
                if end == width {
                    break;
                }
                start = end - 64;
            }
        }
        Ok((crop, &self.tokens))
    }
}

fn floor_index(value: f32) -> usize {
    const UNIT_SPACING: f32 = 8_388_608.0;
    usize::try_from((UNIT_SPACING + value.floor()).to_bits() - UNIT_SPACING.to_bits())
        .unwrap_or_default()
}

/// # Errors
/// Requires a convex quad, grayscale raster and space for the padded line.
#[inline]
pub fn crop_line(gray: &[u8], size: [u16; 2], quad: Quad, out: &mut [f32]) -> VisionResult<Crop> {
    let (crop, inner) = line_geometry::<false>(gray, size, quad)?;
    sample_line(gray, size, crop, inner, out)?;
    Ok(crop)
}

fn line_geometry<const SPLIT: bool>(
    gray: &[u8],
    size: [u16; 2],
    mut quad: Quad,
) -> VisionResult<(Crop, usize)> {
    let [width, height] = size.map(usize::from);
    if width == 0
        || height == 0
        || gray.len() != width * height
        || quad.iter().any(|pt| !pt.0.is_finite() || !pt.1.is_finite())
    {
        return Err(INVALID);
    }
    let [tl, tr, br, bl] = quad;
    let mut wide = (tr - tl).len().max((br - bl).len());
    let mut high = (bl - tl).len().max((br - tr).len());
    if high >= 1.5 * wide {
        quad.rotate_left(1);
        mem::swap(&mut high, &mut wide);
    }
    let [a, b, c, d] = quad;
    let det = (b - c).cross(d - c);
    let diff = a - b + c - d;
    let gx = diff.cross(d - c) / det;
    let gy = (b - c).cross(diff) / det;
    if ![1.0 + gx, 1.0 + gy, 1.0 + gx + gy, -det]
        .iter()
        .all(|val| val.is_finite() && *val > 0.00001)
    {
        return Err(INVALID);
    }
    let natural = 40.0 * wide / high;
    if !natural.is_finite() || !high.is_finite() {
        return Err(INVALID);
    }
    let inner = if SPLIT && natural > 1.15 * 1584.0 {
        if natural > 65516.0 {
            return Err(CAPACITY);
        }
        floor_index(natural.round()).next_multiple_of(4)
    } else {
        floor_index(natural.round().clamp(8.0, 1584.0))
    };
    let stride = (inner + 16).next_multiple_of(4);
    let crop = Crop {
        origin: a,
        along: (b - a) * (1.0 + gx),
        across: (d - a) * (1.0 + gy),
        perspective: Point(gx, gy),
        width: stride,
    };
    Ok((crop, inner))
}

fn sample_line(
    gray: &[u8],
    size: [u16; 2],
    crop: Crop,
    inner: usize,
    out: &mut [f32],
) -> VisionResult<()> {
    let [width, height] = size.map(usize::from);
    let stride = crop.width;
    let buffer = out.get_mut(..stride * 48).ok_or(CAPACITY)?;
    let mut hist = [0_usize; 256];
    let mut border = [0_usize; 256];
    for row in 0..40 {
        for col in 0..inner {
            let pt = crop.project(
                (scalar(col) + 0.5) / scalar(inner),
                (scalar(row) + 0.5) / 40.0,
            );
            if !pt.0.is_finite() || !pt.1.is_finite() {
                return Err(INVALID);
            }
            let x = pt.0.clamp(0.0, scalar(width - 1));
            let y = pt.1.clamp(0.0, scalar(height - 1));
            let ix = floor_index(x);
            let iy = floor_index(y);
            let fx = x - scalar(ix);
            let fy = y - scalar(iy);
            let sample = |line: usize| {
                let base = line * width;
                f32::from(gray[base + ix]) * (1.0 - fx)
                    + f32::from(gray[base + (ix + 1).min(width - 1)]) * fx
            };
            let val = sample(iy) * (1.0 - fy) + sample((iy + 1).min(height - 1)) * fy;
            let bin = floor_index(val.round());
            hist[bin] += 1;
            if row == 0 || row == 39 || col == 0 || col + 1 == inner {
                border[bin] += 1;
            }
            buffer[(row + 4) * stride + col + 8] = val;
        }
    }
    let percentile = |bins: &[usize], mut rank: usize| {
        bins.iter()
            .position(|&num| {
                rank = rank.saturating_sub(num);
                rank == 0
            })
            .unwrap_or_default()
    };
    let median = percentile(&border, inner + 38);
    let invert = median < 105 && percentile(&hist, inner * 36) > median + 35;
    let bg = scalar(percentile(
        &hist,
        if invert { inner * 4 } else { inner * 36 },
    ));
    for (row, line) in buffer.chunks_exact_mut(stride).enumerate() {
        for (col, val) in line.iter_mut().enumerate() {
            let sample = if (4..44).contains(&row) && (8..8 + inner).contains(&col) {
                *val
            } else {
                bg
            };
            *val = (sample * (2.0 / 255.0) - 1.0) * if invert { -1.0 } else { 1.0 };
        }
    }
    Ok(())
}

fn valley(strip: &[f32], width: usize, start: usize) -> usize {
    let target = if width - start <= 1984 {
        start.midpoint(width)
    } else {
        start + 928
    };
    let last = (start + 992).min(target + 96);
    let mut cut = start;
    let mut minimum = f32::INFINITY;
    for x in ((target - 96).next_multiple_of(4)..=last).step_by(4) {
        let mut ink = 0.0;
        for row in strip.chunks_exact(width).skip(4).take(40) {
            for &value in &row[x - 3..x + 3] {
                ink += 1.0 - value;
            }
        }
        if ink < minimum || (ink <= minimum && x.abs_diff(target) < cut.abs_diff(target)) {
            cut = x;
            minimum = ink;
        }
    }
    cut
}

fn stitch(tokens: &mut Vec<CtcToken>, next: &mut [CtcToken], offset: u32) -> VisionResult<()> {
    for token in &mut *next {
        token.timestep = token.timestep.checked_add(offset).ok_or(INVALID)?;
    }
    if offset == 0 {
        tokens.extend_from_slice(next);
        return Ok(());
    }
    let seam = offset + 8;
    let mut keep = tokens.partition_point(|token| token.timestep < seam);
    let mut skip = next.partition_point(|token| token.timestep < seam);
    let mut best = u32::MAX;
    for (left, a) in tokens
        .iter()
        .enumerate()
        .rev()
        .take_while(|(_, token)| token.timestep >= offset)
    {
        for (right, b) in next
            .iter()
            .enumerate()
            .take_while(|(_, token)| token.timestep < offset + 16)
        {
            let drift = a.timestep.abs_diff(b.timestep);
            let cost = a.timestep.abs_diff(seam) + drift;
            if a.class_id == b.class_id && drift <= 2 && cost < best {
                best = cost;
                keep = left + 1;
                skip = right + 1;
            }
        }
    }
    tokens.truncate(keep);
    if let Some(last) = tokens.last() {
        while next.get(skip).is_some_and(|token| {
            token.timestep <= last.timestep || (token.class_id == 1 && last.class_id == 1)
        }) {
            skip += 1;
        }
    }
    tokens.extend_from_slice(&next[skip..]);
    Ok(())
}

fn geometry(line: &Line) -> (Point, Point, f32, f32) {
    let [a, b, c, d] = line.quad;
    let len = (b - a).len();
    (
        (a + b + c + d) * 0.25,
        (b - a) * (1.0 / len.max(0.001)),
        len,
        (d - a).len(),
    )
}

#[inline(never)]
fn sort_lines(lines: &mut [Line], compare: &dyn Fn(&Line, &Line) -> Ordering) {
    lines.sort_unstable_by(compare);
}

fn merge(lines: &mut [Line], gap: f32) -> usize {
    sort_lines(lines, &|a, b| geometry(a).0.0.total_cmp(&geometry(b).0.0));
    let mut left = [(f32::INFINITY, usize::MAX); 1000];
    let mut right = left;
    for (idx, a) in lines.iter().enumerate() {
        let (start, axis, len, high) = geometry(a);
        if axis.1.abs() > 0.4 || len < 0.4 * high {
            continue;
        }
        for (other, b) in lines.iter().enumerate().skip(idx + 1) {
            let (end, dir, wide, height) = geometry(b);
            let delta = end - start;
            let mean = high.midpoint(height);
            let space = delta.dot(axis) - len.midpoint(wide);
            if delta.0 > 0.0
                && dir.1.abs() <= 0.4
                && axis.dot(dir) >= 0.996_917_3
                && high.min(height) >= 0.62 * high.max(height)
                && delta.cross(axis).abs() <= 0.32 * mean
                && space >= -0.35 * len.min(wide)
                && space <= gap * mean
            {
                if space < left[other].0 {
                    left[other] = (space, idx);
                }
                if space < right[idx].0 {
                    right[idx] = (space, other);
                }
            }
        }
    }
    let mut count = 0;
    for idx in 0..lines.len() {
        let prev = left[idx].1;
        if prev < lines.len() && right[prev].1 == idx {
            continue;
        }
        let mut tail = idx;
        let mut line = lines[idx];
        while let Some(&(.., back)) = left.get(right[tail].1)
            && back == tail
        {
            tail = right[tail].1;
            line.quad[1] = lines[tail].quad[1];
            line.quad[2] = lines[tail].quad[2];
            line.score = line.score.min(lines[tail].score);
        }
        lines[count] = line;
        count += 1;
    }
    count
}

fn skew(active: &mut [Line], width: f32) -> f32 {
    let angle = |line: &Line| {
        let (_, axis, len, high) = geometry(line);
        let rad = axis.1.atan2(axis.0);
        let weight = if len >= (0.035 * width).max(16.0).max(2.2 * high) && rad.abs() <= 0.611 {
            len
        } else {
            0.0
        };
        (rad, weight)
    };
    sort_lines(active, &|a, b| angle(a).0.total_cmp(&angle(b).0));
    let mut half = active.iter().map(|line| angle(line).1).sum::<f32>() * 0.5;
    let mut theta = 0.0;
    if active.iter().filter(|line| angle(line).1 > 0.0).count() >= 2 {
        for line in active.iter() {
            let (rad, weight) = angle(line);
            half -= weight;
            if half <= 0.0 {
                theta = rad;
                break;
            }
        }
    }
    theta
}

/// # Errors
/// Rejects empty image dimensions or more than 1000 candidates.
#[inline]
pub fn order_lines(
    lines: &mut [Line],
    source: [u16; 2],
    gap: f32,
) -> VisionResult<(&mut [Line], f32)> {
    if lines.len() > 1000 {
        return Err(CAPACITY);
    }
    if source.contains(&0)
        || !gap.is_finite()
        || lines.iter().any(|line| {
            !line.score.is_finite()
                || line
                    .quad
                    .iter()
                    .any(|pt| !pt.0.is_finite() || !pt.1.is_finite())
        })
    {
        return Err(INVALID);
    }
    let count = if gap > 0.0 {
        merge(lines, gap)
    } else {
        lines.len()
    };
    let active = &mut lines[..count];
    let [width, height] = source.map(f32::from);
    let theta = skew(active, width);
    let axis = Point(theta.cos(), theta.sin());
    let mid = Point(width, height) * 0.5;
    let bounds = |line: &Line| {
        let mut low = Point(f32::INFINITY, f32::INFINITY);
        let mut high = Point(f32::NEG_INFINITY, f32::NEG_INFINITY);
        for pt in line.quad {
            let x = (pt - mid).dot(axis) / width + 0.5;
            let y = axis.cross(pt - mid) / height + 0.5;
            low = Point(low.0.min(x), low.1.min(y));
            high = Point(high.0.max(x), high.1.max(y));
        }
        (low, high)
    };
    let mut best = 5;
    let mut split = 0.0;
    let mut top = 0.0;
    for probe in [0.46, 0.50, 0.54] {
        let (mut left, mut right, mut first, mut last) = (0_usize, 0_usize, 1.0_f32, 0.0_f32);
        for line in active.iter() {
            let (lo, hi) = bounds(line);
            if hi.0 <= probe + 0.015 {
                left += 1;
            } else if lo.0 >= probe - 0.015 {
                right += 1;
            } else {
                continue;
            }
            first = first.min(lo.1);
            last = last.max(hi.1);
        }
        let crossing = active
            .iter()
            .filter(|line| {
                let (lo, hi) = bounds(line);
                lo.0 < probe - 0.015
                    && hi.0 > probe + 0.015
                    && lo.1 >= first + 0.02
                    && hi.1 <= last - 0.02
            })
            .count();
        if left.min(right) > best && scalar(crossing) <= 2.0_f32.max(0.08 * scalar(left + right)) {
            best = left.min(right);
            split = probe;
            top = first;
        }
    }
    let key = |line: &Line| {
        let (lo, hi) = bounds(line);
        let col = if split == 0.0 || hi.0 <= split + 0.015 {
            1_u8
        } else if lo.0 >= split - 0.015 {
            2
        } else if lo.1 < top + 0.02 {
            0
        } else {
            3
        };
        (col, lo.1.midpoint(hi.1), hi.1 - lo.1, lo.0)
    };
    sort_lines(active, &|a, b| {
        let x = key(a);
        let y = key(b);
        x.0.cmp(&y.0).then(x.1.total_cmp(&y.1))
    });
    let mut start = 0;
    while start < count {
        let (col, mut center, mut high, _) = key(&active[start]);
        let mut end = start + 1;
        while end < count {
            let (next, y, size, _) = key(&active[end]);
            if next != col || (y - center).abs() > 0.45 * high.min(size) {
                break;
            }
            end += 1;
            center += (y - center) / scalar(end - start);
            high += (size - high) / scalar(end - start);
        }
        sort_lines(&mut active[start..end], &|a, b| {
            key(a).3.total_cmp(&key(b).3)
        });
        start = end;
    }
    Ok((active, theta))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn token(class_id: u32, timestep: u32) -> CtcToken {
        CtcToken {
            class_id,
            timestep,
            confidence: 1.0,
        }
    }

    #[test]
    fn overlap_matches_shifted_tokens_and_keeps_real_repeats() {
        let mut left = vec![token(2, 10), token(3, 18), token(4, 23), token(4, 26)];
        let mut right = [
            token(3, 2),
            token(4, 8),
            token(4, 10),
            token(1, 13),
            token(5, 25),
        ];
        stitch(&mut left, &mut right, 16).unwrap();
        assert_eq!(
            left,
            [
                token(2, 10),
                token(3, 18),
                token(4, 23),
                token(4, 26),
                token(1, 29),
                token(5, 41)
            ]
        );
        let mut missing = [token(6, 1), token(7, 9)];
        stitch(&mut left, &mut missing, 40).unwrap();
        assert_eq!(left.last(), Some(&token(7, 49)));
        assert_eq!(left.len(), 7);
        assert!(stitch(&mut left, &mut [token(5, u32::MAX)], 16).is_err());
    }

    #[test]
    fn split_at_whitespace_preserves_full_line_coordinates() {
        let mut line = LineScratch::new();
        let quad = |wide| {
            [
                Point(0.0, 0.0),
                Point(wide, 0.0),
                Point(wide, 40.0),
                Point(0.0, 40.0),
            ]
        };
        let mut gray = vec![255; 2400 * 40];
        for row in gray.as_chunks_mut::<2400>().0.iter_mut().skip(6).take(28) {
            row[800..1030].fill(0);
            row[873..887].fill(255);
        }
        line.prepare(&gray, [2400, 40], quad(1821.0)).unwrap();
        assert_eq!(line.crop.unwrap().width(), 1600);
        line.prepare(&gray, [2400, 40], quad(2400.0)).unwrap();
        let crop = line.crop.unwrap();
        let cut = valley(&line.strip, crop.width(), 0);
        assert!((884..=892).contains(&cut));
        assert!(cut.is_multiple_of(4));
        let mut words = Vec::new();
        crop.words(
            &[token(2, 2), token(1, 6), token(3, 402), token(5, 601)],
            1,
            |_, bounds| words.push(bounds),
        )
        .unwrap();
        assert_eq!(words.len(), 2);
        assert!((words[1][0].0 - 1600.0).abs() < 0.01);
        assert!((words[1][2].0 - 2400.0).abs() < 0.01);
        assert!(line.prepare(&gray, [2400, 40], quad(f32::NAN)).is_err());
        assert!(line.crop.is_none());
        assert!(line.prepare(&gray, [2400, 40], quad(f32::MAX)).is_err());
        assert!(line.prepare(&gray, [2400, 40], quad(100_000.0)).is_err());
    }
}
