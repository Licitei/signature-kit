use core::fmt::{Result as FmtResult, Write as _};
use std::collections::HashMap;

use signature_kit_pdf_core::failure::{Failure, Outcome};

const MAX_PIXELS: usize = 16_000_000;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
#[expect(
    clippy::exhaustive_enums,
    reason = "supported raw pixel layouts are a fixed closed catalog"
)]
pub enum PixelFormat {
    Grayscale,
    Rgb,
    Rgba,
}

impl PixelFormat {
    const fn channels(self) -> usize {
        match self {
            Self::Grayscale => 1,
            Self::Rgb => 3,
            Self::Rgba => 4,
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq)]
#[expect(
    clippy::exhaustive_structs,
    reason = "Sauvola and contour simplification configuration is a plain data struct"
)]
pub struct TraceConfig {
    pub dynamic_range: f64,
    pub min_contrast: f64,
    pub min_speck_pixels: usize,
    pub rdp_epsilon: f64,
    pub sauvola_k: f64,
    pub window_radius: usize,
}

impl Default for TraceConfig {
    #[inline]
    fn default() -> Self {
        Self {
            window_radius: 15,
            sauvola_k: 0.34_f64,
            dynamic_range: 128.0_f64,
            min_contrast: 12.0_f64,
            min_speck_pixels: 8,
            rdp_epsilon: 1.25_f64,
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
#[expect(
    clippy::exhaustive_structs,
    reason = "inclusive pixel bounding box has fixed coordinates"
)]
pub struct InkBounds {
    pub max_x: usize,
    pub max_y: usize,
    pub min_x: usize,
    pub min_y: usize,
}

impl InkBounds {
    #[must_use]
    #[inline]
    pub const fn height(&self) -> usize {
        self.max_y.saturating_sub(self.min_y).saturating_add(1)
    }

    #[must_use]
    #[inline]
    pub const fn width(&self) -> usize {
        self.max_x.saturating_sub(self.min_x).saturating_add(1)
    }
}

#[derive(Clone, Copy, Debug, PartialEq)]
#[expect(
    clippy::exhaustive_structs,
    reason = "2D ink contour point has fixed coordinates"
)]
pub struct InkPoint {
    pub x: f64,
    pub y: f64,
}

#[derive(Clone, Debug, PartialEq, Eq)]
#[expect(
    clippy::exhaustive_structs,
    reason = "cropped alpha bitmap result has a fixed field layout"
)]
pub struct InkMask {
    pub alpha: Vec<u8>,
    pub bounds: Option<InkBounds>,
    pub height: usize,
    pub width: usize,
}

#[derive(Clone, Debug, PartialEq)]
#[expect(
    clippy::exhaustive_structs,
    reason = "vectorized ink trace output has a fixed field layout"
)]
pub struct InkTrace {
    pub bounds: Option<InkBounds>,
    pub height: usize,
    pub ink_pixels: usize,
    pub polylines: Vec<Vec<InkPoint>>,
    pub width: usize,
}

impl InkTrace {
    #[must_use]
    #[expect(
        clippy::missing_inline_in_public_items,
        reason = "release LTO chooses inlining across crate boundaries"
    )]
    pub fn to_pdf_path(&self, target: [f64; 4]) -> String {
        let Some(bounds) = self.bounds else {
            return String::new();
        };
        let [target_x, target_y, target_width, target_height] = target;
        if target_width <= 0.0_f64 || target_height <= 0.0_f64 || self.polylines.is_empty() {
            return String::new();
        }
        let source_width = float_usize(bounds.width()).max(1.0_f64);
        let source_height = float_usize(bounds.height()).max(1.0_f64);
        let scale = (target_width / source_width).min(target_height / source_height);
        let offset_x = target_x + (target_width - source_width * scale) * 0.5_f64;
        let offset_y = target_y + (target_height - source_height * scale) * 0.5_f64;
        let mut out = String::new();
        for loop_points in &self.polylines {
            let Some(first) = loop_points.first() else {
                continue;
            };
            let first_x = offset_x + first.x * scale;
            let first_y = offset_y + (source_height - first.y) * scale;
            let _move: FmtResult = write!(out, "{first_x:.3} {first_y:.3} m ");
            for point in loop_points.iter().skip(1) {
                let px = offset_x + point.x * scale;
                let py = offset_y + (source_height - point.y) * scale;
                let _line: FmtResult = write!(out, "{px:.3} {py:.3} l ");
            }
            out.push_str("h\n");
        }
        if !out.is_empty() {
            out.push_str("f*\n");
        }
        out
    }
}

#[expect(
    clippy::as_conversions,
    clippy::cast_precision_loss,
    reason = "image dimensions and integral sums stay well within f64 exact range"
)]
const fn float_u64(value: u64) -> f64 {
    value as f64
}

#[expect(
    clippy::as_conversions,
    clippy::cast_precision_loss,
    reason = "image coordinates stay well below 2^52"
)]
const fn float_usize(value: usize) -> f64 {
    value as f64
}

#[expect(
    clippy::as_conversions,
    clippy::cast_possible_truncation,
    clippy::cast_sign_loss,
    reason = "alpha values are clamped to 0.0..=255.0 before truncation"
)]
const fn byte_from_f64(value: f64) -> u8 {
    value as u8
}

fn validate_config(config: &TraceConfig) -> Outcome<()> {
    if config.window_radius == 0
        || !config.sauvola_k.is_finite()
        || !config.dynamic_range.is_finite()
        || config.dynamic_range <= 0.0_f64
        || !config.min_contrast.is_finite()
        || config.min_contrast < 0.0_f64
        || !config.rdp_epsilon.is_finite()
        || config.rdp_epsilon < 0.0_f64
    {
        return Err(Failure::request("Invalid ink trace configuration"));
    }
    Ok(())
}

fn to_grayscale(
    pixels: &[u8],
    width: usize,
    height: usize,
    format: PixelFormat,
) -> Outcome<Vec<u8>> {
    if width == 0 || height == 0 {
        return Err(Failure::request("Image dimensions must be positive"));
    }
    let count = width
        .checked_mul(height)
        .filter(|&total| total <= MAX_PIXELS)
        .ok_or_else(|| Failure::limit("Image exceeds ink trace pixel budget"))?;
    let stride = format.channels();
    let expected = count
        .checked_mul(stride)
        .ok_or_else(|| Failure::limit("Image buffer size overflow"))?;
    if pixels.len() < expected {
        return Err(Failure::request("Image buffer shorter than dimensions"));
    }
    match format {
        PixelFormat::Grayscale => Ok(pixels.get(..count).unwrap_or_default().to_vec()),
        PixelFormat::Rgb | PixelFormat::Rgba => {
            let mut luma = Vec::with_capacity(count);
            for chunk in pixels
                .get(..expected)
                .unwrap_or_default()
                .chunks_exact(stride)
            {
                let red = u32::from(chunk.first().copied().unwrap_or(0));
                let green = u32::from(chunk.get(1).copied().unwrap_or(0));
                let blue = u32::from(chunk.get(2).copied().unwrap_or(0));
                let gray = (red
                    .saturating_mul(77)
                    .saturating_add(green.saturating_mul(150))
                    .saturating_add(blue.saturating_mul(29))
                    .saturating_add(128))
                    >> 8_u32;
                luma.push(u8::try_from(gray.min(255)).unwrap_or(255));
            }
            Ok(luma)
        }
    }
}

fn sauvola_binarize(
    luma: &[u8],
    width: usize,
    height: usize,
    config: &TraceConfig,
) -> (Vec<bool>, Vec<f64>) {
    let row_stride = width.saturating_add(1);
    let table_len = row_stride.saturating_mul(height.saturating_add(1));
    let mut sum = vec![0_u64; table_len];
    let mut sum_sq = vec![0_u64; table_len];

    for row in 0..height {
        let mut row_sum = 0_u64;
        let mut row_sq = 0_u64;
        let src_offset = row.saturating_mul(width);
        let prev_offset = row.saturating_mul(row_stride);
        let curr_offset = row.saturating_add(1).saturating_mul(row_stride);
        for column in 0..width {
            let value = u64::from(
                luma.get(src_offset.saturating_add(column))
                    .copied()
                    .unwrap_or(255),
            );
            row_sum = row_sum.saturating_add(value);
            row_sq = row_sq.saturating_add(value.saturating_mul(value));
            let col_next = column.saturating_add(1);
            let above_sum = sum
                .get(prev_offset.saturating_add(col_next))
                .copied()
                .unwrap_or(0);
            let above_sq = sum_sq
                .get(prev_offset.saturating_add(col_next))
                .copied()
                .unwrap_or(0);
            if let Some(slot) = sum.get_mut(curr_offset.saturating_add(col_next)) {
                *slot = above_sum.saturating_add(row_sum);
            }
            if let Some(slot) = sum_sq.get_mut(curr_offset.saturating_add(col_next)) {
                *slot = above_sq.saturating_add(row_sq);
            }
        }
    }

    let radius = config.window_radius;
    let total = width.saturating_mul(height);
    let mut mask = vec![false; total];
    let mut means = vec![255.0_f64; total];
    let last_col = width.saturating_sub(1);
    let last_row = height.saturating_sub(1);

    for row in 0..height {
        let y0 = row.saturating_sub(radius);
        let y1 = row.saturating_add(radius).min(last_row);
        let top_row = y0.saturating_mul(row_stride);
        let bot_row = y1.saturating_add(1).saturating_mul(row_stride);
        let dst_row = row.saturating_mul(width);
        for column in 0..width {
            let x0 = column.saturating_sub(radius);
            let x1 = column.saturating_add(radius).min(last_col);
            let right_col = x1.saturating_add(1);
            let box_sum = rect_integral(&sum, top_row, bot_row, x0, right_col);
            let box_sq = rect_integral(&sum_sq, top_row, bot_row, x0, right_col);
            let area = x1
                .saturating_sub(x0)
                .saturating_add(1)
                .saturating_mul(y1.saturating_sub(y0).saturating_add(1))
                .max(1);
            let denom = float_usize(area);
            let mean = float_u64(box_sum) / denom;
            let variance = (float_u64(box_sq) / denom - mean * mean).max(0.0_f64);
            let std_dev = variance.sqrt();
            let threshold =
                mean * (1.0_f64 + config.sauvola_k * (std_dev / config.dynamic_range - 1.0_f64));
            let index = dst_row.saturating_add(column);
            let pixel = f64::from(luma.get(index).copied().unwrap_or(255));
            if let Some(mean_slot) = means.get_mut(index) {
                *mean_slot = mean;
            }
            if pixel < threshold
                && mean - pixel >= config.min_contrast
                && let Some(mask_slot) = mask.get_mut(index)
            {
                *mask_slot = true;
            }
        }
    }

    (mask, means)
}

fn rect_integral(
    table: &[u64],
    top_row: usize,
    bot_row: usize,
    left_col: usize,
    right_col: usize,
) -> u64 {
    let bottom_right = table
        .get(bot_row.saturating_add(right_col))
        .copied()
        .unwrap_or(0);
    let top_right = table
        .get(top_row.saturating_add(right_col))
        .copied()
        .unwrap_or(0);
    let bottom_left = table
        .get(bot_row.saturating_add(left_col))
        .copied()
        .unwrap_or(0);
    let top_left = table
        .get(top_row.saturating_add(left_col))
        .copied()
        .unwrap_or(0);
    bottom_right
        .saturating_add(top_left)
        .saturating_sub(top_right)
        .saturating_sub(bottom_left)
}

fn remove_small_specks(mask: &mut [bool], width: usize, height: usize, min_pixels: usize) {
    if min_pixels <= 1 {
        return;
    }
    let total = width.saturating_mul(height);
    let mut visited = vec![false; total];
    let mut stack = Vec::new();
    let mut component = Vec::new();
    let offsets: [(isize, isize); 8] = [
        (-1, -1),
        (0, -1),
        (1, -1),
        (-1, 0),
        (1, 0),
        (-1, 1),
        (0, 1),
        (1, 1),
    ];

    for start in 0..total {
        if !mask.get(start).copied().unwrap_or(false) || visited.get(start).copied().unwrap_or(true)
        {
            continue;
        }
        stack.clear();
        component.clear();
        stack.push(start);
        if let Some(slot) = visited.get_mut(start) {
            *slot = true;
        }
        while let Some(current) = stack.pop() {
            component.push(current);
            let col = current.checked_rem(width).unwrap_or(0);
            let row = current.checked_div(width).unwrap_or(0);
            for (dx, dy) in offsets {
                let Some(next_col) = col.checked_add_signed(dx) else {
                    continue;
                };
                let Some(next_row) = row.checked_add_signed(dy) else {
                    continue;
                };
                if next_col >= width || next_row >= height {
                    continue;
                }
                let neighbor = next_row.saturating_mul(width).saturating_add(next_col);
                if mask.get(neighbor).copied().unwrap_or(false)
                    && !visited.get(neighbor).copied().unwrap_or(true)
                {
                    if let Some(slot) = visited.get_mut(neighbor) {
                        *slot = true;
                    }
                    stack.push(neighbor);
                }
            }
        }
        if component.len() < min_pixels {
            for &pixel in &component {
                if let Some(slot) = mask.get_mut(pixel) {
                    *slot = false;
                }
            }
        }
    }
}

fn tight_bounds(mask: &[bool], width: usize, height: usize) -> (Option<InkBounds>, usize) {
    let mut min_x = usize::MAX;
    let mut min_y = usize::MAX;
    let mut max_x = 0_usize;
    let mut max_y = 0_usize;
    let mut count = 0_usize;
    for row in 0..height {
        let row_offset = row.saturating_mul(width);
        for column in 0..width {
            if mask
                .get(row_offset.saturating_add(column))
                .copied()
                .unwrap_or(false)
            {
                count = count.saturating_add(1);
                min_x = min_x.min(column);
                min_y = min_y.min(row);
                max_x = max_x.max(column);
                max_y = max_y.max(row);
            }
        }
    }
    let bounds = (count > 0).then_some(InkBounds {
        max_x,
        max_y,
        min_x,
        min_y,
    });
    (bounds, count)
}

fn is_ink(mask: &[bool], width: usize, height: usize, col: isize, row: isize) -> bool {
    let (Ok(column), Ok(line)) = (usize::try_from(col), usize::try_from(row)) else {
        return false;
    };
    if column >= width || line >= height {
        return false;
    }
    mask.get(line.saturating_mul(width).saturating_add(column))
        .copied()
        .unwrap_or(false)
}

fn point_segment_distance_sq(point: InkPoint, start: InkPoint, end: InkPoint) -> f64 {
    let dx = end.x - start.x;
    let dy = end.y - start.y;
    let len_sq = dx * dx + dy * dy;
    if len_sq <= 1e-12_f64 {
        let px = point.x - start.x;
        let py = point.y - start.y;
        return px * px + py * py;
    }
    let proj = (((point.x - start.x) * dx + (point.y - start.y) * dy) / len_sq).clamp(0.0, 1.0);
    let closest_x = start.x + proj * dx;
    let closest_y = start.y + proj * dy;
    let rx = point.x - closest_x;
    let ry = point.y - closest_y;
    rx * rx + ry * ry
}

#[must_use]
#[expect(
    clippy::missing_inline_in_public_items,
    reason = "release LTO chooses inlining across crate boundaries"
)]
pub fn ramer_douglas_peucker(points: &[InkPoint], epsilon: f64) -> Vec<InkPoint> {
    if points.len() <= 2 {
        return points.to_vec();
    }
    let eps_sq = epsilon.max(0.0_f64) * epsilon.max(0.0_f64);
    let mut keep = vec![false; points.len()];
    if let Some(first) = keep.first_mut() {
        *first = true;
    }
    if let Some(last) = keep.last_mut() {
        *last = true;
    }
    let mut ranges = vec![(0_usize, points.len().saturating_sub(1))];
    while let Some((start, end)) = ranges.pop() {
        if end <= start.saturating_add(1) {
            continue;
        }
        let (Some(&first), Some(&last)) = (points.get(start), points.get(end)) else {
            continue;
        };
        let mut max_dist_sq = -1.0_f64;
        let mut split = start;
        for index in start.saturating_add(1)..end {
            let Some(&candidate) = points.get(index) else {
                continue;
            };
            let dist_sq = point_segment_distance_sq(candidate, first, last);
            if dist_sq > max_dist_sq {
                max_dist_sq = dist_sq;
                split = index;
            }
        }
        if max_dist_sq > eps_sq {
            if let Some(slot) = keep.get_mut(split) {
                *slot = true;
            }
            ranges.push((start, split));
            ranges.push((split, end));
        }
    }
    points
        .iter()
        .zip(keep.iter())
        .filter_map(|(&point, &kept)| kept.then_some(point))
        .collect()
}

fn prune_collinear_loop(vertices: &[(usize, usize)]) -> Vec<(usize, usize)> {
    let count = vertices.len();
    if count <= 3 {
        return vertices.to_vec();
    }
    let mut pruned = Vec::with_capacity(count);
    for index in 0..count {
        let prev = vertices
            .get(
                index
                    .checked_sub(1)
                    .unwrap_or_else(|| count.saturating_sub(1)),
            )
            .copied()
            .unwrap_or((0, 0));
        let curr = vertices.get(index).copied().unwrap_or((0, 0));
        let next = vertices
            .get(index.saturating_add(1).checked_rem(count).unwrap_or(0))
            .copied()
            .unwrap_or((0, 0));
        let dx1 = float_usize(curr.0) - float_usize(prev.0);
        let dy1 = float_usize(curr.1) - float_usize(prev.1);
        let dx2 = float_usize(next.0) - float_usize(curr.0);
        let dy2 = float_usize(next.1) - float_usize(curr.1);
        if (dx1 * dy2 - dy1 * dx2).abs() > 1e-9_f64 {
            pruned.push(curr);
        }
    }
    if pruned.len() >= 3 {
        pruned
    } else {
        vertices.to_vec()
    }
}

fn simplify_closed_loop(vertices: &[(usize, usize)], epsilon: f64) -> Vec<InkPoint> {
    let pruned = prune_collinear_loop(vertices);
    let points: Vec<InkPoint> = pruned
        .iter()
        .map(|&(px, py)| InkPoint {
            x: float_usize(px),
            y: float_usize(py),
        })
        .collect();
    if points.len() <= 3 || epsilon <= 0.0_f64 {
        return points;
    }
    let Some(&origin) = points.first() else {
        return Vec::new();
    };
    let mut farthest_index = 1_usize;
    let mut farthest_dist_sq = -1.0_f64;
    for (index, &candidate) in points.iter().enumerate().skip(1) {
        let dx = candidate.x - origin.x;
        let dy = candidate.y - origin.y;
        let dist_sq = dx * dx + dy * dy;
        if dist_sq > farthest_dist_sq {
            farthest_dist_sq = dist_sq;
            farthest_index = index;
        }
    }
    let first_half = points.get(..=farthest_index).unwrap_or_default();
    let mut second_half = points.get(farthest_index..).unwrap_or_default().to_vec();
    second_half.push(origin);

    let simplified_first = ramer_douglas_peucker(first_half, epsilon);
    let simplified_second = ramer_douglas_peucker(&second_half, epsilon);
    let mut combined = Vec::with_capacity(
        simplified_first
            .len()
            .saturating_add(simplified_second.len()),
    );
    combined.extend_from_slice(&simplified_first);
    if simplified_second.len() > 2
        && let Some(middle) = simplified_second.get(1..simplified_second.len().saturating_sub(1))
    {
        combined.extend_from_slice(middle);
    }
    if combined.len() >= 3 {
        combined
    } else {
        points
    }
}

const fn direction_rank(from: (usize, usize), to: (usize, usize)) -> u8 {
    if to.0 > from.0 {
        0
    } else if to.1 > from.1 {
        1
    } else if to.0 < from.0 {
        2
    } else {
        3
    }
}

fn trace_contours(
    mask: &[bool],
    width: usize,
    height: usize,
    bounds: InkBounds,
    epsilon: f64,
) -> Vec<Vec<InkPoint>> {
    let mut outgoing: HashMap<(usize, usize), Vec<(usize, usize)>> = HashMap::new();
    let mut keys: Vec<(usize, usize)> = Vec::new();
    let mut add_edge = |from: (usize, usize), to: (usize, usize)| {
        let entry = outgoing.entry(from).or_insert_with(|| {
            keys.push(from);
            Vec::new()
        });
        entry.push(to);
    };

    for row in bounds.min_y..=bounds.max_y {
        let local_y = row.saturating_sub(bounds.min_y);
        let row_i = isize::try_from(row).unwrap_or(0);
        let row_offset = row.saturating_mul(width);
        for column in bounds.min_x..=bounds.max_x {
            if !mask
                .get(row_offset.saturating_add(column))
                .copied()
                .unwrap_or(false)
            {
                continue;
            }
            let local_x = column.saturating_sub(bounds.min_x);
            let col_i = isize::try_from(column).unwrap_or(0);
            if !is_ink(mask, width, height, col_i, row_i.saturating_sub(1)) {
                add_edge((local_x, local_y), (local_x.saturating_add(1), local_y));
            }
            if !is_ink(mask, width, height, col_i.saturating_add(1), row_i) {
                add_edge(
                    (local_x.saturating_add(1), local_y),
                    (local_x.saturating_add(1), local_y.saturating_add(1)),
                );
            }
            if !is_ink(mask, width, height, col_i, row_i.saturating_add(1)) {
                add_edge(
                    (local_x.saturating_add(1), local_y.saturating_add(1)),
                    (local_x, local_y.saturating_add(1)),
                );
            }
            if !is_ink(mask, width, height, col_i.saturating_sub(1), row_i) {
                add_edge((local_x, local_y.saturating_add(1)), (local_x, local_y));
            }
        }
    }

    keys.sort_unstable();
    let mut polylines = Vec::new();
    for start in keys {
        while let Some(first_next) = outgoing.get_mut(&start).and_then(Vec::pop) {
            let mut loop_vertices = vec![start];
            let mut prev = start;
            let mut curr = first_next;
            let mut guard = 0_usize;
            while curr != start && guard < 2_000_000 {
                guard = guard.saturating_add(1);
                loop_vertices.push(curr);
                let incoming_dir = direction_rank(prev, curr);
                let Some(candidates) = outgoing.get_mut(&curr) else {
                    break;
                };
                if candidates.is_empty() {
                    break;
                }
                let best_index = if candidates.len() == 1 {
                    0
                } else {
                    let preferred = incoming_dir.wrapping_add(1) & 3;
                    candidates
                        .iter()
                        .position(|&next| direction_rank(curr, next) == preferred)
                        .unwrap_or(0)
                };
                let next = candidates.swap_remove(best_index);
                prev = curr;
                curr = next;
            }
            if loop_vertices.len() >= 3 {
                polylines.push(simplify_closed_loop(&loop_vertices, epsilon));
            }
        }
    }
    polylines
}

#[expect(
    clippy::missing_errors_doc,
    reason = "errors are returned through the crate Outcome contract"
)]
#[expect(
    clippy::missing_inline_in_public_items,
    reason = "release LTO chooses inlining across crate boundaries"
)]
pub fn trace_signature(
    pixels: &[u8],
    width: usize,
    height: usize,
    format: PixelFormat,
    config: &TraceConfig,
) -> Outcome<InkTrace> {
    validate_config(config)?;
    let luma = to_grayscale(pixels, width, height, format)?;
    let (mut mask, _) = sauvola_binarize(&luma, width, height, config);
    remove_small_specks(&mut mask, width, height, config.min_speck_pixels);
    let (bounds, ink_pixels) = tight_bounds(&mask, width, height);
    let polylines = bounds.map_or_else(Vec::new, |box_bounds| {
        trace_contours(&mask, width, height, box_bounds, config.rdp_epsilon)
    });
    Ok(InkTrace {
        bounds,
        height,
        ink_pixels,
        polylines,
        width,
    })
}

#[expect(
    clippy::missing_errors_doc,
    reason = "errors are returned through the crate Outcome contract"
)]
#[expect(
    clippy::missing_inline_in_public_items,
    reason = "release LTO chooses inlining across crate boundaries"
)]
pub fn extract_alpha_mask(
    pixels: &[u8],
    width: usize,
    height: usize,
    format: PixelFormat,
    config: &TraceConfig,
) -> Outcome<InkMask> {
    validate_config(config)?;
    let luma = to_grayscale(pixels, width, height, format)?;
    let (mut mask, means) = sauvola_binarize(&luma, width, height, config);
    remove_small_specks(&mut mask, width, height, config.min_speck_pixels);
    let (bounds, _) = tight_bounds(&mask, width, height);
    let Some(box_bounds) = bounds else {
        return Ok(InkMask {
            alpha: Vec::new(),
            bounds: None,
            height: 0,
            width: 0,
        });
    };
    let out_width = box_bounds.width();
    let out_height = box_bounds.height();
    let mut alpha = vec![0_u8; out_width.saturating_mul(out_height)];
    for local_y in 0..out_height {
        let src_y = box_bounds.min_y.saturating_add(local_y);
        let src_row = src_y.saturating_mul(width);
        let dst_row = local_y.saturating_mul(out_width);
        for local_x in 0..out_width {
            let src_x = box_bounds.min_x.saturating_add(local_x);
            let src_index = src_row.saturating_add(src_x);
            if !mask.get(src_index).copied().unwrap_or(false) {
                continue;
            }
            let mean = means
                .get(src_index)
                .copied()
                .unwrap_or(255.0_f64)
                .max(1.0_f64);
            let pixel = f64::from(luma.get(src_index).copied().unwrap_or(0));
            let strength = ((mean - pixel) / mean * 1.4_f64).clamp(0.25_f64, 1.0_f64);
            if let Some(slot) = alpha.get_mut(dst_row.saturating_add(local_x)) {
                *slot = byte_from_f64((strength * 255.0_f64).round().clamp(1.0_f64, 255.0_f64));
            }
        }
    }
    Ok(InkMask {
        alpha,
        bounds: Some(box_bounds),
        height: out_height,
        width: out_width,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn synthetic_shadow_signature(width: usize, height: usize) -> Vec<u8> {
        let mut pixels = vec![0_u8; width.saturating_mul(height)];
        for row in 0..height {
            for col in 0..width {
                let shadow = 242.0_f64 - 135.0_f64 * (float_usize(col) / float_usize(width));
                let mut value = shadow;
                if (24..=176).contains(&col) {
                    let wave = 40.0_f64 + 14.0_f64 * (float_usize(col) * 0.08_f64).sin();
                    if (float_usize(row) - wave).abs() <= 2.4_f64 {
                        value = (shadow - 110.0_f64).max(12.0_f64);
                    }
                }
                if (col == 5 && row == 5) || (col == 190 && row == 70) {
                    value = 10.0_f64;
                }
                pixels[row.saturating_mul(width).saturating_add(col)] =
                    byte_from_f64(value.clamp(0.0_f64, 255.0_f64));
            }
        }
        pixels
    }

    #[test]
    fn extracts_clean_ink_from_uneven_shadow_removes_specks_and_simplifies() {
        let width = 200;
        let height = 80;
        let photo = synthetic_shadow_signature(width, height);
        let config = TraceConfig::default();

        let traced =
            trace_signature(&photo, width, height, PixelFormat::Grayscale, &config).unwrap();
        let bounds = traced.bounds.expect("signature stroke must be detected");
        assert!((20..=28).contains(&bounds.min_x), "{bounds:?}");
        assert!((172..=180).contains(&bounds.max_x), "{bounds:?}");
        assert!(bounds.min_y >= 20 && bounds.max_y <= 60, "{bounds:?}");
        assert!(traced.ink_pixels > 400);
        assert_ne!(traced.polylines.len(), 0);

        let total_vertices: usize = traced.polylines.iter().map(Vec::len).sum();
        assert!((6..200).contains(&total_vertices), "{total_vertices}");

        let pdf_path = traced.to_pdf_path([50.0_f64, 100.0_f64, 180.0_f64, 60.0_f64]);
        assert!(pdf_path.contains(" m "));
        assert!(pdf_path.contains(" l "));
        assert!(pdf_path.ends_with("f*\n"));

        let mask =
            extract_alpha_mask(&photo, width, height, PixelFormat::Grayscale, &config).unwrap();
        assert_eq!(mask.bounds, Some(bounds));
        assert_eq!(mask.width, bounds.width());
        assert_eq!(mask.height, bounds.height());
        let transparent_count = mask.alpha.iter().fold(0_usize, |acc, &alpha| {
            acc.saturating_add(usize::from(alpha == 0))
        });
        let ink_count = mask.alpha.iter().fold(0_usize, |acc, &alpha| {
            acc.saturating_add(usize::from(alpha > 0))
        });
        assert!(transparent_count > 0);
        assert_eq!(ink_count, traced.ink_pixels);
    }

    #[test]
    fn uniform_shadow_gradient_without_ink_produces_empty_trace() {
        let width = 120_usize;
        let height = 60_usize;
        let mut pixels = vec![0_u8; width.saturating_mul(height).saturating_mul(3)];
        for row in 0..height {
            for col in 0..width {
                let gray = byte_from_f64(245.0_f64 - 140.0_f64 * (float_usize(col) / 120.0_f64));
                let offset = row
                    .saturating_mul(width)
                    .saturating_add(col)
                    .saturating_mul(3);
                pixels[offset] = gray;
                pixels[offset.saturating_add(1)] = gray;
                pixels[offset.saturating_add(2)] = gray;
            }
        }
        let traced = trace_signature(
            &pixels,
            width,
            height,
            PixelFormat::Rgb,
            &TraceConfig::default(),
        )
        .unwrap();
        assert_eq!(traced.bounds, None);
        assert_eq!(traced.ink_pixels, 0);
        assert_eq!(traced.polylines.len(), 0);
        assert_eq!(
            traced.to_pdf_path([0.0_f64, 0.0_f64, 100.0_f64, 50.0_f64]),
            ""
        );
    }

    #[test]
    fn ramer_douglas_peucker_collapses_collinear_and_preserves_corners() {
        let line = vec![
            InkPoint {
                x: 0.0_f64,
                y: 0.0_f64,
            },
            InkPoint {
                x: 5.0_f64,
                y: 0.1_f64,
            },
            InkPoint {
                x: 10.0_f64,
                y: 0.0_f64,
            },
            InkPoint {
                x: 10.0_f64,
                y: 10.0_f64,
            },
            InkPoint {
                x: 15.0_f64,
                y: 10.1_f64,
            },
            InkPoint {
                x: 20.0_f64,
                y: 10.0_f64,
            },
        ];
        let simplified = ramer_douglas_peucker(&line, 0.5_f64);
        assert_eq!(simplified.len(), 4);
        assert_eq!(
            simplified[0],
            InkPoint {
                x: 0.0_f64,
                y: 0.0_f64
            }
        );
        assert_eq!(
            simplified[1],
            InkPoint {
                x: 10.0_f64,
                y: 0.0_f64
            }
        );
        assert_eq!(
            simplified[2],
            InkPoint {
                x: 10.0_f64,
                y: 10.0_f64
            }
        );
        assert_eq!(
            simplified[3],
            InkPoint {
                x: 20.0_f64,
                y: 10.0_f64
            }
        );
    }
}
