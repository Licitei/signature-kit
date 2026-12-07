const ALPHANUMERIC: &[u8; 45] = b"0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ $%*+-./:";

const BLOCKS: [[u8; 41]; 4] = [
    [
        0, 1, 1, 1, 1, 1, 2, 2, 2, 2, 4, 4, 4, 4, 4, 6, 6, 6, 6, 7, 8, 8, 9, 9, 10, 12, 12, 12, 13,
        14, 15, 16, 17, 18, 19, 19, 20, 21, 22, 24, 25,
    ],
    [
        0, 1, 1, 1, 2, 2, 4, 4, 4, 5, 5, 5, 8, 9, 9, 10, 10, 11, 13, 14, 16, 17, 17, 18, 20, 21,
        23, 25, 26, 28, 29, 31, 33, 35, 37, 38, 40, 43, 45, 47, 49,
    ],
    [
        0, 1, 1, 2, 2, 4, 4, 6, 6, 8, 8, 8, 10, 12, 16, 12, 17, 16, 18, 21, 20, 23, 23, 25, 27, 29,
        34, 34, 35, 38, 40, 43, 45, 48, 51, 53, 56, 59, 62, 65, 68,
    ],
    [
        0, 1, 1, 2, 4, 4, 4, 5, 6, 8, 8, 11, 11, 16, 16, 18, 16, 19, 21, 25, 25, 25, 34, 30, 32,
        35, 37, 40, 42, 45, 48, 51, 54, 57, 60, 63, 66, 70, 74, 77, 81,
    ],
];

const CODE128: &[u8; 636] = b"\
212222222122222221121223121322131222122213122312132212221213221312231212112232122132122231\
113222123122123221223211221132221231213212223112312131311222321122321221312212322112322211\
212123212321232121111323131123131321112313132113132311211313231113231311112133112331132131\
113123113321133121313121211331231131213113213311213131311123311321331121312113312311332111\
314111221411431111111224111422121124121421141122141221112214112412122114122411142112142211\
241211221114413111241112134111111242121142121241114212124112124211411212421112421211212141\
214121412121111143111341131141114113114311411113411311113141114131311141411131211412211214\
211232";

const CODE128_STOP: [u8; 7] = [2, 3, 3, 1, 1, 1, 2];

const EAN_LEFT: [[u8; 4]; 10] = [
    [3, 2, 1, 1],
    [2, 2, 2, 1],
    [2, 1, 2, 2],
    [1, 4, 1, 1],
    [1, 1, 3, 2],
    [1, 2, 3, 1],
    [1, 1, 1, 4],
    [1, 3, 1, 2],
    [1, 2, 1, 3],
    [3, 1, 1, 2],
];

const EAN_PARITY: [u8; 10] = [
    0b00_0000, 0b00_1011, 0b00_1101, 0b00_1110, 0b01_0011, 0b01_1001, 0b01_1100, 0b01_0101,
    0b01_0110, 0b01_1010,
];

const ECC_PER_BLOCK: [[u8; 41]; 4] = [
    [
        0, 7, 10, 15, 20, 26, 18, 20, 24, 30, 18, 20, 24, 26, 30, 22, 24, 28, 30, 28, 28, 28, 28,
        30, 30, 26, 28, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30,
    ],
    [
        0, 10, 16, 26, 18, 24, 16, 18, 22, 22, 26, 30, 22, 22, 24, 24, 28, 28, 26, 26, 26, 26, 28,
        28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28,
    ],
    [
        0, 13, 22, 18, 26, 18, 24, 18, 22, 20, 24, 28, 26, 24, 20, 30, 24, 28, 28, 26, 30, 28, 30,
        30, 30, 30, 28, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30,
    ],
    [
        0, 17, 28, 22, 16, 22, 28, 26, 26, 24, 28, 24, 28, 22, 24, 24, 30, 28, 28, 26, 28, 30, 24,
        30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30,
    ],
];

const FINDER_LIKE: [bool; 11] = [
    true, false, true, true, true, false, true, false, false, false, false,
];

const ITF_WIDE: [u8; 10] = [
    0b0_0110, 0b1_0001, 0b0_1001, 0b1_1000, 0b0_0101, 0b1_0100, 0b0_1100, 0b0_0011, 0b1_0010,
    0b0_1010,
];

const MAX_CODE128: usize = 80;

const MAX_QR: usize = 7089;

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub(crate) enum CodeError {
    Empty,
    InvalidCharacter,
    InvalidCheckDigit,
    InvalidLength,
    TooLong,
}

impl CodeError {
    pub(crate) const fn message(self) -> &'static str {
        match self {
            Self::Empty => "Code content is empty",
            Self::InvalidCharacter => "Code content has a character the symbology cannot encode",
            Self::InvalidCheckDigit => "Code check digit does not match its content",
            Self::InvalidLength => "Code content has an invalid length for the symbology",
            Self::TooLong => "Code content exceeds the symbology capacity",
        }
    }
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub(crate) enum Level {
    High,
    Low,
    Medium,
    Quartile,
}

impl Level {
    const fn format(self) -> u32 {
        match self {
            Self::High => 2,
            Self::Low => 1,
            Self::Medium => 0,
            Self::Quartile => 3,
        }
    }

    const fn row(self) -> usize {
        match self {
            Self::High => 3,
            Self::Low => 0,
            Self::Medium => 1,
            Self::Quartile => 2,
        }
    }
}

#[derive(Clone, Debug, Eq, PartialEq)]
pub(crate) struct Matrix {
    pub(crate) modules: Vec<bool>,
    pub(crate) size: usize,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
enum Mode {
    Alphanumeric,
    Byte,
    Numeric,
}

impl Mode {
    const fn count_bits(self, version: usize) -> usize {
        let band = if version < 10 {
            0_u8
        } else if version < 27 {
            1
        } else {
            2
        };
        match (self, band) {
            (Self::Alphanumeric, 0) => 9,
            (Self::Alphanumeric, 1) => 11,
            (Self::Alphanumeric, _) => 13,
            (Self::Byte, 0) => 8,
            (Self::Byte, _) => 16,
            (Self::Numeric, 0) => 10,
            (Self::Numeric, 1) => 12,
            (Self::Numeric, _) => 14,
        }
    }

    fn detect(data: &[u8]) -> Self {
        if data.iter().all(u8::is_ascii_digit) {
            Self::Numeric
        } else if data.iter().all(|byte| ALPHANUMERIC.contains(byte)) {
            Self::Alphanumeric
        } else {
            Self::Byte
        }
    }

    const fn indicator(self) -> u32 {
        match self {
            Self::Alphanumeric => 2,
            Self::Byte => 4,
            Self::Numeric => 1,
        }
    }
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
enum Set {
    Control,
    Digits,
    Text,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
enum Direction {
    Column,
    Row,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
enum Shade {
    Dark,
    Light,
}

impl From<bool> for Shade {
    fn from(dark: bool) -> Self {
        if dark { Self::Dark } else { Self::Light }
    }
}

#[derive(Clone, Debug)]
struct Grid {
    function: Vec<bool>,
    modules: Vec<bool>,
    size: usize,
}

impl Grid {
    fn apply_mask(&mut self, mask: u8) {
        for y in 0..self.size {
            for x in 0..self.size {
                if !self.is_function(x, y) && mask_bit(mask, x, y) {
                    let dark = self.get(x, y);
                    self.set(x, y, Shade::from(!dark));
                }
            }
        }
    }

    fn draw_alignment(&mut self, x: usize, y: usize) {
        for dy in 0..5_usize {
            for dx in 0..5_usize {
                let ring = dx.abs_diff(2).max(dy.abs_diff(2));
                self.reserve(
                    x.wrapping_add(dx).wrapping_sub(2),
                    y.wrapping_add(dy).wrapping_sub(2),
                    Shade::from(ring != 1),
                );
            }
        }
    }

    fn draw_codewords(&mut self, codewords: &[u8]) {
        let mut bits = codewords.iter().flat_map(|&byte| {
            (0..8_u32)
                .rev()
                .map(move |shift| byte.wrapping_shr(shift) & 1 != 0)
        });
        let columns = (8..self.size).rev().step_by(2).chain([5, 3, 1]);
        for (pass, right) in columns.enumerate() {
            for step in 0..self.size {
                let y = if pass & 1 == 0 {
                    self.size.wrapping_sub(1).wrapping_sub(step)
                } else {
                    step
                };
                for x in [right, right.wrapping_sub(1)] {
                    if !self.is_function(x, y) {
                        let dark = bits.next().unwrap_or(false);
                        self.set(x, y, Shade::from(dark));
                    }
                }
            }
        }
    }

    fn draw_finder(&mut self, left: usize, top: usize) {
        for dy in 0..9_usize {
            for dx in 0..9_usize {
                let ring = dx.abs_diff(4).max(dy.abs_diff(4));
                self.reserve(
                    left.wrapping_add(dx).wrapping_sub(1),
                    top.wrapping_add(dy).wrapping_sub(1),
                    Shade::from(ring != 2 && ring != 4),
                );
            }
        }
    }

    fn draw_format(&mut self, level: Level, mask: u8) {
        let bits = format_bits(level, mask);
        let bit = |index: u32| bits.wrapping_shr(index) & 1 != 0;
        let last = self.size.wrapping_sub(1);
        for index in 0..6_u32 {
            self.reserve(8, usize_from(index), Shade::from(bit(index)));
        }
        self.reserve(8, 7, Shade::from(bit(6)));
        self.reserve(8, 8, Shade::from(bit(7)));
        self.reserve(7, 8, Shade::from(bit(8)));
        for index in 9..15_u32 {
            self.reserve(
                usize_from(14_u32.wrapping_sub(index)),
                8,
                Shade::from(bit(index)),
            );
        }
        for index in 0..8_u32 {
            self.reserve(
                last.wrapping_sub(usize_from(index)),
                8,
                Shade::from(bit(index)),
            );
        }
        for index in 8..15_u32 {
            let y = self.size.wrapping_sub(15).wrapping_add(usize_from(index));
            self.reserve(8, y, Shade::from(bit(index)));
        }
        self.reserve(8, self.size.wrapping_sub(8), Shade::Dark);
    }

    fn draw_function_patterns(&mut self, version: usize) {
        for index in 0..self.size {
            self.reserve(6, index, Shade::from(index & 1 == 0));
            self.reserve(index, 6, Shade::from(index & 1 == 0));
        }
        let far = self.size.wrapping_sub(7);
        for (left, top) in [(0, 0), (far, 0), (0, far)] {
            self.draw_finder(left, top);
        }
        let positions = alignment_positions(version);
        let first = positions.first().copied();
        let last = positions.last().copied();
        for &y in &positions {
            for &x in &positions {
                let corner = (Some(x) == first || Some(x) == last) && Some(y) == first
                    || Some(x) == first && Some(y) == last;
                if !corner {
                    self.draw_alignment(x, y);
                }
            }
        }
        self.draw_format(Level::Medium, 0);
        self.draw_version(version);
    }

    fn draw_version(&mut self, version: usize) {
        if version < 7 {
            return;
        }
        let bits = version_bits(version);
        let edge = self.size.wrapping_sub(11);
        for index in 0..18_u32 {
            let dark = bits.wrapping_shr(index) & 1 != 0;
            let a = edge.wrapping_add(usize_from(index.wrapping_rem(3)));
            let b = usize_from(index.wrapping_div(3));
            self.reserve(a, b, Shade::from(dark));
            self.reserve(b, a, Shade::from(dark));
        }
    }

    fn get(&self, x: usize, y: usize) -> bool {
        self.index(x, y)
            .and_then(|index| self.modules.get(index))
            .copied()
            .unwrap_or(false)
    }

    fn index(&self, x: usize, y: usize) -> Option<usize> {
        (x < self.size && y < self.size).then(|| y.wrapping_mul(self.size).wrapping_add(x))
    }

    fn is_function(&self, x: usize, y: usize) -> bool {
        self.index(x, y)
            .and_then(|index| self.function.get(index))
            .copied()
            .unwrap_or(true)
    }

    fn line(&self, index: usize, direction: Direction) -> Vec<bool> {
        (0..self.size)
            .map(|step| {
                if direction == Direction::Column {
                    self.get(index, step)
                } else {
                    self.get(step, index)
                }
            })
            .collect()
    }

    fn new(version: usize) -> Self {
        let size = version.wrapping_mul(4).wrapping_add(17);
        let area = size.wrapping_mul(size);
        let mut grid = Self {
            function: vec![false; area],
            modules: vec![false; area],
            size,
        };
        grid.draw_function_patterns(version);
        grid
    }

    fn penalty(&self) -> usize {
        let mut score = 0_usize;
        for index in 0..self.size {
            for direction in [Direction::Row, Direction::Column] {
                let line = self.line(index, direction);
                score = score
                    .saturating_add(run_penalty(&line))
                    .saturating_add(finder_penalty(&line));
            }
        }
        for y in 1..self.size {
            for x in 1..self.size {
                let dark = self.get(x, y);
                let before = x.wrapping_sub(1);
                let above = y.wrapping_sub(1);
                if self.get(before, y) == dark
                    && self.get(x, above) == dark
                    && self.get(before, above) == dark
                {
                    score = score.saturating_add(3);
                }
            }
        }
        let dark = self.modules.iter().filter(|&&module| module).count();
        let total = self.modules.len().max(1);
        let deviation = dark.wrapping_mul(20).abs_diff(total.wrapping_mul(10));
        let steps = deviation
            .wrapping_add(total)
            .wrapping_sub(1)
            .checked_div(total)
            .unwrap_or(0)
            .saturating_sub(1);
        score.saturating_add(steps.saturating_mul(10))
    }

    fn reserve(&mut self, x: usize, y: usize, shade: Shade) {
        if let Some(index) = self.index(x, y) {
            if let Some(module) = self.modules.get_mut(index) {
                *module = shade == Shade::Dark;
            }
            if let Some(function) = self.function.get_mut(index) {
                *function = true;
            }
        }
    }

    fn set(&mut self, x: usize, y: usize, shade: Shade) {
        if let Some(module) = self
            .index(x, y)
            .and_then(|index| self.modules.get_mut(index))
        {
            *module = shade == Shade::Dark;
        }
    }
}

fn alignment_positions(version: usize) -> Vec<usize> {
    if version < 2 {
        return Vec::new();
    }
    let count = version.wrapping_div(7).wrapping_add(2);
    let size = version.wrapping_mul(4).wrapping_add(17);
    let step = version
        .wrapping_mul(8)
        .wrapping_add(count.wrapping_mul(3))
        .wrapping_add(5)
        .checked_div(count.wrapping_mul(4).wrapping_sub(4))
        .unwrap_or(0)
        .wrapping_mul(2);
    let mut positions: Vec<usize> = (1..count)
        .map(|index| {
            size.wrapping_sub(7)
                .wrapping_sub(step.wrapping_mul(index.wrapping_sub(1)))
        })
        .collect();
    positions.push(6);
    positions.reverse();
    positions
}

fn append(bits: &mut Vec<bool>, value: u32, length: usize) {
    for shift in (0..length).rev() {
        let amount = u32::try_from(shift).unwrap_or(u32::MAX);
        bits.push(value.checked_shr(amount).unwrap_or(0) & 1 != 0);
    }
}

fn block_layout(version: usize, level: Level) -> Option<(usize, usize, usize)> {
    let blocks = usize::from(*BLOCKS.get(level.row())?.get(version)?);
    let ecc = usize::from(*ECC_PER_BLOCK.get(level.row())?.get(version)?);
    let raw = raw_modules(version).wrapping_div(8);
    let data = raw.checked_sub(blocks.checked_mul(ecc)?)?;
    Some((blocks, ecc, data))
}

pub(crate) fn code128(text: &str) -> Result<Vec<u8>, CodeError> {
    let values = code128_values(text)?;
    let mut widths = Vec::with_capacity(values.len().wrapping_mul(6).wrapping_add(7));
    for value in values {
        let pattern = CODE128
            .as_chunks::<6>()
            .0
            .get(usize::from(value))
            .ok_or(CodeError::InvalidCharacter)?;
        widths.extend(pattern.iter().map(|digit| digit.wrapping_sub(b'0')));
    }
    widths.extend(CODE128_STOP);
    Ok(widths)
}

fn code128_values(text: &str) -> Result<Vec<u8>, CodeError> {
    let bytes = text.as_bytes();
    if bytes.is_empty() {
        return Err(CodeError::Empty);
    }
    if bytes.len() > MAX_CODE128 {
        return Err(CodeError::TooLong);
    }
    if !bytes.is_ascii() {
        return Err(CodeError::InvalidCharacter);
    }
    let leading = digit_run(bytes, 0);
    let mut set = if leading >= 4 || leading == 2 && bytes.len() == 2 {
        Set::Digits
    } else if bytes.first().is_some_and(|&byte| byte < 32) {
        Set::Control
    } else {
        Set::Text
    };
    let mut values = vec![match set {
        Set::Control => 103,
        Set::Digits => 105,
        Set::Text => 104,
    }];
    let mut index = 0_usize;
    while let Some(&byte) = bytes.get(index) {
        let run = digit_run(bytes, index);
        if set == Set::Digits {
            if run >= 2 {
                let tens = byte.wrapping_sub(b'0').wrapping_mul(10);
                let ones = bytes.get(index.wrapping_add(1)).copied().unwrap_or(b'0');
                values.push(tens.wrapping_add(ones.wrapping_sub(b'0')));
                index = index.wrapping_add(2);
            } else {
                set = if byte < 32 { Set::Control } else { Set::Text };
                values.push(if set == Set::Control { 101 } else { 100 });
            }
        } else if run >= 4 && run & 1 == 0 && (run >= 6 || index.wrapping_add(run) == bytes.len()) {
            set = Set::Digits;
            values.push(99);
        } else {
            if set == Set::Text && byte < 32 {
                set = Set::Control;
                values.push(101);
            } else if set == Set::Control && byte >= 96 {
                set = Set::Text;
                values.push(100);
            }
            values.push(if byte < 32 {
                byte.wrapping_add(64)
            } else {
                byte.wrapping_sub(32)
            });
            index = index.wrapping_add(1);
        }
    }
    let checksum = values
        .iter()
        .enumerate()
        .fold(0_usize, |sum, (position, &value)| {
            sum.wrapping_add(usize::from(value).wrapping_mul(position.max(1)))
                .wrapping_rem(103)
        });
    values.push(u8::try_from(checksum).map_err(|_overflow| CodeError::InvalidCharacter)?);
    Ok(values)
}

fn data_codewords(data: &[u8], level: Level) -> Result<(usize, Vec<u8>), CodeError> {
    if data.is_empty() {
        return Err(CodeError::Empty);
    }
    if data.len() > MAX_QR {
        return Err(CodeError::TooLong);
    }
    let mode = Mode::detect(data);
    let payload = payload(data, mode)?;
    let mut header = Vec::with_capacity(12);
    if !data.is_ascii() {
        append(&mut header, 0b0111, 4);
        append(&mut header, 26, 8);
    }
    for version in 1..=40_usize {
        let count_bits = mode.count_bits(version);
        let (_, _, capacity) = block_layout(version, level).ok_or(CodeError::TooLong)?;
        let available = capacity.wrapping_mul(8);
        let used = count_bits
            .wrapping_add(4)
            .wrapping_add(header.len())
            .wrapping_add(payload.len());
        if data
            .len()
            .checked_shr(u32::try_from(count_bits).unwrap_or(u32::MAX))
            != Some(0)
            || used > available
        {
            continue;
        }
        let mut bits = Vec::with_capacity(available);
        bits.extend(&header);
        append(&mut bits, mode.indicator(), 4);
        append(
            &mut bits,
            u32::try_from(data.len()).map_err(|_overflow| CodeError::TooLong)?,
            count_bits,
        );
        bits.extend(&payload);
        let terminator = available.wrapping_sub(used).min(4);
        bits.resize(used.wrapping_add(terminator), false);
        bits.resize(bits.len().next_multiple_of(8), false);
        let mut codewords: Vec<u8> = bits
            .chunks(8)
            .map(|chunk| {
                chunk
                    .iter()
                    .fold(0_u8, |byte, &bit| byte.wrapping_shl(1) | u8::from(bit))
            })
            .collect();
        let pad = [0xEC_u8, 0x11].into_iter().cycle();
        let missing = capacity.saturating_sub(codewords.len());
        codewords.extend(pad.take(missing));
        return Ok((version, codewords));
    }
    Err(CodeError::TooLong)
}

fn digit_run(bytes: &[u8], start: usize) -> usize {
    bytes
        .iter()
        .skip(start)
        .take_while(|byte| byte.is_ascii_digit())
        .count()
}

pub(crate) fn ean13(digits: &str) -> Result<Vec<u8>, CodeError> {
    let symbol = ean13_digits(digits)?;
    let parity = symbol
        .first()
        .and_then(|&first| EAN_PARITY.get(usize::from(first)))
        .copied()
        .unwrap_or(0);
    let pattern = |digit: u8| {
        EAN_LEFT
            .get(usize::from(digit))
            .copied()
            .ok_or(CodeError::InvalidCharacter)
    };
    let mut widths = vec![1, 1, 1];
    for (position, &digit) in symbol.iter().skip(1).take(6).enumerate() {
        let mut left = pattern(digit)?;
        if parity.wrapping_shr(u32::try_from(5_usize.wrapping_sub(position)).unwrap_or(0)) & 1 != 0
        {
            left.reverse();
        }
        widths.extend(left);
    }
    widths.extend([1, 1, 1, 1, 1]);
    for &digit in symbol.iter().skip(7) {
        widths.extend(pattern(digit)?);
    }
    widths.extend([1, 1, 1]);
    Ok(widths)
}

pub(crate) fn ean13_digits(digits: &str) -> Result<[u8; 13], CodeError> {
    let bytes = digits.as_bytes();
    if bytes.is_empty() {
        return Err(CodeError::Empty);
    }
    if !bytes.iter().all(u8::is_ascii_digit) {
        return Err(CodeError::InvalidCharacter);
    }
    if bytes.len() != 12 && bytes.len() != 13 {
        return Err(CodeError::InvalidLength);
    }
    let mut result = [0_u8; 13];
    for (slot, byte) in result.iter_mut().zip(bytes) {
        *slot = byte.wrapping_sub(b'0');
    }
    let sum = result
        .iter()
        .take(12)
        .enumerate()
        .fold(0_u8, |sum, (position, &digit)| {
            sum.wrapping_add(digit.wrapping_mul(if position & 1 == 0 { 1 } else { 3 }))
        });
    let check = 10_u8.wrapping_sub(sum.wrapping_rem(10)).wrapping_rem(10);
    if let Some(last) = result.last_mut() {
        if bytes.len() == 12 {
            *last = check;
        } else if *last != check {
            return Err(CodeError::InvalidCheckDigit);
        }
    }
    Ok(result)
}

fn ecc_remainder(data: &[u8], degree: usize) -> Vec<u8> {
    let mut divisor = vec![0_u8; degree];
    if let Some(last) = divisor.last_mut() {
        *last = 1;
    }
    let mut root = 1_u8;
    for _ in 0..degree {
        for index in 0..degree {
            let next = divisor.get(index.wrapping_add(1)).copied().unwrap_or(0);
            if let Some(term) = divisor.get_mut(index) {
                *term = gf_multiply(*term, root) ^ next;
            }
        }
        root = gf_multiply(root, 2);
    }
    let mut remainder = vec![0_u8; degree];
    for &byte in data {
        let factor = byte ^ remainder.first().copied().unwrap_or(0);
        remainder.rotate_left(1.min(degree));
        if let Some(last) = remainder.last_mut() {
            *last = 0;
        }
        for (term, &coefficient) in remainder.iter_mut().zip(&divisor) {
            *term ^= gf_multiply(coefficient, factor);
        }
    }
    remainder
}

fn finder_penalty(line: &[bool]) -> usize {
    let mut padded = vec![false; 4];
    padded.extend(line);
    padded.extend([false; 4]);
    padded
        .windows(11)
        .filter(|window| {
            window.iter().eq(FINDER_LIKE.iter()) || window.iter().eq(FINDER_LIKE.iter().rev())
        })
        .count()
        .saturating_mul(40)
}

fn format_bits(level: Level, mask: u8) -> u32 {
    let data = level.format().wrapping_shl(3) | u32::from(mask & 7);
    let remainder = (0..10_u32).fold(data, |remainder, _| {
        remainder.wrapping_shl(1) ^ (remainder.wrapping_shr(9) & 1).wrapping_mul(0x537)
    });
    (data.wrapping_shl(10) | remainder) ^ 0x5412
}

fn gf_multiply(x: u8, y: u8) -> u8 {
    (0..8_u32).rev().fold(0_u8, |product, shift| {
        let doubled = product.wrapping_shl(1) ^ if product & 0x80 == 0 { 0 } else { 0x1D };
        if y.wrapping_shr(shift) & 1 == 0 {
            doubled
        } else {
            doubled ^ x
        }
    })
}

fn interleave(data: &[u8], version: usize, level: Level) -> Option<Vec<u8>> {
    let (blocks, ecc, capacity) = block_layout(version, level)?;
    let short_length = capacity.checked_div(blocks)?;
    let long_blocks = capacity.checked_rem(blocks)?;
    let short_blocks = blocks.wrapping_sub(long_blocks);
    let mut rest = data;
    let mut chunks = Vec::with_capacity(blocks);
    for block in 0..blocks {
        let length = short_length.wrapping_add(usize::from(block >= short_blocks));
        let (head, tail) = rest.split_at_checked(length)?;
        chunks.push((head, ecc_remainder(head, ecc)));
        rest = tail;
    }
    let mut codewords = Vec::with_capacity(raw_modules(version).wrapping_div(8));
    for index in 0..=short_length {
        codewords.extend(chunks.iter().filter_map(|(head, _)| head.get(index)));
    }
    for index in 0..ecc {
        codewords.extend(chunks.iter().filter_map(|(_, tail)| tail.get(index)));
    }
    Some(codewords)
}

pub(crate) fn itf(digits: &str) -> Result<Vec<u8>, CodeError> {
    let bytes = digits.as_bytes();
    if bytes.is_empty() {
        return Err(CodeError::Empty);
    }
    if !bytes.iter().all(u8::is_ascii_digit) {
        return Err(CodeError::InvalidCharacter);
    }
    if bytes.len() & 1 != 0 {
        return Err(CodeError::InvalidLength);
    }
    let wide = |byte: u8| {
        ITF_WIDE
            .get(usize::from(byte.wrapping_sub(b'0')))
            .copied()
            .unwrap_or(0)
    };
    let width = |pattern: u8, element: u32| {
        if pattern.wrapping_shr(4_u32.wrapping_sub(element)) & 1 == 0 {
            1
        } else {
            3
        }
    };
    let mut widths = vec![1, 1, 1, 1];
    for &[bars, spaces] in bytes.as_chunks::<2>().0 {
        for element in 0..5_u32 {
            widths.push(width(wide(bars), element));
            widths.push(width(wide(spaces), element));
        }
    }
    widths.extend([3, 1, 1]);
    Ok(widths)
}

const fn mask_bit(mask: u8, x: usize, y: usize) -> bool {
    let product = x.wrapping_mul(y);
    match mask {
        0 => x.wrapping_add(y) & 1 == 0,
        1 => y & 1 == 0,
        2 => x.wrapping_rem(3) == 0,
        3 => x.wrapping_add(y).wrapping_rem(3) == 0,
        4 => (x.wrapping_div(3).wrapping_add(y.wrapping_div(2))) & 1 == 0,
        5 => (product & 1).wrapping_add(product.wrapping_rem(3)) == 0,
        6 => (product & 1).wrapping_add(product.wrapping_rem(3)) & 1 == 0,
        _ => (x.wrapping_add(y) & 1).wrapping_add(product.wrapping_rem(3)) & 1 == 0,
    }
}

fn payload(data: &[u8], mode: Mode) -> Result<Vec<bool>, CodeError> {
    let mut bits = Vec::with_capacity(data.len().wrapping_mul(8));
    match mode {
        Mode::Alphanumeric => {
            for chunk in data.chunks(2) {
                let mut value = 0_u32;
                for byte in chunk {
                    let position = ALPHANUMERIC
                        .iter()
                        .position(|candidate| candidate == byte)
                        .ok_or(CodeError::InvalidCharacter)?;
                    value = value
                        .wrapping_mul(45)
                        .wrapping_add(u32::try_from(position).unwrap_or(0));
                }
                append(
                    &mut bits,
                    value,
                    chunk.len().wrapping_mul(5).wrapping_add(1),
                );
            }
        }
        Mode::Byte => {
            for &byte in data {
                append(&mut bits, u32::from(byte), 8);
            }
        }
        Mode::Numeric => {
            for chunk in data.chunks(3) {
                let value = chunk.iter().fold(0_u32, |value, digit| {
                    value
                        .wrapping_mul(10)
                        .wrapping_add(u32::from(digit.wrapping_sub(b'0')))
                });
                append(
                    &mut bits,
                    value,
                    chunk.len().wrapping_mul(10).wrapping_add(2).wrapping_div(3),
                );
            }
        }
    }
    Ok(bits)
}

pub(crate) fn qr(data: &[u8], level: Level) -> Result<Matrix, CodeError> {
    let (version, codewords) = data_codewords(data, level)?;
    let interleaved = interleave(&codewords, version, level).ok_or(CodeError::TooLong)?;
    let mut base = Grid::new(version);
    base.draw_codewords(&interleaved);
    let best = (0..8_u8)
        .map(|mask| {
            let mut candidate = base.clone();
            candidate.apply_mask(mask);
            candidate.draw_format(level, mask);
            candidate
        })
        .min_by_key(Grid::penalty)
        .unwrap_or(base);
    Ok(Matrix {
        modules: best.modules,
        size: best.size,
    })
}

const fn raw_modules(version: usize) -> usize {
    let base = version
        .wrapping_mul(16)
        .wrapping_add(128)
        .wrapping_mul(version)
        .wrapping_add(64);
    if version < 2 {
        return base;
    }
    let count = version.wrapping_div(7).wrapping_add(2);
    let alignment = count
        .wrapping_mul(25)
        .wrapping_sub(10)
        .wrapping_mul(count)
        .wrapping_sub(55);
    let information = if version >= 7 { 36 } else { 0 };
    base.wrapping_sub(alignment).wrapping_sub(information)
}

fn run_penalty(line: &[bool]) -> usize {
    line.chunk_by(|a, b| a == b)
        .map(<[bool]>::len)
        .filter(|&length| length >= 5)
        .fold(0_usize, |score, length| {
            score.saturating_add(length.wrapping_sub(2))
        })
}

fn usize_from(value: u32) -> usize {
    usize::try_from(value).unwrap_or(usize::MAX)
}

fn version_bits(version: usize) -> u32 {
    let data = u32::try_from(version & 0x3F).unwrap_or(0);
    let remainder = (0..12_u32).fold(data, |remainder, _| {
        remainder.wrapping_shl(1) ^ (remainder.wrapping_shr(11) & 1).wrapping_mul(0x1F25)
    });
    data.wrapping_shl(12) | remainder
}

#[cfg(test)]
mod tests {
    #![allow(
        clippy::default_numeric_fallback,
        clippy::arithmetic_side_effects,
        reason = "symbology fixtures stay next to the assertion they describe"
    )]

    use core::iter::repeat_n;
    use std::{env, fs, path::PathBuf};

    use super::*;

    const BOLETO: &str = "23793381286000782713695000063305975520000370";

    fn render<F>(name: &str, width: usize, height: usize, dark: F)
    where
        F: Fn(usize, usize) -> bool,
    {
        let directory = PathBuf::from(env::var_os("HOME").expect("HOME"))
            .join(".cache/ci-tmp/signaturekit-graphics/codes");
        fs::create_dir_all(&directory).expect("directory");
        let mut image = format!("P5\n{width} {height}\n255\n").into_bytes();
        for y in 0..height {
            for x in 0..width {
                image.push(if dark(x, y) { 0 } else { 255 });
            }
        }
        fs::write(directory.join(format!("{name}.pgm")), image).expect("write");
    }

    fn render_matrix(name: &str, matrix: &Matrix) {
        let side = (matrix.size + 8) * 8;
        render(name, side, side, |x, y| {
            let (column, row) = (x.div_euclid(8), y.div_euclid(8));
            (4..matrix.size + 4).contains(&column)
                && (4..matrix.size + 4).contains(&row)
                && matrix.modules[(row - 4) * matrix.size + column - 4]
        });
    }

    fn render_bars(name: &str, widths: &[u8]) {
        let mut columns = vec![false; 10];
        for (index, &width) in widths.iter().enumerate() {
            columns.extend(repeat_n(index.is_multiple_of(2), usize::from(width)));
        }
        columns.extend([false; 10]);
        render(name, columns.len() * 4, 200, |x, _| {
            columns[x.div_euclid(4)]
        });
    }

    fn cycle(length: usize, first: u8, span: usize) -> Vec<u8> {
        (0..length)
            .map(|index| first + u8::try_from(index.rem_euclid(span)).expect("byte"))
            .collect()
    }

    fn modules(widths: &[u8]) -> usize {
        widths.iter().map(|&width| usize::from(width)).sum()
    }

    #[test]
    fn numeric_annex_example_produces_reference_codewords() {
        let (version, data) = data_codewords(b"01234567", Level::Medium).expect("codewords");
        assert_eq!(version, 1);
        assert_eq!(
            data,
            [
                0x10, 0x20, 0x0C, 0x56, 0x61, 0x80, 0xEC, 0x11, 0xEC, 0x11, 0xEC, 0x11, 0xEC, 0x11,
                0xEC, 0x11
            ]
        );
        let all = interleave(&data, version, Level::Medium).expect("interleave");
        assert_eq!(all[..16], data);
        assert_eq!(
            all[16..],
            [0xA5, 0x24, 0xD4, 0xC1, 0xED, 0x36, 0xC7, 0x87, 0x2C, 0x55]
        );
        assert_eq!(qr(b"01234567", Level::Medium).expect("qr").size, 21);
    }

    #[test]
    fn non_ascii_bytes_are_prefixed_with_a_utf8_eci() {
        let (_, data) = data_codewords("a\u{e7}\u{e3}o".as_bytes(), Level::Low).expect("eci");
        assert_eq!(data[..5], [0x71, 0xA4, 0x06, 0x61, 0xC3]);
        let (_, ascii) = data_codewords(b"a", Level::Low).expect("ascii");
        assert_eq!(ascii[..3], [0x40, 0x16, 0x10]);
        assert_eq!(qr(&vec![0xC3; 2952], Level::Low).expect("fits").size, 177);
        assert_eq!(qr(&vec![0xC3; 2953], Level::Low), Err(CodeError::TooLong));
    }

    #[test]
    fn format_information_matches_reference_table() {
        let table = [
            (
                Level::Low,
                [
                    "111011111000100",
                    "111001011110011",
                    "111110110101010",
                    "111100010011101",
                    "110011000101111",
                    "110001100011000",
                    "110110001000001",
                    "110100101110110",
                ],
            ),
            (
                Level::Medium,
                [
                    "101010000010010",
                    "101000100100101",
                    "101111001111100",
                    "101101101001011",
                    "100010111111001",
                    "100000011001110",
                    "100111110010111",
                    "100101010100000",
                ],
            ),
            (
                Level::Quartile,
                [
                    "011010101011111",
                    "011000001101000",
                    "011111100110001",
                    "011101000000110",
                    "010010010110100",
                    "010000110000011",
                    "010111011011010",
                    "010101111101101",
                ],
            ),
            (
                Level::High,
                [
                    "001011010001001",
                    "001001110111110",
                    "001110011100111",
                    "001100111010000",
                    "000011101100010",
                    "000001001010101",
                    "000110100001100",
                    "000100000111011",
                ],
            ),
        ];
        for (level, masks) in table {
            for (mask, expected) in (0..8).zip(masks) {
                assert_eq!(format!("{:015b}", format_bits(level, mask)), expected);
            }
        }
    }

    #[test]
    fn version_information_and_alignment_follow_the_standard() {
        assert_eq!(format!("{:018b}", version_bits(7)), "000111110010010100");
        assert_eq!(format!("{:018b}", version_bits(40)), "101000110001101001");
        assert_eq!(alignment_positions(1), []);
        assert_eq!(alignment_positions(2), [6, 18]);
        assert_eq!(alignment_positions(7), [6, 22, 38]);
        assert_eq!(alignment_positions(32), [6, 34, 60, 86, 112, 138]);
        assert_eq!(alignment_positions(40), [6, 30, 58, 86, 114, 142, 170]);
        assert_eq!(raw_modules(1).div_euclid(8), 26);
        assert_eq!(raw_modules(40).div_euclid(8), 3706);
    }

    #[test]
    fn capacity_edges_select_the_largest_version_or_reject() {
        let edges = [
            (b'a', 2953, Level::Low),
            (b'7', 7089, Level::Low),
            (b'A', 4296, Level::Low),
            (b'a', 1273, Level::High),
        ];
        for (byte, capacity, level) in edges {
            assert_eq!(qr(&vec![byte; capacity], level).expect("fits").size, 177);
            assert_eq!(
                qr(&vec![byte; capacity + 1], level),
                Err(CodeError::TooLong)
            );
        }
        assert_eq!(qr(&[b'a'; 17], Level::Low).expect("fits").size, 21);
        assert_eq!(qr(&[b'a'; 18], Level::Low).expect("fits").size, 25);
        assert_eq!(qr(b"", Level::Low), Err(CodeError::Empty));
    }

    #[test]
    fn matrix_contains_function_patterns() {
        let matrix = qr(b"HELLO WORLD", Level::Quartile).expect("qr");
        let at = |x: usize, y: usize| matrix.modules[y * matrix.size + x];
        assert_eq!(matrix.size, 21);
        assert!(at(0, 0) && at(6, 6) && !at(7, 7) && at(3, 3) && !at(1, 1));
        assert!(at(20, 0) && at(0, 20) && at(8, 13));
        assert!((8..13).all(|index| at(index, 6) == index.is_multiple_of(2)));
        assert!((8..13).all(|index| at(6, index) == index.is_multiple_of(2)));
    }

    #[test]
    fn code128_matches_reference_checksums() {
        assert_eq!(
            code128_values("PJJ123C").expect("code"),
            [104, 48, 42, 42, 17, 18, 19, 35, 55]
        );
        assert_eq!(code128_values("1234").expect("code"), [105, 12, 34, 82]);
        assert_eq!(
            code128_values("AB123456").expect("code"),
            [104, 33, 34, 99, 12, 34, 56, 26]
        );
        assert_eq!(code128_values("\tA").expect("code"), [103, 73, 33, 36]);
        assert_eq!(
            code128_values("a\tb").expect("code")[..5],
            [104, 65, 101, 73, 100]
        );
        assert_eq!(code128(""), Err(CodeError::Empty));
        assert_eq!(code128("caf\u{e9}"), Err(CodeError::InvalidCharacter));
        assert_eq!(code128(&"x".repeat(81)), Err(CodeError::TooLong));
        let widths = code128("Wikipedia").expect("code");
        assert_eq!(widths.len(), 11 * 6 + 7);
        assert_eq!(modules(&widths), 11 * 11 + 13);
        assert!(
            CODE128.as_chunks::<6>().0.iter().all(|pattern| pattern
                .iter()
                .map(|digit| digit - b'0')
                .sum::<u8>()
                == 11)
        );
    }

    #[test]
    fn ean13_computes_and_validates_check_digits() {
        assert_eq!(
            ean13_digits("400638133393").expect("digits"),
            [4, 0, 0, 6, 3, 8, 1, 3, 3, 3, 9, 3, 1]
        );
        assert_eq!(ean13_digits("4006381333931"), ean13_digits("400638133393"));
        assert_eq!(
            ean13_digits("4006381333932"),
            Err(CodeError::InvalidCheckDigit)
        );
        assert_eq!(ean13_digits("40063813339"), Err(CodeError::InvalidLength));
        assert_eq!(
            ean13_digits("40063813339A"),
            Err(CodeError::InvalidCharacter)
        );
        assert_eq!(ean13_digits(""), Err(CodeError::Empty));
        let widths = ean13("4006381333931").expect("ean");
        assert_eq!(widths.len(), 59);
        assert_eq!(modules(&widths), 95);
    }

    #[test]
    fn itf_encodes_even_digit_counts() {
        let widths = itf(BOLETO).expect("itf");
        assert_eq!(BOLETO.len(), 44);
        assert_eq!(widths.len(), 4 + 44 * 5 + 3);
        assert_eq!(modules(&widths), 4 + 22 * 18 + 5);
        assert_eq!(itf("123"), Err(CodeError::InvalidLength));
        assert_eq!(itf("12a4"), Err(CodeError::InvalidCharacter));
        assert_eq!(itf(""), Err(CodeError::Empty));
        assert_eq!(
            CodeError::TooLong.message(),
            "Code content exceeds the symbology capacity"
        );
    }

    #[test]
    #[ignore = "writes images for manual zbarimg verification"]
    fn renders_codes_for_independent_decoding() {
        let levels = [
            ("l", Level::Low),
            ("m", Level::Medium),
            ("q", Level::Quartile),
            ("h", Level::High),
        ];
        let long = cycle(300, b'!', 90);
        let payloads: [(&str, &[u8]); 4] = [
            ("numeric", b"01234567890123456789"),
            ("alphanumeric", b"HTTPS://EXEMPLO.GOV.BR/V?ID=42"),
            (
                "utf8",
                "Assinatura verificada: https://exemplo.gov.br/v?id=a\u{e7}\u{e3}o".as_bytes(),
            ),
            ("long", &long),
        ];
        for (suffix, level) in levels {
            for (name, data) in payloads {
                render_matrix(
                    &format!("qr-{name}-{suffix}"),
                    &qr(data, level).expect("qr"),
                );
            }
        }
        for version in 1..=40 {
            let capacity = block_layout(version, Level::Medium).expect("layout").2;
            let bytes = cycle(capacity - 3, b'a', 26);
            render_matrix(
                &format!("qr-v{version:02}"),
                &qr(&bytes, Level::Medium).expect("qr"),
            );
        }
        render_bars(
            "code128",
            &code128("Pedido 2026-00042 lote 123456").expect("code"),
        );
        render_bars("ean13", &ean13("400638133393").expect("ean"));
        render_bars("itf", &itf(BOLETO).expect("itf"));
    }
}
