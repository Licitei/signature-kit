use crate::decode::{Class, Tlv};
use crate::error::{Error, Reason};
use crate::value::string_content;

const SECONDS_PER_DAY: i64 = 86_400;

#[derive(Clone, Copy, Debug, Eq, Hash, PartialEq)]
#[non_exhaustive]
pub struct Time {
    pub millis: u16,
    pub seconds: i64,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
enum Fraction {
    Allow,
    Forbid,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub(crate) enum Year {
    Four,
    Two,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub(crate) struct Civil {
    pub(crate) day: u32,
    pub(crate) hour: u32,
    pub(crate) minute: u32,
    pub(crate) month: u32,
    pub(crate) second: u32,
    pub(crate) year: i64,
}

/// # Errors
///
/// Returns a structure error for another tag and a decode error for invalid content.
#[inline]
pub fn generalized_time(tlv: Tlv<'_>) -> Result<Time, Error> {
    parse_time(&string_content(tlv, 24)?, Year::Four, Fraction::Allow)
}

/// # Errors
///
/// Returns a structure error for another tag and a decode error for invalid content, missing
/// seconds, or fractional seconds.
#[inline]
pub fn strict_generalized_time(tlv: Tlv<'_>) -> Result<i64, Error> {
    parse_time(&string_content(tlv, 24)?, Year::Four, Fraction::Forbid).map(|value| value.seconds)
}

/// # Errors
///
/// Returns a structure error for another tag and a decode error for invalid content.
#[inline]
pub fn time(tlv: Tlv<'_>) -> Result<i64, Error> {
    match (tlv.class(), tlv.number()) {
        (Class::Universal, 23) => utc_time(tlv),
        (Class::Universal, 24) => generalized_time(tlv).map(|value| value.seconds),
        _ => Err(Error::new(Reason::UnexpectedTag)),
    }
}

/// # Errors
///
/// Returns a structure error for another tag and a decode error for invalid content.
#[inline]
pub fn utc_time(tlv: Tlv<'_>) -> Result<i64, Error> {
    parse_time(&string_content(tlv, 23)?, Year::Two, Fraction::Forbid).map(|value| value.seconds)
}

pub(crate) fn civil_from_seconds(seconds: i64) -> Option<Civil> {
    let days = seconds.div_euclid(SECONDS_PER_DAY);
    let of_day = u32::try_from(seconds.rem_euclid(SECONDS_PER_DAY)).ok()?;
    let shifted = days.checked_add(719_468)?;
    let era = shifted.div_euclid(146_097);
    let day_of_era = shifted.rem_euclid(146_097);
    let year_of_era = day_of_era
        .checked_sub(day_of_era.checked_div(1_460)?)?
        .checked_add(day_of_era.checked_div(36_524)?)?
        .checked_sub(day_of_era.checked_div(146_096)?)?
        .checked_div(365)?;
    let day_of_year = day_of_era.checked_sub(
        year_of_era
            .checked_mul(365)?
            .checked_add(year_of_era.checked_div(4)?)?
            .checked_sub(year_of_era.checked_div(100)?)?,
    )?;
    let shifted_month = day_of_year
        .checked_mul(5)?
        .checked_add(2)?
        .checked_div(153)?;
    let day = day_of_year
        .checked_sub(
            shifted_month
                .checked_mul(153)?
                .checked_add(2)?
                .checked_div(5)?,
        )?
        .checked_add(1)?;
    let month = if shifted_month < 10 {
        shifted_month.checked_add(3)?
    } else {
        shifted_month.checked_sub(9)?
    };
    let year = year_of_era
        .checked_add(era.checked_mul(400)?)?
        .checked_add(i64::from(month <= 2))?;
    Some(Civil {
        day: u32::try_from(day).ok()?,
        hour: of_day.checked_div(3_600)?,
        minute: of_day.rem_euclid(3_600).checked_div(60)?,
        month: u32::try_from(month).ok()?,
        second: of_day.rem_euclid(60),
        year,
    })
}

fn days_from_civil(year: i64, month: u32, day: u32) -> Option<i64> {
    let adjusted = if month <= 2 {
        year.checked_sub(1)?
    } else {
        year
    };
    let era = adjusted.div_euclid(400);
    let year_of_era = adjusted.rem_euclid(400);
    let shifted_month = i64::from(month.checked_add(9)?.rem_euclid(12));
    let day_of_year = shifted_month
        .checked_mul(153)?
        .checked_add(2)?
        .checked_div(5)?
        .checked_add(i64::from(day))?
        .checked_sub(1)?;
    let day_of_era = year_of_era
        .checked_mul(365)?
        .checked_add(year_of_era.checked_div(4)?)?
        .checked_sub(year_of_era.checked_div(100)?)?
        .checked_add(day_of_year)?;
    era.checked_mul(146_097)?
        .checked_add(day_of_era)?
        .checked_sub(719_468)
}

const fn days_in_month(year: i64, month: u32) -> u32 {
    match month {
        2 if year.rem_euclid(4) == 0
            && (year.rem_euclid(100) != 0 || year.rem_euclid(400) == 0) =>
        {
            29
        }
        2 => 28,
        4 | 6 | 9 | 11 => 30,
        _ => 31,
    }
}

fn digits(bytes: &[u8]) -> Option<u32> {
    bytes.iter().try_fold(0_u32, |value, byte| {
        byte.is_ascii_digit()
            .then(|| {
                value
                    .checked_mul(10)?
                    .checked_add(u32::from(byte.wrapping_sub(b'0')))
            })
            .flatten()
    })
}

fn parse_time(text: &[u8], year: Year, fraction: Fraction) -> Result<Time, Error> {
    parse_fields(text, year, fraction).ok_or(Error::new(Reason::InvalidTime))
}

fn parse_fields(text: &[u8], year_kind: Year, fraction_mode: Fraction) -> Option<Time> {
    let body = text.strip_suffix(b"Z")?;
    let year_len = match year_kind {
        Year::Four => 4,
        Year::Two => 2,
    };
    let (year_text, fields) = body.split_at_checked(year_len)?;
    let [m1, m2, d1, d2, h1, h2, n1, n2, s1, s2, rest @ ..] = fields else {
        return None;
    };
    let second = digits(&[*s1, *s2])?;
    let millis = match rest {
        [] => 0,
        [b'.', fraction @ ..]
            if fraction_mode == Fraction::Allow
                && !fraction.is_empty()
                && fraction.iter().all(u8::is_ascii_digit) =>
        {
            let scaled = fraction
                .iter()
                .chain(b"000")
                .take(3)
                .copied()
                .collect::<Vec<u8>>();
            u16::try_from(digits(&scaled)?).ok()?
        }
        _ => return None,
    };
    let raw_year = i64::from(digits(year_text)?);
    let year = match year_kind {
        Year::Four => raw_year,
        Year::Two if raw_year >= 50 => raw_year.checked_add(1_900)?,
        Year::Two => raw_year.checked_add(2_000)?,
    };
    let month = digits(&[*m1, *m2])?;
    let day = digits(&[*d1, *d2])?;
    let hour = digits(&[*h1, *h2])?;
    let minute = digits(&[*n1, *n2])?;
    if !(1..=12).contains(&month)
        || day < 1
        || day > days_in_month(year, month)
        || hour > 23
        || minute > 59
        || second > 59
    {
        return None;
    }
    let seconds = days_from_civil(year, month, day)?
        .checked_mul(SECONDS_PER_DAY)?
        .checked_add(i64::from(hour.checked_mul(3_600)?))?
        .checked_add(i64::from(minute.checked_mul(60)?))?
        .checked_add(i64::from(second))?;
    Some(Time { millis, seconds })
}
