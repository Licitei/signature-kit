const POLYNOMIAL: u32 = 0xEDB8_8320;
const CRC32_TABLE: [u32; 16] = build_table();

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub struct Crc32Hasher {
    state: u32,
}

impl Crc32Hasher {
    #[inline]
    #[must_use]
    pub const fn finalize(self) -> u32 {
        self.state ^ 0xFFFF_FFFF
    }

    #[inline]
    #[must_use]
    pub const fn new() -> Self {
        Self { state: 0xFFFF_FFFF }
    }

    #[inline]
    pub fn update(&mut self, data: &[u8]) {
        let mut hash = self.state;
        for &byte in data {
            hash ^= u32::from(byte);
            let low = usize::from(u8::try_from(hash & 0x0F).unwrap_or(0));
            hash = CRC32_TABLE.get(low).copied().unwrap_or(0) ^ (hash >> 4_i32);
            let high = usize::from(u8::try_from(hash & 0x0F).unwrap_or(0));
            hash = CRC32_TABLE.get(high).copied().unwrap_or(0) ^ (hash >> 4_i32);
        }
        self.state = hash;
    }
}

impl Default for Crc32Hasher {
    #[inline]
    fn default() -> Self {
        Self::new()
    }
}

#[expect(
    clippy::indexing_slicing,
    reason = "const table builder bounds index to 0..16"
)]
const fn build_table() -> [u32; 16] {
    let mut table = [0_u32; 16];
    let mut index = 0_usize;
    while index < 16 {
        let mut value = match index {
            0..=15 => {
                #[expect(
                    clippy::as_conversions,
                    clippy::cast_possible_truncation,
                    reason = "loop bound guarantees index is within 0..=15"
                )]
                {
                    index as u32
                }
            }
            _ => 0,
        };
        let mut bit = 0_u8;
        while bit < 4 {
            value = if value & 1 == 0 {
                value >> 1_i32
            } else {
                POLYNOMIAL ^ (value >> 1_i32)
            };
            bit = bit.saturating_add(1);
        }
        table[index] = value;
        index = index.saturating_add(1);
    }
    table
}

#[inline]
#[must_use]
pub fn crc32(data: &[u8]) -> u32 {
    let mut hasher = Crc32Hasher::new();
    hasher.update(data);
    hasher.finalize()
}
