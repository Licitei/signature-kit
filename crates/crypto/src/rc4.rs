use core::array;

#[expect(
    clippy::missing_inline_in_public_items,
    reason = "an inline hint on the PDF encryption and signing paths grows the fat-LTO signing wasm"
)]
pub fn rc4(data: &mut [u8], key: &[u8]) {
    let mut state: [u8; 256] = array::from_fn(|index| u8::try_from(index).unwrap_or(0));
    let mut right = 0_u8;
    for (left, &byte) in (0_u8..=u8::MAX).zip(key.iter().cycle()) {
        right = right
            .wrapping_add(state.get(usize::from(left)).copied().unwrap_or_default())
            .wrapping_add(byte);
        state.swap(usize::from(left), usize::from(right));
    }
    right = 0;
    let mut left = 0_u8;
    for byte in data {
        left = left.wrapping_add(1);
        right = right.wrapping_add(state.get(usize::from(left)).copied().unwrap_or_default());
        state.swap(usize::from(left), usize::from(right));
        let index = state
            .get(usize::from(left))
            .copied()
            .unwrap_or_default()
            .wrapping_add(state.get(usize::from(right)).copied().unwrap_or_default());
        *byte ^= state.get(usize::from(index)).copied().unwrap_or_default();
    }
}

#[cfg(test)]
mod tests {
    use super::rc4;
    use crate::test_support::hex;

    #[test]
    fn known_keystreams() {
        let cases: [(&[u8], &[u8], &str); 3] = [
            (b"Key", b"Plaintext", "bbf316e8d940af0ad3"),
            (b"Wiki", b"pedia", "1021bf0420"),
            (b"Secret", b"Attack at dawn", "45a01f645fc35b383552544b9bf5"),
        ];
        for (key, plaintext, expected) in cases {
            let mut data = plaintext.to_vec();
            rc4(&mut data, key);
            assert_eq!(hex(&data), expected);
            rc4(&mut data, key);
            assert_eq!(data, plaintext);
        }
    }
}
