use crate::display::{PathData, VERB_CLOSE, VERB_CUBIC, VERB_LINE, VERB_MOVE, VERB_QUAD};
use crate::glyph::truetype_outline;
use crate::num::read_u16;
use signature_kit_font::{read_u32, sfnt::tables};

const WORK: usize = 1 << 18;

/// One drawing step of a glyph outline, in font units with the y axis up.
#[derive(Clone, Copy, Debug, PartialEq)]
#[non_exhaustive]
pub enum Step {
    Close,
    Curve([f64; 6]),
    Line([f64; 2]),
    Move([f64; 2]),
}

/// Decodes the outline of one glyph of a TrueType font.
///
/// Returns `None` when the font has no `glyf` outlines or the glyph is malformed.
#[inline]
#[must_use]
pub fn truetype(font: &[u8], glyph: u16) -> Option<Vec<Step>> {
    let table = |tag: &[u8; 4]| {
        tables(font)?
            .find(|entry| &entry.0 == tag)
            .map(|(_, start, end)| (start, end))
    };
    let (head, _) = table(b"head")?;
    let long = read_u16(font, head.checked_add(50)?)? != 0;
    let (loca, loca_end) = table(b"loca")?;
    let (glyf, glyf_end) = table(b"glyf")?;
    let locate = |gid: u16| -> Option<(usize, usize)> {
        let index = usize::from(gid);
        let (first, next) = if long {
            let at = loca.checked_add(index.checked_mul(4)?)?;
            if at.checked_add(8)? > loca_end {
                return None;
            }
            (
                usize::try_from(read_u32(font, at)?).ok()?,
                usize::try_from(read_u32(font, at.checked_add(4)?)?).ok()?,
            )
        } else {
            let at = loca.checked_add(index.checked_mul(2)?)?;
            if at.checked_add(4)? > loca_end {
                return None;
            }
            (
                usize::from(read_u16(font, at)?).checked_mul(2)?,
                usize::from(read_u16(font, at.checked_add(2)?)?).checked_mul(2)?,
            )
        };
        if next <= first {
            return None;
        }
        let start = glyf.checked_add(first)?;
        let end = glyf.checked_add(next)?;
        (end <= glyf_end).then_some((start, end))
    };
    let mut path = PathData::default();
    let mut work = WORK;
    truetype_outline(font, &locate, glyph, &mut path, &mut work)?;
    let mut steps = Vec::with_capacity(path.verbs.len());
    let mut coords = path.coords.iter().map(|value| f64::from(*value));
    let mut last = [0.0_f64; 2];
    for verb in &path.verbs {
        let mut point = || Some([coords.next()?, coords.next()?]);
        match *verb {
            VERB_MOVE => {
                last = point()?;
                steps.push(Step::Move(last));
            }
            VERB_LINE => {
                last = point()?;
                steps.push(Step::Line(last));
            }
            VERB_QUAD => {
                let [cx, cy] = point()?;
                let [x, y] = point()?;
                let [sx, sy] = last;
                let third = 2.0_f64 / 3.0_f64;
                steps.push(Step::Curve([
                    sx + (cx - sx) * third,
                    sy + (cy - sy) * third,
                    x + (cx - x) * third,
                    y + (cy - y) * third,
                    x,
                    y,
                ]));
                last = [x, y];
            }
            VERB_CUBIC => {
                let [ax, ay] = point()?;
                let [bx, by] = point()?;
                last = point()?;
                steps.push(Step::Curve([ax, ay, bx, by, last[0], last[1]]));
            }
            VERB_CLOSE => steps.push(Step::Close),
            _ => return None,
        }
    }
    Some(steps)
}
