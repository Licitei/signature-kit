use crate::block::{Blocks, padded};
use crate::secret::wipe;
#[cfg(feature = "trace")]
use signature_kit_trace::{self as trace, Counter, Span};

macro_rules! round {
    ([$a:ident, $b:ident, $c:ident, $d:ident, $e:ident, $f:ident, $g:ident, $h:ident],
     $constant:expr, $word:expr, $previous:ident,
     [$s2a:expr, $s2b:expr, $s2c:expr], [$s3a:expr, $s3b:expr, $s3c:expr]) => {
        let temp = $h
            .wrapping_add($constant)
            .wrapping_add($word)
            .wrapping_add($g ^ ($e & ($f ^ $g)))
            .wrapping_add(
                (($e.rotate_right($s3c) ^ $e).rotate_right($s3b) ^ $e).rotate_right($s3a),
            );
        $d = $d.wrapping_add(temp);
        let pair = $a ^ $b;
        $h = temp.wrapping_add($b ^ (pair & $previous)).wrapping_add(
            (($a.rotate_right($s2c) ^ $a).rotate_right($s2b) ^ $a).rotate_right($s2a),
        );
        $previous = pair;
    };
}

macro_rules! sha2 {
    ($name:ident, $compress:ident, $compress_words:ident, $blocks:ident, $word:ty, $length:ty, $block:literal, $size:literal, $state_size:literal, $rounds:literal,
     $constants:ident, [$s0a:expr, $s0b:expr, $s0c:expr], [$s1a:expr, $s1b:expr, $s1c:expr],
     [$s2a:expr, $s2b:expr, $s2c:expr], [$s3a:expr, $s3b:expr, $s3c:expr]) => {
        #[inline(never)]
        fn $compress(hash: &mut [$word; 8], block: &[u8; $block]) {
            let mut words = [0; 16];
            for (word, chunk) in words.iter_mut().zip(block.as_chunks::<$size>().0) {
                *word = <$word>::from_be_bytes(*chunk);
            }
            $compress_words(hash, &words);
        }

        #[inline(never)]
        fn $compress_words(hash: &mut [$word; 8], block: &[$word; 16]) {
            let mut words = [0; $rounds];
            for (word, &value) in words.iter_mut().zip(block) {
                *word = value;
            }
            for index in 16_usize..$rounds {
                let get = |back| words.get(index.saturating_sub(back)).copied().unwrap_or(0);
                let x = get(15);
                let y = get(2);
                let first = (x.rotate_right($s0b) ^ x).rotate_right($s0a) ^ (x >> $s0c);
                let second = (y.rotate_right($s1b) ^ y).rotate_right($s1a) ^ (y >> $s1c);
                let word = get(16)
                    .wrapping_add(first)
                    .wrapping_add(get(7))
                    .wrapping_add(second);
                if let Some(slot) = words.get_mut(index) {
                    *slot = word;
                }
            }
            let [
                mut a,
                mut b,
                mut c,
                mut d,
                mut e,
                mut f,
                mut word_g,
                mut word_h,
            ] = *hash;
            let mut previous = b ^ c;
            for (word_pair, constant_pair) in words
                .as_chunks::<2>()
                .0
                .iter()
                .zip($constants.as_chunks::<2>().0)
            {
                let [first_word, second_word] = *word_pair;
                let [first_constant, second_constant] = *constant_pair;
                round!(
                    [a, b, c, d, e, f, word_g, word_h],
                    first_constant,
                    first_word,
                    previous,
                    [$s2a, $s2b, $s2c],
                    [$s3a, $s3b, $s3c]
                );
                round!(
                    [word_h, a, b, c, d, e, f, word_g],
                    second_constant,
                    second_word,
                    previous,
                    [$s2a, $s2b, $s2c],
                    [$s3a, $s3b, $s3c]
                );
                [a, b, c, d, e, f, word_g, word_h] = [word_g, word_h, a, b, c, d, e, f];
            }
            for (slot, word) in hash.iter_mut().zip([a, b, c, d, e, f, word_g, word_h]) {
                *slot = slot.wrapping_add(word);
            }
        }

        #[inline]
        #[must_use]
        pub fn $blocks(state: &mut [u8; $state_size], input: &[u8]) -> bool {
            let (encoded, _) = state.as_chunks_mut::<$size>();
            let (input_blocks, remainder) = input.as_chunks::<$block>();
            let mut words = [0; 8];
            if !remainder.is_empty() {
                return false;
            }
            for (slot, bytes) in words.iter_mut().zip(encoded.iter()) {
                *slot = <$word>::from_be_bytes(*bytes);
            }
            for block in input_blocks {
                $compress(&mut words, block);
            }
            for (bytes, word) in encoded.iter_mut().zip(words) {
                *bytes = word.to_be_bytes();
            }
            true
        }

        fn $name(parts: &[&[u8]], mut hash: [$word; 8]) -> [$word; 8] {
            let mut compress = |block: &[u8; $block]| $compress(&mut hash, block);
            let size = parts
                .iter()
                .map(|part| part.len())
                .fold(0_usize, usize::saturating_add);
            let bits = <$length>::try_from(size).unwrap_or(0).wrapping_mul(8);
            let mut tail = [0_u8; $block];
            let mut used = 0_usize;
            for &part in parts {
                let mut next = part;
                if used != 0 {
                    let space = tail.len().saturating_sub(used).min(part.len());
                    if let Some((head, rest)) = part.split_at_checked(space) {
                        if let Some(slot) = tail.get_mut(used..used.saturating_add(space)) {
                            slot.copy_from_slice(head);
                        }
                        used = used.saturating_add(space);
                        if used < $block {
                            continue;
                        }
                        compress(&tail);
                        next = rest;
                    }
                }
                let (blocks, remaining) = next.as_chunks::<$block>();
                for block in blocks {
                    compress(block);
                }
                used = remaining.len();
                if let Some(slot) = tail.get_mut(..used) {
                    slot.copy_from_slice(remaining);
                }
            }
            let padding = padded(
                tail.get(..used).unwrap_or_default(),
                $block,
                &bits.to_be_bytes(),
            );
            for block in padding.as_chunks::<$block>().0 {
                compress(block);
            }
            hash
        }
    };
}

const SHA256_CONSTANTS: [u32; 64] = [
    0x428a_2f98,
    0x7137_4491,
    0xb5c0_fbcf,
    0xe9b5_dba5,
    0x3956_c25b,
    0x59f1_11f1,
    0x923f_82a4,
    0xab1c_5ed5,
    0xd807_aa98,
    0x1283_5b01,
    0x2431_85be,
    0x550c_7dc3,
    0x72be_5d74,
    0x80de_b1fe,
    0x9bdc_06a7,
    0xc19b_f174,
    0xe49b_69c1,
    0xefbe_4786,
    0x0fc1_9dc6,
    0x240c_a1cc,
    0x2de9_2c6f,
    0x4a74_84aa,
    0x5cb0_a9dc,
    0x76f9_88da,
    0x983e_5152,
    0xa831_c66d,
    0xb003_27c8,
    0xbf59_7fc7,
    0xc6e0_0bf3,
    0xd5a7_9147,
    0x06ca_6351,
    0x1429_2967,
    0x27b7_0a85,
    0x2e1b_2138,
    0x4d2c_6dfc,
    0x5338_0d13,
    0x650a_7354,
    0x766a_0abb,
    0x81c2_c92e,
    0x9272_2c85,
    0xa2bf_e8a1,
    0xa81a_664b,
    0xc24b_8b70,
    0xc76c_51a3,
    0xd192_e819,
    0xd699_0624,
    0xf40e_3585,
    0x106a_a070,
    0x19a4_c116,
    0x1e37_6c08,
    0x2748_774c,
    0x34b0_bcb5,
    0x391c_0cb3,
    0x4ed8_aa4a,
    0x5b9c_ca4f,
    0x682e_6ff3,
    0x748f_82ee,
    0x78a5_636f,
    0x84c8_7814,
    0x8cc7_0208,
    0x90be_fffa,
    0xa450_6ceb,
    0xbef9_a3f7,
    0xc671_78f2,
];

const SHA512_CONSTANTS: [u64; 80] = [
    0x428a_2f98_d728_ae22,
    0x7137_4491_23ef_65cd,
    0xb5c0_fbcf_ec4d_3b2f,
    0xe9b5_dba5_8189_dbbc,
    0x3956_c25b_f348_b538,
    0x59f1_11f1_b605_d019,
    0x923f_82a4_af19_4f9b,
    0xab1c_5ed5_da6d_8118,
    0xd807_aa98_a303_0242,
    0x1283_5b01_4570_6fbe,
    0x2431_85be_4ee4_b28c,
    0x550c_7dc3_d5ff_b4e2,
    0x72be_5d74_f27b_896f,
    0x80de_b1fe_3b16_96b1,
    0x9bdc_06a7_25c7_1235,
    0xc19b_f174_cf69_2694,
    0xe49b_69c1_9ef1_4ad2,
    0xefbe_4786_384f_25e3,
    0x0fc1_9dc6_8b8c_d5b5,
    0x240c_a1cc_77ac_9c65,
    0x2de9_2c6f_592b_0275,
    0x4a74_84aa_6ea6_e483,
    0x5cb0_a9dc_bd41_fbd4,
    0x76f9_88da_8311_53b5,
    0x983e_5152_ee66_dfab,
    0xa831_c66d_2db4_3210,
    0xb003_27c8_98fb_213f,
    0xbf59_7fc7_beef_0ee4,
    0xc6e0_0bf3_3da8_8fc2,
    0xd5a7_9147_930a_a725,
    0x06ca_6351_e003_826f,
    0x1429_2967_0a0e_6e70,
    0x27b7_0a85_46d2_2ffc,
    0x2e1b_2138_5c26_c926,
    0x4d2c_6dfc_5ac4_2aed,
    0x5338_0d13_9d95_b3df,
    0x650a_7354_8baf_63de,
    0x766a_0abb_3c77_b2a8,
    0x81c2_c92e_47ed_aee6,
    0x9272_2c85_1482_353b,
    0xa2bf_e8a1_4cf1_0364,
    0xa81a_664b_bc42_3001,
    0xc24b_8b70_d0f8_9791,
    0xc76c_51a3_0654_be30,
    0xd192_e819_d6ef_5218,
    0xd699_0624_5565_a910,
    0xf40e_3585_5771_202a,
    0x106a_a070_32bb_d1b8,
    0x19a4_c116_b8d2_d0c8,
    0x1e37_6c08_5141_ab53,
    0x2748_774c_df8e_eb99,
    0x34b0_bcb5_e19b_48a8,
    0x391c_0cb3_c5c9_5a63,
    0x4ed8_aa4a_e341_8acb,
    0x5b9c_ca4f_7763_e373,
    0x682e_6ff3_d6b2_b8a3,
    0x748f_82ee_5def_b2fc,
    0x78a5_636f_4317_2f60,
    0x84c8_7814_a1f0_ab72,
    0x8cc7_0208_1a64_39ec,
    0x90be_fffa_2363_1e28,
    0xa450_6ceb_de82_bde9,
    0xbef9_a3f7_b2c6_7915,
    0xc671_78f2_e372_532b,
    0xca27_3ece_ea26_619c,
    0xd186_b8c7_21c0_c207,
    0xeada_7dd6_cde0_eb1e,
    0xf57d_4f7f_ee6e_d178,
    0x06f0_67aa_7217_6fba,
    0x0a63_7dc5_a2c8_98a6,
    0x113f_9804_bef9_0dae,
    0x1b71_0b35_131c_471b,
    0x28db_77f5_2304_7d84,
    0x32ca_ab7b_40c7_2493,
    0x3c9e_be0a_15c9_bebc,
    0x431d_67c4_9c10_0d4c,
    0x4cc5_d4be_cb3e_42b6,
    0x597f_299c_fc65_7e2a,
    0x5fcb_6fab_3ad6_faec,
    0x6c44_198c_4a47_5817,
];

const SHA256_INITIAL: [u32; 8] = [
    0x6a09_e667,
    0xbb67_ae85,
    0x3c6e_f372,
    0xa54f_f53a,
    0x510e_527f,
    0x9b05_688c,
    0x1f83_d9ab,
    0x5be0_cd19,
];

const SHA384_INITIAL: [u64; 8] = [
    0xcbbb_9d5d_c105_9ed8,
    0x629a_292a_367c_d507,
    0x9159_015a_3070_dd17,
    0x152f_ecd8_f70e_5939,
    0x6733_2667_ffc0_0b31,
    0x8eb4_4a87_6858_1511,
    0xdb0c_2e0d_64f9_8fa7,
    0x47b5_481d_befa_4fa4,
];

const SHA512_INITIAL: [u64; 8] = [
    0x6a09_e667_f3bc_c908,
    0xbb67_ae85_84ca_a73b,
    0x3c6e_f372_fe94_f82b,
    0xa54f_f53a_5f1d_36f1,
    0x510e_527f_ade6_82d1,
    0x9b05_688c_2b3e_6c1f,
    0x1f83_d9ab_fb41_bd6b,
    0x5be0_cd19_137e_2179,
];

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
#[non_exhaustive]
pub enum Sha512Variant {
    Sha384,
    Sha512,
}

#[derive(Clone, Debug)]
pub(crate) struct Sha256 {
    blocks: Blocks<64>,
    state: [u32; 8],
}

impl Sha256 {
    pub(crate) fn finish(&mut self, out: &mut [u8]) {
        let bits = self.blocks.length().wrapping_mul(8).to_be_bytes();
        let state = &mut self.state;
        self.blocks
            .finish(bits.get(8..).unwrap_or_default(), |block| {
                sha256_compress(state, block);
            });
        for (slot, word) in out.as_chunks_mut::<4>().0.iter_mut().zip(self.state) {
            *slot = word.to_be_bytes();
        }
        self.state.fill(0);
    }

    pub(crate) const fn new() -> Self {
        Self {
            blocks: Blocks::new(),
            state: SHA256_INITIAL,
        }
    }

    pub(crate) const fn state(&self) -> [u32; 8] {
        self.state
    }

    pub(crate) fn update(&mut self, data: &[u8]) {
        let state = &mut self.state;
        self.blocks
            .update(data, |block| sha256_compress(state, block));
    }

    pub(crate) fn wipe(&mut self) {
        self.blocks.wipe();
        self.state.fill(0);
    }
}

#[derive(Clone, Debug)]
pub(crate) struct Sha512 {
    blocks: Blocks<128>,
    state: [u64; 8],
}

impl Sha512 {
    pub(crate) fn finish(&mut self, out: &mut [u8]) {
        let bits = self.blocks.length().wrapping_mul(8).to_be_bytes();
        let state = &mut self.state;
        self.blocks
            .finish(&bits, |block| sha512_compress(state, block));
        for (slot, word) in out.as_chunks_mut::<8>().0.iter_mut().zip(self.state) {
            *slot = word.to_be_bytes();
        }
        self.state.fill(0);
    }

    pub(crate) const fn new(variant: Sha512Variant) -> Self {
        Self {
            blocks: Blocks::new(),
            state: match variant {
                Sha512Variant::Sha384 => SHA384_INITIAL,
                Sha512Variant::Sha512 => SHA512_INITIAL,
            },
        }
    }

    pub(crate) fn update(&mut self, data: &[u8]) {
        let state = &mut self.state;
        self.blocks
            .update(data, |block| sha512_compress(state, block));
    }

    pub(crate) fn wipe(&mut self) {
        self.blocks.wipe();
        self.state.fill(0);
    }
}

sha2!(
    sha256_words,
    sha256_compress,
    sha256_compress_words,
    sha256_blocks,
    u32,
    u64,
    64,
    4,
    32,
    64,
    SHA256_CONSTANTS,
    [7, 11, 3_u32],
    [17, 2, 10_u32],
    [2, 11, 9_u32],
    [6, 5, 14_u32]
);
sha2!(
    sha512_words,
    sha512_compress,
    sha512_compress_words,
    sha512_blocks,
    u64,
    u128,
    128,
    8,
    64,
    80,
    SHA512_CONSTANTS,
    [1, 7, 7_u32],
    [19, 42, 6_u32],
    [28, 6, 5_u32],
    [14, 4, 23_u32]
);

#[must_use]
pub fn sha256(data: &[u8]) -> [u8; 32] {
    sha256_parts(&[data])
}

#[inline(never)]
#[must_use]
pub fn sha256_parts(parts: &[&[u8]]) -> [u8; 32] {
    #[cfg(feature = "trace")]
    let trace = trace::span(Span::CryptoDigest);
    #[cfg(feature = "trace")]
    trace.count(
        Counter::Bytes,
        parts
            .iter()
            .fold(0_usize, |total, part| total.saturating_add(part.len())),
    );
    let words = sha256_words(parts, SHA256_INITIAL);
    let mut digest = [0_u8; 32];
    for (slot, word) in digest.as_chunks_mut::<4>().0.iter_mut().zip(words) {
        slot.copy_from_slice(&word.to_be_bytes());
    }
    digest
}

#[must_use]
pub fn sha512(data: &[u8], variant: Sha512Variant) -> Vec<u8> {
    sha512_parts(&[data], variant)
}

#[inline(never)]
#[must_use]
pub fn sha512_parts(parts: &[&[u8]], variant: Sha512Variant) -> Vec<u8> {
    #[cfg(feature = "trace")]
    let trace = trace::span(Span::CryptoDigest);
    #[cfg(feature = "trace")]
    trace.count(
        Counter::Bytes,
        parts
            .iter()
            .fold(0_usize, |total, part| total.saturating_add(part.len())),
    );
    let (initial, words) = match variant {
        Sha512Variant::Sha384 => (SHA384_INITIAL, 6),
        Sha512Variant::Sha512 => (SHA512_INITIAL, 8),
    };
    sha512_words(parts, initial)
        .into_iter()
        .take(words)
        .flat_map(u64::to_be_bytes)
        .collect()
}

pub(crate) fn sha256_hmac_iterate(
    inner: &[u32; 8],
    outer: &[u32; 8],
    output: &mut [u8],
    count: u64,
) {
    let mut block = [0_u32; 16];
    let mut sum = [0_u32; 8];
    for (slot, chunk) in sum.iter_mut().zip(output.as_chunks::<4>().0) {
        *slot = u32::from_be_bytes(*chunk);
    }
    if let Some(head) = block.first_chunk_mut::<8>() {
        *head = sum;
    }
    if let Some(slot) = block.get_mut(8) {
        *slot = 0x8000_0000;
    }
    if let Some(slot) = block.last_mut() {
        *slot = 768;
    }
    for _ in 0..count {
        let mut state = *inner;
        sha256_compress_words(&mut state, &block);
        if let Some(head) = block.first_chunk_mut::<8>() {
            *head = state;
        }
        state = *outer;
        sha256_compress_words(&mut state, &block);
        if let Some(head) = block.first_chunk_mut::<8>() {
            *head = state;
        }
        for (slot, word) in sum.iter_mut().zip(state) {
            *slot ^= word;
        }
    }
    for (slot, word) in output.as_chunks_mut::<4>().0.iter_mut().zip(sum) {
        *slot = word.to_be_bytes();
    }
    wipe(&mut block);
    wipe(&mut sum);
}

pub(crate) fn sha256_iterate(digest: &mut [u8], count: u64) {
    let mut block = [0_u32; 16];
    for (slot, chunk) in block.iter_mut().zip(digest.as_chunks::<4>().0) {
        *slot = u32::from_be_bytes(*chunk);
    }
    if let Some(slot) = block.get_mut(8) {
        *slot = 0x8000_0000;
    }
    if let Some(slot) = block.last_mut() {
        *slot = 256;
    }
    for _ in 0..count {
        let mut state = SHA256_INITIAL;
        sha256_compress_words(&mut state, &block);
        if let Some(head) = block.first_chunk_mut::<8>() {
            *head = state;
        }
    }
    for (slot, word) in digest.as_chunks_mut::<4>().0.iter_mut().zip(block) {
        *slot = word.to_be_bytes();
    }
    wipe(&mut block);
}

pub(crate) fn sha512_iterate(digest: &mut [u8], variant: Sha512Variant, count: u64) {
    let (initial, size, bits) = match variant {
        Sha512Variant::Sha384 => (SHA384_INITIAL, 48_usize, 384_u16),
        Sha512Variant::Sha512 => (SHA512_INITIAL, 64, 512),
    };
    let mut block = [0_u8; 128];
    for (slot, &byte) in block.iter_mut().zip(digest.iter()).take(size) {
        *slot = byte;
    }
    if let Some(slot) = block.get_mut(size) {
        *slot = 0x80;
    }
    if let Some(slot) = block.last_chunk_mut::<2>() {
        *slot = bits.to_be_bytes();
    }
    let words = size.checked_div(8).unwrap_or_default();
    for _ in 0..count {
        let mut state = initial;
        sha512_compress(&mut state, &block);
        for (slot, word) in block
            .as_chunks_mut::<8>()
            .0
            .iter_mut()
            .zip(state)
            .take(words)
        {
            *slot = word.to_be_bytes();
        }
    }
    for (slot, &byte) in digest.iter_mut().zip(&block).take(size) {
        *slot = byte;
    }
    wipe(&mut block);
}

#[cfg(test)]
mod tests {
    use super::{Sha512Variant, sha256, sha256_blocks, sha512, sha512_blocks};
    use crate::test_support::hex;

    const TWO_BLOCK_256: &[u8] = b"abcdbcdecdefdefgefghfghighijhijkijkljklmklmnlmnomnopnopq";
    const TWO_BLOCK_512: &[u8] = b"abcdefghbcdefghicdefghijdefghijkefghijklfghijklmghijklmnhijklmnoijklmnopjklmnopqklmnopqrlmnopqrsmnopqrstnopqrstu";

    #[test]
    fn fips_180_sha256_vectors() {
        assert_eq!(
            hex(&sha256(b"abc")),
            "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad"
        );
        assert_eq!(
            hex(&sha256(b"")),
            "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855"
        );
        assert_eq!(
            hex(&sha256(TWO_BLOCK_256)),
            "248d6a61d20638b8e5c026930c3e6039a33ce45964ff2167f6ecedd419db06c1"
        );
    }

    #[test]
    fn fips_180_sha384_vectors() {
        assert_eq!(
            hex(&sha512(b"abc", Sha512Variant::Sha384)),
            "cb00753f45a35e8bb5a03d699ac65007272c32ab0eded1631a8b605a43ff5bed8086072ba1e7cc2358baeca134c825a7"
        );
        assert_eq!(
            hex(&sha512(b"", Sha512Variant::Sha384)),
            "38b060a751ac96384cd9327eb1b1e36a21fdb71114be07434c0cc7bf63f6e1da274edebfe76f65fbd51ad2f14898b95b"
        );
        assert_eq!(
            hex(&sha512(TWO_BLOCK_512, Sha512Variant::Sha384)),
            "09330c33f71147e83d192fc782cd1b4753111b173b3b05d22fa08086e3b0f712fcc7c71a557e2db966c3e9fa91746039"
        );
    }

    #[test]
    fn fips_180_sha512_vectors() {
        assert_eq!(
            hex(&sha512(b"abc", Sha512Variant::Sha512)),
            "ddaf35a193617abacc417349ae20413112e6fa4e89a97ea20a9eeee64b55d39a2192992a274fc1a836ba3c23a3feebbd454d4423643ce80e2a9ac94fa54ca49f"
        );
        assert_eq!(
            hex(&sha512(TWO_BLOCK_512, Sha512Variant::Sha512)),
            "8e959b75dae313da8cf4f72814fc143f8f7779c6eb9f7fa17299aeadb6889018501d289e4900f7e4331b99dec4b5433ac7d329eeb6dd26545e96e55b874be909"
        );
    }

    #[test]
    fn block_state_rejects_partial_input() {
        let mut state = [0_u8; 32];
        assert!(!sha256_blocks(&mut state, &[0; 63]));
        let mut wide = [0_u8; 64];
        assert!(!sha512_blocks(&mut wide, &[0; 127]));
        assert!(sha512_blocks(&mut wide, &[]));
    }
}
