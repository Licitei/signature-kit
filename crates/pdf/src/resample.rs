#![expect(
    clippy::arithmetic_side_effects,
    clippy::indexing_slicing,
    clippy::integer_division,
    clippy::integer_division_remainder_used,
    reason = "the integer area filter is bounded by 16-bit JPEG dimensions"
)]

#[derive(Debug)]
pub(crate) struct AreaRows {
    cursor: usize,
    height: usize,
    horizontal: Vec<u32>,
    out_height: usize,
    out_width: usize,
    ready: Vec<u8>,
    row: usize,
    vertical: Vec<u32>,
    width: usize,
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
        self.cursor += rows * self.out_width;
        if self.cursor == self.ready.len() {
            self.ready.clear();
            self.cursor = 0;
        }
    }

    pub(crate) fn new(width: usize, height: usize, out_width: usize, out_height: usize) -> Self {
        Self {
            width,
            height,
            out_width,
            out_height,
            horizontal: vec![0; out_width],
            vertical: vec![0; out_width],
            row: 0,
            cursor: 0,
            ready: Vec::new(),
        }
    }

    pub(crate) fn push(&mut self, samples: &[u8]) {
        if self.width == self.out_width && self.height == self.out_height {
            self.ready.extend_from_slice(samples);
            return;
        }
        let out_width = u32::try_from(self.out_width).unwrap_or_default();
        let out_height = u32::try_from(self.out_height).unwrap_or_default();
        let width = u32::try_from(self.width).unwrap_or_default();
        let height = u32::try_from(self.height).unwrap_or_default();
        if self.width == self.out_width {
            for (value, sample) in self.horizontal.iter_mut().zip(samples) {
                *value = u32::from(*sample) * 256;
            }
        } else {
            let mut pos = 0;
            let mut edge = out_width;
            for value in &mut self.horizontal {
                let mut remaining = width;
                let mut sum = 0;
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
                *value = ((sum << 8_i32) + (width >> 1_i32)) / width;
            }
        }

        let row = u32::try_from(self.row).unwrap_or_default();
        let used = (row * out_height) % height;
        let take = (height - used).min(out_height);
        for (sum, sample) in self.vertical.iter_mut().zip(&self.horizontal) {
            *sum += sample * take;
        }
        if used + take == height {
            for (sum, sample) in self.vertical.iter_mut().zip(&self.horizontal) {
                let rounded = ((*sum + (height << 7_i32)) / height) >> 8_i32;
                self.ready.push(u8::try_from(rounded).unwrap_or_default());
                *sum = sample * (out_height - take);
            }
        }
        self.row += 1;
    }

    pub(crate) fn rows(&self) -> &[u8] {
        &self.ready[self.cursor..]
    }
}

#[cfg(test)]
mod tests {
    use super::AreaRows;

    #[test]
    fn fractional_coverage_is_area_weighted_on_both_axes() {
        let mut resize = AreaRows::new(3, 3, 2, 2);
        resize.push(&[0, 90, 180]);
        assert_eq!(resize.rows(), []);
        resize.push(&[30, 120, 210]);
        assert_eq!(resize.rows(), [40, 160]);
        resize.consume(1);
        resize.push(&[60, 150, 240]);
        assert_eq!(resize.rows(), [80, 200]);
    }
}
