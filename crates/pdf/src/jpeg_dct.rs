#![expect(
    clippy::arithmetic_side_effects,
    clippy::indexing_slicing,
    clippy::integer_division,
    clippy::integer_division_remainder_used,
    reason = "fixed 8 by 8 transforms use bounded sample and coefficient ranges"
)]

use core::array;

use crate::jpeg_decode::Block;
use crate::jpeg_tables::ZIGZAG;

const INVERSE: [[i32; 8]; 8] = [
    [1448, 2009, 1892, 1703, 1448, 1138, 784, 400],
    [1448, 1703, 784, -400, -1448, -2009, -1892, -1138],
    [1448, 1138, -784, -2009, -1448, 400, 1892, 1703],
    [1448, 400, -1892, -1138, 1448, 1703, -784, -2009],
    [1448, -400, -1892, 1138, 1448, -1703, -784, 2009],
    [1448, -1138, -784, 2009, -1448, -400, 1892, -1703],
    [1448, -1703, 784, 400, -1448, 2009, -1892, 1138],
    [1448, -2009, 1892, -1703, 1448, -1138, 784, -400],
];

const SIX: [[i32; 6]; 6] = [
    [1448, 1978, 1774, 1448, 1024, 530],
    [1448, 1448, 0, -1448, -2048, -1448],
    [1448, 530, -1774, -1448, 1024, 1978],
    [1448, -530, -1774, 1448, 1024, -1978],
    [1448, -1448, 0, 1448, -2048, 1448],
    [1448, -1978, 1774, -1448, 1024, -530],
];

const TWELVE: [[i32; 8]; 12] = [
    [1448, 2030, 1978, 1892, 1774, 1625, 1448, 1247],
    [1448, 1892, 1448, 784, 0, -784, -1448, -1892],
    [1448, 1625, 530, -784, -1774, -2030, -1448, -267],
    [1448, 1247, -530, -1892, -1774, -267, 1448, 2030],
    [1448, 784, -1448, -1892, 0, 1892, 1448, -784],
    [1448, 267, -1978, -784, 1774, 1247, -1448, -1625],
    [1448, -267, -1978, 784, 1774, -1247, -1448, 1625],
    [1448, -784, -1448, 1892, 0, -1892, 1448, 784],
    [1448, -1247, -530, 1892, -1774, 267, 1448, -2030],
    [1448, -1625, 530, 784, -1774, 2030, -1448, 267],
    [1448, -1892, 1448, -784, 0, 784, -1448, 1892],
    [1448, -2030, 1978, -1892, 1774, -1625, 1448, -1247],
];

const FORWARD_SCALE: [i32; 64] = [
    0x4000, 22725, 21407, 19266, 0x4000, 12873, 8867, 4520, 22725, 31521, 29692, 26722, 22725,
    17855, 12299, 6270, 21407, 29692, 27969, 25172, 21407, 16819, 11585, 5906, 19266, 26722, 25172,
    22654, 19266, 15137, 10426, 5315, 0x4000, 22725, 21407, 19266, 0x4000, 12873, 8867, 4520,
    12873, 17855, 16819, 15137, 12873, 10114, 6967, 3552, 8867, 12299, 11585, 10426, 8867, 6967,
    4799, 2446, 4520, 6270, 5906, 5315, 4520, 3552, 2446, 1247,
];

#[derive(Clone, Copy, Debug)]
pub(crate) struct Divisor {
    reciprocal: u32,
    step: u32,
}

impl Divisor {
    fn quantize(self, value: i32, minimum: i32) -> i16 {
        let numerator = (value.unsigned_abs() << 5_u32) + (self.step >> 1_u32);
        let product = u64::from(numerator) * u64::from(self.reciprocal);
        let estimate = u32::try_from(product >> 32_u32).unwrap_or_default();
        let rounded = estimate - u32::from(estimate * self.step > numerator);
        let signed = i32::try_from(rounded).unwrap_or_default() * value.signum();
        i16::try_from(signed.clamp(minimum, 1023)).unwrap_or_default()
    }
}

#[cfg(target_arch = "wasm32")]
pub(crate) fn inverse(block: &Block, quant: &[u8; 64]) -> Option<[u8; 64]> {
    let mut natural = [0_i32; 64];
    for ((&index, &coefficient), &step) in ZIGZAG.iter().zip(block).zip(quant) {
        let value = i32::from(coefficient) * i32::from(step);
        if !(-0x8000_i32..=0x7fff_i32).contains(&value) {
            return None;
        }
        natural[index] = value;
    }
    if natural[1..].iter().all(|&value| value == 0_i32) {
        return Some([sample((natural[0] + 4) >> 3); 64]);
    }

    let mut pass = [[0_i32; 8]; 8];
    for (row, values) in natural.as_chunks::<8>().0.iter().enumerate() {
        if values[1..].iter().all(|&value| value == 0_i32) {
            pass[row].fill((values[0] * 1_448_i32 + 2_048_i32) >> 12_i32);
        } else {
            for (target, weights) in pass[row].iter_mut().zip(INVERSE.iter()) {
                *target = (dot(values, weights) + 2_048_i32) >> 12_i32;
            }
        }
    }
    let mut output = [0; 64];
    for x in 0..8 {
        let column = pass.map(|row| row[x]);
        for (y, weights) in INVERSE.iter().enumerate() {
            output[y * 8 + x] = sample((dot(&column, weights) + 2048) >> 12);
        }
    }
    Some(output)
}

#[cfg(target_arch = "wasm32")]
fn dot(values: &[i32; 8], weights: &[i32; 8]) -> i32 {
    values
        .iter()
        .zip(weights)
        .map(|(value, weight)| value * weight)
        .sum()
}

#[cfg(not(target_arch = "wasm32"))]
pub(crate) fn inverse(block: &Block, quant: &[u8; 64]) -> Option<[u8; 64]> {
    inverse_box::<8>(block, quant)
}

pub(crate) fn inverse_three_quarters(block: &Block, quant: &[u8; 64]) -> Option<[u8; 64]> {
    inverse_box::<6>(block, quant)
}

pub(crate) fn inverse_half(block: &Block, quant: &[u8; 64]) -> Option<[u8; 64]> {
    inverse_box::<4>(block, quant)
}

pub(crate) fn inverse_quarter(block: &Block, quant: &[u8; 64]) -> Option<[u8; 64]> {
    inverse_box::<2>(block, quant)
}

pub(crate) fn inverse_eighth(block: &Block, quant: &[u8; 64]) -> Option<[u8; 64]> {
    inverse_box::<1>(block, quant)
}

pub(crate) fn inverse_six(block: &Block, quant: &[u8; 64]) -> Option<[u8; 144]> {
    inverse_cosine(block, quant, &SIX)
}

pub(crate) fn inverse_twelve(block: &Block, quant: &[u8; 64]) -> Option<[u8; 144]> {
    inverse_cosine(block, quant, &TWELVE)
}

fn inverse_cosine<const SIDE: usize, const TERMS: usize>(
    block: &Block,
    quant: &[u8; 64],
    basis: &[[i32; TERMS]; SIDE],
) -> Option<[u8; 144]> {
    let mut natural = [0_i32; 64];
    for ((&index, &coefficient), &step) in ZIGZAG.iter().zip(block).zip(quant) {
        let value = i32::from(coefficient) * i32::from(step);
        if !(-0x8000_i32..=0x7fff_i32).contains(&value) {
            return None;
        }
        natural[index] = value;
    }
    let mut output = [0; 144];
    if natural[1..].iter().all(|&value| value == 0_i32) {
        output[..SIDE * SIDE].fill(sample((natural[0] + 4_i32) >> 3_i32));
        return Some(output);
    }
    let mut rows = [[0_i32; SIDE]; TERMS];
    for (row, values) in rows.iter_mut().zip(natural.as_chunks::<8>().0) {
        for (target, weights) in row.iter_mut().zip(basis) {
            let sum: i32 = values
                .iter()
                .zip(weights)
                .map(|(value, weight)| value * weight)
                .sum();
            *target = (sum + 2_048_i32) >> 12_i32;
        }
    }
    for x in 0..SIDE {
        for (y, weights) in basis.iter().enumerate() {
            let sum: i32 = rows
                .iter()
                .zip(weights)
                .map(|(row, weight)| row[x] * weight)
                .sum();
            output[y * SIDE + x] = sample((sum + 2_048_i32) >> 12_i32);
        }
    }
    Some(output)
}

fn inverse_box<const SIDE: usize>(block: &Block, quant: &[u8; 64]) -> Option<[u8; 64]> {
    let dc = i32::from(block[0]) * i32::from(quant[0]);
    if !(-0x8000_i32..=0x7fff_i32).contains(&dc) {
        return None;
    }
    if SIDE == 1 || block[1..].iter().all(|&value| value == 0) {
        return Some([sample((dc + 4) >> 3); 64]);
    }
    let mut natural = [0_i32; 64];
    natural[0] = dc;
    for ((&index, &coefficient), &step) in ZIGZAG[1..].iter().zip(&block[1..]).zip(&quant[1..]) {
        if coefficient != 0 {
            let value = i32::from(coefficient) * i32::from(step);
            if !(-0x8000_i32..=0x7fff_i32).contains(&value) {
                return None;
            }
            natural[index] = value;
        }
    }
    let weights = const { box_weights::<SIDE>() };
    let mut horizontal = [[0_i32; SIDE]; 8];
    for (row, values) in horizontal.iter_mut().zip(natural.as_chunks::<8>().0) {
        if values.iter().any(|&value| value != 0_i32) {
            *row = inverse_axis(values, &weights);
        }
    }
    let mut output = [0; 64];
    for x in 0..SIDE {
        let vertical = inverse_axis(&horizontal.map(|row| row[x]), &weights);
        for (y, value) in vertical.into_iter().enumerate() {
            output[y * SIDE + x] = sample(value);
        }
    }
    Some(output)
}

fn inverse_axis<const SIDE: usize>(values: &[i32; 8], basis: &[[i32; 8]; SIDE]) -> [i32; SIDE] {
    let &[dc, one, two, three, four, five, six, seven] = values;
    let dc_term = dc * 1_448_i32;
    if values[1..].iter().all(|&value| value == 0_i32) {
        return [(dc_term + 2_048_i32) >> 12_i32; SIDE];
    }
    let mut output = [0_i32; SIDE];
    for (position, &[_, first, second, third, fourth, fifth, sixth, seventh]) in
        basis.iter().take(SIDE / 2).enumerate()
    {
        let even = dc_term + two * second + four * fourth + six * sixth;
        let odd = one * first + three * third + five * fifth + seven * seventh;
        output[position] = (even + odd + 2_048_i32) >> 12_i32;
        output[SIDE - 1 - position] = (even - odd + 2_048_i32) >> 12_i32;
    }
    output
}

const fn box_weights<const SIDE: usize>() -> [[i32; 8]; SIDE] {
    let mut basis = [[0_i32; 8]; SIDE];
    let mut position = 0;
    while position < SIDE {
        let mut frequency = 0;
        while frequency < 8 {
            let left = position * 8;
            let right = left + 8;
            let mut index = left / SIDE;
            let mut weight = 0_i32;
            while index * SIDE < right {
                let start = index * SIDE;
                let end = start + SIDE;
                let inner_left = if left > start { left } else { start };
                let inner_right = if right < end { right } else { end };
                let coverage = [
                    0_i32, 1_i32, 2_i32, 3_i32, 4_i32, 5_i32, 6_i32, 7_i32, 8_i32,
                ][inner_right - inner_left];
                weight += coverage * INVERSE[index][frequency];
                index += 1;
            }
            basis[position][frequency] = ((weight.abs() + 4_i32) >> 3_i32) * weight.signum();
            frequency += 1;
        }
        position += 1;
    }
    basis
}

fn sample(value: i32) -> u8 {
    u8::try_from((value + 128).clamp(0, 255)).unwrap_or_default()
}

pub(crate) fn divisors(quant: &[u8; 64]) -> [Divisor; 64] {
    array::from_fn(|index| {
        let scaled =
            (i32::from(quant[index]) * FORWARD_SCALE[ZIGZAG[index]] * 8_i32 + 32_i32) >> 6_i32;
        let step = u32::try_from(scaled).unwrap_or(1);
        Divisor {
            reciprocal: u32::MAX / step + 1,
            step,
        }
    })
}

pub(crate) fn forward(samples: &[u8; 64], divisors: &[Divisor; 64]) -> Block {
    let first = samples[0];
    if samples[1..].iter().all(|&value| value == first) {
        let mut block = [0; 64];
        block[0] = divisors[0].quantize((i32::from(first) - 128_i32) << 9_u32, -1024);
        return block;
    }
    let mut transformed = [[0_i32; 8]; 8];
    for (row, samples_row) in transformed.iter_mut().zip(samples.as_chunks::<8>().0) {
        *row = butterfly(samples_row.map(|value| (i32::from(value) - 128_i32) << 3_i32));
    }
    let mut natural = [0_i32; 64];
    for x in 0..8 {
        for (y, value) in butterfly(transformed.map(|row| row[x]))
            .into_iter()
            .enumerate()
        {
            natural[y * 8 + x] = value;
        }
    }
    array::from_fn(|index| {
        let value = natural[ZIGZAG[index]];
        if value == 0_i32 {
            return 0;
        }
        let minimum = if index == 0 { -1_024_i32 } else { -1_023_i32 };
        divisors[index].quantize(value, minimum)
    })
}

const fn butterfly([x0, x1, x2, x3, x4, x5, x6, x7]: [i32; 8]) -> [i32; 8] {
    let a0 = x0 + x7;
    let a1 = x1 + x6;
    let a2 = x2 + x5;
    let a3 = x3 + x4;
    let a4 = x3 - x4;
    let a5 = x2 - x5;
    let a6 = x1 - x6;
    let a7 = x0 - x7;
    let b0 = a0 + a3;
    let b1 = a1 + a2;
    let b2 = a1 - a2;
    let b3 = a0 - a3;
    let even = fixed(b2 + b3, 2896);
    let odd0 = a4 + a5;
    let odd1 = a5 + a6;
    let odd2 = a6 + a7;
    let rotation = fixed(odd0 - odd2, 1567);
    let low = fixed(odd0, 2217) + rotation;
    let high = fixed(odd2, 5352) + rotation;
    let mid = fixed(odd1, 2896);
    let plus = a7 + mid;
    let minus = a7 - mid;
    [
        b0 + b1,
        plus + high,
        b3 + even,
        minus - low,
        b0 - b1,
        minus + low,
        b3 - even,
        plus - high,
    ]
}

const fn fixed(value: i32, factor: i32) -> i32 {
    (value * factor + 2048) >> 12
}
