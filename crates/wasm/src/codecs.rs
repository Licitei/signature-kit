#![expect(
    unsafe_code,
    reason = "the codec C ABI reads and returns WebAssembly buffers owned across the host boundary"
)]

use core::hint::black_box;
use core::{ptr, slice, str};

use signature_kit_cms::{self as cms, HashAlgorithm, Policy};
use signature_kit_crypto::hash::Hash;
use signature_kit_der as der;
use signature_kit_pkcs12::{self as pkcs12, Password};
use signature_kit_x509::{
    self as x509, BrazilianIdentity, Certificate, Curve, Info, NameSummary, PublicKey,
};

use crate::codec_report::signed_data;
use crate::codec_revocation::{crl, ocsp, ocsp_request};

const HEADER_LEN: usize = 8;
const MAX_INPUT: usize = 64 * 1024 * 1024;
const STATUS_FAILED: u32 = 1;
const STATUS_OK: u32 = 0;

type CmsPairOp = fn(&[u8], &[u8]) -> Result<Vec<u8>, cms::Error>;

#[derive(Clone, Copy, Debug)]
pub(crate) struct Fail {
    asn1: Option<der::ErrorCode>,
    code: &'static str,
    operation: &'static str,
    reason: &'static str,
}

#[derive(Debug)]
pub(crate) struct Input<'data> {
    rest: &'data [u8],
}

#[derive(Debug)]
pub(crate) struct Output {
    data: Vec<u8>,
    failed: bool,
}

impl Fail {
    #[cfg(test)]
    pub(crate) const fn code(&self) -> &'static str {
        self.code
    }

    pub(crate) const fn new(code: &'static str, reason: &'static str) -> Self {
        Self {
            asn1: None,
            code,
            operation: "",
            reason,
        }
    }

    pub(crate) const fn with_asn1(self, asn1: Option<der::ErrorCode>) -> Self {
        Self { asn1, ..self }
    }
}

impl From<cms::Error> for Fail {
    fn from(error: cms::Error) -> Self {
        Self::new(error.code.as_str(), error.reason).with_asn1(error.asn1)
    }
}

impl From<pkcs12::Error> for Fail {
    fn from(error: pkcs12::Error) -> Self {
        Self {
            asn1: error.asn1,
            code: error.code.as_str(),
            operation: error.operation.as_str(),
            reason: error.reason,
        }
    }
}

impl From<x509::Error> for Fail {
    fn from(error: x509::Error) -> Self {
        Self::new(error.code.as_str(), error.reason).with_asn1(error.asn1)
    }
}

impl<'data> Input<'data> {
    pub(crate) fn bytes(&mut self) -> Result<&'data [u8], Fail> {
        let length = usize::try_from(self.u32()?).map_err(|_overflow| malformed())?;
        let (field, rest) = self.rest.split_at_checked(length).ok_or_else(malformed)?;
        self.rest = rest;
        Ok(field)
    }

    pub(crate) fn i64(&mut self) -> Result<i64, Fail> {
        let (field, rest) = self.rest.split_first_chunk::<8>().ok_or_else(malformed)?;
        self.rest = rest;
        Ok(i64::from_le_bytes(*field))
    }

    pub(crate) fn list(&mut self) -> Result<Vec<&'data [u8]>, Fail> {
        let count = self.u32()?;
        let mut items = Vec::new();
        for _ in 0..count {
            items.push(self.bytes()?);
        }
        Ok(items)
    }

    pub(crate) const fn new(rest: &'data [u8]) -> Self {
        Self { rest }
    }

    pub(crate) fn u32(&mut self) -> Result<u32, Fail> {
        let (field, rest) = self.rest.split_first_chunk::<4>().ok_or_else(malformed)?;
        self.rest = rest;
        Ok(u32::from_le_bytes(*field))
    }
}

impl Output {
    pub(crate) fn bytes(&mut self, bytes: &[u8]) {
        self.length(bytes.len());
        self.data.extend_from_slice(bytes);
    }

    pub(crate) fn bytes_list(&mut self, items: &[&[u8]]) {
        self.length(items.len());
        for item in items {
            self.bytes(item);
        }
    }

    pub(crate) fn flag<T>(&mut self, value: T)
    where
        T: Into<u32>,
    {
        self.u32(value.into());
    }

    pub(crate) fn i64(&mut self, value: i64) {
        self.data.extend_from_slice(&value.to_le_bytes());
    }

    fn length(&mut self, length: usize) {
        if let Ok(value) = u32::try_from(length) {
            self.u32(value);
        } else {
            self.failed = true;
        }
    }

    pub(crate) fn list<T, F>(&mut self, items: &[T], mut write: F)
    where
        F: FnMut(&mut Self, &T),
    {
        self.length(items.len());
        for item in items {
            write(self, item);
        }
    }

    pub(crate) fn new() -> Self {
        Self::with_capacity(0)
    }

    pub(crate) fn optional_bytes(&mut self, value: Option<&[u8]>) {
        self.flag(value.is_some());
        if let Some(bytes) = value {
            self.bytes(bytes);
        }
    }

    pub(crate) fn optional_i64(&mut self, value: Option<i64>) {
        self.flag(value.is_some());
        self.i64(value.unwrap_or_default());
    }

    pub(crate) fn optional_text(&mut self, value: Option<&str>) {
        self.optional_bytes(value.map(str::as_bytes));
    }

    pub(crate) fn text(&mut self, text: &str) {
        self.bytes(text.as_bytes());
    }

    pub(crate) fn u32(&mut self, value: u32) {
        self.data.extend_from_slice(&value.to_le_bytes());
    }

    fn with_capacity(payload: usize) -> Self {
        let mut data = Vec::with_capacity(payload.saturating_add(HEADER_LEN));
        data.resize(HEADER_LEN, 0);
        Self {
            data,
            failed: false,
        }
    }
}

const fn malformed() -> Fail {
    Fail::new("cms.DECODE_ERROR", "Malformed codec request.")
}

pub(crate) const fn hash_code(hash: Hash) -> u32 {
    match hash {
        Hash::Sha1 => 1,
        Hash::Sha256 => 2,
        Hash::Sha384 => 3,
        Hash::Sha512 => 4,
        _ => 0,
    }
}

pub(crate) const fn cms_hash(code: u32) -> Option<HashAlgorithm> {
    match code {
        1 => Some(HashAlgorithm::Sha1),
        2 => Some(HashAlgorithm::Sha256),
        3 => Some(HashAlgorithm::Sha384),
        4 => Some(HashAlgorithm::Sha512),
        _ => None,
    }
}

fn encode_fail(fail: Fail) -> Vec<u8> {
    let mut out = Output::new();
    out.text(fail.code);
    out.text(fail.asn1.map_or("", der::ErrorCode::as_str));
    out.text(fail.operation);
    out.text(fail.reason);
    out.data
}

fn publish(outcome: Result<Output, Fail>) -> *mut u8 {
    let (status, mut data) = match outcome {
        Ok(out) if !out.failed => (STATUS_OK, out.data),
        Ok(_) => (
            STATUS_FAILED,
            encode_fail(Fail::new(
                "cms.ENCODE_ERROR",
                "The codec result is too large.",
            )),
        ),
        Err(fail) => (STATUS_FAILED, encode_fail(fail)),
    };
    let Ok(total) = u32::try_from(data.len()) else {
        return ptr::null_mut();
    };
    if let Some(header) = data.get_mut(..HEADER_LEN) {
        let (length, code) = header.split_at_mut(4);
        length.copy_from_slice(&total.to_le_bytes());
        code.copy_from_slice(&status.to_le_bytes());
    }
    Box::into_raw(data.into_boxed_slice()).cast::<u8>()
}

/// # Safety
///
/// `data` must be null or valid for reads of `len` initialised bytes for the whole call.
const unsafe fn request<'data>(data: *const u8, len: usize) -> &'data [u8] {
    if data.is_null() || len == 0 || len > MAX_INPUT {
        return &[];
    }
    // SAFETY: non-null and valid for `len` bytes by the caller contract.
    unsafe { slice::from_raw_parts(data, len) }
}

#[unsafe(no_mangle)]
pub(crate) extern "C" fn codecs_alloc(len: usize) -> *mut u8 {
    if len > MAX_INPUT {
        return ptr::null_mut();
    }
    Box::into_raw(vec![0_u8; len.max(1)].into_boxed_slice()).cast::<u8>()
}

/// # Safety
///
/// `data` must be null or a block returned by this module with exactly `len` as its length.
#[unsafe(no_mangle)]
pub(crate) unsafe extern "C" fn codecs_free(data: *mut u8, len: usize) {
    if !data.is_null() {
        // SAFETY: the caller returns a block allocated by this ABI with its original length.
        drop(unsafe { Box::from_raw(ptr::slice_from_raw_parts_mut(data, len.max(1))) });
    }
}

/// # Safety
///
/// `data` must be null or a block returned by this module with exactly `len` as its length.
#[unsafe(no_mangle)]
pub(crate) unsafe extern "C" fn codecs_wipe(data: *mut u8, len: usize) {
    if !data.is_null() {
        // SAFETY: the caller returns a block allocated by this ABI with its original length.
        let mut block = unsafe { Box::from_raw(ptr::slice_from_raw_parts_mut(data, len.max(1))) };
        block.fill(0);
        let _: &[u8] = black_box(&*block);
        drop(block);
    }
}

/// # Safety
///
/// `data` must be null or valid for reads of `len` initialised bytes for the whole call.
#[unsafe(no_mangle)]
pub(crate) unsafe extern "C" fn codecs_pkcs12_open(data: *const u8, len: usize) -> *mut u8 {
    // SAFETY: forwarded from this function's contract.
    let input = unsafe { request(data, len) };
    let outcome = (|| {
        let mut fields = Input::new(input);
        let pfx = fields.bytes()?;
        let text = str::from_utf8(fields.bytes()?).map_err(|_invalid| {
            Fail::new(
                "crypto.INVALID_FORMAT",
                "The PKCS#12 password is not UTF-8.",
            )
        })?;
        let opened = pkcs12::open(pfx, &Password::new(text))?;
        let key = opened.private_key.expose();
        let mut out = Output::new();
        out.bytes(&opened.certificate);
        out.length(opened.chain.len());
        for entry in &opened.chain {
            out.bytes(entry);
        }
        out.bytes(key);
        Ok(out)
    })();
    publish(outcome)
}

/// # Safety
///
/// `data` must be null or valid for reads of `len` initialised bytes for the whole call.
#[unsafe(no_mangle)]
pub(crate) unsafe extern "C" fn codecs_x509(data: *const u8, len: usize) -> *mut u8 {
    // SAFETY: forwarded from this function's contract.
    let input = unsafe { request(data, len) };
    publish(Input::new(input).bytes().and_then(x509_info))
}

fn name(out: &mut Output, summary: &NameSummary) {
    for field in [
        &summary.common_name,
        &summary.organization,
        &summary.organizational_unit,
        &summary.country,
        &summary.state,
        &summary.locality,
    ] {
        out.optional_text(field.as_deref());
    }
    out.text(&summary.raw);
}

fn x509_info(der: &[u8]) -> Result<Output, Fail> {
    let info = Info::parse(der)?;
    let identity = BrazilianIdentity::parse(der)?;
    let mut out = Output::new();
    out.text(&info.serial_number);
    name(&mut out, &info.subject);
    name(&mut out, &info.issuer);
    out.i64(info.validity.not_before);
    out.i64(info.validity.not_after);
    out.optional_text(info.subject_alt_name.as_deref());
    out.bytes(info.public_key_der);
    out.text(identity.holder_kind.as_str());
    out.optional_text(identity.cpf.as_deref());
    out.optional_text(identity.cnpj.as_deref());
    if let Ok(certificate) = Certificate::parse(der) {
        out.flag(true);
        x509_profile(&mut out, &certificate);
    } else {
        out.flag(false);
    }
    Ok(out)
}

fn x509_profile(out: &mut Output, certificate: &Certificate<'_>) {
    out.text(&certificate.signature_algorithm_id.oid.to_string());
    let (kind, bits) = match certificate.spki.key {
        PublicKey::Rsa { modulus_bits } => (1, modulus_bits),
        PublicKey::Ec { curve: Curve::P256 } => (2, 256),
        PublicKey::Ec { curve: Curve::P384 } => (2, 384),
        PublicKey::Ec { curve: Curve::P521 } => (2, 521),
        PublicKey::Ec { .. } | PublicKey::Unsupported | _ => (0, 0),
    };
    out.u32(kind);
    out.u32(bits);
    let extensions = &certificate.extensions;
    out.length(extensions.certificate_policies.len());
    for oid in &extensions.certificate_policies {
        out.text(&oid.to_string());
    }
    let access = &extensions.authority_info_access;
    out.bytes_list(&access.ocsp);
    out.bytes_list(&access.ca_issuers);
    out.bytes_list(&extensions.crl_distribution_points);
    out.flag(extensions.key_usage.is_some());
    out.u32(
        extensions
            .key_usage
            .map_or(0, |usage| u32::from(usage.bits())),
    );
    out.flag(
        extensions
            .basic_constraints
            .is_some_and(|constraints| constraints.ca),
    );
    out.flag(certificate.is_self_issued());
}

/// # Safety
///
/// `data` must be null or valid for reads of `len` initialised bytes for the whole call.
#[unsafe(no_mangle)]
pub(crate) unsafe extern "C" fn codecs_cms_detached(data: *const u8, len: usize) -> *mut u8 {
    // SAFETY: forwarded from this function's contract.
    let input = unsafe { request(data, len) };
    publish(detached(input))
}

fn detached(input: &[u8]) -> Result<Output, Fail> {
    const CERTIFICATE: &str = "Failed to read the CMS certificates and signer identity.";
    let mut fields = Input::new(input);
    let certificate = fields.bytes()?;
    let chain = fields.list()?;
    let hash = cms_hash(fields.u32()?).ok_or_else(malformed)?;
    let message_digest = fields.bytes()?;
    let signing_time = (fields.u32()? != 0).then_some(fields.i64()?);
    let has_policy = fields.u32()? != 0;
    let policy_oid = str::from_utf8(fields.bytes()?).map_err(|_invalid| malformed())?;
    let policy_hash_algorithm = fields.u32()?;
    let policy_hash = fields.bytes()?;
    let policy_uri = str::from_utf8(fields.bytes()?).map_err(|_invalid| malformed())?;
    let signer = Certificate::parse(certificate)
        .map_err(|error| Fail::new("cms.DECODE_ERROR", CERTIFICATE).with_asn1(error.asn1))?;
    let (signature_algorithm, signature_len) = match signer.spki.key {
        PublicKey::Rsa { modulus_bits } => (
            cms::SignatureAlgorithm::RsaPkcs1v15,
            usize::try_from(modulus_bits.div_ceil(8)).map_err(|_overflow| malformed())?,
        ),
        PublicKey::Ec { curve: Curve::P256 } => (cms::SignatureAlgorithm::EcdsaSha256, 72),
        PublicKey::Ec { curve: Curve::P384 } => (cms::SignatureAlgorithm::EcdsaSha384, 104),
        PublicKey::Ec { .. } | PublicKey::Unsupported | _ => {
            return Err(Fail::new(
                "cms.UNSUPPORTED_ALGORITHM",
                "The detached CMS signer requires an RSA or ECDSA P-256/P-384 certificate.",
            ));
        }
    };
    let issuer = signer.issuer.raw;
    let mut serial = der::Writer::new();
    serial.primitive(der::Tag::INTEGER, signer.serial.bytes());
    let serial_der = serial.finish();
    let mut request = cms::DetachedRequest::new(
        certificate,
        issuer,
        &serial_der,
        hash,
        message_digest,
        signature_len,
    )
    .with_signature_algorithm(signature_algorithm)
    .with_chain(&chain);
    if let Some(millis) = signing_time {
        request = request.with_signing_time(millis);
    }
    if has_policy {
        let algorithm = cms_hash(policy_hash_algorithm).ok_or_else(malformed)?;
        request = request.with_policy(Policy::new(policy_oid, algorithm, policy_hash, policy_uri));
    }
    let built = cms::build_detached(&request)?;
    let mut out = Output::new();
    out.bytes(&built.template);
    out.bytes(&built.signed_attributes);
    out.u32(u32::try_from(built.signature_offset).map_err(|_overflow| malformed())?);
    out.u32(u32::try_from(signature_len).map_err(|_overflow| malformed())?);
    Ok(out)
}

#[inline(never)]
fn cms_pair(input: &[u8], operation: CmsPairOp) -> Result<Output, Fail> {
    let mut fields = Input::new(input);
    let first = fields.bytes()?;
    let second = fields.bytes()?;
    let result = operation(first, second)?;
    let mut out = Output::new();
    out.bytes(&result);
    Ok(out)
}

/// # Safety
///
/// `data` must be null or valid for reads of `len` initialised bytes for the whole call.
#[unsafe(no_mangle)]
pub(crate) unsafe extern "C" fn codecs_cms_finish(data: *const u8, len: usize) -> *mut u8 {
    // SAFETY: forwarded from this function's contract.
    let input = unsafe { request(data, len) };
    publish(cms_pair(input, cms::finish))
}

/// # Safety
///
/// `data` must be null or valid for reads of `len` initialised bytes for the whole call.
#[unsafe(no_mangle)]
pub(crate) unsafe extern "C" fn codecs_cms_attach_timestamp(
    data: *const u8,
    len: usize,
) -> *mut u8 {
    // SAFETY: forwarded from this function's contract.
    let input = unsafe { request(data, len) };
    publish(cms_pair(input, cms::attach_signature_timestamp))
}

/// # Safety
///
/// `data` must be null or valid for reads of `len` initialised bytes for the whole call.
#[unsafe(no_mangle)]
pub(crate) unsafe extern "C" fn codecs_signed_data(data: *const u8, len: usize) -> *mut u8 {
    // SAFETY: forwarded from this function's contract.
    let input = unsafe { request(data, len) };
    publish(signed_data(input))
}

/// # Safety
///
/// `data` must be null or valid for reads of `len` initialised bytes for the whole call.
#[unsafe(no_mangle)]
pub(crate) unsafe extern "C" fn codecs_unpad(data: *const u8, len: usize) -> *mut u8 {
    // SAFETY: forwarded from this function's contract.
    let input = unsafe { request(data, len) };
    publish(Input::new(input).bytes().and_then(|padded| {
        let body = cms::unpad(padded)?;
        let mut out = Output::new();
        out.u32(u32::try_from(body.len()).map_err(|_overflow| malformed())?);
        Ok(out)
    }))
}

/// # Safety
///
/// `data` must be null or valid for reads of `len` initialised bytes for the whole call.
#[unsafe(no_mangle)]
pub(crate) unsafe extern "C" fn codecs_timestamp_request(data: *const u8, len: usize) -> *mut u8 {
    // SAFETY: forwarded from this function's contract.
    let input = unsafe { request(data, len) };
    publish((|| {
        let mut fields = Input::new(input);
        let hash = cms_hash(fields.u32()?).ok_or_else(malformed)?;
        let imprint = fields.bytes()?;
        let random = <[u8; 16]>::try_from(fields.bytes()?).map_err(|_length| malformed())?;
        let built = cms::timestamp_request(hash, imprint, random)?;
        let mut out = Output::new();
        out.bytes(&built.der);
        out.bytes(&built.nonce);
        Ok(out)
    })())
}

/// # Safety
///
/// `data` must be null or valid for reads of `len` initialised bytes for the whole call.
#[unsafe(no_mangle)]
pub(crate) unsafe extern "C" fn codecs_timestamp_response(data: *const u8, len: usize) -> *mut u8 {
    // SAFETY: forwarded from this function's contract.
    let input = unsafe { request(data, len) };
    publish((|| {
        let parsed = cms::parse_timestamp_response(Input::new(input).bytes()?)?;
        let mut out = Output::new();
        out.u32(u32::try_from(parsed.status).unwrap_or(u32::MAX));
        out.optional_bytes(parsed.token);
        Ok(out)
    })())
}

/// # Safety
///
/// `data` must be null or valid for reads of `len` initialised bytes for the whole call.
#[unsafe(no_mangle)]
pub(crate) unsafe extern "C" fn codecs_ocsp(data: *const u8, len: usize) -> *mut u8 {
    // SAFETY: forwarded from this function's contract.
    let input = unsafe { request(data, len) };
    publish(ocsp(input))
}

/// # Safety
///
/// `data` must be null or valid for reads of `len` initialised bytes for the whole call.
#[unsafe(no_mangle)]
pub(crate) unsafe extern "C" fn codecs_crl(data: *const u8, len: usize) -> *mut u8 {
    // SAFETY: forwarded from this function's contract.
    let input = unsafe { request(data, len) };
    publish(crl(input))
}

/// # Safety
///
/// `data` must be null or valid for reads of `len` initialised bytes for the whole call.
#[unsafe(no_mangle)]
pub(crate) unsafe extern "C" fn codecs_ocsp_request(data: *const u8, len: usize) -> *mut u8 {
    // SAFETY: forwarded from this function's contract.
    let input = unsafe { request(data, len) };
    publish(ocsp_request(input))
}
