use core::f64::consts::TAU;
use core::fmt::{Result as FmtResult, Write as _};
use core::iter::repeat_with;

use signature_kit_pdf_core::{
    deflate::zlib_compress_best,
    failure::{Failure, Outcome},
    write::Composition,
};

use crate::images::{Image, Luma};
use crate::noise::{blue, fbm};
use crate::spec::Reader;

const MAX_CELLS: usize = 2_000_000;

#[derive(Debug)]
pub(crate) struct Dither {
    pub(crate) angle: f64,
    pub(crate) cell: f64,
    pub(crate) fade: Option<[f64; 3]>,
    pub(crate) knockout: bool,
    pub(crate) method: u8,
    pub(crate) palette: Vec<u32>,
    pub(crate) period: f64,
    pub(crate) source: Source,
    pub(crate) tone: [f64; 3],
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum Fit {
    Contain,
    Cover,
}

#[derive(Debug)]
pub(crate) struct Raster {
    bits: u8,
    columns: usize,
    data: Vec<u8>,
    rows: usize,
}

#[derive(Debug)]
pub(crate) enum Source {
    Image(u32, Fit),
    Linear(f64),
    Noise(u32, f64, u8),
    Radial([f64; 3]),
    Ridges(u32, u8, [f64; 5]),
}

#[derive(Clone, Copy, Debug)]
struct Grid {
    cell: f64,
    columns: usize,
    height: f64,
    rows: usize,
    width: f64,
}

impl Dither {
    fn diffuse(&self, tones: &mut [f64], grid: Grid) -> Vec<u8> {
        let top = f64::from(u8::try_from(self.palette.len().saturating_sub(1)).unwrap_or(1));
        for tone in tones.iter_mut() {
            *tone *= top;
        }
        let mut indices = vec![0_u8; tones.len()];
        let floyd = self.method == 4;
        for row in 0..grid.rows {
            let reverse = floyd && row & 1 == 1;
            for step in 0..grid.columns {
                let column = if reverse {
                    grid.columns.saturating_sub(1).saturating_sub(step)
                } else {
                    step
                };
                let at = row.saturating_mul(grid.columns).saturating_add(column);
                let wanted = tones.get(at).copied().unwrap_or_default();
                let chosen = wanted.round().max(0.0_f64).min(top);
                if let Some(slot) = indices.get_mut(at) {
                    *slot = level(chosen);
                }
                let error = wanted - chosen;
                let mut spread = |dx: isize, dy: usize, share: f64| {
                    let shift = if reverse { dx.saturating_neg() } else { dx };
                    let Some(target) = column.checked_add_signed(shift) else {
                        return;
                    };
                    let line = row.saturating_add(dy);
                    if target >= grid.columns || line >= grid.rows {
                        return;
                    }
                    let index = line.saturating_mul(grid.columns).saturating_add(target);
                    if let Some(tone) = tones.get_mut(index) {
                        *tone += error * share;
                    }
                };
                if floyd {
                    spread(1, 0, 0.437_5_f64);
                    spread(-1, 1, 0.187_5_f64);
                    spread(0, 1, 0.312_5_f64);
                    spread(1, 1, 0.062_5_f64);
                } else {
                    for (dx, dy) in [(1, 0), (2, 0), (-1, 1), (0, 1), (1, 1), (0, 2)] {
                        spread(dx, dy, 0.125_f64);
                    }
                }
            }
        }
        indices
    }

    fn dissolve(&self, indices: &mut [u8], grid: Grid) {
        let Some([angle, from, to]) = self.fade else {
            return;
        };
        let paper = level(f64::from(
            u8::try_from(self.palette.len().saturating_sub(1)).unwrap_or(1),
        ));
        let (sin, cos) = angle.to_radians().sin_cos();
        let extent = (cos.abs() + sin.abs()).max(0.000_1_f64);
        let span = (to - from).abs().max(0.000_1_f64);
        for (at, index) in indices.iter_mut().enumerate() {
            let column = at.checked_rem(grid.columns).unwrap_or_default();
            let row = at.checked_div(grid.columns).unwrap_or_default();
            let fx = (float(column) + 0.5_f64) * grid.cell / grid.width;
            let fy = (float(row) + 0.5_f64) * grid.cell / grid.height;
            let along = ((fx - 0.5_f64) * cos + (fy - 0.5_f64) * sin) / extent + 0.5_f64;
            let amount = ((along - from) / span).clamp(0.0_f64, 1.0_f64);
            let eased = amount * amount * (3.0_f64 - 2.0_f64 * amount);
            if eased > blue(column.saturating_add(19), row.saturating_add(37)) {
                *index = paper;
            }
        }
    }

    fn field(&self, grid: Grid, images: &[Image<'_>]) -> Outcome<Vec<f64>> {
        let luma = match self.source {
            Source::Image(index, _) => Some(
                images
                    .get(usize::try_from(index).unwrap_or(usize::MAX))
                    .ok_or_else(|| Failure::request("Unknown image"))?
                    .luma()?,
            ),
            Source::Linear(_) | Source::Noise(..) | Source::Radial(_) | Source::Ridges(..) => None,
        };
        let skylines: Vec<Vec<[f64; 3]>> = match self.source {
            Source::Ridges(seed, layers, shape) => (0..grid.columns)
                .map(|column| {
                    let px = (float(column) + 0.5_f64) * grid.cell;
                    skyline(seed, layers, shape, px / grid.height)
                })
                .collect(),
            Source::Image(..) | Source::Linear(_) | Source::Noise(..) | Source::Radial(_) => {
                Vec::new()
            }
        };
        let [brightness, contrast, gamma] = self.tone;
        let mut tones = Vec::with_capacity(grid.columns.saturating_mul(grid.rows));
        for row in 0..grid.rows {
            for column in 0..grid.columns {
                let px = (float(column) + 0.5_f64) * grid.cell;
                let py = (float(row) + 0.5_f64) * grid.cell;
                let (fx, fy) = (px / grid.width, py / grid.height);
                let raw = match (&self.source, &luma) {
                    (Source::Image(_, fit), Some(pixels)) => {
                        sample(pixels, grid, *fit, column, row)
                    }
                    (Source::Linear(angle), _) => {
                        let (sin, cos) = angle.to_radians().sin_cos();
                        let extent = (cos.abs() + sin.abs()).max(0.000_1_f64);
                        ((fx - 0.5_f64) * cos + (fy - 0.5_f64) * sin) / extent + 0.5_f64
                    }
                    (Source::Radial([cx, cy, radius]), _) => {
                        let dx = (fx - cx) * grid.width;
                        let dy = (fy - cy) * grid.height;
                        let reach = radius * grid.width.max(grid.height);
                        (dx * dx + dy * dy).sqrt() / reach.max(0.000_1_f64)
                    }
                    (Source::Noise(seed, scale, octaves), _) => {
                        let size = scale.max(0.1_f64);
                        fbm(px / size, py / size, *seed, *octaves)
                    }
                    (Source::Ridges(seed, _, shape), _) => ridges(
                        *seed,
                        *shape,
                        skylines.get(column).map_or(&[], Vec::as_slice),
                        px / grid.height,
                        fy,
                    ),
                    (Source::Image(..), None) => 1.0_f64,
                };
                let mut tone = ((raw - 0.5_f64) * (1.0_f64 + contrast) + 0.5_f64 + brightness)
                    .clamp(0.0_f64, 1.0_f64);
                if (gamma - 1.0_f64).abs() > 0.001_f64 {
                    tone = tone.powf(gamma);
                }
                tones.push(tone.clamp(0.0_f64, 1.0_f64));
            }
        }
        Ok(tones)
    }

    pub(crate) fn key(&self, width: f64, height: f64) -> String {
        format!("{self:?}|{width:.2}|{height:.2}")
    }

    fn ordered(&self, tones: &[f64], grid: Grid) -> Vec<u8> {
        let top = f64::from(u8::try_from(self.palette.len().saturating_sub(1)).unwrap_or(1));
        let (sin, cos) = self.angle.to_radians().sin_cos();
        let period = self.period.max(2.0_f64);
        let mut indices = Vec::with_capacity(tones.len());
        for (at, tone) in tones.iter().enumerate() {
            let column = at.checked_rem(grid.columns).unwrap_or_default();
            let row = at.checked_div(grid.columns).unwrap_or_default();
            let threshold = match self.method {
                0 => bayer(column, row, 1),
                1 => bayer(column, row, 2),
                2 => bayer(column, row, 3),
                6 | 7 => {
                    let (x, y) = (float(column), float(row));
                    let across = (x * cos + y * sin) / period;
                    let along = (y * cos - x * sin) / period;
                    if self.method == 6 {
                        0.5_f64 + 0.25_f64 * ((across * TAU).cos() + (along * TAU).cos())
                    } else {
                        0.5_f64 + 0.5_f64 * (across * TAU).cos()
                    }
                }
                _ => blue(column, row),
            };
            let scaled = tone * top;
            let base = scaled.floor().min(top);
            let lift = if scaled - base > threshold.clamp(0.002_f64, 0.998_f64) {
                1.0_f64
            } else {
                0.0_f64
            };
            indices.push(level((base + lift).min(top)));
        }
        indices
    }

    pub(crate) fn raster(&self, width: f64, height: f64, images: &[Image<'_>]) -> Outcome<Raster> {
        let cell = self.cell.max(0.1_f64);
        let columns = count((width / cell).ceil()).max(1);
        let rows = count((height / cell).ceil()).max(1);
        if columns.saturating_mul(rows) > MAX_CELLS {
            return Err(Failure::limit("Dither grid has too many cells"));
        }
        let grid = Grid {
            cell,
            columns,
            height: height.max(cell),
            rows,
            width: width.max(cell),
        };
        let mut tones = self.field(grid, images)?;
        let mut indices = if matches!(self.method, 4 | 5) {
            self.diffuse(&mut tones, grid)
        } else {
            self.ordered(&tones, grid)
        };
        self.dissolve(&mut indices, grid);
        let bits: u8 = match self.palette.len() {
            0..=2 => 1,
            3..=4 => 2,
            _ => 4,
        };
        let stride = columns
            .saturating_mul(usize::from(bits))
            .saturating_add(7)
            .wrapping_shr(3);
        let mut data = vec![0_u8; stride.saturating_mul(rows)];
        for (at, index) in indices.iter().enumerate() {
            let column = at.checked_rem(columns).unwrap_or_default();
            let row = at.checked_div(columns).unwrap_or_default();
            let bit = column.saturating_mul(usize::from(bits));
            let shift = 8_usize
                .saturating_sub(usize::from(bits))
                .saturating_sub(bit & 7);
            if let Some(byte) = data.get_mut(
                row.saturating_mul(stride)
                    .saturating_add(bit.wrapping_shr(3)),
            ) {
                *byte |= index.wrapping_shl(u32::try_from(shift).unwrap_or_default());
            }
        }
        Ok(Raster {
            bits,
            columns,
            data,
            rows,
        })
    }

    pub(crate) const fn stencil(&self) -> bool {
        self.knockout && self.palette.len() == 2
    }
}

impl Raster {
    pub(crate) fn size(&self, cell: f64) -> [f64; 2] {
        [float(self.columns) * cell, float(self.rows) * cell]
    }

    pub(crate) fn write(&self, pdf: &mut Composition, dither: &Dither) -> u32 {
        let Self {
            bits,
            columns,
            data,
            rows,
        } = self;
        let mut entries = format!(
            "/Type /XObject /Subtype /Image /Width {columns} /Height {rows} /BitsPerComponent {bits} /Filter /FlateDecode "
        );
        if dither.stencil() {
            entries.push_str("/ImageMask true");
        } else {
            let last = dither.palette.len().saturating_sub(1);
            let _space: FmtResult = write!(entries, "/ColorSpace [/Indexed /DeviceRGB {last} <");
            for color in &dither.palette {
                let _color: FmtResult = write!(entries, "{:06X}", color & 0x00ff_ffff);
            }
            entries.push_str(">]");
            if dither.knockout {
                let _mask: FmtResult = write!(entries, " /Mask [{last} {last}]");
            }
        }
        pdf.stream(&entries, &zlib_compress_best(data))
    }
}

fn bayer(column: usize, row: usize, order: u32) -> f64 {
    let mut value = 0_usize;
    for bit in 0..order {
        let across = column.wrapping_shr(bit) & 1;
        let down = row.wrapping_shr(bit) & 1;
        value = value.wrapping_shl(2) | ((across ^ down).wrapping_shl(1) | down);
    }
    let cells = 1_usize.wrapping_shl(order.saturating_mul(2));
    (float(value) + 0.5_f64) / float(cells)
}

#[expect(
    clippy::as_conversions,
    clippy::cast_possible_truncation,
    clippy::cast_sign_loss,
    reason = "float to integer casts saturate and map NaN to zero, which is the wanted behaviour for grid sizes"
)]
pub(crate) const fn count(value: f64) -> usize {
    value as usize
}

#[expect(
    clippy::as_conversions,
    clippy::cast_precision_loss,
    reason = "grid coordinates stay far below 2^52, where f64 is exact"
)]
pub(crate) const fn float(value: usize) -> f64 {
    value as f64
}

#[expect(
    clippy::as_conversions,
    clippy::cast_possible_truncation,
    clippy::cast_sign_loss,
    reason = "palette levels are clamped to 0..=15 before the cast"
)]
const fn level(value: f64) -> u8 {
    value as u8
}

pub(crate) fn parse(reader: &mut Reader<'_>) -> Option<Dither> {
    let source = match reader.byte()? {
        0 => Source::Image(
            reader.word()?,
            if reader.byte()? == 0 {
                Fit::Contain
            } else {
                Fit::Cover
            },
        ),
        1 => Source::Linear(reader.number()?),
        2 => Source::Radial([reader.number()?, reader.number()?, reader.number()?]),
        3 => {
            let seed = reader.word()?;
            let scale = reader.number()?;
            let octaves = reader.byte()?;
            if scale <= 0.0_f64 || !(1..=6).contains(&octaves) {
                return None;
            }
            Source::Noise(seed, scale, octaves)
        }
        4 => {
            let seed = reader.word()?;
            let layers = reader.byte()?;
            let shape = [
                reader.number()?,
                reader.number()?,
                reader.number()?,
                reader.number()?,
                reader.number()?,
            ];
            if !(1..=8).contains(&layers)
                || shape
                    .iter()
                    .any(|value| !(0.0_f64..=1.0_f64).contains(value))
            {
                return None;
            }
            Source::Ridges(seed, layers, shape)
        }
        _ => return None,
    };
    let method = reader.byte()?;
    let cell = reader.number()?;
    let angle = reader.number()?;
    let period = reader.number()?;
    let tone = [reader.number()?, reader.number()?, reader.number()?];
    let [brightness, contrast, gamma] = tone;
    let fade = match reader.byte()? {
        0 => None,
        1 => Some([reader.number()?, reader.number()?, reader.number()?]),
        _ => return None,
    };
    let knockout = reader.byte()? != 0;
    let colors = reader.count(16)?;
    let palette = repeat_with(|| reader.word().map(|color| color & 0x00ff_ffff))
        .take(colors)
        .collect::<Option<Vec<_>>>()?;
    let valid = method <= 7
        && (0.1_f64..=200.0_f64).contains(&cell)
        && (2.0_f64..=400.0_f64).contains(&period)
        && (-1.0_f64..=1.0_f64).contains(&brightness)
        && (-1.0_f64..=4.0_f64).contains(&contrast)
        && (0.1_f64..=10.0_f64).contains(&gamma)
        && palette.len() >= 2;
    valid.then_some(Dither {
        angle,
        cell,
        fade,
        knockout,
        method,
        palette,
        period,
        source,
        tone,
    })
}

fn ridges(seed: u32, shape: [f64; 5], skyline: &[[f64; 3]], across: f64, down: f64) -> f64 {
    let [horizon, _, _, sky, light] = shape;
    let total = float(skyline.len().max(1));
    let mut tone = sky + 0.14_f64 * (down / horizon.max(0.05_f64)).min(1.0_f64);
    for (layer, [crest, rise, cliff]) in skyline.iter().enumerate() {
        if down >= *crest {
            let depth = (float(layer) + 1.0_f64) / total;
            let face = (rise * 0.45_f64).max(0.01_f64);
            let lit = (1.0_f64 - (down - crest) / face).clamp(0.0_f64, 1.0_f64) * cliff * light;
            let body = sky * 0.78_f64 * (1.0_f64 - depth) + 0.05_f64 * depth;
            let strata = fbm(
                across * 23.0_f64,
                down * 31.0_f64,
                seed.wrapping_add(977),
                2,
            ) - 0.5_f64;
            tone = body + (0.66_f64 - body) * lit + strata * 0.09_f64;
        }
    }
    tone
}

fn sample(pixels: &Luma, grid: Grid, fit: Fit, column: usize, row: usize) -> f64 {
    let [wide, tall] = pixels.size();
    let fit_x = grid.width / wide;
    let fit_y = grid.height / tall;
    let factor = if fit == Fit::Cover {
        fit_x.max(fit_y)
    } else {
        fit_x.min(fit_y)
    };
    let left = (grid.width - wide * factor) * 0.5_f64;
    let top = (grid.height - tall * factor) * 0.5_f64;
    let from_x = (float(column) * grid.cell - left) / factor;
    let from_y = (float(row) * grid.cell - top) / factor;
    let span = grid.cell / factor;
    if from_x + span <= 0.0_f64 || from_y + span <= 0.0_f64 || from_x >= wide || from_y >= tall {
        return 1.0_f64;
    }
    pixels.mean(from_x, from_y, from_x + span, from_y + span)
}

fn skyline(seed: u32, layers: u8, shape: [f64; 5], across: f64) -> Vec<[f64; 3]> {
    let [horizon, relief, mesa, _, _] = shape;
    let total = f64::from(layers);
    (0..layers)
        .zip(0_u32..)
        .map(|(layer, offset)| {
            let depth = (f64::from(layer) + 1.0_f64) / total;
            let base = horizon + (1.0_f64 - horizon) * (f64::from(layer) / total) * 0.9_f64;
            let frequency = 0.9_f64 + 0.7_f64 * f64::from(layer);
            let raw = fbm(
                across * frequency + f64::from(layer) * 7.31_f64,
                0.5_f64,
                seed.wrapping_add(offset.wrapping_mul(131)),
                4,
            );
            let step = ((raw - 0.42_f64) / 0.1_f64).clamp(0.0_f64, 1.0_f64);
            let cliff = step * step * (3.0_f64 - 2.0_f64 * step);
            let shaped = raw + (cliff * 0.85_f64 + raw * 0.15_f64 - raw) * mesa;
            let rise = relief * (0.7_f64 - 0.35_f64 * depth) * shaped;
            [base - rise, rise, cliff]
        })
        .collect()
}

#[cfg(test)]
mod tests {
    use super::{Dither, Raster, Source, bayer};

    fn linear(method: u8, palette: Vec<u32>) -> Dither {
        Dither {
            angle: 45.0_f64,
            cell: 1.0_f64,
            fade: None,
            knockout: false,
            method,
            palette,
            period: 6.0_f64,
            source: Source::Linear(0.0_f64),
            tone: [0.0_f64, 0.0_f64, 1.0_f64],
        }
    }

    #[test]
    fn bayer_thresholds_cover_every_level_once() {
        let mut seen: Vec<String> = (0_usize..4)
            .flat_map(|row| (0_usize..4).map(move |column| format!("{:.4}", bayer(column, row, 2))))
            .collect();
        seen.sort_unstable();
        seen.dedup();
        assert_eq!(seen.len(), 16);
        assert_eq!(seen.first().map(String::as_str), Some("0.0312"));
        assert_eq!(seen.last().map(String::as_str), Some("0.9688"));
    }

    #[test]
    fn every_method_keeps_the_ramp_direction() {
        for method in 0_u8..8 {
            let raster = linear(method, vec![0, 0x00ff_ffff])
                .raster(64.0_f64, 32.0_f64, &[])
                .unwrap();
            let lit = |skip: usize| -> u32 {
                raster
                    .data
                    .as_chunks::<8>()
                    .0
                    .iter()
                    .flat_map(|row| row.iter().skip(skip).take(2))
                    .map(|byte| byte.count_ones())
                    .sum()
            };
            let (dark, light, all) = (lit(0), lit(6), raster.data.len());
            assert!(dark < 160, "method {method} dark side {dark}");
            assert!(light > 352, "method {method} light side {light}");
            assert_eq!(all, 256);
        }
    }

    #[test]
    fn palettes_pick_the_smallest_sample_size() {
        for (colors, bits, bytes) in [
            (2_u32, 1_u8, 40_usize),
            (3, 2, 80),
            (4, 2, 80),
            (5, 4, 160),
            (16, 4, 160),
        ] {
            let raster = linear(3, (0..colors).collect())
                .raster(40.0_f64, 8.0_f64, &[])
                .unwrap();
            assert_eq!(raster.bits, bits);
            assert_eq!(raster.data.len(), bytes);
        }
    }

    #[test]
    fn fades_dissolve_into_the_last_palette_entry() {
        let mut dither = linear(3, vec![0, 0x0000_00ff, 0x00ff_ffff]);
        dither.tone = [-1.0_f64, 0.0_f64, 1.0_f64];
        dither.fade = Some([90.0_f64, 0.25_f64, 0.75_f64]);
        let raster = dither.raster(32.0_f64, 32.0_f64, &[]).unwrap();
        assert!(raster.data.iter().take(64).all(|byte| *byte == 0));
        assert!(raster.data.iter().skip(192).all(|byte| *byte == 0xaa));
        assert!(
            raster
                .data
                .iter()
                .all(|byte| byte & 0x55 == 0 || byte & 0xaa != 0)
        );
    }

    #[test]
    fn grids_beyond_the_cell_budget_fail() {
        let mut dither = linear(0, vec![0, 1]);
        dither.cell = 0.1_f64;
        let _failure = dither.raster(1_000.0_f64, 1_000.0_f64, &[]).unwrap_err();
        let _raster: Raster = dither.raster(100.0_f64, 100.0_f64, &[]).unwrap();
    }
}
