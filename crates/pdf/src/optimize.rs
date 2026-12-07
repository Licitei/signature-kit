use alloc::collections::VecDeque;
use alloc::rc::Rc;
#[cfg(test)]
use core::sync::atomic::{AtomicBool, Ordering};
use std::collections::{HashMap, HashSet};

use crate::deflate::{zlib_compress, zlib_compress_best};
use crate::display::multiply;
use crate::document::Document;
use crate::failure::{Failure, FailureCode, Outcome};
use crate::inspection::Limits;
use crate::num::{f64_to_i64, f64_to_usize, usize_to_f64};
use crate::object::{Dict, ObjRef, Object, Resolver as _, Stream};
use crate::optimize_jpeg::{JpegImage, jpeg_image};
use crate::revision::{Analysis, analyze};
use crate::syntax::{ContentLexer, Operand};
use crate::write::{Body, Changes, Packing, rewrite};

const MAX_FORM_DEPTH: usize = 24;
const MAX_OPERANDS: usize = 256;
const MATRIX_IDENTITY: [f64; 6] = [1.0_f64, 0.0_f64, 0.0_f64, 1.0_f64, 0.0_f64, 0.0_f64];

const COMPRESS_PROBE_INPUT: usize = 1 << 20;
const COMPRESS_REWRITE_MIN: usize = 4 << 10;
const COMPRESS_PROBE_LEN: usize = 64 << 10;
const COMPRESS_PROBE_PERCENT: usize = 95;

#[cfg(test)]
static FORCE_TEST_COLLISIONS: AtomicBool = AtomicBool::new(false);

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
#[expect(
    clippy::exhaustive_structs,
    reason = "the WASM ABI and TypeScript schema share this exact option contract"
)]
#[expect(
    clippy::struct_excessive_bools,
    reason = "each sanitize switch is an independent bit in the compact WASM ABI"
)]
pub struct SanitizeOptions {
    pub embedded_files: bool,
    pub info: bool,
    pub javascript: bool,
    pub piece_info: bool,
    pub thumbnails: bool,
    pub xmp_metadata: bool,
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
#[expect(
    clippy::exhaustive_structs,
    reason = "the WASM ABI and TypeScript schema share this exact option contract"
)]
#[expect(
    clippy::module_name_repetitions,
    reason = "the public operation name is optimize, so the option type keeps that prefix"
)]
pub struct OptimizeOptions {
    pub invalidate_signatures: bool,
    pub jpeg_quality: Option<u32>,
    pub max_image_dpi: Option<u32>,
    pub sanitize: SanitizeOptions,
}

#[derive(Clone, Debug, Default, PartialEq, Eq)]
#[expect(
    clippy::exhaustive_structs,
    reason = "the WASM ABI and TypeScript schema share this exact stats contract"
)]
#[expect(
    clippy::module_name_repetitions,
    reason = "the public operation name is optimize, so the stats type keeps that prefix"
)]
pub struct OptimizeStats {
    pub duplicate_bytes_after: u64,
    pub duplicate_bytes_before: u64,
    pub duplicates_merged: u64,
    pub embedded_files_removed: u64,
    pub image_bytes_after: u64,
    pub image_bytes_before: u64,
    pub images_downsampled: u64,
    pub images_seen: u64,
    pub info_removed: u64,
    pub input_bytes: u64,
    pub javascript_removed: u64,
    pub metadata_bytes_before: u64,
    pub metadata_entries_removed: u64,
    pub objects_after: u64,
    pub objects_before: u64,
    pub objects_dropped: u64,
    pub output_bytes: u64,
    pub piece_info_removed: u64,
    pub recompressed_bytes_after: u64,
    pub recompressed_bytes_before: u64,
    pub streams_recompressed: u64,
    pub streams_seen: u64,
    pub thumbnails_removed: u64,
    pub xmp_metadata_removed: u64,
}

#[derive(Clone, Debug, PartialEq, Eq)]
#[expect(
    clippy::exhaustive_structs,
    reason = "the WASM ABI and TypeScript schema share this exact result contract"
)]
pub struct OptimizedPdf {
    pub bytes: Vec<u8>,
    pub stats: OptimizeStats,
}

#[derive(Clone, Debug)]
struct Prepared {
    data: Option<Vec<u8>>,
    object: Object,
}

#[derive(Clone, Copy, Debug, PartialEq)]
struct ImagePlacement {
    dpi: f64,
}

type DecodeCache = HashMap<u32, Rc<[u8]>>;
type Placements = HashMap<u32, ImagePlacement>;

struct Entries {
    index: HashMap<u32, u32>,
    items: Vec<(u32, Option<Prepared>)>,
    len: usize,
}

impl Entries {
    fn get(&self, number: u32) -> Option<&Prepared> {
        let position = self.position(number)?;
        self.items.get(position)?.1.as_ref()
    }

    fn insert(&mut self, number: u32, prepared: Prepared) {
        let position = u32::try_from(self.items.len()).unwrap_or(u32::MAX);
        self.items.push((number, Some(prepared)));
        let _: Option<u32> = self.index.insert(number, position);
        self.len = self.len.saturating_add(1);
    }

    fn position(&self, number: u32) -> Option<usize> {
        usize::try_from(*self.index.get(&number)?).ok()
    }

    fn remove(&mut self, number: u32) -> Option<Prepared> {
        let position = usize::try_from(self.index.remove(&number)?).ok()?;
        let taken = self.items.get_mut(position)?.1.take()?;
        self.len = self.len.saturating_sub(1);
        Some(taken)
    }

    fn values_mut(&mut self) -> impl Iterator<Item = &mut Prepared> {
        self.items.iter_mut().filter_map(|(_, item)| item.as_mut())
    }
}

type EqualityState = (HashMap<(u32, u32), bool>, HashSet<(u32, u32)>);

struct ObjectHasher {
    memo: Vec<Option<[u8; 32]>>,
    visiting: Vec<bool>,
}

impl ObjectHasher {
    fn hash_number(
        &mut self,
        entries: &Entries,
        document: &Document<'_>,
        number: u32,
    ) -> Option<[u8; 32]> {
        let position = entries.position(number)?;
        if let Some(hash) = self.memo.get(position).copied().flatten() {
            return Some(hash);
        }
        if self.visiting.get(position).copied().unwrap_or(false) {
            return None;
        }
        if let Some(slot) = self.visiting.get_mut(position) {
            *slot = true;
        }
        let item = entries.get(number)?;
        let mut canonical = Vec::new();
        append_canonical(
            &mut canonical,
            &item.object,
            matches!(item.object, Object::Stream(_)),
            entries,
            document,
            self,
        );
        let digest = match (&item.object, &item.data) {
            (Object::Stream(_stream), Some(data)) => structural_hash_parts(&[&canonical, data]),
            (Object::Stream(stream), None) => {
                let encoded = stream.encoded_bytes(document.bytes()).ok()?;
                structural_hash_parts(&[&canonical, encoded])
            }
            _ => structural_hash_parts(&[&canonical]),
        };
        if let Some(slot) = self.visiting.get_mut(position) {
            *slot = false;
        }
        if let Some(slot) = self.memo.get_mut(position) {
            *slot = Some(digest);
        }
        Some(digest)
    }
    fn new(len: usize) -> Self {
        Self {
            memo: vec![None; len],
            visiting: vec![false; len],
        }
    }
}

#[expect(
    clippy::missing_errors_doc,
    reason = "the TypeScript bindings document the public error contract"
)]
#[expect(
    clippy::missing_inline_in_public_items,
    reason = "release LTO chooses inlining across the internal Rust boundary"
)]
pub fn optimize(pdf: &[u8], options: OptimizeOptions, limits: &Limits) -> Outcome<OptimizedPdf> {
    if options
        .jpeg_quality
        .is_some_and(|quality| !(1..=100).contains(&quality))
    {
        return Err(Failure::request("jpegQuality must be between 1 and 100"));
    }
    let document = Document::open(pdf, limits)?;
    if document.is_encrypted() {
        return Err(Failure::new(
            FailureCode::EncryptedPdf,
            "encrypted PDFs cannot be optimized without a password",
        ));
    }
    let signatures = analyze(pdf, Analysis::Dictionaries);
    if !signatures.dictionaries.is_empty() && !options.invalidate_signatures {
        return Err(Failure::new(
            FailureCode::SignedPdf,
            "PDF contains signatures; pass invalidateSignatures to rewrite it",
        ));
    }
    let trailer = document.trailer();
    let root = trailer
        .get(b"Root")
        .and_then(Object::as_reference)
        .ok_or_else(|| Failure::invalid("missing document catalog"))?;
    let info = if options.sanitize.info {
        None
    } else {
        trailer.get(b"Info").and_then(Object::as_reference)
    };
    let objects = collect_objects(&document, root, info)?;
    let masks = if options.jpeg_quality.is_some() || options.max_image_dpi.is_some() {
        image_mask_references(&objects)
    } else {
        HashSet::new()
    };
    let mut cache = DecodeCache::new();
    let placements = match options.max_image_dpi {
        Some(_) => scan_placements(&document, &mut cache)?,
        None => Placements::new(),
    };
    let mut stats = OptimizeStats {
        info_removed: u64::from(
            options.sanitize.info && info.is_none() && trailer.get(b"Info").is_some(),
        ),
        input_bytes: u64::try_from(pdf.len()).unwrap_or(u64::MAX),
        objects_before: u64::try_from(document.object_count()).unwrap_or(u64::MAX),
        ..OptimizeStats::default()
    };
    let mut prepared = Entries {
        index: HashMap::new(),
        items: Vec::new(),
        len: 0,
    };
    for (number, shared) in objects {
        let object = Rc::try_unwrap(shared).unwrap_or_else(|cached| (*cached).clone());
        let sanitized = if options.sanitize == SanitizeOptions::default() {
            object
        } else {
            sanitize_object(
                &document,
                &object,
                number,
                root.number,
                options.sanitize,
                &mut stats,
            )
        };
        let transformed = transform_stream(
            &document,
            number,
            sanitized,
            options,
            masks.contains(&number),
            &placements,
            &mut cache,
            &mut stats,
        )?;
        prepared.insert(number, transformed);
    }
    drop(cache);
    deduplicate(&document, &mut prepared, &mut stats);
    let reachable = reachable(
        &prepared,
        root.number,
        info.map(|reference| reference.number),
    );
    let retired: Vec<u32> = prepared
        .items
        .iter()
        .filter_map(|(number, item)| item.as_ref().map(|_| *number))
        .filter(|number| !reachable.contains(number))
        .collect();
    for number in retired {
        drop(prepared.remove(number));
    }
    stats.objects_after = u64::try_from(prepared.len).unwrap_or(u64::MAX);
    stats.objects_dropped = stats.objects_before.saturating_sub(stats.objects_after);
    let mut changed = Changes::default();
    for (number, slot) in prepared.items {
        if let Some(item) = slot {
            changed.insert(
                number,
                Body {
                    data: item.data,
                    generation: 0,
                    object: item.object,
                },
            );
        }
    }
    let bytes = rewrite(&document, &changed, Packing::ObjectStreams)?;
    stats.output_bytes = u64::try_from(bytes.len()).unwrap_or(u64::MAX);
    Ok(OptimizedPdf { bytes, stats })
}

fn add_refs(object: &Object, out: &mut Vec<ObjRef>) {
    match object {
        Object::Ref(reference) => out.push(*reference),
        Object::Array(items) => {
            for item in items {
                add_refs(item, out);
            }
        }
        Object::Dict(dict) => {
            for (_, value) in &dict.entries {
                add_refs(value, out);
            }
        }
        Object::Stream(stream) => {
            for (_, value) in &stream.dict.entries {
                add_refs(value, out);
            }
        }
        Object::Bool(_)
        | Object::Integer(_)
        | Object::Name(_)
        | Object::Null
        | Object::Real(_)
        | Object::String(_) => {}
    }
}

fn collect_objects(
    document: &Document<'_>,
    root: ObjRef,
    info: Option<ObjRef>,
) -> Outcome<Vec<(u32, Rc<Object>)>> {
    let mut objects = Vec::new();
    let mut seen = HashSet::new();
    let mut queue = VecDeque::from([root]);
    if let Some(reference) = info {
        queue.push_back(reference);
    }
    while let Some(reference) = queue.pop_front() {
        if !seen.insert(reference.number) {
            continue;
        }
        let object = document.load_transient(reference)?;
        if matches!(*object, Object::Null) {
            continue;
        }
        let mut refs = Vec::new();
        add_refs(&object, &mut refs);
        for item in refs {
            queue.push_back(item);
        }
        objects.push((reference.number, object));
    }
    Ok(objects)
}

fn decoded_stream(
    document: &Document<'_>,
    cache: &mut DecodeCache,
    number: Option<u32>,
    stream: &Stream,
) -> Outcome<Rc<[u8]>> {
    if let Some(cache_key) = number
        && let Some(hit) = cache.get(&cache_key)
    {
        return Ok(Rc::clone(hit));
    }
    let decoded: Rc<[u8]> = Rc::from(document.stream_data(stream)?);
    if let Some(cache_key) = number {
        drop(cache.insert(cache_key, Rc::clone(&decoded)));
    }
    Ok(decoded)
}

fn resource_entry(document: &Document<'_>, resources: &Object, name: &[u8]) -> Option<Object> {
    let resolved_resources = document.follow(resources).ok()?;
    let xobjects = resolved_resources
        .as_dict()?
        .get(b"XObject")
        .and_then(|value| document.follow(value).ok());
    let xobject_dict = xobjects.as_deref().and_then(Object::as_dict)?;
    xobject_dict.get(name).cloned()
}

fn scan_content_object(
    document: &Document<'_>,
    object: &Object,
    resources: &Object,
    matrix: [f64; 6],
    cache: &mut DecodeCache,
    placements: &mut Placements,
    depth: usize,
) -> Outcome<()> {
    let reference = object.as_reference();
    let resolved = document.follow(object)?;
    match &*resolved {
        Object::Stream(stream) => {
            let data = decoded_stream(document, cache, reference.map(|item| item.number), stream)?;
            scan_content(document, &data, resources, matrix, cache, placements, depth)?;
        }
        Object::Array(items) => {
            for item in items {
                scan_content_object(document, item, resources, matrix, cache, placements, depth)?;
            }
        }
        Object::Bool(_)
        | Object::Dict(_)
        | Object::Integer(_)
        | Object::Name(_)
        | Object::Null
        | Object::Real(_)
        | Object::Ref(_)
        | Object::String(_) => {}
    }
    Ok(())
}

fn scan_placements(document: &Document<'_>, cache: &mut DecodeCache) -> Outcome<Placements> {
    let mut placements = Placements::new();
    for page in document.pages()? {
        let Some(contents) = page.dict.get(b"Contents") else {
            continue;
        };
        scan_content_object(
            document,
            contents,
            &page.resources,
            MATRIX_IDENTITY,
            cache,
            &mut placements,
            0,
        )?;
    }
    Ok(placements)
}

fn scan_content(
    document: &Document<'_>,
    data: &[u8],
    resources: &Object,
    initial: [f64; 6],
    cache: &mut DecodeCache,
    placements: &mut Placements,
    depth: usize,
) -> Outcome<()> {
    if depth >= MAX_FORM_DEPTH {
        return Ok(());
    }
    let mut lexer = ContentLexer::new(data);
    let mut operands: Vec<Operand<'_>> = Vec::new();
    let mut matrix = initial;
    let mut stack = Vec::new();
    while let Some(result) = lexer.operator(&mut operands, MAX_OPERANDS) {
        let Ok(code) = result else {
            continue;
        };
        match code {
            b"q" => stack.push(matrix),
            b"Q" => {
                if let Some(previous) = stack.pop() {
                    matrix = previous;
                }
            }
            b"cm" => {
                if let Some(update) = tail_matrix(&operands) {
                    matrix = multiply(&update, &matrix);
                }
            }
            b"Do" => {
                if let Some(name) = operands.last().and_then(Operand::as_name) {
                    scan_xobject(document, resources, name, matrix, cache, placements, depth)?;
                }
            }
            _ => {}
        }
    }
    Ok(())
}

fn scan_xobject(
    document: &Document<'_>,
    resources: &Object,
    name: &[u8],
    matrix: [f64; 6],
    cache: &mut DecodeCache,
    placements: &mut Placements,
    depth: usize,
) -> Outcome<()> {
    let Some(entry) = resource_entry(document, resources, name) else {
        return Ok(());
    };
    let reference = entry.as_reference();
    let object = document.follow(&entry)?;
    let Some(stream) = object.as_stream() else {
        return Ok(());
    };
    match stream.dict.get(b"Subtype").and_then(Object::as_name) {
        Some(b"Image") => {
            if let (Some(image_reference), Some(width), Some(height)) = (
                reference,
                integer_value(document, &stream.dict, b"Width"),
                integer_value(document, &stream.dict, b"Height"),
            ) && let Some(dpi) = image_dpi(matrix, width, height)
            {
                let _: &mut ImagePlacement = placements
                    .entry(image_reference.number)
                    .and_modify(|placement| placement.dpi = placement.dpi.max(dpi))
                    .or_insert(ImagePlacement { dpi });
            }
        }
        Some(b"Form") => {
            if depth.saturating_add(1) >= MAX_FORM_DEPTH {
                return Ok(());
            }
            let form_matrix = stream
                .dict
                .get(b"Matrix")
                .and_then(matrix_value)
                .unwrap_or(MATRIX_IDENTITY);
            let next_matrix = multiply(&form_matrix, &matrix);
            let next_resources = stream.dict.get(b"Resources").unwrap_or(resources);
            let data = decoded_stream(document, cache, reference.map(|item| item.number), stream)?;
            scan_content(
                document,
                &data,
                next_resources,
                next_matrix,
                cache,
                placements,
                depth.saturating_add(1),
            )?;
        }
        _ => {}
    }
    Ok(())
}

fn structural_hash_parts(parts: &[&[u8]]) -> [u8; 32] {
    #[cfg(test)]
    if FORCE_TEST_COLLISIONS.load(Ordering::Relaxed) {
        return [0; 32];
    }
    let mut first = 0xcbf2_9ce4_8422_2325_u64;
    let mut second = 0x8422_2325_cbf2_9ce4_u64;
    let mut third = 0x9e37_79b9_7f4a_7c15_u64;
    let mut fourth = 0x517c_c1b7_2722_0a95_u64;
    let mut len = 0_u64;
    for part in parts {
        len = len.saturating_add(u64::try_from(part.len()).unwrap_or(u64::MAX));
        for chunk in part.chunks(8) {
            let mut bytes = [0_u8; 8];
            for (slot, byte) in bytes.iter_mut().zip(chunk) {
                *slot = *byte;
            }
            let word = u64::from_le_bytes(bytes);
            first = (first ^ word).wrapping_mul(0x0100_0000_01b3);
            second = (second ^ word.rotate_left(29)).wrapping_mul(0x9e37_79b9_7f4a_7c15);
            third = third.wrapping_add(word).wrapping_mul(0xff51_afd7_ed55_8ccd);
            fourth = (fourth ^ word.swap_bytes()).wrapping_mul(0xc2b2_ae3d_27d4_eb4f);
        }
    }
    first = (first ^ len).wrapping_mul(0x9e37_79b9_7f4a_7c15);
    second = (second ^ len.rotate_left(17)).wrapping_mul(0x0100_0000_01b3);
    third = (third ^ first)
        .wrapping_add(len)
        .wrapping_mul(0x94d0_49bb_1331_11eb);
    fourth = (fourth ^ second)
        .wrapping_add(len.rotate_left(31))
        .wrapping_mul(0xbf58_476d_1ce4_e5b9);
    let mut out = [0_u8; 32];
    for (index, word) in [first, second, third, fourth].iter().enumerate() {
        if let Some(slot) =
            out.get_mut(index.saturating_mul(8)..index.saturating_add(1).saturating_mul(8))
        {
            slot.copy_from_slice(&word.to_be_bytes());
        }
    }
    out
}

fn tail_matrix(operands: &[Operand<'_>]) -> Option<[f64; 6]> {
    let start = operands.len().checked_sub(6)?;
    let values: Vec<f64> = operands
        .get(start..)?
        .iter()
        .filter_map(Operand::as_number)
        .collect();
    if values.len() != 6 {
        return None;
    }
    Some([
        *values.first()?,
        *values.get(1)?,
        *values.get(2)?,
        *values.get(3)?,
        *values.get(4)?,
        *values.get(5)?,
    ])
}

fn matrix_value(object: &Object) -> Option<[f64; 6]> {
    let values: Vec<f64> = object
        .as_array()?
        .iter()
        .filter_map(Object::as_number)
        .collect();
    if values.len() != 6 {
        return None;
    }
    Some([
        *values.first()?,
        *values.get(1)?,
        *values.get(2)?,
        *values.get(3)?,
        *values.get(4)?,
        *values.get(5)?,
    ])
}

fn image_dpi(matrix: [f64; 6], width: u32, height: u32) -> Option<f64> {
    let [a, b, c, d, _, _] = matrix;
    let x_units = (a * a + b * b).sqrt();
    let y_units = (c * c + d * d).sqrt();
    if !(x_units.is_finite() && y_units.is_finite()) || x_units <= 0.0_f64 || y_units <= 0.0_f64 {
        return None;
    }
    let x_dpi = f64::from(width) * 72.0_f64 / x_units;
    let y_dpi = f64::from(height) * 72.0_f64 / y_units;
    let dpi = x_dpi.max(y_dpi);
    (dpi.is_finite() && dpi > 0.0_f64).then_some(dpi)
}

pub(crate) fn integer_value(document: &Document<'_>, dict: &Dict, key: &[u8]) -> Option<u32> {
    let value = dict.get(key)?;
    let resolved = document.follow(value).ok()?;
    let integer = resolved.as_integer()?;
    u32::try_from(integer).ok()
}

fn javascript_action(document: &Document<'_>, object: &Object, depth: usize) -> bool {
    if depth >= 8 {
        return false;
    }
    let Ok(resolved) = document.follow(object) else {
        return false;
    };
    if let Some(items) = resolved.as_array() {
        return items
            .iter()
            .any(|item| javascript_action(document, item, depth.saturating_add(1)));
    }
    resolved.as_dict().is_some_and(|dict| {
        matches!(
            dict.get(b"S").and_then(Object::as_name),
            Some(b"JavaScript")
        )
    })
}

fn remove_key(dict: &mut Dict, key: &[u8]) -> Option<Object> {
    let position = dict
        .entries
        .iter()
        .position(|(name, _)| name.as_slice() == key)?;
    Some(dict.entries.remove(position).1)
}

fn sanitize_object(
    document: &Document<'_>,
    object: &Object,
    number: u32,
    root: u32,
    sanitize: SanitizeOptions,
    stats: &mut OptimizeStats,
) -> Object {
    match object {
        Object::Array(items) => Object::Array(
            items
                .iter()
                .map(|item| sanitize_object(document, item, number, root, sanitize, stats))
                .collect(),
        ),
        Object::Dict(dict) => {
            Object::Dict(sanitize_dict(document, dict, number, root, sanitize, stats))
        }
        Object::Stream(stream) => Object::Stream(Stream {
            data: stream.data.clone(),
            decrypted: stream.decrypted.clone(),
            dict: sanitize_dict(document, &stream.dict, number, root, sanitize, stats),
        }),
        Object::Bool(_)
        | Object::Integer(_)
        | Object::Name(_)
        | Object::Null
        | Object::Real(_)
        | Object::Ref(_)
        | Object::String(_) => object.clone(),
    }
}

fn count_removed_value(document: &Document<'_>, value: &Object, stats: &mut OptimizeStats) {
    let mut refs = Vec::new();
    add_refs(value, &mut refs);
    stats.metadata_entries_removed = stats
        .metadata_entries_removed
        .saturating_add(u64::try_from(refs.len().max(1)).unwrap_or(1));
    for reference in refs {
        if let Ok(object) = document.load(reference)
            && let Some(stream) = object.as_stream()
            && let Ok(bytes) = stream.encoded_bytes(document.bytes())
        {
            stats.metadata_bytes_before = stats
                .metadata_bytes_before
                .saturating_add(u64::try_from(bytes.len()).unwrap_or(u64::MAX));
        }
    }
}

fn sanitize_dict(
    document: &Document<'_>,
    dict: &Dict,
    number: u32,
    root: u32,
    sanitize: SanitizeOptions,
    stats: &mut OptimizeStats,
) -> Dict {
    let mut out = Dict::default();
    for (key, value) in &dict.entries {
        out.entries.push((
            key.clone(),
            sanitize_object(document, value, number, root, sanitize, stats),
        ));
    }
    if sanitize.piece_info
        && let Some(value) = remove_key(&mut out, b"PieceInfo")
    {
        count_removed_value(document, &value, stats);
        stats.piece_info_removed = stats.piece_info_removed.saturating_add(1);
    }
    if sanitize.thumbnails
        && let Some(value) = remove_key(&mut out, b"Thumb")
    {
        count_removed_value(document, &value, stats);
        stats.thumbnails_removed = stats.thumbnails_removed.saturating_add(1);
    }
    if sanitize.javascript {
        if let Some(value) = remove_key(&mut out, b"JavaScript") {
            count_removed_value(document, &value, stats);
            stats.javascript_removed = stats.javascript_removed.saturating_add(1);
        }
        if number == root
            && out
                .get(b"OpenAction")
                .is_some_and(|value| javascript_action(document, value, 0))
            && let Some(value) = remove_key(&mut out, b"OpenAction")
        {
            count_removed_value(document, &value, stats);
            stats.javascript_removed = stats.javascript_removed.saturating_add(1);
        }
    }
    if sanitize.embedded_files {
        if number == root
            && let Some(value) = remove_key(&mut out, b"AF")
        {
            count_removed_value(document, &value, stats);
            stats.embedded_files_removed = stats.embedded_files_removed.saturating_add(1);
        }
        if let Some(value) = remove_key(&mut out, b"EmbeddedFiles") {
            count_removed_value(document, &value, stats);
            stats.embedded_files_removed = stats.embedded_files_removed.saturating_add(1);
        }
        if let Some(value) = remove_key(&mut out, b"EF") {
            count_removed_value(document, &value, stats);
            stats.embedded_files_removed = stats.embedded_files_removed.saturating_add(1);
        }
    }
    if sanitize.xmp_metadata
        && let Some(value) = remove_key(&mut out, b"Metadata")
    {
        count_removed_value(document, &value, stats);
        stats.xmp_metadata_removed = stats.xmp_metadata_removed.saturating_add(1);
    }
    out
}

fn filter_kind(stream: &Stream) -> Option<bool> {
    match stream.dict.get(b"Filter") {
        None => Some(false),
        Some(Object::Name(name)) if matches!(name.as_slice(), b"FlateDecode" | b"Fl") => Some(true),
        Some(Object::Array(items)) if items.len() == 1 => match items.first() {
            Some(Object::Name(name)) if matches!(name.as_slice(), b"FlateDecode" | b"Fl") => {
                Some(true)
            }
            _ => None,
        },
        _ => None,
    }
}

fn image_components(document: &Document<'_>, dict: &Dict) -> Option<usize> {
    let space = dict.get(b"ColorSpace")?;
    let resolved = document.follow(space).ok()?;
    match resolved.as_name() {
        Some(b"DeviceGray") => Some(1),
        Some(b"DeviceRGB") => Some(3),
        _ => None,
    }
}

fn image_mask_references(objects: &[(u32, Rc<Object>)]) -> HashSet<u32> {
    objects
        .iter()
        .filter_map(|(_, object)| object.as_stream())
        .filter(|stream| stream.dict.get(b"Subtype").and_then(Object::as_name) == Some(b"Image"))
        .flat_map(|stream| [stream.dict.get(b"Mask"), stream.dict.get(b"SMask")])
        .filter_map(|mask| {
            mask.and_then(Object::as_reference)
                .map(|reference| reference.number)
        })
        .collect()
}

#[expect(
    clippy::too_many_arguments,
    reason = "image transformation uses the document-level mask and placement analysis"
)]
fn transform_stream(
    document: &Document<'_>,
    number: u32,
    object: Object,
    options: OptimizeOptions,
    is_mask: bool,
    placements: &Placements,
    cache: &mut DecodeCache,
    stats: &mut OptimizeStats,
) -> Outcome<Prepared> {
    let Object::Stream(stream) = object else {
        return Ok(Prepared { data: None, object });
    };
    stats.streams_seen = stats.streams_seen.saturating_add(1);
    let encoded_len = stream.encoded_bytes(document.bytes())?.len();
    let is_image = matches!(
        stream.dict.get(b"Subtype").and_then(Object::as_name),
        Some(b"Image")
    );
    if is_image {
        stats.images_seen = stats.images_seen.saturating_add(1);
        stats.image_bytes_before = stats
            .image_bytes_before
            .saturating_add(u64::try_from(encoded_len).unwrap_or(u64::MAX));
    }
    if is_image && !is_mask {
        let scale = placements.get(&number).and_then(|placement| {
            let dpi = f64::from(options.max_image_dpi?);
            (placement.dpi.round() > dpi).then_some(dpi / placement.dpi)
        });
        let candidate =
            if let Some(jpeg) = jpeg_image(document, &stream, options.jpeg_quality, scale) {
                record_jpeg(stats, encoded_len, &jpeg);
                Some(Prepared {
                    data: Some(jpeg.bytes),
                    object: Object::Stream(jpeg.stream),
                })
            } else {
                downsample_image(
                    document,
                    number,
                    &stream,
                    options.max_image_dpi,
                    placements,
                    cache,
                    stats,
                    encoded_len,
                )?
            };
        if let Some(prepared) = candidate {
            let output_len = prepared.data.as_ref().map_or(encoded_len, Vec::len);
            stats.image_bytes_after = stats
                .image_bytes_after
                .saturating_add(u64::try_from(output_len).unwrap_or(u64::MAX));
            return Ok(prepared);
        }
    }
    let filtered = filter_kind(&stream);
    if filtered.is_none() || (filtered == Some(true) && encoded_len < COMPRESS_REWRITE_MIN) {
        if is_image {
            stats.image_bytes_after = stats
                .image_bytes_after
                .saturating_add(u64::try_from(encoded_len).unwrap_or(u64::MAX));
        }
        return Ok(Prepared {
            data: None,
            object: Object::Stream(stream),
        });
    }
    let decoded = decoded_stream(document, cache, Some(number), &stream)?;
    if decoded.len() >= COMPRESS_PROBE_INPUT {
        let probe_len = decoded.len().min(COMPRESS_PROBE_LEN);
        let probe = zlib_compress(decoded.get(..probe_len).unwrap_or_default());
        if probe.len().saturating_mul(100) >= probe_len.saturating_mul(COMPRESS_PROBE_PERCENT) {
            drop(cache.remove(&number));
            if is_image {
                stats.image_bytes_after = stats
                    .image_bytes_after
                    .saturating_add(u64::try_from(encoded_len).unwrap_or(u64::MAX));
            }
            return Ok(Prepared {
                data: None,
                object: Object::Stream(stream),
            });
        }
    }
    let compressed = if encoded_len < COMPRESS_REWRITE_MIN {
        zlib_compress(&decoded)
    } else {
        zlib_compress_best(&decoded)
    };
    drop(cache.remove(&number));
    if compressed.len() >= encoded_len {
        if is_image {
            stats.image_bytes_after = stats
                .image_bytes_after
                .saturating_add(u64::try_from(encoded_len).unwrap_or(u64::MAX));
        }
        return Ok(Prepared {
            data: None,
            object: Object::Stream(stream),
        });
    }
    let mut dict = stream.dict.clone();
    dict.insert(b"Filter", Object::Name(b"FlateDecode".to_vec()));
    drop(remove_key(&mut dict, b"DecodeParms"));
    drop(remove_key(&mut dict, b"DP"));
    drop(remove_key(&mut dict, b"Length"));
    stats.streams_recompressed = stats.streams_recompressed.saturating_add(1);
    stats.recompressed_bytes_before = stats
        .recompressed_bytes_before
        .saturating_add(u64::try_from(encoded_len).unwrap_or(u64::MAX));
    stats.recompressed_bytes_after = stats
        .recompressed_bytes_after
        .saturating_add(u64::try_from(compressed.len()).unwrap_or(u64::MAX));
    if is_image {
        stats.image_bytes_after = stats
            .image_bytes_after
            .saturating_add(u64::try_from(compressed.len()).unwrap_or(u64::MAX));
    }
    Ok(Prepared {
        data: Some(compressed),
        object: Object::Stream(Stream {
            data: stream.data,
            decrypted: None,
            dict,
        }),
    })
}

fn record_jpeg(stats: &mut OptimizeStats, before: usize, jpeg: &JpegImage) {
    if jpeg.resized {
        stats.images_downsampled = stats.images_downsampled.saturating_add(1);
    }
    stats.streams_recompressed = stats.streams_recompressed.saturating_add(1);
    stats.recompressed_bytes_before = stats
        .recompressed_bytes_before
        .saturating_add(u64::try_from(before).unwrap_or(u64::MAX));
    stats.recompressed_bytes_after = stats
        .recompressed_bytes_after
        .saturating_add(u64::try_from(jpeg.bytes.len()).unwrap_or(u64::MAX));
}

#[expect(
    clippy::too_many_arguments,
    reason = "the image rewrite needs the stream, placement, cache, stats, and original size in one decision"
)]
fn downsample_image(
    document: &Document<'_>,
    number: u32,
    stream: &Stream,
    max_dpi: Option<u32>,
    placements: &Placements,
    cache: &mut DecodeCache,
    stats: &mut OptimizeStats,
    encoded_len: usize,
) -> Outcome<Option<Prepared>> {
    let Some(max_dpi_value) = max_dpi else {
        return Ok(None);
    };
    if !matches!(
        stream.dict.get(b"Subtype").and_then(Object::as_name),
        Some(b"Image")
    ) {
        return Ok(None);
    }
    let Some(placement) = placements.get(&number) else {
        return Ok(None);
    };
    if placement.dpi <= f64::from(max_dpi_value) {
        return Ok(None);
    }
    if stream.dict.get(b"SMask").is_some()
        || stream.dict.get(b"Mask").is_some()
        || stream.dict.get(b"Matte").is_some()
    {
        return Ok(None);
    }
    let Some(width) = integer_value(document, &stream.dict, b"Width") else {
        return Ok(None);
    };
    let Some(height) = integer_value(document, &stream.dict, b"Height") else {
        return Ok(None);
    };
    if integer_value(document, &stream.dict, b"BitsPerComponent") != Some(8)
        || width == 0
        || height == 0
    {
        return Ok(None);
    }
    let Some(components) = image_components(document, &stream.dict) else {
        return Ok(None);
    };
    if filter_kind(stream) != Some(true) && filter_kind(stream) != Some(false) {
        return Ok(None);
    }
    let scale = f64::from(max_dpi_value) / placement.dpi;
    let width_target = (f64::from(width) * scale).floor().max(1.0_f64);
    let height_target = (f64::from(height) * scale).floor().max(1.0_f64);
    let (Ok(out_width), Ok(out_height)) = (
        u32::try_from(f64_to_i64(width_target)),
        u32::try_from(f64_to_i64(height_target)),
    ) else {
        return Ok(None);
    };
    if out_width >= width || out_height >= height {
        return Ok(None);
    }
    let decoded = decoded_stream(document, cache, Some(number), stream)?;
    drop(cache.remove(&number));
    let expected = usize::try_from(width)
        .ok()
        .and_then(|pixel_width| pixel_width.checked_mul(usize::try_from(height).ok()?))
        .and_then(|pixels| pixels.checked_mul(components));
    if expected != Some(decoded.len()) {
        return Ok(None);
    }
    let resized = resize_area(
        &decoded,
        usize::try_from(width).unwrap_or(0),
        usize::try_from(height).unwrap_or(0),
        components,
        usize::try_from(out_width).unwrap_or(1),
        usize::try_from(out_height).unwrap_or(1),
    );
    let compressed = zlib_compress_best(&resized);
    if compressed.len() >= encoded_len {
        return Ok(None);
    }
    let mut dict = stream.dict.clone();
    dict.insert(b"Width", Object::Integer(i64::from(out_width)));
    dict.insert(b"Height", Object::Integer(i64::from(out_height)));
    dict.insert(b"Filter", Object::Name(b"FlateDecode".to_vec()));
    drop(remove_key(&mut dict, b"DecodeParms"));
    drop(remove_key(&mut dict, b"DP"));
    drop(remove_key(&mut dict, b"Length"));
    stats.images_downsampled = stats.images_downsampled.saturating_add(1);
    Ok(Some(Prepared {
        data: Some(compressed),
        object: Object::Stream(Stream {
            data: stream.data.clone(),
            decrypted: None,
            dict,
        }),
    }))
}

fn axis_weights(input: usize, output: usize) -> Vec<Vec<(usize, f64)>> {
    let scale = usize_to_f64(input) / usize_to_f64(output);
    let mut axes = Vec::with_capacity(output);
    for index in 0..output {
        let start = usize_to_f64(index) * scale;
        let end = usize_to_f64(index.saturating_add(1)) * scale;
        let first = start.floor().max(0.0_f64);
        let last = end.ceil().min(usize_to_f64(input));
        let mut weights = Vec::new();
        let mut sample = f64_to_usize(first);
        let stop = f64_to_usize(last).min(input);
        while sample < stop {
            let left = usize_to_f64(sample);
            let right = left + 1.0_f64;
            let overlap = end.min(right) - start.max(left);
            if overlap > 0.0_f64 {
                weights.push((sample, overlap / scale));
            }
            sample = sample.saturating_add(1);
        }
        axes.push(weights);
    }
    axes
}

fn resize_area(
    input: &[u8],
    width: usize,
    height: usize,
    components: usize,
    out_width: usize,
    out_height: usize,
) -> Vec<u8> {
    let horizontal = axis_weights(width, out_width);
    let vertical = axis_weights(height, out_height);
    let mut output = vec![
        0_u8;
        out_width
            .saturating_mul(out_height)
            .saturating_mul(components)
    ];
    for (row, y_weights) in vertical.iter().enumerate() {
        let mut sums = vec![0.0_f64; out_width.saturating_mul(components)];
        for (source_row, y_weight) in y_weights {
            let row_start = source_row.saturating_mul(width).saturating_mul(components);
            let row_end = row_start.saturating_add(width.saturating_mul(components));
            let Some(samples) = input.get(row_start..row_end) else {
                continue;
            };
            for (column, x_weights) in horizontal.iter().enumerate() {
                for (source_column, x_weight) in x_weights {
                    let weight = x_weight * y_weight;
                    let source = source_column.saturating_mul(components);
                    let target = column.saturating_mul(components);
                    for channel in 0..components {
                        if let (Some(sample), Some(sum)) = (
                            samples.get(source.saturating_add(channel)),
                            sums.get_mut(target.saturating_add(channel)),
                        ) {
                            *sum += f64::from(*sample) * weight;
                        }
                    }
                }
            }
        }
        for (column, sum) in sums.iter().enumerate() {
            let target = row
                .saturating_mul(out_width)
                .saturating_mul(components)
                .saturating_add(column);
            if let Some(byte) = output.get_mut(target) {
                *byte =
                    u8::try_from(f64_to_i64(sum.round().clamp(0.0_f64, 255.0_f64))).unwrap_or(0);
            }
        }
    }
    output
}

fn append_len(out: &mut Vec<u8>, value: usize) {
    out.extend_from_slice(&u64::try_from(value).unwrap_or(u64::MAX).to_le_bytes());
}

fn append_bytes(out: &mut Vec<u8>, bytes: &[u8]) {
    append_len(out, bytes.len());
    out.extend_from_slice(bytes);
}

fn append_canonical(
    out: &mut Vec<u8>,
    object: &Object,
    stream_dict: bool,
    entries: &Entries,
    document: &Document<'_>,
    hasher: &mut ObjectHasher,
) {
    match object {
        Object::Array(items) => {
            out.push(b'a');
            append_len(out, items.len());
            for item in items {
                append_canonical(out, item, false, entries, document, hasher);
            }
        }
        Object::Bool(value) => out.push(u8::from(*value)),
        Object::Dict(dict) => {
            out.push(b'd');
            append_canonical_dict(out, dict, stream_dict, entries, document, hasher);
        }
        Object::Integer(value) => {
            out.push(b'i');
            out.extend_from_slice(&value.to_le_bytes());
        }
        Object::Name(value) => {
            out.push(b'n');
            append_bytes(out, value);
        }
        Object::Null => out.push(b'0'),
        Object::Real(value) => {
            out.push(b'r');
            out.extend_from_slice(&value.to_le_bytes());
        }
        Object::Ref(reference) => {
            if let Some(hash) = hasher.hash_number(entries, document, reference.number) {
                out.push(b'H');
                out.extend_from_slice(&hash);
            } else {
                out.push(b'R');
                out.extend_from_slice(&reference.number.to_le_bytes());
            }
        }
        Object::Stream(stream) => {
            out.push(b's');
            append_canonical_dict(out, &stream.dict, true, entries, document, hasher);
        }
        Object::String(value) => {
            out.push(b't');
            append_bytes(out, value);
        }
    }
}

fn append_canonical_dict(
    out: &mut Vec<u8>,
    dict: &Dict,
    stream_dict: bool,
    entries: &Entries,
    document: &Document<'_>,
    hasher: &mut ObjectHasher,
) {
    let mut items: Vec<&(Vec<u8>, Object)> = dict.entries.iter().collect();
    for index in 1..items.len() {
        let mut at = index;
        while at > 0
            && items.get(at).is_some_and(|left| {
                items
                    .get(at.saturating_sub(1))
                    .is_some_and(|right| left.0 < right.0)
            })
        {
            items.swap(at, at.saturating_sub(1));
            at = at.saturating_sub(1);
        }
    }
    append_len(out, items.len());
    for (key, value) in items {
        if stream_dict && key.as_slice() == b"Length" {
            continue;
        }
        append_bytes(out, key);
        append_canonical(out, value, false, entries, document, hasher);
    }
}

fn dedup_eligible(object: &Object) -> bool {
    let Some(dict) = object.as_dict() else {
        return true;
    };
    if dict.get(b"ByteRange").is_some() {
        return false;
    }
    !matches!(
        dict.get(b"Type").and_then(Object::as_name),
        Some(
            b"Catalog"
                | b"Pages"
                | b"Page"
                | b"Annot"
                | b"Sig"
                | b"DocTimeStamp"
                | b"ObjStm"
                | b"XRef"
        )
    )
}

fn prepared_size(document: &Document<'_>, item: &Prepared) -> u64 {
    match (&item.object, &item.data) {
        (Object::Stream(_stream), Some(data)) => u64::try_from(data.len()).unwrap_or(u64::MAX),
        (Object::Stream(stream), None) => stream
            .encoded_bytes(document.bytes())
            .ok()
            .and_then(|bytes| u64::try_from(bytes.len()).ok())
            .unwrap_or(0),
        _ => 64,
    }
}

fn sorted_dict_entries(dict: &Dict, stream_dict: bool) -> Vec<&(Vec<u8>, Object)> {
    let mut items: Vec<&(Vec<u8>, Object)> = dict.entries.iter().collect();
    if stream_dict {
        items.retain(|(key, _)| key.as_slice() != b"Length");
    }
    items.sort_by(|left, right| left.0.cmp(&right.0));
    items
}

fn dict_exactly_equal(
    first: &Dict,
    second: &Dict,
    stream_dict: bool,
    entries: &Entries,
    document: &Document<'_>,
    state: &mut EqualityState,
) -> bool {
    let first_items = sorted_dict_entries(first, stream_dict);
    let second_items = sorted_dict_entries(second, stream_dict);
    first_items.len() == second_items.len()
        && first_items
            .iter()
            .zip(second_items)
            .all(|(first_item, second_item)| {
                first_item.0 == second_item.0
                    && object_exactly_equal(&first_item.1, &second_item.1, entries, document, state)
            })
}

fn encoded_stream_data<'data>(
    stream: &'data Stream,
    document: &'data Document<'_>,
) -> Option<&'data [u8]> {
    stream.encoded_bytes(document.bytes()).ok()
}

fn entries_exactly_equal(
    left_number: u32,
    right_number: u32,
    entries: &Entries,
    document: &Document<'_>,
    state: &mut EqualityState,
) -> bool {
    if left_number == right_number {
        return true;
    }
    let key = (left_number.min(right_number), left_number.max(right_number));
    if let Some(result) = state.0.get(&key) {
        return *result;
    }
    if !state.1.insert(key) {
        return true;
    }
    let result = match (entries.get(left_number), entries.get(right_number)) {
        (Some(left), Some(right)) => {
            object_exactly_equal(&left.object, &right.object, entries, document, state)
                && match (&left.object, &right.object) {
                    (Object::Stream(left_stream), Object::Stream(right_stream)) => {
                        let left_data = left
                            .data
                            .as_deref()
                            .or_else(|| encoded_stream_data(left_stream, document));
                        let right_data = right
                            .data
                            .as_deref()
                            .or_else(|| encoded_stream_data(right_stream, document));
                        left_data == right_data
                    }
                    _ => true,
                }
        }
        _ => false,
    };
    let _: bool = state.1.remove(&key);
    let _: Option<bool> = state.0.insert(key, result);
    result
}

fn object_exactly_equal(
    first: &Object,
    second: &Object,
    entries: &Entries,
    document: &Document<'_>,
    state: &mut EqualityState,
) -> bool {
    match (first, second) {
        (Object::Array(first_items), Object::Array(second_items)) => {
            first_items.len() == second_items.len()
                && first_items
                    .iter()
                    .zip(second_items)
                    .all(|(first_item, second_item)| {
                        object_exactly_equal(first_item, second_item, entries, document, state)
                    })
        }
        (Object::Dict(first_dict), Object::Dict(second_dict)) => {
            dict_exactly_equal(first_dict, second_dict, false, entries, document, state)
        }
        (Object::Ref(first_ref), Object::Ref(second_ref)) => {
            entries_exactly_equal(
                first_ref.number,
                second_ref.number,
                entries,
                document,
                state,
            ) || (first_ref.number == second_ref.number
                && first_ref.generation == second_ref.generation)
        }
        (Object::Stream(first_stream), Object::Stream(second_stream)) => dict_exactly_equal(
            &first_stream.dict,
            &second_stream.dict,
            true,
            entries,
            document,
            state,
        ),
        _ => first == second,
    }
}

fn deduplicate(document: &Document<'_>, entries: &mut Entries, stats: &mut OptimizeStats) {
    let mut groups: HashMap<[u8; 32], Vec<u32>> = HashMap::new();
    let mut hasher = ObjectHasher::new(entries.items.len());
    for (number, item) in &entries.items {
        if item.is_none()
            || item
                .as_ref()
                .is_some_and(|entry| !dedup_eligible(&entry.object))
        {
            continue;
        }
        if let Some(hash) = hasher.hash_number(entries, document, *number) {
            groups.entry(hash).or_default().push(*number);
        }
    }
    let mut grouped: Vec<Vec<u32>> = groups.into_values().collect();
    for numbers in &mut grouped {
        numbers.sort_unstable();
    }
    grouped.sort_by(|left, right| left.first().cmp(&right.first()));
    let mut replacements = HashMap::new();
    let mut equality_state: EqualityState = (HashMap::new(), HashSet::new());
    for ordered in grouped {
        let mut classes: Vec<Vec<u32>> = Vec::new();
        for number in ordered {
            let mut found = false;
            for class in &mut classes {
                if class.first().is_some_and(|representative| {
                    entries_exactly_equal(
                        *representative,
                        number,
                        entries,
                        document,
                        &mut equality_state,
                    )
                }) {
                    class.push(number);
                    found = true;
                    break;
                }
            }
            if !found {
                classes.push(vec![number]);
            }
        }
        for class in classes {
            if class.len() < 2 {
                continue;
            }
            let Some((&representative, duplicates)) = class.split_first() else {
                continue;
            };
            let before: u64 = class
                .iter()
                .filter_map(|number| entries.get(*number))
                .map(|item| prepared_size(document, item))
                .sum();
            let after = entries
                .get(representative)
                .map_or(0, |item| prepared_size(document, item));
            for duplicate in duplicates {
                let _: Option<u32> = replacements.insert(*duplicate, representative);
                drop(entries.remove(*duplicate));
                stats.duplicates_merged = stats.duplicates_merged.saturating_add(1);
            }
            stats.duplicate_bytes_before = stats.duplicate_bytes_before.saturating_add(before);
            stats.duplicate_bytes_after = stats.duplicate_bytes_after.saturating_add(after);
        }
    }
    if replacements.is_empty() {
        return;
    }
    for item in entries.values_mut() {
        replace_refs(&mut item.object, &replacements);
    }
}

fn replace_refs(object: &mut Object, replacements: &HashMap<u32, u32>) {
    match object {
        Object::Ref(reference) => {
            if let Some(number) = replacements.get(&reference.number) {
                reference.number = *number;
                reference.generation = 0;
            }
        }
        Object::Array(items) => {
            for item in items {
                replace_refs(item, replacements);
            }
        }
        Object::Dict(dict) => {
            for (_, value) in &mut dict.entries {
                replace_refs(value, replacements);
            }
        }
        Object::Stream(stream) => {
            for (_, value) in &mut stream.dict.entries {
                replace_refs(value, replacements);
            }
        }
        Object::Bool(_)
        | Object::Integer(_)
        | Object::Name(_)
        | Object::Null
        | Object::Real(_)
        | Object::String(_) => {}
    }
}

fn reachable(entries: &Entries, root: u32, info: Option<u32>) -> HashSet<u32> {
    let mut seen = HashSet::from([root]);
    let mut queue = VecDeque::from([root]);
    if let Some(info_number) = info
        && seen.insert(info_number)
    {
        queue.push_back(info_number);
    }
    while let Some(number) = queue.pop_front() {
        let Some(item) = entries.get(number) else {
            continue;
        };
        let mut refs = Vec::new();
        add_refs(&item.object, &mut refs);
        for reference in refs {
            if seen.insert(reference.number) {
                queue.push_back(reference.number);
            }
        }
    }
    seen
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::test_pdf::{build, stream_object};

    fn fixture(
        catalog_extra: &str,
        page_extra: &str,
        content: &str,
        extra: &[(u32, String)],
    ) -> Vec<u8> {
        let mut objects = vec![
            (
                1,
                format!("<< /Type /Catalog /Pages 2 0 R {catalog_extra} >>"),
            ),
            (2, "<< /Type /Pages /Kids [10 0 R] /Count 1 >>".to_owned()),
            (
                10,
                format!(
                    "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 600 800] /Contents 11 0 R /Resources << /XObject << /Im1 20 0 R /Im2 21 0 R >> >> {page_extra} >>"
                ),
            ),
            (11, stream_object("", content)),
        ];
        objects.extend_from_slice(extra);
        build(&objects)
    }

    fn image_object(data: &str) -> String {
        stream_object(
            "/Type /XObject /Subtype /Image /Width 2 /Height 2 /BitsPerComponent 8 /ColorSpace /DeviceGray",
            data,
        )
    }

    fn open(pdf: &[u8]) -> Document<'_> {
        Document::open(pdf, &Limits::default()).unwrap()
    }

    #[test]
    fn recompresses_uncompressed_streams_and_reparses() {
        let content = "q 1 0 0 1 0 0 cm /Im1 Do Q\n".repeat(80);
        let pdf = fixture("", "", &content, &[(20, image_object("abcd"))]);
        let optimized = optimize(&pdf, OptimizeOptions::default(), &Limits::default()).unwrap();
        assert!(optimized.stats.streams_recompressed >= 1);
        assert!(optimized.bytes.len() < pdf.len());
        assert_eq!(open(&optimized.bytes).pages().unwrap().len(), 1);
    }

    #[test]
    fn keeps_the_original_stream_when_recompression_is_not_smaller() {
        let pdf = fixture("", "", "x8Q?z19#Lm4vB!7n", &[(20, image_object("abcd"))]);
        let optimized = optimize(&pdf, OptimizeOptions::default(), &Limits::default()).unwrap();
        assert_eq!(optimized.stats.streams_recompressed, 0);
        assert_eq!(open(&optimized.bytes).pages().unwrap().len(), 1);
    }

    #[test]
    fn determinism_produces_identical_bytes() {
        let content = "q 1 0 0 1 0 0 cm /Im1 Do Q\n".repeat(20);
        let pdf = fixture("", "", &content, &[(20, image_object("abcd"))]);
        let first = optimize(&pdf, OptimizeOptions::default(), &Limits::default()).unwrap();
        let second = optimize(&pdf, OptimizeOptions::default(), &Limits::default()).unwrap();
        assert_eq!(first.bytes, second.bytes);
    }

    #[test]
    fn deduplicates_identical_streams_and_repoints_references() {
        let content = "q 10 0 0 10 0 0 cm /Im1 Do Q q 10 0 0 10 20 0 cm /Im2 Do Q";
        let pdf = fixture(
            "",
            "",
            content,
            &[(20, image_object("abcd")), (21, image_object("abcd"))],
        );
        let optimized = optimize(&pdf, OptimizeOptions::default(), &Limits::default()).unwrap();
        assert_eq!(optimized.stats.duplicates_merged, 1);
        assert_eq!(open(&optimized.bytes).pages().unwrap().len(), 1);
    }

    #[test]
    fn hash_collisions_do_not_merge_distinct_objects() {
        FORCE_TEST_COLLISIONS.store(true, Ordering::Relaxed);
        let content = "q 10 0 0 10 0 0 cm /Im1 Do Q q 10 0 0 10 20 0 cm /Im2 Do Q";
        let pdf = fixture(
            "",
            "",
            content,
            &[(20, image_object("abcd")), (21, image_object("wxyz"))],
        );
        let optimized = optimize(&pdf, OptimizeOptions::default(), &Limits::default()).unwrap();
        FORCE_TEST_COLLISIONS.store(false, Ordering::Relaxed);
        assert_eq!(optimized.stats.duplicates_merged, 0);
        assert_eq!(open(&optimized.bytes).pages().unwrap().len(), 1);
    }

    #[test]
    fn deduplicates_identical_non_stream_objects() {
        let font = "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>".to_owned();
        let pdf = fixture(
            "",
            "/AA << /O [30 0 R 31 0 R] >>",
            "q Q",
            &[(20, image_object("abcd")), (30, font.clone()), (31, font)],
        );
        let optimized = optimize(&pdf, OptimizeOptions::default(), &Limits::default()).unwrap();
        assert_eq!(optimized.stats.duplicates_merged, 1);
        assert_eq!(open(&optimized.bytes).pages().unwrap().len(), 1);
    }

    #[test]
    fn deduplicates_indirect_objects_by_recursive_content() {
        let descriptor = "<< /Type /FontDescriptor /FontName /Nested /Flags 4 /FontBBox [0 0 1 1] /ItalicAngle 0 /Ascent 1 /Descent 0 /CapHeight 1 /StemV 1 >>".to_owned();
        let pdf = fixture(
            "",
            "/AA << /O [30 0 R 31 0 R] >>",
            "q Q",
            &[
                (20, image_object("abcd")),
                (
                    30,
                    "<< /Type /Font /Subtype /Type1 /BaseFont /Nested /FontDescriptor 40 0 R >>"
                        .to_owned(),
                ),
                (
                    31,
                    "<< /Type /Font /Subtype /Type1 /BaseFont /Nested /FontDescriptor 41 0 R >>"
                        .to_owned(),
                ),
                (40, descriptor.clone()),
                (41, descriptor),
            ],
        );
        let optimized = optimize(&pdf, OptimizeOptions::default(), &Limits::default()).unwrap();
        assert_eq!(optimized.stats.duplicates_merged, 2);
        assert_eq!(open(&optimized.bytes).pages().unwrap().len(), 1);
    }

    #[test]
    fn drops_unreachable_objects() {
        let pdf = fixture(
            "",
            "",
            "q Q",
            &[
                (20, image_object("abcd")),
                (30, "<< /Never /Used >>".to_owned()),
            ],
        );
        let optimized = optimize(&pdf, OptimizeOptions::default(), &Limits::default()).unwrap();
        assert!(optimized.stats.objects_dropped >= 1);
    }

    #[test]
    fn sanitize_switches_remove_metadata_javascript_and_embedded_files() {
        let pdf = fixture(
            "/Metadata 30 0 R /PieceInfo << /Marked true >> /Names << /EmbeddedFiles 31 0 R /JavaScript 32 0 R >> /AF [33 0 R] /OpenAction 34 0 R /KeepFileSpec 33 0 R",
            "/Thumb 35 0 R /Metadata 36 0 R",
            "q Q",
            &[
                (20, image_object("abcd")),
                (
                    30,
                    stream_object("/Type /Metadata /Subtype /XML", "<x:xmpmeta/>"),
                ),
                (31, "<< /Names [(a) 33 0 R] >>".to_owned()),
                (32, "<< /Names [(a) 34 0 R] >>".to_owned()),
                (
                    33,
                    "<< /Type /Filespec /F (attachment.bin) /EF << /F 37 0 R >> >>".to_owned(),
                ),
                (
                    36,
                    stream_object("/Type /Metadata /Subtype /XML", "<x:page/>"),
                ),
                (37, stream_object("/Type /EmbeddedFile", "attachment")),
                (
                    34,
                    "<< /Type /Action /S /JavaScript /JS (app.alert()) >>".to_owned(),
                ),
                (35, image_object("abcd")),
            ],
        );
        let optimized = optimize(
            &pdf,
            OptimizeOptions {
                sanitize: SanitizeOptions {
                    embedded_files: true,
                    info: true,
                    javascript: true,
                    piece_info: true,
                    thumbnails: true,
                    xmp_metadata: true,
                },
                ..OptimizeOptions::default()
            },
            &Limits::default(),
        )
        .unwrap();
        assert_eq!(optimized.stats.xmp_metadata_removed, 2);
        assert_eq!(optimized.stats.piece_info_removed, 1);
        assert_eq!(optimized.stats.thumbnails_removed, 1);
        assert!(optimized.stats.embedded_files_removed >= 1);
        assert!(optimized.stats.javascript_removed >= 1);
        let document = open(&optimized.bytes);
        let root = document
            .trailer()
            .get(b"Root")
            .and_then(Object::as_reference)
            .unwrap();
        let catalog = document.load(root).unwrap();
        let dict = catalog.as_dict().unwrap();
        assert!(dict.get(b"Metadata").is_none());
        assert!(dict.get(b"PieceInfo").is_none());
        assert!(dict.get(b"OpenAction").is_none());
        assert!(dict.get(b"AF").is_none());
        let file_spec_reference = dict
            .get(b"KeepFileSpec")
            .and_then(Object::as_reference)
            .unwrap();
        let file_spec = document.load(file_spec_reference).unwrap();
        assert!(file_spec.as_dict().unwrap().get(b"EF").is_none());
        let pages = document.pages().unwrap();
        assert!(
            pages
                .first()
                .is_some_and(|page| page.dict.get(b"Metadata").is_none())
        );
    }

    #[test]
    fn signed_documents_are_rejected_unless_explicitly_invalidated() {
        let pdf = fixture(
            "/AcroForm << /Fields [30 0 R] /SigFlags 3 >>",
            "",
            "q Q",
            &[
                (20, image_object("abcd")),
                (
                    30,
                    "<< /Type /Sig /Filter /Adobe.PPKLite /SubFilter /adbe.pkcs7.detached /ByteRange [0 10 20 30] /Contents <00> >>".to_owned(),
                ),
            ],
        );
        assert_ne!(analyze(&pdf, Analysis::Dictionaries).dictionaries.len(), 0);
        let rejected = optimize(&pdf, OptimizeOptions::default(), &Limits::default());
        drop(rejected.unwrap_err());
        let allowed = optimize(
            &pdf,
            OptimizeOptions {
                invalidate_signatures: true,
                ..OptimizeOptions::default()
            },
            &Limits::default(),
        );
        drop(allowed.unwrap());
    }

    #[test]
    fn downsamples_placed_raw_device_gray_images() {
        let pixels = "a".repeat(10_000);
        let image = stream_object(
            "/Type /XObject /Subtype /Image /Width 100 /Height 100 /BitsPerComponent 8 /ColorSpace /DeviceGray",
            &pixels,
        );
        let pdf = fixture("", "", "q 18 0 0 18 0 0 cm /Im1 Do Q", &[(20, image)]);
        let optimized = optimize(
            &pdf,
            OptimizeOptions {
                max_image_dpi: Some(150),
                ..OptimizeOptions::default()
            },
            &Limits::default(),
        )
        .unwrap();
        assert_eq!(optimized.stats.images_downsampled, 1);
        assert_eq!(open(&optimized.bytes).pages().unwrap().len(), 1);
    }
}
