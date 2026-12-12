#![expect(
    clippy::arithmetic_side_effects,
    clippy::indexing_slicing,
    clippy::integer_division,
    clippy::integer_division_remainder_used,
    reason = "sample arithmetic is bounded by the validated raster size and 8-bit sample ranges"
)]

use core::f64::consts::{LN_2, SQRT_2};
use core::mem;
use signature_kit_pdf_core::num::sort_total;

use crate::photo::{Adjustments, Layout, Raster};

const FIXED: u32 = 8;
const COMPOSITE_BITS: u32 = 22;
const IDENTITY: [u8; 256] = identity();
const LUMA: [i32; 3] = [54, 183, 19];
const MAX_CURVE_POINTS: usize = 16;
const RECIPROCAL_BITS: u32 = 18;
const VIGNETTE_BITS: u32 = 6;
const VIGNETTE_SCALE: f64 = 65_536.0_f64;

#[derive(Clone, Copy, Debug)]
enum Blend {
    Replace,
    Sharpen(i32),
}

#[derive(Debug)]
struct Curve {
    points: Vec<[f64; 2]>,
    tangents: Vec<f64>,
}

impl Curve {
    fn eval(&self, x: f64) -> f64 {
        let (Some(first), Some(last)) = (self.points.first(), self.points.last()) else {
            return x;
        };
        if x <= first[0] {
            return first[1];
        }
        if x >= last[0] {
            return last[1];
        }
        let index = self
            .points
            .iter()
            .rposition(|point| point[0] <= x)
            .unwrap_or(0)
            .min(self.points.len() - 2);
        let [x0, y0] = self.points[index];
        let [x1, y1] = self.points[index + 1];
        let span = x1 - x0;
        let progress = (x - x0) / span;
        let t2 = progress * progress;
        let t3 = t2 * progress;
        let value = (2.0_f64 * t3 - 3.0_f64 * t2 + 1.0_f64) * y0
            + (t3 - 2.0_f64 * t2 + progress) * span * self.tangents[index]
            + (3.0_f64 * t2 - 2.0_f64 * t3) * y1
            + (t3 - t2) * span * self.tangents[index + 1];
        clamp_unit(value)
    }

    fn new(raw: &[[f64; 2]]) -> Option<Self> {
        let mut points: Vec<[f64; 2]> = raw
            .iter()
            .take(MAX_CURVE_POINTS)
            .filter(|point| point[0].is_finite() && point[1].is_finite())
            .map(|point| [clamp_unit(point[0]), clamp_unit(point[1])])
            .collect();
        sort_total(&mut points, &|left, right| left[0].total_cmp(&right[0]));
        points.dedup_by(|later, earlier| later[0] <= earlier[0]);
        if points.len() < 2 {
            return None;
        }
        let secants: Vec<f64> = points
            .windows(2)
            .map(|pair| (pair[1][1] - pair[0][1]) / (pair[1][0] - pair[0][0]))
            .collect();
        let count = points.len();
        let mut tangents = vec![0.0_f64; count];
        tangents[0] = secants[0];
        tangents[count - 1] = secants[count - 2];
        for index in 1..count - 1 {
            let (before, after) = (secants[index - 1], secants[index]);
            tangents[index] = if before * after <= 0.0_f64 {
                0.0_f64
            } else {
                f64::midpoint(before, after)
            };
        }
        for (index, &secant) in secants.iter().enumerate() {
            if secant.abs() <= f64::EPSILON {
                tangents[index] = 0.0_f64;
                tangents[index + 1] = 0.0_f64;
                continue;
            }
            let alpha = tangents[index] / secant;
            let beta = tangents[index + 1] / secant;
            let norm = alpha * alpha + beta * beta;
            if norm > 9.0_f64 {
                let scale = 3.0_f64 / norm.sqrt();
                tangents[index] = scale * alpha * secant;
                tangents[index + 1] = scale * beta * secant;
            }
        }
        Some(Self { points, tangents })
    }
}

#[derive(Debug)]
struct Plan {
    blur: [usize; 3],
    edges: i32,
    posterize: Option<[u8; 256]>,
    saturation: i32,
    sharpen: (i32, [usize; 3]),
    tone: Option<[[u8; 3]; 256]>,
    tones: [u8; 256],
    vignette: Option<Vec<u32>>,
}

impl Plan {
    fn identity(&self) -> bool {
        self.blur == [0; 3]
            && (self.sharpen.0 == 0 || self.sharpen.1 == [0; 3])
            && self.edges == 0
            && self
                .tones
                .iter()
                .zip(0_u8..=255)
                .all(|(&out, input)| out == input)
            && self.saturation == 256
            && self.tone.is_none()
            && self.vignette.is_none()
            && self.posterize.is_none()
    }

    fn new(adjustments: &Adjustments) -> Self {
        let defaults = Adjustments::default();
        let sharpen_amount = clean(
            adjustments.sharpen[0],
            defaults.sharpen[0],
            0.0_f64,
            4.0_f64,
        );
        let sharpen_radius = clean(
            adjustments.sharpen[1],
            defaults.sharpen[1],
            0.5_f64,
            8.0_f64,
        );
        let saturation = clean(
            adjustments.saturation,
            defaults.saturation,
            -1.0_f64,
            1.0_f64,
        );
        let posterize = match adjustments.posterize {
            0 => None,
            levels => Some(posterize_table(levels.clamp(2, 64))),
        };
        Self {
            blur: boxes(clean(adjustments.blur, defaults.blur, 0.0_f64, 16.0_f64)),
            edges: fixed(clean(adjustments.edges, defaults.edges, 0.0_f64, 1.0_f64) * 256.0_f64),
            posterize,
            saturation: if adjustments.grayscale {
                0_i32
            } else {
                fixed((1.0_f64 + saturation) * 256.0_f64)
            },
            sharpen: (fixed(sharpen_amount * 256.0_f64), boxes(sharpen_radius)),
            tone: tone_table(&adjustments.tone),
            tones: tone_curve(adjustments, &defaults),
            vignette: vignette_table(adjustments.vignette, defaults.vignette),
        }
    }
}

#[derive(Clone, Copy, Debug)]
struct Size {
    channels: usize,
    height: usize,
    width: usize,
}

pub(crate) fn apply(raster: &mut Raster, adjustments: &Adjustments) {
    let channels = raster.layout.channels();
    let (Ok(width), Ok(height)) = (
        usize::try_from(raster.width),
        usize::try_from(raster.height),
    ) else {
        return;
    };
    if width == 0
        || height == 0
        || width
            .checked_mul(height)
            .and_then(|pixels| pixels.checked_mul(channels))
            != Some(raster.samples.len())
    {
        return;
    }
    let plan = Plan::new(adjustments);
    if plan.identity() {
        return;
    }
    let alpha = raster.layout.alpha();
    let colors = channels - usize::from(alpha);
    let size = Size {
        channels,
        height,
        width,
    };
    if plan.blur != [0_usize; 3] {
        blur(&mut raster.samples, size, colors, plan.blur, Blend::Replace);
    }
    if plan.sharpen.0 != 0_i32 && plan.sharpen.1 != [0_usize; 3] {
        blur(
            &mut raster.samples,
            size,
            colors,
            plan.sharpen.1,
            Blend::Sharpen(plan.sharpen.0),
        );
    }
    pointwise(raster, size, &plan);
}

fn running_blur(samples: &[u8], size: Size, radii: [usize; 3]) -> Vec<u8> {
    let row_len = size.width * size.channels;
    let mut current = samples.to_vec();
    let mut scratch = vec![0_u8; row_len];
    for row in current.chunks_exact_mut(row_len) {
        for &radius in &radii {
            if radius != 0 {
                match size.channels {
                    1 => horizontal::<1>(row, &mut scratch, radius),
                    2 => horizontal::<2>(row, &mut scratch, radius),
                    3 => horizontal::<3>(row, &mut scratch, radius),
                    _ => horizontal::<4>(row, &mut scratch, radius),
                }
            }
        }
    }
    let mut other = vec![0_u8; current.len()];
    let mut sums = vec![0_u16; row_len];
    for &radius in &radii {
        if radius != 0 {
            vertical(&current, &mut other, &mut sums, size.height, radius);
            mem::swap(&mut current, &mut other);
        }
    }
    current
}

fn blur(samples: &mut [u8], size: Size, colors: usize, radii: [usize; 3], blend: Blend) {
    let channels = size.channels;
    let row_len = size.width * channels;
    let kernel = composite(radii);
    let total: u32 = kernel.iter().map(|&weight| u32::from(weight)).sum();
    if total * 255 > u32::from(u16::MAX) {
        let soft = running_blur(samples, size, radii);
        for (target, soft_row) in samples
            .chunks_exact_mut(row_len)
            .zip(soft.chunks_exact(row_len))
        {
            combine(target, soft_row, channels, colors, blend);
        }
        return;
    }
    let reach = kernel.len() / 2;
    let Some((&center, flank)) = kernel[reach..].split_first() else {
        return;
    };
    let inverse = ((1_u32 << COMPOSITE_BITS) + total / 2) / total;
    let margin = reach * channels;
    let taps = kernel.len();
    let last = size.height - 1;
    let mut padded = vec![0_u8; row_len + 2 * margin];
    let mut sums = vec![0_u16; row_len];
    let mut ring = vec![0_u8; taps * row_len];
    let mut soft = vec![0_u8; row_len];
    let mut produced = 0_usize;
    for y in 0..size.height {
        while produced <= (y + reach).min(last) {
            let row = &samples[produced * row_len..(produced + 1) * row_len];
            let (head, rest) = padded.split_at_mut(margin);
            let (middle, tail) = rest.split_at_mut(row_len);
            for pixel in head.chunks_exact_mut(channels) {
                pixel.copy_from_slice(&row[..channels]);
            }
            middle.copy_from_slice(row);
            for pixel in tail.chunks_exact_mut(channels) {
                pixel.copy_from_slice(&row[row_len - channels..]);
            }
            for (sum, &value) in sums.iter_mut().zip(row) {
                *sum = center * u16::from(value);
            }
            for (distance, &weight) in (1..).zip(flank) {
                let left = &padded[margin - distance * channels..][..row_len];
                let right = &padded[margin + distance * channels..][..row_len];
                for ((sum, &low), &high) in sums.iter_mut().zip(left).zip(right) {
                    *sum += weight * (u16::from(low) + u16::from(high));
                }
            }
            let slot = produced % taps * row_len;
            for (sample, &sum) in ring[slot..slot + row_len].iter_mut().zip(sums.iter()) {
                *sample = narrow(sum, inverse);
            }
            produced += 1;
        }
        let line = |index: usize| {
            let slot = index.min(last) % taps * row_len;
            &ring[slot..slot + row_len]
        };
        for (sum, &value) in sums.iter_mut().zip(line(y)) {
            *sum = center * u16::from(value);
        }
        for (distance, &weight) in (1..).zip(flank) {
            let above = line(y.saturating_sub(distance));
            let below = line(y + distance);
            for ((sum, &low), &high) in sums.iter_mut().zip(above).zip(below) {
                *sum += weight * (u16::from(low) + u16::from(high));
            }
        }
        for (sample, &sum) in soft.iter_mut().zip(sums.iter()) {
            *sample = narrow(sum, inverse);
        }
        combine(
            &mut samples[y * row_len..(y + 1) * row_len],
            &soft,
            channels,
            colors,
            blend,
        );
    }
}

fn combine(target: &mut [u8], soft: &[u8], channels: usize, colors: usize, blend: Blend) {
    match blend {
        Blend::Replace if channels == colors => target.copy_from_slice(soft),
        Blend::Replace => {
            for (pixel, blurred) in target
                .chunks_exact_mut(channels)
                .zip(soft.chunks_exact(channels))
            {
                pixel[..colors].copy_from_slice(&blurred[..colors]);
            }
        }
        Blend::Sharpen(amount) if channels == colors => {
            for (sample, &low) in target.iter_mut().zip(soft) {
                *sample = sharpen_sample(*sample, low, amount);
            }
        }
        Blend::Sharpen(amount) => {
            for (pixel, blurred) in target
                .chunks_exact_mut(channels)
                .zip(soft.chunks_exact(channels))
            {
                for (sample, &low) in pixel[..colors].iter_mut().zip(&blurred[..colors]) {
                    *sample = sharpen_sample(*sample, low, amount);
                }
            }
        }
    }
}

fn boxes(sigma: f64) -> [usize; 3] {
    if sigma <= 0.0_f64 {
        return [0; 3];
    }
    let variance = 12.0_f64 * sigma * sigma;
    let ideal = (variance / 3.0_f64 + 1.0_f64).sqrt();
    let mut lower = to_usize(ideal);
    if lower & 1 == 0 {
        lower = lower.saturating_sub(1).max(1);
    }
    let width = to_f64(lower);
    let small = (variance - 3.0_f64 * width * width - 12.0_f64 * width - 9.0_f64)
        / (-4.0_f64 * width - 4.0_f64);
    let small_count = to_usize((small + 0.5_f64).clamp(0.0_f64, 3.0_f64));
    let mut radii = [0_usize; 3];
    for (index, radius) in radii.iter_mut().enumerate() {
        let box_width = if index < small_count {
            lower
        } else {
            lower + 2
        };
        *radius = box_width >> 1_u32;
    }
    radii
}

fn composite(radii: [usize; 3]) -> Vec<u16> {
    let mut kernel = vec![1_u16];
    for radius in radii {
        if radius == 0 {
            continue;
        }
        let width = 2 * radius + 1;
        let mut next = vec![0_u16; kernel.len() + width - 1];
        for (index, &weight) in kernel.iter().enumerate() {
            for slot in &mut next[index..index + width] {
                *slot += weight;
            }
        }
        kernel = next;
    }
    kernel
}

const fn clamp_unit(value: f64) -> f64 {
    if value.is_nan() {
        0.0_f64
    } else {
        value.clamp(0.0_f64, 1.0_f64)
    }
}

const fn clean(value: f64, default: f64, low: f64, high: f64) -> f64 {
    if value.is_nan() {
        default
    } else {
        value.max(low).min(high)
    }
}

fn contrast(x: f64, amount: f64) -> f64 {
    if amount <= 0.0_f64 {
        return 0.5_f64 + (x - 0.5_f64) * (1.0_f64 + amount);
    }
    let power = 1.0_f64 + 3.0_f64 * amount;
    if x < 0.5_f64 {
        0.5_f64 * pow(2.0_f64 * x, power)
    } else {
        1.0_f64 - 0.5_f64 * pow(2.0_f64 * (1.0_f64 - x), power)
    }
}

fn exp2(value: f64) -> f64 {
    let clamped = value.clamp(-1_000.0_f64, 1_000.0_f64);
    let whole = clamped.floor();
    let fraction = (clamped - whole) * LN_2;
    let mut term = 1.0_f64;
    let mut sum = 1.0_f64;
    for step in 1_u32..=20 {
        term *= fraction / f64::from(step);
        sum += term;
    }
    let mut exponent = to_i64(whole);
    while exponent > 0 {
        let shift = exponent.min(512);
        sum *= power_of_two(shift);
        exponent -= shift;
    }
    while exponent < 0 {
        let shift = exponent.max(-512);
        sum /= power_of_two(-shift);
        exponent -= shift;
    }
    sum
}

#[expect(
    clippy::as_conversions,
    clippy::cast_possible_truncation,
    reason = "float to integer casts saturate and map NaN to zero, which is the wanted behaviour for bounded LUT values"
)]
const fn fixed(value: f64) -> i32 {
    (value + 0.5_f64).floor() as i32
}

fn horizontal<const CHANNELS: usize>(row: &mut [u8], scratch: &mut [u8], radius: usize) {
    scratch.copy_from_slice(row);
    let (source, _) = scratch.as_chunks::<CHANNELS>();
    let (target, _) = row.as_chunks_mut::<CHANNELS>();
    let Some(last) = source.len().checked_sub(1) else {
        return;
    };
    let inverse = reciprocal(2 * radius + 1);
    let lead = u32::try_from(radius + 1).unwrap_or(u32::MAX);
    let mut sums = source[0].map(|value| u32::from(value) * lead);
    for index in 1..=radius {
        for (sum, &value) in sums.iter_mut().zip(&source[index.min(last)]) {
            *sum += u32::from(value);
        }
    }
    for (index, out) in target.iter_mut().enumerate() {
        *out = sums.map(|sum| scale(sum, inverse));
        let incoming = &source[(index + radius + 1).min(last)];
        let outgoing = &source[index.saturating_sub(radius)];
        for ((sum, &add), &remove) in sums.iter_mut().zip(incoming).zip(outgoing) {
            *sum = *sum + u32::from(add) - u32::from(remove);
        }
    }
}

fn ln(value: f64) -> f64 {
    let bits = value.to_bits();
    let mut exponent = i64::try_from((bits >> 52_u32) & 0x7FF).unwrap_or(0) - 1023;
    let mut mantissa = f64::from_bits((bits & 0x000F_FFFF_FFFF_FFFF) | 0x3FF0_0000_0000_0000);
    if exponent == -1023 {
        let normal = value * power_of_two(64);
        return ln(normal) - 64.0_f64 * LN_2;
    }
    if mantissa > SQRT_2 {
        mantissa /= 2.0_f64;
        exponent += 1;
    }
    let ratio = (mantissa - 1.0_f64) / (mantissa + 1.0_f64);
    let square = ratio * ratio;
    let mut term = ratio;
    let mut sum = 0.0_f64;
    for odd in (1_u32..40).step_by(2) {
        sum += term / f64::from(odd);
        term *= square;
    }
    2.0_f64 * sum + to_f64_signed(exponent) * LN_2
}

fn laplacian(lumas: &[Vec<u8>; 3], strength: i32, delta: &mut [i32]) {
    let [up, current, down] = lumas;
    let count = delta.len();
    let at = |row: &[u8], index: usize| i32::from(row[index.min(count - 1)]);
    for (x, change) in delta.iter_mut().enumerate() {
        let value = 4_i32 * at(current, x)
            - at(current, x.saturating_sub(1))
            - at(current, x + 1)
            - at(up, x)
            - at(down, x);
        *change = (value * strength + 128_i32) >> 8_u32;
    }
}

fn load(row: &[u8], channels: usize, colors: usize, planes: &mut [Vec<u8>; 3]) {
    let [red, green, blue] = planes;
    if colors >= 3 {
        for (((pixel, red_out), green_out), blue_out) in row
            .chunks_exact(channels)
            .zip(red.iter_mut())
            .zip(green.iter_mut())
            .zip(blue.iter_mut())
        {
            if let [red_in, green_in, blue_in, ..] = *pixel {
                [*red_out, *green_out, *blue_out] = [red_in, green_in, blue_in];
            }
        }
    } else {
        for (pixel, value) in row.chunks_exact(channels).zip(red.iter_mut()) {
            *value = pixel[0];
        }
    }
}

fn lookup(samples: &mut [u8], channels: usize, colors: usize, table: &[u8; 256]) {
    if channels == colors {
        for sample in samples {
            *sample = table[usize::from(*sample)];
        }
    } else {
        for pixel in samples.chunks_exact_mut(channels) {
            for sample in &mut pixel[..colors] {
                *sample = table[usize::from(*sample)];
            }
        }
    }
}

fn luma_plane(planes: &[Vec<u8>; 3], colors: usize, luma: &mut [u8]) {
    let [red, green, blue] = planes;
    if colors < 3 {
        luma.copy_from_slice(red);
        return;
    }
    for (((out, &red_in), &green_in), &blue_in) in luma.iter_mut().zip(red).zip(green).zip(blue) {
        *out = saturate(weigh(red_in, green_in, blue_in));
    }
}

fn pointwise(raster: &mut Raster, size: Size, plan: &Plan) {
    let Size {
        channels,
        height,
        width,
    } = size;
    let alpha = raster.layout.alpha();
    let colors = channels - usize::from(alpha);
    if plan.edges == 0_i32
        && plan.saturation == 256_i32
        && plan.tone.is_none()
        && plan.vignette.is_none()
    {
        let posterize = plan.posterize.unwrap_or(IDENTITY);
        let table = plan.tones.map(|value| posterize[usize::from(value)]);
        if table != IDENTITY {
            lookup(&mut raster.samples, channels, colors, &table);
        }
        return;
    }
    let expand = colors == 1 && plan.tone.is_some();
    let out_layout = match raster.layout {
        Layout::Gray if expand => Layout::Rgb,
        Layout::GrayAlpha if expand => Layout::Rgba,
        Layout::Gray | Layout::GrayAlpha | Layout::Rgb | Layout::Rgba => raster.layout,
    };
    let out_channels = out_layout.channels();
    let row_len = width * channels;
    let out_len = width * out_channels;
    let (row_weights, column_weights) = vignette_axes(size);
    let plane = || vec![0_u8; width];
    let mut current = [plane(), plane(), plane()];
    let mut next = [plane(), plane(), plane()];
    let mut lumas = [plane(), plane(), plane()];
    let mut delta = vec![0_i32; width];
    let mut levels = plane();
    let mut factors = vec![0_u32; width];
    let mut output = if expand {
        vec![0_u8; height * out_len]
    } else {
        Vec::new()
    };
    let edges = plan.edges != 0_i32;
    load(&raster.samples[..row_len], channels, colors, &mut current);
    luma_plane(&current, colors, &mut lumas[0]);
    luma_plane(&current, colors, &mut lumas[1]);
    for (y, &row_weight) in row_weights.iter().enumerate() {
        let below = (y + 1).min(height - 1) * row_len;
        load(
            &raster.samples[below..below + row_len],
            channels,
            colors,
            &mut next,
        );
        if edges {
            luma_plane(&next, colors, &mut lumas[2]);
            laplacian(&lumas, plan.edges, &mut delta);
            add_edges(&mut current, colors, &delta);
            lumas.rotate_left(1);
        }
        if let Some(table) = &plan.vignette {
            for (factor, &column_weight) in factors.iter_mut().zip(&column_weights) {
                *factor = table[(row_weight + column_weight) >> VIGNETTE_BITS];
            }
        }
        shade(plan, &mut current, colors, &mut levels, &factors);
        let source = y * row_len;
        if expand {
            let out_row = &mut output[y * out_len..(y + 1) * out_len];
            store(&current, out_row, out_channels, 3);
            if alpha {
                let row = &raster.samples[source..source + row_len];
                for (out, pixel) in out_row
                    .chunks_exact_mut(out_channels)
                    .zip(row.chunks_exact(channels))
                {
                    out[3] = pixel[1];
                }
            }
        } else {
            store(
                &current,
                &mut raster.samples[source..source + row_len],
                channels,
                colors,
            );
        }
        mem::swap(&mut current, &mut next);
    }
    if expand {
        raster.samples = output;
        raster.layout = out_layout;
    }
}

fn narrow(sum: u16, inverse: u32) -> u8 {
    u8::try_from((u32::from(sum) * inverse + (1_u32 << (COMPOSITE_BITS - 1))) >> COMPOSITE_BITS)
        .unwrap_or(u8::MAX)
}

fn posterize_table(levels: u8) -> [u8; 256] {
    let steps = u32::from(levels) - 1;
    let mut table = [0_u8; 256];
    for (value, slot) in (0_u32..).zip(table.iter_mut()) {
        let level = (value * steps + 127) / 255;
        *slot = u8::try_from((level * 255 + steps / 2) / steps).unwrap_or(u8::MAX);
    }
    table
}

pub(crate) fn pow(base: f64, exponent: f64) -> f64 {
    if base <= 0.0_f64 || base.is_nan() {
        return 0.0_f64;
    }
    exp2(exponent * ln(base) / LN_2)
}

fn power_of_two(exponent: i64) -> f64 {
    let biased = u64::try_from(exponent.clamp(-1022, 1023) + 1023).unwrap_or(1023);
    f64::from_bits(biased << 52_u32)
}

const fn identity() -> [u8; 256] {
    let mut table = [0_u8; 256];
    let mut index = 0_usize;
    let mut value = 0_u8;
    while index < 256 {
        table[index] = value;
        index += 1;
        value = value.wrapping_add(1);
    }
    table
}

fn reciprocal(width: usize) -> u32 {
    let divisor = u32::try_from(width).unwrap_or(u32::MAX);
    ((1_u32 << RECIPROCAL_BITS) + divisor / 2) / divisor
}

fn saturate(value: i32) -> u8 {
    u8::try_from(value.clamp(0, 255)).unwrap_or(u8::MAX)
}

fn saturate_planes(planes: &mut [Vec<u8>; 3], saturation: i32) {
    let [red, green, blue] = planes;
    for ((red_value, green_value), blue_value) in
        red.iter_mut().zip(green.iter_mut()).zip(blue.iter_mut())
    {
        let luma = weigh(*red_value, *green_value, *blue_value);
        let scaled = |value: u8| {
            saturate(luma + (((i32::from(value) - luma) * saturation + 128_i32) >> 8_u32))
        };
        [*red_value, *green_value, *blue_value] = [
            scaled(*red_value),
            scaled(*green_value),
            scaled(*blue_value),
        ];
    }
}

fn shade(
    plan: &Plan,
    planes: &mut [Vec<u8>; 3],
    colors: usize,
    levels: &mut [u8],
    factors: &[u32],
) {
    for samples in &mut planes[..colors] {
        for value in samples.iter_mut() {
            *value = plan.tones[usize::from(*value)];
        }
    }
    let out_colors = if plan.tone.is_some() { 3 } else { colors };
    if let Some(tone) = &plan.tone {
        luma_plane(planes, colors, levels);
        let [red, green, blue] = planes;
        for (((&level, red_out), green_out), blue_out) in levels
            .iter()
            .zip(red.iter_mut())
            .zip(green.iter_mut())
            .zip(blue.iter_mut())
        {
            [*red_out, *green_out, *blue_out] = tone[usize::from(level)];
        }
    } else if colors >= 3 && plan.saturation != 256_i32 {
        saturate_planes(planes, plan.saturation);
    }
    if plan.vignette.is_some() {
        for samples in &mut planes[..out_colors] {
            for (value, &factor) in samples.iter_mut().zip(factors) {
                *value = u8::try_from((u32::from(*value) * factor + (1 << (FIXED - 1))) >> FIXED)
                    .unwrap_or(u8::MAX);
            }
        }
    }
    if let Some(table) = &plan.posterize {
        for samples in &mut planes[..out_colors] {
            for value in samples.iter_mut() {
                *value = table[usize::from(*value)];
            }
        }
    }
}

const fn scale(sum: u32, inverse: u32) -> u8 {
    let value = (sum * inverse + (1 << (RECIPROCAL_BITS - 1))) >> RECIPROCAL_BITS;
    if value > 255 {
        255
    } else {
        value.to_le_bytes()[0]
    }
}

fn sharpen_sample(value: u8, low: u8, amount: i32) -> u8 {
    let high = i32::from(value);
    saturate(high + (((high - i32::from(low)) * amount + 128_i32) >> 8_u32))
}

fn store(planes: &[Vec<u8>; 3], row: &mut [u8], channels: usize, colors: usize) {
    let [red, green, blue] = planes;
    if colors >= 3 {
        for (((pixel, &red_in), &green_in), &blue_in) in
            row.chunks_exact_mut(channels).zip(red).zip(green).zip(blue)
        {
            pixel[..3].copy_from_slice(&[red_in, green_in, blue_in]);
        }
    } else {
        for (pixel, &value) in row.chunks_exact_mut(channels).zip(red) {
            pixel[0] = value;
        }
    }
}

fn add_edges(planes: &mut [Vec<u8>; 3], colors: usize, delta: &[i32]) {
    for samples in &mut planes[..colors] {
        for (value, &change) in samples.iter_mut().zip(delta) {
            *value = saturate(i32::from(*value) + change);
        }
    }
}

pub(crate) fn srgb_decode(value: f64) -> f64 {
    if value <= 0.040_45_f64 {
        value / 12.92_f64
    } else {
        pow((value + 0.055_f64) / 1.055_f64, 2.4_f64)
    }
}

pub(crate) fn srgb_encode(value: f64) -> f64 {
    if value <= 0.003_130_8_f64 {
        value * 12.92_f64
    } else {
        1.055_f64 * pow(value, 1.0_f64 / 2.4_f64) - 0.055_f64
    }
}

fn to_f64(value: usize) -> f64 {
    f64::from(u32::try_from(value).unwrap_or(u32::MAX))
}

fn to_f64_signed(value: i64) -> f64 {
    f64::from(i32::try_from(value).unwrap_or(0))
}

#[expect(
    clippy::as_conversions,
    clippy::cast_possible_truncation,
    reason = "float to integer casts saturate and map NaN to zero, which is the wanted behaviour for bounded exponents"
)]
const fn to_i64(value: f64) -> i64 {
    value as i64
}

#[expect(
    clippy::as_conversions,
    clippy::cast_possible_truncation,
    clippy::cast_sign_loss,
    reason = "float to integer casts saturate and map NaN to zero, which is the wanted behaviour for bounded kernel sizes"
)]
const fn to_usize(value: f64) -> usize {
    value as usize
}

fn tone_curve(adjustments: &Adjustments, defaults: &Adjustments) -> [u8; 256] {
    let exposure = clean(adjustments.exposure, defaults.exposure, -4.0_f64, 4.0_f64);
    let gain = exp2(exposure);
    let mut black = clean(adjustments.levels[0], defaults.levels[0], 0.0_f64, 1.0_f64);
    let mut white = clean(adjustments.levels[1], defaults.levels[1], 0.0_f64, 1.0_f64);
    if black >= white {
        [black, white] = defaults.levels;
    }
    let brightness = clean(
        adjustments.brightness,
        defaults.brightness,
        -1.0_f64,
        1.0_f64,
    );
    let contrast_amount = clean(adjustments.contrast, defaults.contrast, -1.0_f64, 1.0_f64);
    let gamma = clean(adjustments.gamma, defaults.gamma, 0.1_f64, 10.0_f64);
    let curve = Curve::new(&adjustments.curve);
    let mut table = [0_u8; 256];
    for (input, slot) in (0_u32..).zip(table.iter_mut()) {
        let mut x = f64::from(input) / 255.0_f64;
        if exposure.abs() > f64::EPSILON {
            x = srgb_encode((srgb_decode(x) * gain).min(1.0_f64));
        }
        x = clamp_unit((x - black) / (white - black));
        x = clamp_unit(x + brightness);
        x = clamp_unit(contrast(x, contrast_amount));
        if (gamma - 1.0_f64).abs() > f64::EPSILON {
            x = pow(x, 1.0_f64 / gamma);
        }
        if let Some(points) = &curve {
            x = points.eval(x);
        }
        *slot = unit_to_u8(x);
    }
    table
}

fn tone_table(colors: &[u32]) -> Option<[[u8; 3]; 256]> {
    let rgb = |color: u32| -> [f64; 3] {
        let [_, red, green, blue] = color.to_be_bytes();
        [f64::from(red), f64::from(green), f64::from(blue)]
    };
    let stops: Vec<[f64; 3]> = match colors {
        [low, high] => vec![rgb(*low), rgb(*high)],
        [low, mid, high] => vec![rgb(*low), rgb(*mid), rgb(*high)],
        _ => return None,
    };
    let mut table = [[0_u8; 3]; 256];
    for (luma, slot) in (0_u32..).zip(table.iter_mut()) {
        let (from, to, blend) = match stops.as_slice() {
            [low, high] => (low, high, f64::from(luma) / 255.0_f64),
            [low, mid, high] => {
                if luma <= 128 {
                    (low, mid, f64::from(luma) / 128.0_f64)
                } else {
                    (mid, high, f64::from(luma - 128) / 127.0_f64)
                }
            }
            _ => return None,
        };
        for ((out, &start), &end) in slot.iter_mut().zip(from).zip(to) {
            *out = unit_to_u8((start + (end - start) * blend) / 255.0_f64);
        }
    }
    Some(table)
}

fn unit_to_u8(value: f64) -> u8 {
    saturate(fixed(clamp_unit(value) * 255.0_f64))
}

fn vertical(source: &[u8], target: &mut [u8], sums: &mut [u16], height: usize, radius: usize) {
    let row_len = sums.len();
    let last = height - 1;
    let row = |y: usize| &source[y.min(last) * row_len..(y.min(last) + 1) * row_len];
    let lead = u16::try_from(radius + 1).unwrap_or(u16::MAX);
    for (sum, &value) in sums.iter_mut().zip(row(0)) {
        *sum = u16::from(value) * lead;
    }
    for y in 1..=radius {
        for (sum, &value) in sums.iter_mut().zip(row(y)) {
            *sum += u16::from(value);
        }
    }
    let divisor = u32::try_from(2 * radius + 1).unwrap_or(u32::MAX);
    let inverse = ((1_u32 << 16_u32) + divisor / 2) / divisor;
    for (y, out) in target.chunks_exact_mut(row_len).enumerate() {
        for (sample, &sum) in out.iter_mut().zip(sums.iter()) {
            *sample =
                u8::try_from((u32::from(sum) * inverse + 0x8000) >> 16_u32).unwrap_or(u8::MAX);
        }
        let incoming = row(y + radius + 1);
        let outgoing = row(y.saturating_sub(radius));
        for ((sum, &add), &remove) in sums.iter_mut().zip(incoming).zip(outgoing) {
            *sum = *sum + u16::from(add) - u16::from(remove);
        }
    }
}

fn weigh(red: u8, green: u8, blue: u8) -> i32 {
    (LUMA[0] * i32::from(red) + LUMA[1] * i32::from(green) + LUMA[2] * i32::from(blue) + 128_i32)
        >> 8_u32
}

fn vignette_axes(size: Size) -> (Vec<usize>, Vec<usize>) {
    let axis = |count: usize| -> Vec<usize> {
        let total = to_f64(count);
        (0..count)
            .map(|index| {
                let normalized = (2.0_f64 * to_f64(index) + 1.0_f64 - total) / total;
                usize::try_from(fixed(normalized * normalized * VIGNETTE_SCALE / 2.0_f64))
                    .unwrap_or(0)
                    .min(0x8000)
            })
            .collect()
    };
    (axis(size.height), axis(size.width))
}

fn vignette_table(raw: [f64; 2], defaults: [f64; 2]) -> Option<Vec<u32>> {
    let amount = clean(raw[0], defaults[0], 0.0_f64, 1.0_f64);
    let softness = clean(raw[1], defaults[1], 0.0_f64, 1.0_f64);
    let inner = 0.7_f64 * (1.0_f64 - softness);
    let outer = 1.0_f64 + 0.2_f64 * softness;
    let entries = (1_usize << (16 - VIGNETTE_BITS)) + 1;
    let one = 1_u32 << FIXED;
    let table: Vec<u32> = (0..entries)
        .map(|index| {
            let distance = (to_f64(index) / to_f64(entries - 1)).sqrt();
            let ramp = clamp_unit((distance - inner) / (outer - inner));
            let smooth = ramp * ramp * (3.0_f64 - 2.0_f64 * ramp);
            u32::try_from(fixed((1.0_f64 - amount * smooth) * f64::from(one)))
                .unwrap_or(one)
                .min(one)
        })
        .collect();
    if table.iter().all(|&factor| factor == one) {
        None
    } else {
        Some(table)
    }
}

#[cfg(test)]
mod tests {
    #![allow(
        clippy::arithmetic_side_effects,
        clippy::integer_division,
        clippy::integer_division_remainder_used,
        clippy::modulo_arithmetic,
        clippy::missing_asserts_for_indexing,
        clippy::chunks_exact_to_as_chunks,
        clippy::cast_precision_loss,
        clippy::std_instead_of_alloc,
        clippy::shadow_unrelated,
        clippy::fn_params_excessive_bools,
        clippy::range_plus_one,
        clippy::map_with_unused_argument_over_ranges,
        clippy::trivially_copy_pass_by_ref,
        clippy::similar_names,
        clippy::default_numeric_fallback,
        reason = "test fixtures and oracles favour direct arithmetic and indexing next to the assertion they describe"
    )]

    use std::collections::BTreeSet;
    use std::time::Instant;

    use super::*;

    fn adjusted(raster: &Raster, adjustments: &Adjustments) -> Raster {
        let mut copy = raster.clone();
        apply(&mut copy, adjustments);
        copy
    }

    fn constant(width: u32, height: u32, layout: Layout, value: u8) -> Raster {
        let count = usize::try_from(width * height).unwrap() * layout.channels();
        Raster {
            height,
            layout,
            samples: vec![value; count],
            width,
        }
    }

    fn everything() -> Adjustments {
        Adjustments {
            blur: 2.0,
            brightness: 0.05,
            contrast: 0.2,
            curve: vec![[0.0, 0.0], [0.5, 0.55], [1.0, 1.0]],
            edges: 0.5,
            exposure: 0.3,
            gamma: 1.1,
            grayscale: false,
            levels: [0.02, 0.98],
            posterize: 8,
            saturation: 0.2,
            sharpen: [1.0, 1.5],
            tone: vec![0x0010_2030, 0x0080_8080, 0x00F0_E0D0],
            vignette: [0.5, 0.5],
        }
    }

    fn photo(width: u32, height: u32, layout: Layout) -> Raster {
        let channels = layout.channels();
        let mut state = 0x1234_5678_u32;
        let samples = (0..usize::try_from(width * height).unwrap() * channels)
            .map(|index| {
                state ^= state << 13;
                state ^= state >> 17;
                state ^= state << 5;
                let pixel = index / channels;
                let x = u32::try_from(pixel).unwrap() % width;
                let y = u32::try_from(pixel).unwrap() / width;
                let base = (x * 255 / width.max(2) + y * 97 / height.max(2)) % 256;
                u8::try_from((base + (state & 15)) % 256).unwrap()
            })
            .collect();
        Raster {
            height,
            layout,
            samples,
            width,
        }
    }

    #[test]
    fn identity_is_byte_identical() {
        for layout in [Layout::Gray, Layout::GrayAlpha, Layout::Rgb, Layout::Rgba] {
            let source = photo(37, 23, layout);
            assert_eq!(adjusted(&source, &Adjustments::default()), source);
            let neutral = Adjustments {
                curve: vec![[0.0, 0.0], [1.0, 1.0]],
                sharpen: [0.0, 3.0],
                vignette: [0.0, 1.0],
                ..Adjustments::default()
            };
            assert_eq!(adjusted(&source, &neutral), source);
        }
    }

    #[test]
    fn nan_inputs_fall_back_to_defaults_and_ranges_clamp() {
        let source = photo(31, 17, Layout::Rgba);
        let nan = Adjustments {
            blur: f64::NAN,
            brightness: f64::NAN,
            contrast: f64::NAN,
            curve: vec![[f64::NAN, 0.5], [0.5, f64::INFINITY]],
            edges: f64::NAN,
            exposure: f64::NAN,
            gamma: f64::NAN,
            grayscale: false,
            levels: [f64::NAN, f64::NAN],
            posterize: 0,
            saturation: f64::NAN,
            sharpen: [f64::NAN, f64::NAN],
            tone: vec![1, 2, 3, 4],
            vignette: [f64::NAN, f64::NAN],
        };
        assert_eq!(adjusted(&source, &nan), source);
        let pairs = [
            (
                Adjustments {
                    exposure: 100.0,
                    ..Adjustments::default()
                },
                Adjustments {
                    exposure: 4.0,
                    ..Adjustments::default()
                },
            ),
            (
                Adjustments {
                    blur: 1e9,
                    ..Adjustments::default()
                },
                Adjustments {
                    blur: 16.0,
                    ..Adjustments::default()
                },
            ),
            (
                Adjustments {
                    posterize: 200,
                    gamma: -3.0,
                    ..Adjustments::default()
                },
                Adjustments {
                    posterize: 64,
                    gamma: 0.1,
                    ..Adjustments::default()
                },
            ),
            (
                Adjustments {
                    contrast: -7.0,
                    saturation: 9.0,
                    levels: [-1.0, 3.0],
                    ..Adjustments::default()
                },
                Adjustments {
                    contrast: -1.0,
                    saturation: 1.0,
                    ..Adjustments::default()
                },
            ),
        ];
        for (out_of_range, clamped) in pairs {
            assert_eq!(
                adjusted(&source, &out_of_range),
                adjusted(&source, &clamped)
            );
        }
        let inverted_levels = Adjustments {
            levels: [0.8, 0.2],
            ..Adjustments::default()
        };
        assert_eq!(adjusted(&source, &inverted_levels), source);
    }

    #[test]
    fn tone_curves_are_monotonic() {
        let defaults = Adjustments::default();
        let cases = [
            Adjustments {
                exposure: 1.5,
                ..Adjustments::default()
            },
            Adjustments {
                exposure: -2.0,
                ..Adjustments::default()
            },
            Adjustments {
                levels: [0.1, 0.7],
                ..Adjustments::default()
            },
            Adjustments {
                brightness: 0.3,
                contrast: 1.0,
                ..Adjustments::default()
            },
            Adjustments {
                contrast: -0.5,
                gamma: 0.4,
                ..Adjustments::default()
            },
            Adjustments {
                gamma: 3.0,
                curve: vec![[0.6, 0.9], [0.1, 0.05], [0.3, 0.2], [0.3, 0.9]],
                ..Adjustments::default()
            },
            everything(),
        ];
        for case in cases {
            let table = tone_curve(&case, &defaults);
            assert!(table.windows(2).all(|pair| pair[0] <= pair[1]), "{case:?}");
            assert_ne!(table, tone_curve(&defaults, &defaults));
        }
        let brighter = tone_curve(
            &Adjustments {
                exposure: 1.0,
                ..Adjustments::default()
            },
            &defaults,
        );
        assert_eq!([brighter[0], brighter[255]], [0, 255]);
        assert!(brighter[100] > 120);
        let stretched = tone_curve(
            &Adjustments {
                levels: [0.2, 0.8],
                ..Adjustments::default()
            },
            &defaults,
        );
        assert_eq!(
            [stretched[51], stretched[128], stretched[204]],
            [0, 128, 255]
        );
        let gamma = tone_curve(
            &Adjustments {
                gamma: 2.0,
                ..Adjustments::default()
            },
            &defaults,
        );
        assert_eq!(gamma[64], 128);
    }

    #[test]
    fn contrast_minus_one_flattens_to_mid_gray() {
        let flat = adjusted(
            &photo(20, 10, Layout::Rgb),
            &Adjustments {
                contrast: -1.0,
                ..Adjustments::default()
            },
        );
        assert!(flat.samples.iter().all(|&value| value == 128));
    }

    #[test]
    fn grayscale_and_desaturation_equalise_channels() {
        let source = photo(25, 13, Layout::Rgba);
        for adjustments in [
            Adjustments {
                grayscale: true,
                ..Adjustments::default()
            },
            Adjustments {
                saturation: -1.0,
                ..Adjustments::default()
            },
        ] {
            let gray = adjusted(&source, &adjustments);
            for (pixel, original) in gray
                .samples
                .chunks_exact(4)
                .zip(source.samples.chunks_exact(4))
            {
                assert_eq!(pixel[0], pixel[1]);
                assert_eq!(pixel[1], pixel[2]);
                assert_eq!(pixel[3], original[3]);
            }
        }
        let gray_raster = photo(9, 9, Layout::Gray);
        let skipped = adjusted(
            &gray_raster,
            &Adjustments {
                saturation: 1.0,
                grayscale: true,
                ..Adjustments::default()
            },
        );
        assert_eq!(skipped, gray_raster);
    }

    #[test]
    fn posterize_limits_distinct_values() {
        let source = photo(64, 64, Layout::Rgb);
        for levels in 1..=70 {
            let output = adjusted(
                &source,
                &Adjustments {
                    posterize: levels,
                    ..Adjustments::default()
                },
            );
            for channel in 0..3 {
                let distinct: BTreeSet<u8> = output
                    .samples
                    .iter()
                    .skip(channel)
                    .step_by(3)
                    .copied()
                    .collect();
                assert!(distinct.len() <= usize::from(levels.clamp(2, 64)));
            }
        }
    }

    #[test]
    fn duotone_and_tritone_map_luma_to_the_given_colors() {
        let ramp = Raster {
            height: 1,
            layout: Layout::GrayAlpha,
            samples: vec![0, 10, 128, 20, 255, 30],
            width: 3,
        };
        let duotone = adjusted(
            &ramp,
            &Adjustments {
                tone: vec![0x0011_2233, 0xFFAA_BBCC],
                ..Adjustments::default()
            },
        );
        assert_eq!(duotone.layout, Layout::Rgba);
        assert_eq!(&duotone.samples[..4], &[0x11, 0x22, 0x33, 10]);
        assert_eq!(&duotone.samples[8..], &[0xAA, 0xBB, 0xCC, 30]);
        let tritone = adjusted(
            &ramp,
            &Adjustments {
                tone: vec![0x0000_0000, 0x0080_4020, 0x00FF_FFFF],
                ..Adjustments::default()
            },
        );
        assert_eq!(&tritone.samples[4..8], &[0x80, 0x40, 0x20, 20]);
        let rgb = Raster {
            height: 1,
            layout: Layout::Rgb,
            samples: vec![0, 0, 0, 128, 128, 128, 255, 255, 255],
            width: 3,
        };
        let mapped = adjusted(
            &rgb,
            &Adjustments {
                tone: vec![0x0010_2030, 0x0040_5060, 0x00A0_B0C0],
                ..Adjustments::default()
            },
        );
        assert_eq!(
            mapped.samples,
            [0x10, 0x20, 0x30, 0x40, 0x50, 0x60, 0xA0, 0xB0, 0xC0]
        );
        let gray = adjusted(
            &Raster {
                height: 1,
                layout: Layout::Gray,
                samples: vec![0, 255],
                width: 2,
            },
            &Adjustments {
                tone: vec![0x0001_0203, 0x00FD_FEFF],
                ..Adjustments::default()
            },
        );
        assert_eq!(gray.layout, Layout::Rgb);
        assert_eq!(gray.samples, [1, 2, 3, 0xFD, 0xFE, 0xFF]);
    }

    #[test]
    fn vignette_keeps_the_center_and_darkens_corners() {
        for softness in [0.0, 0.5, 1.0] {
            let source = constant(41, 31, Layout::Rgba, 200);
            let output = adjusted(
                &source,
                &Adjustments {
                    vignette: [0.8, softness],
                    ..Adjustments::default()
                },
            );
            let at = |x: usize, y: usize| &output.samples[(y * 41 + x) * 4..(y * 41 + x + 1) * 4];
            assert_eq!(at(20, 15), &[200, 200, 200, 200]);
            for (x, y) in [(0, 0), (40, 0), (0, 30), (40, 30)] {
                assert!(at(x, y)[0] < 120, "{softness} {:?}", at(x, y));
                assert_eq!(at(x, y)[3], 200);
            }
            assert!(at(0, 0)[0] <= at(10, 8)[0]);
            assert!(at(10, 8)[0] <= at(20, 15)[0]);
        }
    }

    #[test]
    fn spatial_filters_keep_constant_images_and_alpha() {
        let mut source = constant(23, 19, Layout::Rgba, 90);
        for (index, pixel) in source.samples.chunks_exact_mut(4).enumerate() {
            pixel[3] = u8::try_from(index % 256).unwrap();
        }
        for adjustments in [
            Adjustments {
                blur: 3.5,
                ..Adjustments::default()
            },
            Adjustments {
                sharpen: [4.0, 8.0],
                ..Adjustments::default()
            },
            Adjustments {
                edges: 1.0,
                ..Adjustments::default()
            },
            Adjustments {
                blur: 16.0,
                sharpen: [2.0, 0.5],
                edges: 0.7,
                ..Adjustments::default()
            },
        ] {
            assert_eq!(adjusted(&source, &adjustments), source, "{adjustments:?}");
        }
        let textured = photo(23, 19, Layout::Rgba);
        let blurred = adjusted(
            &textured,
            &Adjustments {
                blur: 2.0,
                sharpen: [1.0, 1.5],
                ..Adjustments::default()
            },
        );
        assert_ne!(blurred, textured);
        for (pixel, original) in blurred
            .samples
            .chunks_exact(4)
            .zip(textured.samples.chunks_exact(4))
        {
            assert_eq!(pixel[3], original[3]);
        }
    }

    #[test]
    fn blur_spreads_an_impulse_symmetrically() {
        let mut source = constant(21, 21, Layout::Gray, 0);
        source.samples[10 * 21 + 10] = 255;
        let output = adjusted(
            &source,
            &Adjustments {
                blur: 2.0,
                ..Adjustments::default()
            },
        );
        let at = |x: usize, y: usize| output.samples[y * 21 + x];
        assert!(at(10, 10) > at(11, 10));
        assert!(at(11, 10) > at(13, 10));
        assert_eq!(at(9, 10), at(11, 10));
        assert_eq!(at(10, 9), at(10, 11));
        assert_eq!(at(10, 8), at(8, 10));
        assert_eq!(at(0, 0), 0);
        assert_eq!(boxes(0.3), [0; 3]);
        assert_eq!(boxes(2.0), [1, 1, 2]);
    }

    #[test]
    fn sharpen_and_edges_increase_local_contrast() {
        let mut step = constant(16, 4, Layout::Gray, 100);
        for (index, value) in step.samples.iter_mut().enumerate() {
            if index % 16 >= 8 {
                *value = 150;
            }
        }
        for adjustments in [
            Adjustments {
                sharpen: [2.0, 2.0],
                ..Adjustments::default()
            },
            Adjustments {
                edges: 1.0,
                ..Adjustments::default()
            },
        ] {
            let output = adjusted(&step, &adjustments);
            assert!(output.samples[7] < 100, "{adjustments:?}");
            assert!(output.samples[8] > 150, "{adjustments:?}");
            assert_eq!(output.samples[0], 100);
            assert_eq!(output.samples[15], 150);
        }
    }

    #[test]
    fn malformed_rasters_are_ignored() {
        let broken = Raster {
            height: 3,
            layout: Layout::Rgb,
            samples: vec![1, 2, 3],
            width: 3,
        };
        assert_eq!(adjusted(&broken, &everything()), broken);
        let empty = constant(0, 0, Layout::Rgb, 0);
        assert_eq!(adjusted(&empty, &everything()), empty);
    }

    #[test]
    fn every_layout_survives_all_adjustments() {
        for layout in [Layout::Gray, Layout::GrayAlpha, Layout::Rgb, Layout::Rgba] {
            for [width, height] in [[1, 1], [1, 7], [9, 1], [17, 11]] {
                let output = adjusted(&photo(width, height, layout), &everything());
                let channels = if layout.alpha() { 4 } else { 3 };
                assert_eq!(
                    output.samples.len(),
                    usize::try_from(width * height).unwrap() * channels
                );
            }
        }
    }

    #[test]
    fn deterministic_pow_matches_the_platform() {
        for base in [
            1e-30_f64, 1e-6, 0.001, 0.25, 0.5, 0.999, 1.0, 1.7, 3.0, 1e10,
        ] {
            for exponent in [-2.4, -1.0, 0.1, 0.4166, 1.0, 2.2, 2.4, 10.0] {
                let expected = base.powf(exponent);
                let actual = pow(base, exponent);
                assert!(
                    ((actual - expected) / expected).abs() < 1e-12,
                    "{base}^{exponent}: {actual} vs {expected}"
                );
            }
        }
        assert!(pow(0.0, 2.0) <= 0.0);
        assert!(pow(f64::NAN, 2.0) <= 0.0);
    }

    #[test]
    #[ignore = "timing benchmark, run with --release -- --ignored"]
    #[expect(clippy::print_stderr, reason = "reports the measured timings")]
    fn timing() {
        for [width, height] in [[1654, 236], [2480, 3508]] {
            let source = photo(width, height, Layout::Rgb);
            let mut best_all = u128::MAX;
            let mut best_identity = u128::MAX;
            for _ in 0..5 {
                let mut raster = source.clone();
                let start = Instant::now();
                apply(&mut raster, &everything());
                best_all = best_all.min(start.elapsed().as_micros());
                let start = Instant::now();
                apply(&mut raster, &Adjustments::default());
                best_identity = best_identity.min(start.elapsed().as_micros());
            }
            eprintln!("{width}x{height}: all {best_all} us, identity {best_identity} us");
            let stages = [
                Adjustments {
                    blur: 2.0,
                    ..Adjustments::default()
                },
                Adjustments {
                    sharpen: [1.0, 1.5],
                    ..Adjustments::default()
                },
                Adjustments {
                    edges: 0.5,
                    ..Adjustments::default()
                },
                Adjustments {
                    contrast: 0.2,
                    ..Adjustments::default()
                },
                Adjustments {
                    saturation: 0.2,
                    ..Adjustments::default()
                },
                Adjustments {
                    tone: vec![1, 2, 3],
                    ..Adjustments::default()
                },
                Adjustments {
                    vignette: [0.5, 0.5],
                    ..Adjustments::default()
                },
                Adjustments {
                    posterize: 8,
                    ..Adjustments::default()
                },
            ];
            for (index, stage) in stages.iter().enumerate() {
                let mut raster = source.clone();
                let start = Instant::now();
                apply(&mut raster, stage);
                eprintln!("  stage {index}: {} us", start.elapsed().as_micros());
            }
        }
    }
}
