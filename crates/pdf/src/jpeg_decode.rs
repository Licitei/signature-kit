#![expect(
    clippy::arithmetic_side_effects,
    clippy::indexing_slicing,
    clippy::integer_division,
    clippy::integer_division_remainder_used,
    reason = "JPEG geometry and table indices are bounded by the frame and scan parsers"
)]

const LOOKAHEAD: u32 = 10;
const LOOKUP_SIZE: usize = 1 << LOOKAHEAD;
const MAX_PROGRESSIVE_BLOCKS: usize = (48 << 20) / size_of::<Block>();
const MAX_SAMPLES: usize = 100_000_000;
const UNSENT: u8 = 255;

pub(crate) type Block = [i16; 64];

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
    fn parse(data: &[u8], progressive: bool) -> Option<Self> {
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
        if !matches!(count, 1 | 3)
            || width == 0
            || height == 0
            || width * height > MAX_SAMPLES
            || entries.len() != usize::from(*count) * 3
        {
            return None;
        }
        let mut components = Vec::with_capacity(usize::from(*count));
        for (index, &[id, sampling, table]) in entries.as_chunks::<3>().0.iter().enumerate() {
            let horizontal = usize::from(sampling >> 4_i32);
            let vertical = usize::from(sampling & 15);
            if horizontal == 0
                || vertical == 0
                || horizontal > 2
                || vertical > 2
                || table > 3
                || (index > 0 && sampling != 0x11)
                || (*count == 1 && sampling != 0x11)
                || components
                    .iter()
                    .any(|previous: &Component| previous.id == id)
            {
                return None;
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
        let luma = components.first()?.plane;
        for component in components.iter_mut().skip(1) {
            component.plane.width = width.div_ceil(luma.horizontal);
            component.plane.height = height.div_ceil(luma.vertical);
        }
        Some(Self {
            components,
            height,
            width,
            mcu_columns: width.div_ceil(luma.horizontal * 8),
            mcu_rows: height.div_ceil(luma.vertical * 8),
            progressive,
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
    icc: Vec<&'data [u8]>,
    jfif: bool,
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
            0xe1 if data.starts_with(b"Exif\0\0") => return None,
            0xe0..=0xef | 0xfe => (),
            _ => return None,
        }
        Some(())
    }
}

#[derive(Debug)]
struct ScanState<'data, 'tables> {
    bits: Entropy<'data>,
    dc: [i16; 3],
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
        progressive: bool,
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
                    if progressive {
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
        progressive: bool,
    ) -> Option<()> {
        if scan.first == 0 {
            self.dc(block, selector, scan)?;
        }
        let first = scan.first.max(1);
        if scan.last >= first {
            let band = block.get_mut(first..=scan.last)?;
            let huffman = self.tables.ac[selector.ac].as_ref()?;
            if scan.high == 0 {
                self.ac_first(band, huffman, scan.low, progressive)?;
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
            dc: [0; 3],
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
                self.dc = [0; 3];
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
    fn coefficient_grids(&self) -> Option<Vec<Grid>> {
        let blocks: usize = self
            .frame
            .planes()
            .map(|plane| {
                self.frame.mcu_rows * self.frame.mcu_columns * plane.horizontal * plane.vertical
            })
            .sum();
        if blocks > MAX_PROGRESSIVE_BLOCKS {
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
                                state.block(&mut block, selector, &self.scan, false)?;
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
        if !self.compatible_color() || grids.iter().any(|grid| grid.levels[0] == UNSENT) {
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

    pub(crate) fn icc(&self) -> &[&'data [u8]] {
        &self.tables.icc
    }

    pub(crate) fn luma_quant(&self) -> Option<&[u8; 64]> {
        self.tables.quant[self.frame.components.first()?.quant].as_ref()
    }

    pub(crate) fn new(bytes: &'data [u8], color_transform: bool) -> Option<Self> {
        let mut data = bytes.strip_prefix(&[255, 216])?;
        let mut frame = None;
        let mut tables = Tables::default();
        loop {
            let code = marker(&mut data)?;
            let body = segment(&mut data)?;
            match code {
                0xc0..=0xc2 if frame.is_none() => frame = Some(Frame::parse(body, code == 0xc2)?),
                0xda => {
                    let image = frame?;
                    let scan = Scan::parse(body, &image)?;
                    let decoder = Self {
                        frame: image,
                        data,
                        scan,
                        tables,
                    };
                    return (decoder.compatible_color()
                        && (color_transform || decoder.frame.components.len() == 1))
                        .then_some(decoder);
                }
                _ => tables.segment(code, body)?,
            }
        }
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
                            state.block(
                                &mut grid.blocks[offset],
                                selector,
                                scan,
                                self.frame.progressive,
                            )?;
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

fn marker(data: &mut &[u8]) -> Option<u8> {
    let mut tail = data.strip_prefix(&[255])?;
    while let Some(rest) = tail.strip_prefix(&[255]) {
        tail = rest;
    }
    let (&code, rest) = tail.split_first()?;
    *data = rest;
    Some(code)
}

fn segment<'data>(data: &mut &'data [u8]) -> Option<&'data [u8]> {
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
