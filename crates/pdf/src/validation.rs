use signature_kit_crypto::sha1::sha1;

use super::{
    Base, Changes, Dict, Document, Failure, Limits, ObjRef, Object, Outcome, Reader, Step, Store,
    Target, appendable, appendable_revision, next_object_number, widen,
};
use crate::object::Resolver as _;
use crate::revision::DocumentRevisions;
use crate::write::incremental_update;

const KEYS: [&[u8]; 3] = [b"Certs", b"OCSPs", b"CRLs"];
const MAX_ENTRIES: usize = 1024;
const MAX_TOTAL_BYTES: usize = 16 * 1024 * 1024;
const VRI_KEYS: [&[u8]; 3] = [b"Cert", b"OCSP", b"CRL"];

#[derive(Clone, Debug, Default, Eq, PartialEq)]
#[non_exhaustive]
pub struct DssData {
    pub certs: Vec<Vec<u8>>,
    pub crls: Vec<Vec<u8>>,
    pub ocsps: Vec<Vec<u8>>,
    pub vri: Vec<(Vec<u8>, VriData)>,
}

#[derive(Clone, Debug, Default, Eq, PartialEq)]
#[non_exhaustive]
pub struct VriData {
    pub certs: Vec<Vec<u8>>,
    pub crls: Vec<Vec<u8>>,
    pub ocsps: Vec<Vec<u8>>,
    pub tu: Option<Vec<u8>>,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
#[non_exhaustive]
pub struct VriEntry<'data> {
    pub certs: &'data [&'data [u8]],
    pub crls: &'data [&'data [u8]],
    pub ocsps: &'data [&'data [u8]],
    pub signature_contents: &'data [u8],
    pub tu: Option<&'data [u8]>,
}

#[derive(Clone, Copy)]
enum Scope {
    TopLevel,
    WithVri,
}

impl<'data> VriEntry<'data> {
    #[inline]
    #[must_use]
    pub const fn new(signature_contents: &'data [u8]) -> Self {
        Self {
            certs: &[],
            crls: &[],
            ocsps: &[],
            signature_contents,
            tu: None,
        }
    }

    #[inline]
    #[must_use]
    pub const fn with_certs(mut self, certs: &'data [&'data [u8]]) -> Self {
        self.certs = certs;
        self
    }

    #[inline]
    #[must_use]
    pub const fn with_crls(mut self, crls: &'data [&'data [u8]]) -> Self {
        self.crls = crls;
        self
    }

    #[inline]
    #[must_use]
    pub const fn with_ocsps(mut self, ocsps: &'data [&'data [u8]]) -> Self {
        self.ocsps = ocsps;
        self
    }

    #[inline]
    #[must_use]
    pub const fn with_tu(mut self, tu: &'data [u8]) -> Self {
        self.tu = Some(tu);
        self
    }
}

#[expect(
    clippy::missing_errors_doc,
    clippy::missing_inline_in_public_items,
    reason = "the WASM bindings document the DSS contract"
)]
pub fn add_validation_data(pdf: &[u8], payload: &[u8], limits: &Limits) -> Outcome<Vec<u8>> {
    add_validation_data_in(&DocumentRevisions::new(pdf), payload, limits)
}

#[inline]
#[expect(clippy::missing_errors_doc, reason = "used by the WASM ABI")]
pub fn add_validation_data_in(
    revision: &DocumentRevisions<'_>,
    payload: &[u8],
    limits: &Limits,
) -> Outcome<Vec<u8>> {
    if payload.len() > MAX_TOTAL_BYTES {
        return Err(Failure::limit("validation data exceeds its size limit"));
    }
    let pdf = revision.bytes();
    let document = appendable_revision(revision, limits)?;
    let existing = validation_objects(&document, Scope::TopLevel)?;
    let mut reader = Reader {
        data: payload,
        pos: 0,
    };
    let mut store = Store {
        changed: Changes::default(),
        document: &document,
        pages: None,
    };
    let mut next = next_object_number(&document);
    let mut changed = false;
    let target = Target {
        base: Base::Catalog,
        path: vec![Step::Key(b"DSS".to_vec())],
    };
    let mut size = 0_usize;
    for (key, mut items) in KEYS.into_iter().zip(existing) {
        let count = widen(reader.u32()?);
        if count > MAX_ENTRIES {
            return Err(Failure::limit("too many validation data entries"));
        }
        let mut values = Vec::new();
        for item in &items {
            values.push(read_stream(&document, item, &mut size)?);
        }
        if count == 0 {
            continue;
        }
        let previous = items.len();
        for _ in 0..count {
            let bytes = reader.bytes()?;
            if bytes.is_empty() {
                return Err(Failure::request(
                    "validation data entries must not be empty",
                ));
            }
            if values.iter().any(|value| value == bytes) {
                continue;
            }
            size = size.saturating_add(bytes.len());
            if size > MAX_TOTAL_BYTES || items.len() >= MAX_ENTRIES {
                return Err(Failure::limit("validation data exceeds its size limit"));
            }
            let reference = ObjRef {
                number: next,
                generation: 0,
            };
            next = next
                .checked_add(1)
                .ok_or_else(|| Failure::limit("too many PDF objects"))?;
            store.set_stream(
                reference,
                Dict::default(),
                bytes.to_vec(),
                super::Compression::Flate,
            );
            items.push(Object::Ref(reference));
            values.push(bytes.to_vec());
        }
        if items.len() != previous {
            let (root, path) = store.locate(&target, super::MissingPath::Create)?;
            let dss = store.dict_at(root, &path)?;
            dss.insert(b"Type", Object::Name(b"DSS".to_vec()));
            dss.insert(key, Object::Array(items));
            changed = true;
        }
    }
    if reader.pos != payload.len() {
        return Err(Failure::request(
            "validation data payload has trailing bytes",
        ));
    }
    if !changed {
        return Ok(Vec::new());
    }
    incremental_update(&document, &store.changed, pdf, None).map(|(appendix, _)| appendix)
}

#[expect(
    clippy::missing_errors_doc,
    clippy::missing_inline_in_public_items,
    reason = "appends top-level DSS evidence and per-signature /VRI entries per ISO 32000-2"
)]
pub fn add_validation_data_with_vri(
    pdf: &[u8],
    certs: &[&[u8]],
    ocsps: &[&[u8]],
    crls: &[&[u8]],
    vri: &[VriEntry<'_>],
    limits: &Limits,
) -> Outcome<Vec<u8>> {
    let document = appendable(pdf, limits)?;
    let mut top_items = validation_objects(&document, Scope::TopLevel)?;
    let mut top_values = [Vec::new(), Vec::new(), Vec::new()];
    let mut size = 0_usize;
    for (items, values) in top_items.iter().zip(&mut top_values) {
        values.reserve(items.len());
        for item in items {
            values.push(read_stream(&document, item, &mut size)?);
        }
    }
    let mut store = Store {
        changed: Changes::default(),
        document: &document,
        pages: None,
    };
    let mut next = next_object_number(&document);
    let mut dirty = [false; 3];
    for (slot, list) in [certs, ocsps, crls].into_iter().enumerate() {
        if list.len() > MAX_ENTRIES {
            return Err(Failure::limit("too many validation data entries"));
        }
        for bytes in list {
            let _stored: ObjRef = intern_stream(
                &mut store,
                &mut next,
                &mut size,
                &mut top_items,
                &mut top_values,
                &mut dirty,
                slot,
                bytes,
            )?;
        }
    }
    if vri.len() > MAX_ENTRIES {
        return Err(Failure::limit("too many validation data entries"));
    }
    let mut vri_changed = false;
    let catalog = document
        .catalog()?
        .ok_or_else(|| Failure::invalid("missing catalog"))?;
    let dss_obj = catalog.as_dict().and_then(|dict| dict.get(b"DSS"));
    for entry in vri {
        if apply_vri_entry(
            &document,
            dss_obj,
            entry,
            &mut store,
            &mut next,
            &mut size,
            &mut top_items,
            &mut top_values,
            &mut dirty,
        )? {
            vri_changed = true;
        }
    }
    if !vri_changed && !dirty[0] && !dirty[1] && !dirty[2] {
        return Ok(Vec::new());
    }
    let target = Target {
        base: Base::Catalog,
        path: vec![Step::Key(b"DSS".to_vec())],
    };
    let (root, path) = store.locate(&target, super::MissingPath::Create)?;
    let dss = store.dict_at(root, &path)?;
    dss.insert(b"Type", Object::Name(b"DSS".to_vec()));
    for (slot, (key, items)) in KEYS.into_iter().zip(top_items).enumerate() {
        if dirty.get(slot).copied().unwrap_or(false) {
            dss.insert(key, Object::Array(items));
        }
    }
    incremental_update(&document, &store.changed, pdf, None).map(|(appendix, _)| appendix)
}

#[expect(
    clippy::missing_errors_doc,
    clippy::missing_inline_in_public_items,
    reason = "the WASM bindings document the DSS contract"
)]
pub fn read_validation_data(pdf: &[u8], limits: &Limits) -> Outcome<[Vec<Vec<u8>>; 3]> {
    read_validation_data_in(&DocumentRevisions::new(pdf), limits)
}

#[expect(
    clippy::missing_errors_doc,
    clippy::missing_inline_in_public_items,
    reason = "returns structured DSS top-level and per-signature VRI validation evidence"
)]
pub fn read_validation_data_full(pdf: &[u8], limits: &Limits) -> Outcome<DssData> {
    read_validation_data_full_in(&DocumentRevisions::new(pdf), limits)
}

#[expect(
    clippy::missing_errors_doc,
    clippy::missing_inline_in_public_items,
    reason = "returns structured DSS top-level and per-signature VRI validation evidence"
)]
pub fn read_validation_data_full_in(
    revision: &DocumentRevisions<'_>,
    limits: &Limits,
) -> Outcome<DssData> {
    let index = revision.index()?;
    let document = Document::open(index.current(), limits)?;
    let mut lists = [Vec::new(), Vec::new(), Vec::new()];
    let mut size = 0_usize;
    let mut vri = Vec::new();
    let catalog = document
        .catalog()?
        .ok_or_else(|| Failure::invalid("missing catalog"))?;
    let Some(dss_obj) = catalog.as_dict().and_then(|dict| dict.get(b"DSS")) else {
        return Ok(DssData::default());
    };
    let dss_res = document.follow(dss_obj)?;
    let dss = dss_res
        .as_dict()
        .ok_or_else(|| Failure::invalid("invalid DSS dictionary"))?;
    for (key, list) in KEYS.into_iter().zip(&mut lists) {
        for item in read_array(&document, dss, key)? {
            list.push(read_stream(&document, &item, &mut size)?);
        }
    }
    if let Some(vri_obj) = dss.get(b"VRI") {
        let vri_res = document.follow(vri_obj)?;
        let vri_dict = vri_res
            .as_dict()
            .ok_or_else(|| Failure::invalid("invalid DSS dictionary"))?;
        if vri_dict.entries.len() > MAX_ENTRIES {
            return Err(Failure::limit("too many validation data entries"));
        }
        for (name, value) in &vri_dict.entries {
            if name.as_slice() == b"Type" {
                continue;
            }
            let entry_res = document.follow(value)?;
            let dict = entry_res
                .as_dict()
                .ok_or_else(|| Failure::invalid("invalid DSS dictionary"))?;
            let mut vri_lists = [Vec::new(), Vec::new(), Vec::new()];
            for (vri_field, list) in VRI_KEYS.into_iter().zip(&mut vri_lists) {
                for item in read_array(&document, dict, vri_field)? {
                    list.push(read_stream(&document, &item, &mut size)?);
                }
            }
            let tu = if let Some(tu_obj) = dict.get(b"TU") {
                let followed = document.follow(tu_obj)?;
                if let Object::String(bytes) = followed.as_ref() {
                    Some(bytes.clone())
                } else {
                    return Err(Failure::invalid("invalid DSS dictionary"));
                }
            } else {
                None
            };
            let [certs, ocsps, crls] = vri_lists;
            vri.push((
                name.clone(),
                VriData {
                    certs,
                    crls,
                    ocsps,
                    tu,
                },
            ));
        }
    }
    let [certs, ocsps, crls] = lists;
    Ok(DssData {
        certs,
        crls,
        ocsps,
        vri,
    })
}

#[expect(
    clippy::missing_errors_doc,
    clippy::missing_inline_in_public_items,
    reason = "used by the WASM ABI"
)]
pub fn read_validation_data_in(
    revision: &DocumentRevisions<'_>,
    limits: &Limits,
) -> Outcome<[Vec<Vec<u8>>; 3]> {
    let index = revision.index()?;
    let document = Document::open(index.current(), limits)?;
    let mut lists = [Vec::new(), Vec::new(), Vec::new()];
    let mut size = 0_usize;
    for (entries, list) in validation_objects(&document, Scope::WithVri)?
        .into_iter()
        .zip(&mut lists)
    {
        for item in entries {
            list.push(read_stream(&document, &item, &mut size)?);
        }
    }
    Ok(lists)
}

#[expect(
    clippy::missing_inline_in_public_items,
    reason = "computes uppercase hex SHA-1 VRI key"
)]
#[must_use]
pub fn vri_key(signature_contents: &[u8]) -> [u8; 40] {
    const HEX: &[u8; 16] = b"0123456789ABCDEF";
    let digest = sha1(signature_contents);
    let mut out = [b'0'; 40];
    for ([hi, lo], byte) in out.as_chunks_mut::<2>().0.iter_mut().zip(digest) {
        *hi = HEX.get(usize::from(byte >> 4_u32)).copied().unwrap_or(b'0');
        *lo = HEX.get(usize::from(byte & 0x0f)).copied().unwrap_or(b'0');
    }
    out
}

fn append_dict_arrays(
    document: &Document<'_>,
    dict: &Dict,
    keys: &[&[u8]],
    lists: &mut [Vec<Object>; 3],
) -> Outcome<()> {
    for (key, list) in keys.iter().zip(lists) {
        let Some(value) = dict.get(key) else {
            continue;
        };
        let items = document.follow(value)?;
        let array = items
            .as_array()
            .ok_or_else(|| Failure::invalid("invalid DSS evidence array"))?;
        for item in array {
            if let Object::Ref(target) = item
                && list
                    .iter()
                    .any(|existing| matches!(existing, Object::Ref(seen) if seen == target))
            {
                continue;
            }
            if list.len() >= MAX_ENTRIES {
                return Err(Failure::limit("too many validation data entries"));
            }
            list.push(item.clone());
        }
    }
    Ok(())
}

#[expect(
    clippy::too_many_arguments,
    reason = "internal VRI mutation helper shares top-level stream pool without extra wrappers"
)]
fn apply_vri_entry(
    document: &Document<'_>,
    dss_obj: Option<&Object>,
    entry: &VriEntry<'_>,
    store: &mut Store<'_, '_>,
    next: &mut u32,
    size: &mut usize,
    top_items: &mut [Vec<Object>; 3],
    top_values: &mut [Vec<Vec<u8>>; 3],
    dirty: &mut [bool; 3],
) -> Outcome<bool> {
    if entry.signature_contents.is_empty() {
        return Err(Failure::request("VRI signature contents must not be empty"));
    }
    let key = vri_key(entry.signature_contents);
    let mut e_items = [Vec::new(), Vec::new(), Vec::new()];
    let mut e_tu: Option<Vec<u8>> = None;
    let mut e_dirty = false;
    if let Some(dss) = dss_obj
        && let Some(vri_obj) = document
            .follow(dss)?
            .as_dict()
            .and_then(|dict| dict.get(b"VRI"))
        && let Some(existing_obj) = document
            .follow(vri_obj)?
            .as_dict()
            .and_then(|dict| dict.get(&key))
        && let Some(existing_dict) = document.follow(existing_obj)?.as_dict()
    {
        for (field, list) in VRI_KEYS.into_iter().zip(&mut e_items) {
            *list = read_array(document, existing_dict, field)?;
        }
        if let Some(tu_obj) = existing_dict.get(b"TU")
            && let Object::String(bytes) = document.follow(tu_obj)?.as_ref()
        {
            e_tu = Some(bytes.clone());
        }
    }
    for (slot, (incoming, list)) in [entry.certs, entry.ocsps, entry.crls]
        .into_iter()
        .zip(&mut e_items)
        .enumerate()
    {
        if incoming.len() > MAX_ENTRIES {
            return Err(Failure::limit("too many validation data entries"));
        }
        for bytes in incoming {
            let reference =
                intern_stream(store, next, size, top_items, top_values, dirty, slot, bytes)?;
            if !list
                .iter()
                .any(|item| matches!(item, Object::Ref(existing) if *existing == reference))
            {
                if list.len() >= MAX_ENTRIES {
                    return Err(Failure::limit("too many validation data entries"));
                }
                list.push(Object::Ref(reference));
                e_dirty = true;
            }
        }
    }
    if let Some(raw_tu) = entry.tu {
        if raw_tu.is_empty() {
            return Err(Failure::request("VRI timestamp string must not be empty"));
        }
        if e_tu.as_deref() != Some(raw_tu) {
            e_tu = Some(raw_tu.to_vec());
            e_dirty = true;
        }
    }
    if !e_dirty {
        return Ok(false);
    }
    let target = Target {
        base: Base::Catalog,
        path: vec![
            Step::Key(b"DSS".to_vec()),
            Step::Key(b"VRI".to_vec()),
            Step::Key(key.to_vec()),
        ],
    };
    let (root, path) = store.locate(&target, super::MissingPath::Create)?;
    let dest = store.dict_at(root, &path)?;
    dest.insert(b"Type", Object::Name(b"VRI".to_vec()));
    for (field, list) in VRI_KEYS.into_iter().zip(e_items) {
        if !list.is_empty() {
            dest.insert(field, Object::Array(list));
        }
    }
    if let Some(tu_bytes) = e_tu {
        dest.insert(b"TU", Object::String(tu_bytes));
    }
    Ok(true)
}

#[expect(
    clippy::too_many_arguments,
    reason = "internal stream deduplication helper avoids extra struct monomorphizations"
)]
fn intern_stream(
    store: &mut Store<'_, '_>,
    next: &mut u32,
    size: &mut usize,
    top_items: &mut [Vec<Object>; 3],
    top_values: &mut [Vec<Vec<u8>>; 3],
    dirty: &mut [bool; 3],
    slot: usize,
    bytes: &[u8],
) -> Outcome<ObjRef> {
    if bytes.is_empty() {
        return Err(Failure::request(
            "validation data entries must not be empty",
        ));
    }
    let (Some(items), Some(values), Some(flag)) = (
        top_items.get_mut(slot),
        top_values.get_mut(slot),
        dirty.get_mut(slot),
    ) else {
        return Err(Failure::invalid("invalid DSS dictionary"));
    };
    if let Some(index) = values.iter().position(|existing| existing == bytes)
        && let Some(Object::Ref(existing)) = items.get(index)
    {
        return Ok(*existing);
    }
    *size = size.saturating_add(bytes.len());
    if *size > MAX_TOTAL_BYTES || items.len() >= MAX_ENTRIES {
        return Err(Failure::limit("validation data exceeds its size limit"));
    }
    let reference = ObjRef {
        number: *next,
        generation: 0,
    };
    *next = next
        .checked_add(1)
        .ok_or_else(|| Failure::limit("too many PDF objects"))?;
    store.set_stream(
        reference,
        Dict::default(),
        bytes.to_vec(),
        super::Compression::Flate,
    );
    items.push(Object::Ref(reference));
    values.push(bytes.to_vec());
    *flag = true;
    Ok(reference)
}

fn read_array(document: &Document<'_>, dict: &Dict, key: &[u8]) -> Outcome<Vec<Object>> {
    let Some(value) = dict.get(key) else {
        return Ok(Vec::new());
    };
    let items = document.follow(value)?;
    let array = items
        .as_array()
        .ok_or_else(|| Failure::invalid("invalid DSS evidence array"))?;
    if array.len() > MAX_ENTRIES {
        return Err(Failure::limit("too many validation data entries"));
    }
    Ok(array.to_vec())
}

fn read_stream(document: &Document<'_>, item: &Object, size: &mut usize) -> Outcome<Vec<u8>> {
    let resolved = document.follow(item)?;
    let stream = resolved
        .as_stream()
        .ok_or_else(|| Failure::invalid("DSS entry is not a stream"))?;
    let bytes = document.stream_data(stream)?;
    *size = size.saturating_add(bytes.len());
    if *size > MAX_TOTAL_BYTES {
        return Err(Failure::limit("validation data exceeds its size limit"));
    }
    Ok(bytes)
}

fn validation_objects(document: &Document<'_>, scope: Scope) -> Outcome<[Vec<Object>; 3]> {
    let mut lists = [Vec::new(), Vec::new(), Vec::new()];
    let catalog = document
        .catalog()?
        .ok_or_else(|| Failure::invalid("missing catalog"))?;
    let Some(dss) = catalog.as_dict().and_then(|dict| dict.get(b"DSS")) else {
        return Ok(lists);
    };
    let resolved = document.follow(dss)?;
    let dict = resolved
        .as_dict()
        .ok_or_else(|| Failure::invalid("invalid DSS dictionary"))?;
    append_dict_arrays(document, dict, &KEYS, &mut lists)?;
    if matches!(scope, Scope::WithVri)
        && let Some(vri) = dict.get(b"VRI")
    {
        let vri_res = document.follow(vri)?;
        let vri_dict = vri_res
            .as_dict()
            .ok_or_else(|| Failure::invalid("invalid DSS dictionary"))?;
        if vri_dict.entries.len() > MAX_ENTRIES {
            return Err(Failure::limit("too many validation data entries"));
        }
        for (_, value) in &vri_dict.entries {
            if let Some(entry_dict) = document.follow(value)?.as_dict() {
                append_dict_arrays(document, entry_dict, &VRI_KEYS, &mut lists)?;
            }
        }
    }
    Ok(lists)
}

#[cfg(test)]
mod tests {
    use core::str::from_utf8;

    use super::{
        DssData, VriData, VriEntry, add_validation_data_with_vri, read_validation_data,
        read_validation_data_full, vri_key,
    };
    use crate::inspection::Limits;
    use crate::test_pdf;

    fn minimal_pdf() -> Vec<u8> {
        test_pdf::document(&[test_pdf::page(String::from("q Q"))], &[])
    }

    #[test]
    fn computes_uppercase_sha1_vri_key() {
        assert_eq!(
            &vri_key(b"abc"),
            b"A9993E364706816ABA3E25717850C26C9CD0D89D"
        );
        assert_eq!(&vri_key(b""), b"DA39A3EE5E6B4B0D3255BFEF95601890AFD80709");
    }

    #[test]
    fn round_trips_top_level_and_vri_validation_data() {
        let base = minimal_pdf();
        let limits = Limits::default();
        let sig_a = b"\x30\x82\x01\x00signature-contents-a";
        let sig_b = b"\x30\x82\x01\x00signature-contents-b";
        let leaf_cert = b"CERT-A-DER";
        let issuer_cert = b"CERT-CA-DER";
        let ocsp_item = b"OCSP-A-DER";
        let crl_item = b"CRL-B-DER";
        let tu_a = b"D:20261211120000Z";
        let certs_a: [&[u8]; 2] = [leaf_cert, issuer_cert];
        let ocsp_list: [&[u8]; 1] = [ocsp_item];
        let certs_b: [&[u8]; 1] = [issuer_cert];
        let crl_list: [&[u8]; 1] = [crl_item];

        let vri_a = [VriEntry::new(sig_a)
            .with_certs(&certs_a)
            .with_ocsps(&ocsp_list)
            .with_tu(tu_a)];
        let appendix_a =
            add_validation_data_with_vri(&base, &certs_a, &ocsp_list, &[], &vri_a, &limits)
                .unwrap();
        assert_ne!(appendix_a, Vec::<u8>::new());
        let mut with_a = base;
        with_a.extend_from_slice(&appendix_a);

        let full = read_validation_data_full(&with_a, &limits).unwrap();
        let key_a = vri_key(sig_a).to_vec();
        assert_eq!(
            full,
            DssData {
                certs: vec![leaf_cert.to_vec(), issuer_cert.to_vec()],
                ocsps: vec![ocsp_item.to_vec()],
                crls: Vec::new(),
                vri: vec![(
                    key_a.clone(),
                    VriData {
                        certs: vec![leaf_cert.to_vec(), issuer_cert.to_vec()],
                        ocsps: vec![ocsp_item.to_vec()],
                        crls: Vec::new(),
                        tu: Some(tu_a.to_vec()),
                    }
                )],
            }
        );

        let flat = read_validation_data(&with_a, &limits).unwrap();
        assert_eq!(
            flat,
            [
                vec![leaf_cert.to_vec(), issuer_cert.to_vec()],
                vec![ocsp_item.to_vec()],
                Vec::new(),
            ]
        );

        let idempotent =
            add_validation_data_with_vri(&with_a, &certs_a, &ocsp_list, &[], &vri_a, &limits)
                .unwrap();
        assert_eq!(idempotent, Vec::<u8>::new());

        let vri_b = [VriEntry::new(sig_b)
            .with_certs(&certs_b)
            .with_crls(&crl_list)];
        let appendix_b =
            add_validation_data_with_vri(&with_a, &[], &[], &[], &vri_b, &limits).unwrap();
        assert_ne!(appendix_b, Vec::<u8>::new());
        let mut with_ab = with_a;
        with_ab.extend_from_slice(&appendix_b);

        let full_ab = read_validation_data_full(&with_ab, &limits).unwrap();
        let key_b = vri_key(sig_b).to_vec();
        assert_eq!(
            full_ab.certs,
            vec![leaf_cert.to_vec(), issuer_cert.to_vec()]
        );
        assert_eq!(full_ab.ocsps, vec![ocsp_item.to_vec()]);
        assert_eq!(full_ab.crls, vec![crl_item.to_vec()]);
        assert_eq!(full_ab.vri.len(), 2);
        assert_eq!(full_ab.vri[0].0, key_a);
        assert_eq!(full_ab.vri[1].0, key_b);
        assert_eq!(full_ab.vri[1].1.certs, vec![issuer_cert.to_vec()]);
        assert_eq!(full_ab.vri[1].1.crls, vec![crl_item.to_vec()]);
        assert_eq!(full_ab.vri[1].1.tu, None);
    }

    #[test]
    fn reads_vri_only_dss_entries_into_flat_validation_data() {
        let key = from_utf8(&vri_key(b"sig-only")).unwrap().to_owned();
        let pdf = test_pdf::build(&[
            (
                1,
                String::from("<< /Type /Catalog /Pages 2 0 R /DSS 4 0 R >>"),
            ),
            (2, String::from("<< /Type /Pages /Kids [3 0 R] /Count 1 >>")),
            (
                3,
                String::from("<< /Type /Page /Parent 2 0 R /MediaBox [0 0 200 200] >>"),
            ),
            (4, String::from("<< /Type /DSS /VRI 5 0 R >>")),
            (5, format!("<< /{key} 6 0 R >>")),
            (
                6,
                String::from(
                    "<< /Type /VRI /Cert [7 0 R] /OCSP [8 0 R] /CRL [9 0 R] /TU (D:20261211120000Z) >>",
                ),
            ),
            (7, test_pdf::stream_object("", "VRI-CERT")),
            (8, test_pdf::stream_object("", "VRI-OCSP")),
            (9, test_pdf::stream_object("", "VRI-CRL")),
        ]);
        let limits = Limits::default();
        let flat = read_validation_data(&pdf, &limits).unwrap();
        assert_eq!(
            flat,
            [
                vec![b"VRI-CERT".to_vec()],
                vec![b"VRI-OCSP".to_vec()],
                vec![b"VRI-CRL".to_vec()],
            ]
        );
        let full = read_validation_data_full(&pdf, &limits).unwrap();
        assert_eq!(full.certs, Vec::<Vec<u8>>::new());
        assert_eq!(full.vri.len(), 1);
        assert_eq!(full.vri[0].0, key.as_bytes());
        assert_eq!(
            full.vri[0].1.tu.as_deref(),
            Some(b"D:20261211120000Z".as_slice())
        );
    }
}
