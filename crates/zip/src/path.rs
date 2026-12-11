use crate::error::{ZipError, ZipErrorCode, ZipResult};
use alloc::collections::BTreeSet;
use alloc::format;

pub const DEFAULT_MAX_SANITIZED_NAME_BYTES: usize = 240;
const FALLBACK_NAME: &str = "file";
const MAX_EXTENSION_BYTES: usize = 32;
const MAX_NAME_BYTES: usize = 0xFFFF;

#[derive(Clone, Debug)]
pub struct EntryNameDeduplicator {
    max_bytes: usize,
    used: BTreeSet<String>,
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
        if self.used.insert(base_key) {
            return base;
        }

        let (dir_prefix, stem, ext) = split_dir_stem_ext(&base);
        let mut counter = 2_u64;
        loop {
            let suffix = format!(" ({counter})");
            let candidate = build_dedup_candidate(dir_prefix, stem, &suffix, ext, self.max_bytes);
            let candidate_key = fold_entry_key(&candidate);
            if self.used.insert(candidate_key) {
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
            used: BTreeSet::new(),
        }
    }
}

impl Default for EntryNameDeduplicator {
    #[inline]
    fn default() -> Self {
        Self::new()
    }
}

fn build_dedup_candidate(
    dir_prefix: &str,
    stem: &str,
    suffix: &str,
    ext: &str,
    max_bytes: usize,
) -> String {
    let tail_len = suffix.len().saturating_add(ext.len());
    if tail_len < max_bytes {
        let prefix_budget = max_bytes.saturating_sub(tail_len);
        let mut prefix = String::with_capacity(dir_prefix.len().saturating_add(stem.len()));
        prefix.push_str(dir_prefix);
        prefix.push_str(stem);
        let clipped = truncate_utf8_bytes(&prefix, prefix_budget).trim_end_matches('/');
        let mut candidate = String::with_capacity(clipped.len().saturating_add(tail_len));
        candidate.push_str(clipped);
        candidate.push_str(suffix);
        candidate.push_str(ext);
        return candidate;
    }
    truncate_utf8_bytes(suffix, max_bytes).to_owned()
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
    if !ext.is_empty() && ext.len() < budget {
        let prefix_budget = budget.saturating_sub(ext.len());
        let mut combined_prefix =
            String::with_capacity(dir_prefix.len().saturating_add(stem.len()));
        combined_prefix.push_str(dir_prefix);
        combined_prefix.push_str(stem);
        let clipped = truncate_utf8_bytes(&combined_prefix, prefix_budget).trim_end_matches('/');
        if !clipped.is_empty() {
            let mut result = String::with_capacity(clipped.len().saturating_add(ext.len()));
            result.push_str(clipped);
            result.push_str(ext);
            return result;
        }
    }
    let clipped = truncate_utf8_bytes(path, budget).trim_end_matches('/');
    if clipped.is_empty() {
        truncate_utf8_bytes(FALLBACK_NAME, budget).to_owned()
    } else {
        clipped.to_owned()
    }
}

pub(crate) fn fold_entry_key(name: &str) -> String {
    name.to_lowercase()
}

fn is_windows_drive_prefix(segment: &str) -> bool {
    let bytes = segment.as_bytes();
    bytes.first().is_some_and(u8::is_ascii_alphabetic) && bytes.get(1).copied() == Some(b':')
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
        if ch == '\0' || ch.is_control() {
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

    let mut segments: Vec<&str> = Vec::new();
    let mut saw_first = false;
    for raw_segment in trimmed.split('/') {
        let segment = if saw_first {
            raw_segment
        } else {
            let stripped = strip_windows_drive_prefix(raw_segment);
            if !raw_segment.is_empty() {
                saw_first = true;
            }
            stripped
        };
        if segment.is_empty() || segment == "." || segment == ".." {
            continue;
        }
        segments.push(segment);
    }

    if segments.is_empty() {
        return truncate_utf8_bytes(FALLBACK_NAME, budget).to_owned();
    }

    let joined = segments.join("/");
    clamp_preserving_extension(&joined, budget)
}

fn split_dir_stem_ext(path: &str) -> (&str, &str, &str) {
    let (dir_prefix, file_name) = path.rfind('/').map_or(("", path), |slash_index| {
        let split_at = slash_index.saturating_add(1);
        (
            path.get(..split_at).unwrap_or_default(),
            path.get(split_at..).unwrap_or_default(),
        )
    });
    let (stem, ext) = match file_name.rfind('.') {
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
            "archive entry path is empty",
        ));
    }
    if name.len() > max_path_bytes {
        return Err(ZipError::new(
            ZipErrorCode::LimitExceeded,
            "archive entry path exceeds max_path_bytes",
        ));
    }
    if name.starts_with('/') {
        return Err(ZipError::new(
            ZipErrorCode::UnsafePath,
            "archive entry path must not be absolute",
        ));
    }
    if name.contains('\\') {
        return Err(ZipError::new(
            ZipErrorCode::UnsafePath,
            "archive entry path must not contain backslashes",
        ));
    }
    if name.chars().any(|ch| ch == '\0' || ch.is_control()) {
        return Err(ZipError::new(
            ZipErrorCode::UnsafePath,
            "archive entry path must not contain control characters",
        ));
    }
    let without_trailing_slash = name.strip_suffix('/').unwrap_or(name);
    if without_trailing_slash.is_empty() {
        return Err(ZipError::new(
            ZipErrorCode::UnsafePath,
            "archive entry path must not be root slash",
        ));
    }
    for (index, segment) in without_trailing_slash.split('/').enumerate() {
        if segment.is_empty() || segment == "." || segment == ".." {
            return Err(ZipError::new(
                ZipErrorCode::UnsafePath,
                "archive entry path contains forbidden traversal or empty segment",
            ));
        }
        if index == 0 && is_windows_drive_prefix(segment) {
            return Err(ZipError::new(
                ZipErrorCode::UnsafePath,
                "archive entry path must not start with a Windows drive prefix",
            ));
        }
    }
    Ok(())
}
