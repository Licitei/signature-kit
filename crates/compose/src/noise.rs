use crate::blue::BLUE;

const OCTAVE_WEIGHTS: [f64; 6] = [0.5, 0.25, 0.125, 0.062_5, 0.031_25, 0.015_625];

pub(crate) fn blue(column: usize, row: usize) -> f64 {
    let index = (row & 63).wrapping_shl(6) | (column & 63);
    (f64::from(BLUE.get(index).copied().unwrap_or(127)) + 0.5_f64) / 256.0_f64
}

pub(crate) fn fbm(x: f64, y: f64, seed: u32, octaves: u8) -> f64 {
    let mut total = 0.0_f64;
    let mut weight = 0.0_f64;
    let mut frequency = 1.0_f64;
    for (octave, amplitude) in (0_u32..)
        .zip(OCTAVE_WEIGHTS)
        .take(usize::from(octaves.max(1)))
    {
        total += amplitude * value(x * frequency, y * frequency, seed.wrapping_add(octave));
        weight += amplitude;
        frequency *= 2.0_f64;
    }
    total / weight
}

#[expect(
    clippy::as_conversions,
    clippy::cast_possible_truncation,
    reason = "float to integer casts saturate, which is the wanted lattice wrap for noise"
)]
const fn lattice(value: f64) -> i32 {
    value as i32
}

fn hash(x: i32, y: i32, seed: u32) -> f64 {
    let mut state = seed ^ 0x9e37_79b9;
    for word in [x, y] {
        state ^= u32::from_le_bytes(word.to_le_bytes());
        state = state.wrapping_mul(0x85eb_ca6b);
        state ^= state >> 13_u32;
        state = state.wrapping_mul(0xc2b2_ae35);
        state ^= state >> 16_u32;
    }
    f64::from(state >> 8_u32) / 16_777_216.0_f64
}

pub(crate) fn value(x: f64, y: f64, seed: u32) -> f64 {
    let (floor_x, floor_y) = (x.floor(), y.floor());
    let (cell_x, cell_y) = (lattice(floor_x), lattice(floor_y));
    let ease = |step: f64| step * step * step * (step * (step * 6.0_f64 - 15.0_f64) + 10.0_f64);
    let (tx, ty) = (ease(x - floor_x), ease(y - floor_y));
    let corner = |dx: i32, dy: i32| hash(cell_x.wrapping_add(dx), cell_y.wrapping_add(dy), seed);
    let top = corner(0_i32, 0_i32) + (corner(1_i32, 0_i32) - corner(0_i32, 0_i32)) * tx;
    let bottom = corner(0_i32, 1_i32) + (corner(1_i32, 1_i32) - corner(0_i32, 1_i32)) * tx;
    top + (bottom - top) * ty
}
