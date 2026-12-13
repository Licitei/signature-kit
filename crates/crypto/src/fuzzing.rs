use crate::aes::aes_cbc_decrypt;
use crate::des::des_ede3_cbc_decrypt;
use crate::hash::Hash;
use crate::kdf::{KdfBudget, Pkcs12Purpose, pbkdf2, pkcs12_kdf};
use crate::padding::unpad_pkcs7;
use crate::rc2::rc2_cbc_decrypt;

const HASHES: [Hash; 4] = [Hash::Sha1, Hash::Sha256, Hash::Sha384, Hash::Sha512];
const PURPOSES: [Pkcs12Purpose; 3] = [Pkcs12Purpose::Iv, Pkcs12Purpose::Key, Pkcs12Purpose::Mac];

#[inline]
#[must_use]
pub fn decrypt(data: &[u8]) -> usize {
    let Some((&selector, input)) = data.split_first() else {
        return 0;
    };
    let key_len = usize::from(selector & 0x3f);
    let (key, rest) = input.split_at_checked(key_len).unwrap_or((input, &[]));
    let iv_len = if selector & 0x40 == 0 { 8 } else { 16 };
    let (iv, ciphertext) = rest.split_at_checked(iv_len).unwrap_or((rest, &[]));
    let bits = u16::from_be_bytes([selector >> 6_u32, key.first().copied().unwrap_or_default()]);
    let outputs = [
        aes_cbc_decrypt(key, iv, ciphertext).map(|plain| plain.len()),
        des_ede3_cbc_decrypt(key, iv, ciphertext).map(|plain| plain.len()),
        rc2_cbc_decrypt(key, bits, iv, ciphertext).map(|plain| plain.len()),
        unpad_pkcs7(ciphertext, usize::from(selector)).map(<[u8]>::len),
    ];
    outputs
        .into_iter()
        .map(Result::unwrap_or_default)
        .fold(0, usize::wrapping_add)
}

#[inline]
#[must_use]
pub fn derive(data: &[u8]) -> usize {
    let Some((&selector, rest)) = data.split_first() else {
        return 0;
    };
    let hash = HASHES
        .get(usize::from(selector & 3))
        .copied()
        .unwrap_or(Hash::Sha1);
    let purpose = PURPOSES
        .get(usize::from((selector >> 2_u32) & 3))
        .copied()
        .unwrap_or(Pkcs12Purpose::Key);
    let iterations = u64::from(selector >> 4_u32);
    let split = usize::from(rest.first().copied().unwrap_or_default());
    let (password, salt) = rest.split_at_checked(split).unwrap_or((rest, &[]));
    let key_len = salt.len().min(200);
    let mut budget = KdfBudget::new(64);
    let first = pbkdf2(hash, password, salt, iterations, key_len, &mut budget)
        .map(|key| key.len())
        .unwrap_or_default();
    let second = pkcs12_kdf(
        hash,
        password,
        salt,
        iterations,
        purpose,
        key_len,
        &mut budget,
    )
    .map(|key| key.len())
    .unwrap_or_default();
    first.wrapping_add(second)
}

#[cfg(test)]
mod tests {
    use super::{decrypt, derive};

    #[test]
    fn arbitrary_inputs_do_not_panic() {
        let mut state = 0x9e37_79b9_7f4a_7c15_u64;
        for length in 0_usize..600 {
            let mut bytes = Vec::with_capacity(length);
            for _ in 0..length {
                state ^= state << 13_u32;
                state ^= state >> 7_u32;
                state ^= state << 17_u32;
                bytes.push(state.to_le_bytes()[0]);
            }
            let _decrypted = decrypt(&bytes);
            let _derived = derive(&bytes);
        }
    }
}
