use alloc::collections::{BTreeMap, BTreeSet};

use crate::cff::{Index, dict_values, parse_dict, read_fd_select};
use crate::cff_subset::{index, integer, offset, operand, private, raw_entries};
use crate::cmap::{for_each, read_cmap_directory};
use crate::sfnt::tables;
use crate::subset::{LocaFormat, encode_sfnt, loca_offset, visit_components};
use crate::{read_u16, read_u32};

const CHARSET: u16 = 15;
const ENCODING: u16 = 16;
const CHARSTRINGS: u16 = 17;
const PRIVATE: u16 = 18;
const ROS: u16 = 0x0C1E;
const FD_ARRAY: u16 = 0x0C24;
const FD_SELECT: u16 = 0x0C25;
const STANDARD_STRINGS: usize = 391;
const STANDARD_POST_NAMES: u16 = 258;
const STRING_OPERATORS: [u16; 9] = [0, 1, 2, 3, 4, 0x0C00, 0x0C15, 0x0C16, ROS];
const PAINTED_TABLES: [&[u8; 4]; 8] = [
    b"CBDT", b"COLR", b"EBDT", b"SVG ", b"bdat", b"gvar", b"sbix", b"CFF2",
];
const VERBATIM_TABLES: [&[u8; 4]; 8] = [
    b"cvt ", b"fpgm", b"gasp", b"head", b"hhea", b"maxp", b"name", b"prep",
];

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
#[non_exhaustive]
pub enum Selection {
    Glyphs,
    Names,
}

#[derive(Debug)]
#[non_exhaustive]
pub struct CffNames<'font> {
    pub charset: &'font [u16],
    pub encoding: Option<&'font [u16]>,
}

struct CffParts<'font> {
    charset: Vec<u16>,
    encoding: Option<Vec<(u8, u16)>>,
    programs: Vec<&'font [u8]>,
    raw_top: &'font [u8],
    top: Vec<(u16, Vec<f64>)>,
}

impl<'font> CffNames<'font> {
    #[inline]
    #[must_use]
    pub const fn new(charset: &'font [u16], encoding: Option<&'font [u16]>) -> Self {
        Self { charset, encoding }
    }
}

impl CffParts<'_> {
    fn place(&self, bytes: &[u8], base: usize) -> Option<(Vec<u8>, Vec<u8>)> {
        let mut data = vec![0_u8];
        let mut moved: Vec<(u16, Vec<usize>)> = vec![(CHARSET, vec![base])];
        for name in self.charset.iter().skip(1) {
            data.extend_from_slice(&name.to_be_bytes());
        }
        let at = |placed: &[u8]| base.checked_add(placed.len());
        if let Some(codes) = &self.encoding {
            moved.push((ENCODING, vec![at(&data)?]));
            data.extend_from_slice(&[0x80, 0, u8::try_from(codes.len()).ok()?]);
            for (code, name) in codes {
                data.push(*code);
                data.extend_from_slice(&name.to_be_bytes());
            }
        }
        moved.push((CHARSTRINGS, vec![at(&data)?]));
        data.extend_from_slice(&index(&self.programs)?);
        let mut move_private = |raw: &[u8], fields: &[(u16, Vec<f64>)]| {
            let Some(section) = private(bytes, fields) else {
                return patched(raw, &[]);
            };
            let place = vec![section.size, at(&data)?];
            data.extend_from_slice(section.bytes);
            patched(raw, &[(PRIVATE, place)])
        };
        if let Some(position) = offset(&self.top, FD_ARRAY) {
            let dicts = Index::parse(bytes, position)?;
            let fields = (0..dicts.count())
                .map(|slot| {
                    let raw = dicts.get(bytes, slot)?;
                    move_private(raw, &parse_dict(raw))
                })
                .collect::<Option<Vec<_>>>()?;
            moved.push((FD_ARRAY, vec![at(&data)?]));
            data.extend_from_slice(&index(
                &fields.iter().map(Vec::as_slice).collect::<Vec<_>>(),
            )?);
            let select = offset(&self.top, FD_SELECT)?;
            moved.push((FD_SELECT, vec![at(&data)?]));
            data.push(0);
            data.extend_from_slice(&read_fd_select(bytes, select, self.programs.len())?);
            return Some((patched(self.raw_top, &moved)?, data));
        }
        let with_private = move_private(self.raw_top, &self.top)?;
        Some((patched(&with_private, &moved)?, data))
    }
}

#[inline]
#[must_use]
pub fn retain(
    bytes: &[u8],
    glyphs: &BTreeSet<u16>,
    selection: Selection,
    names: Option<&CffNames<'_>>,
) -> Option<Vec<u8>> {
    if bytes.first() == Some(&1) && bytes.get(1) == Some(&0) {
        return retain_cff(bytes, glyphs, names?);
    }
    let entries: Vec<([u8; 4], usize, usize)> = tables(bytes)?.collect();
    let table = |tag: &[u8; 4]| {
        let &(_, start, end) = entries.iter().find(|entry| &entry.0 == tag)?;
        bytes.get(start..end)
    };
    if PAINTED_TABLES.iter().any(|tag| table(tag).is_some()) {
        return None;
    }
    let mut kept = glyphs.clone();
    let _: bool = kept.insert(0);
    let count = read_u16(table(b"maxp")?, 4)?;
    let mut output: BTreeMap<[u8; 4], Vec<u8>> = BTreeMap::new();
    for tag in VERBATIM_TABLES {
        if let Some(data) = table(tag) {
            drop(output.insert(*tag, data.to_vec()));
        }
    }
    let version = if let Some(cff) = table(b"CFF ") {
        drop(output.insert(*b"CFF ", retain_cff(cff, &kept, names?)?));
        0x4F54_544F_u32
    } else {
        let (glyf, loca) = retain_glyf(
            table(b"glyf")?,
            table(b"loca")?,
            table(b"head")?,
            count,
            &mut kept,
        )?;
        drop(output.insert(*b"glyf", glyf));
        drop(output.insert(*b"loca", loca));
        0x0001_0000_u32
    };
    let head = output.get_mut(b"head")?;
    head.get_mut(8..12)?.fill(0);
    if version == 0x0001_0000 {
        head.get_mut(50..52)?.copy_from_slice(&1_u16.to_be_bytes());
    }
    if let Some(metrics) = table(b"hmtx") {
        let long = read_u16(table(b"hhea")?, 34)?;
        drop(output.insert(*b"hmtx", retain_metrics(metrics, long, count, &kept)?));
    }
    if let Some(source) = table(b"OS/2") {
        let mut summary = source.to_vec();
        if let Some(limits) = summary.get_mut(64..68) {
            limits.fill(0);
        }
        drop(output.insert(*b"OS/2", summary));
    }
    if let Some(post) = table(b"post") {
        drop(output.insert(*b"post", retain_post(post, count, &kept, selection)?));
    }
    if selection == Selection::Names
        && let Some(&(_, start, end)) = entries.iter().find(|entry| &entry.0 == b"cmap")
    {
        drop(output.insert(*b"cmap", retain_cmap(bytes, start, end, &kept)?));
    }
    encode_sfnt(&output, version)
}

fn patched(raw: &[u8], moved: &[(u16, Vec<usize>)]) -> Option<Vec<u8>> {
    let mut dict: Vec<u8> = raw_entries(raw)?
        .into_iter()
        .filter(|(operator, _)| moved.iter().all(|(known, _)| known != operator))
        .flat_map(|(_, entry)| entry)
        .copied()
        .collect();
    for (operator, values) in moved {
        for value in values {
            integer(&mut dict, *value)?;
        }
        let [high, low] = operator.to_be_bytes();
        if high != 0 {
            dict.push(high);
        }
        dict.push(low);
    }
    Some(dict)
}

fn retain_cff(bytes: &[u8], kept: &BTreeSet<u16>, names: &CffNames<'_>) -> Option<Vec<u8>> {
    let head = bytes.get(..usize::from(*bytes.get(2)?))?;
    let families = Index::parse(bytes, head.len())?;
    let tops = Index::parse(bytes, families.end())?;
    let strings = Index::parse(bytes, tops.end())?;
    let globals = Index::parse(bytes, strings.end())?;
    let raw_top = tops.get(bytes, 0)?;
    let top = parse_dict(raw_top);
    let glyphs = Index::parse(bytes, offset(&top, CHARSTRINGS)?)?;
    let is_kept = |position: usize| {
        position == 0 || u16::try_from(position).is_ok_and(|glyph| kept.contains(&glyph))
    };
    let programs = (0..glyphs.count())
        .map(|position| {
            if is_kept(position) {
                glyphs.get(bytes, position)
            } else {
                Some(&[14_u8][..])
            }
        })
        .collect::<Option<Vec<_>>>()?;
    let charset: Vec<u16> = (0..glyphs.count())
        .map(|position| {
            let name = names.charset.get(position).copied().unwrap_or(0);
            if is_kept(position) { name } else { 0 }
        })
        .collect();
    let mut used: BTreeSet<u16> = BTreeSet::new();
    for operator in STRING_OPERATORS {
        for value in dict_values(&top, operator).unwrap_or_default() {
            used.extend(operand(*value).and_then(|name| u16::try_from(name).ok()));
        }
    }
    if dict_values(&top, ROS).is_none() {
        used.extend(&charset);
    }
    let texts = (0..strings.count())
        .map(|position| {
            let name = position.checked_add(STANDARD_STRINGS)?;
            if u16::try_from(name).is_ok_and(|own| used.contains(&own)) {
                strings.get(bytes, position)
            } else {
                Some(&[][..])
            }
        })
        .collect::<Option<Vec<_>>>()?;
    let encoding = names.encoding.map(|table| {
        (0..=u8::MAX)
            .zip(table.iter().copied())
            .filter(|(_, name)| *name != 0 && charset.contains(name))
            .collect()
    });
    let parts = CffParts {
        charset,
        encoding,
        programs,
        raw_top,
        top,
    };
    let mut front = bytes.get(..families.end())?.to_vec();
    let mut rest = index(&texts)?;
    rest.extend_from_slice(bytes.get(strings.end()..globals.end())?);
    let (draft, _) = parts.place(bytes, 0)?;
    let base = front
        .len()
        .checked_add(index(&[&draft])?.len())?
        .checked_add(rest.len())?;
    let (dict, data) = parts.place(bytes, base)?;
    front.extend_from_slice(&index(&[&dict])?);
    front.extend_from_slice(&rest);
    front.extend_from_slice(&data);
    Some(front)
}

fn retain_cmap(bytes: &[u8], start: usize, end: usize, kept: &BTreeSet<u16>) -> Option<Vec<u8>> {
    let subtables = read_cmap_directory(bytes, start, end);
    let mut header = Vec::new();
    let mut body: Vec<u8> = Vec::new();
    header.extend_from_slice(&0_u16.to_be_bytes());
    header.extend_from_slice(&u16::try_from(subtables.len()).ok()?.to_be_bytes());
    let base = subtables.len().checked_mul(8)?.checked_add(4)?;
    for subtable in subtables {
        let mut codes: BTreeMap<u32, u16> = BTreeMap::new();
        for_each(bytes, subtable, &mut |code, glyph| {
            if kept.contains(&glyph) {
                let _: &mut u16 = codes.entry(code).or_insert(glyph);
            }
        });
        for word in [subtable.platform, subtable.encoding] {
            header.extend_from_slice(&word.to_be_bytes());
        }
        let position = u32::try_from(base.checked_add(body.len())?).ok()?;
        header.extend_from_slice(&position.to_be_bytes());
        body.extend_from_slice(&match subtable.format {
            4 => segments(&codes)?,
            12 => groups(&codes)?,
            _ => trimmed(&codes)?,
        });
    }
    header.extend_from_slice(&body);
    Some(header)
}

fn segments(codes: &BTreeMap<u32, u16>) -> Option<Vec<u8>> {
    let mut runs: Vec<(u16, u16, u16)> = Vec::new();
    for (code, glyph) in codes {
        let Ok(at) = u16::try_from(*code) else {
            continue;
        };
        if at == u16::MAX {
            continue;
        }
        let delta = glyph.wrapping_sub(at);
        match runs.last_mut() {
            Some((_, last, shift)) if *shift == delta && last.checked_add(1) == Some(at) => {
                *last = at;
            }
            _ => runs.push((at, at, delta)),
        }
    }
    runs.push((u16::MAX, u16::MAX, 1));
    let count = u16::try_from(runs.len()).ok()?;
    let floor = 1_u16.checked_shl(count.ilog2())?;
    let doubled = count.checked_mul(2)?;
    let search = floor.checked_mul(2)?;
    let mut words = vec![
        4,
        count.checked_mul(8)?.checked_add(16)?,
        0,
        doubled,
        search,
        u16::try_from(floor.ilog2()).ok()?,
        doubled.checked_sub(search)?,
    ];
    words.extend(runs.iter().map(|run| run.1));
    words.push(0);
    words.extend(runs.iter().map(|run| run.0));
    words.extend(runs.iter().map(|run| run.2));
    words.extend(runs.iter().map(|_| 0));
    Some(words.into_iter().flat_map(u16::to_be_bytes).collect())
}

fn groups(codes: &BTreeMap<u32, u16>) -> Option<Vec<u8>> {
    let count = u32::try_from(codes.len()).ok()?;
    let mut table = vec![0_u8, 12, 0, 0];
    for word in [count.checked_mul(12)?.checked_add(16)?, 0, count] {
        table.extend_from_slice(&word.to_be_bytes());
    }
    for (code, glyph) in codes {
        for word in [*code, *code, u32::from(*glyph)] {
            table.extend_from_slice(&word.to_be_bytes());
        }
    }
    Some(table)
}

fn trimmed(codes: &BTreeMap<u32, u16>) -> Option<Vec<u8>> {
    let first = codes.keys().next().copied().unwrap_or(0);
    let last = codes.keys().next_back().copied().unwrap_or(0);
    let count = u16::try_from(last.checked_sub(first)?.checked_add(1)?).ok()?;
    let mut words = vec![
        6,
        count.checked_mul(2)?.checked_add(10)?,
        0,
        u16::try_from(first).ok()?,
        count,
    ];
    words.extend((first..=last).map(|code| codes.get(&code).copied().unwrap_or(0)));
    Some(words.into_iter().flat_map(u16::to_be_bytes).collect())
}

fn retain_glyf(
    glyf: &[u8],
    loca: &[u8],
    head: &[u8],
    count: u16,
    kept: &mut BTreeSet<u16>,
) -> Option<(Vec<u8>, Vec<u8>)> {
    let format = LocaFormat::of(head)?;
    let glyph_data = |glyph: u16| {
        let at = usize::from(glyph);
        let start = loca_offset(loca, format, at)?;
        let end = loca_offset(loca, format, at.checked_add(1)?)?;
        glyf.get(start..end.max(start))
    };
    let mut pending: Vec<u16> = kept.iter().copied().collect();
    while let Some(glyph) = pending.pop() {
        visit_components(glyph_data(glyph).unwrap_or_default(), &mut |component| {
            if kept.insert(component) {
                pending.push(component);
            }
        })?;
    }
    let mut outlines = Vec::new();
    let mut places = Vec::new();
    for glyph in 0..=count {
        places.extend_from_slice(&u32::try_from(outlines.len()).ok()?.to_be_bytes());
        if glyph < count && kept.contains(&glyph) {
            outlines.extend_from_slice(glyph_data(glyph).unwrap_or_default());
            outlines.resize(outlines.len().checked_next_multiple_of(4)?, 0);
        }
    }
    Some((outlines, places))
}

fn retain_metrics(metrics: &[u8], long: u16, count: u16, kept: &BTreeSet<u16>) -> Option<Vec<u8>> {
    let mut output = metrics.to_vec();
    let last = long.checked_sub(1)?;
    let shares_last = kept.range(last..).next().is_some();
    for glyph in (0..count).filter(|glyph| !kept.contains(glyph)) {
        let at = usize::from(glyph);
        let range = if glyph < long {
            if glyph == last && shares_last {
                continue;
            }
            at.checked_mul(4)?..at.checked_mul(4)?.checked_add(4)?
        } else {
            let start = usize::from(long).checked_add(at)?.checked_mul(2)?;
            start..start.checked_add(2)?
        };
        if let Some(entry) = output.get_mut(range) {
            entry.fill(0);
        }
    }
    Some(output)
}

fn retain_post(
    post: &[u8],
    count: u16,
    kept: &BTreeSet<u16>,
    selection: Selection,
) -> Option<Vec<u8>> {
    let mut output = post.get(..32)?.to_vec();
    if selection == Selection::Glyphs || read_u32(post, 0)? != 0x0002_0000 {
        if read_u32(post, 0)? != 0x0001_0000 {
            output
                .get_mut(..4)?
                .copy_from_slice(&0x0003_0000_u32.to_be_bytes());
        }
        return Some(output);
    }
    let listed = read_u16(post, 32)?;
    let mut names: Vec<&[u8]> = Vec::new();
    let mut position = usize::from(listed).checked_mul(2)?.checked_add(34)?;
    while let Some(length) = post.get(position) {
        let end = position.checked_add(usize::from(*length))?.checked_add(1)?;
        names.push(post.get(position..end)?);
        position = end;
    }
    let mut texts: Vec<u8> = Vec::new();
    let mut next = STANDARD_POST_NAMES;
    output.extend_from_slice(&count.to_be_bytes());
    for glyph in 0..count {
        let known = usize::from(glyph)
            .checked_mul(2)
            .and_then(|at| read_u16(post, at.checked_add(34)?))
            .filter(|_| glyph < listed && kept.contains(&glyph))
            .unwrap_or(0);
        let custom = known
            .checked_sub(STANDARD_POST_NAMES)
            .and_then(|slot| names.get(usize::from(slot)));
        let slot = if let Some(name) = custom {
            texts.extend_from_slice(name);
            let own = next;
            next = next.checked_add(1)?;
            own
        } else if known < STANDARD_POST_NAMES {
            known
        } else {
            0
        };
        output.extend_from_slice(&slot.to_be_bytes());
    }
    output.extend_from_slice(&texts);
    Some(output)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::sfnt::Face;

    fn plex() -> &'static [u8] {
        include_bytes!("../../../packages/engine/assets/fonts/IBMPlexSans-Regular.ttf")
    }

    fn glyph_len(bytes: &[u8], glyph: u16) -> Option<usize> {
        let face = Face::parse(bytes)?;
        let format = LocaFormat::of(face.table(*b"head")?)?;
        let loca = face.table(*b"loca")?;
        let at = usize::from(glyph);
        loca_offset(loca, format, at.checked_add(1)?)?.checked_sub(loca_offset(loca, format, at)?)
    }

    fn part_of(bytes: &[u8], glyph: u16) -> Option<u16> {
        let face = Face::parse(bytes)?;
        let format = LocaFormat::of(face.table(*b"head")?)?;
        let loca = face.table(*b"loca")?;
        let start = loca_offset(loca, format, usize::from(glyph))?;
        let mut found = None;
        visit_components(face.table(*b"glyf")?.get(start..)?, &mut |part| {
            found = Some(part);
        })?;
        found
    }

    #[test]
    fn keeps_only_the_selected_glyphs_and_their_parts() {
        let source = Face::parse(plex()).unwrap();
        let (character, kept, part) = "\u{e1}\u{e9}\u{f1}\u{e7}\u{fb01}"
            .chars()
            .find_map(|character| {
                let glyph = source.glyph(character)?;
                Some((character, glyph, part_of(plex(), glyph)?))
            })
            .expect("a composite glyph");
        let gone = source.glyph('Q').unwrap();
        let output = retain(plex(), &BTreeSet::from([kept]), Selection::Names, None).unwrap();
        let face = Face::parse(&output).unwrap();
        assert_eq!(face.glyph(character), Some(kept));
        assert_eq!(face.glyph('Q'), None);
        assert_eq!(
            face.width(kept).map(f64::to_bits),
            source.width(kept).map(f64::to_bits)
        );
        assert_eq!(face.width(gone).map(f64::to_bits), Some(0));
        assert_eq!(glyph_len(&output, gone), Some(0));
        assert!(glyph_len(&output, part).unwrap() > 0);
    }

    #[test]
    fn composite_fonts_lose_their_character_map() {
        let source = Face::parse(plex()).unwrap();
        let kept = source.glyph('A').unwrap();
        let output = retain(plex(), &BTreeSet::from([kept]), Selection::Glyphs, None).unwrap();
        assert!(tables(&output).unwrap().all(|entry| &entry.0 != b"cmap"));
        assert_eq!(
            retain(b"\x80\x01", &BTreeSet::new(), Selection::Glyphs, None),
            None
        );
    }
}
