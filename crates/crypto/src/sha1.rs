use crate::block::Blocks;
use crate::secret::wipe;

const INITIAL: [u32; 5] = [
    0x6745_2301,
    0xefcd_ab89,
    0x98ba_dcfe,
    0x1032_5476,
    0xc3d2_e1f0,
];

#[derive(Clone, Debug)]
#[non_exhaustive]
pub struct Sha1 {
    blocks: Blocks<64>,
    state: [u32; 5],
}

impl Sha1 {
    #[inline]
    #[must_use]
    pub fn finish(&mut self) -> [u8; 20] {
        let bits = self.blocks.length().wrapping_mul(8).to_be_bytes();
        let state = &mut self.state;
        self.blocks
            .finish(bits.get(8..).unwrap_or_default(), |block| {
                compress(state, block);
            });
        let digest = encode(&self.state);
        self.wipe();
        *self = Self::new();
        digest
    }

    #[inline]
    #[must_use]
    pub const fn new() -> Self {
        Self {
            blocks: Blocks::new(),
            state: INITIAL,
        }
    }

    #[inline]
    pub fn update(&mut self, data: &[u8]) {
        let state = &mut self.state;
        self.blocks.update(data, |block| compress(state, block));
    }

    pub(crate) fn wipe(&mut self) {
        self.blocks.wipe();
        wipe(&mut self.state);
    }
}

impl Default for Sha1 {
    #[inline]
    fn default() -> Self {
        Self::new()
    }
}

#[inline(never)]
fn compress(state: &mut [u32; 5], block: &[u8; 64]) {
    let mut words = [0_u32; 80];
    for (word, chunk) in words.iter_mut().zip(block.as_chunks::<4>().0) {
        *word = u32::from_be_bytes(*chunk);
    }
    for index in 16_usize..80 {
        let get = |back| words.get(index.saturating_sub(back)).copied().unwrap_or(0);
        let word = (get(3) ^ get(8) ^ get(14) ^ get(16)).rotate_left(1);
        if let Some(slot) = words.get_mut(index) {
            *slot = word;
        }
    }
    let [mut a, mut b, mut c, mut d, mut e] = *state;
    for (index, word) in words.into_iter().enumerate() {
        let (mix, constant) = match index {
            0..=19 => ((b & c) | (!b & d), 0x5a82_7999_u32),
            20..=39 => (b ^ c ^ d, 0x6ed9_eba1),
            40..=59 => ((b & c) | (b & d) | (c & d), 0x8f1b_bcdc),
            _ => (b ^ c ^ d, 0xca62_c1d6),
        };
        let next = a
            .rotate_left(5)
            .wrapping_add(mix)
            .wrapping_add(e)
            .wrapping_add(constant)
            .wrapping_add(word);
        [a, b, c, d, e] = [next, a, b.rotate_left(30), c, d];
    }
    for (slot, word) in state.iter_mut().zip([a, b, c, d, e]) {
        *slot = slot.wrapping_add(word);
    }
}

fn encode(state: &[u32; 5]) -> [u8; 20] {
    let mut digest = [0_u8; 20];
    for (slot, word) in digest.as_chunks_mut::<4>().0.iter_mut().zip(state) {
        *slot = word.to_be_bytes();
    }
    digest
}

#[inline]
#[must_use]
pub fn sha1(data: &[u8]) -> [u8; 20] {
    let mut hasher = Sha1::new();
    hasher.update(data);
    hasher.finish()
}

#[inline]
#[must_use]
pub fn sha1_iterate(digest: [u8; 20], count: u64) -> [u8; 20] {
    let mut block = [0_u8; 64];
    if let Some(slot) = block.first_chunk_mut::<20>() {
        *slot = digest;
    }
    if let Some(slot) = block.get_mut(20) {
        *slot = 0x80;
    }
    if let Some(slot) = block.last_chunk_mut::<2>() {
        *slot = 160_u16.to_be_bytes();
    }
    for _ in 0..count {
        let mut state = INITIAL;
        compress(&mut state, &block);
        if let Some(slot) = block.first_chunk_mut::<20>() {
            *slot = encode(&state);
        }
    }
    let result = block.first_chunk::<20>().copied().unwrap_or_default();
    wipe(&mut block);
    result
}

#[cfg(test)]
mod tests {
    use super::{Sha1, sha1, sha1_iterate};
    use crate::test_support::hex;

    #[test]
    fn fips_180_vectors() {
        assert_eq!(
            hex(&sha1(b"abc")),
            "a9993e364706816aba3e25717850c26c9cd0d89d"
        );
        assert_eq!(hex(&sha1(b"")), "da39a3ee5e6b4b0d3255bfef95601890afd80709");
        assert_eq!(
            hex(&sha1(
                b"abcdbcdecdefdefgefghfghighijhijkijkljklmklmnlmnomnopnopq"
            )),
            "84983e441c3bd26ebaae4aa1f95129e5e54670f1"
        );
        let mut hasher = Sha1::new();
        let chunk = [b'a'; 1000];
        for _ in 0_u32..1000 {
            hasher.update(&chunk);
        }
        assert_eq!(
            hex(&hasher.finish()),
            "34aa973cd4c4daa4f61eeb2bdbad27316534016f"
        );
    }

    #[test]
    fn incremental_matches_one_shot_at_every_split() {
        let data: Vec<u8> = (0_u8..=200).collect();
        let expected = sha1(&data);
        for split in 0..data.len() {
            let (head, tail) = data.split_at(split);
            let mut hasher = Sha1::new();
            hasher.update(head);
            hasher.update(tail);
            assert_eq!(hasher.finish(), expected, "split {split}");
        }
    }

    #[test]
    fn iterate_matches_repeated_hashing() {
        let mut expected = sha1(b"seed");
        let start = expected;
        for _ in 0_u32..37 {
            expected = sha1(&expected);
        }
        assert_eq!(sha1_iterate(start, 37), expected);
        assert_eq!(sha1_iterate(start, 0), start);
    }
}
