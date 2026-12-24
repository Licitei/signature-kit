use core::cmp::Ordering;
#[cfg(feature = "tools")]
use std::sync::OnceLock;

#[cfg(feature = "tools")]
use crate::inflate::inflate;

include!(concat!(env!("OUT_DIR"), "/font_tables.rs"));

const UNDEFINED_WIN_ANSI: [u8; 5] = [0x81, 0x8D, 0x8F, 0x90, 0x9D];

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum BuiltinEncoding {
    Custom,
    MacExpert,
    MacRoman,
    PdfDoc,
    Standard,
    Symbol,
    WinAnsi,
    ZapfDingbats,
}

impl BuiltinEncoding {
    pub(crate) const COUNT: usize = 7;

    pub(crate) const fn slot(self) -> Option<usize> {
        match self {
            Self::WinAnsi => Some(0),
            Self::Standard => Some(1),
            Self::MacRoman => Some(2),
            Self::MacExpert => Some(3),
            Self::Symbol => Some(4),
            Self::ZapfDingbats => Some(5),
            Self::PdfDoc => Some(6),
            Self::Custom => None,
        }
    }

    const fn table(self) -> Option<&'static [u16; 256]> {
        match self {
            Self::WinAnsi => Some(&ENCODING_WIN_ANSI),
            Self::Standard => Some(&ENCODING_STANDARD),
            Self::MacRoman => Some(&ENCODING_MAC_ROMAN),
            Self::MacExpert => Some(&ENCODING_MAC_EXPERT),
            Self::Symbol => Some(&ENCODING_SYMBOL),
            Self::ZapfDingbats => Some(&ENCODING_ZAPF_DINGBATS),
            Self::PdfDoc => Some(&ENCODING_PDF_DOC),
            Self::Custom => None,
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
#[expect(
    clippy::exhaustive_enums,
    reason = "the internal ABI shares these variants with the WASM crate"
)]
pub enum Standard14Font {
    Courier,
    CourierBold,
    CourierBoldOblique,
    CourierOblique,
    Helvetica,
    HelveticaBold,
    HelveticaBoldOblique,
    HelveticaOblique,
    Symbol,
    TimesBold,
    TimesBoldItalic,
    TimesItalic,
    TimesRoman,
    ZapfDingbats,
}

impl Standard14Font {
    pub(crate) fn advance(self, name: &[u8]) -> Option<u16> {
        let (_, row, _) = self.tables()?;
        let position = self.glyph(name)?;
        STANDARD14_ADVANCES.get(row)?.get(position).copied()
    }

    fn glyph(self, name: &[u8]) -> Option<usize> {
        let (row, _, _) = self.tables()?;
        let names = STANDARD14_GLYPHS.get(row)?;
        let known = |candidate: &str| {
            let index = u16::try_from(name_index(candidate)?).ok()?;
            names.binary_search(&index).ok()
        };
        let text = str::from_utf8(name).ok()?;
        known(text).or_else(|| {
            let &[codepoint] = lookup_agl(name)? else {
                return None;
            };
            let code = encode_win_ansi_char(char::from_u32(u32::from(codepoint))?)?;
            known(encoding_glyph_name(BuiltinEncoding::WinAnsi, code))
        })
    }

    #[cfg(feature = "tools")]
    pub fn ink(self, name: &[u8]) -> Option<[f64; 4]> {
        static INK: OnceLock<Vec<u8>> = OnceLock::new();
        let (_, _, start) = self.tables()?;
        let width = f64::from(self.advance(name)?);
        let at = self.glyph(name)?.checked_mul(4)?.checked_add(start)?;
        let ink = INK
            .get_or_init(|| inflate(&STANDARD14_INK_ZLIB, STANDARD14_INK_LEN).unwrap_or_default());
        let &[left, right, bottom, top] = ink.get(at..)?.first_chunk::<4>()?;
        let reach = |quarter: u8| f64::from(quarter) * 4.0_f64 / 1_000.0_f64;
        Some([
            -reach(left),
            -reach(bottom),
            width / 1_000.0_f64 + reach(right),
            reach(top),
        ])
    }

    #[must_use]
    pub const fn named(name: &[u8]) -> Option<Self> {
        match name {
            b"Courier" => Some(Self::Courier),
            b"Courier-Bold" => Some(Self::CourierBold),
            b"Courier-BoldOblique" => Some(Self::CourierBoldOblique),
            b"Courier-Oblique" => Some(Self::CourierOblique),
            b"Helvetica" => Some(Self::Helvetica),
            b"Helvetica-Bold" => Some(Self::HelveticaBold),
            b"Helvetica-BoldOblique" => Some(Self::HelveticaBoldOblique),
            b"Helvetica-Oblique" => Some(Self::HelveticaOblique),
            b"Times-Bold" => Some(Self::TimesBold),
            b"Times-BoldItalic" => Some(Self::TimesBoldItalic),
            b"Times-Italic" => Some(Self::TimesItalic),
            b"Times-Roman" => Some(Self::TimesRoman),
            _ => None,
        }
    }

    fn tables(self) -> Option<(usize, usize, usize)> {
        let slot = match self {
            Self::Courier => 0,
            Self::CourierBold => 1,
            Self::CourierBoldOblique => 2,
            Self::CourierOblique => 3,
            Self::Helvetica => 4,
            Self::HelveticaBold => 5,
            Self::HelveticaBoldOblique => 6,
            Self::HelveticaOblique => 7,
            Self::Symbol => 8,
            Self::TimesBold => 9,
            Self::TimesBoldItalic => 10,
            Self::TimesItalic => 11,
            Self::TimesRoman => 12,
            Self::ZapfDingbats => 13,
        };
        STANDARD14_FONTS.get(slot).copied()
    }

    #[must_use]
    pub const fn widths(self) -> &'static [u16; 256] {
        match self {
            Self::Courier | Self::CourierBold | Self::CourierBoldOblique | Self::CourierOblique => {
                &STANDARD14_COURIER
            }
            Self::Helvetica | Self::HelveticaOblique => &STANDARD14_HELVETICA,
            Self::HelveticaBold | Self::HelveticaBoldOblique => &STANDARD14_HELVETICA_BOLD,
            Self::Symbol => &STANDARD14_SYMBOL,
            Self::TimesBold => &STANDARD14_TIMES_BOLD,
            Self::TimesBoldItalic => &STANDARD14_TIMES_BOLD_ITALIC,
            Self::TimesItalic => &STANDARD14_TIMES_ITALIC,
            Self::TimesRoman => &STANDARD14_TIMES_ROMAN,
            Self::ZapfDingbats => &STANDARD14_ZAPF_DINGBATS,
        }
    }
}

fn name_at(index: usize) -> Option<&'static str> {
    let end = usize::from(*GLYPH_NAME_ENDS.get(index)?);
    let start = index
        .checked_sub(1)
        .and_then(|previous| GLYPH_NAME_ENDS.get(previous))
        .map_or(0, |start| usize::from(*start));
    GLYPH_NAME_TEXT.get(start..end)
}

fn name_index(name: &str) -> Option<usize> {
    let mut low = 0;
    let mut high = GLYPH_NAME_ENDS.len();
    while low < high {
        let middle = low.midpoint(high);
        match name_at(middle)?.cmp(name) {
            Ordering::Equal => return Some(middle),
            Ordering::Less => low = middle.checked_add(1)?,
            Ordering::Greater => high = middle,
        }
    }
    None
}

pub(crate) fn encoding_glyph_name(encoding: BuiltinEncoding, code: u8) -> &'static str {
    encoding
        .table()
        .and_then(|table| table.get(usize::from(code)))
        .and_then(|index| name_at(usize::from(*index)))
        .unwrap_or_default()
}

#[must_use]
pub fn win_ansi_unicode(code: u8) -> u16 {
    if matches!(code, 0x20..=0x7E | 0xA0..=0xFF) {
        return u16::from(code);
    }
    if !matches!(code, 0x80..=0x9F) || UNDEFINED_WIN_ANSI.contains(&code) {
        return 0;
    }
    lookup_agl(encoding_glyph_name(BuiltinEncoding::WinAnsi, code).as_bytes())
        .and_then(|codepoints| codepoints.first())
        .copied()
        .unwrap_or(0)
}

#[must_use]
pub fn encode_win_ansi_char(character: char) -> Option<u8> {
    let unicode = u16::try_from(u32::from(character)).ok()?;
    if matches!(unicode, 0x20..=0x7E | 0xA0..=0xFF) {
        return u8::try_from(unicode).ok();
    }
    (0x80_u8..=0x9F).find(|&code| unicode != 0 && win_ansi_unicode(code) == unicode)
}

pub(crate) fn encode_win_ansi(text: &str) -> Option<Vec<u8>> {
    text.chars().map(encode_win_ansi_char).collect()
}

pub(crate) fn lookup_agl(name: &[u8]) -> Option<&'static [u16]> {
    let index = name_index(str::from_utf8(name).ok()?)?;
    let start = usize::from(*AGL_STARTS.get(index)?);
    let end = usize::from(*AGL_STARTS.get(index.checked_add(1)?)?);
    AGL_CODEPOINTS
        .get(start..end)
        .filter(|codepoints| !codepoints.is_empty())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn glyph_names_are_sorted_and_unique() {
        let names: Vec<_> = (0..GLYPH_NAME_ENDS.len()).filter_map(name_at).collect();
        assert_eq!(names.len(), GLYPH_NAME_ENDS.len());
        assert!(names.windows(2).all(|pair| matches!(pair, [a, b] if a < b)));
    }

    #[test]
    fn agl_lookup_resolves_known_names() {
        assert_eq!(lookup_agl(b"A"), Some(&[0x41_u16][..]));
        assert_eq!(lookup_agl(b"Euro"), Some(&[0x20AC_u16][..]));
        assert_eq!(lookup_agl(b"fi"), Some(&[0xFB01_u16][..]));
        assert_eq!(lookup_agl(b"nonexistentglyph"), None);
        assert_eq!(lookup_agl(&[0xFF, 0xFE]), None);
    }

    #[test]
    fn encodings_resolve_glyph_names() {
        assert_eq!(encoding_glyph_name(BuiltinEncoding::WinAnsi, b'A'), "A");
        assert_eq!(encoding_glyph_name(BuiltinEncoding::WinAnsi, 0x80), "Euro");
        assert_eq!(encoding_glyph_name(BuiltinEncoding::Standard, 0xAE), "fi");
        assert_eq!(encoding_glyph_name(BuiltinEncoding::WinAnsi, 0x00), "");
        assert_eq!(encoding_glyph_name(BuiltinEncoding::Custom, b'A'), "");
    }

    #[test]
    fn standard14_rows_follow_win_ansi_codes() {
        assert_eq!(Standard14Font::Helvetica.widths()[usize::from(b'A')], 667);
        assert_eq!(Standard14Font::TimesRoman.widths()[usize::from(b' ')], 250);
        assert_eq!(Standard14Font::Courier.widths()[usize::from(b'A')], 600);
    }

    #[test]
    fn standard14_metrics_follow_glyph_names() {
        assert_eq!(Standard14Font::Helvetica.advance(b"W"), Some(944));
        assert_eq!(Standard14Font::Helvetica.advance(b"fi"), Some(500));
        assert_eq!(Standard14Font::Helvetica.advance(b"nbspace"), Some(278));
        assert_eq!(Standard14Font::Symbol.advance(b"alpha"), Some(631));
        assert_eq!(Standard14Font::ZapfDingbats.advance(b"a1"), Some(974));
        assert_eq!(Standard14Font::Helvetica.advance(b"g12"), None);
        let [left, bottom, right, top] = Standard14Font::TimesItalic.ink(b"f").unwrap();
        assert!((-0.152_f64..=-0.147_f64).contains(&left));
        assert!((-0.211_f64..=-0.207_f64).contains(&bottom));
        assert!((0.424_f64..=0.428_f64).contains(&right));
        assert!((0.678_f64..=0.682_f64).contains(&top));
    }
}
