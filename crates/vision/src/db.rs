#![forbid(unsafe_code)]
#![expect(
    clippy::arithmetic_side_effects,
    clippy::indexing_slicing,
    reason = "bounded map dimensions and checked contour limits bound linear offsets"
)]

use crate::decode::sigmoid;
use crate::{Tensor, VisionModelError, VisionModelErrorCode, VisionResult};
use alloc::collections::BinaryHeap;
use core::cmp::Reverse;
use core::mem;
use core::ops::{Add, Mul, Sub};

const LIMIT: usize = 0x0001_0000;
const TOP: usize = 1000;
pub(crate) const CAPACITY: VisionModelError = VisionModelError::new(
    VisionModelErrorCode::CapacityExceeded,
    "vision scratch capacity exceeded",
);
pub(crate) const INVALID: VisionModelError = VisionModelError::new(
    VisionModelErrorCode::InvalidInput,
    "invalid vision geometry or tensor",
);

#[derive(Clone, Copy, Debug, Default, PartialEq)]
#[non_exhaustive]
pub struct Point(pub f32, pub f32);
pub type Quad = [Point; 4];

impl Add for Point {
    type Output = Self;
    #[inline]
    fn add(self, rhs: Self) -> Self {
        Self(self.0 + rhs.0, self.1 + rhs.1)
    }
}
impl Sub for Point {
    type Output = Self;
    #[inline]
    fn sub(self, rhs: Self) -> Self {
        Self(self.0 - rhs.0, self.1 - rhs.1)
    }
}
impl Mul<f32> for Point {
    type Output = Self;
    #[inline]
    fn mul(self, rhs: f32) -> Self {
        Self(self.0 * rhs, self.1 * rhs)
    }
}
impl Point {
    pub(crate) const fn cross(self, other: Self) -> f32 {
        self.0 * other.1 - self.1 * other.0
    }
    pub(crate) const fn dot(self, other: Self) -> f32 {
        self.0 * other.0 + self.1 * other.1
    }
    pub(crate) fn len(self) -> f32 {
        self.dot(self).sqrt()
    }
    #[must_use]
    #[inline]
    pub const fn new(x: f32, y: f32) -> Self {
        Self(x, y)
    }

    pub(crate) const fn normal(self) -> Self {
        Self(-self.1, self.0)
    }
}

#[derive(Clone, Copy, Debug, Default, PartialEq)]
#[non_exhaustive]
pub struct Line {
    pub quad: Quad,
    pub score: f32,
}

#[derive(Debug)]
pub struct DbScratch {
    contour: Vec<Point>,
    heap: BinaryHeap<Reverse<(u32, usize)>>,
    hull: Vec<Point>,
    lines: Vec<Line>,
    mask: Vec<u8>,
    prob: Vec<f32>,
    stack: Vec<usize>,
}

impl DbScratch {
    #[cfg(feature = "wasm")]
    pub(crate) const fn capacity(&self) -> usize {
        self.mask.len()
    }

    /// # Errors
    /// Rejects incompatible logits, invalid thresholds or exhausted scratch space.
    #[inline]
    pub fn detect(
        &mut self,
        logits: &Tensor<'_>,
        source: [u16; 2],
        threshold: f32,
        score: f32,
        ratio: f32,
    ) -> VisionResult<&mut [Line]> {
        if logits.channels != 4
            || logits.width > 1024
            || logits.height > 1024
            || source.contains(&0)
            || ![threshold, score]
                .iter()
                .all(|val| (0.0..=1.0).contains(val))
            || !(0.0..=10.0).contains(&ratio)
        {
            return Err(INVALID);
        }
        let width = logits.width * 2;
        let height = logits.height * 2;
        let size = width * height;
        if size > self.mask.len() {
            return Err(CAPACITY);
        }
        self.heap.clear();
        self.lines.clear();
        let defer_background = threshold >= sigmoid(-2.0);
        for (idx, px) in logits.pixels().enumerate() {
            let origin = 2 * (idx + idx.checked_div(logits.width).ok_or(INVALID)? * logits.width);
            for (&value, off) in px.iter().zip([0, 1, width, width + 1]) {
                if !value.is_finite() {
                    return Err(INVALID);
                }
                let val = if defer_background && value <= -2.0 {
                    value
                } else {
                    sigmoid(value)
                };
                self.prob[origin + off] = val;
                self.mask[origin + off] = u8::from(val > threshold);
            }
        }
        let mut budget = size * 16;
        for start in 0..size {
            if self.mask[start] != 1 {
                continue;
            }
            self.trace(start, width, size)?;
            if self.contour.len() < 2 {
                continue;
            }
            let confidence = self.score(width, &mut budget)?;

            if confidence < score {
                continue;
            }
            let Some(quad) = self.rectangle(width, height, source, ratio) else {
                continue;
            };
            let key = confidence.to_bits();
            let idx = if self.lines.len() < TOP {
                self.lines.push(Line::default());
                self.lines.len() - 1
            } else {
                let &Reverse((lowest, idx)) = self.heap.peek().ok_or(CAPACITY)?;
                if key <= lowest {
                    continue;
                }
                let _entry = self.heap.pop();
                idx
            };
            self.heap.push(Reverse((key, idx)));
            self.lines[idx] = Line {
                quad,
                score: confidence,
            };
        }
        Ok(&mut self.lines)
    }

    /// # Errors
    /// The post-shuffle map must fit within 2048 by 2048 pixels.
    #[inline]
    pub fn new(max_pixels: usize) -> VisionResult<Self> {
        if !(1..=2048 * 2048).contains(&max_pixels) {
            return Err(CAPACITY);
        }
        Ok(Self {
            contour: Vec::with_capacity(LIMIT),
            heap: BinaryHeap::with_capacity(TOP),
            hull: Vec::with_capacity(LIMIT + 2),
            lines: Vec::with_capacity(TOP),
            mask: vec![0; max_pixels],
            prob: vec![0.0; max_pixels],
            stack: Vec::with_capacity(LIMIT),
        })
    }

    fn rectangle(
        &mut self,
        width: usize,
        height: usize,
        source: [u16; 2],
        ratio: f32,
    ) -> Option<Quad> {
        self.contour
            .sort_unstable_by(|a, b| a.0.total_cmp(&b.0).then(a.1.total_cmp(&b.1)));
        self.contour.dedup();
        self.hull.clear();
        for _pass in 0_u8..2 {
            let base = self.hull.len();
            for &point in &self.contour {
                while self.hull.len() >= base + 2 {
                    let end = self.hull.len() - 1;
                    let last = self.hull[end];
                    if (last - self.hull[end - 1]).cross(point - last) > 0.0 {
                        break;
                    }
                    let _last = self.hull.pop();
                }
                self.hull.push(point);
            }
            let _end = self.hull.pop();
            self.contour.reverse();
        }
        let (center, mut axis, mut wide, mut high) = min_rect(&self.hull)?;
        if axis.1.abs() > axis.0.abs() {
            axis = axis.normal();
            mem::swap(&mut wide, &mut high);
        }
        if wide.max(high) < 3.0 {
            return None;
        }
        let dist = ratio * wide * high / (2.0 * (wide + high));
        if wide.min(high) + 2.0 * dist < 1.8 {
            return None;
        }
        if axis.0 < 0.0 {
            axis = axis * -1.0;
        }
        let dx = axis * (wide * 0.5 + dist);
        let dy = axis.normal() * (high * 0.5 + dist);
        let [sw, sh] = source.map(f32::from);
        let [max_x, max_y] = source.map(|side| f32::from(side.saturating_sub(1)));
        let quad = [
            center - dx - dy,
            center + dx - dy,
            center + dx + dy,
            center - dx + dy,
        ];
        let scaled = quad.map(|pt| {
            Point(
                (pt.0 * sw / scalar(width)).clamp(0.0, max_x),
                (pt.1 * sh / scalar(height)).clamp(0.0, max_y),
            )
        });
        let [a, b, c, d] = scaled;
        ((a - b).len().max((c - d).len()) >= 4.0 && (a - d).len().max((b - c).len()) >= 4.0)
            .then_some(scaled)
    }

    fn score(&mut self, width: usize, budget: &mut usize) -> VisionResult<f32> {
        let (mut left, mut right, mut top, mut bottom) = (width, 0, usize::MAX, 0);
        for &index in &self.stack {
            let col = index.checked_rem(width).ok_or(INVALID)?;
            left = left.min(col);
            right = right.max(col);
            let row = index - col;
            top = top.min(row);
            bottom = bottom.max(row);
        }
        let (mut sum, mut count) = (0.0, 0.0);
        for row in (top..=bottom).step_by(width) {
            *budget = budget.checked_sub(right - left + 1).ok_or(CAPACITY)?;
            let mut inside = false;
            for pos in row + left..=row + right {
                let flags = self.mask[pos];
                self.mask[pos] &= 3;
                if inside || flags & 4 != 0 {
                    let value = self.prob[pos];
                    sum += if value < 0.0 { sigmoid(value) } else { value };
                    count += 1.0;
                }
                inside ^= flags & 8 != 0;
            }
        }
        Ok(sum / count)
    }

    fn trace(&mut self, start: usize, width: usize, size: usize) -> VisionResult<()> {
        let adjacent = |pos: usize, dir: usize| {
            let dx = [-1, 0, 1, 1, 1, 0, -1, -1][dir];
            let dy = [-1, -1, -1, 0, 1, 1, 1, 0][dir];
            let col = pos.checked_rem(width)?;
            if col.checked_add_signed(dx)? >= width {
                return None;
            }
            let next = pos.checked_add_signed(dx + dy * isize::try_from(width).ok()?)?;
            (next < size).then_some(next)
        };
        self.stack.clear();
        self.stack.push(start);
        self.mask[start] = 2;
        while let Some(pos) = self.stack.pop() {
            for dir in 0..8 {
                if let Some(next) = adjacent(pos, dir)
                    && self.mask[next] == 1
                {
                    if self.stack.len() == LIMIT {
                        return Err(CAPACITY);
                    }
                    self.stack.push(next);
                    self.mask[next] = 2;
                }
            }
        }
        self.contour.clear();
        let (mut current, mut first, mut scan) = (start, None, 0);
        while let Some((dir, next)) = (0..8).find_map(|delta| {
            let dir = (scan + delta) & 7;
            let next = adjacent(current, dir)?;
            (self.mask[next] != 0).then_some((dir, next))
        }) {
            if current == start && first == Some(next) {
                break;
            }
            let _first = first.get_or_insert(next);
            if self.contour.len() == LIMIT {
                return Err(CAPACITY);
            }
            self.contour.push(Point(
                scalar(current.checked_rem(width).ok_or(INVALID)?),
                scalar(current.checked_div(width).ok_or(INVALID)?),
            ));
            self.stack.push(current);
            self.mask[current] |= 4;
            if !matches!(dir, 3 | 7) {
                self.mask[current.min(next)] ^= 8;
            }
            current = next;
            scan = (dir + 6) & 7;
        }
        Ok(())
    }
}

pub(crate) fn scalar(value: usize) -> f32 {
    f32::from(u16::try_from(value).unwrap_or(u16::MAX))
}

fn min_rect(hull: &[Point]) -> Option<(Point, Point, f32, f32)> {
    let mut supports = [0; 4];
    let mut best = None;
    let mut area = f32::INFINITY;
    for (idx, &pt) in hull.iter().enumerate() {
        let edge = hull.get(idx + 1).copied().unwrap_or(hull[0]) - pt;
        let axis = edge * (1.0 / edge.len());
        let normal = axis.normal();
        let mut bounds = [0.0; 4];
        for ((cursor, bound), dir) in
            supports
                .iter_mut()
                .zip(&mut bounds)
                .zip([axis, normal, axis * -1.0, normal * -1.0])
        {
            if idx == 0 {
                *cursor = (0..hull.len())
                    .max_by(|&a, &b| hull[a].dot(dir).total_cmp(&hull[b].dot(dir)))?;
            }
            loop {
                let next = if *cursor + 1 == hull.len() {
                    0
                } else {
                    *cursor + 1
                };
                if hull[next].dot(dir) <= hull[*cursor].dot(dir) {
                    break;
                }
                *cursor = next;
            }
            *bound = hull[*cursor].dot(dir);
        }
        let [right, bottom, left, top] = bounds;
        let wide = right + left;
        let high = bottom + top;
        if wide * high < area {
            area = wide * high;
            best = Some((
                Point(0.5, 0.5) + (axis * (right - left) + normal * (bottom - top)) * 0.5,
                axis,
                wide + 1.0,
                high + 1.0,
            ));
        }
    }
    best
}

pub(crate) fn dense_page(pixels: &[u8], width: usize, height: usize, channels: usize) -> bool {
    if width < 96 || height < 400 || height * 4 < width * 5 {
        return false;
    }
    let mut profile = [0.0_f32; 1536];
    let count = height.min(profile.len());
    let rows = &mut profile[..count];
    let stride = width * channels;
    let step = width.div_euclid(96).max(1) * channels;
    let delta = width.div_euclid(800).max(1) * channels;
    for (y, edge) in rows.iter_mut().enumerate() {
        let start = (y * height).div_euclid(count) * stride;
        let row = &pixels[start..start + stride];
        let energy: u16 = row
            .iter()
            .zip(&row[delta..])
            .step_by(step)
            .map(|(&a, &b)| u16::from(a.abs_diff(b)))
            .sum();
        *edge = f32::from(energy);
    }
    let mean = rows.iter().sum::<f32>() / scalar(count);
    let band = count.div_euclid(8);
    if mean < 120.0
        || rows
            .chunks_exact(band)
            .filter(|part| part.iter().sum::<f32>() >= mean * scalar(band) * 0.25)
            .count()
            < 6
    {
        return false;
    }
    for value in &mut *rows {
        *value = value.min(mean * 4.0) - mean;
    }
    let power = rows.iter().map(|val| val * val).sum::<f32>();
    if power < scalar(count) * mean * mean * 0.04 {
        return false;
    }
    let correlation = |lag| {
        rows.iter()
            .zip(&rows[lag..])
            .map(|(a, b)| a * b)
            .sum::<f32>()
            / power
    };
    let mut previous = correlation(3);
    let mut peak = correlation(4);
    let mut best = 0.0;
    let mut period = count;
    for lag in 4..=count.div_euclid(20) {
        let next = correlation(lag + 1);
        if peak > previous && peak >= next && peak >= 0.24 && peak > best * 1.15 {
            best = peak;
            period = lag;
        }
        previous = peak;
        peak = next;
    }
    count >= 50 * period
}
