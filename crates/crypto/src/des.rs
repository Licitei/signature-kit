use crate::error::{Error, ErrorCode};
use crate::padding::unpad_secret;
use crate::secret::{SecretBytes, wipe};

const BLOCK: usize = 8;

const INITIAL: [u8; 64] = [
    58, 50, 42, 34, 26, 18, 10, 2, 60, 52, 44, 36, 28, 20, 12, 4, 62, 54, 46, 38, 30, 22, 14, 6,
    64, 56, 48, 40, 32, 24, 16, 8, 57, 49, 41, 33, 25, 17, 9, 1, 59, 51, 43, 35, 27, 19, 11, 3, 61,
    53, 45, 37, 29, 21, 13, 5, 63, 55, 47, 39, 31, 23, 15, 7,
];

const FINAL: [u8; 64] = [
    40, 8, 48, 16, 56, 24, 64, 32, 39, 7, 47, 15, 55, 23, 63, 31, 38, 6, 46, 14, 54, 22, 62, 30,
    37, 5, 45, 13, 53, 21, 61, 29, 36, 4, 44, 12, 52, 20, 60, 28, 35, 3, 43, 11, 51, 19, 59, 27,
    34, 2, 42, 10, 50, 18, 58, 26, 33, 1, 41, 9, 49, 17, 57, 25,
];

const KEY_CHOICE_1: [u8; 56] = [
    57, 49, 41, 33, 25, 17, 9, 1, 58, 50, 42, 34, 26, 18, 10, 2, 59, 51, 43, 35, 27, 19, 11, 3, 60,
    52, 44, 36, 63, 55, 47, 39, 31, 23, 15, 7, 62, 54, 46, 38, 30, 22, 14, 6, 61, 53, 45, 37, 29,
    21, 13, 5, 28, 20, 12, 4,
];

const KEY_CHOICE_2: [u8; 48] = [
    14, 17, 11, 24, 1, 5, 3, 28, 15, 6, 21, 10, 23, 19, 12, 4, 26, 8, 16, 7, 27, 20, 13, 2, 41, 52,
    31, 37, 47, 55, 30, 40, 51, 45, 33, 48, 44, 49, 39, 56, 34, 53, 46, 42, 50, 36, 29, 32,
];

const EXPANSION: [u8; 48] = [
    32, 1, 2, 3, 4, 5, 4, 5, 6, 7, 8, 9, 8, 9, 10, 11, 12, 13, 12, 13, 14, 15, 16, 17, 16, 17, 18,
    19, 20, 21, 20, 21, 22, 23, 24, 25, 24, 25, 26, 27, 28, 29, 28, 29, 30, 31, 32, 1,
];

const PERMUTATION: [u8; 32] = [
    16, 7, 20, 21, 29, 12, 28, 17, 1, 15, 23, 26, 5, 18, 31, 10, 2, 8, 24, 14, 32, 27, 3, 9, 19,
    13, 30, 6, 22, 11, 4, 25,
];

const S_BOXES: [[u8; 64]; 8] = [
    [
        14, 4, 13, 1, 2, 15, 11, 8, 3, 10, 6, 12, 5, 9, 0, 7, 0, 15, 7, 4, 14, 2, 13, 1, 10, 6, 12,
        11, 9, 5, 3, 8, 4, 1, 14, 8, 13, 6, 2, 11, 15, 12, 9, 7, 3, 10, 5, 0, 15, 12, 8, 2, 4, 9,
        1, 7, 5, 11, 3, 14, 10, 0, 6, 13,
    ],
    [
        15, 1, 8, 14, 6, 11, 3, 4, 9, 7, 2, 13, 12, 0, 5, 10, 3, 13, 4, 7, 15, 2, 8, 14, 12, 0, 1,
        10, 6, 9, 11, 5, 0, 14, 7, 11, 10, 4, 13, 1, 5, 8, 12, 6, 9, 3, 2, 15, 13, 8, 10, 1, 3, 15,
        4, 2, 11, 6, 7, 12, 0, 5, 14, 9,
    ],
    [
        10, 0, 9, 14, 6, 3, 15, 5, 1, 13, 12, 7, 11, 4, 2, 8, 13, 7, 0, 9, 3, 4, 6, 10, 2, 8, 5,
        14, 12, 11, 15, 1, 13, 6, 4, 9, 8, 15, 3, 0, 11, 1, 2, 12, 5, 10, 14, 7, 1, 10, 13, 0, 6,
        9, 8, 7, 4, 15, 14, 3, 11, 5, 2, 12,
    ],
    [
        7, 13, 14, 3, 0, 6, 9, 10, 1, 2, 8, 5, 11, 12, 4, 15, 13, 8, 11, 5, 6, 15, 0, 3, 4, 7, 2,
        12, 1, 10, 14, 9, 10, 6, 9, 0, 12, 11, 7, 13, 15, 1, 3, 14, 5, 2, 8, 4, 3, 15, 0, 6, 10, 1,
        13, 8, 9, 4, 5, 11, 12, 7, 2, 14,
    ],
    [
        2, 12, 4, 1, 7, 10, 11, 6, 8, 5, 3, 15, 13, 0, 14, 9, 14, 11, 2, 12, 4, 7, 13, 1, 5, 0, 15,
        10, 3, 9, 8, 6, 4, 2, 1, 11, 10, 13, 7, 8, 15, 9, 12, 5, 6, 3, 0, 14, 11, 8, 12, 7, 1, 14,
        2, 13, 6, 15, 0, 9, 10, 4, 5, 3,
    ],
    [
        12, 1, 10, 15, 9, 2, 6, 8, 0, 13, 3, 4, 14, 7, 5, 11, 10, 15, 4, 2, 7, 12, 9, 5, 6, 1, 13,
        14, 0, 11, 3, 8, 9, 14, 15, 5, 2, 8, 12, 3, 7, 0, 4, 10, 1, 13, 11, 6, 4, 3, 2, 12, 9, 5,
        15, 10, 11, 14, 1, 7, 6, 0, 8, 13,
    ],
    [
        4, 11, 2, 14, 15, 0, 8, 13, 3, 12, 9, 7, 5, 10, 6, 1, 13, 0, 11, 7, 4, 9, 1, 10, 14, 3, 5,
        12, 2, 15, 8, 6, 1, 4, 11, 13, 12, 3, 7, 14, 10, 15, 6, 8, 0, 5, 9, 2, 6, 11, 13, 8, 1, 4,
        10, 7, 9, 5, 0, 15, 14, 2, 3, 12,
    ],
    [
        13, 2, 8, 4, 6, 15, 11, 1, 10, 9, 3, 14, 5, 0, 12, 7, 1, 15, 13, 8, 10, 3, 7, 4, 12, 5, 6,
        11, 0, 14, 9, 2, 7, 11, 4, 1, 9, 12, 14, 2, 0, 6, 10, 13, 15, 3, 5, 8, 2, 1, 14, 7, 4, 10,
        8, 13, 15, 12, 9, 0, 3, 5, 6, 11,
    ],
];

const ROTATIONS: [u32; 16] = [1, 1, 2, 2, 2, 2, 2, 2, 1, 2, 2, 2, 2, 2, 2, 1];

fn des(block: u64, keys: &[u64; 16]) -> u64 {
    let permuted = permute(block, 64, &INITIAL);
    let mut left = high_word(permuted);
    let mut right = low_word(permuted);
    for &key in keys {
        let next = left ^ feistel(right, key);
        left = right;
        right = next;
    }
    permute((u64::from(right) << 32_u32) | u64::from(left), 64, &FINAL)
}

/// # Errors
///
/// Returns [`ErrorCode::CipherError`] when the key is not 24 bytes, the IV is
/// not 8 bytes, the ciphertext is not a multiple of 8 bytes, or the PKCS#7
/// padding is invalid.
#[inline]
pub fn des_ede3_cbc_decrypt(
    key: &[u8],
    iv: &[u8],
    ciphertext: &[u8],
) -> Result<SecretBytes, Error> {
    let mut plaintext = SecretBytes::from_vec(ciphertext.to_vec());
    des_ede3_cbc_decrypt_in_place(plaintext.expose_mut(), key, iv)?;
    unpad_secret(&mut plaintext, BLOCK)?;
    Ok(plaintext)
}

/// # Errors
///
/// Returns [`ErrorCode::CipherError`] when the key is not 24 bytes, the IV is
/// not 8 bytes, or the data is not a multiple of 8 bytes.
#[inline]
pub fn des_ede3_cbc_decrypt_in_place(data: &mut [u8], key: &[u8], iv: &[u8]) -> Result<(), Error> {
    let (&[first, second, third], []) = key.as_chunks::<BLOCK>() else {
        return Err(Error::new(
            ErrorCode::CipherError,
            "3DES: key must be 24 bytes",
        ));
    };
    let initial = <[u8; BLOCK]>::try_from(iv)
        .map_err(|_error| Error::new(ErrorCode::CipherError, "3DES-CBC: IV must be 8 bytes"))?;
    if !data.len().is_multiple_of(BLOCK) {
        return Err(Error::new(
            ErrorCode::CipherError,
            "3DES-CBC: ciphertext must be multiple of 8 bytes",
        ));
    }
    let mut first_keys = subkeys(first);
    let mut second_keys = subkeys(second);
    let mut third_keys = subkeys(third);
    first_keys.reverse();
    third_keys.reverse();
    let mut previous = u64::from_be_bytes(initial);
    for chunk in data.as_chunks_mut::<BLOCK>().0 {
        let ciphertext = u64::from_be_bytes(*chunk);
        let plaintext =
            des(des(des(ciphertext, &third_keys), &second_keys), &first_keys) ^ previous;
        *chunk = plaintext.to_be_bytes();
        previous = ciphertext;
    }
    wipe(&mut first_keys);
    wipe(&mut second_keys);
    wipe(&mut third_keys);
    Ok(())
}

fn feistel(right: u32, key: u64) -> u32 {
    let expanded = permute(u64::from(right), 32, &EXPANSION) ^ key;
    let mut output = 0_u32;
    let mut shift = 48_u32;
    for sbox in &S_BOXES {
        shift = shift.saturating_sub(6);
        let chunk = expanded.wrapping_shr(shift) & 0x3f;
        let row = ((chunk & 0x20) >> 4_u32) | (chunk & 1);
        let column = (chunk >> 1_u32) & 0x0f;
        let index = usize::try_from((row << 4_u32) | column).unwrap_or_default();
        let value = sbox.get(index).copied().unwrap_or_default();
        output = (output << 4_u32) | u32::from(value);
    }
    low_word(permute(u64::from(output), 32, &PERMUTATION))
}

const fn high_word(value: u64) -> u32 {
    let [a, b, c, d, _, _, _, _] = value.to_be_bytes();
    u32::from_be_bytes([a, b, c, d])
}

const fn low_word(value: u64) -> u32 {
    let [_, _, _, _, a, b, c, d] = value.to_be_bytes();
    u32::from_be_bytes([a, b, c, d])
}

fn permute(input: u64, width: u32, table: &[u8]) -> u64 {
    table.iter().fold(0, |output, &position| {
        let shift = width.saturating_sub(u32::from(position));
        (output << 1_u32) | (input.wrapping_shr(shift) & 1)
    })
}

const fn rotate28(value: u64, shift: u32) -> u64 {
    (value.wrapping_shl(shift) | value.wrapping_shr(28_u32.saturating_sub(shift))) & 0x0fff_ffff
}

fn subkeys(key: [u8; BLOCK]) -> [u64; 16] {
    let permuted = permute(u64::from_be_bytes(key), 64, &KEY_CHOICE_1);
    let mut left = (permuted >> 28_u32) & 0x0fff_ffff;
    let mut right = permuted & 0x0fff_ffff;
    let mut keys = [0_u64; 16];
    for (slot, &shift) in keys.iter_mut().zip(&ROTATIONS) {
        left = rotate28(left, shift);
        right = rotate28(right, shift);
        *slot = permute((left << 28_u32) | right, 56, &KEY_CHOICE_2);
    }
    keys
}

#[cfg(test)]
mod tests {
    use super::{des_ede3_cbc_decrypt, des_ede3_cbc_decrypt_in_place};
    use crate::error::ErrorCode;
    use crate::test_support::unhex;

    fn ecb_decrypt(key_hex: &str, ciphertext: &str) -> Vec<u8> {
        let key = unhex(key_hex);
        let mut output = Vec::new();
        for chunk in unhex(ciphertext).chunks(8) {
            let mut block = chunk.to_vec();
            des_ede3_cbc_decrypt_in_place(&mut block, &key, &[0; 8]).unwrap();
            output.extend(block);
        }
        output
    }

    #[test]
    fn sp_800_67_three_key_example() {
        assert_eq!(
            ecb_decrypt(
                "0123456789abcdef23456789abcdef01456789abcdef0123",
                "a826fd8ce53b855fcce21c8112256fe668d5c05dd9b6b900"
            ),
            b"The qufck brown fox jump"
        );
    }

    #[test]
    fn single_des_known_answers_through_equal_keys() {
        assert_eq!(
            ecb_decrypt(
                "133457799bbcdff1133457799bbcdff1133457799bbcdff1",
                "85e813540f0ab405"
            ),
            unhex("0123456789abcdef")
        );
        assert_eq!(
            ecb_decrypt(
                "0e329232ea6d0d730e329232ea6d0d730e329232ea6d0d73",
                "0000000000000000"
            ),
            unhex("8787878787878787")
        );
    }

    #[test]
    fn cbc_chains_blocks_and_unpads() {
        let key = unhex("0123456789abcdef23456789abcdef01456789abcdef0123");
        let iv = unhex("0001020304050607");
        let mut data = unhex("a826fd8ce53b855fcce21c8112256fe6");
        des_ede3_cbc_decrypt_in_place(&mut data, &key, &iv).unwrap();
        let first: Vec<u8> = b"The qufc".iter().zip(&iv).map(|(a, b)| a ^ b).collect();
        assert_eq!(&data[..8], first);
        let error = des_ede3_cbc_decrypt(&key, &iv, &unhex("a826fd8ce53b855f")).unwrap_err();
        assert_eq!(error.reason(), "Invalid PKCS#7 padding.");
    }

    #[test]
    fn rejects_bad_lengths() {
        let key = [1_u8; 24];
        let cases: [(&[u8], &[u8], &[u8]); 4] = [
            (&[1; 16], &[0; 8], &[0; 8]),
            (&[1; 25], &[0; 8], &[0; 8]),
            (&key, &[0; 7], &[0; 8]),
            (&key, &[0; 8], &[0; 9]),
        ];
        for (bad_key, iv, ciphertext) in cases {
            let error = des_ede3_cbc_decrypt(bad_key, iv, ciphertext).unwrap_err();
            assert_eq!(error.code(), ErrorCode::CipherError);
        }
    }
}
