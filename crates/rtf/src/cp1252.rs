const CP1252_HIGH: [char; 32] = [
    '\u{20AC}', '\u{0081}', '\u{201A}', '\u{0192}', '\u{201E}', '\u{2026}', '\u{2020}', '\u{2021}',
    '\u{02C6}', '\u{2030}', '\u{0160}', '\u{2039}', '\u{0152}', '\u{008D}', '\u{017D}', '\u{008F}',
    '\u{0090}', '\u{2018}', '\u{2019}', '\u{201C}', '\u{201D}', '\u{2022}', '\u{2013}', '\u{2014}',
    '\u{02DC}', '\u{2122}', '\u{0161}', '\u{203A}', '\u{0153}', '\u{009D}', '\u{017E}', '\u{0178}',
];

#[inline]
#[must_use]
pub fn decode_cp1252(byte: u8) -> char {
    if (0x80..=0x9F).contains(&byte) {
        let index = usize::from(byte.saturating_sub(0x80));
        CP1252_HIGH
            .get(index)
            .copied()
            .unwrap_or_else(|| char::from(byte))
    } else {
        char::from(byte)
    }
}

#[cfg(kani)]
mod proofs {
    use super::decode_cp1252;

    #[kani::proof]
    fn cp1252_mapping_is_injective() {
        let a: u8 = kani::any();
        let b: u8 = kani::any();
        let decoded = decode_cp1252(a);
        assert_eq!(decoded == decode_cp1252(b), a == b);
        if !(0x80..=0x9f).contains(&a) {
            assert_eq!(decoded, char::from(a));
        }
        kani::cover!(decoded == '\u{20ac}');
        kani::cover!(decoded == '\u{e7}');
    }
}
