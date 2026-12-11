use crate::failure::{Failure, Outcome};
use signature_kit_flate::{FlateError, FlateErrorKind};

fn map_flate_error(error: FlateError) -> Failure {
    match error.kind() {
        FlateErrorKind::LimitExceeded => Failure::limit(error.message()),
        FlateErrorKind::InvalidData | _ => Failure::invalid(error.message()),
    }
}

pub(crate) fn inflate(data: &[u8], max_output: usize) -> Outcome<Vec<u8>> {
    signature_kit_flate::inflate_zlib(data, max_output).map_err(map_flate_error)
}

pub(crate) fn inflate_prefix(data: &[u8], len: usize) -> Outcome<Vec<u8>> {
    signature_kit_flate::inflate_zlib_prefix(data, len).map_err(map_flate_error)
}

#[expect(
    clippy::missing_errors_doc,
    clippy::missing_inline_in_public_items,
    reason = "release LTO chooses inlining across the internal Rust boundary"
)]
pub fn raw_decompress(data: &[u8], max_output: usize) -> Outcome<Vec<u8>> {
    signature_kit_flate::inflate_raw(data, max_output).map_err(map_flate_error)
}

#[cfg(test)]
mod tests {
    use super::{inflate, inflate_prefix};
    use crate::deflate::adler32;
    use core::array;

    const ZLIB_MB: &[u8] = include_bytes!("../tests/fixtures/repetitive_mb.zlib");
    const ZLIB_SKEWED: &[u8] = include_bytes!("../tests/fixtures/skewed.zlib");

    fn crc32_table() -> [u32; 256] {
        array::from_fn(|index| {
            let mut value = u32::try_from(index).unwrap();
            for _ in 0_i32..8_i32 {
                value = if value & 1 == 0 {
                    value >> 1_i32
                } else {
                    0xEDB8_8320 ^ (value >> 1_i32)
                };
            }
            value
        })
    }

    fn crc32(data: &[u8]) -> u32 {
        let table = crc32_table();
        let mut hash = 0xFFFF_FFFF_u32;
        for byte in data {
            let idx = usize::try_from((hash ^ u32::from(*byte)) & 0xff).unwrap();
            hash = table[idx] ^ (hash >> 8_i32);
        }
        hash ^ 0xFFFF_FFFF
    }

    #[test]
    fn repetitive_mb_output() {
        let out = inflate(ZLIB_MB, 2 * 1024 * 1024).expect("mb");
        assert_eq!(out.len(), 0x0010_0000);
        assert_eq!(&out[..4], b"ABCD");
        assert_eq!(&out[out.len().saturating_sub(4)..], b"ABCD");
        assert_eq!(crc32(&out), 0x73B9_1CF3);
        assert_eq!(adler32(&out), 0x59E3_3E59);
    }

    #[test]
    fn skewed_alphabet_exercises_long_codes_and_overlapping_matches() {
        let out = inflate(ZLIB_SKEWED, 1024 * 1024).expect("skewed");
        assert_eq!(out.len(), 67_500);
        assert_eq!(crc32(&out), 0x5C83_4526);
        assert_eq!(adler32(&out), 0xD0BD_5B93);
    }

    #[test]
    fn truncated_stream_returns_the_decoded_prefix() {
        let cut = ZLIB_SKEWED
            .get(..ZLIB_SKEWED.len() >> 1_i32)
            .expect("prefix");
        let out = inflate(cut, 1024 * 1024).expect("partial");
        assert_ne!(out, []);
        assert!(out.len() < 67_500);
    }

    #[test]
    fn prefix_matches_the_full_output_at_every_cut() {
        for data in [ZLIB_SKEWED, ZLIB_MB] {
            let full = inflate(data, 64 * 1024 * 1024).expect("full");
            for len in [
                0_usize,
                1,
                2,
                257,
                258,
                259,
                1000,
                4095,
                4096,
                0x0001_0001,
                full.len(),
            ] {
                let expected = full.get(..len.min(full.len())).expect("slice");
                if len == 0 {
                    drop(inflate_prefix(data, len).expect_err("empty prefix"));
                } else {
                    assert_eq!(inflate_prefix(data, len).expect("prefix"), expected);
                }
            }
        }
    }
}
