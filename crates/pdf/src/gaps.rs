#[derive(Clone, Copy, Debug, PartialEq, Eq)]
#[expect(
    clippy::exhaustive_enums,
    reason = "the public diff API defines the closed set of incomplete comparison reasons"
)]
pub enum IncompleteReason {
    Annotation,
    Color,
    Content,
    Font,
    Image,
    Pattern,
    Resolution,
    Stroke,
    SubstitutedFont,
    Transparency,
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct IncompleteReasons(u32);

impl IncompleteReasons {
    #[must_use]
    pub const fn bits(self) -> u32 {
        self.0
    }

    #[must_use]
    pub const fn contains(self, reason: IncompleteReason) -> bool {
        self.0 & Self::of(reason).0 != 0
    }

    #[must_use]
    pub const fn is_empty(self) -> bool {
        self.0 == 0
    }

    pub(crate) const fn of(reason: IncompleteReason) -> Self {
        Self(match reason {
            IncompleteReason::Annotation => 1,
            IncompleteReason::Color => 1 << 1_u32,
            IncompleteReason::Content => 1 << 2_u32,
            IncompleteReason::Font => 1 << 3_u32,
            IncompleteReason::Image => 1 << 4_u32,
            IncompleteReason::Pattern => 1 << 5_u32,
            IncompleteReason::Resolution => 1 << 6_u32,
            IncompleteReason::Stroke => 1 << 7_u32,
            IncompleteReason::SubstitutedFont => 1 << 8_u32,
            IncompleteReason::Transparency => 1 << 9_u32,
        })
    }

    #[must_use]
    pub(crate) const fn union(self, other: Self) -> Self {
        Self(self.0 | other.0)
    }
}
