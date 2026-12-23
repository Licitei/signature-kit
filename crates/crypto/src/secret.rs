use core::fmt;
use core::hint::black_box;

const WIPED_STACK_LEN: usize = 16 * 1024;

#[non_exhaustive]
pub struct SecretBytes {
    bytes: Vec<u8>,
}

impl SecretBytes {
    #[inline]
    #[must_use]
    pub fn expose(&self) -> &[u8] {
        &self.bytes
    }

    pub(crate) fn expose_mut(&mut self) -> &mut [u8] {
        &mut self.bytes
    }

    pub(crate) const fn from_vec(bytes: Vec<u8>) -> Self {
        Self { bytes }
    }

    #[inline]
    #[must_use]
    pub const fn is_empty(&self) -> bool {
        self.bytes.is_empty()
    }

    #[inline]
    #[must_use]
    pub const fn len(&self) -> usize {
        self.bytes.len()
    }

    pub(crate) fn truncate(&mut self, len: usize) {
        if let Some(tail) = self.bytes.get_mut(len..) {
            wipe(tail);
        }
        self.bytes.truncate(len);
    }
}

impl fmt::Debug for SecretBytes {
    #[inline]
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("SecretBytes")
            .field("len", &self.bytes.len())
            .finish_non_exhaustive()
    }
}

impl Drop for SecretBytes {
    #[inline]
    fn drop(&mut self) {
        wipe(&mut self.bytes);
    }
}

#[inline]
#[must_use]
pub fn constant_time_eq(left: &[u8], right: &[u8]) -> bool {
    if left.len() != right.len() {
        return false;
    }
    let difference = left
        .iter()
        .zip(right)
        .fold(0_u8, |acc, (&a, &b)| acc | black_box(a ^ b));
    black_box(difference) == 0
}

#[inline]
pub fn wipe<T>(values: &mut [T])
where
    T: Copy + Default,
{
    values.fill(T::default());
    let _: &[T] = black_box(&*values);
}

/// Overwrites the stack below the caller, where returned frames leave copies of
/// moved keys, hash states and message schedules. Call it from a frame that
/// holds no secrets, after the work that used them.
#[inline(never)]
pub fn wipe_stack() {
    let mut frames = [0_u8; WIPED_STACK_LEN];
    wipe(&mut frames);
}

#[cfg(test)]
mod tests {
    use super::{SecretBytes, constant_time_eq};

    #[test]
    fn constant_time_eq_compares_length_and_content() {
        assert!(constant_time_eq(b"", b""));
        assert!(constant_time_eq(b"abc", b"abc"));
        assert!(!constant_time_eq(b"abc", b"abd"));
        assert!(!constant_time_eq(b"abc", b"ab"));
    }

    #[test]
    fn debug_redacts_secret_bytes() {
        let secret = SecretBytes::from_vec(b"hunter2".to_vec());
        let rendered = format!("{secret:?}");
        assert!(!rendered.contains("hunter2"));
        assert!(rendered.contains("len: 7"));
    }
}
