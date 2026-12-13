use alloc::borrow::Cow;

#[must_use]
#[expect(
    clippy::missing_inline_in_public_items,
    reason = "entity decoding scans and allocates only when entities are present"
)]
pub fn decode_entities(input: &str) -> Cow<'_, str> {
    let bytes = input.as_bytes();
    let Some(first_amp) = find_byte(bytes, 0, b'&') else {
        return Cow::Borrowed(input);
    };

    let mut out = String::with_capacity(input.len());
    if let Some(prefix) = input.get(..first_amp) {
        out.push_str(prefix);
    }

    let mut cursor = first_amp;
    while cursor < bytes.len() {
        let Some(amp_pos) = find_byte(bytes, cursor, b'&') else {
            if let Some(tail) = input.get(cursor..) {
                out.push_str(tail);
            }
            break;
        };
        if let Some(plain) = input.get(cursor..amp_pos) {
            out.push_str(plain);
        }

        let after_amp = amp_pos.saturating_add(1);
        let max_semi = after_amp.saturating_add(12).min(bytes.len());
        let semi_pos = bytes
            .get(after_amp..max_semi)
            .and_then(|window| find_byte(window, 0, b';'))
            .map(|rel| after_amp.saturating_add(rel));

        if let Some(semi) = semi_pos
            && let Some(entity) = input.get(after_amp..semi)
            && let Some(decoded) = resolve_entity(entity)
        {
            out.push(decoded);
            cursor = semi.saturating_add(1);
            continue;
        }

        out.push('&');
        cursor = after_amp;
    }

    Cow::Owned(out)
}

fn find_byte(bytes: &[u8], start: usize, needle: u8) -> Option<usize> {
    let mut index = start;
    while index < bytes.len() {
        if bytes.get(index).copied() == Some(needle) {
            return Some(index);
        }
        index = index.saturating_add(1);
    }
    None
}

fn parse_numeric_entity(body: &str) -> Option<char> {
    let (radix, digits) = body
        .strip_prefix('x')
        .or_else(|| body.strip_prefix('X'))
        .map_or((10_u32, body), |hex| (16_u32, hex));
    if digits.is_empty() || digits.len() > 8 {
        return None;
    }
    let codepoint = u32::from_str_radix(digits, radix).ok()?;
    if codepoint == 0 {
        return None;
    }
    char::from_u32(codepoint)
}

fn resolve_entity(entity: &str) -> Option<char> {
    match entity {
        "amp" => Some('&'),
        "apos" => Some('\''),
        "gt" => Some('>'),
        "lt" => Some('<'),
        "quot" => Some('"'),
        _ => entity.strip_prefix('#').and_then(parse_numeric_entity),
    }
}

#[cfg(kani)]
mod proofs {
    use super::parse_numeric_entity;

    #[kani::proof]
    #[kani::unwind(6)]
    fn decimal_entity_pair() {
        let bytes: [u8; 2] = kani::any();
        let Ok(body) = core::str::from_utf8(&bytes) else {
            return;
        };
        let decoded = parse_numeric_entity(body);
        if bytes[0].is_ascii_digit() && bytes[1].is_ascii_digit() {
            let value = (bytes[0] - b'0') * 10 + bytes[1] - b'0';
            assert_eq!(decoded, (value != 0).then_some(char::from(value)));
        }
        assert_ne!(decoded, Some('\0'));
        kani::cover!(body == "00" && decoded.is_none());
        kani::cover!(body == "38" && decoded == Some('&'));
        kani::cover!(body == "xA" && decoded == Some('\n'));
    }
}
