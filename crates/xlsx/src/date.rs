use alloc::format;

#[derive(Clone, Copy, Eq, PartialEq)]
pub(super) enum Epoch {
    Excel1900,
    Excel1904,
}

pub(super) fn custom_date(code: &str) -> bool {
    let mut chars = code.chars();
    let mut date = false;
    while let Some(ch) = chars.next() {
        match ch {
            '"' | '[' => {
                let end = if ch == '[' { ']' } else { '"' };
                let start = chars.as_str();
                if ch == '['
                    && let Some((token, _)) = start.split_once(']')
                    && ["h", "hh", "m", "mm", "s", "ss"]
                        .iter()
                        .any(|item| token.eq_ignore_ascii_case(item))
                {
                    return false;
                }
                for part in chars.by_ref() {
                    if part == end {
                        break;
                    }
                }
            }
            '\\' | '_' | '*' => {
                let _escaped = chars.next();
            }
            'y' | 'Y' | 'm' | 'M' | 'd' | 'D' | 'h' | 'H' | 's' | 'S' => date = true,
            _ => {}
        }
    }
    date
}

pub(super) fn leap_day_serial(value: &str) -> Option<String> {
    let tail = value.strip_prefix("1900-02-29")?;
    if tail.is_empty() {
        return Some(String::from("60"));
    }
    let time = tail.strip_prefix('T')?;
    let mut parts = time.split(':');
    let mut component = |limit| {
        let part = parts.next()?;
        if part.len() != 2 || !part.bytes().all(|byte| byte.is_ascii_digit()) {
            return None;
        }
        part.parse::<u64>().ok().filter(|&number| number < limit)
    };
    let seconds = component(24)?
        .checked_mul(3600)?
        .checked_add(component(60)?.checked_mul(60)?)?
        .checked_add(component(60)?)?;
    if parts.next().is_some() {
        return None;
    }
    let fraction = seconds.checked_mul(1_000_000_000)?.div_euclid(86400);
    let serial = format!("60.{fraction:09}");
    Some(
        serial
            .trim_end_matches('0')
            .trim_end_matches('.')
            .to_owned(),
    )
}

fn serial_parts(raw: &str) -> Option<(u32, u32)> {
    let value = raw.strip_prefix('+').unwrap_or(raw);
    let (mantissa, exponent) = match value.split_once(['e', 'E']) {
        Some((digits, power)) => (digits, power.parse::<i32>().ok()?),
        None => (value, 0_i32),
    };
    let (whole, fraction) = mantissa.split_once('.').unwrap_or((mantissa, ""));
    if whole.is_empty() && fraction.is_empty() {
        return None;
    }
    let mut point = i32::try_from(whole.len()).ok()?.checked_add(exponent)?;
    let mut days = 0_u32;
    let mut partial = 0_u64;
    let mut scale = 1_u64;
    for digit in whole.bytes().chain(fraction.bytes()) {
        if !digit.is_ascii_digit() {
            return None;
        }
        let number = digit.saturating_sub(b'0');
        point = point.saturating_sub(1);
        if point >= 0_i32 {
            if number != 0 {
                days = days.checked_add(
                    u32::from(number).checked_mul(10_u32.checked_pow(point.unsigned_abs())?)?,
                )?;
            }
        } else if point >= -13_i32 {
            scale = 10_u64.checked_pow(point.unsigned_abs())?;
            partial = partial.checked_mul(10)?.checked_add(u64::from(number))?;
        }
    }
    let seconds = partial
        .checked_mul(86_400)?
        .checked_add(scale.div_euclid(2))?
        .checked_div(scale)?;
    Some((
        days.checked_add(u32::from(seconds == 86_400))?,
        u32::try_from(seconds.rem_euclid(86_400)).ok()?,
    ))
}

fn calendar(serial: u32, epoch: Epoch) -> Option<(u32, u32, u32)> {
    let days = if epoch == Epoch::Excel1904 {
        serial.checked_add(1_462)?
    } else if serial == 60 {
        return Some((1900, 2, 29));
    } else {
        serial.checked_add(u32::from(serial < 60))?
    };
    if days > 2_958_465 {
        return None;
    }
    let shifted = days.checked_add(693_899)?;
    let era = shifted.div_euclid(146_097);
    let era_day = shifted.rem_euclid(146_097);
    let era_year = era_day
        .checked_sub(era_day.div_euclid(1460))?
        .checked_add(era_day.div_euclid(36_524))?
        .checked_sub(era_day.div_euclid(146_096))?
        .div_euclid(365);
    let doy = era_day.checked_sub(
        era_year
            .checked_mul(365)?
            .checked_add(era_year.div_euclid(4))?
            .checked_sub(era_year.div_euclid(100))?,
    )?;
    let march = doy.checked_mul(5)?.checked_add(2)?.div_euclid(153);
    let day = doy
        .checked_sub(march.checked_mul(153)?.checked_add(2)?.div_euclid(5))?
        .checked_add(1)?;
    let month = march.checked_add(2)?.rem_euclid(12).checked_add(1)?;
    let year = era
        .checked_mul(400)?
        .checked_add(era_year)?
        .checked_add(u32::from(month <= 2))?;
    Some((year, month, day))
}

pub(super) fn serial_date(raw: &str, epoch: Epoch) -> Option<String> {
    let (days, seconds) = serial_parts(raw.trim())?;
    let (year, month, day) = calendar(days, epoch)?;
    if seconds == 0 {
        return Some(format!("{year:04}-{month:02}-{day:02}"));
    }
    let hour = seconds.div_euclid(3600);
    let minute = seconds.div_euclid(60).rem_euclid(60);
    let second = seconds.rem_euclid(60);
    Some(format!(
        "{year:04}-{month:02}-{day:02}T{hour:02}:{minute:02}:{second:02}"
    ))
}

#[cfg(kani)]
mod proofs {
    use super::{Epoch, calendar};

    #[kani::proof]
    fn serial_calendar_boundaries() {
        let serial: u32 = kani::any();
        let mac: bool = kani::any();
        let limit = if mac { 2_957_003 } else { 2_958_465 };
        kani::assume(serial <= 61 || serial >= limit - 30);
        let date = calendar(
            serial,
            if mac {
                Epoch::Excel1904
            } else {
                Epoch::Excel1900
            },
        );
        assert_eq!(date.is_some(), serial <= limit);
        if let Some((year, month, day)) = date {
            if serial >= limit - 30 {
                assert_eq!((year, month, day), (9999, 12, 31 - (limit - serial)));
            } else {
                let base = if mac { serial + 1 } else { serial };
                let expected = match base {
                    0 => (1899, 12, 31),
                    1..=31 => (if mac { 1904 } else { 1900 }, 1, base),
                    32..=60 => (if mac { 1904 } else { 1900 }, 2, base - 31),
                    _ => (if mac { 1904 } else { 1900 }, 3, base - 60),
                };
                assert_eq!((year, month, day), expected);
            }
        }
        kani::cover!(date == Some((1900, 2, 29)));
        kani::cover!(date == Some((1904, 2, 29)));
        kani::cover!(date == Some((9999, 12, 31)));
        kani::cover!(date.is_none() && serial == u32::MAX);
    }
}
