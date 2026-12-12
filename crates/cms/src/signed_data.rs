use alloc::borrow::Cow;

use signature_kit_der::{
    Form, Integer, Mode, Oid, Reader, Reason, Tag, Tlv, Writer, integer, octets, oid, parse_prefix,
};

use crate::attributes::{Attribute, Revocation, SignedAttributes};
use crate::error::{Error, ErrorCode};
use crate::oids::{OCSP_BASIC, SIGNED_DATA};

const CONTENT_INFO: &str = "Failed to parse the CMS ContentInfo.";
const SIGNED_DATA_REASON: &str = "Failed to parse the CMS SignedData.";

type DerResult<T> = Result<T, signature_kit_der::Error>;

#[derive(Clone, Debug, Eq, PartialEq)]
#[non_exhaustive]
pub enum SignerIdentifier<'data> {
    IssuerAndSerial {
        issuer: &'data [u8],
        serial: Integer<'data>,
    },
    SubjectKeyIdentifier(Cow<'data, [u8]>),
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
#[non_exhaustive]
pub struct OtherRevocation<'data> {
    pub format: Oid<'data>,
    pub info: &'data [u8],
}

#[derive(Clone, Debug, Eq, PartialEq)]
#[non_exhaustive]
pub struct SignedData<'data> {
    pub certificates: Vec<&'data [u8]>,
    pub content: Option<Cow<'data, [u8]>>,
    pub content_type: Oid<'data>,
    pub crls: Vec<&'data [u8]>,
    pub digest_algorithms: Vec<Oid<'data>>,
    pub other_certificates: usize,
    pub other_revocations: Vec<OtherRevocation<'data>>,
    pub signer_infos: Vec<SignerInfo<'data>>,
    pub version: u64,
}

#[derive(Clone, Debug, Eq, PartialEq)]
#[non_exhaustive]
pub struct SignerInfo<'data> {
    pub digest_algorithm: Oid<'data>,
    pub sid: SignerIdentifier<'data>,
    pub signature: Cow<'data, [u8]>,
    pub signature_algorithm: Oid<'data>,
    pub signature_parameters: Option<&'data [u8]>,
    pub signed_attributes: Option<SignedAttributes<'data>>,
    pub unsigned_attributes: Vec<Attribute<'data>>,
    pub version: u64,
}

impl<'data> SignedData<'data> {
    #[expect(
        clippy::missing_inline_in_public_items,
        reason = "avoid cross-crate duplication in the size-budgeted codecs WASM build"
    )]
    #[must_use]
    pub fn embedded_revocation(&self) -> Revocation<'data> {
        let mut ocsps = Vec::new();
        for other in &self.other_revocations {
            if other.format == OCSP_BASIC {
                ocsps.push(other.info);
            }
        }
        let mut revocation = Revocation {
            crls: self.crls.clone(),
            ocsps,
        };
        if let Some(signer) = self.signer_infos.first() {
            signer.revocation_archival(&mut revocation);
        }
        revocation
    }

    /// # Errors
    ///
    /// Returns a decode error unless the `SignedData` holds exactly one `SignerInfo`.
    #[inline]
    pub const fn single_signer(&self) -> Result<&SignerInfo<'data>, Error> {
        match self.signer_infos.as_slice() {
            [signer] => Ok(signer),
            _ => Err(Error::new(
                ErrorCode::Decode,
                "CMS SignedData must contain exactly one SignerInfo.",
            )),
        }
    }
}

/// # Errors
///
/// Returns a decode error for malformed BER, trailing bytes or a `ContentInfo` that is not `signedData`.
#[inline]
pub fn parse_signed_data(bytes: &[u8]) -> Result<SignedData<'_>, Error> {
    parse_content_info(bytes, Mode::Ber)
}

/// # Errors
///
/// Returns a decode error unless the input is one BER SEQUENCE followed only by zero bytes.
#[inline]
pub fn unpad(padded: &[u8]) -> Result<&[u8], Error> {
    const MALFORMED: &str = "The CMS contents or zero padding are malformed.";
    if padded.first() != Some(&0x30) {
        return Err(Error::new(ErrorCode::Decode, MALFORMED));
    }
    let tlv = parse_prefix(padded, Mode::Ber)
        .map_err(|source| Error::asn1(ErrorCode::Decode, MALFORMED, source))?;
    match padded.split_at_checked(tlv.raw().len()) {
        Some((body, tail)) if tail.iter().all(|byte| *byte == 0) => Ok(body),
        _ => Err(Error::new(ErrorCode::Decode, MALFORMED)),
    }
}

pub(crate) fn parse_content_info(bytes: &[u8], mode: Mode) -> Result<SignedData<'_>, Error> {
    let tlv = parse_prefix(bytes, mode)
        .map_err(|source| Error::asn1(ErrorCode::Decode, CONTENT_INFO, source))?;
    if tlv.raw().len() != bytes.len() {
        return Err(Error::new(
            ErrorCode::Decode,
            "CMS ContentInfo contains trailing bytes.",
        ));
    }
    let (content_type, content) = content_info_fields(tlv)
        .map_err(|source| Error::asn1(ErrorCode::Decode, CONTENT_INFO, source))?;
    if content_type != SIGNED_DATA {
        return Err(Error::new(
            ErrorCode::Decode,
            "CMS ContentInfo is not signedData.",
        ));
    }
    signed_data(content)
        .map_err(|source| Error::asn1(ErrorCode::Decode, SIGNED_DATA_REASON, source))
}

#[inline(never)]
pub(crate) fn children(tlv: Tlv<'_>) -> DerResult<Reader<'_>> {
    Reader::children(tlv)
}

#[inline(never)]
pub(crate) fn der_integer(tlv: Tlv<'_>) -> DerResult<Integer<'_>> {
    integer(tlv)
}

#[inline(never)]
pub(crate) fn der_octets(tlv: Tlv<'_>) -> DerResult<Cow<'_, [u8]>> {
    octets(tlv)
}

#[inline(never)]
pub(crate) fn der_oid(tlv: Tlv<'_>) -> DerResult<Oid<'_>> {
    oid(tlv)
}

#[inline(never)]
pub(crate) fn expect<'data>(reader: &mut Reader<'data>, tag: Tag) -> DerResult<Tlv<'data>> {
    reader.expect(tag)
}

#[inline(never)]
pub(crate) fn next_child<'data>(reader: &mut Reader<'data>) -> DerResult<Option<Tlv<'data>>> {
    reader.next()
}

#[inline(never)]
pub(crate) fn optional<'data>(
    reader: &mut Reader<'data>,
    tag: Tag,
) -> DerResult<Option<Tlv<'data>>> {
    reader.optional(tag)
}

#[inline(never)]
pub(crate) fn sequence(tlv: Tlv<'_>) -> DerResult<Reader<'_>> {
    if Tag::SEQUENCE.matches(tlv) {
        Reader::children(tlv)
    } else {
        Err(Reason::UnexpectedTag.into())
    }
}

fn algorithm_oid(tlv: Tlv<'_>) -> DerResult<Oid<'_>> {
    let mut fields = sequence(tlv)?;
    der_oid(expect(&mut fields, Tag::OID)?)
}

fn attributes(tlv: Tlv<'_>) -> DerResult<Vec<Attribute<'_>>> {
    let mut entries = children(tlv)?;
    let mut found = Vec::new();
    while let Some(entry) = next_child(&mut entries)? {
        let mut fields = sequence(entry)?;
        let kind = der_oid(expect(&mut fields, Tag::OID)?)?;
        let mut values = children(expect(&mut fields, Tag::SET)?)?;
        fields.finish()?;
        let mut collected = Vec::new();
        while let Some(value) = next_child(&mut values)? {
            collected.push(value);
        }
        found.push(Attribute {
            oid: kind,
            values: collected,
        });
    }
    Ok(found)
}

fn certificates<'data>(tlv: Tlv<'data>, signed: &mut SignedData<'data>) -> DerResult<()> {
    let mut choices = children(tlv)?;
    while let Some(choice) = next_child(&mut choices)? {
        if Tag::SEQUENCE.matches(choice) {
            signed.certificates.push(choice.raw());
        } else {
            signed.other_certificates = signed.other_certificates.saturating_add(1);
        }
    }
    Ok(())
}

pub(crate) fn content_info_fields(tlv: Tlv<'_>) -> DerResult<(Oid<'_>, Tlv<'_>)> {
    let mut fields = sequence(tlv)?;
    let content_type = der_oid(expect(&mut fields, Tag::OID)?)?;
    let mut explicit = children(expect(&mut fields, Tag::context(0, Form::Constructed))?)?;
    fields.finish()?;
    let content = next_child(&mut explicit)?.ok_or(Reason::MissingElement)?;
    explicit.finish()?;
    Ok((content_type, content))
}

fn revocations<'data>(tlv: Tlv<'data>, signed: &mut SignedData<'data>) -> DerResult<()> {
    let mut choices = children(tlv)?;
    while let Some(choice) = next_child(&mut choices)? {
        if Tag::SEQUENCE.matches(choice) {
            signed.crls.push(choice.raw());
        } else if Tag::context(1, Form::Constructed).matches(choice) {
            let mut fields = children(choice)?;
            let format = der_oid(expect(&mut fields, Tag::OID)?)?;
            let info = next_child(&mut fields)?.ok_or(Reason::MissingElement)?;
            fields.finish()?;
            signed.other_revocations.push(OtherRevocation {
                format,
                info: info.raw(),
            });
        } else {
            return Err(Reason::UnexpectedTag.into());
        }
    }
    Ok(())
}

fn signed_data(tlv: Tlv<'_>) -> DerResult<SignedData<'_>> {
    let mut fields = sequence(tlv)?;
    let version = der_integer(expect(&mut fields, Tag::INTEGER)?)?.to_u64()?;
    let mut digests = children(expect(&mut fields, Tag::SET)?)?;
    let mut digest_algorithms = Vec::new();
    while let Some(digest) = next_child(&mut digests)? {
        digest_algorithms.push(algorithm_oid(digest)?);
    }
    let mut encapsulated = sequence(expect(&mut fields, Tag::SEQUENCE)?)?;
    let content_type = der_oid(expect(&mut encapsulated, Tag::OID)?)?;
    let content = match optional(&mut encapsulated, Tag::context(0, Form::Constructed))? {
        Some(explicit) => {
            let mut inner = children(explicit)?;
            let value = der_octets(expect(&mut inner, Tag::OCTET_STRING)?)?;
            inner.finish()?;
            Some(value)
        }
        None => None,
    };
    encapsulated.finish()?;
    let mut signed = SignedData {
        certificates: Vec::new(),
        content,
        content_type,
        crls: Vec::new(),
        digest_algorithms,
        other_certificates: 0,
        other_revocations: Vec::new(),
        signer_infos: Vec::new(),
        version,
    };
    if let Some(set) = optional(&mut fields, Tag::context(0, Form::Constructed))? {
        certificates(set, &mut signed)?;
    }
    if let Some(set) = optional(&mut fields, Tag::context(1, Form::Constructed))? {
        revocations(set, &mut signed)?;
    }
    let mut signers = children(expect(&mut fields, Tag::SET)?)?;
    fields.finish()?;
    while let Some(signer) = next_child(&mut signers)? {
        signed.signer_infos.push(signer_info(signer)?);
    }
    Ok(signed)
}

fn signed_attributes(tlv: Tlv<'_>) -> DerResult<SignedAttributes<'_>> {
    let mut writer = Writer::new();
    writer.primitive(Tag::SET, tlv.content());
    Ok(SignedAttributes {
        attributes: attributes(tlv)?,
        der: writer.finish(),
        raw: tlv.raw(),
    })
}

fn signer_identifier(tlv: Tlv<'_>) -> DerResult<SignerIdentifier<'_>> {
    if Tag::SEQUENCE.matches(tlv) {
        let mut fields = children(tlv)?;
        let issuer = expect(&mut fields, Tag::SEQUENCE)?.raw();
        let serial = der_integer(expect(&mut fields, Tag::INTEGER)?)?;
        fields.finish()?;
        return Ok(SignerIdentifier::IssuerAndSerial { issuer, serial });
    }
    if tlv.tag() == Tag::context(0, Form::Primitive)
        || tlv.tag() == Tag::context(0, Form::Constructed)
    {
        return Ok(SignerIdentifier::SubjectKeyIdentifier(der_octets(tlv)?));
    }
    Err(Reason::UnexpectedTag.into())
}

fn signer_info(tlv: Tlv<'_>) -> DerResult<SignerInfo<'_>> {
    let mut fields = sequence(tlv)?;
    let version = der_integer(expect(&mut fields, Tag::INTEGER)?)?.to_u64()?;
    let sid = signer_identifier(next_child(&mut fields)?.ok_or(Reason::MissingElement)?)?;
    let digest_algorithm = algorithm_oid(expect(&mut fields, Tag::SEQUENCE)?)?;
    let signed = match optional(&mut fields, Tag::context(0, Form::Constructed))? {
        Some(set) => Some(signed_attributes(set)?),
        None => None,
    };
    let mut algorithm = sequence(expect(&mut fields, Tag::SEQUENCE)?)?;
    let signature_algorithm = der_oid(expect(&mut algorithm, Tag::OID)?)?;
    let signature_parameters = next_child(&mut algorithm)?.map(Tlv::raw);
    algorithm.finish()?;
    let signature = der_octets(expect(&mut fields, Tag::OCTET_STRING)?)?;
    let unsigned_attributes = match optional(&mut fields, Tag::context(1, Form::Constructed))? {
        Some(set) => attributes(set)?,
        None => Vec::new(),
    };
    fields.finish()?;
    Ok(SignerInfo {
        digest_algorithm,
        sid,
        signature,
        signature_algorithm,
        signature_parameters,
        signed_attributes: signed,
        unsigned_attributes,
        version,
    })
}
