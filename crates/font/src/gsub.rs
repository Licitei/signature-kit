use crate::gpos::{coverage, relative};
use crate::{read_u16, read_u32};

type Feature = ([u8; 4], Vec<(u16, usize)>);

#[derive(Debug, Default)]
pub struct Substitutions {
    features: Vec<Feature>,
}

impl Substitutions {
    pub(crate) fn has_feature(&self, bytes: &[u8], tag: [u8; 4]) -> bool {
        self.lookups(tag).any(|base| {
            subtables(bytes, *base)
                .is_some_and(|tables| tables.iter().any(|(kind, _)| matches!(kind, 1 | 4)))
        })
    }

    pub(crate) fn ligature(
        &self,
        bytes: &[u8],
        tag: [u8; 4],
        glyphs: &[u16],
    ) -> Option<(u16, usize)> {
        let first = *glyphs.first()?;
        for base in self.lookups(tag) {
            for (kind, table) in subtables(bytes, *base)? {
                if kind != 4 {
                    continue;
                }
                if let Some(found) = ligature_subtable(table, first, glyphs) {
                    return Some(found);
                }
            }
        }
        None
    }

    fn lookups(&self, tag: [u8; 4]) -> impl Iterator<Item = &usize> + '_ {
        self.features
            .iter()
            .find(|entry| entry.0 == tag)
            .map_or(&[][..], |entry| entry.1.as_slice())
            .iter()
            .map(|entry| &entry.1)
    }

    pub(crate) fn parse(bytes: &[u8]) -> Option<Self> {
        if read_u16(bytes, 0)? != 1 {
            return None;
        }
        let feature_at = relative(bytes, 0, 6)?;
        let lookup_at = relative(bytes, 0, 8)?;
        let lookup_count = read_u16(bytes, lookup_at)?;
        let mut features: Vec<Feature> = Vec::new();
        for index in 0..usize::from(read_u16(bytes, feature_at)?).min(512) {
            let slot = feature_at
                .checked_add(2)?
                .checked_add(index.checked_mul(6)?)?;
            let tag = bytes.get(slot..slot.checked_add(4)?)?.first_chunk::<4>()?;
            let feature = relative(bytes, feature_at, slot.checked_add(4)?)?;
            let position = if let Some(position) = features.iter().position(|entry| entry.0 == *tag)
            {
                position
            } else {
                features.push((*tag, Vec::new()));
                features.len().checked_sub(1)?
            };
            let mut ids = Vec::new();
            for entry in 0..usize::from(read_u16(bytes, feature.checked_add(2)?)?).min(128) {
                let lookup = read_u16(
                    bytes,
                    feature.checked_add(4)?.checked_add(entry.checked_mul(2)?)?,
                )?;
                if lookup < lookup_count {
                    ids.push(lookup);
                }
            }
            let list = &mut features.get_mut(position)?.1;
            for id in ids {
                let offset = relative(
                    bytes,
                    lookup_at,
                    lookup_at
                        .checked_add(2)?
                        .checked_add(usize::from(id).checked_mul(2)?)?,
                )?;
                let insert_at = list.partition_point(|&(existing, _)| existing < id);
                if list.get(insert_at).map(|&(existing, _)| existing) != Some(id) {
                    list.insert(insert_at, (id, offset));
                }
            }
        }
        Some(Self { features })
    }

    pub(crate) fn single(&self, bytes: &[u8], tag: [u8; 4], glyph: u16) -> Option<u16> {
        let mut current = glyph;
        for base in self.lookups(tag) {
            for (kind, table) in subtables(bytes, *base)? {
                if kind != 1 {
                    continue;
                }
                if let Some(next) = single_subtable(table, current) {
                    current = next;
                    break;
                }
            }
        }
        (current != glyph).then_some(current)
    }

    pub(crate) fn starts_ligature(&self, bytes: &[u8], tag: [u8; 4], glyph: u16) -> bool {
        self.lookups(tag).any(|base| {
            subtables(bytes, *base).is_some_and(|tables| {
                tables.iter().any(|(kind, table)| {
                    *kind == 4
                        && relative(table, 0, 2)
                            .and_then(|at| table.get(at..))
                            .and_then(|cover| coverage(cover, glyph))
                            .is_some()
                })
            })
        })
    }
}

fn subtables(bytes: &[u8], base: usize) -> Option<Vec<(u16, &[u8])>> {
    let lookup = bytes.get(base..)?;
    let kind = read_u16(lookup, 0)?;
    let mut tables = Vec::new();
    for index in 0..usize::from(read_u16(lookup, 4)?).min(128) {
        let at = relative(lookup, 0, 6_usize.checked_add(index.checked_mul(2)?)?)?;
        let sub = lookup.get(at..)?;
        if kind == 7 {
            if read_u16(sub, 0)? != 1 {
                continue;
            }
            let inner = read_u16(sub, 2)?;
            let offset = usize::try_from(read_u32(sub, 4)?).ok()?;
            tables.push((inner, sub.get(offset..)?));
        } else {
            tables.push((kind, sub));
        }
    }
    Some(tables)
}

fn single_subtable(table: &[u8], glyph: u16) -> Option<u16> {
    let cover = table.get(relative(table, 0, 2)?..)?;
    let index = coverage(cover, glyph)?;
    match read_u16(table, 0)? {
        1 => {
            let delta = read_u16(table, 4)?;
            Some(glyph.wrapping_add(delta))
        }
        2 => {
            if index >= usize::from(read_u16(table, 4)?) {
                return None;
            }
            read_u16(table, 6_usize.checked_add(index.checked_mul(2)?)?)
        }
        _ => None,
    }
}

fn ligature_subtable(table: &[u8], first: u16, glyphs: &[u16]) -> Option<(u16, usize)> {
    if read_u16(table, 0)? != 1 {
        return None;
    }
    let cover = table.get(relative(table, 0, 2)?..)?;
    let index = coverage(cover, first)?;
    if index >= usize::from(read_u16(table, 4)?) {
        return None;
    }
    let set = table.get(relative(table, 0, 6_usize.checked_add(index.checked_mul(2)?)?)?..)?;
    for entry in 0..usize::from(read_u16(set, 0)?).min(256) {
        let ligature = set.get(relative(set, 0, 2_usize.checked_add(entry.checked_mul(2)?)?)?..)?;
        let glyph = read_u16(ligature, 0)?;
        let count = usize::from(read_u16(ligature, 2)?);
        if count < 2 || count > glyphs.len() {
            continue;
        }
        let matches = (1..count).all(|component| {
            let expected = component
                .checked_sub(1)
                .and_then(|slot| slot.checked_mul(2))
                .and_then(|slot| slot.checked_add(4))
                .and_then(|slot| read_u16(ligature, slot));
            expected.is_some() && expected == glyphs.get(component).copied()
        });
        if matches {
            return Some((glyph, count));
        }
    }
    None
}

#[cfg(test)]
mod tests {
    use crate::sfnt::Face;

    const SERIF: &[u8] =
        include_bytes!("../../../packages/engine/assets/fonts/IBMPlexSerif-Regular.ttf");
    const SANS: &[u8] =
        include_bytes!("../../../packages/engine/assets/fonts/IBMPlexSans-Regular.ttf");
    const GEIST: &[u8] = include_bytes!("../../../packages/engine/assets/fonts/Geist-Regular.ttf");
    const ITALIC: &[u8] =
        include_bytes!("../../../packages/engine/assets/fonts/IBMPlexSans-Italic.otf");

    fn glyphs(face: &Face<'_>, text: &str) -> Option<Vec<u16>> {
        text.chars()
            .map(|character| face.glyph(character))
            .collect()
    }

    #[test]
    fn plex_serif_forms_fi_and_fl_ligatures() {
        let check = || {
            let face = Face::parse(SERIF)?;
            let face_gsub = face.substitutions();
            let fi = face.ligature(&face_gsub, *b"liga", &glyphs(&face, "fit")?)?;
            let fl = face.ligature(&face_gsub, *b"liga", &glyphs(&face, "fl")?)?;
            let none = face.ligature(&face_gsub, *b"liga", &glyphs(&face, "fa")?);
            Some((
                fi.1,
                fl.1,
                fi.0 != fl.0,
                none,
                face.has_feature(&face_gsub, *b"liga"),
            ))
        };
        assert_eq!(check(), Some((2, 2, true, None, true)));
    }

    #[test]
    fn only_ligature_heads_start_a_ligature() {
        let check = || {
            let face = Face::parse(SERIF)?;
            let face_gsub = face.substitutions();
            let f = face.glyph('f')?;
            let a = face.glyph('a')?;
            Some((
                face.starts_ligature(&face_gsub, *b"liga", f),
                face.starts_ligature(&face_gsub, *b"liga", a),
                face.starts_ligature(&face_gsub, *b"smcp", f),
            ))
        };
        assert_eq!(check(), Some((true, false, false)));
    }

    #[test]
    fn plex_sans_has_fi_but_no_small_caps_or_tabular_feature() {
        let check = || {
            let face = Face::parse(SANS)?;
            let face_gsub = face.substitutions();
            let fi = face.ligature(&face_gsub, *b"liga", &glyphs(&face, "fi")?)?;
            let fl = face.ligature(&face_gsub, *b"liga", &glyphs(&face, "fl")?);
            Some((
                fi.1,
                fl,
                face.has_feature(&face_gsub, *b"smcp"),
                face.has_feature(&face_gsub, *b"c2sc"),
                face.has_feature(&face_gsub, *b"onum"),
            ))
        };
        assert_eq!(check(), Some((2, None, false, false, true)));
    }

    #[test]
    fn single_substitutions_swap_figures_and_round_trip() {
        let check = || {
            let plex = Face::parse(SANS)?;
            let plex_gsub = plex.substitutions();
            let zero = plex.glyph('0')?;
            let oldstyle = plex.single(&plex_gsub, *b"onum", zero)?;
            let lining = plex.single(&plex_gsub, *b"lnum", oldstyle)?;
            let geist = Face::parse(GEIST)?;
            let geist_gsub = geist.substitutions();
            let one = geist.glyph('1')?;
            let tabular = geist.single(&geist_gsub, *b"tnum", one)?;
            let proportional = geist.single(&geist_gsub, *b"pnum", tabular)?;
            Some((
                oldstyle != zero,
                lining == zero,
                plex.single(&plex_gsub, *b"onum", plex.glyph('a')?),
                tabular != one,
                proportional == one,
                geist.width(tabular)? > 0.0_f64,
            ))
        };
        assert_eq!(check(), Some((true, true, None, true, true, true)));
    }

    #[test]
    fn geist_prefers_the_first_listed_ligature() {
        let check = || {
            let face = Face::parse(GEIST)?;
            let face_gsub = face.substitutions();
            let ff = face.ligature(&face_gsub, *b"liga", &glyphs(&face, "ffi")?)?;
            let tt = face.ligature(&face_gsub, *b"liga", &glyphs(&face, "tt")?)?;
            let arrow = face.ligature(&face_gsub, *b"liga", &glyphs(&face, "->")?)?;
            Some((ff.1, tt.1, arrow.1))
        };
        assert_eq!(check(), Some((2, 2, 2)));
    }

    #[test]
    fn cff_italic_exposes_its_ligatures() {
        let check = || {
            let face = Face::parse(ITALIC)?;
            let face_gsub = face.substitutions();
            Some(
                face.ligature(&face_gsub, *b"liga", &glyphs(&face, "fi")?)?
                    .1,
            )
        };
        assert_eq!(check(), Some(2));
    }
}
