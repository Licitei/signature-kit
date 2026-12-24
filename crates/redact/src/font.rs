use alloc::collections::BTreeSet;
use std::collections::HashSet;

use signature_kit_font::retain::Selection;

use crate::redact::drop_key;
use signature_kit_pdf_core::document::{Document, Transient};
use signature_kit_pdf_core::failure::{Failure, FailureCode, Outcome};
use signature_kit_pdf_core::font::Font;
use signature_kit_pdf_core::inspection::Limits;
use signature_kit_pdf_core::object::{Dict, ObjRef, Object, Resolver as _};
use signature_kit_pdf_core::write::collect_refs;

const FONT_FILES: [&[u8]; 3] = [b"FontFile", b"FontFile2", b"FontFile3"];
const LINES_PER_BLOCK: usize = 100;
const REVEALING_KEYS: [&[u8]; 16] = [
    b"CIDSet",
    b"CIDToGIDMap",
    b"CharProcs",
    b"CharSet",
    b"DescendantFonts",
    b"Differences",
    b"Encoding",
    b"FontDescriptor",
    b"FontFile",
    b"FontFile2",
    b"FontFile3",
    b"ToUnicode",
    b"UseCMap",
    b"W",
    b"W2",
    b"Widths",
];
const STREAM_KEYS: [&[u8]; 9] = [
    b"DL",
    b"DecodeParms",
    b"F",
    b"FDecodeParms",
    b"FFilter",
    b"Filter",
    b"Length",
    b"Length2",
    b"Length3",
];
const TYPE1_TRAILER: usize = 533;

#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord)]
pub(crate) struct Code {
    pub bits: u32,
    pub glyph: u32,
    pub length: usize,
}

impl Code {
    pub(crate) const UNREADABLE: Self = Self {
        bits: u32::MAX,
        glyph: u32::MAX,
        length: 0,
    };

    fn bytes(self) -> Vec<u8> {
        let all = self.bits.to_be_bytes();
        all.get(all.len().saturating_sub(self.length)..)
            .unwrap_or_default()
            .to_vec()
    }

    fn hex(self) -> String {
        hex(&self.bytes())
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum FontRole {
    Content,
    Form,
}

#[derive(Debug)]
pub(crate) struct FontUse {
    pub dict: Dict,
    pub gone: BTreeSet<Code>,
    pub number: Option<u32>,
    pub parts: HashSet<u32>,
    pub shown: BTreeSet<Code>,
}

impl FontUse {
    pub(crate) fn is_sensitive(&self) -> bool {
        !self.gone.is_subset(&self.shown)
    }

    pub(crate) fn shares(&self, parts: &HashSet<u32>) -> bool {
        self.number.is_some_and(|own| parts.contains(&own)) || !self.parts.is_disjoint(parts)
    }
}

#[derive(Debug, Default)]
pub(crate) struct Settled {
    pub dicts: Vec<(usize, Dict)>,
    pub spent: HashSet<u32>,
}

#[derive(Default)]
struct Shared {
    font: Option<Font>,
    gids: BTreeSet<u16>,
    is_kept: bool,
    is_named: bool,
}

struct Trimmer<'call, 'data> {
    document: &'call Document<'data>,
    limits: &'call Limits,
    programs: Vec<(u32, ObjRef)>,
    store: &'call mut dyn FnMut(Dict, &[u8]) -> Outcome<ObjRef>,
}

impl Trimmer<'_, '_> {
    fn descriptor(&self, dict: &mut Dict) -> Outcome<()> {
        let Some(mut descriptor) = self.dict_entry(dict, b"FontDescriptor")? else {
            return Ok(());
        };
        for key in [&b"CIDSet"[..], b"CharSet", b"Metadata"] {
            drop_key(&mut descriptor, key);
        }
        for key in FONT_FILES {
            if let Some(program) =
                descriptor
                    .get(key)
                    .and_then(Object::as_reference)
                    .and_then(|file| {
                        self.programs
                            .iter()
                            .find(|(number, _)| *number == file.number)
                    })
            {
                descriptor.insert(key, Object::Ref(program.1));
            }
        }
        dict.insert(b"FontDescriptor", Object::Dict(descriptor));
        Ok(())
    }

    fn dict_entry(&self, dict: &Dict, key: &[u8]) -> Outcome<Option<Dict>> {
        Ok(match dict.get(key) {
            Some(entry) => self.document.follow_transient(entry)?.as_dict().cloned(),
            None => None,
        })
    }

    fn encoding(&mut self, dict: &mut Dict, font: &Font, shown: &BTreeSet<Code>) -> Outcome<()> {
        let Some(entry) = dict.get(b"Encoding") else {
            return Ok(());
        };
        let resolved = self.document.follow_transient(entry)?;
        let replacement = match &*resolved {
            Object::Dict(source) => {
                let mut encoding = source.clone();
                if encoding.get(b"Differences").is_some() {
                    let mut names = Vec::new();
                    for code in shown {
                        if let Some(name) = font.render_name(code.bits) {
                            names.push(Object::Integer(i64::from(code.bits)));
                            names.push(Object::Name(name.to_vec()));
                        }
                    }
                    encoding.insert(b"Differences", Object::Array(names));
                }
                Object::Dict(encoding)
            }
            Object::Stream(source) if font.has_cids() => {
                let mut map = source.dict.clone();
                for key in STREAM_KEYS.into_iter().chain([&b"UseCMap"[..]]) {
                    drop_key(&mut map, key);
                }
                let entries: Vec<(Code, String)> = shown
                    .iter()
                    .map(|code| (*code, code.glyph.to_string()))
                    .collect();
                let mode = u8::from(font.is_vertical());
                map.insert(b"WMode", Object::Integer(i64::from(mode)));
                let prologue =
                    format!("/CMapName /Trimmed def\n/CMapType 1 def\n/WMode {mode} def\n");
                let data = character_map(&prologue, "cid", &entries);
                Object::Ref((self.store)(map, data.as_bytes())?)
            }
            Object::Array(_)
            | Object::Bool(_)
            | Object::Integer(_)
            | Object::Name(_)
            | Object::Null
            | Object::Real(_)
            | Object::Ref(_)
            | Object::Stream(_)
            | Object::String(_) => return Ok(()),
        };
        dict.insert(b"Encoding", replacement);
        Ok(())
    }

    fn glyph_map(&mut self, dict: &mut Dict, shown: &BTreeSet<Code>) -> Outcome<()> {
        let Some(entry) = dict.get(b"CIDToGIDMap") else {
            return Ok(());
        };
        let resolved = self.document.follow_transient(entry)?;
        let Some(stream) = resolved.as_stream() else {
            return Ok(());
        };
        let source = self.document.stream_data(stream)?;
        let mut table = Vec::new();
        for code in shown {
            let range = usize::try_from(code.glyph).ok().and_then(|cid| {
                let start = cid.checked_mul(2)?;
                Some(start..start.checked_add(2)?)
            });
            let Some(slot) = range else {
                continue;
            };
            if let Some(pair) = source.get(slot.clone()) {
                table.resize(table.len().max(slot.end), 0);
                if let Some(own) = table.get_mut(slot) {
                    own.copy_from_slice(pair);
                }
            }
        }
        let reference = (self.store)(Dict::default(), &table)?;
        dict.insert(b"CIDToGIDMap", Object::Ref(reference));
        Ok(())
    }

    fn load(&self, dict: &Dict) -> Outcome<Font> {
        Font::load_for_render(&Transient(self.document), dict, self.limits).map_err(unreadable)
    }

    fn trim(&mut self, font: &FontUse) -> Outcome<Dict> {
        let loaded = self.load(&font.dict)?;
        let mut dict = font.dict.clone();
        if dict.get(b"ToUnicode").is_some() {
            let entries: Vec<(Code, String)> = font
                .shown
                .iter()
                .filter_map(|code| {
                    Some((*code, format!("<{}>", utf16(&loaded.unicode(code.bits)?))))
                })
                .collect();
            drop_key(&mut dict, b"ToUnicode");
            if !entries.is_empty() {
                let prologue = "/CMapName /Adobe-Identity-UCS def\n/CMapType 2 def\n";
                let data = character_map(prologue, "bf", &entries);
                let reference = (self.store)(Dict::default(), data.as_bytes())?;
                dict.insert(b"ToUnicode", Object::Ref(reference));
            }
        }
        self.encoding(&mut dict, &loaded, &font.shown)?;
        if is_simple(&font.dict) {
            self.widths(&mut dict, &font.shown)?;
            if let Some(source) = self.dict_entry(&dict, b"CharProcs")? {
                let names: HashSet<Vec<u8>> = font
                    .shown
                    .iter()
                    .filter_map(|code| loaded.render_name(code.bits).map(<[u8]>::to_vec))
                    .collect();
                let mut procedures = source;
                procedures.entries.retain(|(name, _)| names.contains(name));
                dict.insert(b"CharProcs", Object::Dict(procedures));
            }
            self.descriptor(&mut dict)?;
            return Ok(dict);
        }
        let Some(mut descendant) = descendant(self.document, &dict)? else {
            return Ok(dict);
        };
        if loaded.has_cids() {
            let mut seen: HashSet<u32> = HashSet::new();
            let mut widths = Vec::new();
            let mut metrics = Vec::new();
            for code in font.shown.iter().filter(|code| seen.insert(code.glyph)) {
                let cid = Object::Integer(i64::from(code.glyph));
                let mut glyphs = Vec::new();
                loaded.decode_codes(&code.bytes(), &mut glyphs);
                if let Some(glyph) = glyphs.first() {
                    widths.push(cid.clone());
                    widths.push(Object::Array(vec![thousandths(glyph.advance)]));
                }
                let found = loaded.vertical_metrics(code.glyph);
                metrics.push(cid);
                metrics.push(Object::Array(vec![
                    thousandths(-found.advance),
                    thousandths(found.origin_x),
                    thousandths(found.origin_y),
                ]));
            }
            for (key, values) in [(b"W".as_slice(), widths), (b"W2", metrics)] {
                if descendant.get(key).is_some() {
                    descendant.insert(key, Object::Array(values));
                }
            }
            self.glyph_map(&mut descendant, &font.shown)?;
        }
        self.descriptor(&mut descendant)?;
        dict.insert(
            b"DescendantFonts",
            Object::Array(vec![Object::Dict(descendant)]),
        );
        Ok(dict)
    }

    fn trim_programs(&mut self, fonts: &[(&FontUse, FontRole)]) -> Outcome<()> {
        let mut files: Vec<(u32, Shared)> = Vec::new();
        for (font, role) in fonts {
            let Some(file) = font_file(self.document, &font.dict)? else {
                continue;
            };
            let slot = files
                .iter()
                .position(|(number, _)| *number == file)
                .unwrap_or_else(|| {
                    files.push((file, Shared::default()));
                    files.len().saturating_sub(1)
                });
            let Some((_, entry)) = files.get_mut(slot) else {
                continue;
            };
            let loaded = self.load(&font.dict)?;
            let is_simple = is_simple(&font.dict);
            entry.is_kept |= *role == FontRole::Form || !(is_simple || loaded.has_cids());
            entry.is_named |= is_simple;
            entry.gids.extend(
                font.shown
                    .iter()
                    .flat_map(|code| loaded.glyph_choices(code.glyph))
                    .flatten(),
            );
            entry.font = Some(loaded);
        }
        for (file, entry) in files {
            let selection = if entry.is_named {
                Selection::Names
            } else {
                Selection::Glyphs
            };
            let retained = entry
                .font
                .as_ref()
                .and_then(Font::program)
                .filter(|_| !entry.is_kept)
                .and_then(|program| program.retained(&entry.gids, selection));
            let Some(program) = retained else {
                continue;
            };
            let source = self.document.follow_transient(&reference(file))?;
            let mut stream = source.as_dict().cloned().unwrap_or_default();
            for key in STREAM_KEYS.into_iter().chain([&b"Metadata"[..]]) {
                drop_key(&mut stream, key);
            }
            let data = program.data();
            for (key, length) in program_lengths(data) {
                stream.insert(key, Object::Integer(i64::try_from(length).unwrap_or(0)));
            }
            let stored = (self.store)(stream, data)?;
            self.programs.push((file, stored));
        }
        Ok(())
    }

    fn widths(&self, dict: &mut Dict, shown: &BTreeSet<Code>) -> Outcome<()> {
        let Some(entry) = dict.get(b"Widths") else {
            return Ok(());
        };
        let declared = self.document.follow_transient(entry)?;
        let start = match dict.get(b"FirstChar") {
            Some(value) => self.document.follow_transient(value)?.as_integer(),
            None => None,
        }
        .unwrap_or(0);
        let mut first = 0;
        let mut last = 0;
        let mut widths = Vec::new();
        for code in shown.iter().map(|code| i64::from(code.bits)) {
            let found = code
                .checked_sub(start)
                .and_then(|offset| usize::try_from(offset).ok())
                .and_then(|offset| declared.as_array()?.get(offset));
            if let Some(width) = found
                && (widths.is_empty() || code > last)
            {
                if widths.is_empty() {
                    first = code;
                } else {
                    widths.extend((last..code).skip(1).map(|_| Object::Integer(0)));
                }
                last = code;
                widths.push((*self.document.follow_transient(width)?).clone());
            }
        }
        if widths.is_empty() {
            widths.push(Object::Integer(0));
        }
        dict.insert(b"FirstChar", Object::Integer(first));
        dict.insert(b"LastChar", Object::Integer(last));
        dict.insert(b"Widths", Object::Array(widths));
        Ok(())
    }
}

fn character_map(prologue: &str, kind: &str, entries: &[(Code, String)]) -> String {
    let mut text = String::from("/CIDInit /ProcSet findresource begin\n12 dict begin\nbegincmap\n");
    text.push_str(prologue);
    let mut seen: HashSet<Vec<u8>> = HashSet::new();
    let mut spaces: Vec<String> = Vec::new();
    for (code, _) in entries {
        let mut prefix = code.bytes();
        let _: Option<u8> = prefix.pop();
        let own = hex(&prefix);
        if seen.insert(prefix) {
            spaces.push(format!("<{own}00> <{own}FF>\n"));
        }
    }
    let lines: Vec<String> = entries
        .iter()
        .map(|(code, value)| format!("<{}> {value}\n", code.hex()))
        .collect();
    for (name, rows) in [("codespacerange", spaces), (&*format!("{kind}char"), lines)] {
        for block in rows.chunks(LINES_PER_BLOCK) {
            text.extend([&*block.len().to_string(), " begin", name, "\n"]);
            text.extend(block.iter().map(String::as_str));
            text.extend(["end", name, "\n"]);
        }
    }
    text.push_str("endcmap\nCMapName currentdict /CMap defineresource pop\nend\nend\n");
    text
}

fn descendant(document: &Document<'_>, dict: &Dict) -> Outcome<Option<Dict>> {
    let Some(entry) = dict.get(b"DescendantFonts") else {
        return Ok(None);
    };
    let fonts = document.follow_transient(entry)?;
    Ok(match fonts.as_array().and_then(<[Object]>::first) {
        Some(font) => document.follow_transient(font)?.as_dict().cloned(),
        None => None,
    })
}

pub(crate) fn descriptor(document: &Document<'_>, dict: &Dict) -> Outcome<Option<Dict>> {
    let inner = descendant(document, dict)?;
    let owner = [Some(dict), inner.as_ref()]
        .into_iter()
        .flatten()
        .find_map(|font| font.get(b"FontDescriptor"));
    Ok(match owner {
        Some(entry) => document.follow_transient(entry)?.as_dict().cloned(),
        None => None,
    })
}

pub(crate) fn font_file(document: &Document<'_>, dict: &Dict) -> Outcome<Option<u32>> {
    Ok(descriptor(document, dict)?.and_then(|found| {
        FONT_FILES
            .iter()
            .find_map(|key| found.get(key)?.as_reference())
            .map(|file| file.number)
    }))
}

pub(crate) fn font_parts(document: &Document<'_>, dict: &Dict) -> Outcome<HashSet<u32>> {
    let mut parts = HashSet::new();
    let mut queue: Vec<Object> = vec![Object::Dict(dict.clone())];
    while let Some(object) = queue.pop() {
        let mut found = Vec::new();
        if let Some(entries) = object.as_dict() {
            for key in REVEALING_KEYS {
                if let Some(value) = entries.get(key) {
                    if value.is_ref() {
                        collect_refs(value, &mut found);
                    } else if key != b"CharProcs" {
                        queue.push(value.clone());
                    }
                }
            }
        } else if let Some(items) = object.as_array() {
            found.extend(items.iter().filter_map(Object::as_reference));
        }
        for part in found {
            if parts.insert(part.number) {
                let value = document.follow_transient(&Object::Ref(part))?;
                let is_table = value
                    .as_dict()
                    .is_some_and(|table| REVEALING_KEYS.iter().any(|key| table.get(key).is_some()))
                    || value.as_array().is_some();
                if is_table {
                    queue.push((*value).clone());
                }
            }
        }
    }
    Ok(parts)
}

fn hex(bytes: &[u8]) -> String {
    bytes
        .iter()
        .flat_map(|byte| [byte >> 4_u32, byte & 15])
        .filter_map(|digit| char::from_digit(u32::from(digit), 16))
        .map(|digit| digit.to_ascii_uppercase())
        .collect()
}

fn is_simple(dict: &Dict) -> bool {
    dict.get(b"DescendantFonts").is_none()
}

pub(crate) fn is_subset(dict: &Dict) -> bool {
    let name = dict
        .get(b"BaseFont")
        .and_then(Object::as_name)
        .unwrap_or_default();
    name.get(6) == Some(&b'+')
        && name
            .get(..6)
            .is_some_and(|tag| tag.iter().all(u8::is_ascii_uppercase))
}

fn program_lengths(data: &[u8]) -> Vec<(&'static [u8], usize)> {
    let private = data
        .windows(6)
        .position(|window| window == b"eexec\n")
        .filter(|_| data.starts_with(b"%!"));
    let Some(at) = private else {
        return vec![(b"Length1", data.len())];
    };
    let clear = at.saturating_add(6);
    let trailer = TYPE1_TRAILER.min(data.len().saturating_sub(clear));
    vec![
        (b"Length1", clear),
        (
            b"Length2",
            data.len().saturating_sub(clear).saturating_sub(trailer),
        ),
        (b"Length3", trailer),
    ]
}

const fn reference(number: u32) -> Object {
    Object::Ref(ObjRef {
        number,
        generation: 0,
    })
}

pub(crate) fn settle(
    document: &Document<'_>,
    limits: &Limits,
    fonts: &[FontUse],
    role: &dyn Fn(&FontUse) -> FontRole,
    store: &mut dyn FnMut(Dict, &[u8]) -> Outcome<ObjRef>,
) -> Outcome<Settled> {
    let mut spent: HashSet<u32> = HashSet::new();
    for font in fonts.iter().filter(|font| font.is_sensitive()) {
        spent.extend(font.number);
        spent.extend(&font.parts);
    }
    let touched: Vec<(usize, &FontUse, FontRole)> = fonts
        .iter()
        .enumerate()
        .filter(|(_, font)| font.is_sensitive() || font.shares(&spent))
        .map(|(slot, font)| (slot, font, role(font)))
        .collect();
    let mut trimmer = Trimmer {
        document,
        limits,
        programs: Vec::new(),
        store,
    };
    let drawn: Vec<(&FontUse, FontRole)> = touched
        .iter()
        .filter(|(_, font, own)| !font.shown.is_empty() || *own == FontRole::Form)
        .map(|(_, font, own)| (*font, *own))
        .collect();
    trimmer.trim_programs(&drawn)?;
    let mut settled = Settled::default();
    let mut kept: HashSet<u32> = fonts.iter().filter_map(|font| font.number).collect();
    for (slot, font, own) in touched {
        let dict = if own == FontRole::Form {
            let mut dict = font.dict.clone();
            drop_key(&mut dict, b"ToUnicode");
            kept.extend(font_parts(document, &dict)?);
            dict
        } else if font.shown.is_empty() {
            stand_in(document, limits, &font.dict)
        } else {
            let dict = trimmer.trim(font)?;
            kept.extend(font_file(document, &dict)?);
            dict
        };
        settled.dicts.push((slot, dict));
    }
    settled.spent = spent.difference(&kept).copied().collect();
    Ok(settled)
}

fn stand_in(document: &Document<'_>, limits: &Limits, source: &Dict) -> Dict {
    let name = |text: &[u8]| Object::Name(text.to_vec());
    let mut dict = Dict::default();
    dict.insert(b"Type", name(b"Font"));
    dict.insert(b"BaseFont", name(b"Helvetica"));
    let is_vertical = !is_simple(source)
        && Font::load(&Transient(document), source, limits).is_ok_and(|font| font.is_vertical());
    if !is_vertical {
        dict.insert(b"Subtype", name(b"Type1"));
        return dict;
    }
    let mut system = Dict::default();
    system.insert(b"Registry", Object::String(b"Adobe".to_vec()));
    system.insert(b"Ordering", Object::String(b"Identity".to_vec()));
    system.insert(b"Supplement", Object::Integer(0));
    let mut descendant = dict.clone();
    descendant.insert(b"Subtype", name(b"CIDFontType0"));
    descendant.insert(b"CIDSystemInfo", Object::Dict(system));
    dict.insert(b"Subtype", name(b"Type0"));
    dict.insert(b"Encoding", name(b"Identity-V"));
    dict.insert(
        b"DescendantFonts",
        Object::Array(vec![Object::Dict(descendant)]),
    );
    dict
}

fn thousandths(value: f64) -> Object {
    Object::Real((value * 1_000_000.0_f64).round() / 1_000.0_f64)
}

#[cold]
fn unreadable(failure: Failure) -> Failure {
    if failure.code == FailureCode::LimitExceeded {
        failure
    } else {
        Failure::new(
            FailureCode::UnsupportedFeature,
            "removed text shares a font that cannot be read",
        )
    }
}

fn utf16(codepoints: &[u32]) -> String {
    let bytes: Vec<u8> = codepoints
        .iter()
        .filter_map(|value| char::from_u32(*value))
        .flat_map(|character| character.encode_utf16(&mut [0; 2]).to_vec())
        .flat_map(u16::to_be_bytes)
        .collect();
    hex(&bytes)
}
