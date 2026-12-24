use alloc::rc::Rc;

use crate::failure::{Failure, FailureCode, Outcome};
use crate::object::{Dict, ObjRef, Object, Stream};
use signature_kit_crypto::aes::{Direction, aes_cbc};
use signature_kit_crypto::md5::md5;
use signature_kit_crypto::rc4::rc4;
use signature_kit_crypto::secret::{constant_time_eq, wipe};
use signature_kit_crypto::sha2::{Sha512Variant, sha256, sha512};

const MAX_AES256_PASSWORD_BYTES: usize = 127;

const PASSWORD_PADDING: [u8; 32] = [
    0x28, 0xbf, 0x4e, 0x5e, 0x4e, 0x75, 0x8a, 0x41, 0x64, 0x00, 0x4e, 0x56, 0xff, 0xfa, 0x01, 0x08,
    0x2e, 0x2e, 0x00, 0xb6, 0xd0, 0x68, 0x3e, 0x80, 0x2f, 0x0c, 0xa9, 0xfe, 0x64, 0x53, 0x69, 0x7a,
];

#[derive(Clone, Copy)]
enum KeySalt {
    Aes,
    Rc4,
}

#[derive(Clone, Copy)]
enum Metadata {
    Encrypted,
    Plain,
}

#[derive(Clone, Copy)]
enum Cipher {
    Aes128,
    Aes256,
    Identity,
    Rc4,
}

pub(crate) struct Encryption {
    dictionary: Option<Dict>,
    embedded_file: Cipher,
    encrypt_metadata: bool,
    key: Vec<u8>,
    reference: Option<ObjRef>,
    stream: Cipher,
    string: Cipher,
    version: i64,
}

impl Drop for Encryption {
    fn drop(&mut self) {
        wipe(&mut self.key);
    }
}

impl Encryption {
    pub(crate) fn authenticate<const WITH_PASSWORD: bool>(
        dict: &Dict,
        trailer: &Dict,
        reference: Option<ObjRef>,
        password: &[u8],
    ) -> Option<Self> {
        if dict.get(b"Filter")?.as_name()? != b"Standard" {
            return None;
        }
        let version = dict.get(b"V")?.as_integer()?;
        let revision = dict.get(b"R")?.as_integer()?;
        let flags = dict.get(b"P")?.as_integer()?;
        let permissions = i32::try_from(flags)
            .or_else(|_| u32::try_from(flags).map(u32::cast_signed))
            .ok()?;
        let encrypt_metadata = !matches!(dict.get(b"EncryptMetadata"), Some(Object::Bool(false)));
        let metadata = if encrypt_metadata {
            Metadata::Encrypted
        } else {
            Metadata::Plain
        };
        let stream = default_cipher(dict, b"StmF", version)?;
        let embedded_file = if version >= 4 && dict.get(b"EFF").is_some() {
            default_cipher(dict, b"EFF", version)?
        } else {
            stream
        };
        let string = default_cipher(dict, b"StrF", version)?;
        let key = match (version, revision) {
            (1 | 2, 2 | 3) | (4, 4) => {
                let id = trailer.get(b"ID")?.as_array()?.first()?.as_string()?;
                let len = if version == 1 || revision == 2 {
                    5
                } else {
                    legacy_key_length(dict, version)?
                };
                legacy_key::<WITH_PASSWORD>(
                    dict,
                    id,
                    revision,
                    len,
                    permissions,
                    metadata,
                    password,
                )?
            }
            (5, 5 | 6) => {
                let mut raw =
                    aes256_key::<WITH_PASSWORD>(dict, revision, permissions, metadata, password)?;
                let out = raw.to_vec();
                wipe(&mut raw);
                out
            }
            _ => return None,
        };
        Some(Self {
            dictionary: dict.get(b"CF").and_then(Object::as_dict).cloned(),
            embedded_file,
            encrypt_metadata,
            key,
            reference,
            stream,
            string,
            version,
        })
    }

    fn decrypt_bytes(&self, data: &mut Vec<u8>, cipher: Cipher, reference: ObjRef) -> Option<()> {
        match cipher {
            Cipher::Identity => Some(()),
            Cipher::Rc4 | Cipher::Aes128 => {
                let aes = matches!(cipher, Cipher::Aes128);
                let salt = if aes { KeySalt::Aes } else { KeySalt::Rc4 };
                let (mut key, len) = self.object_key(reference, salt);
                let result = key.get(..len).and_then(|slice| {
                    if aes {
                        decrypt_aes(data, slice)
                    } else {
                        rc4(data, slice);
                        Some(())
                    }
                });
                wipe(&mut key);
                result
            }
            Cipher::Aes256 => decrypt_aes(data, &self.key),
        }
    }

    pub(crate) fn decrypt_object(
        &self,
        object: &mut Object,
        reference: ObjRef,
        bytes: &[u8],
    ) -> Outcome<()> {
        if Some(reference) == self.reference {
            return Ok(());
        }
        if let Object::Stream(stream) = object {
            if name_is(&stream.dict, b"Type", b"XRef") {
                return Ok(());
            }
            self.decrypt_stream(stream, reference, bytes)?;
            self.decrypt_strings(&mut stream.dict, reference)
        } else {
            self.decrypt_value(object, reference)
        }
    }

    fn decrypt_stream(&self, stream: &mut Stream, reference: ObjRef, bytes: &[u8]) -> Outcome<()> {
        let cipher = if let Some(name) = remove_crypt_filter(&mut stream.dict) {
            crypt_filter(self.dictionary.as_ref(), &name, self.version).ok_or_else(|| {
                Failure::new(FailureCode::EncryptedPdf, "unsupported PDF crypt filter")
            })?
        } else if name_is(&stream.dict, b"Type", b"Metadata") && !self.encrypt_metadata {
            Cipher::Identity
        } else if name_is(&stream.dict, b"Type", b"EmbeddedFile") {
            self.embedded_file
        } else {
            self.stream
        };
        if matches!(cipher, Cipher::Identity) {
            return Ok(());
        }
        let mut data = bytes
            .get(stream.data.clone())
            .ok_or_else(|| Failure::invalid("stream data out of range"))?
            .to_vec();
        self.decrypt_bytes(&mut data, cipher, reference)
            .ok_or_else(|| {
                Failure::new(
                    FailureCode::EncryptedPdf,
                    "AES decryption failed on malformed stream",
                )
            })?;
        stream.decrypted = Some(Rc::from(data));
        Ok(())
    }

    fn decrypt_strings(&self, dict: &mut Dict, reference: ObjRef) -> Outcome<()> {
        let signature = name_is(dict, b"Type", b"Sig")
            || name_is(dict, b"Type", b"DocTimeStamp")
            || dict.get(b"ByteRange").is_some();
        for (key, value) in &mut dict.entries {
            if !signature || key != b"Contents" {
                self.decrypt_value(value, reference)?;
            }
        }
        Ok(())
    }

    fn decrypt_value(&self, object: &mut Object, reference: ObjRef) -> Outcome<()> {
        match object {
            Object::Array(items) => {
                for item in items {
                    self.decrypt_value(item, reference)?;
                }
                Ok(())
            }
            Object::Dict(dict) => self.decrypt_strings(dict, reference),
            Object::String(data) => {
                self.decrypt_bytes(data, self.string, reference)
                    .ok_or_else(|| {
                        Failure::new(
                            FailureCode::EncryptedPdf,
                            "AES decryption failed on malformed string",
                        )
                    })
            }
            Object::Bool(_)
            | Object::Integer(_)
            | Object::Name(_)
            | Object::Null
            | Object::Real(_)
            | Object::Ref(_)
            | Object::Stream(_) => Ok(()),
        }
    }

    fn object_key(&self, reference: ObjRef, salt: KeySalt) -> ([u8; 16], usize) {
        let [low, middle, high, _] = reference.number.to_le_bytes();
        let [gen_lo, gen_hi] = reference.generation.to_le_bytes();
        let mut input = [0_u8; 32];
        let mut pos = 0_usize;
        let key_len = self.key.len().min(16);
        if let Some(slice) = self.key.get(..key_len) {
            push_bytes(&mut input, &mut pos, slice);
        }
        push_bytes(&mut input, &mut pos, &[low, middle, high, gen_lo, gen_hi]);
        if matches!(salt, KeySalt::Aes) {
            push_bytes(&mut input, &mut pos, b"sAlT");
        }
        let digest = input.get(..pos).map_or([0_u8; 16], md5);
        wipe(&mut input);
        (digest, key_len.saturating_add(5).min(16))
    }
}

#[derive(Clone, Copy)]
struct Aes256Context<'dict> {
    metadata: Metadata,
    permissions: i32,
    perms_raw: &'dict [u8],
    revision: i64,
}

#[derive(Clone, Copy)]
struct LegacyContext<'dict> {
    id: &'dict [u8],
    len: usize,
    metadata: Metadata,
    owner: &'dict [u8; 32],
    permissions: i32,
    revision: i64,
    user: &'dict [u8; 32],
}

#[inline(never)]
fn push_bytes(buf: &mut [u8], pos: &mut usize, src: &[u8]) {
    for &byte in src {
        if let Some(slot) = buf.get_mut(*pos) {
            *slot = byte;
            *pos = pos.saturating_add(1);
        }
    }
}

fn aes256_decrypt_file_key<const WITH_PASSWORD: bool>(
    encrypted_key: &[u8],
    password: &[u8],
    key_salt: [u8; 8],
    user_key: &[u8],
    context: Aes256Context<'_>,
) -> Option<[u8; 32]> {
    let mut file_key: [u8; 32] = encrypted_key.try_into().ok()?;
    let mut kdf_key = aes256_hash::<WITH_PASSWORD>(password, key_salt, user_key, context.revision);
    let decrypted_ok = kdf_key
        .as_ref()
        .is_some_and(|key| aes_cbc(&mut file_key, key, [0; 16], Direction::Decrypt).is_some());
    if let Some(key) = &mut kdf_key {
        wipe(key);
    }
    let valid = if decrypted_ok && let Ok(mut perms) = <[u8; 16]>::try_from(context.perms_raw) {
        let perms_ok = aes_cbc(&mut perms, &file_key, [0; 16], Direction::Decrypt).is_some();
        let metadata_flag = match context.metadata {
            Metadata::Encrypted => b'T',
            Metadata::Plain => b'F',
        };
        let [p0, p1, p2, p3] = context.permissions.to_le_bytes();
        let expected_perms = [
            p0,
            p1,
            p2,
            p3,
            0xff,
            0xff,
            0xff,
            0xff,
            metadata_flag,
            b'a',
            b'd',
            b'b',
        ];
        let ok = perms_ok
            && perms
                .first_chunk::<12>()
                .is_some_and(|head| ct_eq(head, &expected_perms));
        wipe(&mut perms);
        ok
    } else {
        false
    };
    if valid {
        Some(file_key)
    } else {
        wipe(&mut file_key);
        None
    }
}

fn aes256_hash<const WITH_PASSWORD: bool>(
    password: &[u8],
    salt: [u8; 8],
    user_key: &[u8],
    revision: i64,
) -> Option<[u8; 32]> {
    let first = if !WITH_PASSWORD || (password.is_empty() && user_key.is_empty()) {
        sha256(&salt)
    } else {
        let mut initial = [0_u8; 184];
        let mut pos = 0_usize;
        push_bytes(&mut initial, &mut pos, password);
        push_bytes(&mut initial, &mut pos, &salt);
        push_bytes(&mut initial, &mut pos, user_key);
        let digest = sha256(initial.get(..pos)?);
        wipe(&mut initial);
        digest
    };
    if revision == 5 {
        Some(first)
    } else {
        revision_six_hash::<WITH_PASSWORD>(first, password, user_key)
    }
}

fn aes256_key<const WITH_PASSWORD: bool>(
    dict: &Dict,
    revision: i64,
    permissions: i32,
    metadata: Metadata,
    password: &[u8],
) -> Option<[u8; 32]> {
    let truncated: &[u8] = if WITH_PASSWORD {
        password.get(..password.len().min(MAX_AES256_PASSWORD_BYTES))?
    } else {
        &[]
    };
    let perms_raw = dict.get(b"Perms")?.as_string()?;
    let user = dict.get(b"U")?.as_string()?;
    let context = Aes256Context {
        metadata,
        permissions,
        perms_raw,
        revision,
    };
    if !WITH_PASSWORD {
        return aes256_try_role::<false>(user, dict.get(b"UE"), &[], &[], context);
    }
    for owner_mode in [false, true] {
        let (entry, key_field, user_key): (&[u8], &[u8], &[u8]) = if owner_mode {
            let Some(user_48) = user.first_chunk::<48>() else {
                break;
            };
            let Some(owner) = dict.get(b"O").and_then(Object::as_string) else {
                break;
            };
            (owner, b"OE", user_48)
        } else {
            (user, b"UE", &[])
        };
        if let Some(key) =
            aes256_try_role::<true>(entry, dict.get(key_field), truncated, user_key, context)
        {
            return Some(key);
        }
    }
    None
}

fn aes256_try_role<const WITH_PASSWORD: bool>(
    entry: &[u8],
    encrypted_key_obj: Option<&Object>,
    password: &[u8],
    user_key: &[u8],
    context: Aes256Context<'_>,
) -> Option<[u8; 32]> {
    let (expected, salts) = entry.split_first_chunk::<32>()?;
    let (validation_salt, rest) = salts.split_first_chunk::<8>()?;
    let key_salt = rest.first_chunk::<8>()?;
    let mut candidate =
        aes256_hash::<WITH_PASSWORD>(password, *validation_salt, user_key, context.revision)?;
    let matched = ct_eq(&candidate, expected);
    wipe(&mut candidate);
    if !matched {
        return None;
    }
    let encrypted_key = encrypted_key_obj?.as_string()?;
    aes256_decrypt_file_key::<WITH_PASSWORD>(encrypted_key, password, *key_salt, user_key, context)
}

fn crypt_filter(filters: Option<&Dict>, name: &[u8], version: i64) -> Option<Cipher> {
    if name == b"Identity" {
        return Some(Cipher::Identity);
    }
    let filter = filters?.get(name)?.as_dict()?;
    let method = filter
        .get(b"CFM")
        .and_then(Object::as_name)
        .unwrap_or(b"None");
    match (method, version) {
        (b"None", _) => Some(Cipher::Identity),
        (b"V2", 4) => Some(Cipher::Rc4),
        (b"AESV2", 4) => Some(Cipher::Aes128),
        (b"AESV3", 5) => Some(Cipher::Aes256),
        _ => None,
    }
}

#[inline(never)]
fn decrypt_aes(data: &mut Vec<u8>, key: &[u8]) -> Option<()> {
    if data.is_empty() {
        return Some(());
    }
    let (iv, ciphertext) = data.split_first_chunk_mut::<16>()?;
    if ciphertext.is_empty() {
        return None;
    }
    aes_cbc(ciphertext, key, *iv, Direction::Decrypt)?;
    let len = ciphertext.len();
    let pad = usize::from(ciphertext.last().copied().unwrap_or_default());
    let end = len.saturating_sub(pad);
    let valid_pad = (1..=16).contains(&pad)
        && ciphertext.get(end..).is_some_and(|tail| {
            tail.len() == pad && tail.iter().all(|&byte| usize::from(byte) == pad)
        });
    if !valid_pad {
        return None;
    }
    data.copy_within(16..end.saturating_add(16), 0);
    data.truncate(end);
    Some(())
}

fn default_cipher(dict: &Dict, key: &[u8], version: i64) -> Option<Cipher> {
    if version < 4 {
        return Some(Cipher::Rc4);
    }
    let name = match dict.get(key) {
        Some(object) => object.as_name()?,
        None => b"Identity",
    };
    crypt_filter(dict.get(b"CF").and_then(Object::as_dict), name, version)
}

fn legacy_key<const WITH_PASSWORD: bool>(
    dict: &Dict,
    id: &[u8],
    revision: i64,
    len: usize,
    permissions: i32,
    metadata: Metadata,
    password: &[u8],
) -> Option<Vec<u8>> {
    let owner: &[u8; 32] = dict.get(b"O")?.as_string()?.try_into().ok()?;
    let user: &[u8; 32] = dict.get(b"U")?.as_string()?.try_into().ok()?;
    let context = LegacyContext {
        id,
        len,
        metadata,
        owner,
        permissions,
        revision,
        user,
    };
    if !WITH_PASSWORD {
        return legacy_key_for_padded_user(&PASSWORD_PADDING, context);
    }
    for owner_mode in [false, true] {
        let mut padded = if owner_mode {
            legacy_owner_recover_user(owner, password, revision, len)?
        } else {
            pad_password(password)
        };
        let found = legacy_key_for_padded_user(&padded, context);
        wipe(&mut padded);
        if found.is_some() {
            return found;
        }
    }
    None
}

fn legacy_key_for_padded_user(
    padded_user: &[u8; 32],
    context: LegacyContext<'_>,
) -> Option<Vec<u8>> {
    if context.len > 16 {
        return None;
    }
    let mut input = Vec::with_capacity(72_usize.saturating_add(context.id.len()));
    input.extend_from_slice(padded_user);
    input.extend_from_slice(context.owner);
    input.extend_from_slice(&context.permissions.to_le_bytes());
    input.extend_from_slice(context.id);
    if context.revision >= 4 && matches!(context.metadata, Metadata::Plain) {
        input.extend_from_slice(&[0xff; 4]);
    }
    let mut digest = md5(&input);
    if context.revision >= 3 {
        for _ in 0_u8..50 {
            if let Some(prefix) = digest.get(..context.len) {
                digest = md5(prefix);
            }
        }
    }
    let matched = digest.get(..context.len).is_some_and(|key| {
        if context.revision == 2 {
            let mut expected = PASSWORD_PADDING;
            rc4(&mut expected, key);
            let ok = ct_eq(&expected, context.user);
            wipe(&mut expected);
            ok
        } else {
            input.clear();
            input.extend_from_slice(&PASSWORD_PADDING);
            input.extend_from_slice(context.id);
            let mut expected = md5(&input);
            rc4_twenty_rounds::<false>(&mut expected, key);
            let ok = context
                .user
                .first_chunk::<16>()
                .is_some_and(|head| ct_eq(head, &expected));
            wipe(&mut expected);
            ok
        }
    });
    wipe(&mut input);
    let out = if matched {
        digest.get(..context.len).map(<[u8]>::to_vec)
    } else {
        None
    };
    wipe(&mut digest);
    out
}

fn legacy_key_length(dict: &Dict, version: i64) -> Option<usize> {
    let bits = match dict.get(b"Length") {
        Some(length) => length.as_integer()?,
        None if version == 4 => {
            let length = dict
                .get(b"StmF")
                .and_then(Object::as_name)
                .and_then(|name| {
                    dict.get(b"CF")?
                        .as_dict()?
                        .get(name)?
                        .as_dict()?
                        .get(b"Length")
                });
            match length {
                Some(value) => {
                    let length_value = value.as_integer()?;
                    if length_value <= 16 {
                        length_value.checked_mul(8)?
                    } else {
                        length_value
                    }
                }
                None => 128,
            }
        }
        None => 40,
    };
    if !(40..=128).contains(&bits) || bits & 7 != 0 {
        return None;
    }
    usize::try_from(bits >> 3_i32).ok()
}

fn legacy_owner_recover_user(
    owner: &[u8; 32],
    password: &[u8],
    revision: i64,
    len: usize,
) -> Option<[u8; 32]> {
    let mut padded_owner = pad_password(password);
    let mut digest = md5(&padded_owner);
    wipe(&mut padded_owner);
    if revision >= 3 {
        for _ in 0_u8..50 {
            digest = md5(&digest);
        }
    }
    let out = digest.get(..len).map(|rc4_key| {
        let mut recovered = *owner;
        if revision == 2 {
            rc4(&mut recovered, rc4_key);
        } else {
            rc4_twenty_rounds::<true>(&mut recovered, rc4_key);
        }
        recovered
    });
    wipe(&mut digest);
    out
}

fn name_is(dict: &Dict, key: &[u8], expected: &[u8]) -> bool {
    dict.get(key).and_then(Object::as_name) == Some(expected)
}

fn pad_password(password: &[u8]) -> [u8; 32] {
    let mut padded = [0_u8; 32];
    let mut pos = 0_usize;
    push_bytes(&mut padded, &mut pos, password);
    push_bytes(&mut padded, &mut pos, &PASSWORD_PADDING);
    padded
}

fn rc4_twenty_rounds<const REVERSE: bool>(buf: &mut [u8], key: &[u8]) {
    let mut round_key = [0_u8; 16];
    let len = key.len().min(round_key.len());
    for step in 0_u8..20 {
        let round = if REVERSE {
            19_u8.saturating_sub(step)
        } else {
            step
        };
        if let Some(dst) = round_key.get_mut(..len) {
            for (slot, &byte) in dst.iter_mut().zip(key) {
                *slot = byte ^ round;
            }
            rc4(buf, dst);
        }
    }
    wipe(&mut round_key);
}

fn remove_crypt_filter(dict: &mut Dict) -> Option<Vec<u8>> {
    let filter = dict.get(b"Filter")?;
    let array = filter.as_array();
    let first = array.and_then(<[Object]>::first).unwrap_or(filter);
    if first.as_name()? != b"Crypt" {
        return None;
    }
    let parms = dict.get(b"DecodeParms").or_else(|| dict.get(b"DP"));
    let first_parms = if array.is_some() {
        parms.and_then(Object::as_array).and_then(<[Object]>::first)
    } else {
        parms
    };
    let name = first_parms
        .and_then(Object::as_dict)
        .and_then(|parameters| parameters.get(b"Name"))
        .and_then(Object::as_name)
        .unwrap_or(b"Identity")
        .to_vec();
    let remaining_filters = array
        .and_then(|items| items.get(1..))
        .unwrap_or_default()
        .to_vec();
    let remaining_parms = parms
        .and_then(Object::as_array)
        .and_then(|items| items.get(1..))
        .unwrap_or_default()
        .to_vec();
    dict.entries
        .retain(|(key, _)| !matches!(key.as_slice(), b"Filter" | b"DecodeParms" | b"DP"));
    if !remaining_filters.is_empty() {
        dict.insert(b"Filter", Object::Array(remaining_filters));
        if !remaining_parms.is_empty() {
            dict.insert(b"DecodeParms", Object::Array(remaining_parms));
        }
    }
    Some(name)
}

fn revision_six_hash<const WITH_PASSWORD: bool>(
    first: [u8; 32],
    password: &[u8],
    user_key: &[u8],
) -> Option<[u8; 32]> {
    let mut hash = first.to_vec();
    let max_block = if WITH_PASSWORD {
        password
            .len()
            .saturating_add(64)
            .saturating_add(user_key.len())
            .saturating_mul(64)
    } else {
        64 * 64
    };
    let mut cipher = Vec::with_capacity(max_block);
    let mut result = None;
    for round in 1_u16..=287 {
        let Some((key, rest)) = hash.split_first_chunk::<16>() else {
            break;
        };
        let Some((iv, _)) = rest.split_first_chunk::<16>() else {
            break;
        };
        cipher.clear();
        for _ in 0_u8..64 {
            if WITH_PASSWORD && !password.is_empty() {
                cipher.extend_from_slice(password);
            }
            cipher.extend_from_slice(&hash);
            if WITH_PASSWORD && !user_key.is_empty() {
                cipher.extend_from_slice(user_key);
            }
        }
        if aes_cbc(&mut cipher, key, *iv, Direction::Encrypt).is_none() {
            break;
        }
        let Some(head) = cipher.first_chunk::<16>() else {
            break;
        };
        let sum: u16 = head.iter().map(|&byte| u16::from(byte)).sum();
        let next = match sum.checked_rem(3) {
            Some(0) => sha256(&cipher).to_vec(),
            Some(1) => sha512(&cipher, Sha512Variant::Sha384),
            Some(_) => sha512(&cipher, Sha512Variant::Sha512),
            None => break,
        };
        wipe(&mut hash);
        hash = next;
        if round >= 64
            && cipher
                .last()
                .is_some_and(|&last| u16::from(last) <= round.saturating_sub(32))
        {
            result = hash.first_chunk().copied();
            break;
        }
    }
    wipe(&mut cipher);
    wipe(&mut hash);
    result
}

#[inline(never)]
fn ct_eq(left: &[u8], right: &[u8]) -> bool {
    constant_time_eq(left, right)
}

#[cfg(test)]
#[cfg(feature = "tools")]
mod tests {
    use super::*;
    use crate::document::{Document, borrow_pages, decrypt_pdf};
    use crate::inspection::Limits;
    use crate::layout::{TextOptions, opened_text};
    use crate::test_pdf::{document, page, text};
    use std::env::temp_dir;
    use std::fs;
    use std::process::{Command, id as process_id};

    fn extract_page_text(document: &Document<'_>) -> Vec<String> {
        let pages = document.pages().expect("read pages");
        let entries: Vec<(usize, _)> = pages.into_iter().enumerate().collect();
        opened_text(
            document,
            &borrow_pages(&entries),
            &Limits::default(),
            TextOptions {
                drop_running: false,
                markdown: false,
                merge_across_pages: false,
            },
        )
        .expect("extract text")
    }

    fn qpdf_encrypt(
        plain: &[u8],
        label: &str,
        user: &str,
        owner: &str,
        key_length: &str,
        extra_args: &[&str],
    ) -> Option<Vec<u8>> {
        if Command::new("qpdf").arg("--version").output().is_err() {
            return None;
        }
        let pid = process_id();
        let input = temp_dir().join(format!("signature-kit-enc-in-{label}-{pid}.pdf"));
        let output = temp_dir().join(format!("signature-kit-enc-out-{label}-{pid}.pdf"));
        let input_str = input.to_str()?;
        let output_str = output.to_str()?;
        fs::write(&input, plain).ok()?;
        let mut command = Command::new("qpdf");
        if key_length == "40" || extra_args.contains(&"--use-aes=n") {
            let _: &mut Command = command.arg("--allow-weak-crypto");
        }
        let _: &mut Command = command.arg("--encrypt").args([user, owner, key_length]);
        for arg in extra_args {
            let _: &mut Command = command.arg(arg);
        }
        let status = command.args(["--", input_str, output_str]).status().ok()?;
        let encrypted = fs::read(&output).ok();
        drop(fs::remove_file(&input));
        drop(fs::remove_file(&output));
        assert!(status.success(), "qpdf --encrypt failed for {label}");
        encrypted
    }

    fn qpdf_check(pdf: &[u8], label: &str) {
        if Command::new("qpdf").arg("--version").output().is_err() {
            return;
        }
        let path = temp_dir().join(format!(
            "signature-kit-dec-check-{label}-{}.pdf",
            process_id()
        ));
        fs::write(&path, pdf).expect("write decrypted pdf");
        let status = Command::new("qpdf")
            .args(["--check", path.to_str().expect("utf8 path")])
            .status()
            .expect("run qpdf check");
        drop(fs::remove_file(&path));
        assert!(status.success(), "qpdf --check failed for {label}");
    }

    fn assert_qpdf_roundtrip(label: &str, user: &str, owner: &str, bits: &str, extra: &[&str]) {
        let marker = "Contrato Licitei R$ 100.000,00";
        let plain = document(&[page(text(72.0, 720.0, 12.0, marker))], &[]);
        let Some(encrypted) = qpdf_encrypt(&plain, label, user, owner, bits, extra) else {
            return;
        };
        let limits = Limits::default();
        if !user.is_empty() {
            let empty_err = Document::open(&encrypted, &limits).expect_err("reject empty");
            assert_eq!(empty_err.code, FailureCode::EncryptedPdf);
            let wrong_err = Document::open_with_password(&encrypted, b"wrong-pass", &limits)
                .expect_err("reject wrong password");
            assert_eq!(wrong_err.code, FailureCode::EncryptedPdf);
            let decrypt_wrong = decrypt_pdf(&encrypted, b"wrong-pass", &limits)
                .expect_err("decrypt fails on wrong password");
            assert_eq!(decrypt_wrong.code, FailureCode::EncryptedPdf);
        }

        let by_user = Document::open_with_password(&encrypted, user.as_bytes(), &limits)
            .expect("open with user password");
        assert!(by_user.is_encrypted());
        let user_text = extract_page_text(&by_user);
        assert_eq!(user_text.len(), 1);
        assert!(user_text[0].contains(marker), "{label}: {user_text:?}");

        let by_owner = Document::open_with_password(&encrypted, owner.as_bytes(), &limits)
            .expect("open with owner password");
        assert!(by_owner.is_encrypted());
        let owner_text = extract_page_text(&by_owner);
        assert_eq!(owner_text.len(), 1);
        assert!(owner_text[0].contains(marker), "{label}: {owner_text:?}");

        for (tag, password) in [("user", user.as_bytes()), ("owner", owner.as_bytes())] {
            let decrypted = decrypt_pdf(&encrypted, password, &limits).expect("decrypt pdf");
            let reopened = Document::open(&decrypted, &limits).expect("open decrypted pdf");
            assert!(!reopened.is_encrypted());
            let reopened_text = extract_page_text(&reopened);
            assert!(reopened_text[0].contains(marker));
            qpdf_check(&decrypted, &format!("{label}-{tag}"));
        }
    }

    #[test]
    fn opens_and_decrypts_qpdf_rc4_40_r2() {
        assert_qpdf_roundtrip("rc4-40", "user40", "owner40", "40", &[]);
    }

    #[test]
    fn opens_and_decrypts_qpdf_rc4_128_r3() {
        assert_qpdf_roundtrip("rc4-128", "user128", "owner128", "128", &["--use-aes=n"]);
    }

    #[test]
    fn opens_and_decrypts_qpdf_aes_128_r4() {
        assert_qpdf_roundtrip("aes-128", "useraes", "owneraes", "128", &["--use-aes=y"]);
    }

    #[test]
    fn opens_and_decrypts_qpdf_aes_256_r6() {
        assert_qpdf_roundtrip("aes-256", "user256!", "owner256#", "256", &[]);
    }

    #[test]
    fn opens_and_decrypts_owner_locked_certidao_with_empty_user_password() {
        assert_qpdf_roundtrip(
            "owner-locked-256",
            "",
            "cartorio-owner-99",
            "256",
            &["--modify=none"],
        );
    }

    #[test]
    fn authenticates_revision_five_user_and_owner_passwords() {
        let user_pass = b"r5-user-pass";
        let owner_pass = b"r5-owner-pass";
        let file_key = [0x42_u8; 32];
        let permissions: i32 = -4;
        let u_val_salt = [1_u8, 2, 3, 4, 5, 6, 7, 8];
        let u_key_salt = [9_u8, 10, 11, 12, 13, 14, 15, 16];
        let o_val_salt = [17_u8, 18, 19, 20, 21, 22, 23, 24];
        let o_key_salt = [25_u8, 26, 27, 28, 29, 30, 31, 32];

        let u_hash = aes256_hash::<true>(user_pass, u_val_salt, &[], 5).expect("u hash");
        let mut u_entry = Vec::with_capacity(48);
        u_entry.extend_from_slice(&u_hash);
        u_entry.extend_from_slice(&u_val_salt);
        u_entry.extend_from_slice(&u_key_salt);

        let u_kdf = aes256_hash::<true>(user_pass, u_key_salt, &[], 5).expect("u kdf");
        let mut ue = file_key;
        aes_cbc(&mut ue, &u_kdf, [0; 16], Direction::Encrypt).expect("encrypt ue");

        let o_hash = aes256_hash::<true>(owner_pass, o_val_salt, &u_entry, 5).expect("o hash");
        let mut o_entry = Vec::with_capacity(48);
        o_entry.extend_from_slice(&o_hash);
        o_entry.extend_from_slice(&o_val_salt);
        o_entry.extend_from_slice(&o_key_salt);

        let o_kdf = aes256_hash::<true>(owner_pass, o_key_salt, &u_entry, 5).expect("o kdf");
        let mut oe = file_key;
        aes_cbc(&mut oe, &o_kdf, [0; 16], Direction::Encrypt).expect("encrypt oe");

        let [p0, p1, p2, p3] = permissions.to_le_bytes();
        let mut perms = [
            p0, p1, p2, p3, 0xff, 0xff, 0xff, 0xff, b'T', b'a', b'd', b'b', 0, 0, 0, 0,
        ];
        aes_cbc(&mut perms, &file_key, [0; 16], Direction::Encrypt).expect("encrypt perms");

        let mut cf_entry = Dict::default();
        cf_entry.insert(b"CFM", Object::Name(b"AESV3".to_vec()));
        let mut cf = Dict::default();
        cf.insert(b"StdCF", Object::Dict(cf_entry));

        let mut encrypt = Dict::default();
        encrypt.insert(b"Filter", Object::Name(b"Standard".to_vec()));
        encrypt.insert(b"V", Object::Integer(5));
        encrypt.insert(b"R", Object::Integer(5));
        encrypt.insert(b"P", Object::Integer(i64::from(permissions)));
        encrypt.insert(b"U", Object::String(u_entry));
        encrypt.insert(b"UE", Object::String(ue.to_vec()));
        encrypt.insert(b"O", Object::String(o_entry));
        encrypt.insert(b"OE", Object::String(oe.to_vec()));
        encrypt.insert(b"Perms", Object::String(perms.to_vec()));
        encrypt.insert(b"StmF", Object::Name(b"StdCF".to_vec()));
        encrypt.insert(b"StrF", Object::Name(b"StdCF".to_vec()));
        encrypt.insert(b"CF", Object::Dict(cf));

        let trailer = Dict::default();
        assert!(Encryption::authenticate::<true>(&encrypt, &trailer, None, b"").is_none());
        assert!(Encryption::authenticate::<true>(&encrypt, &trailer, None, b"wrong").is_none());

        let by_user = Encryption::authenticate::<true>(&encrypt, &trailer, None, user_pass)
            .expect("r5 user auth");
        assert_eq!(by_user.key, file_key);

        let by_owner = Encryption::authenticate::<true>(&encrypt, &trailer, None, owner_pass)
            .expect("r5 owner auth");
        assert_eq!(by_owner.key, file_key);
    }

    #[test]
    fn aes_accepts_only_complete_blocks_and_consistent_padding() {
        for key in [&[42_u8; 16][..], &[42_u8; 32][..]] {
            let mut empty = Vec::new();
            assert_eq!(decrypt_aes(&mut empty, key), Some(()));
            for length in 1..48 {
                if length != 32 {
                    assert_eq!(decrypt_aes(&mut vec![0; length], key), None);
                }
            }
            for pad in 1_u8..=16 {
                let mut block = vec![0; 32];
                block[16..].fill(pad);
                aes_cbc(&mut block[16..], key, [0; 16], Direction::Encrypt).unwrap();
                assert_eq!(decrypt_aes(&mut block, key), Some(()));
                assert_eq!(block, vec![pad; 16_usize.saturating_sub(usize::from(pad))]);
            }
            for tail in [[0, 0, 0], [17; 3], [3, 2, 3]] {
                let mut block = vec![0; 32];
                block[29..].copy_from_slice(&tail);
                aes_cbc(&mut block[16..], key, [0; 16], Direction::Encrypt).unwrap();
                assert_eq!(decrypt_aes(&mut block, key), None);
            }
        }
    }

    #[cfg(feature = "tools")]
    #[test]
    #[expect(
        clippy::default_trait_access,
        reason = "the redaction crate links its own build of this crate, so its Limits cannot be named here"
    )]
    fn aes_signed_documents_preserve_empty_and_block_sized_strings() {
        use crate::optimize::{OptimizeOptions, optimize};
        use crate::test_pdf::build;
        use signature_kit_redact::redact::{RedactionRequest, redact};
        let plain = build(&[
            (1,"<< /Type /Catalog /Pages 2 0 R /Empty () /Block (0123456789abcdef) /AcroForm << /Fields [4 0 R] >> >>".to_owned()),
            (2,"<< /Type /Pages /Kids [3 0 R] /Count 1 >>".to_owned()),
            (3,"<< /Type /Page /Parent 2 0 R /MediaBox [0 0 100 100] >>".to_owned()),
            (4,"<< /FT /Sig /V 5 0 R >>".to_owned()),
            (5,"<< /Type /Sig /ByteRange [0 10 20 30] /Contents <00> >>".to_owned()),
        ]);
        let limits = Limits::default();
        for (bits, flags) in [("128", &["--use-aes=y"][..]), ("256", &[][..])] {
            let Some(pdf) = qpdf_encrypt(&plain, "signed", "user", "owner", bits, flags) else {
                return;
            };
            let doc = Document::open_with_password(&pdf, b"user", &limits).unwrap();
            let catalog = doc.catalog().unwrap().unwrap();
            let dict = catalog.as_dict().unwrap();
            assert_eq!(
                dict.get(b"Empty").and_then(Object::as_string),
                Some(&b""[..])
            );
            assert_eq!(
                dict.get(b"Block").and_then(Object::as_string),
                Some(&b"0123456789abcdef"[..])
            );
            assert_eq!(
                optimize(&pdf, OptimizeOptions::default(), &limits)
                    .unwrap_err()
                    .code,
                FailureCode::EncryptedPdf
            );
            let redacted =
                redact(&pdf, &RedactionRequest::default(), &Default::default()).unwrap_err();
            assert_eq!(
                format!("{:?}", redacted.code),
                format!("{:?}", FailureCode::EncryptedPdf)
            );
        }
    }

    #[test]
    fn aes_decryption_fails_closed_without_marking_stream_decrypted() {
        let encryption = Encryption {
            dictionary: None,
            embedded_file: Cipher::Aes256,
            encrypt_metadata: true,
            key: vec![0x2A_u8; 32],
            reference: None,
            stream: Cipher::Aes256,
            string: Cipher::Aes256,
            version: 5,
        };
        let target = ObjRef {
            number: 10,
            generation: 0,
        };
        let mut bad_padding = vec![0_u8; 32];
        bad_padding[31] = 2;
        aes_cbc(
            &mut bad_padding[16..],
            &encryption.key,
            [0; 16],
            Direction::Encrypt,
        )
        .expect("encrypt mismatched padding");
        for malformed in [
            vec![0x01_u8; 10],
            vec![0x02_u8; 16],
            vec![0x03_u8; 25],
            bad_padding,
        ] {
            let mut stream = Stream {
                data: 0..malformed.len(),
                decrypted: None,
                dict: Dict::default(),
            };
            let err = encryption
                .decrypt_stream(&mut stream, target, &malformed)
                .expect_err("malformed AES stream must fail closed");
            assert_eq!(err.code, FailureCode::EncryptedPdf);
            assert!(
                stream.decrypted.is_none(),
                "stream.decrypted must remain None when AES decryption fails"
            );
        }

        let mut empty_stream = Stream {
            data: 0..0,
            decrypted: None,
            dict: Dict::default(),
        };
        encryption
            .decrypt_stream(&mut empty_stream, target, &[])
            .expect("empty stream stays empty");
        assert_eq!(empty_stream.decrypted.as_deref(), Some(&[][..]));

        let mut dict = Dict::default();
        dict.insert(
            b"Title",
            Object::Array(vec![Object::String(vec![0xAA_u8; 17])]),
        );
        let error = encryption
            .decrypt_object(&mut Object::Dict(dict), target, &[])
            .expect_err("malformed nested AES string must fail closed");
        assert_eq!(error.code, FailureCode::EncryptedPdf);
    }

    #[test]
    fn rejects_malformed_encrypt_dicts_zero_passwords_and_extreme_v_r_values() {
        let mut trailer = Dict::default();
        trailer.insert(
            b"ID",
            Object::Array(vec![Object::String(vec![0x11_u8; 16])]),
        );

        let empty = Dict::default();
        assert!(Encryption::authenticate::<false>(&empty, &trailer, None, b"").is_none());

        let mut custom_filter = Dict::default();
        custom_filter.insert(b"Filter", Object::Name(b"CustomDRM".to_vec()));
        custom_filter.insert(b"V", Object::Integer(2));
        custom_filter.insert(b"R", Object::Integer(3));
        custom_filter.insert(b"P", Object::Integer(-4));
        assert!(Encryption::authenticate::<true>(&custom_filter, &trailer, None, b"").is_none());

        for (version, revision) in [
            (0_i64, 0_i64),
            (-1, 2),
            (3, 3),
            (6, 6),
            (999, 999),
            (i64::MAX, i64::MAX),
            (i64::MIN, i64::MIN),
            (5, 4),
            (4, 5),
        ] {
            let mut dict = Dict::default();
            dict.insert(b"Filter", Object::Name(b"Standard".to_vec()));
            dict.insert(b"V", Object::Integer(version));
            dict.insert(b"R", Object::Integer(revision));
            dict.insert(b"P", Object::Integer(-4));
            assert!(
                Encryption::authenticate::<true>(&dict, &trailer, None, b"").is_none(),
                "expected rejection for V={version}, R={revision}"
            );
        }

        let mut overflow_p = Dict::default();
        overflow_p.insert(b"Filter", Object::Name(b"Standard".to_vec()));
        overflow_p.insert(b"V", Object::Integer(2));
        overflow_p.insert(b"R", Object::Integer(3));
        overflow_p.insert(b"P", Object::Integer(i64::MAX));
        assert!(Encryption::authenticate::<true>(&overflow_p, &trailer, None, b"").is_none());

        let mut truncated_r5 = Dict::default();
        truncated_r5.insert(b"Filter", Object::Name(b"Standard".to_vec()));
        truncated_r5.insert(b"V", Object::Integer(5));
        truncated_r5.insert(b"R", Object::Integer(5));
        truncated_r5.insert(b"P", Object::Integer(-4));
        truncated_r5.insert(b"U", Object::String(vec![0_u8; 10]));
        truncated_r5.insert(b"UE", Object::String(vec![0_u8; 8]));
        truncated_r5.insert(b"O", Object::String(vec![0_u8; 10]));
        truncated_r5.insert(b"OE", Object::String(vec![0_u8; 8]));
        truncated_r5.insert(b"Perms", Object::String(vec![0_u8; 4]));
        assert!(Encryption::authenticate::<true>(&truncated_r5, &trailer, None, b"").is_none());

        let mut bad_length = Dict::default();
        bad_length.insert(b"Filter", Object::Name(b"Standard".to_vec()));
        bad_length.insert(b"V", Object::Integer(2));
        bad_length.insert(b"R", Object::Integer(3));
        bad_length.insert(b"Length", Object::Integer(1024));
        bad_length.insert(b"P", Object::Integer(-4));
        bad_length.insert(b"O", Object::String(vec![0_u8; 32]));
        bad_length.insert(b"U", Object::String(vec![0_u8; 32]));
        assert!(Encryption::authenticate::<true>(&bad_length, &trailer, None, b"").is_none());

        let malformed_pdf = b"%PDF-1.7\n1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n2 0 obj\n<< /Type /Pages /Kids [] /Count 0 >>\nendobj\ntrailer\n<< /Size 3 /Root 1 0 R /Encrypt << /Filter /Standard /V 999 /R 999 /P -4 >> >>\nstartxref\n0\n%%EOF\n";
        let err = decrypt_pdf(malformed_pdf, b"", &Limits::default())
            .expect_err("malformed /Encrypt must fail closed");
        assert!(matches!(
            err.code,
            FailureCode::EncryptedPdf | FailureCode::InvalidPdf
        ));
    }
}

#[cfg(kani)]
mod proofs {
    use super::{Direction, decrypt_aes};

    #[kani::proof]
    #[kani::unwind(2)]
    fn aes_empty_and_incomplete_inputs() {
        let len: usize = kani::any();
        kani::assume(len < 48 && len != 32);
        let mut data = vec![0; len];
        let accepted = decrypt_aes(&mut data, &[0; 16]).is_some();
        assert_eq!(accepted, len == 0);
        kani::cover!(accepted && data.is_empty());
        kani::cover!(!accepted && len > 32);
    }

    fn plaintext(_: &mut [u8], _: &[u8], _: [u8; 16], _: Direction) -> Option<()> {
        Some(())
    }

    #[kani::proof]
    #[kani::stub(super::aes_cbc, plaintext)]
    #[kani::unwind(18)]
    fn aes_strips_exactly_valid_pkcs7_tails() {
        let bytes: [u8; 32] = kani::any();
        let mut data = bytes.to_vec();
        let accepted = decrypt_aes(&mut data, &[0; 16]).is_some();
        let pad = usize::from(bytes[31]);
        let mut run = 1;
        while run < 16 && bytes[31 - run] == bytes[31] {
            run += 1;
        }
        assert_eq!(accepted, pad > 0 && pad <= run);
        if accepted {
            assert_eq!(data.len() + pad, 16);
            assert_eq!(data, bytes[16..32 - pad]);
        }
        kani::cover!(accepted && pad == 16);
        kani::cover!(accepted && !data.is_empty());
        kani::cover!(!accepted && pad == 0);
        kani::cover!(!accepted && pad > 16);
        kani::cover!(!accepted && pad <= 16 && pad > run);
    }
}
