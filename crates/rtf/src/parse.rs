use crate::cp1252::decode_cp1252;
use crate::error::{RtfError, RtfErrorCode, RtfResult};
use core::str;

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
#[expect(
    clippy::exhaustive_structs,
    reason = "plain limits configuration struct with explicit fields and Default"
)]
pub struct RtfLimits {
    pub max_bytes: usize,
    pub max_depth: usize,
}

#[derive(Clone, Debug, Eq, PartialEq)]
#[expect(
    clippy::exhaustive_structs,
    reason = "plain parsed RTF document output with text, paragraphs, and codepage"
)]
pub struct RtfDocument {
    pub codepage: u16,
    pub paragraphs: Vec<String>,
    pub text: String,
}

#[derive(Clone, Copy)]
struct GroupState {
    codepage: u16,
    skip_destination: bool,
    uc_skip: u16,
}

struct RtfMachine<'data> {
    bytes: &'data [u8],
    cursor: usize,
    detected_codepage: u16,
    limits: RtfLimits,
    out: String,
    pending_high_surrogate: Option<u16>,
    pending_skip: u16,
    stack: Vec<GroupState>,
}

impl Default for RtfLimits {
    #[inline]
    fn default() -> Self {
        Self {
            max_bytes: 32_usize.saturating_mul(1024).saturating_mul(1024),
            max_depth: 256,
        }
    }
}

impl Default for GroupState {
    fn default() -> Self {
        Self {
            codepage: 1252,
            skip_destination: false,
            uc_skip: 1,
        }
    }
}

impl<'data> RtfMachine<'data> {
    fn current_state(&self) -> GroupState {
        self.stack.last().copied().unwrap_or_default()
    }

    fn current_state_mut(&mut self) -> Option<&mut GroupState> {
        self.stack.last_mut()
    }

    fn handle_backslash(&mut self) {
        self.cursor = self.cursor.saturating_add(1);
        let Some(&next) = self.bytes.get(self.cursor) else {
            return;
        };

        if next.is_ascii_alphabetic() {
            self.handle_control_word();
            return;
        }

        match next {
            b'\'' => {
                self.cursor = self.cursor.saturating_add(1);
                if let Some(byte_val) = self.read_hex_byte() {
                    if self.pending_skip > 0 {
                        self.pending_skip = self.pending_skip.saturating_sub(1);
                    } else if !self.current_state().skip_destination {
                        self.pending_high_surrogate = None;
                        self.out.push(decode_cp1252(byte_val));
                    }
                }
            }
            b'\\' | b'{' | b'}' => {
                self.cursor = self.cursor.saturating_add(1);
                if self.pending_skip > 0 {
                    self.pending_skip = self.pending_skip.saturating_sub(1);
                } else if !self.current_state().skip_destination {
                    self.pending_high_surrogate = None;
                    self.out.push(char::from(next));
                }
            }
            b'~' => {
                self.cursor = self.cursor.saturating_add(1);
                if !self.current_state().skip_destination {
                    self.pending_high_surrogate = None;
                    self.out.push('\u{00A0}');
                }
            }
            b'_' => {
                self.cursor = self.cursor.saturating_add(1);
                if !self.current_state().skip_destination {
                    self.pending_high_surrogate = None;
                    self.out.push('-');
                }
            }
            b'*' => {
                self.cursor = self.cursor.saturating_add(1);
                if let Some(state) = self.current_state_mut() {
                    state.skip_destination = true;
                }
            }
            b'\r' => {
                self.cursor = self.cursor.saturating_add(1);
                if self.bytes.get(self.cursor).copied() == Some(b'\n') {
                    self.cursor = self.cursor.saturating_add(1);
                }
                if !self.current_state().skip_destination {
                    self.pending_high_surrogate = None;
                    self.out.push('\n');
                }
            }
            b'\n' => {
                self.cursor = self.cursor.saturating_add(1);
                if !self.current_state().skip_destination {
                    self.pending_high_surrogate = None;
                    self.out.push('\n');
                }
            }
            _ => {
                self.cursor = self.cursor.saturating_add(1);
            }
        }
    }

    fn handle_control_word(&mut self) {
        let word_start = self.cursor;
        while let Some(&byte) = self.bytes.get(self.cursor) {
            if !byte.is_ascii_alphabetic() {
                break;
            }
            self.cursor = self.cursor.saturating_add(1);
        }
        let word = self
            .bytes
            .get(word_start..self.cursor)
            .and_then(|slice| str::from_utf8(slice).ok())
            .unwrap_or_default();

        let param = self.read_optional_param();
        if self.bytes.get(self.cursor).copied() == Some(b' ') {
            self.cursor = self.cursor.saturating_add(1);
        }

        if word == "bin" {
            if let Some(count) = param
                && count > 0_i32
                && let Ok(skip_len) = usize::try_from(count)
            {
                self.cursor = self.cursor.saturating_add(skip_len).min(self.bytes.len());
            }
            return;
        }

        if is_ignored_destination(word) {
            if let Some(state) = self.current_state_mut() {
                state.skip_destination = true;
            }
            return;
        }

        if word == "uc" {
            if let Some(count) = param
                && count >= 0_i32
            {
                let clamped = u16::try_from(count).unwrap_or(u16::MAX);
                if let Some(state) = self.current_state_mut() {
                    state.uc_skip = clamped;
                }
            }
            return;
        }

        if word == "ansicpg" {
            if let Some(cp) = param
                && let Ok(cp_u16) = u16::try_from(cp)
            {
                self.detected_codepage = cp_u16;
                if let Some(state) = self.current_state_mut() {
                    state.codepage = cp_u16;
                }
            }
            return;
        }

        if word == "u" {
            if let Some(raw_val) = param {
                self.handle_unicode_escape(raw_val);
            }
            return;
        }

        if self.current_state().skip_destination {
            return;
        }

        match word {
            "par" | "line" | "row" | "page" => {
                self.pending_high_surrogate = None;
                self.out.push('\n');
            }
            "tab" | "cell" => {
                self.pending_high_surrogate = None;
                self.out.push('\t');
            }
            "emdash" => {
                self.pending_high_surrogate = None;
                self.out.push('\u{2014}');
            }
            "endash" => {
                self.pending_high_surrogate = None;
                self.out.push('\u{2013}');
            }
            "lquote" => {
                self.pending_high_surrogate = None;
                self.out.push('\u{2018}');
            }
            "rquote" => {
                self.pending_high_surrogate = None;
                self.out.push('\u{2019}');
            }
            "ldblquote" => {
                self.pending_high_surrogate = None;
                self.out.push('\u{201C}');
            }
            "rdblquote" => {
                self.pending_high_surrogate = None;
                self.out.push('\u{201D}');
            }
            "bullet" => {
                self.pending_high_surrogate = None;
                self.out.push('\u{2022}');
            }
            _ => {}
        }
    }

    fn handle_unicode_escape(&mut self, raw_val: i32) {
        let state = self.current_state();
        self.pending_skip = state.uc_skip;
        if state.skip_destination {
            self.pending_high_surrogate = None;
            return;
        }
        let adjusted = if raw_val < 0_i32 {
            raw_val.saturating_add(0x0001_0000_i32)
        } else {
            raw_val
        };
        let Ok(codepoint) = u32::try_from(adjusted) else {
            self.pending_high_surrogate = None;
            return;
        };

        if (0xD800..=0xDBFF).contains(&codepoint) {
            self.pending_high_surrogate = u16::try_from(codepoint).ok();
            return;
        }
        if (0xDC00..=0xDFFF).contains(&codepoint)
            && let Some(high) = self.pending_high_surrogate.take()
        {
            let hi_part = u32::from(high).saturating_sub(0xD800) << 10_u32;
            let lo_part = codepoint.saturating_sub(0xDC00);
            let scalar = 0x1_0000_u32.saturating_add(hi_part).saturating_add(lo_part);
            if let Some(ch) = char::from_u32(scalar) {
                self.out.push(ch);
            }
            return;
        }

        self.pending_high_surrogate = None;
        if let Some(ch) = char::from_u32(codepoint) {
            self.out.push(ch);
        }
    }

    fn new(bytes: &'data [u8], start_cursor: usize, limits: RtfLimits) -> Self {
        Self {
            bytes,
            cursor: start_cursor,
            detected_codepage: 1252,
            limits,
            out: String::with_capacity(bytes.len().min(4096)),
            pending_high_surrogate: None,
            pending_skip: 0,
            stack: Vec::with_capacity(16),
        }
    }

    fn read_hex_byte(&mut self) -> Option<u8> {
        let hi_byte = self.bytes.get(self.cursor).copied()?;
        let lo_byte = self.bytes.get(self.cursor.saturating_add(1)).copied()?;
        let hi = hex_nibble(hi_byte)?;
        let lo = hex_nibble(lo_byte)?;
        self.cursor = self.cursor.saturating_add(2);
        Some((hi << 4_u8) | lo)
    }

    fn read_optional_param(&mut self) -> Option<i32> {
        let start = self.cursor;
        let negative = if self.bytes.get(self.cursor).copied() == Some(b'-') {
            self.cursor = self.cursor.saturating_add(1);
            true
        } else {
            false
        };
        let digits_start = self.cursor;
        while let Some(&byte) = self.bytes.get(self.cursor) {
            if !byte.is_ascii_digit() {
                break;
            }
            self.cursor = self.cursor.saturating_add(1);
        }
        if self.cursor == digits_start {
            self.cursor = start;
            return None;
        }
        let slice = self.bytes.get(start..self.cursor)?;
        let text = str::from_utf8(slice).ok()?;
        let fallback = if negative { i32::MIN } else { i32::MAX };
        Some(text.parse::<i32>().unwrap_or(fallback))
    }

    fn run(&mut self) -> RtfResult<()> {
        while let Some(&byte) = self.bytes.get(self.cursor) {
            match byte {
                b'{' => {
                    let next_depth = self.stack.len().saturating_add(1);
                    if next_depth > self.limits.max_depth {
                        return Err(RtfError::new(
                            RtfErrorCode::MaxDepthExceeded,
                            "RTF group nesting exceeds limit",
                        ));
                    }
                    let inherited = self.current_state();
                    self.stack.push(inherited);
                    self.pending_skip = 0;
                    self.cursor = self.cursor.saturating_add(1);
                }
                b'}' => {
                    let _popped = self.stack.pop();
                    self.pending_skip = 0;
                    self.pending_high_surrogate = None;
                    self.cursor = self.cursor.saturating_add(1);
                }
                b'\\' => {
                    self.handle_backslash();
                }
                b'\r' | b'\n' => {
                    self.cursor = self.cursor.saturating_add(1);
                }
                _ => {
                    self.cursor = self.cursor.saturating_add(1);
                    if self.pending_skip > 0 {
                        self.pending_skip = self.pending_skip.saturating_sub(1);
                    } else if !self.current_state().skip_destination {
                        self.pending_high_surrogate = None;
                        self.out.push(decode_cp1252(byte));
                    }
                }
            }
        }
        Ok(())
    }
}

const fn hex_nibble(byte: u8) -> Option<u8> {
    match byte {
        b'0'..=b'9' => Some(byte.saturating_sub(b'0')),
        b'a'..=b'f' => Some(byte.saturating_sub(b'a').saturating_add(10)),
        b'A'..=b'F' => Some(byte.saturating_sub(b'A').saturating_add(10)),
        _ => None,
    }
}

fn is_ignored_destination(word: &str) -> bool {
    matches!(
        word,
        "fonttbl"
            | "colortbl"
            | "stylesheet"
            | "info"
            | "pict"
            | "themedata"
            | "colorschememapping"
            | "latentstyles"
            | "datastore"
            | "header"
            | "footer"
            | "headerl"
            | "headerr"
            | "headerf"
            | "footerl"
            | "footerr"
            | "footerf"
            | "object"
            | "fldinst"
            | "listtable"
            | "listoverridetable"
            | "revtbl"
            | "rsidtbl"
            | "generator"
            | "xmlnstbl"
            | "mmathPr"
            | "pgdsctbl"
            | "shppict"
            | "nonshppict"
            | "datafield"
            | "objdata"
            | "objclass"
            | "objname"
            | "bkmkstart"
            | "bkmkend"
    )
}

#[expect(
    clippy::missing_errors_doc,
    clippy::missing_inline_in_public_items,
    reason = "internal crate error contract is RtfResult"
)]
pub fn parse_rtf(bytes: &[u8]) -> RtfResult<RtfDocument> {
    parse_rtf_with_limits(bytes, RtfLimits::default())
}

#[expect(
    clippy::missing_errors_doc,
    clippy::missing_inline_in_public_items,
    reason = "internal crate error contract is RtfResult"
)]
pub fn parse_rtf_with_limits(bytes: &[u8], limits: RtfLimits) -> RtfResult<RtfDocument> {
    if bytes.len() > limits.max_bytes {
        return Err(RtfError::new(
            RtfErrorCode::DocumentTooLarge,
            "RTF document exceeds size limit",
        ));
    }

    let mut start = 0_usize;
    while let Some(&byte) = bytes.get(start) {
        if !byte.is_ascii_whitespace() {
            break;
        }
        start = start.saturating_add(1);
    }

    let header_slice = bytes.get(start..).unwrap_or_default();
    if !header_slice.starts_with(b"{\\rtf") {
        return Err(RtfError::new(
            RtfErrorCode::InvalidHeader,
            "input does not start with an RTF header",
        ));
    }

    let mut machine = RtfMachine::new(bytes, start, limits);
    machine.run()?;

    let trimmed = machine.out.trim();
    if trimmed.is_empty() {
        return Err(RtfError::new(
            RtfErrorCode::EmptyDocument,
            "RTF document contains no readable text",
        ));
    }

    let paragraphs: Vec<String> = trimmed
        .split('\n')
        .map(|line| line.trim().to_owned())
        .filter(|line| !line.is_empty())
        .collect();

    Ok(RtfDocument {
        codepage: machine.detected_codepage,
        paragraphs,
        text: trimmed.to_owned(),
    })
}
