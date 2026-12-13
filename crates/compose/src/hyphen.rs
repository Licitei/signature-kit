use alloc::collections::BTreeMap;
use core::cell::OnceCell;
use core::str;

const ENGLISH: &[u8] = include_bytes!("../data/hyph-en-us.bin");
const EXCEPTION: u8 = 0x1F;
const PORTUGUESE: &[u8] = include_bytes!("../data/hyph-pt.bin");

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub(crate) enum Language {
    English,
    Portuguese,
}

#[derive(Debug, Default)]
pub(crate) struct Hyphenator {
    english: OnceCell<Patterns>,
    portuguese: OnceCell<Patterns>,
}

#[derive(Debug, Default)]
struct Patterns {
    edges: Vec<(char, u32)>,
    exceptions: Vec<(Vec<char>, Vec<usize>)>,
    nodes: Vec<Node>,
    values: Vec<u8>,
}

#[derive(Clone, Copy, Debug, Default)]
struct Node {
    edges: [u32; 2],
    values: [u32; 2],
}

impl Language {
    const fn data(self) -> &'static [u8] {
        match self {
            Self::English => ENGLISH,
            Self::Portuguese => PORTUGUESE,
        }
    }

    const fn minimums(self) -> (usize, usize) {
        match self {
            Self::English | Self::Portuguese => (2, 3),
        }
    }
}

impl Hyphenator {
    pub(crate) fn new() -> Self {
        Self::default()
    }

    fn patterns(&self, language: Language) -> &Patterns {
        let cell = match language {
            Language::English => &self.english,
            Language::Portuguese => &self.portuguese,
        };
        cell.get_or_init(|| Patterns::parse(language.data()))
    }

    pub(crate) fn points(&self, word: &str, language: Language) -> Vec<usize> {
        let (left, right) = language.minimums();
        let count = word.chars().count();
        if count < left.saturating_add(right)
            || !word.chars().all(char::is_alphabetic)
            || (count <= 5 && word.chars().all(char::is_uppercase))
        {
            return Vec::new();
        }
        let mut dotted = Vec::with_capacity(count.saturating_add(2));
        dotted.push('.');
        for character in word.chars() {
            let mut mapped = character.to_lowercase();
            match (mapped.next(), mapped.next()) {
                (Some(single), None) => dotted.push(single),
                _ => return Vec::new(),
            }
        }
        dotted.push('.');
        let values = self.patterns(language).values(&dotted);
        let last = count.saturating_sub(right);
        word.char_indices()
            .enumerate()
            .filter(|(position, _)| {
                (left..=last).contains(position)
                    && values
                        .get(position.saturating_add(1))
                        .is_some_and(|value| value & 1 == 1)
            })
            .map(|(_, (offset, _))| offset)
            .collect()
    }
}

impl Patterns {
    fn child(&self, node: u32, character: char) -> Option<u32> {
        let found = self.nodes.get(usize::try_from(node).ok()?)?;
        let [from, to] = found.edges.map(|edge| usize::try_from(edge).unwrap_or(0));
        let edges = self.edges.get(from..to)?;
        let index = edges
            .binary_search_by_key(&character, |&(label, _)| label)
            .ok()?;
        edges.get(index).map(|&(_, target)| target)
    }

    fn parse(data: &[u8]) -> Self {
        let mut tree: BTreeMap<(u32, char), u32> = BTreeMap::new();
        let mut terminals: Vec<Option<[u32; 2]>> = vec![None];
        let mut values = Vec::new();
        let mut exceptions = Vec::new();
        let mut previous: Vec<u8> = Vec::new();
        let mut rest = data;
        while let Some((&marker, tail)) = rest.split_first() {
            let length = tail
                .iter()
                .position(|byte| *byte <= EXCEPTION)
                .unwrap_or(tail.len());
            let (body, next) = tail.split_at(length);
            rest = next;
            if marker == EXCEPTION {
                if let Ok(text) = str::from_utf8(body) {
                    exceptions.push(exception(text));
                }
                continue;
            }
            previous.truncate(usize::from(marker));
            previous.extend_from_slice(body);
            let Ok(pattern) = str::from_utf8(&previous) else {
                continue;
            };
            let mut node = 0_u32;
            let mut digits = vec![0_u8];
            for character in pattern.chars() {
                if let Some(digit) = character.to_digit(10) {
                    if let (Some(last), Ok(value)) = (digits.last_mut(), u8::try_from(digit)) {
                        *last = value;
                    }
                    continue;
                }
                let fresh = u32::try_from(terminals.len()).unwrap_or(u32::MAX);
                let target = *tree.entry((node, character)).or_insert(fresh);
                if target == fresh {
                    terminals.push(None);
                }
                node = target;
                digits.push(0);
            }
            let start = u32::try_from(values.len()).unwrap_or(u32::MAX);
            values.extend_from_slice(&digits);
            let end = u32::try_from(values.len()).unwrap_or(u32::MAX);
            if let Some(slot) = terminals.get_mut(usize::try_from(node).unwrap_or(usize::MAX)) {
                *slot = Some([start, end]);
            }
        }
        let mut nodes: Vec<Node> = terminals
            .iter()
            .map(|terminal| Node {
                edges: [0, 0],
                values: terminal.unwrap_or_default(),
            })
            .collect();
        let mut edges = Vec::with_capacity(tree.len());
        for ((parent, character), target) in tree {
            let index = u32::try_from(edges.len()).unwrap_or(u32::MAX);
            edges.push((character, target));
            if let Some(found) = nodes.get_mut(usize::try_from(parent).unwrap_or(usize::MAX)) {
                if found.edges == [0, 0] {
                    found.edges = [index, index];
                }
                found.edges[1] = index.saturating_add(1);
            }
        }
        Self {
            edges,
            exceptions,
            nodes,
            values,
        }
    }

    fn values(&self, dotted: &[char]) -> Vec<u8> {
        let mut values = vec![0_u8; dotted.len().saturating_add(1)];
        let word = dotted
            .get(1..dotted.len().saturating_sub(1))
            .unwrap_or_default();
        if let Some((_, points)) = self
            .exceptions
            .iter()
            .find(|(exception, _)| exception == word)
        {
            for point in points {
                if let Some(slot) = values.get_mut(point.saturating_add(1)) {
                    *slot = 1;
                }
            }
            return values;
        }
        for start in 0..dotted.len() {
            let mut node = 0_u32;
            for &character in dotted.get(start..).unwrap_or_default() {
                let Some(next) = self.child(node, character) else {
                    break;
                };
                node = next;
                let Some(found) = self.nodes.get(usize::try_from(node).unwrap_or(usize::MAX))
                else {
                    break;
                };
                let [from, to] = found
                    .values
                    .map(|value| usize::try_from(value).unwrap_or(0));
                let digits = self.values.get(from..to).unwrap_or_default();
                for (slot, digit) in values.iter_mut().skip(start).zip(digits) {
                    *slot = (*slot).max(*digit);
                }
            }
        }
        values
    }
}

fn exception(text: &str) -> (Vec<char>, Vec<usize>) {
    let mut word = Vec::new();
    let mut points = Vec::new();
    for character in text.chars() {
        if character == '-' {
            points.push(word.len());
        } else {
            word.push(character);
        }
    }
    (word, points)
}

pub(crate) fn protected(token: &str) -> bool {
    let mut previous = ['\0', '\0'];
    for character in token.chars() {
        if character.is_numeric() || character == '@' {
            return true;
        }
        let [last, before] = previous;
        if last == '.' && before.is_alphabetic() && character.is_alphabetic() {
            return true;
        }
        previous = [character, last];
    }
    token.contains("://")
        || token
            .get(..4)
            .is_some_and(|start| start.eq_ignore_ascii_case("www."))
}

#[cfg(test)]
mod tests {
    use std::time::Instant;

    use super::*;

    fn split(hyphenator: &Hyphenator, word: &str, language: Language) -> String {
        let points = hyphenator.points(word, language);
        let mut out = String::new();
        for (offset, character) in word.char_indices() {
            if points.contains(&offset) {
                out.push('-');
            }
            out.push(character);
        }
        out
    }

    #[test]
    fn portuguese_words_follow_the_patterns() {
        let hyphenator = Hyphenator::new();
        let cases = [
            ("contrata\u{e7}\u{e3}o", "con-tra-ta-\u{e7}\u{e3}o"),
            ("licita\u{e7}\u{e3}o", "li-ci-ta-\u{e7}\u{e3}o"),
            ("responsabilidade", "res-pon-sa-bi-li-dade"),
            ("administra\u{e7}\u{e3}o", "ad-mi-nis-tra-\u{e7}\u{e3}o"),
            ("esclarecimentos", "es-cla-re-ci-men-tos"),
            ("pagamento", "pa-ga-mento"),
            ("fornecedor", "for-ne-ce-dor"),
            ("obriga\u{e7}\u{f5}es", "obri-ga-\u{e7}\u{f5}es"),
            ("excepcionalidade", "ex-cep-ci-o-na-li-dade"),
        ];
        for (word, expected) in cases {
            assert_eq!(split(&hyphenator, word, Language::Portuguese), expected);
        }
    }

    #[test]
    fn english_words_follow_the_patterns() {
        let hyphenator = Hyphenator::new();
        let cases = [
            ("hyphenation", "hy-phen-ation"),
            ("typesetting", "type-set-ting"),
            ("information", "in-for-ma-tion"),
            ("document", "doc-u-ment"),
            ("associate", "as-so-ciate"),
            ("present", "present"),
        ];
        for (word, expected) in cases {
            assert_eq!(split(&hyphenator, word, Language::English), expected);
        }
    }

    #[test]
    fn minimums_case_and_acronyms() {
        let hyphenator = Hyphenator::new();
        assert_eq!(
            split(&hyphenator, "CONTRATA\u{c7}\u{c3}O", Language::Portuguese),
            "CON-TRA-TA-\u{c7}\u{c3}O"
        );
        assert_eq!(
            split(&hyphenator, "Licita\u{e7}\u{e3}o", Language::Portuguese),
            "Li-ci-ta-\u{e7}\u{e3}o"
        );
        for word in ["CNPJ", "LGPD", "casa", "ato"] {
            assert_eq!(
                hyphenator.points(word, Language::Portuguese),
                Vec::<usize>::new()
            );
        }
        let points = hyphenator.points("amanh\u{e3}", Language::Portuguese);
        assert!(points.iter().all(|point| *point >= 2 && *point <= 4));
        for word in ["edital-123", "art.", "e-mail", "R$"] {
            assert_eq!(
                hyphenator.points(word, Language::Portuguese),
                Vec::<usize>::new()
            );
        }
    }

    #[test]
    fn protects_urls_mail_and_numbers() {
        for token in [
            "https://licitei.com.br/edital-123",
            "joao.silva@example.com",
            "12.345.678/0001-90",
            "123.456.789-09",
            "1.234,56",
            "2026",
            "www.licitei.com.br",
            "licitei.com.br",
            "(art.5\u{ba})",
        ] {
            assert!(protected(token), "{token}");
        }
        for token in [
            "contrata\u{e7}\u{e3}o,",
            "(licita\u{e7}\u{e3}o)",
            "guarda-chuva",
        ] {
            assert!(!protected(token), "{token}");
        }
    }

    #[test]
    fn hyphenates_ten_thousand_words_quickly() {
        let hyphenator = Hyphenator::new();
        let words = [
            "responsabilidade",
            "administra\u{e7}\u{e3}o",
            "esclarecimentos",
            "contratualmente",
        ];
        let started = Instant::now();
        let mut total = 0_usize;
        for word in words.iter().cycle().take(10_000) {
            total += hyphenator.points(word, Language::Portuguese).len();
        }
        assert!(total > 0);
        assert!(started.elapsed().as_millis() < 500);
    }
}
