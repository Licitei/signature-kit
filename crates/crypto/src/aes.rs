use crate::error::{Error, ErrorCode};
use crate::padding::unpad_secret;
use crate::secret::{SecretBytes, wipe};

const BLOCK: usize = 16;

const INVERSE: [u8; 256] = [
    0x52, 0x09, 0x6a, 0xd5, 0x30, 0x36, 0xa5, 0x38, 0xbf, 0x40, 0xa3, 0x9e, 0x81, 0xf3, 0xd7, 0xfb,
    0x7c, 0xe3, 0x39, 0x82, 0x9b, 0x2f, 0xff, 0x87, 0x34, 0x8e, 0x43, 0x44, 0xc4, 0xde, 0xe9, 0xcb,
    0x54, 0x7b, 0x94, 0x32, 0xa6, 0xc2, 0x23, 0x3d, 0xee, 0x4c, 0x95, 0x0b, 0x42, 0xfa, 0xc3, 0x4e,
    0x08, 0x2e, 0xa1, 0x66, 0x28, 0xd9, 0x24, 0xb2, 0x76, 0x5b, 0xa2, 0x49, 0x6d, 0x8b, 0xd1, 0x25,
    0x72, 0xf8, 0xf6, 0x64, 0x86, 0x68, 0x98, 0x16, 0xd4, 0xa4, 0x5c, 0xcc, 0x5d, 0x65, 0xb6, 0x92,
    0x6c, 0x70, 0x48, 0x50, 0xfd, 0xed, 0xb9, 0xda, 0x5e, 0x15, 0x46, 0x57, 0xa7, 0x8d, 0x9d, 0x84,
    0x90, 0xd8, 0xab, 0x00, 0x8c, 0xbc, 0xd3, 0x0a, 0xf7, 0xe4, 0x58, 0x05, 0xb8, 0xb3, 0x45, 0x06,
    0xd0, 0x2c, 0x1e, 0x8f, 0xca, 0x3f, 0x0f, 0x02, 0xc1, 0xaf, 0xbd, 0x03, 0x01, 0x13, 0x8a, 0x6b,
    0x3a, 0x91, 0x11, 0x41, 0x4f, 0x67, 0xdc, 0xea, 0x97, 0xf2, 0xcf, 0xce, 0xf0, 0xb4, 0xe6, 0x73,
    0x96, 0xac, 0x74, 0x22, 0xe7, 0xad, 0x35, 0x85, 0xe2, 0xf9, 0x37, 0xe8, 0x1c, 0x75, 0xdf, 0x6e,
    0x47, 0xf1, 0x1a, 0x71, 0x1d, 0x29, 0xc5, 0x89, 0x6f, 0xb7, 0x62, 0x0e, 0xaa, 0x18, 0xbe, 0x1b,
    0xfc, 0x56, 0x3e, 0x4b, 0xc6, 0xd2, 0x79, 0x20, 0x9a, 0xdb, 0xc0, 0xfe, 0x78, 0xcd, 0x5a, 0xf4,
    0x1f, 0xdd, 0xa8, 0x33, 0x88, 0x07, 0xc7, 0x31, 0xb1, 0x12, 0x10, 0x59, 0x27, 0x80, 0xec, 0x5f,
    0x60, 0x51, 0x7f, 0xa9, 0x19, 0xb5, 0x4a, 0x0d, 0x2d, 0xe5, 0x7a, 0x9f, 0x93, 0xc9, 0x9c, 0xef,
    0xa0, 0xe0, 0x3b, 0x4d, 0xae, 0x2a, 0xf5, 0xb0, 0xc8, 0xeb, 0xbb, 0x3c, 0x83, 0x53, 0x99, 0x61,
    0x17, 0x2b, 0x04, 0x7e, 0xba, 0x77, 0xd6, 0x26, 0xe1, 0x69, 0x14, 0x63, 0x55, 0x21, 0x0c, 0x7d,
];

const SBOX: [u8; 256] = [
    0x63, 0x7c, 0x77, 0x7b, 0xf2, 0x6b, 0x6f, 0xc5, 0x30, 0x01, 0x67, 0x2b, 0xfe, 0xd7, 0xab, 0x76,
    0xca, 0x82, 0xc9, 0x7d, 0xfa, 0x59, 0x47, 0xf0, 0xad, 0xd4, 0xa2, 0xaf, 0x9c, 0xa4, 0x72, 0xc0,
    0xb7, 0xfd, 0x93, 0x26, 0x36, 0x3f, 0xf7, 0xcc, 0x34, 0xa5, 0xe5, 0xf1, 0x71, 0xd8, 0x31, 0x15,
    0x04, 0xc7, 0x23, 0xc3, 0x18, 0x96, 0x05, 0x9a, 0x07, 0x12, 0x80, 0xe2, 0xeb, 0x27, 0xb2, 0x75,
    0x09, 0x83, 0x2c, 0x1a, 0x1b, 0x6e, 0x5a, 0xa0, 0x52, 0x3b, 0xd6, 0xb3, 0x29, 0xe3, 0x2f, 0x84,
    0x53, 0xd1, 0x00, 0xed, 0x20, 0xfc, 0xb1, 0x5b, 0x6a, 0xcb, 0xbe, 0x39, 0x4a, 0x4c, 0x58, 0xcf,
    0xd0, 0xef, 0xaa, 0xfb, 0x43, 0x4d, 0x33, 0x85, 0x45, 0xf9, 0x02, 0x7f, 0x50, 0x3c, 0x9f, 0xa8,
    0x51, 0xa3, 0x40, 0x8f, 0x92, 0x9d, 0x38, 0xf5, 0xbc, 0xb6, 0xda, 0x21, 0x10, 0xff, 0xf3, 0xd2,
    0xcd, 0x0c, 0x13, 0xec, 0x5f, 0x97, 0x44, 0x17, 0xc4, 0xa7, 0x7e, 0x3d, 0x64, 0x5d, 0x19, 0x73,
    0x60, 0x81, 0x4f, 0xdc, 0x22, 0x2a, 0x90, 0x88, 0x46, 0xee, 0xb8, 0x14, 0xde, 0x5e, 0x0b, 0xdb,
    0xe0, 0x32, 0x3a, 0x0a, 0x49, 0x06, 0x24, 0x5c, 0xc2, 0xd3, 0xac, 0x62, 0x91, 0x95, 0xe4, 0x79,
    0xe7, 0xc8, 0x37, 0x6d, 0x8d, 0xd5, 0x4e, 0xa9, 0x6c, 0x56, 0xf4, 0xea, 0x65, 0x7a, 0xae, 0x08,
    0xba, 0x78, 0x25, 0x2e, 0x1c, 0xa6, 0xb4, 0xc6, 0xe8, 0xdd, 0x74, 0x1f, 0x4b, 0xbd, 0x8b, 0x8a,
    0x70, 0x3e, 0xb5, 0x66, 0x48, 0x03, 0xf6, 0x0e, 0x61, 0x35, 0x57, 0xb9, 0x86, 0xc1, 0x1d, 0x9e,
    0xe1, 0xf8, 0x98, 0x11, 0x69, 0xd9, 0x8e, 0x94, 0x9b, 0x1e, 0x87, 0xe9, 0xce, 0x55, 0x28, 0xdf,
    0x8c, 0xa1, 0x89, 0x0d, 0xbf, 0xe6, 0x42, 0x68, 0x41, 0x99, 0x2d, 0x0f, 0xb0, 0x54, 0xbb, 0x16,
];

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
#[non_exhaustive]
pub enum Direction {
    Decrypt,
    Encrypt,
}

#[expect(
    clippy::missing_inline_in_public_items,
    reason = "an inline hint on the PDF encryption and signing paths grows the fat-LTO signing wasm"
)]
pub fn aes_cbc(data: &mut [u8], key: &[u8], iv: [u8; BLOCK], direction: Direction) -> Option<()> {
    if !data.len().is_multiple_of(BLOCK) {
        return None;
    }
    let mut keys = expand_key(key)?;
    let outcome = cbc(data, &keys, iv, direction);
    wipe(keys.as_flattened_mut());
    outcome
}

/// # Errors
///
/// Returns [`ErrorCode::CipherError`] when the key is not 16, 24 or 32 bytes,
/// the IV is not 16 bytes, the ciphertext is not a multiple of 16 bytes, or the
/// PKCS#7 padding is invalid.
#[inline]
pub fn aes_cbc_decrypt(key: &[u8], iv: &[u8], ciphertext: &[u8]) -> Result<SecretBytes, Error> {
    if !matches!(key.len(), 16 | 24 | 32) {
        return Err(Error::new(
            ErrorCode::CipherError,
            "AES: invalid key length",
        ));
    }
    let initial = <[u8; BLOCK]>::try_from(iv)
        .map_err(|_error| Error::new(ErrorCode::CipherError, "AES-CBC: IV must be 16 bytes"))?;
    if !ciphertext.len().is_multiple_of(BLOCK) {
        return Err(Error::new(
            ErrorCode::CipherError,
            "AES-CBC: ciphertext must be multiple of 16 bytes",
        ));
    }
    let mut plaintext = SecretBytes::from_vec(ciphertext.to_vec());
    aes_cbc(plaintext.expose_mut(), key, initial, Direction::Decrypt).ok_or(Error::new(
        ErrorCode::CipherError,
        "AES: invalid key length",
    ))?;
    unpad_secret(&mut plaintext, BLOCK)?;
    Ok(plaintext)
}

fn cbc(
    data: &mut [u8],
    keys: &[[u8; BLOCK]],
    mut iv: [u8; BLOCK],
    direction: Direction,
) -> Option<()> {
    for chunk in data.as_chunks_mut::<BLOCK>().0 {
        let mut state = *chunk;
        match direction {
            Direction::Decrypt => {
                let ciphertext = state;
                decrypt_block(&mut state, keys)?;
                xor(&mut state, &iv);
                iv = ciphertext;
            }
            Direction::Encrypt => {
                xor(&mut state, &iv);
                encrypt_block(&mut state, keys)?;
                iv = state;
            }
        }
        chunk.copy_from_slice(&state);
    }
    Some(())
}

fn decrypt_block(state: &mut [u8; BLOCK], keys: &[[u8; BLOCK]]) -> Option<()> {
    let (last, remaining) = keys.split_last()?;
    let (first, middle) = remaining.split_first()?;
    xor(state, last);
    for key in middle.iter().rev() {
        shift_rows(state, Direction::Decrypt);
        substitute(state, &INVERSE);
        xor(state, key);
        mix_columns(state, Direction::Decrypt);
    }
    shift_rows(state, Direction::Decrypt);
    substitute(state, &INVERSE);
    xor(state, first);
    Some(())
}

fn encrypt_block(state: &mut [u8; BLOCK], keys: &[[u8; BLOCK]]) -> Option<()> {
    let (first, remaining) = keys.split_first()?;
    let (last, middle) = remaining.split_last()?;
    xor(state, first);
    for key in middle {
        substitute(state, &SBOX);
        shift_rows(state, Direction::Encrypt);
        mix_columns(state, Direction::Encrypt);
        xor(state, key);
    }
    substitute(state, &SBOX);
    shift_rows(state, Direction::Encrypt);
    xor(state, last);
    Some(())
}

fn expand_key(key: &[u8]) -> Option<Vec<[u8; BLOCK]>> {
    let (period, count) = match key.len() {
        16 => (4_usize, 44_usize),
        24 => (6, 52),
        32 => (8, 60),
        _ => return None,
    };
    let mut words = Vec::<[u8; 4]>::with_capacity(count);
    words.extend_from_slice(key.as_chunks::<4>().0);
    let mut rcon = 1_u8;
    for index in period..count {
        let mut word = *words.last()?;
        let phase = index.checked_rem(period)?;
        if phase == 0 {
            word.rotate_left(1);
            substitute(&mut word, &SBOX);
            *word.first_mut()? ^= rcon;
            rcon = xtime(rcon);
        } else if period == 8 && phase == 4 {
            substitute(&mut word, &SBOX);
        }
        xor(&mut word, words.get(index.saturating_sub(period))?);
        words.push(word);
    }
    let keys = words.as_flattened().as_chunks::<BLOCK>().0.to_vec();
    wipe(words.as_flattened_mut());
    Some(keys)
}

fn mix_columns(state: &mut [u8; BLOCK], direction: Direction) {
    for [a, b, c, d] in state.as_chunks_mut::<4>().0 {
        if matches!(direction, Direction::Decrypt) {
            let even = xtime(xtime(*a ^ *c));
            let odd = xtime(xtime(*b ^ *d));
            *a ^= even;
            *b ^= odd;
            *c ^= even;
            *d ^= odd;
        }
        let all = *a ^ *b ^ *c ^ *d;
        let first = *a;
        *a ^= all ^ xtime(*a ^ *b);
        *b ^= all ^ xtime(*b ^ *c);
        *c ^= all ^ xtime(*c ^ *d);
        *d ^= all ^ xtime(*d ^ first);
    }
}

fn shift_rows(state: &mut [u8; BLOCK], direction: Direction) {
    let input = *state;
    for (index, byte) in state.iter_mut().enumerate() {
        let offset = (index & 3) << 2_i32;
        let source = match direction {
            Direction::Decrypt => index.wrapping_sub(offset),
            Direction::Encrypt => index.wrapping_add(offset),
        };
        *byte = input.get(source & 15).copied().unwrap_or_default();
    }
}

fn substitute(state: &mut [u8], table: &[u8; 256]) {
    for byte in state {
        *byte = table.get(usize::from(*byte)).copied().unwrap_or_default();
    }
}

fn xor(state: &mut [u8], mask: &[u8]) {
    for (byte, &value) in state.iter_mut().zip(mask) {
        *byte ^= value;
    }
}

const fn xtime(byte: u8) -> u8 {
    (byte << 1_i32) ^ if byte & 0x80 == 0 { 0 } else { 0x1b }
}

#[cfg(test)]
mod tests {
    use super::{Direction, aes_cbc, aes_cbc_decrypt};
    use crate::error::ErrorCode;
    use crate::test_support::{hex, unhex};

    const IV: &str = "000102030405060708090a0b0c0d0e0f";
    const PLAINTEXT: &str = "6bc1bee22e409f96e93d7e117393172aae2d8a571e03ac9c9eb76fac45af8e51";

    #[test]
    fn sp_800_38a_cbc_vectors() {
        let cases = [
            (
                "2b7e151628aed2a6abf7158809cf4f3c",
                "7649abac8119b246cee98e9b12e9197d5086cb9b507219ee95db113a917678b2",
            ),
            (
                "8e73b0f7da0e6452c810f32b809079e562f8ead2522c6b7b",
                "4f021db243bc633d7178183a9fa071e8b4d9ada9ad7dedf4e5e738763f69145a",
            ),
            (
                "603deb1015ca71be2b73aef0857d77811f352c073b6108d72d9810a30914dff4",
                "f58c4c04d6e5f1ba779eabfb5f7bfbd69cfc4e967edb808d679f777bc6702c7d",
            ),
        ];
        let iv: [u8; 16] = unhex(IV).try_into().unwrap();
        for (key_hex, ciphertext) in cases {
            let key = unhex(key_hex);
            let mut data = unhex(ciphertext);
            aes_cbc(&mut data, &key, iv, Direction::Decrypt).unwrap();
            assert_eq!(hex(&data), PLAINTEXT);
            aes_cbc(&mut data, &key, iv, Direction::Encrypt).unwrap();
            assert_eq!(hex(&data), ciphertext);
        }
    }

    #[test]
    fn decrypt_unpads_and_validates() {
        let key = unhex("2b7e151628aed2a6abf7158809cf4f3c");
        let iv: [u8; 16] = unhex(IV).try_into().unwrap();
        let mut data =
            b"exactly fifteen\x01abc\x0d\x0d\x0d\x0d\x0d\x0d\x0d\x0d\x0d\x0d\x0d\x0d\x0d".to_vec();
        aes_cbc(&mut data, &key, iv, Direction::Encrypt).unwrap();
        let plaintext = aes_cbc_decrypt(&key, &iv, &data).unwrap();
        assert_eq!(plaintext.expose(), b"exactly fifteen\x01abc");
        let cases: [(&[u8], &[u8], &[u8]); 4] = [
            (&[0; 15], &[0; 16], &[0; 16]),
            (&key, &[0; 15], &[0; 16]),
            (&key, &[0; 16], &[0; 15]),
            (&key, &[0; 16], &[0; 16]),
        ];
        for (bad_key, bad_iv, ciphertext) in cases {
            let error = aes_cbc_decrypt(bad_key, bad_iv, ciphertext).unwrap_err();
            assert_eq!(error.code(), ErrorCode::CipherError);
        }
        assert!(aes_cbc(&mut [0; 15], &key, iv, Direction::Decrypt).is_none());
        assert!(aes_cbc(&mut [0; 16], &[0; 20], iv, Direction::Decrypt).is_none());
    }
}
