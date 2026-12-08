#![expect(
    clippy::arithmetic_side_effects,
    clippy::indexing_slicing,
    clippy::integer_division,
    clippy::integer_division_remainder_used,
    reason = "JPEG geometry and table indices are bounded by the frame and scan parsers"
)]

const LOOKAHEAD: u32 = 10;
const LOOKUP_SIZE: usize = 1 << LOOKAHEAD;
pub(crate) const MAX_PHOTO_BLOCKS: usize = (160 << 20) / size_of::<Block>();
const MAX_PROGRESSIVE_BLOCKS: usize = (48 << 20) / size_of::<Block>();
pub(crate) const MAX_SAMPLES: usize = 100_000_000;
const UNSENT: u8 = 255;

pub(crate) type Block = [i16; 64];

#[derive(Clone, Copy, Debug)]
pub(crate) enum ColorTransform {
    Untransformed,
    YCbCr,
}

#[derive(Clone, Copy, Debug)]
enum Coding {
    Progressive,
    Sequential,
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
enum Purpose {
    Photo,
    #[default]
    Transcode,
}

#[derive(Clone, Copy, Debug)]
pub(crate) struct Plane {
    pub(crate) height: usize,
    pub(crate) horizontal: usize,
    pub(crate) vertical: usize,
    pub(crate) width: usize,
}

#[derive(Clone, Copy, Debug)]
struct Component {
    id: u8,
    plane: Plane,
    quant: usize,
}

#[derive(Debug)]
pub(crate) struct Frame {
    components: Vec<Component>,
    pub(crate) height: usize,
    mcu_columns: usize,
    mcu_rows: usize,
    progressive: bool,
    pub(crate) width: usize,
}

impl Frame {
    fn parse(data: &[u8], coding: Coding, purpose: Purpose) -> Option<Self> {
        let [
            8,
            height_hi,
            height_lo,
            width_hi,
            width_lo,
            count,
            entries @ ..,
        ] = data
        else {
            return None;
        };
        let width = usize::from(u16::from_be_bytes([*width_hi, *width_lo]));
        let height = usize::from(u16::from_be_bytes([*height_hi, *height_lo]));
        if !(matches!(count, 1 | 3) || (*count == 4 && purpose == Purpose::Photo))
            || width == 0
            || height == 0
            || width * height > MAX_SAMPLES
            || entries.len() != usize::from(*count) * 3
        {
            return None;
        }
        let photo = purpose == Purpose::Photo;
        let mut components = Vec::with_capacity(usize::from(*count));
        for (index, &[id, sampling, table]) in entries.as_chunks::<3>().0.iter().enumerate() {
            let mut horizontal = usize::from(sampling >> 4_i32);
            let mut vertical = usize::from(sampling & 15);
            if horizontal == 0
                || vertical == 0
                || horizontal > 2
                || vertical > 2
                || table > 3
                || (!photo && (*count == 1 || index > 0) && sampling != 0x11)
                || components
                    .iter()
                    .any(|previous: &Component| previous.id == id)
            {
                return None;
            }
            if *count == 1 {
                (horizontal, vertical) = (1, 1);
            }
            components.push(Component {
                id,
                plane: Plane {
                    height,
                    horizontal,
                    vertical,
                    width,
                },
                quant: usize::from(table),
            });
        }
        let horizontal = components
            .iter()
            .map(|component| component.plane.horizontal)
            .max()?;
        let vertical = components
            .iter()
            .map(|component| component.plane.vertical)
            .max()?;
        for component in &mut components {
            component.plane.width = (width * component.plane.horizontal).div_ceil(horizontal);
            component.plane.height = (height * component.plane.vertical).div_ceil(vertical);
        }
        Some(Self {
            components,
            height,
            width,
            mcu_columns: width.div_ceil(horizontal * 8),
            mcu_rows: height.div_ceil(vertical * 8),
            progressive: matches!(coding, Coding::Progressive),
        })
    }

    pub(crate) fn planes(&self) -> impl Iterator<Item = Plane> + '_ {
        self.components.iter().map(|component| component.plane)
    }
}

#[derive(Debug)]
struct Huffman {
    counts: [u8; 16],
    fast: [u16; LOOKUP_SIZE],
    first: [u32; 16],
    offset: [usize; 16],
    values: Vec<u8>,
}

impl Huffman {
    fn parse(counts: [u8; 16], values: &[u8]) -> Option<Self> {
        let mut fast = [0; LOOKUP_SIZE];
        let mut first = [0; 16];
        let mut offset = [0; 16];
        let mut index = 0;
        let mut code = 0;
        for (length_index, count) in counts.iter().copied().enumerate() {
            let length = length_index + 1;
            let end = code + u32::from(count);
            if end >= 1 << length {
                return None;
            }
            first[length_index] = code;
            offset[length_index] = index;
            for symbol in values.get(index..index + usize::from(count))? {
                if length <= usize::try_from(LOOKAHEAD).ok()? {
                    let remaining = LOOKUP_SIZE.ilog2() - u32::try_from(length).ok()?;
                    let start = usize::try_from(code).ok()? << remaining;
                    let stop = start + (1 << remaining);
                    fast[start..stop]
                        .fill((u16::try_from(length).ok()? << 8_i32) | u16::from(*symbol));
                }
                code += 1;
                index += 1;
            }
            code <<= 1_i32;
        }
        Some(Self {
            fast,
            first,
            offset,
            counts,
            values: values.to_vec(),
        })
    }

    fn symbol(&self, bits: &mut Entropy<'_>) -> Option<u8> {
        bits.fill(LOOKAHEAD);
        let mut prefix = 0;
        let start = if bits.count >= LOOKAHEAD {
            prefix = bits.peek(LOOKAHEAD);
            let code = self.fast[usize::try_from(prefix).ok()?];
            let size = u32::from(code >> 8_i32);
            if size != 0 {
                bits.count -= size;
                return Some(code.to_le_bytes()[0]);
            }
            bits.count -= LOOKAHEAD;
            usize::try_from(LOOKAHEAD).ok()?
        } else {
            0
        };
        for (index, first) in self.first.iter().copied().enumerate().skip(start) {
            prefix = (prefix << 1_i32) | bits.take(1)?;
            let diff = prefix.wrapping_sub(first);
            if diff < u32::from(self.counts[index]) {
                return self
                    .values
                    .get(self.offset[index] + usize::try_from(diff).ok()?)
                    .copied();
            }
        }
        None
    }
}

#[derive(Debug)]
struct Entropy<'data> {
    count: u32,
    data: &'data [u8],
    register: u64,
}

impl<'data> Entropy<'data> {
    fn fill(&mut self, width: u32) {
        if self.count < width
            && let Some((chunk, remaining)) = self.data.split_first_chunk::<4>()
            && !has_stuffed_byte(*chunk)
        {
            self.register = (self.register << 32_u32) | u64::from(u32::from_be_bytes(*chunk));
            self.data = remaining;
            self.count += 32;
            return;
        }
        while self.count < width {
            let Some((&byte, tail)) = self.data.split_first() else {
                break;
            };
            self.data = if byte == 255 {
                let Some(unstuffed) = tail.strip_prefix(&[0]) else {
                    break;
                };
                unstuffed
            } else {
                tail
            };
            self.register = (self.register << 8_i32) | u64::from(byte);
            self.count += 8;
        }
    }

    fn marker(&mut self) -> Option<u8> {
        if self.count > 7 {
            return None;
        }
        self.count = 0;
        marker(&mut self.data)
    }

    const fn new(data: &'data [u8]) -> Self {
        Self {
            count: 0,
            data,
            register: 0,
        }
    }

    const fn peek(&self, width: u32) -> u32 {
        let [low0, low1, low2, low3, ..] = (self.register >> (self.count - width)).to_le_bytes();
        u32::from_le_bytes([low0, low1, low2, low3]) & ((1 << width) - 1)
    }

    fn signed(&mut self, width: u8) -> Option<i16> {
        if width == 0 {
            return Some(0);
        }
        let value = i16::try_from(self.take(u32::from(width))?).ok()?;
        Some(if value < (1 << (width - 1)) {
            value + 1 - (1 << width)
        } else {
            value
        })
    }

    fn take(&mut self, width: u32) -> Option<u32> {
        self.fill(width);
        if width > self.count {
            return None;
        }
        let value = self.peek(width);
        self.count -= width;
        Some(value)
    }
}

#[derive(Debug)]
struct Scan {
    components: Vec<Selector>,
    first: usize,
    high: u8,
    last: usize,
    low: u8,
}

#[derive(Debug)]
struct Selector {
    ac: usize,
    dc: usize,
    index: usize,
}

impl Scan {
    fn parse(data: &[u8], frame: &Frame) -> Option<Self> {
        let (&count, tail) = data.split_first()?;
        let (selectors, spectral) = tail.split_at_checked(usize::from(count) * 2)?;
        let &[first, last, approx] = spectral else {
            return None;
        };
        let high = approx >> 4_i32;
        let low = approx & 15;
        if count == 0 || usize::from(count) > frame.components.len() || first > last || last > 63 {
            return None;
        }
        if frame.progressive {
            if (first == 0 && last != 0)
                || (first != 0 && count != 1)
                || low > 13
                || (high != 0 && high != low + 1)
            {
                return None;
            }
        } else if first != 0 || last != 63 || approx != 0 {
            return None;
        }
        let mut components = Vec::with_capacity(usize::from(count));
        for &[id, tables] in selectors.as_chunks::<2>().0 {
            let index = frame
                .components
                .iter()
                .position(|component| component.id == id)?;
            if components
                .iter()
                .any(|selector: &Selector| selector.index == index)
            {
                return None;
            }
            let dc = usize::from(tables >> 4_i32);
            let ac = usize::from(tables & 15);
            if dc > 3 || ac > 3 {
                return None;
            }
            components.push(Selector { ac, dc, index });
        }
        Some(Self {
            components,
            first: usize::from(first),
            last: usize::from(last),
            high,
            low,
        })
    }
}

#[derive(Debug, Default)]
struct Tables<'data> {
    ac: [Option<Huffman>; 4],
    adobe: Option<u8>,
    dc: [Option<Huffman>; 4],
    exif: Option<&'data [u8]>,
    icc: Vec<&'data [u8]>,
    jfif: bool,
    purpose: Purpose,
    quant: [Option<[u8; 64]>; 4],
    restart: usize,
}

impl<'data> Tables<'data> {
    fn segment(&mut self, code: u8, mut data: &'data [u8]) -> Option<()> {
        match code {
            0xdb => {
                for table in data.as_chunks::<65>().0 {
                    let (id, values) = table.split_first()?;
                    let quant = self.quant.get_mut(usize::from(*id))?;
                    let weights = <[u8; 64]>::try_from(values).ok()?;
                    if weights.contains(&0) || quant.is_some_and(|old| old != weights) {
                        return None;
                    }
                    *quant = Some(weights);
                }
                if !data.len().is_multiple_of(65) {
                    return None;
                }
            }
            0xc4 => {
                while let Some((&class, body)) = data.split_first() {
                    let (counts, symbols) = body.split_first_chunk::<16>()?;
                    let count: usize = counts.iter().copied().map(usize::from).sum();
                    let (values, tail) = symbols.split_at_checked(count)?;
                    let table = match class >> 4_i32 {
                        0 => &mut self.dc,
                        1 => &mut self.ac,
                        _ => return None,
                    };
                    *table.get_mut(usize::from(class & 15))? =
                        Some(Huffman::parse(*counts, values)?);
                    data = tail;
                }
            }
            0xdd => self.restart = usize::from(u16::from_be_bytes(data.try_into().ok()?)),
            0xe0 if data.starts_with(b"JFIF\0") => self.jfif = true,
            0xee if data.starts_with(b"Adobe") => self.adobe = Some(*data.get(11)?),
            0xe2 if data.starts_with(b"ICC_PROFILE\0") => self.icc.push(data),
            0xe1 if data.starts_with(b"Exif\0\0") => match self.purpose {
                Purpose::Photo => {
                    if self.exif.is_none() {
                        self.exif = data.get(6..);
                    }
                }
                Purpose::Transcode => return None,
            },
            0xe0..=0xef | 0xfe => (),
            _ => return None,
        }
        Some(())
    }
}

#[derive(Debug)]
struct ScanState<'data, 'tables> {
    bits: Entropy<'data>,
    dc: [i16; 4],
    eob: u32,
    restart_index: u8,
    tables: &'tables Tables<'data>,
    until_restart: usize,
}

impl<'data, 'tables> ScanState<'data, 'tables> {
    fn ac_first(
        &mut self,
        band: &mut [i16],
        table: &Huffman,
        low: u8,
        coding: Coding,
    ) -> Option<()> {
        if self.eob > 0 {
            self.eob -= 1;
            return Some(());
        }
        let mut pos = 0;
        while pos < band.len() {
            let symbol = table.symbol(&mut self.bits)?;
            let run = usize::from(symbol >> 4_i32);
            let size = symbol & 15;
            match size {
                0 if run == 15 => pos += 16,
                0 => {
                    if matches!(coding, Coding::Progressive) {
                        self.eob = (1_u32 << run) + self.bits.take(u32::from(symbol >> 4_i32))? - 1;
                    } else if run != 0 {
                        return None;
                    }
                    return Some(());
                }
                1..=10 => {
                    pos += run;
                    let sample = i32::from(self.bits.signed(size)?) << low;
                    *band.get_mut(pos)? = i16::try_from(sample).ok()?;
                    pos += 1;
                }
                _ => return None,
            }
        }
        (pos == band.len()).then_some(())
    }

    fn ac_refine(&mut self, band: &mut [i16], table: &Huffman, low: u8) -> Option<()> {
        let bit = 1_i16 << low;
        let mut pos = 0;
        while self.eob == 0 && pos < band.len() {
            let symbol = table.symbol(&mut self.bits)?;
            let mut zeros = symbol >> 4_i32;
            let value = match symbol & 15 {
                0 if zeros == 15 => 0,
                0 => {
                    self.eob = (1_u32 << zeros) + self.bits.take(u32::from(zeros))?;
                    break;
                }
                1 => self.bits.signed(1)? * bit,
                _ => return None,
            };
            loop {
                let current = band.get_mut(pos)?;
                pos += 1;
                if *current != 0 {
                    self.refine(current, bit)?;
                } else if zeros == 0 {
                    *current = value;
                    break;
                } else {
                    zeros -= 1;
                }
            }
        }
        if self.eob > 0 {
            self.eob -= 1;
            for value in band.get_mut(pos..)?.iter_mut().filter(|value| **value != 0) {
                self.refine(value, bit)?;
            }
        }
        Some(())
    }

    fn block(
        &mut self,
        block: &mut Block,
        selector: &Selector,
        scan: &Scan,
        coding: Coding,
    ) -> Option<()> {
        if scan.first == 0 {
            self.dc(block, selector, scan)?;
        }
        let first = scan.first.max(1);
        if scan.last >= first {
            let band = block.get_mut(first..=scan.last)?;
            let huffman = self.tables.ac[selector.ac].as_ref()?;
            if scan.high == 0 {
                self.ac_first(band, huffman, scan.low, coding)?;
            } else {
                self.ac_refine(band, huffman, scan.low)?;
            }
        }
        Some(())
    }

    fn dc(&mut self, block: &mut Block, selector: &Selector, scan: &Scan) -> Option<()> {
        if scan.high == 0 {
            let size = self.tables.dc[selector.dc]
                .as_ref()?
                .symbol(&mut self.bits)?;
            if size > 11 {
                return None;
            }
            let predictor = self.dc[selector.index].checked_add(self.bits.signed(size)?)?;
            self.dc[selector.index] = predictor;
            block[0] = i16::try_from(i32::from(predictor) << scan.low).ok()?;
        } else {
            block[0] |= i16::try_from(self.bits.take(1)? << scan.low).ok()?;
        }
        Some(())
    }

    const fn new(data: &'data [u8], tables: &'tables Tables<'data>) -> Self {
        Self {
            bits: Entropy::new(data),
            tables,
            dc: [0; 4],
            eob: 0,
            until_restart: tables.restart,
            restart_index: 0,
        }
    }

    fn refine(&mut self, value: &mut i16, bit: i16) -> Option<()> {
        if self.bits.take(1)? != 0 && *value & bit == 0 {
            *value = value.checked_add(if *value < 0 { -bit } else { bit })?;
        }
        Some(())
    }

    fn start_mcu(&mut self) -> Option<()> {
        if self.tables.restart != 0 {
            if self.until_restart == 0 {
                if self.eob != 0 || self.bits.marker()? != 0xd0 + self.restart_index {
                    return None;
                }
                self.restart_index = (self.restart_index + 1) & 7;
                self.until_restart = self.tables.restart;
                self.dc = [0; 4];
            }
            self.until_restart -= 1;
        }
        Some(())
    }
}

#[derive(Debug)]
pub(crate) enum RowEvent<'data> {
    Block {
        block: &'data Block,
        index: usize,
        quant: &'data [u8; 64],
        x: usize,
        y: usize,
    },
    End(usize),
}

#[derive(Debug)]
pub(crate) struct Decoder<'data> {
    data: &'data [u8],
    pub(crate) frame: Frame,
    scan: Scan,
    tables: Tables<'data>,
}

impl<'data> Decoder<'data> {
    pub(crate) const fn buffered(&self) -> bool {
        self.frame.progressive || self.scan.components.len() != self.frame.components.len()
    }

    fn coefficient_grids(&self) -> Option<Vec<Grid>> {
        let blocks: usize = self
            .frame
            .planes()
            .map(|plane| {
                self.frame.mcu_rows * self.frame.mcu_columns * plane.horizontal * plane.vertical
            })
            .sum();
        let limit = match self.tables.purpose {
            Purpose::Photo => MAX_PHOTO_BLOCKS,
            Purpose::Transcode => MAX_PROGRESSIVE_BLOCKS,
        };
        if blocks > limit {
            return None;
        }
        Some(
            self.frame
                .planes()
                .map(|plane| {
                    let stride = self.frame.mcu_columns * plane.horizontal;
                    Grid {
                        blocks: vec![[0; 64]; stride * self.frame.mcu_rows * plane.vertical],
                        levels: [UNSENT; 64],
                        stride,
                    }
                })
                .collect(),
        )
    }

    fn compatible_color(&self) -> bool {
        if self.frame.components.len() == 1 {
            return true;
        }
        if let Some(transform) = self.tables.adobe {
            return transform == 1;
        }
        self.tables.jfif
            || self
                .frame
                .components
                .iter()
                .map(|component| component.id)
                .eq(0..3)
            || self
                .frame
                .components
                .iter()
                .map(|component| component.id)
                .eq(1..4)
    }

    pub(crate) fn component_ids(&self) -> impl Iterator<Item = u8> + '_ {
        self.frame.components.iter().map(|component| component.id)
    }

    pub(crate) fn decode(
        mut self,
        mut event: impl FnMut(RowEvent<'_>) -> Option<()>,
    ) -> Option<()> {
        if !self.frame.progressive && self.scan.components.len() == self.frame.components.len() {
            let mut state = ScanState::new(self.data, &self.tables);
            for row in 0..self.frame.mcu_rows {
                for col in 0..self.frame.mcu_columns {
                    state.start_mcu()?;
                    for selector in &self.scan.components {
                        let component = &self.frame.components[selector.index];
                        let quant = self.tables.quant[component.quant].as_ref()?;
                        for y in 0..component.plane.vertical {
                            for x in 0..component.plane.horizontal {
                                let mut block = [0; 64];
                                state.block(
                                    &mut block,
                                    selector,
                                    &self.scan,
                                    Coding::Sequential,
                                )?;
                                event(RowEvent::Block {
                                    index: selector.index,
                                    x: col * component.plane.horizontal + x,
                                    y,
                                    block: &block,
                                    quant,
                                })?;
                            }
                        }
                    }
                }
                event(RowEvent::End(row))?;
            }
            return match state.bits.marker()? {
                0xd9 => Some(()),
                _ => None,
            };
        }
        let mut grids = self.coefficient_grids()?;
        for _ in 0_u8..64 {
            self.read_scan(&mut grids)?;
            let mut code = marker(&mut self.data)?;
            while code != 0xda && code != 0xd9 {
                if matches!(code, 0xe0 | 0xe2 | 0xee) {
                    return None;
                }
                let body = segment(&mut self.data)?;
                self.tables.segment(code, body)?;
                code = marker(&mut self.data)?;
            }
            if code == 0xd9 {
                return self.emit_grids(&grids, event);
            }
            if code == 0xda {
                self.scan = Scan::parse(segment(&mut self.data)?, &self.frame)?;
            }
        }
        None
    }

    fn emit_grids(
        &self,
        grids: &[Grid],
        mut event: impl FnMut(RowEvent<'_>) -> Option<()>,
    ) -> Option<()> {
        if (self.tables.purpose == Purpose::Transcode && !self.compatible_color())
            || grids.iter().any(|grid| grid.levels[0] == UNSENT)
        {
            return None;
        }
        for row in 0..self.frame.mcu_rows {
            for (index, grid) in grids.iter().enumerate() {
                let component = &self.frame.components[index];
                let quant = self.tables.quant[component.quant].as_ref()?;
                let vertical = component.plane.vertical;
                for y in 0..vertical {
                    let start = (row * vertical + y) * grid.stride;
                    for (x, block) in grid.blocks[start..start + grid.stride].iter().enumerate() {
                        event(RowEvent::Block {
                            index,
                            x,
                            y,
                            block,
                            quant,
                        })?;
                    }
                }
            }
            event(RowEvent::End(row))?;
        }
        Some(())
    }

    pub(crate) const fn exif(&self) -> Option<&'data [u8]> {
        self.tables.exif
    }

    pub(crate) fn icc(&self) -> &[&'data [u8]] {
        &self.tables.icc
    }

    pub(crate) fn luma_quant(&self) -> Option<&[u8; 64]> {
        self.tables.quant[self.frame.components.first()?.quant].as_ref()
    }

    pub(crate) const fn markers(&self) -> (Option<u8>, bool) {
        (self.tables.adobe, self.tables.jfif)
    }

    pub(crate) fn new(bytes: &'data [u8], transform: ColorTransform) -> Option<Self> {
        let decoder = Self::parse(bytes, Purpose::Transcode)?;
        (decoder.compatible_color()
            && (matches!(transform, ColorTransform::YCbCr) || decoder.frame.components.len() == 1))
            .then_some(decoder)
    }

    fn parse(bytes: &'data [u8], purpose: Purpose) -> Option<Self> {
        let mut data = bytes.strip_prefix(&[255, 216])?;
        let mut frame = None;
        let mut tables = Tables {
            purpose,
            ..Tables::default()
        };
        loop {
            let code = marker(&mut data)?;
            let body = segment(&mut data)?;
            match code {
                0xc0..=0xc2 if frame.is_none() => {
                    let coding = if code == 0xc2 {
                        Coding::Progressive
                    } else {
                        Coding::Sequential
                    };
                    frame = Some(Frame::parse(body, coding, purpose)?);
                }
                0xda => {
                    let image = frame?;
                    let scan = Scan::parse(body, &image)?;
                    return Some(Self {
                        frame: image,
                        data,
                        scan,
                        tables,
                    });
                }
                _ => tables.segment(code, body)?,
            }
        }
    }

    pub(crate) fn photo(bytes: &'data [u8]) -> Option<Self> {
        Self::parse(bytes, Purpose::Photo)
    }

    fn read_scan(&mut self, grids: &mut [Grid]) -> Option<()> {
        let scan = &self.scan;
        for selector in &scan.components {
            let levels = &mut grids[selector.index].levels[scan.first..=scan.last];
            let expected = if scan.high == 0 { UNSENT } else { scan.high };
            if levels.iter().any(|&level| level != expected) {
                return None;
            }
            levels.fill(scan.low);
        }
        let single = scan.components.len() == 1;
        let plane = self.frame.components[scan.components.first()?.index].plane;
        let (cols, rows) = if single {
            (plane.width.div_ceil(8), plane.height.div_ceil(8))
        } else {
            (self.frame.mcu_columns, self.frame.mcu_rows)
        };
        let coding = if self.frame.progressive {
            Coding::Progressive
        } else {
            Coding::Sequential
        };
        let mut state = ScanState::new(self.data, &self.tables);
        for row in 0..rows {
            for col in 0..cols {
                state.start_mcu()?;
                for selector in &scan.components {
                    let component = &self.frame.components[selector.index];
                    let (horizontal, vertical) = if single {
                        (1, 1)
                    } else {
                        (component.plane.horizontal, component.plane.vertical)
                    };
                    let grid = &mut grids[selector.index];
                    for y in 0..vertical {
                        for x in 0..horizontal {
                            let offset = (row * vertical + y) * grid.stride + col * horizontal + x;
                            state.block(&mut grid.blocks[offset], selector, scan, coding)?;
                        }
                    }
                }
            }
        }
        if state.eob != 0 || state.bits.count > 7 {
            return None;
        }
        self.data = state.bits.data;
        Some(())
    }
    pub(crate) fn repack_baseline(
        &self,
        mut emit: impl FnMut(usize, bool, u8, u32, u32) -> Option<()>,
    ) -> Option<()> {
        if self.frame.progressive
            || self.tables.restart != 0
            || self.scan.components.len() != self.frame.components.len()
        {
            return None;
        }
        let mut bits = Entropy::new(self.data);
        for _ in 0..self.frame.mcu_rows * self.frame.mcu_columns {
            for selector in &self.scan.components {
                let plane = self.frame.components[selector.index].plane;
                let dc = self.tables.dc[selector.dc].as_ref()?;
                let ac = self.tables.ac[selector.ac].as_ref()?;
                for _ in 0..plane.horizontal * plane.vertical {
                    let size = dc.symbol(&mut bits)?;
                    if size > 11 {
                        return None;
                    }
                    let width = u32::from(size);
                    emit(selector.index, false, size, bits.take(width)?, width)?;
                    let mut left = 63_usize;
                    while left > 0 {
                        let symbol = ac.symbol(&mut bits)?;
                        let ac_width = u32::from(symbol & 15);
                        let value = bits.take(ac_width)?;
                        emit(selector.index, true, symbol, value, ac_width)?;
                        if symbol == 0 {
                            break;
                        }
                        left = left.checked_sub(usize::from(symbol >> 4_u32) + 1)?;
                    }
                }
            }
        }
        (bits.marker()? == 0xd9).then_some(())
    }
}

#[derive(Debug)]
struct Grid {
    blocks: Vec<Block>,
    levels: [u8; 64],
    stride: usize,
}

pub(crate) fn marker(data: &mut &[u8]) -> Option<u8> {
    let mut tail = data.strip_prefix(&[255])?;
    while let Some(rest) = tail.strip_prefix(&[255]) {
        tail = rest;
    }
    let (&code, rest) = tail.split_first()?;
    *data = rest;
    Some(code)
}

pub(crate) fn segment<'data>(data: &mut &'data [u8]) -> Option<&'data [u8]> {
    let (header, tail) = data.split_first_chunk::<2>()?;
    let length = usize::from(u16::from_be_bytes(*header)).checked_sub(2)?;
    let (body, rest) = tail.split_at_checked(length)?;
    *data = rest;
    Some(body)
}

const fn has_stuffed_byte(chunk: [u8; 4]) -> bool {
    let inverted = !u32::from_be_bytes(chunk);
    inverted.wrapping_sub(0x0101_0101) & !inverted & 0x8080_8080 != 0
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::jpeg_dct::inverse;
    use crate::jpeg_transcode::transcode;

    const FIXTURES: [Fixture; 7] = [
        Fixture {
            name: "gray baseline",
            jpeg: include_bytes!("../tests/fixtures/jpeg/gray_baseline.jpg"),
            luma: include_bytes!("../tests/fixtures/jpeg/gray_baseline.pgm"),
            sampling: (1, 1),
            components: 1,
        },
        Fixture {
            name: "gray progressive",
            jpeg: include_bytes!("../tests/fixtures/jpeg/gray_progressive.jpg"),
            luma: include_bytes!("../tests/fixtures/jpeg/gray_progressive.pgm"),
            sampling: (1, 1),
            components: 1,
        },
        Fixture {
            name: "gray restart",
            jpeg: include_bytes!("../tests/fixtures/jpeg/gray_restart.jpg"),
            luma: include_bytes!("../tests/fixtures/jpeg/gray_restart.pgm"),
            sampling: (1, 1),
            components: 1,
        },
        Fixture {
            name: "color 4:4:4",
            jpeg: include_bytes!("../tests/fixtures/jpeg/color_444.jpg"),
            luma: include_bytes!("../tests/fixtures/jpeg/color_444.pgm"),
            sampling: (1, 1),
            components: 3,
        },
        Fixture {
            name: "color 4:2:2",
            jpeg: include_bytes!("../tests/fixtures/jpeg/color_422.jpg"),
            luma: include_bytes!("../tests/fixtures/jpeg/color_422.pgm"),
            sampling: (2, 1),
            components: 3,
        },
        Fixture {
            name: "color 4:2:0",
            jpeg: include_bytes!("../tests/fixtures/jpeg/color_420.jpg"),
            luma: include_bytes!("../tests/fixtures/jpeg/color_420.pgm"),
            sampling: (2, 2),
            components: 3,
        },
        Fixture {
            name: "color 4:2:0 progressive restart",
            jpeg: include_bytes!("../tests/fixtures/jpeg/color_420_progressive_restart.jpg"),
            luma: include_bytes!("../tests/fixtures/jpeg/color_420_progressive_restart.pgm"),
            sampling: (2, 2),
            components: 3,
        },
    ];
    const HEIGHT: usize = 31;
    const WIDTH: usize = 45;

    type Edit = fn(&mut Vec<u8>);

    struct Fixture {
        components: usize,
        jpeg: &'static [u8],
        luma: &'static [u8],
        name: &'static str,
        sampling: (usize, usize),
    }

    fn decode_planes(bytes: &[u8]) -> Option<Vec<(Plane, Vec<u8>)>> {
        let decoder = Decoder::new(bytes, ColorTransform::YCbCr)?;
        let mut planes: Vec<(Plane, Vec<u8>)> = decoder
            .frame
            .planes()
            .map(|plane| (plane, vec![0; plane.width * plane.height]))
            .collect();
        let mut row = 0;
        decoder.decode(|event| {
            match event {
                RowEvent::Block {
                    block,
                    index,
                    quant,
                    x,
                    y,
                } => {
                    let (plane, samples) = planes.get_mut(index)?;
                    let pixels = inverse(block, quant)?;
                    for (dy, line) in pixels.as_chunks::<8>().0.iter().enumerate() {
                        for (dx, &value) in line.iter().enumerate() {
                            let (px, py) = (x * 8 + dx, (row * plane.vertical + y) * 8 + dy);
                            if px < plane.width && py < plane.height {
                                samples[py * plane.width + px] = value;
                            }
                        }
                    }
                }
                RowEvent::End(index) => row = index + 1,
            }
            Some(())
        })?;
        Some(planes)
    }

    fn psnr(left: &[u8], right: &[u8]) -> f64 {
        assert_eq!(left.len(), right.len());
        let squared: f64 = left
            .iter()
            .zip(right)
            .map(|(&a, &b)| {
                let delta = f64::from(a) - f64::from(b);
                delta * delta
            })
            .sum();
        if squared == 0.0_f64 {
            return f64::INFINITY;
        }
        (65_025.0_f64 * f64::from(u32::try_from(left.len()).unwrap()) / squared).log10() * 10.0_f64
    }

    fn with_segment(jpeg: &[u8], marker: u8, edit: impl Fn(&mut Vec<u8>)) -> Vec<u8> {
        let mut output = jpeg[..2].to_vec();
        let mut data = &jpeg[2..];
        loop {
            let code = super::marker(&mut data).unwrap();
            let body = segment(&mut data).unwrap();
            let mut changed = body.to_vec();
            if code == marker {
                edit(&mut changed);
            }
            output.extend_from_slice(&[255, code]);
            output.extend_from_slice(&u16::try_from(changed.len() + 2).unwrap().to_be_bytes());
            output.extend_from_slice(&changed);
            if code == 0xda {
                output.extend_from_slice(data);
                return output;
            }
        }
    }

    #[test]
    fn baseline_progressive_restart_and_subsampled_luma_match_libjpeg() {
        for fixture in &FIXTURES {
            let planes = decode_planes(fixture.jpeg).unwrap();
            assert_eq!(planes.len(), fixture.components, "{}", fixture.name);
            let (luma, samples) = &planes[0];
            assert_eq!((luma.width, luma.height), (WIDTH, HEIGHT));
            assert_eq!((luma.horizontal, luma.vertical), fixture.sampling);
            let reference = fixture.luma.strip_prefix(b"P5\n45 31\n255\n").unwrap();
            let score = psnr(samples, reference);
            assert!(score > 45.0_f64, "{}: {score:.2} dB", fixture.name);
            for (chroma, _) in &planes[1..] {
                assert_eq!(chroma.width, WIDTH.div_ceil(fixture.sampling.0));
                assert_eq!(chroma.height, HEIGHT.div_ceil(fixture.sampling.1));
                assert_eq!((chroma.horizontal, chroma.vertical), (1, 1));
            }
        }
    }

    #[test]
    fn every_truncation_is_rejected() {
        for fixture in &FIXTURES {
            for length in 0..fixture.jpeg.len() {
                assert!(
                    decode_planes(&fixture.jpeg[..length]).is_none(),
                    "{} truncated to {length}",
                    fixture.name
                );
            }
        }
    }

    #[test]
    fn absurd_dimensions_are_rejected_before_allocation() {
        let source = FIXTURES[1].jpeg;
        for (width, height) in [
            (0_u16, 31_u16),
            (45, 0),
            (u16::MAX, u16::MAX),
            (20_000, 5_001),
        ] {
            let patched = with_segment(source, 0xc2, |body| {
                body[1..3].copy_from_slice(&height.to_be_bytes());
                body[3..5].copy_from_slice(&width.to_be_bytes());
            });
            assert!(
                Decoder::new(&patched, ColorTransform::YCbCr).is_none(),
                "{width}x{height}"
            );
        }
        let patched = with_segment(source, 0xc2, |body| {
            body[1..5].copy_from_slice(&[0x27, 0x10, 0x27, 0x10]);
        });
        let decoder = Decoder::new(&patched, ColorTransform::YCbCr).unwrap();
        assert_eq!(
            (decoder.frame.width, decoder.frame.height),
            (10_000, 10_000)
        );
        assert!(decoder.decode(|_| Some(())).is_none());
    }

    #[test]
    fn invalid_tables_and_frames_are_rejected() {
        let baseline = FIXTURES[0].jpeg;
        let color = FIXTURES[5].jpeg;
        let cases: [(&[u8], u8, Edit); 9] = [
            (baseline, 0xdb, |body| body[5] = 0),
            (baseline, 0xdb, |body| body[0] = 0x10),
            (baseline, 0xdb, |body| body.truncate(40)),
            (baseline, 0xc4, |body| body[0] = 0x20),
            (baseline, 0xc4, |body| body[1..17].fill(255)),
            (baseline, 0xc4, |body| body.truncate(20)),
            (baseline, 0xc0, |body| body[0] = 12),
            (color, 0xc0, |body| body[7] = 0x31),
            (color, 0xc0, |body| body[10] = 0x22),
        ];
        for (index, (source, marker, edit)) in cases.into_iter().enumerate() {
            let patched = with_segment(source, marker, edit);
            assert!(decode_planes(&patched).is_none(), "case {index}");
        }
        let missing_table = with_segment(baseline, 0xda, |body| body[2] = 0x33);
        assert!(decode_planes(&missing_table).is_none());
        let wrong_component = with_segment(baseline, 0xda, |body| body[1] = 9);
        assert!(Decoder::new(&wrong_component, ColorTransform::YCbCr).is_none());
        let restart_removed = with_segment(FIXTURES[2].jpeg, 0xdd, |body| body[1] = 0);
        assert!(decode_planes(&restart_removed).is_none());
    }

    #[test]
    fn restart_markers_must_arrive_in_sequence() {
        let source = FIXTURES[2].jpeg;
        let at = source
            .windows(2)
            .position(|pair| pair == [255, 0xd1])
            .unwrap();
        let mut swapped = source.to_vec();
        swapped[at + 1] = 0xd3;
        assert!(decode_planes(&swapped).is_none());
    }

    #[test]
    fn single_byte_corruption_never_panics() {
        for fixture in &FIXTURES {
            let header = fixture.jpeg.len() - fixture.jpeg.len() / 2;
            for offset in (2..header).chain((header..fixture.jpeg.len()).step_by(3)) {
                let mut corrupted = fixture.jpeg.to_vec();
                corrupted[offset] = if offset % 2 == 0 {
                    0xff
                } else {
                    corrupted[offset] ^ 1
                };
                drop(decode_planes(&corrupted));
                corrupted.resize(corrupted.len().max(1024), 0);
                let Some(decoder) = Decoder::new(&corrupted, ColorTransform::YCbCr) else {
                    continue;
                };
                let input = (decoder.frame.width, decoder.frame.height);
                let output = match offset % 3 {
                    0 => input,
                    1 => (input.0.div_ceil(2), input.1.div_ceil(3)),
                    _ => (1, 1),
                };
                let components = decoder.frame.planes().count();
                drop(transcode(
                    &corrupted,
                    components,
                    input,
                    output,
                    Some(60),
                    ColorTransform::YCbCr,
                ));
            }
        }
    }
}
