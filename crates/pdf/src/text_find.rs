use std::collections::HashSet;

use crate::document::{Document, Page, select_pages};
use crate::failure::{Failure, Outcome};
use crate::inspection::{Graphics, Limits, PageInfo, TextItem};
use crate::num::{fold_char, usize_to_f64};
use crate::text::{Capture, Reposition, Session, extract_content};

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
#[expect(
    clippy::exhaustive_enums,
    reason = "the internal ABI shares this enum with the WASM crate"
)]
pub enum FindOccurrence {
    All,
    First,
    Index(u32),
    Last,
}

#[derive(Clone, Debug, PartialEq, Eq)]
#[expect(
    clippy::exhaustive_structs,
    reason = "the internal ABI shares this struct with the WASM crate"
)]
pub struct FindTextOptions {
    pub accent_insensitive: bool,
    pub case_insensitive: bool,
    pub occurrence: FindOccurrence,
    pub page_indexes: Option<Vec<u32>>,
    pub query: String,
}

#[derive(Clone, Debug, PartialEq)]
#[expect(
    clippy::exhaustive_structs,
    reason = "the internal ABI shares this struct with the WASM crate"
)]
pub struct TextMatch {
    pub page_index: u32,
    pub quads: Vec<[f64; 4]>,
}

#[derive(Clone, Copy, Debug, PartialEq)]
#[expect(
    clippy::exhaustive_structs,
    reason = "the internal ABI shares this struct with the WASM crate"
)]
pub struct TextSearchPage {
    pub info: PageInfo,
    pub page_index: u32,
}

#[derive(Clone, Debug, Default, PartialEq)]
#[expect(
    clippy::exhaustive_structs,
    reason = "the internal ABI shares this struct with the WASM crate"
)]
pub struct TextSearch {
    pub matches: Vec<TextMatch>,
    pub page_count: u32,
    pub pages: Vec<TextSearchPage>,
}

#[derive(Clone, Copy)]
enum Accents {
    Insensitive,
    Sensitive,
}

#[derive(Clone, Copy)]
enum Case {
    Insensitive,
    Sensitive,
}

#[derive(Clone, Copy, Debug)]
struct Entry {
    ch: char,
    char_index: usize,
    piece: usize,
    whitespace: bool,
}

#[derive(Clone, Copy, Debug)]
struct Piece<'item> {
    char_count: usize,
    item: &'item TextItem,
}

struct PageMatches {
    count: usize,
    matches: Vec<Vec<[f64; 4]>>,
    stop: bool,
}

const fn combining_mark(ch: char) -> bool {
    matches!(
        ch,
        '\u{0300}'..='\u{036f}'
            | '\u{1ab0}'..='\u{1aff}'
            | '\u{1dc0}'..='\u{1dff}'
            | '\u{20d0}'..='\u{20ff}'
            | '\u{fe20}'..='\u{fe2f}'
    )
}

const fn latin_base(ch: char) -> &'static str {
    match ch {
        'à' | 'á' | 'â' | 'ã' | 'ä' | 'å' => "a",
        'æ' => "ae",
        'ç' => "c",
        'ð' => "d",
        'è' | 'é' | 'ê' | 'ë' => "e",
        'ì' | 'í' | 'î' | 'ï' => "i",
        'ñ' => "n",
        'ò' | 'ó' | 'ô' | 'õ' | 'ö' | 'ø' => "o",
        'œ' => "oe",
        'ß' => "ss",
        'ù' | 'ú' | 'û' | 'ü' => "u",
        'ý' | 'ÿ' => "y",
        _ => "",
    }
}

fn latin_uppercase(ch: char) -> bool {
    if ch.is_ascii_uppercase() {
        return true;
    }
    let code = u32::from(ch);
    matches!(code, 0x00c0..=0x00de) && code != 0x00d7
}

fn for_each_folded(ch: char, case: Case, accents: Accents, out: &mut impl FnMut(char)) {
    let cased = match case {
        Case::Insensitive => fold_char(ch),
        Case::Sensitive => ch,
    };
    if matches!(accents, Accents::Sensitive) {
        out(cased);
        return;
    }
    if combining_mark(cased) {
        return;
    }
    let base = latin_base(fold_char(cased));
    if base.is_empty() {
        out(cased);
        return;
    }
    if latin_uppercase(cased) {
        for unit in base.chars() {
            out(unit.to_ascii_uppercase());
        }
    } else {
        for unit in base.chars() {
            out(unit);
        }
    }
}

fn push_collapsed(entries: &mut Vec<Entry>, whitespace: &mut bool, entry: Entry) {
    if entry.whitespace && *whitespace {
        return;
    }
    entries.push(entry);
    *whitespace = entry.whitespace;
}

fn normalized_pattern(query: &str, case: Case, accents: Accents) -> Vec<char> {
    let mut out = Vec::new();
    let mut whitespace = true;
    for ch in query.chars() {
        for_each_folded(ch, case, accents, &mut |folded| {
            let space = folded.is_whitespace();
            if space && whitespace {
                return;
            }
            out.push(if space { ' ' } else { folded });
            whitespace = space;
        });
    }
    while out.last().is_some_and(|ch| char::is_whitespace(*ch)) {
        let _: Option<char> = out.pop();
    }
    out
}

fn separated(previous: &TextItem, next: &TextItem) -> bool {
    let [px0, py0, px1, py1] = previous.rect;
    let [nx0, ny0, nx1, ny1] = next.rect;
    let previous_height = (py1 - py0).abs();
    let next_height = (ny1 - ny0).abs();
    let center_previous = f64::midpoint(py0, py1);
    let center_next = f64::midpoint(ny0, ny1);
    if (center_previous - center_next).abs() > previous_height.max(next_height) * 0.5_f64 {
        return true;
    }
    let previous_width = (px1 - px0).abs();
    let next_width = (nx1 - nx0).abs();
    let horizontal = previous_width + next_width >= previous_height + next_height;
    let size = previous.font_size.max(next.font_size).max(1.0);
    if horizontal {
        let gap = nx0 - px1;
        return gap > size * 0.12 || nx1 < px0;
    }
    let before_gap = py0 - ny1;
    let after_gap = ny0 - py1;
    before_gap.max(after_gap) > size * 0.12
}

fn entries(items: &[TextItem], case: Case, accents: Accents) -> (Vec<Entry>, Vec<Piece<'_>>) {
    let mut entries = Vec::new();
    let mut pieces = Vec::with_capacity(items.len());
    let mut whitespace = true;
    for (piece_index, item) in items.iter().enumerate() {
        if piece_index > 0
            && items
                .get(piece_index.saturating_sub(1))
                .is_some_and(|previous| separated(previous, item))
        {
            push_collapsed(
                &mut entries,
                &mut whitespace,
                Entry {
                    ch: ' ',
                    char_index: usize::MAX,
                    piece: piece_index,
                    whitespace: true,
                },
            );
        }
        let char_count = item.text.chars().count();
        pieces.push(Piece { char_count, item });
        for (char_index, ch) in item.text.chars().enumerate() {
            for_each_folded(ch, case, accents, &mut |folded_ch| {
                push_collapsed(
                    &mut entries,
                    &mut whitespace,
                    Entry {
                        ch: if folded_ch.is_whitespace() {
                            ' '
                        } else {
                            folded_ch
                        },
                        char_index,
                        piece: piece_index,
                        whitespace: folded_ch.is_whitespace(),
                    },
                );
            });
        }
    }
    while entries.last().is_some_and(|entry| entry.whitespace) {
        let _: Option<Entry> = entries.pop();
    }
    (entries, pieces)
}

fn interpolation_rect(rect: [f64; 4], start: usize, end: usize, count: usize) -> [f64; 4] {
    if count == 0 {
        return rect;
    }
    let count_f64 = usize_to_f64(count);
    let start_f64 = usize_to_f64(start.min(count)) / count_f64;
    let end_f64 = usize_to_f64(end.min(count)) / count_f64;
    let [x0, y0, x1, y1] = rect;
    let width = x1 - x0;
    let height = y1 - y0;
    if width.abs() >= height.abs() {
        [x0 + width * start_f64, y0, x0 + width * end_f64, y1]
    } else {
        [x0, y1 - height * end_f64, x1, y1 - height * start_f64]
    }
}

fn quads(entries: &[Entry], pieces: &[Piece<'_>], start: usize, end: usize) -> Vec<[f64; 4]> {
    let mut out: Vec<[f64; 4]> = Vec::new();
    let Some(slice) = entries.get(start..=end) else {
        return out;
    };
    let mut current: Option<(usize, usize, usize)> = None;
    for entry in slice {
        if entry.whitespace && entry.char_index == usize::MAX {
            continue;
        }
        let first = entry
            .char_index
            .min(pieces.get(entry.piece).map_or(0, |piece| piece.char_count));
        let last = if entry.whitespace {
            first
        } else {
            entry
                .char_index
                .saturating_add(1)
                .min(pieces.get(entry.piece).map_or(0, |piece| piece.char_count))
        };
        match current {
            Some((piece, start_char, end_char)) if piece == entry.piece => {
                current = Some((piece, start_char, end_char.max(last)));
            }
            Some((piece, start_char, end_char)) => {
                if let Some(target) = pieces.get(piece)
                    && target.char_count != 0
                {
                    out.push(interpolation_rect(
                        target.item.rect,
                        start_char,
                        end_char.max(start_char),
                        target.char_count,
                    ));
                }
                current = Some((entry.piece, first, last));
            }
            None => current = Some((entry.piece, first, last)),
        }
    }
    if let Some((piece, start_char, end_char)) = current
        && let Some(target) = pieces.get(piece)
        && target.char_count != 0
    {
        out.push(interpolation_rect(
            target.item.rect,
            start_char,
            end_char.max(start_char),
            target.char_count,
        ));
    }
    let mut merged: Vec<[f64; 4]> = Vec::new();
    for rect in out {
        if let Some(last) = merged.last_mut()
            && (last[1] - rect[1]).abs() <= 0.01_f64
            && (last[3] - rect[3]).abs() <= 0.01_f64
            && rect[0] <= last[2] + 0.01_f64
        {
            last[0] = last[0].min(rect[0]);
            last[2] = last[2].max(rect[2]);
            continue;
        }
        merged.push(rect);
    }
    merged
}

fn kmp_table(pattern: &[char]) -> Vec<usize> {
    let mut table = alloc::vec![0; pattern.len()];
    let mut prefix = 0_usize;
    let mut index = 1_usize;
    while index < pattern.len() {
        while prefix > 0 && pattern.get(index) != pattern.get(prefix) {
            prefix = table.get(prefix.saturating_sub(1)).copied().unwrap_or(0);
        }
        if pattern.get(index) == pattern.get(prefix) {
            prefix = prefix.saturating_add(1);
        }
        if let Some(slot) = table.get_mut(index) {
            *slot = prefix;
        }
        index = index.saturating_add(1);
    }
    table
}

fn scan_page(
    items: &[TextItem],
    pattern: &[char],
    case: Case,
    accents: Accents,
    occurrence: FindOccurrence,
    prior: usize,
) -> PageMatches {
    let (entries, pieces) = entries(items, case, accents);
    let table = kmp_table(pattern);
    let mut state = 0_usize;
    let mut count = 0_usize;
    let mut matches = Vec::new();
    let mut stop = false;
    for (at, entry) in entries.iter().enumerate() {
        while state > 0 && Some(&entry.ch) != pattern.get(state) {
            state = table.get(state.saturating_sub(1)).copied().unwrap_or(0);
        }
        if Some(&entry.ch) == pattern.get(state) {
            state = state.saturating_add(1);
        }
        if state != pattern.len() {
            continue;
        }
        let start = at.saturating_add(1).saturating_sub(pattern.len());
        let ordinal = prior.saturating_add(count);
        count = count.saturating_add(1);
        let wanted = match occurrence {
            FindOccurrence::First => ordinal == 0,
            FindOccurrence::Index(index) => ordinal == usize::try_from(index).unwrap_or(usize::MAX),
            FindOccurrence::Last | FindOccurrence::All => true,
        };
        if wanted {
            let found = quads(&entries, &pieces, start, at);
            match occurrence {
                FindOccurrence::First | FindOccurrence::Index(_) => {
                    matches.push(found);
                    stop = true;
                }
                FindOccurrence::Last => {
                    matches.clear();
                    matches.push(found);
                }
                FindOccurrence::All => matches.push(found),
            }
        }
        state = table.get(state.saturating_sub(1)).copied().unwrap_or(0);
        if stop {
            break;
        }
    }
    if matches!(occurrence, FindOccurrence::First) && count > 0 {
        stop = true;
    }
    if let FindOccurrence::Index(index) = occurrence
        && prior.saturating_add(count) > usize::try_from(index).unwrap_or(usize::MAX)
    {
        stop = true;
    }
    PageMatches {
        count,
        matches,
        stop,
    }
}

fn geometry(pages: &[Page], page_count: u32, matches: &[TextMatch]) -> Vec<TextSearchPage> {
    let mut wanted = HashSet::new();
    if page_count > 0 {
        let _: bool = wanted.insert(page_count.saturating_sub(1));
    }
    for found in matches {
        let _: bool = wanted.insert(found.page_index);
    }
    pages
        .iter()
        .enumerate()
        .filter_map(|(index, page)| {
            u32::try_from(index)
                .ok()
                .filter(|page_index| wanted.contains(page_index))
                .map(|page_index| TextSearchPage {
                    info: page.info,
                    page_index,
                })
        })
        .collect()
}

#[expect(
    clippy::missing_errors_doc,
    reason = "the TypeScript bindings document the public error contract"
)]
#[expect(
    clippy::missing_inline_in_public_items,
    reason = "release LTO chooses inlining across the internal Rust boundary"
)]
pub fn find_text(bytes: &[u8], options: &FindTextOptions, limits: &Limits) -> Outcome<TextSearch> {
    let case = if options.case_insensitive {
        Case::Insensitive
    } else {
        Case::Sensitive
    };
    let accents = if options.accent_insensitive {
        Accents::Insensitive
    } else {
        Accents::Sensitive
    };
    let pattern = normalized_pattern(&options.query, case, accents);
    if pattern.is_empty() {
        return Err(Failure::request("text search query is empty"));
    }
    let document = Document::open(bytes, limits)?;
    let pages = document.pages()?;
    let mut selected = select_pages(pages.len(), options.page_indexes.as_deref())?;
    let page_count = u32::try_from(pages.len())
        .ok()
        .ok_or_else(Failure::page_out_of_range)?;
    let capture = Capture {
        graphics: Graphics::Skip,
        reposition: Reposition::Join,
        split_style: false,
        structure: false,
        skip_rulings: true,
    };
    let mut session = Session::default();
    let mut matches = Vec::new();
    let mut prior = 0_usize;
    let last = matches!(options.occurrence, FindOccurrence::Last);
    if last {
        selected.reverse();
    }
    for position in selected {
        let Some(page) = pages.get(position) else {
            continue;
        };
        let content = extract_content(&document, page, limits, capture, &mut session)?;
        let items = content.items();
        if items.len() > limits.max_items_per_page {
            return Err(Failure::limit("page text items exceed limit"));
        }
        let scanned = scan_page(&items, &pattern, case, accents, options.occurrence, prior);
        prior = prior.saturating_add(scanned.count);
        if !scanned.matches.is_empty() {
            let page_index = u32::try_from(position)
                .ok()
                .ok_or_else(Failure::page_out_of_range)?;
            for quads in scanned.matches {
                matches.push(TextMatch { page_index, quads });
                if matches.len() > limits.max_items {
                    return Err(Failure::limit("text matches exceed limit"));
                }
            }
        }
        if scanned.stop || (last && !matches.is_empty()) {
            break;
        }
    }
    Ok(TextSearch {
        page_count,
        pages: geometry(&pages, page_count, &matches),
        matches,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::test_pdf::{document, page, text};

    fn find(bytes: &[u8], query: &str, occurrence: FindOccurrence) -> TextSearch {
        find_text(
            bytes,
            &FindTextOptions {
                accent_insensitive: true,
                case_insensitive: true,
                occurrence,
                page_indexes: None,
                query: query.to_owned(),
            },
            &Limits::default(),
        )
        .unwrap()
    }

    #[test]
    fn finds_case_and_accent_insensitive_text() {
        let bytes = document(
            &[page(
                "BT /F1 12 Tf 1 0 0 1 50 700 Tm (A\\347\\343o CORA\\307\\303O) Tj ET\n".to_owned(),
            )],
            &[],
        );
        let found = find(&bytes, "acao coracao", FindOccurrence::First);
        assert_eq!(found.matches.len(), 1);
        assert_eq!(found.matches[0].page_index, 0);
        assert!(found.matches[0].quads[0][0] >= 49.0_f64);
    }

    #[test]
    fn folds_latin_letters_to_their_ascii_base() {
        let folded: String = normalized_pattern(
            "\u{e0}\u{e6}\u{e7}\u{f0}\u{e8}\u{ec}\u{f1}\u{f2}\u{153}\u{df}\u{f9}\u{fd} \u{c0}\u{c6}\u{c7}\u{d0}\u{c9}\u{cc}\u{d1}\u{d8}\u{d9}\u{dd} \u{d7}",
            Case::Sensitive,
            Accents::Insensitive,
        )
        .into_iter()
        .collect();
        assert_eq!(folded, "aaecdeinooessuy AAECDEINOUY \u{d7}");
        let insensitive: String =
            normalized_pattern("\u{c9}\u{c0}", Case::Insensitive, Accents::Insensitive)
                .into_iter()
                .collect();
        assert_eq!(insensitive, "ea");
        let sensitive: String = normalized_pattern("\u{c9}", Case::Sensitive, Accents::Sensitive)
            .into_iter()
            .collect();
        assert_eq!(sensitive, "\u{c9}");
    }

    #[test]
    fn separation_follows_gaps_and_line_centres() {
        let item = |rect: [f64; 4]| TextItem {
            font_size: 50.0_f64,
            rect,
            style: 0,
            text: "word".to_owned(),
        };
        let previous = item([100.0_f64, 0.0_f64, 150.0_f64, 10.0_f64]);
        let separated_from = |rect| separated(&previous, &item(rect));
        assert!(!separated_from([150.0_f64, 0.0_f64, 200.0_f64, 10.0_f64]));
        assert!(!separated_from([156.0_f64, 0.0_f64, 200.0_f64, 10.0_f64]));
        assert!(separated_from([156.5_f64, 0.0_f64, 200.0_f64, 10.0_f64]));
        assert!(separated_from([40.0_f64, 0.0_f64, 90.0_f64, 10.0_f64]));
        assert!(!separated_from([150.0_f64, 5.0_f64, 200.0_f64, 15.0_f64]));
        assert!(separated_from([150.0_f64, 5.5_f64, 200.0_f64, 15.5_f64]));
        assert!(separated_from([150.0_f64, -5.5_f64, 200.0_f64, 4.5_f64]));
        assert!(!separated_from([150.0_f64, 2.0_f64, 200.0_f64, 8.0_f64]));
    }

    #[test]
    fn interpolation_splits_runs_along_their_major_axis() {
        assert_eq!(
            interpolation_rect([0.0_f64, 0.0_f64, 100.0_f64, 10.0_f64], 1, 3, 4),
            [25.0_f64, 0.0_f64, 75.0_f64, 10.0_f64]
        );
        assert_eq!(
            interpolation_rect([0.0_f64, 0.0_f64, 10.0_f64, 100.0_f64], 1, 3, 4),
            [0.0_f64, 25.0_f64, 10.0_f64, 75.0_f64]
        );
        assert_eq!(
            interpolation_rect([0.0_f64, 0.0_f64, 100.0_f64, 10.0_f64], 2, 9, 4),
            [50.0_f64, 0.0_f64, 100.0_f64, 10.0_f64]
        );
        assert_eq!(
            interpolation_rect([1.0_f64, 2.0_f64, 3.0_f64, 4.0_f64], 0, 1, 0),
            [1.0_f64, 2.0_f64, 3.0_f64, 4.0_f64]
        );
    }

    #[test]
    fn kmp_table_records_the_longest_proper_border() {
        let table = |pattern: &str| kmp_table(&pattern.chars().collect::<Vec<_>>());
        assert_eq!(table("abab"), [0, 0, 1, 2]);
        assert_eq!(table("aabaaab"), [0, 1, 0, 1, 2, 2, 3]);
        assert_eq!(table("abcd"), [0, 0, 0, 0]);
    }

    #[test]
    fn matches_across_runs_and_lines() {
        let content = [
            "BT /F1 12 Tf 1 0 0 1 50 700 Tm [(Assin) 0 (atura)] TJ ET\n".to_owned(),
            text(50.0, 680.0, 12.0, "do cliente"),
        ]
        .concat();
        let bytes = document(&[page(content)], &[]);
        let found = find(&bytes, "assinatura do cliente", FindOccurrence::First);
        assert_eq!(found.matches.len(), 1);
        assert!(found.matches[0].quads.len() >= 2);
    }

    #[test]
    fn normalises_whitespace_inside_runs() {
        let bytes = document(
            &[page(
                "BT /F1 12 Tf 1 0 0 1 50 700 Tm (a\tb\nc) Tj ET\n".to_owned(),
            )],
            &[],
        );
        let found = find(&bytes, "a b c", FindOccurrence::First);
        assert_eq!(found.matches.len(), 1);
    }

    #[test]
    fn occurrence_selects_index_and_last() {
        let content = [
            text(50.0, 700.0, 12.0, "token"),
            text(50.0, 680.0, 12.0, "token"),
            text(50.0, 660.0, 12.0, "token"),
        ]
        .concat();
        let bytes = document(&[page(content)], &[]);
        let second = find(&bytes, "token", FindOccurrence::Index(1));
        assert_eq!(second.matches[0].quads[0][1], 677.312_f64);
        let last = find(&bytes, "token", FindOccurrence::Last);
        assert_eq!(last.matches[0].quads[0][1], 657.312_f64);
    }

    #[test]
    fn last_occurrence_comes_from_the_last_page_with_a_match() {
        let bytes = document(
            &[
                page(text(50.0, 700.0, 12.0, "token one")),
                page(
                    [
                        text(50.0, 700.0, 12.0, "token two"),
                        text(50.0, 660.0, 12.0, "token three"),
                    ]
                    .concat(),
                ),
                page(text(50.0, 700.0, 12.0, "nothing here")),
            ],
            &[],
        );
        let last = find(&bytes, "token", FindOccurrence::Last);
        assert_eq!(last.matches.len(), 1);
        assert_eq!(last.matches[0].page_index, 1);
        assert_eq!(last.matches[0].quads[0][1], 657.312_f64);
        assert_eq!(
            last.pages
                .iter()
                .map(|found| found.page_index)
                .collect::<Vec<_>>(),
            [1, 2]
        );
        let first = find(&bytes, "token", FindOccurrence::First);
        assert_eq!(first.matches[0].page_index, 0);
        let third = find(&bytes, "token", FindOccurrence::Index(2));
        assert_eq!(third.matches[0].page_index, 1);
        assert_eq!(third.matches[0].quads[0][1], 657.312_f64);
        assert_eq!(find(&bytes, "token", FindOccurrence::Index(3)).matches, []);
        assert_eq!(find(&bytes, "token", FindOccurrence::All).matches.len(), 3);
        assert_eq!(find(&bytes, "absent", FindOccurrence::Last).matches, []);
    }

    #[test]
    fn last_occurrence_follows_the_requested_page_order() {
        let bytes = document(
            &[
                page(text(50.0, 700.0, 12.0, "token first")),
                page(text(50.0, 700.0, 12.0, "token second")),
                page(text(50.0, 700.0, 12.0, "token third")),
            ],
            &[],
        );
        let found = find_text(
            &bytes,
            &FindTextOptions {
                accent_insensitive: true,
                case_insensitive: true,
                occurrence: FindOccurrence::Last,
                page_indexes: Some(alloc::vec![2, 0]),
                query: "token".to_owned(),
            },
            &Limits::default(),
        )
        .unwrap();
        assert_eq!(found.matches.len(), 1);
        assert_eq!(found.matches[0].page_index, 0);
    }

    #[test]
    fn scopes_pages() {
        let bytes = document(
            &[
                page(text(50.0, 700.0, 12.0, "token first")),
                page(text(50.0, 700.0, 12.0, "token second")),
            ],
            &[],
        );
        let found = find_text(
            &bytes,
            &FindTextOptions {
                accent_insensitive: true,
                case_insensitive: true,
                occurrence: FindOccurrence::First,
                page_indexes: Some(alloc::vec![1]),
                query: "token".to_owned(),
            },
            &Limits::default(),
        )
        .unwrap();
        assert_eq!(found.matches[0].page_index, 1);
    }
}
