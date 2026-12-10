#![expect(
    clippy::arithmetic_side_effects,
    clippy::indexing_slicing,
    clippy::integer_division,
    clippy::integer_division_remainder_used,
    reason = "the encoder uses fixed JPEG tables and checked 16-bit image geometry"
)]

use core::array;

use crate::jpeg_dct::{Divisor, divisors, forward};
use crate::jpeg_decode::{Block, ColorTransform, Decoder, Plane, has_stuffed_byte};
use crate::jpeg_huffman::Histogram;
use crate::jpeg_tables::{CHROMA_AC, CHROMA_DC, CHROMA_QUANT, LUMA_AC, LUMA_DC, LUMA_QUANT};

#[derive(Clone, Copy, Debug, Default)]
struct Code {
    length: u32,
    value: u32,
}

#[derive(Debug)]
struct Huffman([Code; 256]);

impl Huffman {
    const fn code(&self, symbol: usize) -> Code {
        self.0[symbol]
    }

    fn new(table: &[u8]) -> Self {
        let mut entries = [Code::default(); 256];
        let mut symbols = table[17..].iter();
        let mut value = 0;
        for (index, &count) in table[1..17].iter().enumerate() {
            let length = u32::try_from(index + 1).unwrap_or_default();
            for _ in 0..count {
                if let Some(&symbol) = symbols.next() {
                    entries[usize::from(symbol)] = Code { length, value };
                }
                value += 1;
            }
            value <<= 1_i32;
        }
        Self(entries)
    }
}

#[derive(Debug)]
struct Writer {
    bytes: Vec<u8>,
    count: u32,
    limit: usize,
    register: u64,
}

impl Writer {
    fn amplitude(&mut self, symbol: Code, value: i32, width: u32) {
        let mask = (1 << width) - 1;
        let amplitude = if value < 0_i32 {
            u32::try_from(value - 1_i32 + (1_i32 << width)).unwrap_or_default()
        } else {
            value.unsigned_abs() & mask
        };
        self.bits((symbol.value << width) | amplitude, symbol.length + width);
    }

    fn bits(&mut self, value: u32, length: u32) {
        self.register = (self.register << length) | u64::from(value);
        self.count += length;
        if self.count >= 32 {
            self.count -= 32;
            let [b0, b1, b2, b3, ..] = (self.register >> self.count).to_le_bytes();
            let bytes = [b3, b2, b1, b0];
            if has_stuffed_byte(bytes) {
                for byte in bytes {
                    self.bytes.push(byte);
                    if byte == 255 {
                        self.bytes.push(0);
                    }
                }
            } else {
                self.bytes.extend_from_slice(&bytes);
            }
        }
    }

    fn finish(mut self) -> Option<Vec<u8>> {
        self.flush_bytes();
        let padding = (8 - self.count) & 7;
        if padding != 0 {
            self.bits((1 << padding) - 1, padding);
            self.flush_bytes();
        }
        self.bytes.extend_from_slice(&[255, 217]);
        (self.bytes.len() < self.limit).then_some(self.bytes)
    }

    fn flush_bytes(&mut self) {
        while self.count >= 8 {
            self.count -= 8;
            let byte = (self.register >> self.count).to_le_bytes()[0];
            self.bytes.push(byte);
            if byte == 255 {
                self.bytes.push(0);
            }
        }
    }

    fn segment(&mut self, marker: u8, data: &[u8]) -> Option<()> {
        let length = u16::try_from(data.len() + 2).ok()?;
        self.bytes.extend_from_slice(&[255, marker]);
        self.bytes.extend_from_slice(&length.to_be_bytes());
        self.bytes.extend_from_slice(data);
        Some(())
    }

    fn symbol(&mut self, symbol: Code) {
        self.bits(symbol.value, symbol.length);
    }
}

#[derive(Clone, Copy)]
enum SymbolCounts {
    Record,
    Skip,
}

#[derive(Debug)]
struct Component {
    ac: Huffman,
    dc: Huffman,
    divisors: [Divisor; 64],
    quant: [u8; 64],
}

#[derive(Debug)]
pub(crate) struct Encoder {
    components: Vec<Component>,
    dc: [i16; 3],
    histograms: Option<Vec<Histogram>>,
    mcu_columns: usize,
    writer: Writer,
}

impl Encoder {
    pub(crate) const fn columns(&self) -> usize {
        self.mcu_columns
    }

    pub(crate) fn finish(self) -> Option<Vec<u8>> {
        self.writer.finish()
    }

    pub(crate) fn finish_optimized(
        self,
        planes: &[Plane],
        icc: &[&[u8]],
        quality: u32,
        limit: usize,
    ) -> Option<Vec<u8>> {
        let mut tables = Vec::new();
        let mut savings = 0;
        if let Some(histograms) = &self.histograms {
            for (histogram, &table) in histograms.iter().zip(standard_tables(planes.len())) {
                if let Some((new_table, gain)) = histogram.optimized(table) {
                    tables.push(new_table);
                    savings += gain;
                } else {
                    tables.push(table.to_vec());
                }
            }
        }
        let bytes = self.finish()?;
        let gain = usize::try_from(savings >> 3_u32).ok()?;
        if gain >= 1024 && gain >= bytes.len() / 25 {
            let slices: Vec<&[u8]> = tables.iter().map(Vec::as_slice).collect();
            let mut packed = Self::with_tables(
                planes,
                icc,
                quality,
                bytes.len().min(limit),
                &slices,
                SymbolCounts::Skip,
            )?;
            let decoder = Decoder::new(&bytes, ColorTransform::YCbCr)?;
            let repacked = decoder
                .repack_baseline(|index, ac, symbol, value, width| {
                    let component = &packed.components[usize::from(index != 0)];
                    let table = if ac { &component.ac } else { &component.dc };
                    let code = table.code(usize::from(symbol));
                    packed
                        .writer
                        .bits((code.value << width) | value, code.length + width);
                    (packed.writer.bytes.len() + 2 < packed.writer.limit).then_some(())
                })
                .and_then(|()| packed.finish());
            if repacked.is_some() {
                return repacked;
            }
        }
        (bytes.len() < limit).then_some(bytes)
    }

    pub(crate) fn new(planes: &[Plane], icc: &[&[u8]], quality: u32, limit: usize) -> Option<Self> {
        Self::with_tables(
            planes,
            icc,
            quality,
            limit,
            standard_tables(planes.len()),
            SymbolCounts::Record,
        )
    }

    fn record(&mut self, table: usize, symbol: usize) {
        if let Some(histograms) = &mut self.histograms {
            histograms[table].record(symbol);
        }
    }

    pub(crate) fn requantize(&self, index: usize, input: &Block, source: &[u8; 64]) -> Block {
        let steps = &self.components[usize::from(index != 0)].quant;
        array::from_fn(|coefficient| {
            if input[coefficient] == 0 {
                return 0;
            }
            let value = i32::from(input[coefficient]) * i32::from(source[coefficient]);
            let step = i32::from(steps[coefficient]);
            let rounded = ((value.abs() + (step >> 1_u32)) / step) * value.signum();
            let min = if coefficient == 0 {
                -1_024_i32
            } else {
                -1_023_i32
            };
            i16::try_from(rounded.clamp(min, 1_023_i32)).unwrap_or_default()
        })
    }

    pub(crate) fn row(&mut self, planes: &[Plane], available: &[&[u8]]) -> Option<()> {
        let mut last_rows = [0_usize; 3];
        for ((slot, plane), samples) in last_rows.iter_mut().zip(planes).zip(available) {
            *slot = samples.len() / plane.width - 1;
        }
        for column in 0..self.mcu_columns {
            for (index, (plane, samples)) in planes.iter().zip(available).enumerate() {
                let last_row = last_rows[index];
                for y in 0..plane.vertical {
                    for x in 0..plane.horizontal {
                        let block = pixels(
                            samples,
                            plane.width,
                            last_row,
                            column * plane.horizontal + x,
                            y,
                        );
                        let coefficients =
                            forward(&block, &self.components[usize::from(index != 0)].divisors);
                        self.write_block(index, &coefficients)?;
                    }
                }
            }
        }
        Some(())
    }

    pub(crate) fn standard(
        planes: &[Plane],
        icc: &[&[u8]],
        quality: u32,
        limit: usize,
    ) -> Option<Self> {
        Self::with_tables(
            planes,
            icc,
            quality,
            limit,
            standard_tables(planes.len()),
            SymbolCounts::Skip,
        )
    }

    fn with_tables(
        planes: &[Plane],
        icc: &[&[u8]],
        quality: u32,
        limit: usize,
        codes: &[&[u8]],
        counts: SymbolCounts,
    ) -> Option<Self> {
        let luma = planes.first()?;
        let initial_capacity = luma
            .width
            .saturating_mul(luma.height)
            .checked_div(4)
            .unwrap_or_default()
            .clamp(256, limit.min(256 * 1024));
        let mut initial_bytes = Vec::with_capacity(initial_capacity);
        initial_bytes.extend_from_slice(&[255, 216]);
        let mut writer = Writer {
            bytes: initial_bytes,
            count: 0,
            register: 0,
            limit,
        };
        writer.segment(0xe0, b"JFIF\0\x01\x01\0\0\x01\0\x01\0\0")?;
        for profile_chunk in icc {
            writer.segment(0xe2, profile_chunk)?;
        }
        let luma_quant = quant_table(&LUMA_QUANT, quality);
        let chroma_quant = quant_table(&CHROMA_QUANT, quality);
        let mut quant = Vec::with_capacity(130);
        quant.push(0);
        quant.extend_from_slice(&luma_quant);
        if planes.len() == 3 {
            quant.push(1);
            quant.extend_from_slice(&chroma_quant);
        }
        writer.segment(0xdb, &quant)?;

        let count = u8::try_from(planes.len()).ok()?;
        let mut frame = vec![8];
        frame.extend_from_slice(&u16::try_from(luma.height).ok()?.to_be_bytes());
        frame.extend_from_slice(&u16::try_from(luma.width).ok()?.to_be_bytes());
        frame.push(count);
        let mut scan = vec![count];
        for (index, plane) in planes.iter().enumerate() {
            let id = u8::try_from(index + 1).ok()?;
            let table = u8::from(index != 0);
            let sampling = (plane.horizontal << 4_i32) | plane.vertical;
            frame.extend_from_slice(&[id, u8::try_from(sampling).ok()?, table]);
            scan.extend_from_slice(&[id, (table << 4_i32) | table]);
        }
        writer.segment(0xc0, &frame)?;

        let mut tables = Vec::with_capacity(416);
        for table in codes {
            tables.extend_from_slice(table);
        }
        writer.segment(0xc4, &tables)?;
        scan.extend_from_slice(&[0, 63, 0]);
        writer.segment(0xda, &scan)?;
        if writer.bytes.len() + 2 >= limit {
            return None;
        }
        let [luma_predictor, luma_runs, rest @ ..] = codes else {
            return None;
        };
        let luminance = Component {
            ac: Huffman::new(luma_runs),
            dc: Huffman::new(luma_predictor),
            divisors: divisors(&luma_quant),
            quant: luma_quant,
        };
        let mut components = vec![luminance];
        if let [chroma_predictor, chroma_runs] = rest {
            components.push(Component {
                ac: Huffman::new(chroma_runs),
                dc: Huffman::new(chroma_predictor),
                divisors: divisors(&chroma_quant),
                quant: chroma_quant,
            });
        }
        Some(Self {
            components,
            dc: [0; 3],
            histograms: match counts {
                SymbolCounts::Record => Some(codes.iter().map(|_| Histogram::new()).collect()),
                SymbolCounts::Skip => None,
            },
            mcu_columns: luma.width.div_ceil(luma.horizontal * 8),
            writer,
        })
    }

    pub(crate) fn write_block(&mut self, index: usize, coefficients: &Block) -> Option<()> {
        let component = usize::from(index != 0);
        let dc = i32::from(coefficients[0]) - i32::from(self.dc[index]);
        self.dc[index] = coefficients[0];
        let width = i32::BITS - dc.unsigned_abs().leading_zeros();
        let symbol = usize::try_from(width).ok()?;
        self.record(component * 2, symbol);
        self.writer
            .amplitude(self.components[component].dc.code(symbol), dc, width);
        let mut zeros = 0;
        for &coefficient in &coefficients[1..] {
            if coefficient == 0 {
                zeros += 1;
                continue;
            }
            while zeros >= 16 {
                self.record(component * 2 + 1, 240);
                self.writer.symbol(self.components[component].ac.code(240));
                zeros -= 16;
            }
            let value = i32::from(coefficient);
            let ac_width = i32::BITS - value.unsigned_abs().leading_zeros();
            let ac_symbol = (zeros << 4_u32) | usize::try_from(ac_width).ok()?;
            self.record(component * 2 + 1, ac_symbol);
            self.writer.amplitude(
                self.components[component].ac.code(ac_symbol),
                value,
                ac_width,
            );
            zeros = 0;
        }
        if zeros != 0 {
            self.record(component * 2 + 1, 0);
            self.writer.symbol(self.components[component].ac.code(0));
        }
        (self.writer.bytes.len() + 2 < self.writer.limit).then_some(())
    }
}

fn pixels(samples: &[u8], stride: usize, last_row: usize, x: usize, y: usize) -> [u8; 64] {
    let mut output = [0; 64];
    let start = x * 8;
    let base_row = y * 8;
    if start + 8 <= stride && base_row + 7 <= last_row {
        let mut source = base_row * stride + start;
        for row in output.as_chunks_mut::<8>().0 {
            row.copy_from_slice(&samples[source..source + 8]);
            source += stride;
        }
        return output;
    }
    let clamped_start = start.min(stride - 1);
    let width = (stride - clamped_start).min(8);
    for (index, row) in output.as_chunks_mut::<8>().0.iter_mut().enumerate() {
        let source = (base_row + index).min(last_row) * stride + clamped_start;
        row[..width].copy_from_slice(&samples[source..source + width]);
        let edge = row[width - 1];
        row[width..].fill(edge);
    }
    output
}

fn quant_table(template: &[u8; 64], quality: u32) -> [u8; 64] {
    let scale = if quality < 50 {
        5000 / quality
    } else {
        200 - 2 * quality
    };
    template.map(|value| {
        u8::try_from(((u32::from(value) * scale + 50) / 100).clamp(1, 255)).unwrap_or(255)
    })
}

const fn standard_tables(planes: usize) -> &'static [&'static [u8]] {
    if planes == 1 {
        &[&LUMA_DC, &LUMA_AC]
    } else {
        &[&LUMA_DC, &LUMA_AC, &CHROMA_DC, &CHROMA_AC]
    }
}
