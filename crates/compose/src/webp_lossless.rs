#![expect(
    clippy::arithmetic_side_effects,
    clippy::indexing_slicing,
    reason = "VP8L geometry, prefix-code tables and transform tiles are bounded by the validated image header"
)]

use core::array;

use signature_kit_pdf_core::failure::{Failure, Outcome};

const CODE_LENGTH_ORDER: [usize; 19] = [
    17, 18, 0, 1, 2, 3, 4, 5, 16, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15,
];
const DISTANCE_MAP: [[i8; 2]; 120] = [
    [0, 1],
    [1, 0],
    [1, 1],
    [-1, 1],
    [0, 2],
    [2, 0],
    [1, 2],
    [-1, 2],
    [2, 1],
    [-2, 1],
    [2, 2],
    [-2, 2],
    [0, 3],
    [3, 0],
    [1, 3],
    [-1, 3],
    [3, 1],
    [-3, 1],
    [2, 3],
    [-2, 3],
    [3, 2],
    [-3, 2],
    [0, 4],
    [4, 0],
    [1, 4],
    [-1, 4],
    [4, 1],
    [-4, 1],
    [3, 3],
    [-3, 3],
    [2, 4],
    [-2, 4],
    [4, 2],
    [-4, 2],
    [0, 5],
    [3, 4],
    [-3, 4],
    [4, 3],
    [-4, 3],
    [5, 0],
    [1, 5],
    [-1, 5],
    [5, 1],
    [-5, 1],
    [2, 5],
    [-2, 5],
    [5, 2],
    [-5, 2],
    [4, 4],
    [-4, 4],
    [3, 5],
    [-3, 5],
    [5, 3],
    [-5, 3],
    [0, 6],
    [6, 0],
    [1, 6],
    [-1, 6],
    [6, 1],
    [-6, 1],
    [2, 6],
    [-2, 6],
    [6, 2],
    [-6, 2],
    [4, 5],
    [-4, 5],
    [5, 4],
    [-5, 4],
    [3, 6],
    [-3, 6],
    [6, 3],
    [-6, 3],
    [0, 7],
    [7, 0],
    [1, 7],
    [-1, 7],
    [5, 5],
    [-5, 5],
    [7, 1],
    [-7, 1],
    [4, 6],
    [-4, 6],
    [6, 4],
    [-6, 4],
    [2, 7],
    [-2, 7],
    [7, 2],
    [-7, 2],
    [3, 7],
    [-3, 7],
    [7, 3],
    [-7, 3],
    [5, 6],
    [-5, 6],
    [6, 5],
    [-6, 5],
    [8, 0],
    [4, 7],
    [-4, 7],
    [7, 4],
    [-7, 4],
    [8, 1],
    [8, 2],
    [6, 6],
    [-6, 6],
    [8, 3],
    [5, 7],
    [-5, 7],
    [7, 5],
    [-7, 5],
    [8, 4],
    [6, 7],
    [-6, 7],
    [7, 6],
    [-7, 6],
    [8, 5],
    [7, 7],
    [-7, 7],
    [8, 6],
    [8, 7],
];
const OPAQUE_BLACK: u32 = 0xFF00_0000;
const ROOT_BITS: u32 = 8;

struct Code {
    root_bits: u32,
    table: Vec<u32>,
}

struct Group {
    alpha: Code,
    blue: Code,
    distance: Code,
    green: Code,
    red: Code,
}

#[derive(Debug)]
pub(crate) struct Info {
    pub(crate) alpha: bool,
    pub(crate) height: u32,
    pub(crate) width: u32,
}

struct Meta {
    bits: u32,
    groups: Vec<u32>,
    width: usize,
}

struct Reader<'data> {
    count: u32,
    data: &'data [u8],
    position: usize,
    value: u64,
}

impl Reader<'_> {
    fn bits(&mut self, count: u32) -> u32 {
        if self.count < count {
            self.fill();
        }
        let value = self.value & ((1_u64 << count) - 1);
        self.value >>= count;
        self.count -= count;
        u32::try_from(value).unwrap_or_default()
    }

    fn fill(&mut self) {
        if let Some(chunk) = self
            .data
            .get(self.position..)
            .and_then(<[u8]>::first_chunk::<8>)
        {
            self.value |= u64::from_le_bytes(*chunk) << self.count;
            let bytes = (63 - self.count) >> 3_u32;
            self.position += to_usize(bytes);
            self.count += bytes << 3_u32;
        } else {
            while self.count <= 56 {
                let byte = self.data.get(self.position).copied().unwrap_or_default();
                self.value |= u64::from(byte) << self.count;
                self.position += 1;
                self.count += 8;
            }
        }
    }

    fn overrun(&self) -> bool {
        self.position * 8 > self.data.len() * 8 + to_usize(self.count)
    }

    fn symbol(&mut self, code: &Code) -> u32 {
        if self.count < 15 {
            self.fill();
        }
        let root = code.table[low_bits(self.value, code.root_bits)];
        let length = root >> 16_u32;
        if length <= code.root_bits {
            self.value >>= length;
            self.count -= length;
            return root & 0xFFFF;
        }
        let index = to_usize(root & 0xFFFF)
            + low_bits(self.value >> code.root_bits, length - code.root_bits);
        let entry = code.table[index];
        self.value >>= entry >> 16_u32;
        self.count -= entry >> 16_u32;
        entry & 0xFFFF
    }
}

enum Transform {
    ColorIndexing {
        bits: u32,
        palette: Vec<u32>,
        width: usize,
    },
    CrossColor {
        bits: u32,
        tiles: Vec<u32>,
        width: usize,
    },
    Predictor {
        bits: u32,
        tiles: Vec<u32>,
        width: usize,
    },
    SubtractGreen,
}

const fn add_pixels(a: u32, b: u32) -> u32 {
    let high = (a & 0xFF00_FF00).wrapping_add(b & 0xFF00_FF00) & 0xFF00_FF00;
    let low = (a & 0x00FF_00FF).wrapping_add(b & 0x00FF_00FF) & 0x00FF_00FF;
    high | low
}

const fn average(a: u32, b: u32) -> u32 {
    (((a ^ b) & 0xFEFE_FEFE) >> 1_u32) + (a & b)
}

fn build(lengths: &[u8]) -> Outcome<Code> {
    let mut counts = [0_u32; 16];
    for &length in lengths {
        counts[usize::from(length)] += 1;
    }
    let used = lengths.len() - to_usize(counts[0]);
    if used == 0 {
        return Err(Failure::request("Empty VP8L prefix code"));
    }
    if used == 1 {
        let symbol = lengths
            .iter()
            .position(|&length| length > 0)
            .unwrap_or_default();
        return Ok(Code {
            root_bits: 0,
            table: vec![u32::try_from(symbol).unwrap_or_default()],
        });
    }
    let mut open = 1_i64;
    for &count in &counts[1..] {
        open = 2 * open - i64::from(count);
        if open < 0 {
            return Err(Failure::request("Oversubscribed VP8L prefix code"));
        }
    }
    if open != 0 {
        return Err(Failure::request("Incomplete VP8L prefix code"));
    }
    let max_length = counts
        .iter()
        .rposition(|&count| count > 0)
        .map_or(0, |length| u32::try_from(length).unwrap_or_default());
    let root_bits = max_length.min(ROOT_BITS);
    let mut next = [0_u32; 16];
    let mut code = 0_u32;
    for length in 1..16 {
        code = (code + if length > 1 { counts[length - 1] } else { 0 }) << 1_u32;
        next[length] = code;
    }
    let codes: Vec<u32> = lengths
        .iter()
        .map(|&length| {
            if length == 0 {
                return 0;
            }
            let slot = &mut next[usize::from(length)];
            let reversed = slot.reverse_bits() >> (32 - u32::from(length));
            *slot += 1;
            reversed
        })
        .collect();
    let root_size = 1_usize << root_bits;
    let mut sub_bits = [0_u32; 256];
    for (&length, &reversed) in lengths.iter().zip(&codes) {
        let wide = u32::from(length);
        if wide > root_bits {
            let slot = &mut sub_bits[low_bits(u64::from(reversed), root_bits)];
            *slot = (*slot).max(wide - root_bits);
        }
    }
    let mut table = vec![0_u32; root_size];
    for (prefix, &bits) in sub_bits.iter().enumerate().take(root_size) {
        if bits > 0 {
            let offset = table.len();
            table[prefix] =
                u32::try_from(offset).unwrap_or_default() | ((root_bits + bits) << 16_u32);
            table.resize(offset + (1 << bits), 0);
        }
    }
    for (symbol, (&length, &reversed)) in lengths.iter().zip(&codes).enumerate() {
        let wide = u32::from(length);
        if wide == 0 {
            continue;
        }
        let entry = u32::try_from(symbol).unwrap_or_default() | (wide << 16_u32);
        if wide <= root_bits {
            for slot in table[..root_size]
                .iter_mut()
                .skip(to_usize(reversed))
                .step_by(1 << wide)
            {
                *slot = entry;
            }
        } else {
            let link = table[low_bits(u64::from(reversed), root_bits)];
            let offset = to_usize(link & 0xFFFF);
            let size = 1_usize << ((link >> 16_u32) - root_bits);
            for slot in table[offset..offset + size]
                .iter_mut()
                .skip(to_usize(reversed >> root_bits))
                .step_by(1 << (wide - root_bits))
            {
                *slot = entry;
            }
        }
    }
    Ok(Code { root_bits, table })
}

fn cache_bits(reader: &mut Reader<'_>) -> Outcome<u32> {
    if reader.bits(1) == 0 {
        return Ok(0);
    }
    let bits = reader.bits(4);
    if (1..=11).contains(&bits) {
        Ok(bits)
    } else {
        Err(Failure::request("Invalid VP8L color cache size"))
    }
}

fn channels(pixel: u32) -> [i32; 4] {
    pixel.to_le_bytes().map(i32::from)
}

fn clamped_full(left: u32, top: u32, top_left: u32) -> u32 {
    let [l0, l1, l2, l3] = channels(left);
    let [t0, t1, t2, t3] = channels(top);
    let [c0, c1, c2, c3] = channels(top_left);
    pack([l0 + t0 - c0, l1 + t1 - c1, l2 + t2 - c2, l3 + t3 - c3])
}

fn clamped_half(mean: u32, top_left: u32) -> u32 {
    let half = |a: i32, b: i32| {
        let difference = a - b;
        a + ((difference + i32::from(difference < 0_i32)) >> 1_u32)
    };
    let [a0, a1, a2, a3] = channels(mean);
    let [b0, b1, b2, b3] = channels(top_left);
    pack([half(a0, b0), half(a1, b1), half(a2, b2), half(a3, b3)])
}

fn color_indexing(pixels: &[u32], width: usize, bits: u32, palette: &[u32]) -> Vec<u32> {
    if bits == 0 {
        return pixels
            .iter()
            .map(|&pixel| palette[to_usize((pixel >> 8_u32) & 0xFF)])
            .collect();
    }
    let packed_width = subsample(width, bits);
    let per_pixel = 8_i32 >> bits;
    let mask = (1_u32 << per_pixel) - 1;
    let lanes = (1_usize << bits) - 1;
    let mut output = Vec::with_capacity(width * pixels.len().div_ceil(packed_width));
    for row in pixels.chunks_exact(packed_width) {
        let mut packed = 0_u32;
        for column in 0..width {
            if column & lanes == 0 {
                packed = (row[column >> bits] >> 8_u32) & 0xFF;
            }
            output.push(palette[to_usize(packed & mask)]);
            packed >>= per_pixel;
        }
    }
    output
}

const fn copy_value(symbol: u32, extra: u32) -> u32 {
    if symbol < 4 {
        return symbol + 1;
    }
    let bits = (symbol - 2) >> 1_u32;
    ((2 + (symbol & 1)) << bits) + extra + 1
}

fn cross_color(pixels: &mut [u32], width: usize, bits: u32, tiles: &[u32]) {
    let tiles_width = subsample(width, bits);
    for (row, line) in pixels.chunks_exact_mut(width).enumerate() {
        let tile_row = &tiles[(row >> bits) * tiles_width..][..tiles_width];
        for (tile, chunk) in tile_row.iter().zip(line.chunks_mut(1 << bits)) {
            let [green_to_red, green_to_blue, red_to_blue, _] = tile
                .to_le_bytes()
                .map(|byte| i32::from(i8::from_le_bytes([byte])));
            for pixel in chunk {
                let [blue, green, red, alpha] = pixel.to_le_bytes();
                let signed_green = i32::from(i8::from_le_bytes([green]));
                let new_red =
                    red.wrapping_add(((green_to_red * signed_green) >> 5_u32).to_le_bytes()[0]);
                let signed_red = i32::from(i8::from_le_bytes([new_red]));
                let new_blue = blue
                    .wrapping_add(((green_to_blue * signed_green) >> 5_u32).to_le_bytes()[0])
                    .wrapping_add(((red_to_blue * signed_red) >> 5_u32).to_le_bytes()[0]);
                *pixel = u32::from_le_bytes([new_blue, green, new_red, alpha]);
            }
        }
    }
}

pub(crate) fn decode(data: &[u8]) -> Outcome<Vec<u32>> {
    let info = header(data)?;
    let mut reader = Reader {
        count: 0,
        data: data.get(5..).unwrap_or_default(),
        position: 0,
        value: 0,
    };
    image(&mut reader, to_usize(info.width), to_usize(info.height))
}

pub(crate) fn decode_alpha(data: &[u8], width: u32, height: u32) -> Outcome<Vec<u8>> {
    let mut reader = Reader {
        count: 0,
        data,
        position: 0,
        value: 0,
    };
    let pixels = image(&mut reader, to_usize(width), to_usize(height))?;
    Ok(pixels.iter().map(|pixel| pixel.to_le_bytes()[1]).collect())
}

fn expand_palette(raw: &[u32], bits: u32) -> Vec<u32> {
    let mut palette = vec![0_u32; 1 << (8 >> bits)];
    let mut previous = 0_u32;
    for (slot, &delta) in palette.iter_mut().zip(raw) {
        previous = u32::from_le_bytes(array::from_fn(|index| {
            previous.to_le_bytes()[index].wrapping_add(delta.to_le_bytes()[index])
        }));
        *slot = previous;
    }
    palette
}

fn group(reader: &mut Reader<'_>, cache: u32) -> Outcome<Group> {
    let green_size = 280 + if cache > 0 { 1 << cache } else { 0 };
    let green = read_code(reader, green_size)?;
    let red = read_code(reader, 256)?;
    let blue = read_code(reader, 256)?;
    let alpha = read_code(reader, 256)?;
    let distance = read_code(reader, 40)?;
    Ok(Group {
        alpha,
        blue,
        distance,
        green,
        red,
    })
}

pub(crate) fn header(data: &[u8]) -> Outcome<Info> {
    let [signature, b0, b1, b2, b3] = *data
        .first_chunk::<5>()
        .ok_or_else(|| Failure::request("Truncated VP8L header"))?;
    if signature != 0x2F {
        return Err(Failure::request("Missing VP8L signature"));
    }
    let bits = u32::from_le_bytes([b0, b1, b2, b3]);
    if bits >> 29_u32 != 0 {
        return Err(Failure::request("Unsupported VP8L version"));
    }
    Ok(Info {
        alpha: (bits >> 28_u32) & 1 == 1,
        height: ((bits >> 14_u32) & 0x3FFF) + 1,
        width: (bits & 0x3FFF) + 1,
    })
}

fn image(reader: &mut Reader<'_>, width: usize, height: usize) -> Outcome<Vec<u32>> {
    let mut transforms = Vec::new();
    let mut seen = 0_u32;
    let mut current = width;
    while reader.bits(1) == 1 {
        let kind = reader.bits(2);
        if seen & (1 << kind) != 0 {
            return Err(Failure::request("Repeated VP8L transform"));
        }
        seen |= 1 << kind;
        let transform = match kind {
            0 | 1 => {
                let bits = reader.bits(3) + 2;
                let tiles = sub_image(reader, subsample(current, bits), subsample(height, bits))?;
                if kind == 0 {
                    Transform::Predictor {
                        bits,
                        tiles,
                        width: current,
                    }
                } else {
                    Transform::CrossColor {
                        bits,
                        tiles,
                        width: current,
                    }
                }
            }
            2 => Transform::SubtractGreen,
            _ => {
                let colors = reader.bits(8) + 1;
                let bits = if colors > 16 {
                    0
                } else if colors > 4 {
                    1
                } else if colors > 2 {
                    2
                } else {
                    3
                };
                let raw = sub_image(reader, to_usize(colors), 1)?;
                let transform = Transform::ColorIndexing {
                    bits,
                    palette: expand_palette(&raw, bits),
                    width: current,
                };
                current = subsample(current, bits);
                transform
            }
        };
        transforms.push(transform);
    }
    let mut pixels = main_image(reader, current, height)?;
    if reader.overrun() {
        return Err(Failure::request("Truncated VP8L image data"));
    }
    for transform in transforms.iter().rev() {
        pixels = inverse(transform, pixels);
    }
    Ok(pixels)
}

fn inverse(transform: &Transform, mut pixels: Vec<u32>) -> Vec<u32> {
    match transform {
        Transform::ColorIndexing {
            bits,
            palette,
            width,
        } => color_indexing(&pixels, *width, *bits, palette),
        Transform::CrossColor { bits, tiles, width } => {
            cross_color(&mut pixels, *width, *bits, tiles);
            pixels
        }
        Transform::Predictor { bits, tiles, width } => {
            predictor(&mut pixels, *width, *bits, tiles);
            pixels
        }
        Transform::SubtractGreen => {
            for pixel in &mut pixels {
                let [blue, green, red, alpha] = pixel.to_le_bytes();
                *pixel = u32::from_le_bytes([
                    blue.wrapping_add(green),
                    green,
                    red.wrapping_add(green),
                    alpha,
                ]);
            }
            pixels
        }
    }
}

fn low_bits(value: u64, count: u32) -> usize {
    usize::try_from(value & ((1_u64 << count) - 1)).unwrap_or_default()
}

fn main_image(reader: &mut Reader<'_>, width: usize, height: usize) -> Outcome<Vec<u32>> {
    let cache = cache_bits(reader)?;
    let mut slots = vec![0_u32];
    let meta = if reader.bits(1) == 1 {
        let bits = reader.bits(3) + 2;
        let meta_width = subsample(width, bits);
        let entropy = sub_image(reader, meta_width, subsample(height, bits))?;
        let count = entropy
            .iter()
            .map(|&pixel| to_usize((pixel >> 8_u32) & 0xFFFF))
            .max()
            .unwrap_or_default()
            + 1;
        slots = vec![u32::MAX; count];
        for &pixel in &entropy {
            slots[to_usize((pixel >> 8_u32) & 0xFFFF)] = 0;
        }
        let mut next = 0_u32;
        for slot in &mut slots {
            if *slot == 0 {
                *slot = next;
                next += 1;
            }
        }
        let groups = entropy
            .iter()
            .map(|&pixel| slots[to_usize((pixel >> 8_u32) & 0xFFFF)])
            .collect();
        Some(Meta {
            bits,
            groups,
            width: meta_width,
        })
    } else {
        None
    };
    let mut groups = Vec::new();
    for &slot in &slots {
        let entry = group(reader, cache)?;
        if slot != u32::MAX {
            groups.push(entry);
        }
    }
    pixels(reader, [width, height], &groups, meta.as_ref(), cache)
}

fn pack(values: [i32; 4]) -> u32 {
    u32::from_le_bytes(values.map(|value| value.clamp(0_i32, 255_i32).to_le_bytes()[0]))
}

fn pixels(
    reader: &mut Reader<'_>,
    size: [usize; 2],
    groups: &[Group],
    meta: Option<&Meta>,
    cache_bits: u32,
) -> Outcome<Vec<u32>> {
    let [width, height] = size;
    let total = width * height;
    let mut data = vec![0_u32; total];
    let mut cache = vec![0_u32; if cache_bits > 0 { 1 << cache_bits } else { 0 }];
    let shift = 32 - cache_bits;
    let mut position = 0;
    let mut cached = 0;
    let mut column = 0;
    let mut row = 0;
    while position < total {
        let group = &groups[meta.map_or(0, |entropy| {
            to_usize(
                entropy.groups[(row >> entropy.bits) * entropy.width + (column >> entropy.bits)],
            )
        })];
        let green = reader.symbol(&group.green);
        if green < 256 {
            let red = reader.symbol(&group.red);
            let blue = reader.symbol(&group.blue);
            let alpha = reader.symbol(&group.alpha);
            data[position] = (alpha << 24_u32) | (red << 16_u32) | (green << 8_u32) | blue;
            position += 1;
            column += 1;
        } else if green < 280 {
            let length_symbol = green - 256;
            let length_extra = if length_symbol < 4 {
                0
            } else {
                reader.bits((length_symbol - 2) >> 1_u32)
            };
            let length = to_usize(copy_value(length_symbol, length_extra));
            let distance_symbol = reader.symbol(&group.distance);
            let distance_extra = if distance_symbol < 4 {
                0
            } else {
                reader.bits((distance_symbol - 2) >> 1_u32)
            };
            let distance = plane_distance(width, copy_value(distance_symbol, distance_extra));
            if reader.overrun() || distance > position || length > total - position {
                return Err(Failure::request("Invalid VP8L backward reference"));
            }
            for index in position..position + length {
                data[index] = data[index - distance];
            }
            position += length;
            column += length;
        } else {
            let pixel = cache
                .get(to_usize(green - 280))
                .copied()
                .ok_or_else(|| Failure::request("Invalid VP8L color cache index"))?;
            data[position] = pixel;
            position += 1;
            column += 1;
        }
        while column >= width {
            column -= width;
            row += 1;
            if reader.overrun() {
                return Err(Failure::request("Truncated VP8L image data"));
            }
        }
        if cache_bits > 0 {
            for &pixel in &data[cached..position] {
                cache[to_usize(0x1E35_A7BD_u32.wrapping_mul(pixel) >> shift)] = pixel;
            }
            cached = position;
        }
    }
    Ok(data)
}

fn plane_distance(width: usize, code: u32) -> usize {
    if code > 120 {
        return to_usize(code - 120);
    }
    let [dx, dy] = DISTANCE_MAP[to_usize(code - 1)];
    let wide = i64::try_from(width).unwrap_or(i64::MAX);
    let distance = i64::from(dx) + i64::from(dy) * wide;
    usize::try_from(distance.max(1)).unwrap_or(1)
}

fn predict(mode: u32, pixels: &[u32], index: usize, width: usize) -> u32 {
    let left = pixels[index - 1];
    let top = pixels[index - width];
    let top_left = pixels[index - width - 1];
    let top_right = pixels[index - width + 1];
    match mode {
        1 => left,
        2 => top,
        3 => top_right,
        4 => top_left,
        5 => average(average(left, top_right), top),
        6 => average(left, top_left),
        7 => average(left, top),
        8 => average(top_left, top),
        9 => average(top, top_right),
        10 => average(average(left, top_left), average(top, top_right)),
        11 => select(top, left, top_left),
        12 => clamped_full(left, top, top_left),
        13 => clamped_half(average(left, top), top_left),
        _ => OPAQUE_BLACK,
    }
}

fn predictor(pixels: &mut [u32], width: usize, bits: u32, tiles: &[u32]) {
    if pixels.is_empty() {
        return;
    }
    pixels[0] = add_pixels(pixels[0], OPAQUE_BLACK);
    for index in 1..width {
        pixels[index] = add_pixels(pixels[index], pixels[index - 1]);
    }
    let tiles_width = subsample(width, bits);
    let height = pixels.len().checked_div(width).unwrap_or_default();
    for row in 1..height {
        let start = row * width;
        pixels[start] = add_pixels(pixels[start], pixels[start - width]);
        let tile_row = (row >> bits) * tiles_width;
        let mut column = 1;
        while column < width {
            let mode = (tiles[tile_row + (column >> bits)] >> 8_u32) & 0xF;
            let end = (((column >> bits) + 1) << bits).min(width);
            for index in start + column..start + end {
                pixels[index] = add_pixels(pixels[index], predict(mode, pixels, index, width));
            }
            column = end;
        }
    }
}

fn read_code(reader: &mut Reader<'_>, alphabet: usize) -> Outcome<Code> {
    let mut lengths = vec![0_u8; alphabet];
    if reader.bits(1) == 1 {
        let count = reader.bits(1) + 1;
        let first_bits = if reader.bits(1) == 0 { 1 } else { 8 };
        let first = reader.bits(first_bits);
        if let Some(slot) = lengths.get_mut(to_usize(first)) {
            *slot = 1;
        }
        if count == 2 {
            let second = reader.bits(8);
            if let Some(slot) = lengths.get_mut(to_usize(second)) {
                *slot = 1;
            }
        }
    } else {
        let mut code_lengths = [0_u8; 19];
        let count = to_usize(reader.bits(4) + 4);
        for &slot in CODE_LENGTH_ORDER.iter().take(count) {
            code_lengths[slot] = reader.bits(3).to_le_bytes()[0];
        }
        read_lengths(reader, &code_lengths, &mut lengths)?;
    }
    if reader.overrun() {
        return Err(Failure::request("Truncated VP8L prefix code"));
    }
    build(&lengths)
}

fn read_lengths(
    reader: &mut Reader<'_>,
    code_lengths: &[u8; 19],
    lengths: &mut [u8],
) -> Outcome<()> {
    let table = build(code_lengths)?;
    let alphabet = lengths.len();
    let mut limit = if reader.bits(1) == 1 {
        let bits = 2 + 2 * reader.bits(3);
        let maximum = to_usize(reader.bits(bits)) + 2;
        if maximum > alphabet {
            return Err(Failure::request("Invalid VP8L code length count"));
        }
        maximum
    } else {
        alphabet
    };
    let mut previous = 8_u8;
    let mut symbol = 0;
    while symbol < alphabet && limit > 0 {
        limit -= 1;
        let code = reader.symbol(&table);
        if code < 16 {
            let length = code.to_le_bytes()[0];
            lengths[symbol] = length;
            symbol += 1;
            if length != 0 {
                previous = length;
            }
            continue;
        }
        let (extra, offset, value) = match code {
            16 => (2, 3, previous),
            17 => (3, 3, 0),
            _ => (7, 11, 0),
        };
        let repeat = to_usize(reader.bits(extra) + offset);
        if symbol + repeat > alphabet {
            return Err(Failure::request("Invalid VP8L code length repeat"));
        }
        lengths[symbol..symbol + repeat].fill(value);
        symbol += repeat;
    }
    Ok(())
}

fn select(top: u32, left: u32, top_left: u32) -> u32 {
    let distance = channels(top)
        .iter()
        .zip(channels(left))
        .zip(channels(top_left))
        .map(|((&a, b), c)| (b - c).abs() - (a - c).abs())
        .sum::<i32>();
    if distance <= 0 { top } else { left }
}

fn sub_image(reader: &mut Reader<'_>, width: usize, height: usize) -> Outcome<Vec<u32>> {
    let cache = cache_bits(reader)?;
    let groups = [group(reader, cache)?];
    pixels(reader, [width, height], &groups, None, cache)
}

const fn subsample(size: usize, bits: u32) -> usize {
    (size + (1 << bits) - 1) >> bits
}

fn to_usize(value: u32) -> usize {
    usize::try_from(value).unwrap_or(usize::MAX)
}
