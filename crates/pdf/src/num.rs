pub(crate) use signature_kit_font::{parse_decimal, read_u16, read_u32};

use core::cmp::Ordering;
use core::fmt;
use core::str;

const FIXED_SCALES: [u64; 9] = [
    1,
    10,
    100,
    1_000,
    10_000,
    100_000,
    1_000_000,
    10_000_000,
    100_000_000,
];
const INSERTION_LIMIT: usize = 24;

#[derive(Clone, Copy, Debug)]
pub struct Fixed {
    decimals: u8,
    value: f64,
}

impl fmt::Display for Fixed {
    #[inline]
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        let decimals = usize::from(self.decimals).min(8);
        let scale = FIXED_SCALES.get(decimals).copied().unwrap_or(1);
        let value = if self.value.is_finite() {
            self.value
        } else {
            0.0_f64
        };
        let magnitude = value.abs();
        let (mut whole, mut frac, nonzero) = if magnitude >= 1.0e10_f64 {
            let rounded = round_scaled_exact(magnitude, 1);
            (rounded, 0_u64, rounded > 0)
        } else {
            let scaled = round_scaled_exact(magnitude, scale);
            (
                scaled.checked_div(scale).unwrap_or(0),
                scaled.checked_rem(scale).unwrap_or(0),
                scaled > 0,
            )
        };
        let mut buffer = [0_u8; 32];
        let mut cursor = buffer.len();
        let mut push = |byte: u8| {
            cursor = cursor.saturating_sub(1);
            if let Some(slot) = buffer.get_mut(cursor) {
                *slot = byte;
            }
        };
        if decimals > 0 {
            for _ in 0..decimals {
                let digit = u8::try_from(frac.checked_rem(10).unwrap_or(0)).unwrap_or(0);
                push(b'0'.saturating_add(digit));
                frac = frac.checked_div(10).unwrap_or(0);
            }
            push(b'.');
        }
        loop {
            let digit = u8::try_from(whole.checked_rem(10).unwrap_or(0)).unwrap_or(0);
            push(b'0'.saturating_add(digit));
            whole = whole.checked_div(10).unwrap_or(0);
            if whole == 0 {
                break;
            }
        }
        if value < 0.0_f64 && nonzero {
            push(b'-');
        }
        let slice = buffer.get(cursor..).unwrap_or(&[]);
        f.write_str(str::from_utf8(slice).unwrap_or("0"))
    }
}

#[must_use]
#[inline]
pub const fn fixed(value: f64, decimals: u8) -> Fixed {
    Fixed { decimals, value }
}

fn round_scaled_exact(magnitude: f64, scale: u64) -> u64 {
    let bits = magnitude.to_bits();
    let exp_bits = u32::try_from((bits >> 52_u32) & 0x7ff).unwrap_or(0);
    let frac_bits = bits & 0x000f_ffff_ffff_ffff;
    if exp_bits == 0 && frac_bits == 0 {
        return 0;
    }
    let (mantissa, exp): (u128, i32) = if exp_bits == 0 {
        (u128::from(frac_bits), -1074)
    } else {
        let exponent = i32::try_from(exp_bits)
            .unwrap_or(0_i32)
            .saturating_sub(1075_i32);
        (u128::from(frac_bits | (1_u64 << 52_u32)), exponent)
    };
    let product = mantissa.saturating_mul(u128::from(scale));
    let rounded = if exp >= 0_i32 {
        u32::try_from(exp)
            .ok()
            .and_then(|shift| product.checked_shl(shift))
            .unwrap_or(u128::MAX)
    } else {
        let shift = exp.unsigned_abs();
        if shift >= 81 {
            0
        } else {
            let quotient = product >> shift;
            let half = 1_u128 << shift.saturating_sub(1);
            let mask = (1_u128 << shift).saturating_sub(1);
            let remainder = product & mask;
            if remainder > half || (remainder == half && (quotient & 1) == 1) {
                quotient.saturating_add(1)
            } else {
                quotient
            }
        }
    };
    u64::try_from(rounded).unwrap_or(u64::MAX)
}

const _: () = assert!(
    usize::BITS >= u32::BITS,
    "usize must be at least 32 bits wide"
);

#[expect(
    clippy::as_conversions,
    reason = "usize is at least 32 bits wide, asserted at compile time above"
)]
#[expect(
    clippy::missing_inline_in_public_items,
    reason = "release LTO chooses inlining across the internal Rust boundary"
)]
pub fn widen<T>(value: T) -> usize
where
    T: Into<u32>,
{
    value.into() as usize
}

pub(crate) fn fold_char(ch: char) -> char {
    if ch.is_ascii() {
        return ch.to_ascii_lowercase();
    }
    let code = u32::from(ch);
    match code {
        0x00C0..=0x00D6 | 0x00D8..=0x00DE => {
            char::from_u32(code.saturating_add(0x20)).unwrap_or(ch)
        }
        _ => ch,
    }
}

pub(crate) fn fold_string(text: &str) -> String {
    text.chars().map(fold_char).collect()
}

#[expect(
    clippy::as_conversions,
    clippy::cast_precision_loss,
    reason = "counts and offsets stay far below 2^52, where f64 is exact"
)]
pub(crate) const fn usize_to_f64(value: usize) -> f64 {
    value as f64
}

#[expect(
    clippy::as_conversions,
    clippy::cast_precision_loss,
    reason = "PDF numbers beyond 2^53 are approximations by definition"
)]
#[must_use]
#[expect(
    clippy::missing_inline_in_public_items,
    reason = "release LTO chooses inlining across the internal Rust boundary"
)]
pub const fn u64_to_f64(value: u64) -> f64 {
    value as f64
}

#[expect(
    clippy::as_conversions,
    clippy::cast_precision_loss,
    reason = "PDF numbers beyond 2^53 are approximations by definition"
)]
pub(crate) const fn i64_to_f64(value: i64) -> f64 {
    value as f64
}

#[expect(
    clippy::as_conversions,
    clippy::cast_possible_truncation,
    clippy::cast_sign_loss,
    reason = "float to integer casts saturate and map NaN to zero, which is the wanted behaviour for untrusted numbers"
)]
pub(crate) const fn f64_to_usize(value: f64) -> usize {
    value as usize
}

#[expect(
    clippy::as_conversions,
    clippy::cast_possible_truncation,
    reason = "float to integer casts saturate and map NaN to zero, which is the wanted behaviour for untrusted numbers"
)]
pub(crate) const fn f64_to_i64(value: f64) -> i64 {
    value as i64
}

#[expect(
    clippy::as_conversions,
    clippy::cast_possible_truncation,
    reason = "display lists store coordinates in single precision on purpose; out-of-range values saturate to infinity"
)]
pub(crate) const fn f64_to_f32(value: f64) -> f32 {
    value as f32
}

#[expect(
    clippy::as_conversions,
    clippy::cast_possible_truncation,
    clippy::cast_sign_loss,
    reason = "float to integer casts saturate and map NaN to zero, which is the wanted behaviour for colour channels"
)]
pub(crate) const fn unit_to_u8(value: f64) -> u8 {
    (value * 255.0 + 0.5) as u8
}

pub(crate) const fn bounded(value: f64, low: f64, high: f64) -> f64 {
    value.max(low).min(high)
}

#[inline(never)]
pub fn sort_total<T>(items: &mut [T], compare: &dyn Fn(&T, &T) -> Ordering) {
    let len = items.len();
    if len <= 1 {
        return;
    }
    let depth = usize::try_from(usize::BITS.saturating_sub(len.leading_zeros()))
        .unwrap_or(0)
        .saturating_mul(2);
    introsort(items, depth, compare);
}

fn insertion_sort<T>(items: &mut [T], compare: &dyn Fn(&T, &T) -> Ordering) {
    for index in 1..items.len() {
        let mut pos = index;
        while pos > 0 {
            let prev = pos.saturating_sub(1);
            let should_swap = items
                .get(prev)
                .zip(items.get(pos))
                .is_some_and(|(left, right)| compare(left, right).is_gt());
            if !should_swap {
                break;
            }
            items.swap(prev, pos);
            pos = prev;
        }
    }
}

fn partition<T>(slice: &mut [T], compare: &dyn Fn(&T, &T) -> Ordering) -> usize {
    let last = slice.len().saturating_sub(1);
    let mid = last >> 1_u32;
    if slice
        .get(mid)
        .zip(slice.first())
        .is_some_and(|(middle, first)| compare(middle, first).is_lt())
    {
        slice.swap(0, mid);
    }
    if slice
        .get(last)
        .zip(slice.first())
        .is_some_and(|(end, first)| compare(end, first).is_lt())
    {
        slice.swap(0, last);
    }
    if slice
        .get(last)
        .zip(slice.get(mid))
        .is_some_and(|(end, middle)| compare(end, middle).is_lt())
    {
        slice.swap(mid, last);
    }
    slice.swap(0, mid);
    let Some((pivot, rest)) = slice.split_first_mut() else {
        return 0;
    };
    let mut left = 0_usize;
    let mut right = rest.len();
    loop {
        while let Some(elem) = rest.get(left) {
            if !compare(elem, pivot).is_lt() {
                break;
            }
            left = left.saturating_add(1);
        }
        while right > left {
            let next = right.saturating_sub(1);
            if !rest
                .get(next)
                .is_some_and(|elem| compare(elem, pivot).is_gt())
            {
                break;
            }
            right = next;
        }
        if left >= right {
            break;
        }
        right = right.saturating_sub(1);
        rest.swap(left, right);
        left = left.saturating_add(1);
    }
    slice.swap(0, left);
    left
}

fn introsort<T>(mut slice: &mut [T], mut depth: usize, compare: &dyn Fn(&T, &T) -> Ordering) {
    while slice.len() > INSERTION_LIMIT {
        if depth == 0 {
            heapsort(slice, compare);
            return;
        }
        depth = depth.saturating_sub(1);
        let pivot = partition(slice, compare);
        let (left, right_with_pivot) = slice.split_at_mut(pivot);
        let right = right_with_pivot.get_mut(1..).unwrap_or_default();
        if left.len() <= right.len() {
            introsort(left, depth, compare);
            slice = right;
        } else {
            introsort(right, depth, compare);
            slice = left;
        }
    }
    insertion_sort(slice, compare);
}

fn heapsort<T>(items: &mut [T], compare: &dyn Fn(&T, &T) -> Ordering) {
    let len = items.len();
    for root in (0..len >> 1_u32).rev() {
        sift_down(items, root, len, compare);
    }
    for end in (1..len).rev() {
        items.swap(0, end);
        sift_down(items, 0, end, compare);
    }
}

fn sift_down<T>(
    items: &mut [T],
    mut root: usize,
    end: usize,
    compare: &dyn Fn(&T, &T) -> Ordering,
) {
    loop {
        let left = root.saturating_mul(2).saturating_add(1);
        if left >= end {
            return;
        }
        let right = left.saturating_add(1);
        let child = match (items.get(left), items.get(right)) {
            (Some(low), Some(high)) if right < end && compare(high, low).is_gt() => right,
            _ => left,
        };
        let Some((parent, larger)) = items.get(root).zip(items.get(child)) else {
            return;
        };
        if !compare(larger, parent).is_gt() {
            return;
        }
        items.swap(root, child);
        root = child;
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use core::iter;

    #[test]
    fn sort_total_matches_the_standard_sort() {
        let mut state = 0x9e37_79b9_u32;
        for len in 0..200_usize {
            let mut values: Vec<u32> = iter::repeat_with(|| {
                state = state.wrapping_mul(1_664_525).wrapping_add(1_013_904_223);
                state >> 24_u32
            })
            .take(len)
            .collect();
            let mut expected = values.clone();
            expected.sort_unstable();
            sort_total(&mut values, &Ord::cmp);
            assert_eq!(values, expected);
        }
    }

    #[test]
    fn fixed_formats_without_float_fmt() {
        assert_eq!(format!("{}", fixed(0.0, 4)), "0.0000");
        assert_eq!(format!("{}", fixed(-0.0, 3)), "0.000");
        assert_eq!(format!("{}", fixed(-0.0001, 3)), "0.000");
        assert_eq!(format!("{}", fixed(-12.3456, 3)), "-12.346");
        assert_eq!(format!("{}", fixed(595.2756, 4)), "595.2756");
        assert_eq!(format!("{}", fixed(12.6, 0)), "13");
        assert_eq!(format!("{}", fixed(f64::NAN, 2)), "0.00");
    }

    #[test]
    fn sort_total_adversarial_distributions_floats_and_no_quadratic_blowup() {
        use core::cell::Cell;

        let lengths = [0_usize, 1, 2, 23, 24, 25, 26, 512, 4_096];
        for len in lengths {
            let all_equal = vec![42_u32; len];
            let reverse: Vec<u32> = (0..len)
                .rev()
                .map(|val| u32::try_from(val).unwrap())
                .collect();
            let organ_pipe: Vec<u32> = (0..len)
                .map(|idx| {
                    let half = len >> 1_u32;
                    let val = if idx < half {
                        idx
                    } else {
                        len.saturating_sub(idx)
                    };
                    u32::try_from(val).unwrap()
                })
                .collect();
            let sawtooth: Vec<u32> = (0..len)
                .map(|idx| u32::try_from(idx.rem_euclid(17)).unwrap())
                .collect();
            let mut killer: Vec<u32> = (0..len).map(|val| u32::try_from(val).unwrap()).collect();
            let mut cursor = 0_usize;
            while cursor.saturating_add(2) < len {
                let mid = cursor.saturating_add(len.saturating_sub(cursor) >> 1_u32);
                killer.swap(cursor, mid);
                cursor = cursor.saturating_add(1);
            }

            for (name, sample) in [
                ("all_equal", all_equal),
                ("reverse", reverse),
                ("organ_pipe", organ_pipe),
                ("sawtooth", sawtooth),
                ("anti_qsort", killer),
            ] {
                let mut actual = sample.clone();
                let mut expected = sample;
                expected.sort_unstable();
                let comparisons = Cell::new(0_usize);
                sort_total(&mut actual, &|left, right| {
                    comparisons.set(comparisons.get().saturating_add(1));
                    left.cmp(right)
                });
                assert_eq!(actual, expected, "{name} len={len}");
                if len == 4_096 {
                    assert!(
                        comparisons.get() <= 4_096 * 40,
                        "quadratic blowup on {name}: {} comparisons",
                        comparisons.get()
                    );
                }
            }
        }

        let specials = [
            f64::NAN,
            -f64::NAN,
            f64::INFINITY,
            f64::NEG_INFINITY,
            -0.0_f64,
            0.0_f64,
            -1.0_f64,
            1.0_f64,
            f64::MIN_POSITIVE,
            -f64::MIN_POSITIVE,
            f64::MIN,
            f64::MAX,
        ];
        for len in [0_usize, 1, 2, 23, 24, 25, 26, 256] {
            let mut actual: Vec<f64> = (0..len)
                .map(|idx| specials[idx.rem_euclid(specials.len())])
                .collect();
            let mut expected = actual.clone();
            expected.sort_by(f64::total_cmp);
            sort_total(&mut actual, &f64::total_cmp);
            let actual_bits: Vec<u64> = actual.iter().map(|val| val.to_bits()).collect();
            let expected_bits: Vec<u64> = expected.iter().map(|val| val.to_bits()).collect();
            assert_eq!(actual_bits, expected_bits, "f64 total_cmp len={len}");
        }

        for heap_len in [0_usize, 1, 2, 3, 4, 7, 8, 15, 16, 127, 128] {
            let mut heap_probe: Vec<u32> = (0..heap_len)
                .rev()
                .map(|val| u32::try_from(val).unwrap())
                .collect();
            let mut heap_expected = heap_probe.clone();
            heap_expected.sort_unstable();
            heapsort(&mut heap_probe, &Ord::cmp);
            assert_eq!(heap_probe, heap_expected, "heapsort len={heap_len}");
        }
    }
}
