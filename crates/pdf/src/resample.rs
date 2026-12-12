#![expect(
    clippy::arithmetic_side_effects,
    clippy::indexing_slicing,
    clippy::integer_division,
    clippy::integer_division_remainder_used,
    reason = "the integer area filter is bounded by 16-bit image dimensions"
)]

const WEIGHT_BITS: u32 = 14;
const WEIGHT_ONE: u32 = 1 << WEIGHT_BITS;
const SAMPLE_BITS: u32 = 8;
const HORIZONTAL_SHIFT: u32 = WEIGHT_BITS - SAMPLE_BITS;
const HORIZONTAL_ROUND: u32 = 1 << (HORIZONTAL_SHIFT - 1);
const VERTICAL_SHIFT: u32 = WEIGHT_BITS + SAMPLE_BITS;
const VERTICAL_ROUND: u32 = 1 << (VERTICAL_SHIFT - 1);

#[derive(Clone, Copy)]
enum RowStep {
    Accumulate,
    Emit(u32),
}

#[derive(Clone, Copy, Debug)]
struct Blend {
    offset: u32,
    weights: [u16; 3],
}

impl Blend {
    fn new(index: usize, width: u32, out_width: u32, channels: usize) -> Self {
        let start = u32::try_from(index).unwrap_or_default() * width;
        let first = start / out_width;
        let remainder = start % out_width;
        let first_end = (out_width - remainder).min(width);
        let second_end = (first_end + out_width).min(width);
        let left = weight(first_end, width);
        let right = weight(second_end, width);
        let channel_count = u32::try_from(channels).unwrap_or_default();
        Self {
            offset: first * channel_count,
            weights: [
                u16::try_from(left).unwrap_or_default(),
                u16::try_from(right - left).unwrap_or_default(),
                u16::try_from(WEIGHT_ONE - right).unwrap_or_default(),
            ],
        }
    }

    fn sample_three(self, first: u8, second: u8, third: u8) -> u32 {
        let [left, middle, right] = self.weights;
        let sum = u32::from(first) * u32::from(left)
            + u32::from(second) * u32::from(middle)
            + u32::from(third) * u32::from(right);
        (sum + HORIZONTAL_ROUND) >> HORIZONTAL_SHIFT
    }

    fn sample_two(self, first: u8, second: u8) -> u32 {
        let [left, middle, _] = self.weights;
        let sum = u32::from(first) * u32::from(left) + u32::from(second) * u32::from(middle);
        (sum + HORIZONTAL_ROUND) >> HORIZONTAL_SHIFT
    }
}

#[derive(Debug)]
pub(crate) struct AreaRows {
    blends: Vec<Blend>,
    box_factor: usize,
    box_reciprocal: u64,
    channels: usize,
    cursor: usize,
    height: u32,
    horizontal: Vec<u32>,
    out_height: u32,
    out_width: usize,
    ready: Vec<u8>,
    row: u32,
    safe_blends: usize,
    vertical: Vec<u32>,
    width: u32,
    width_reciprocal: u64,
}

impl AreaRows {
    pub(crate) fn compact(&mut self) {
        if self.cursor != 0 {
            self.ready.copy_within(self.cursor.., 0);
            self.ready.truncate(self.ready.len() - self.cursor);
            self.cursor = 0;
        }
    }

    pub(crate) fn consume(&mut self, rows: usize) {
        self.cursor += rows * self.out_width * self.channels;
        if self.cursor == self.ready.len() {
            self.ready.clear();
            self.cursor = 0;
        }
    }

    pub(crate) fn drain_into(&mut self, output: &mut Vec<u8>) {
        output.extend_from_slice(self.rows());
        self.ready.clear();
        self.cursor = 0;
    }

    pub(crate) fn new(
        width: usize,
        height: usize,
        out_width: usize,
        out_height: usize,
        channels: usize,
    ) -> Self {
        let input = u32::try_from(width).unwrap_or_default();
        let output = u32::try_from(out_width).unwrap_or_default();
        let exact_box = out_width > 0 && width > out_width && width.is_multiple_of(out_width);
        let box_factor = if exact_box { width / out_width } else { 0 };
        let blends: Vec<Blend> = if !exact_box && out_width < width && width <= 2 * out_width {
            (0..out_width)
                .map(|index| Blend::new(index, input, output, channels))
                .collect()
        } else {
            Vec::new()
        };
        let row_bytes = width * channels;
        let span = 3 * channels;
        let safe_blends = blends
            .iter()
            .take_while(|blend| {
                usize::try_from(blend.offset).unwrap_or_default() + span <= row_bytes
            })
            .count();
        let needs_horizontal = width != out_width;
        let width_divisor = u64::from(input.max(1));
        let factor_divisor = u64::from(u32::try_from(box_factor).unwrap_or(1).max(1));
        Self {
            blends,
            box_factor,
            box_reciprocal: (1_u64 << 32_u32).div_ceil(factor_divisor),
            channels,
            cursor: 0,
            height: u32::try_from(height).unwrap_or_default(),
            horizontal: if needs_horizontal {
                vec![0; out_width * channels]
            } else {
                Vec::new()
            },
            out_height: u32::try_from(out_height).unwrap_or_default(),
            out_width,
            ready: Vec::new(),
            row: 0,
            safe_blends,
            vertical: vec![0; out_width * channels],
            width: input,
            width_reciprocal: (1_u64 << 32_u32).div_ceil(width_divisor),
        }
    }

    pub(crate) fn push(&mut self, samples: &[u8]) {
        let out_width = u32::try_from(self.out_width).unwrap_or_default();
        if self.width == out_width && self.height == self.out_height {
            self.ready.extend_from_slice(samples);
            return;
        }
        let used = (self.row * self.out_height) % self.height;
        let end = (used + self.out_height).min(self.height);
        let contribution = weight(end, self.height) - weight(used, self.height);
        let step = if end == self.height {
            RowStep::Emit(weight(used + self.out_height - end, self.height))
        } else {
            RowStep::Accumulate
        };

        if self.width == out_width {
            self.push_vertical_only(samples, contribution, step);
            self.row += 1;
            return;
        }

        if self.box_factor != 0 {
            match self.channels {
                1 => self.resize_box_gray(samples),
                3 => self.resize_box_rgb(samples),
                _ => {
                    for channel in 0..self.channels {
                        self.resize_wide_generic(samples, out_width, channel);
                    }
                }
            }
        } else if self.blends.is_empty() {
            match self.channels {
                1 => self.resize_wide_gray(samples, out_width),
                3 => self.resize_wide_rgb(samples, out_width),
                _ => {
                    for channel in 0..self.channels {
                        self.resize_wide_generic(samples, out_width, channel);
                    }
                }
            }
        } else {
            match self.channels {
                1 => self.resize_blend_gray(samples),
                3 => self.resize_blend_rgb(samples),
                _ => self.resize_blend_generic(samples),
            }
        }

        self.push_vertical_from_horizontal(contribution, step);
        self.row += 1;
    }

    fn push_vertical_from_horizontal(&mut self, contribution: u32, step: RowStep) {
        match step {
            RowStep::Emit(0) => {
                self.ready.reserve(self.horizontal.len());
                self.ready
                    .extend(self.vertical.iter_mut().zip(&self.horizontal).map(
                        |(sum, &sample)| {
                            let value =
                                (*sum + sample * contribution + VERTICAL_ROUND) >> VERTICAL_SHIFT;
                            *sum = 0;
                            value.to_le_bytes()[0]
                        },
                    ));
            }
            RowStep::Emit(remainder) => {
                self.ready.reserve(self.horizontal.len());
                self.ready
                    .extend(self.vertical.iter_mut().zip(&self.horizontal).map(
                        |(sum, &sample)| {
                            let value =
                                (*sum + sample * contribution + VERTICAL_ROUND) >> VERTICAL_SHIFT;
                            *sum = sample * remainder;
                            value.to_le_bytes()[0]
                        },
                    ));
            }
            RowStep::Accumulate => {
                for (sum, &sample) in self.vertical.iter_mut().zip(&self.horizontal) {
                    *sum += sample * contribution;
                }
            }
        }
    }

    fn push_vertical_only(&mut self, samples: &[u8], contribution: u32, step: RowStep) {
        match step {
            RowStep::Emit(0) => {
                self.ready.reserve(self.vertical.len());
                self.ready
                    .extend(self.vertical.iter_mut().zip(samples).map(|(sum, &byte)| {
                        let sample = u32::from(byte) << SAMPLE_BITS;
                        let value =
                            (*sum + sample * contribution + VERTICAL_ROUND) >> VERTICAL_SHIFT;
                        *sum = 0;
                        value.to_le_bytes()[0]
                    }));
            }
            RowStep::Emit(remainder) => {
                self.ready.reserve(self.vertical.len());
                self.ready
                    .extend(self.vertical.iter_mut().zip(samples).map(|(sum, &byte)| {
                        let sample = u32::from(byte) << SAMPLE_BITS;
                        let value =
                            (*sum + sample * contribution + VERTICAL_ROUND) >> VERTICAL_SHIFT;
                        *sum = sample * remainder;
                        value.to_le_bytes()[0]
                    }));
            }
            RowStep::Accumulate => {
                for (sum, &byte) in self.vertical.iter_mut().zip(samples) {
                    *sum += (u32::from(byte) << SAMPLE_BITS) * contribution;
                }
            }
        }
    }

    fn resize_blend_generic(&mut self, samples: &[u8]) {
        let channels = self.channels;
        let (safe, tail) = self.blends.split_at(self.safe_blends);
        let split = self.safe_blends * channels;
        let (safe_horizontal, tail_horizontal) = self.horizontal.split_at_mut(split);
        for (values, &blend) in safe_horizontal.chunks_exact_mut(channels).zip(safe) {
            let at = usize::try_from(blend.offset).unwrap_or_default();
            for (channel, value) in values.iter_mut().enumerate() {
                *value = blend.sample_three(
                    samples[at + channel],
                    samples[at + channels + channel],
                    samples[at + 2 * channels + channel],
                );
            }
        }
        for (values, &blend) in tail_horizontal.chunks_exact_mut(channels).zip(tail) {
            let at = usize::try_from(blend.offset).unwrap_or_default();
            for (channel, value) in values.iter_mut().enumerate() {
                *value = blend.sample_two(samples[at + channel], samples[at + channels + channel]);
            }
        }
    }

    fn resize_blend_gray(&mut self, samples: &[u8]) {
        let (safe, tail) = self.blends.split_at(self.safe_blends);
        let (safe_horizontal, tail_horizontal) = self.horizontal.split_at_mut(self.safe_blends);
        for (value, &blend) in safe_horizontal.iter_mut().zip(safe) {
            let at = usize::try_from(blend.offset).unwrap_or_default();
            if let Some(&[first, second, third]) =
                samples.get(at..).and_then(<[u8]>::first_chunk::<3>)
            {
                *value = blend.sample_three(first, second, third);
            }
        }
        for (value, &blend) in tail_horizontal.iter_mut().zip(tail) {
            let at = usize::try_from(blend.offset).unwrap_or_default();
            if let Some(&[first, second]) = samples.get(at..).and_then(<[u8]>::first_chunk::<2>) {
                *value = blend.sample_two(first, second);
            }
        }
    }

    fn resize_blend_rgb(&mut self, samples: &[u8]) {
        let (safe, tail) = self.blends.split_at(self.safe_blends);
        let split = self.safe_blends * 3;
        let (safe_horizontal, tail_horizontal) = self.horizontal.split_at_mut(split);
        for (values, &blend) in safe_horizontal.as_chunks_mut::<3>().0.iter_mut().zip(safe) {
            let at = usize::try_from(blend.offset).unwrap_or_default();
            if let Some(&[r0, g0, b0, r1, g1, b1, r2, g2, b2]) =
                samples.get(at..).and_then(<[u8]>::first_chunk::<9>)
            {
                values[0] = blend.sample_three(r0, r1, r2);
                values[1] = blend.sample_three(g0, g1, g2);
                values[2] = blend.sample_three(b0, b1, b2);
            }
        }
        for (values, &blend) in tail_horizontal.as_chunks_mut::<3>().0.iter_mut().zip(tail) {
            let at = usize::try_from(blend.offset).unwrap_or_default();
            if let Some(&[r0, g0, b0, r1, g1, b1]) =
                samples.get(at..).and_then(<[u8]>::first_chunk::<6>)
            {
                values[0] = blend.sample_two(r0, r1);
                values[1] = blend.sample_two(g0, g1);
                values[2] = blend.sample_two(b0, b1);
            }
        }
    }

    fn resize_box_gray(&mut self, samples: &[u8]) {
        let factor = self.box_factor;
        let divisor = u32::try_from(factor).unwrap_or(1);
        let reciprocal = self.box_reciprocal;
        for (value, group) in self.horizontal.iter_mut().zip(samples.chunks_exact(factor)) {
            let mut sum = 0_u32;
            for &byte in group {
                sum += u32::from(byte);
            }
            *value = divide_width_with(sum, divisor, reciprocal);
        }
    }

    fn resize_box_rgb(&mut self, samples: &[u8]) {
        let factor = self.box_factor;
        let divisor = u32::try_from(factor).unwrap_or(1);
        let reciprocal = self.box_reciprocal;
        for (slot, group) in self
            .horizontal
            .as_chunks_mut::<3>()
            .0
            .iter_mut()
            .zip(samples.chunks_exact(factor * 3))
        {
            let mut red = 0_u32;
            let mut green = 0_u32;
            let mut blue = 0_u32;
            for pixel in group.as_chunks::<3>().0 {
                red += u32::from(pixel[0]);
                green += u32::from(pixel[1]);
                blue += u32::from(pixel[2]);
            }
            slot[0] = divide_width_with(red, divisor, reciprocal);
            slot[1] = divide_width_with(green, divisor, reciprocal);
            slot[2] = divide_width_with(blue, divisor, reciprocal);
        }
    }

    fn resize_wide_generic(&mut self, samples: &[u8], out_width: u32, channel: usize) {
        let channels = self.channels;
        let mut pos = channel;
        let mut edge = out_width;
        let width = self.width;
        let reciprocal = self.width_reciprocal;
        for value in self.horizontal.iter_mut().skip(channel).step_by(channels) {
            let mut remaining = width;
            let mut sum = 0_u32;
            while remaining >= edge {
                sum += u32::from(samples[pos]) * edge;
                remaining -= edge;
                pos += channels;
                edge = out_width;
            }
            if remaining != 0 {
                sum += u32::from(samples[pos]) * remaining;
                edge -= remaining;
            }
            *value = divide_width_with(sum, width, reciprocal);
        }
    }

    fn resize_wide_gray(&mut self, samples: &[u8], out_width: u32) {
        let mut pos = 0_usize;
        let mut edge = out_width;
        let width = self.width;
        let reciprocal = self.width_reciprocal;
        for value in &mut self.horizontal {
            let mut remaining = width;
            let mut sum = 0_u32;
            while remaining >= edge {
                sum += u32::from(samples[pos]) * edge;
                remaining -= edge;
                pos += 1;
                edge = out_width;
            }
            if remaining != 0 {
                sum += u32::from(samples[pos]) * remaining;
                edge -= remaining;
            }
            *value = divide_width_with(sum, width, reciprocal);
        }
    }

    fn resize_wide_rgb(&mut self, samples: &[u8], out_width: u32) {
        let mut pos = 0_usize;
        let mut edge = out_width;
        let width = self.width;
        let reciprocal = self.width_reciprocal;
        for slot in self.horizontal.as_chunks_mut::<3>().0 {
            let mut remaining = width;
            let mut red = 0_u32;
            let mut green = 0_u32;
            let mut blue = 0_u32;
            while remaining >= edge {
                if let Some(&[ch0, ch1, ch2]) =
                    samples.get(pos..).and_then(<[u8]>::first_chunk::<3>)
                {
                    red += u32::from(ch0) * edge;
                    green += u32::from(ch1) * edge;
                    blue += u32::from(ch2) * edge;
                }
                remaining -= edge;
                pos += 3;
                edge = out_width;
            }
            if remaining != 0 {
                if let Some(&[ch0, ch1, ch2]) =
                    samples.get(pos..).and_then(<[u8]>::first_chunk::<3>)
                {
                    red += u32::from(ch0) * remaining;
                    green += u32::from(ch1) * remaining;
                    blue += u32::from(ch2) * remaining;
                }
                edge -= remaining;
            }
            slot[0] = divide_width_with(red, width, reciprocal);
            slot[1] = divide_width_with(green, width, reciprocal);
            slot[2] = divide_width_with(blue, width, reciprocal);
        }
    }

    pub(crate) fn rows(&self) -> &[u8] {
        &self.ready[self.cursor..]
    }
}

fn divide_width_with(sum: u32, width: u32, reciprocal: u64) -> u32 {
    let numerator = (u64::from(sum) << SAMPLE_BITS) + (u64::from(width) >> 1_u32);
    let estimate = (numerator * reciprocal) >> 32_u32;
    let adjusted = estimate - u64::from(estimate * u64::from(width) > numerator);
    u32::try_from(adjusted).unwrap_or_default()
}

const fn weight(amount: u32, total: u32) -> u32 {
    ((amount << WEIGHT_BITS) + (total >> 1_i32)) / total
}

#[cfg(test)]
mod tests {
    use super::{AreaRows, divide_width_with};

    #[test]
    fn fractional_coverage_is_area_weighted_on_both_axes() {
        let mut resize = AreaRows::new(3, 3, 2, 2, 1);
        resize.push(&[0, 90, 180]);
        assert_eq!(resize.rows(), []);
        resize.push(&[30, 120, 210]);
        assert_eq!(resize.rows(), [40, 160]);
        resize.consume(1);
        resize.push(&[60, 150, 240]);
        assert_eq!(resize.rows(), [80, 200]);
    }

    #[test]
    fn interleaved_channels_are_filtered_independently() {
        for (width, out_width) in [(4, 2), (3, 2), (9, 2), (6, 2), (10, 3)] {
            let mut resize = AreaRows::new(width, 2, out_width, 1, 3);
            let row: Vec<u8> = (0..width).flat_map(|_| [10, 128, 250]).collect();
            resize.push(&row);
            resize.push(&row);
            let mut output = Vec::new();
            resize.drain_into(&mut output);
            assert_eq!(
                output,
                [10, 128, 250].repeat(out_width),
                "{width}->{out_width}"
            );
        }
        let mut resize = AreaRows::new(4, 2, 2, 1, 3);
        resize.push(&[0, 100, 200, 20, 120, 220, 40, 0, 0, 60, 0, 0]);
        resize.push(&[0, 100, 200, 20, 120, 220, 40, 0, 0, 60, 0, 0]);
        assert_eq!(resize.rows(), [10, 110, 210, 50, 0, 0]);
    }

    #[test]
    fn reciprocal_division_matches_exact_integer_division() {
        for width in [1_u32, 2, 3, 7, 17, 193, 1240, 2480, 3720, 0xFFFF] {
            let reciprocal = (1_u64 << 32_u32).div_ceil(u64::from(width));
            let max_sum = 255_u32 * width;
            for sum in [
                0_u32,
                1,
                width / 2,
                width,
                max_sum / 2,
                max_sum - 1,
                max_sum,
            ] {
                let expected = ((sum << 8_u32) + (width >> 1_u32)) / width;
                assert_eq!(
                    divide_width_with(sum, width, reciprocal),
                    expected,
                    "width={width} sum={sum}"
                );
            }
        }
    }

    #[test]
    fn optimized_area_paths_match_reference_horizontal_filter() {
        for channels in [1_usize, 3, 4] {
            for (width, height, out_width, out_height) in [
                (12_usize, 8_usize, 12_usize, 8_usize),
                (12, 8, 12, 5),
                (12, 8, 9, 6),
                (12, 8, 6, 4),
                (12, 8, 4, 3),
                (15, 7, 4, 3),
            ] {
                let mut rows = AreaRows::new(width, height, out_width, out_height, channels);
                let mut output = Vec::new();
                for row_index in 0..height {
                    let row: Vec<u8> = (0..width * channels)
                        .map(|index| u8::try_from((index * 17 + row_index * 31) % 256).unwrap())
                        .collect();
                    rows.push(&row);
                    rows.drain_into(&mut output);
                }
                assert_eq!(
                    output.len(),
                    out_width * out_height * channels,
                    "c={channels} {width}x{height}->{out_width}x{out_height}"
                );
            }
        }
    }
}
