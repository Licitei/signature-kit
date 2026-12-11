const MIN_YEAR: u16 = 1980;
const MAX_YEAR: u16 = 2107;
const UNIX_1980_01_01: i64 = 315_532_800;
const UNIX_2107_12_31_23_59_58: i64 = 4_354_819_198;
const SECONDS_PER_DAY: i64 = 86_400;

#[derive(Clone, Copy, Debug, Eq, Hash, PartialEq)]
pub struct DosDateTime {
    date: u16,
    time: u16,
}

impl DosDateTime {
    pub const EPOCH: Self = Self {
        date: 0x0021,
        time: 0x0000,
    };

    #[inline]
    #[must_use]
    pub const fn dos_date(self) -> u16 {
        self.date
    }

    #[inline]
    #[must_use]
    pub const fn dos_time(self) -> u16 {
        self.time
    }

    #[inline]
    #[must_use]
    pub const fn from_dos_parts(date: u16, time: u16) -> Self {
        Self { date, time }
    }

    #[must_use]
    #[expect(
        clippy::missing_inline_in_public_items,
        reason = "civil calendar conversion is not a hot-path function"
    )]
    pub fn from_unix_timestamp(unix_seconds: i64) -> Self {
        let clamped = unix_seconds.clamp(UNIX_1980_01_01, UNIX_2107_12_31_23_59_58);
        let clamped_u64 = u64::try_from(clamped).unwrap_or(0);
        let secs_per_day = u64::try_from(SECONDS_PER_DAY).unwrap_or(86_400);
        let days = u32::try_from(clamped_u64.div_euclid(secs_per_day)).unwrap_or(0);
        let secs_of_day = u32::try_from(clamped_u64.rem_euclid(secs_per_day)).unwrap_or(0);
        let (year, month, day) = civil_from_days(days);
        let hour = u8::try_from(secs_of_day.div_euclid(3_600)).unwrap_or(0);
        let rem_hour = secs_of_day.rem_euclid(3_600);
        let minute = u8::try_from(rem_hour.div_euclid(60)).unwrap_or(0);
        let second = u8::try_from(rem_hour.rem_euclid(60)).unwrap_or(0);
        Self::new(year, month, day, hour, minute, second).unwrap_or(Self::EPOCH)
    }

    #[inline]
    #[must_use]
    pub fn new(year: u16, month: u8, day: u8, hour: u8, minute: u8, second: u8) -> Option<Self> {
        if !(MIN_YEAR..=MAX_YEAR).contains(&year) {
            return None;
        }
        if !(1..=12).contains(&month) {
            return None;
        }
        if day < 1 || day > days_in_month(year, month) {
            return None;
        }
        if hour > 23 || minute > 59 || second > 59 {
            return None;
        }
        let dos_year = year.saturating_sub(MIN_YEAR);
        let date = (dos_year << 9_i32) | (u16::from(month) << 5_i32) | u16::from(day);
        let time =
            (u16::from(hour) << 11_i32) | (u16::from(minute) << 5_i32) | u16::from(second >> 1_i32);
        Some(Self { date, time })
    }
}

impl Default for DosDateTime {
    #[inline]
    fn default() -> Self {
        Self::EPOCH
    }
}

fn civil_from_days(days_since_epoch: u32) -> (u16, u8, u8) {
    let shifted = days_since_epoch.saturating_add(719_468);
    let era = shifted.div_euclid(146_097);
    let day_of_era = shifted.rem_euclid(146_097);
    let year_of_era = day_of_era
        .saturating_sub(day_of_era.div_euclid(1_460))
        .saturating_add(day_of_era.div_euclid(36_524))
        .saturating_sub(day_of_era.div_euclid(146_096))
        .div_euclid(365);
    let base_year = year_of_era.saturating_add(era.saturating_mul(400));
    let day_of_year = day_of_era.saturating_sub(
        year_of_era
            .saturating_mul(365)
            .saturating_add(year_of_era.div_euclid(4))
            .saturating_sub(year_of_era.div_euclid(100)),
    );
    let march_month = day_of_year
        .saturating_mul(5)
        .saturating_add(2)
        .div_euclid(153);
    let day_u32 = day_of_year
        .saturating_sub(
            march_month
                .saturating_mul(153)
                .saturating_add(2)
                .div_euclid(5),
        )
        .saturating_add(1);
    let month_u32 = if march_month < 10 {
        march_month.saturating_add(3)
    } else {
        march_month.saturating_sub(9)
    };
    let year_u32 = if month_u32 <= 2 {
        base_year.saturating_add(1)
    } else {
        base_year
    };
    (
        u16::try_from(year_u32).unwrap_or(MIN_YEAR),
        u8::try_from(month_u32).unwrap_or(1),
        u8::try_from(day_u32).unwrap_or(1),
    )
}

const fn days_in_month(year: u16, month: u8) -> u8 {
    match month {
        1 | 3 | 5 | 7 | 8 | 10 | 12 => 31,
        4 | 6 | 9 | 11 => 30,
        2 => {
            if is_leap_year(year) {
                29
            } else {
                28
            }
        }
        _ => 0,
    }
}

const fn is_leap_year(year: u16) -> bool {
    (year.rem_euclid(4) == 0 && year.rem_euclid(100) != 0) || year.rem_euclid(400) == 0
}
