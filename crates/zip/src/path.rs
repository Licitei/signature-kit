use crate::error::{ZipError, ZipErrorCode, ZipResult};
use core::cmp::Ordering;

pub const DEFAULT_MAX_SANITIZED_NAME_BYTES: usize = 240;
const FALLBACK_NAME: &str = "file";
const MAX_EXTENSION_BYTES: usize = 32;
const MAX_NAME_BYTES: usize = 0xFFFF;

#[derive(Clone, Debug)]
pub struct EntryNameDeduplicator {
    max_bytes: usize,
    used: Vec<String>,
}

impl EntryNameDeduplicator {
    #[inline]
    #[must_use]
    pub const fn new() -> Self {
        Self::with_max_bytes(DEFAULT_MAX_SANITIZED_NAME_BYTES)
    }

    #[must_use]
    #[expect(
        clippy::missing_inline_in_public_items,
        reason = "performs path normalization and collision search"
    )]
    pub fn next_name(&mut self, raw: &str) -> String {
        let base = sanitize_entry_name_with_max_bytes(raw, self.max_bytes);
        let base_key = fold_entry_key(&base);
        if insert_sorted_unique(&mut self.used, base_key) {
            return base;
        }

        let (dir_prefix, stem, ext) = split_dir_stem_ext(&base);
        let mut counter = 2_u32;
        let mut suffix = String::with_capacity(16);
        loop {
            suffix.clear();
            suffix.push_str(" (");
            push_u32_decimal(&mut suffix, counter);
            suffix.push(')');
            let candidate = join_clamped(dir_prefix, stem, &suffix, ext, self.max_bytes);
            let candidate_key = fold_entry_key(&candidate);
            if insert_sorted_unique(&mut self.used, candidate_key) {
                return candidate;
            }
            counter = counter.saturating_add(1);
        }
    }

    #[inline]
    #[must_use]
    pub const fn with_max_bytes(max_bytes: usize) -> Self {
        let bounded = if max_bytes == 0 {
            1
        } else if max_bytes > MAX_NAME_BYTES {
            MAX_NAME_BYTES
        } else {
            max_bytes
        };
        Self {
            max_bytes: bounded,
            used: Vec::new(),
        }
    }
}

impl Default for EntryNameDeduplicator {
    #[inline]
    fn default() -> Self {
        Self::new()
    }
}

fn clamp_preserving_extension(path: &str, max_bytes: usize) -> String {
    let budget = max_bytes.min(MAX_NAME_BYTES);
    if budget == 0 {
        return String::new();
    }
    if path.len() <= budget {
        return path.to_owned();
    }
    let (dir_prefix, stem, ext) = split_dir_stem_ext(path);
    join_clamped(dir_prefix, stem, "", ext, budget)
}

pub(crate) fn fold_entry_key(name: &str) -> String {
    let mut folded = String::with_capacity(name.len());
    for ch in name.chars() {
        let lowered = if ch.is_ascii_uppercase() {
            ch.to_ascii_lowercase()
        } else if ('\u{00C0}'..='\u{00D6}').contains(&ch) || ('\u{00D8}'..='\u{00DE}').contains(&ch)
        {
            char::from_u32(u32::from(ch).saturating_add(0x20)).unwrap_or(ch)
        } else {
            ch
        };
        folded.push(lowered);
    }
    folded
}

pub(crate) fn insert_sorted_unique(used: &mut Vec<String>, key: String) -> bool {
    let mut lo = 0_usize;
    let mut hi = used.len();
    while lo < hi {
        let mid = lo.saturating_add(hi.saturating_sub(lo) >> 1_i32);
        let Some(existing) = used.get(mid) else {
            break;
        };
        match existing.as_str().cmp(key.as_str()) {
            Ordering::Less => lo = mid.saturating_add(1),
            Ordering::Greater => hi = mid,
            Ordering::Equal => return false,
        }
    }
    used.insert(lo, key);
    true
}

const fn is_control_char(ch: char) -> bool {
    matches!(ch, '\x00'..='\x1f' | '\x7f'..='\u{9f}')
}

#[must_use]
#[expect(
    clippy::missing_inline_in_public_items,
    reason = "inspects path segments for macOS archive metadata"
)]
pub fn is_archive_junk_path(path: &str) -> bool {
    let mut last_non_empty = "";
    let bytes = path.as_bytes();
    let mut start = 0_usize;
    let mut pos = 0_usize;
    while pos <= bytes.len() {
        if pos == bytes.len()
            || bytes.get(pos).copied() == Some(b'/')
            || bytes.get(pos).copied() == Some(b'\\')
        {
            let segment = path.get(start..pos).unwrap_or_default();
            if !segment.is_empty() {
                if segment == "__MACOSX" {
                    return true;
                }
                last_non_empty = segment;
            }
            start = pos.saturating_add(1);
        }
        pos = pos.saturating_add(1);
    }
    last_non_empty == ".DS_Store" || last_non_empty.starts_with("._")
}

fn push_u32_decimal(out: &mut String, mut value: u32) {
    let mut digits = [0_u8; 10];
    let mut index = digits.len();
    loop {
        index = index.saturating_sub(1);
        let digit = u8::try_from(value.rem_euclid(10)).unwrap_or(0);
        if let Some(slot) = digits.get_mut(index) {
            *slot = b'0'.saturating_add(digit);
        }
        value = value.div_euclid(10);
        if value == 0 {
            break;
        }
    }
    if let Some(slice) = digits.get(index..) {
        for &byte in slice {
            out.push(char::from(byte));
        }
    }
}

fn is_windows_drive_prefix(segment: &str) -> bool {
    let bytes = segment.as_bytes();
    bytes.first().is_some_and(u8::is_ascii_alphabetic) && bytes.get(1).copied() == Some(b':')
}

pub(crate) fn rfind_ascii(text: &str, needle: u8) -> Option<usize> {
    let bytes = text.as_bytes();
    let mut index = bytes.len();
    while index > 0 {
        index = index.saturating_sub(1);
        if bytes.get(index).copied() == Some(needle) {
            return Some(index);
        }
    }
    None
}

fn trim_end_slashes(mut text: &str) -> &str {
    while let Some(stripped) = text.strip_suffix('/') {
        text = stripped;
    }
    text
}

fn join_clamped(dir_prefix: &str, stem: &str, suffix: &str, ext: &str, max_bytes: usize) -> String {
    let tail_len = suffix.len().saturating_add(ext.len());
    if tail_len < max_bytes {
        let prefix_budget = max_bytes.saturating_sub(tail_len);
        let mut prefix = String::with_capacity(dir_prefix.len().saturating_add(stem.len()));
        prefix.push_str(dir_prefix);
        prefix.push_str(stem);
        let clipped = trim_end_slashes(truncate_utf8_bytes(&prefix, prefix_budget));
        if !clipped.is_empty() || !suffix.is_empty() {
            let mut candidate = String::with_capacity(clipped.len().saturating_add(tail_len));
            candidate.push_str(clipped);
            candidate.push_str(suffix);
            candidate.push_str(ext);
            return candidate;
        }
    }
    if !suffix.is_empty() {
        return truncate_utf8_bytes(suffix, max_bytes).to_owned();
    }
    let mut full = String::with_capacity(
        dir_prefix
            .len()
            .saturating_add(stem.len())
            .saturating_add(ext.len()),
    );
    full.push_str(dir_prefix);
    full.push_str(stem);
    full.push_str(ext);
    let clipped = trim_end_slashes(truncate_utf8_bytes(&full, max_bytes));
    if clipped.is_empty() {
        truncate_utf8_bytes(FALLBACK_NAME, max_bytes).to_owned()
    } else {
        clipped.to_owned()
    }
}

#[must_use]
#[expect(
    clippy::missing_inline_in_public_items,
    reason = "allocates and normalizes entry paths"
)]
pub fn sanitize_entry_name(raw: &str) -> String {
    sanitize_entry_name_with_max_bytes(raw, DEFAULT_MAX_SANITIZED_NAME_BYTES)
}

#[must_use]
#[expect(
    clippy::missing_inline_in_public_items,
    reason = "allocates and normalizes entry paths"
)]
pub fn sanitize_entry_name_with_max_bytes(raw: &str, max_bytes: usize) -> String {
    let budget = max_bytes.clamp(1, MAX_NAME_BYTES);
    let mut cleaned = String::with_capacity(raw.len());
    for ch in raw.chars() {
        if ch == '\0' || is_control_char(ch) {
            continue;
        }
        if ch == '\\' {
            cleaned.push('/');
        } else {
            cleaned.push(ch);
        }
    }

    let trimmed = cleaned
        .strip_prefix("//?/")
        .or_else(|| cleaned.strip_prefix("//./"))
        .unwrap_or(&cleaned);

    let mut joined = String::with_capacity(trimmed.len());
    let mut saw_first = false;
    let bytes = trimmed.as_bytes();
    let mut start = 0_usize;
    let mut pos = 0_usize;
    while pos <= bytes.len() {
        if pos == bytes.len() || bytes.get(pos).copied() == Some(b'/') {
            let raw_segment = trimmed.get(start..pos).unwrap_or_default();
            let segment = if saw_first {
                raw_segment
            } else {
                let stripped = strip_windows_drive_prefix(raw_segment);
                if !raw_segment.is_empty() {
                    saw_first = true;
                }
                stripped
            };
            if !segment.is_empty() && segment != "." && segment != ".." {
                if !joined.is_empty() {
                    joined.push('/');
                }
                joined.push_str(segment);
            }
            start = pos.saturating_add(1);
        }
        pos = pos.saturating_add(1);
    }

    if joined.is_empty() {
        return truncate_utf8_bytes(FALLBACK_NAME, budget).to_owned();
    }

    clamp_preserving_extension(&joined, budget)
}

fn split_dir_stem_ext(path: &str) -> (&str, &str, &str) {
    let (dir_prefix, file_name) = rfind_ascii(path, b'/').map_or(("", path), |slash_index| {
        let split_at = slash_index.saturating_add(1);
        (
            path.get(..split_at).unwrap_or_default(),
            path.get(split_at..).unwrap_or_default(),
        )
    });
    let (stem, ext) = match rfind_ascii(file_name, b'.') {
        Some(dot_index) if dot_index > 0 => {
            let candidate_ext = file_name.get(dot_index..).unwrap_or_default();
            if candidate_ext.len() <= MAX_EXTENSION_BYTES && candidate_ext.len() > 1 {
                (
                    file_name.get(..dot_index).unwrap_or_default(),
                    candidate_ext,
                )
            } else {
                (file_name, "")
            }
        }
        _ => (file_name, ""),
    };
    (dir_prefix, stem, ext)
}

fn strip_windows_drive_prefix(segment: &str) -> &str {
    if is_windows_drive_prefix(segment) {
        segment.get(2..).unwrap_or_default()
    } else {
        segment
    }
}

fn truncate_utf8_bytes(text: &str, max_bytes: usize) -> &str {
    if text.len() <= max_bytes {
        return text;
    }
    let mut end = max_bytes;
    while end > 0 && !text.is_char_boundary(end) {
        end = end.saturating_sub(1);
    }
    text.get(..end).unwrap_or_default()
}

pub(crate) fn validate_archive_path(name: &str, max_path_bytes: usize) -> ZipResult<()> {
    if name.is_empty() {
        return Err(ZipError::new(
            ZipErrorCode::InvalidPath,
            "invalid archive path",
        ));
    }
    if name.len() > max_path_bytes {
        return Err(ZipError::new(
            ZipErrorCode::LimitExceeded,
            "archive limit exceeded",
        ));
    }
    if name.starts_with('/')
        || rfind_ascii(name, b'\\').is_some()
        || name.chars().any(|ch| ch == '\0' || is_control_char(ch))
    {
        return Err(ZipError::new(
            ZipErrorCode::UnsafePath,
            "unsafe archive path",
        ));
    }
    let without_trailing_slash = name.strip_suffix('/').unwrap_or(name);
    if without_trailing_slash.is_empty() {
        return Err(ZipError::new(
            ZipErrorCode::UnsafePath,
            "unsafe archive path",
        ));
    }
    let bytes = without_trailing_slash.as_bytes();
    let mut start = 0_usize;
    let mut pos = 0_usize;
    let mut segment_index = 0_usize;
    while pos <= bytes.len() {
        if pos == bytes.len() || bytes.get(pos).copied() == Some(b'/') {
            let segment = without_trailing_slash.get(start..pos).unwrap_or_default();
            if segment.is_empty()
                || segment == "."
                || segment == ".."
                || (segment_index == 0 && is_windows_drive_prefix(segment))
            {
                return Err(ZipError::new(
                    ZipErrorCode::UnsafePath,
                    "unsafe archive path",
                ));
            }
            segment_index = segment_index.saturating_add(1);
            start = pos.saturating_add(1);
        }
        pos = pos.saturating_add(1);
    }
    Ok(())
}

#[cfg(kani)]
mod proofs {
    use super::validate_archive_path;

    #[kani::proof]
    #[kani::unwind(8)]
    fn archive_paths_reject_escapes() {
        let bytes: [u8; 6] = kani::any();
        let len: usize = kani::any();
        kani::assume(len <= bytes.len());
        let path = &bytes[..len];
        let Ok(name) = core::str::from_utf8(path) else {
            return;
        };
        let accepted = validate_archive_path(name, bytes.len()).is_ok();
        let drive = matches!(path, [b'a'..=b'z' | b'A'..=b'Z', b':', ..]);
        if accepted {
            assert!(!drive && !path.starts_with(b"/"));
            let i: usize = kani::any();
            kani::assume(i < len);
            assert!(!matches!(path[i], 0 | b'\\'));
            if i == 0 || path[i - 1] == b'/' {
                assert!(!matches!(&path[i..], b".." | [b'.', b'.', b'/', ..]));
            }
        }
        kani::cover!(accepted && path == b"a/b");
        kani::cover!(!accepted && path == b"a/../b");
        kani::cover!(!accepted && drive);
        kani::cover!(!accepted && path == b"a\\b");
        kani::cover!(!accepted && path == b"/a");
        kani::cover!(!accepted && path == b"a\0b");
    }
}
