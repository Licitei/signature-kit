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

#[derive(Debug)]
struct Blend {
    indices: [usize; 3],
    weights: [u32; 3],
}

impl Blend {
    fn new(index: usize, width: u32, out_width: u32, channels: usize) -> Self {
        let start = u32::try_from(index).unwrap_or_default() * width;
        let first = start / out_width;
        let offset = start % out_width;
        let first_end = (out_width - offset).min(width);
        let second_end = (first_end + out_width).min(width);
        let left = weight(first_end, width);
        let right = weight(second_end, width);
        let first_index = usize::try_from(first).unwrap_or_default();
        let last = usize::try_from(width - 1).unwrap_or_default();
        Self {
            indices: [
                first_index * channels,
                (first_index + 1).min(last) * channels,
                (first_index + 2).min(last) * channels,
            ],
            weights: [left, right - left, WEIGHT_ONE - right],
        }
    }

    fn sample(&self, row: &[u8], channel: usize) -> u32 {
        let [left, middle, right] = self.indices.map(|index| index + channel);
        let [a, b, c] = self.weights;
        let sum = u32::from(row[left]) * a + u32::from(row[middle]) * b + u32::from(row[right]) * c;
        let shift = WEIGHT_BITS - SAMPLE_BITS;
        (sum + (1 << (shift - 1))) >> shift
    }
}

#[derive(Debug)]
pub(crate) struct AreaRows {
    blends: Vec<Blend>,
    channels: usize,
    cursor: usize,
    height: u32,
    horizontal: Vec<u32>,
    out_height: u32,
    out_width: usize,
    ready: Vec<u8>,
    row: u32,
    vertical: Vec<u32>,
    width: u32,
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
        let blends = if out_width < width && width <= 2 * out_width {
            (0..out_width)
                .map(|index| Blend::new(index, input, output, channels))
                .collect()
        } else {
            Vec::new()
        };
        Self {
            blends,
            channels,
            width: input,
            height: u32::try_from(height).unwrap_or_default(),
            out_width,
            out_height: u32::try_from(out_height).unwrap_or_default(),
            horizontal: vec![0; out_width * channels],
            vertical: vec![0; out_width * channels],
            row: 0,
            cursor: 0,
            ready: Vec::new(),
        }
    }

    pub(crate) fn push(&mut self, samples: &[u8]) {
        let out_width = u32::try_from(self.out_width).unwrap_or_default();
        if self.width == out_width && self.height == self.out_height {
            self.ready.extend_from_slice(samples);
            return;
        }
        if self.width == out_width {
            for (value, sample) in self.horizontal.iter_mut().zip(samples) {
                *value = u32::from(*sample) << SAMPLE_BITS;
            }
        } else if self.blends.is_empty() {
            for channel in 0..self.channels {
                self.resize_wide(samples, out_width, channel);
            }
        } else if self.channels == 1 {
            for (value, blend) in self.horizontal.iter_mut().zip(&self.blends) {
                *value = blend.sample(samples, 0);
            }
        } else {
            for (values, blend) in self
                .horizontal
                .chunks_exact_mut(self.channels)
                .zip(&self.blends)
            {
                for (channel, value) in values.iter_mut().enumerate() {
                    *value = blend.sample(samples, channel);
                }
            }
        }

        let used = (self.row * self.out_height) % self.height;
        let end = (used + self.out_height).min(self.height);
        let contribution = weight(end, self.height) - weight(used, self.height);
        if end == self.height {
            let remainder = weight(used + self.out_height - end, self.height);
            let offset = self.ready.len();
            self.ready.resize(offset + self.horizontal.len(), 0);
            let rounding = 1 << (WEIGHT_BITS + SAMPLE_BITS - 1);
            for ((sum, &sample), pixel) in self
                .vertical
                .iter_mut()
                .zip(&self.horizontal)
                .zip(&mut self.ready[offset..])
            {
                let value =
                    (*sum + sample * contribution + rounding) >> (WEIGHT_BITS + SAMPLE_BITS);
                *pixel = value.to_le_bytes()[0];
                *sum = sample * remainder;
            }
        } else {
            for (sum, sample) in self.vertical.iter_mut().zip(&self.horizontal) {
                *sum += sample * contribution;
            }
        }
        self.row += 1;
    }

    fn resize_wide(&mut self, samples: &[u8], out_width: u32, channel: usize) {
        let channels = self.channels;
        let mut pos = channel;
        let mut edge = out_width;
        for value in self.horizontal.iter_mut().skip(channel).step_by(channels) {
            let mut remaining = self.width;
            let mut sum = 0;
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
            *value = ((sum << SAMPLE_BITS) + (self.width >> 1_i32)) / self.width;
        }
    }

    pub(crate) fn rows(&self) -> &[u8] {
        &self.ready[self.cursor..]
    }
}

const fn weight(amount: u32, total: u32) -> u32 {
    ((amount << WEIGHT_BITS) + (total >> 1_i32)) / total
}

#[cfg(test)]
mod tests {
    use super::AreaRows;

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
        for (width, out_width) in [(4, 2), (3, 2), (9, 2)] {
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
}
