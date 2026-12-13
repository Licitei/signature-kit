use crate::error::{Error, ErrorCode};
use crate::padding::unpad_secret;
use crate::secret::{SecretBytes, wipe};

const BLOCK: usize = 8;

const PITABLE: [u8; 256] = [
    0xd9, 0x78, 0xf9, 0xc4, 0x19, 0xdd, 0xb5, 0xed, 0x28, 0xe9, 0xfd, 0x79, 0x4a, 0xa0, 0xd8, 0x9d,
    0xc6, 0x7e, 0x37, 0x83, 0x2b, 0x76, 0x53, 0x8e, 0x62, 0x4c, 0x64, 0x88, 0x44, 0x8b, 0xfb, 0xa2,
    0x17, 0x9a, 0x59, 0xf5, 0x87, 0xb3, 0x4f, 0x13, 0x61, 0x45, 0x6d, 0x8d, 0x09, 0x81, 0x7d, 0x32,
    0xbd, 0x8f, 0x40, 0xeb, 0x86, 0xb7, 0x7b, 0x0b, 0xf0, 0x95, 0x21, 0x22, 0x5c, 0x6b, 0x4e, 0x82,
    0x54, 0xd6, 0x65, 0x93, 0xce, 0x60, 0xb2, 0x1c, 0x73, 0x56, 0xc0, 0x14, 0xa7, 0x8c, 0xf1, 0xdc,
    0x12, 0x75, 0xca, 0x1f, 0x3b, 0xbe, 0xe4, 0xd1, 0x42, 0x3d, 0xd4, 0x30, 0xa3, 0x3c, 0xb6, 0x26,
    0x6f, 0xbf, 0x0e, 0xda, 0x46, 0x69, 0x07, 0x57, 0x27, 0xf2, 0x1d, 0x9b, 0xbc, 0x94, 0x43, 0x03,
    0xf8, 0x11, 0xc7, 0xf6, 0x90, 0xef, 0x3e, 0xe7, 0x06, 0xc3, 0xd5, 0x2f, 0xc8, 0x66, 0x1e, 0xd7,
    0x08, 0xe8, 0xea, 0xde, 0x80, 0x52, 0xee, 0xf7, 0x84, 0xaa, 0x72, 0xac, 0x35, 0x4d, 0x6a, 0x2a,
    0x96, 0x1a, 0xd2, 0x71, 0x5a, 0x15, 0x49, 0x74, 0x4b, 0x9f, 0xd0, 0x5e, 0x04, 0x18, 0xa4, 0xec,
    0xc2, 0xe0, 0x41, 0x6e, 0x0f, 0x51, 0xcb, 0xcc, 0x24, 0x91, 0xaf, 0x50, 0xa1, 0xf4, 0x70, 0x39,
    0x99, 0x7c, 0x3a, 0x85, 0x23, 0xb8, 0xb4, 0x7a, 0xfc, 0x02, 0x36, 0x5b, 0x25, 0x55, 0x97, 0x31,
    0x2d, 0x5d, 0xfa, 0x98, 0xe3, 0x8a, 0x92, 0xae, 0x05, 0xdf, 0x29, 0x10, 0x67, 0x6c, 0xba, 0xc9,
    0xd3, 0x00, 0xe6, 0xcf, 0xe1, 0x9e, 0xa8, 0x2c, 0x63, 0x16, 0x01, 0x3f, 0x58, 0xe2, 0x89, 0xa9,
    0x0d, 0x38, 0x34, 0x1b, 0xab, 0x33, 0xff, 0xb0, 0xbb, 0x48, 0x0c, 0x5f, 0xb9, 0xb1, 0xcd, 0x2e,
    0xc5, 0xf3, 0xdb, 0x47, 0xe5, 0xa5, 0x9c, 0x77, 0x0a, 0xa6, 0x20, 0x68, 0xfe, 0x7f, 0xc1, 0xad,
];

fn decrypt_block(block: &mut [u8; BLOCK], keys: &[u16; 64]) {
    let mut words = [0_u16; 4];
    for (word, pair) in words.iter_mut().zip(block.as_chunks::<2>().0) {
        *word = u16::from_le_bytes(*pair);
    }
    let [mut r0, mut r1, mut r2, mut r3] = words;
    let key = |word: u16| {
        keys.get(usize::from(word & 63))
            .copied()
            .unwrap_or_default()
    };
    for (round, &[k0, k1, k2, k3]) in keys.as_chunks::<4>().0.iter().rev().enumerate() {
        r3 = r3
            .rotate_right(5)
            .wrapping_sub(k3.wrapping_add(r2 & r1).wrapping_add(!r2 & r0));
        r2 = r2
            .rotate_right(3)
            .wrapping_sub(k2.wrapping_add(r1 & r0).wrapping_add(!r1 & r3));
        r1 = r1
            .rotate_right(2)
            .wrapping_sub(k1.wrapping_add(r0 & r3).wrapping_add(!r0 & r2));
        r0 = r0
            .rotate_right(1)
            .wrapping_sub(k0.wrapping_add(r3 & r2).wrapping_add(!r3 & r1));
        if round == 4 || round == 10 {
            r3 = r3.wrapping_sub(key(r2));
            r2 = r2.wrapping_sub(key(r1));
            r1 = r1.wrapping_sub(key(r0));
            r0 = r0.wrapping_sub(key(r3));
        }
    }
    for (pair, word) in block
        .as_chunks_mut::<2>()
        .0
        .iter_mut()
        .zip([r0, r1, r2, r3])
    {
        *pair = word.to_le_bytes();
    }
}

fn expand_key(key: &[u8], effective_bits: u16) -> [u16; 64] {
    let pi = |index: u8| PITABLE.get(usize::from(index)).copied().unwrap_or_default();
    let mut table = [0_u8; 128];
    for (slot, &byte) in table.iter_mut().zip(key) {
        *slot = byte;
    }
    let length = key.len();
    for index in length..128 {
        let previous = table
            .get(index.saturating_sub(1))
            .copied()
            .unwrap_or_default();
        let back = table
            .get(index.saturating_sub(length))
            .copied()
            .unwrap_or_default();
        if let Some(slot) = table.get_mut(index) {
            *slot = pi(previous.wrapping_add(back));
        }
    }
    let bytes = usize::from(effective_bits.div_ceil(8));
    let unused = u32::try_from(bytes.saturating_mul(8))
        .unwrap_or_default()
        .saturating_sub(u32::from(effective_bits));
    let mask = 0xff_u8.wrapping_shr(unused);
    let start = 128_usize.saturating_sub(bytes);
    if let Some(slot) = table.get_mut(start) {
        *slot = pi(*slot & mask);
    }
    for index in (0..start).rev() {
        let next = table
            .get(index.saturating_add(1))
            .copied()
            .unwrap_or_default();
        let far = table
            .get(index.saturating_add(bytes))
            .copied()
            .unwrap_or_default();
        if let Some(slot) = table.get_mut(index) {
            *slot = pi(next ^ far);
        }
    }
    let mut keys = [0_u16; 64];
    for (word, pair) in keys.iter_mut().zip(table.as_chunks::<2>().0) {
        *word = u16::from_le_bytes(*pair);
    }
    wipe(&mut table);
    keys
}

/// # Errors
///
/// Returns [`ErrorCode::CipherError`] when `effective_bits` is outside
/// 1..=1024, the key is not 1..=128 bytes, the IV is not 8 bytes, the
/// ciphertext is not a multiple of 8 bytes, or the PKCS#7 padding is invalid.
#[inline]
pub fn rc2_cbc_decrypt(
    key: &[u8],
    effective_bits: u16,
    iv: &[u8],
    ciphertext: &[u8],
) -> Result<SecretBytes, Error> {
    let mut plaintext = SecretBytes::from_vec(ciphertext.to_vec());
    rc2_cbc_decrypt_in_place(plaintext.expose_mut(), key, effective_bits, iv)?;
    unpad_secret(&mut plaintext, BLOCK)?;
    Ok(plaintext)
}

/// # Errors
///
/// Returns [`ErrorCode::CipherError`] when `effective_bits` is outside
/// 1..=1024, the key is not 1..=128 bytes, the IV is not 8 bytes, or the data
/// is not a multiple of 8 bytes.
#[inline]
pub fn rc2_cbc_decrypt_in_place(
    data: &mut [u8],
    key: &[u8],
    effective_bits: u16,
    iv: &[u8],
) -> Result<(), Error> {
    if !(1..=1024).contains(&effective_bits) {
        return Err(Error::new(
            ErrorCode::CipherError,
            "RC2: effective bits must be an integer in the range 1..1024.",
        ));
    }
    let mut previous = <[u8; BLOCK]>::try_from(iv)
        .map_err(|_error| Error::new(ErrorCode::CipherError, "RC2-CBC: IV must be 8 bytes."))?;
    if !data.len().is_multiple_of(BLOCK) {
        return Err(Error::new(
            ErrorCode::CipherError,
            "RC2-CBC: ciphertext must be a multiple of 8 bytes.",
        ));
    }
    if !(1..=128).contains(&key.len()) {
        return Err(Error::new(
            ErrorCode::CipherError,
            "RC2: key length must be 1..128 bytes.",
        ));
    }
    let mut keys = expand_key(key, effective_bits);
    for chunk in data.as_chunks_mut::<BLOCK>().0 {
        let ciphertext = *chunk;
        decrypt_block(chunk, &keys);
        for (byte, mask) in chunk.iter_mut().zip(previous) {
            *byte ^= mask;
        }
        previous = ciphertext;
    }
    wipe(&mut keys);
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::{rc2_cbc_decrypt, rc2_cbc_decrypt_in_place};
    use crate::error::ErrorCode;
    use crate::test_support::unhex;

    #[test]
    fn rfc_2268_vectors() {
        let cases = [
            (
                "0000000000000000",
                63,
                "0000000000000000",
                "ebb773f993278eff",
            ),
            (
                "ffffffffffffffff",
                64,
                "ffffffffffffffff",
                "278b27e42e2f0d49",
            ),
            (
                "3000000000000000",
                64,
                "1000000000000001",
                "30649edf9be7d2c2",
            ),
            ("88", 64, "0000000000000000", "61a8a244adacccf0"),
            ("88bca90e90875a", 64, "0000000000000000", "6ccf4308974c267f"),
            (
                "88bca90e90875a7f0f79c384627bafb2",
                64,
                "0000000000000000",
                "1a807d272bbe5db1",
            ),
            (
                "88bca90e90875a7f0f79c384627bafb2",
                128,
                "0000000000000000",
                "2269552ab0f85ca6",
            ),
            (
                "88bca90e90875a7f0f79c384627bafb216f80a6f85920584c42fceb0be255daf1e",
                129,
                "0000000000000000",
                "5b78d3a43dfff1f1",
            ),
        ];
        for (key, bits, plaintext, ciphertext) in cases {
            let mut block = unhex(ciphertext);
            rc2_cbc_decrypt_in_place(&mut block, &unhex(key), bits, &[0; 8]).unwrap();
            assert_eq!(block, unhex(plaintext), "{key} {bits}");
        }
    }

    #[test]
    fn rejects_bad_parameters() {
        type Case<'case> = (&'case [u8], u16, &'case [u8], &'case [u8]);
        let cases: [Case<'_>; 6] = [
            (&[1; 5], 0, &[0; 8], &[0; 8]),
            (&[1; 5], 1025, &[0; 8], &[0; 8]),
            (&[], 40, &[0; 8], &[0; 8]),
            (&[1; 129], 40, &[0; 8], &[0; 8]),
            (&[1; 5], 40, &[0; 9], &[0; 8]),
            (&[1; 5], 40, &[0; 8], &[0; 7]),
        ];
        for (key, bits, iv, ciphertext) in cases {
            let error = rc2_cbc_decrypt(key, bits, iv, ciphertext).unwrap_err();
            assert_eq!(error.code(), ErrorCode::CipherError);
        }
    }
}
