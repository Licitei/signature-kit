use alloc::borrow::Cow;

use signature_kit_der::{
    BitString, Form, Integer, Mode, Oid, Reader, Reason, Tag, Tlv, Writer, bit_string, boolean,
    generalized_time, integer, octets, oid, parse_prefix, string,
};

use crate::algorithm::HashAlgorithm;
use crate::error::{Error, ErrorCode};
use crate::oids::TST_INFO;
use crate::signed_data::{SignedData, parse_content_info};

const RESPONSE: &str = "Failed to parse the TSA response.";
const TOKEN: &str = "Failed to parse the RFC 3161 timestamp token.";
const TOKEN_SHAPE: &str = "Expected a single RFC 3161 timestamp token with TSTInfo.";
const TST_INFO_REASON: &str = "Failed to parse the RFC 3161 TSTInfo.";

type DerResult<T> = Result<T, signature_kit_der::Error>;

#[derive(Clone, Copy, Debug, Default, Eq, Hash, PartialEq)]
#[non_exhaustive]
pub struct Accuracy {
    pub micros: Option<u64>,
    pub millis: Option<u64>,
    pub seconds: Option<u64>,
}

#[derive(Clone, Debug, Eq, PartialEq)]
#[non_exhaustive]
pub struct TimestampExtension<'data> {
    pub critical: bool,
    pub oid: Oid<'data>,
    pub value: Cow<'data, [u8]>,
}

#[derive(Clone, Debug, Eq, PartialEq)]
#[non_exhaustive]
pub struct TimestampRequest {
    pub der: Vec<u8>,
    pub nonce: Vec<u8>,
}

#[derive(Clone, Debug, Eq, PartialEq)]
#[non_exhaustive]
pub struct TimestampResponse<'data> {
    pub fail_info: Option<BitString<'data>>,
    pub status: u64,
    pub status_strings: Vec<String>,
    pub token: Option<&'data [u8]>,
}

#[derive(Clone, Debug, Eq, PartialEq)]
#[non_exhaustive]
pub struct TstInfo<'data> {
    pub accuracy: Option<Accuracy>,
    pub extensions: Vec<TimestampExtension<'data>>,
    pub gen_time: i64,
    pub hash_algorithm: Oid<'data>,
    pub hashed_message: Cow<'data, [u8]>,
    pub nonce: Option<Integer<'data>>,
    pub ordering: bool,
    pub policy: Oid<'data>,
    pub serial: Integer<'data>,
    pub tsa: Option<&'data [u8]>,
    pub version: u64,
}

impl<'data> TimestampResponse<'data> {
    /// # Errors
    ///
    /// Returns a timestamp error unless the status is granted or grantedWithMods and a token is present.
    #[inline]
    pub fn granted_token(&self) -> Result<&'data [u8], Error> {
        if self.status > 1 {
            return Err(Error::new(
                ErrorCode::Timestamp,
                "TSA did not grant a timestamp token.",
            ));
        }
        self.token.ok_or(Error::new(
            ErrorCode::Timestamp,
            "TSA response contains no timestamp token.",
        ))
    }
}

/// # Errors
///
/// Returns a timestamp error for malformed BER, trailing bytes or a missing status.
#[inline]
pub fn parse_timestamp_response(bytes: &[u8]) -> Result<TimestampResponse<'_>, Error> {
    const TRAILING: &str = "TSA response contains trailing bytes or malformed DER.";
    let tlv = parse_prefix(bytes, Mode::Ber)
        .map_err(|source| Error::asn1(ErrorCode::Timestamp, TRAILING, source))?;
    if tlv.raw().len() != bytes.len() {
        return Err(Error::new(ErrorCode::Timestamp, TRAILING));
    }
    response(tlv).map_err(|source| Error::asn1(ErrorCode::Timestamp, RESPONSE, source))
}

/// # Errors
///
/// Returns a timestamp error unless `bytes` is one `signedData` `ContentInfo` encapsulating a valid `TSTInfo`.
#[inline]
pub fn parse_timestamp_token(bytes: &[u8]) -> Result<SignedData<'_>, Error> {
    let signed = parse_content_info(bytes, Mode::Ber).map_err(|error| Error {
        code: ErrorCode::Timestamp,
        reason: if error.asn1.is_some() {
            TOKEN
        } else {
            TOKEN_SHAPE
        },
        ..error
    })?;
    match signed.content.as_deref() {
        Some(content) if signed.content_type == TST_INFO => {
            let _info: TstInfo<'_> = parse_tst_info(content)?;
        }
        _ => return Err(Error::new(ErrorCode::Timestamp, TOKEN_SHAPE)),
    }
    Ok(signed)
}

/// # Errors
///
/// Returns a timestamp error for malformed BER, trailing bytes, a version other than 1 or a
/// critical extension.
#[inline]
pub fn parse_tst_info(bytes: &[u8]) -> Result<TstInfo<'_>, Error> {
    let tlv = parse_prefix(bytes, Mode::Ber)
        .map_err(|source| Error::asn1(ErrorCode::Timestamp, TST_INFO_REASON, source))?;
    if tlv.raw().len() != bytes.len() {
        return Err(Error::new(ErrorCode::Timestamp, TOKEN_SHAPE));
    }
    let info = tst_info(tlv)
        .map_err(|source| Error::asn1(ErrorCode::Timestamp, TST_INFO_REASON, source))?;
    if info.version != 1 {
        return Err(Error::new(
            ErrorCode::Timestamp,
            "The RFC 3161 TSTInfo version must be 1.",
        ));
    }
    if info.extensions.iter().any(|extension| extension.critical) {
        return Err(Error::new(
            ErrorCode::Timestamp,
            "The RFC 3161 TSTInfo carries an unsupported critical extension.",
        ));
    }
    Ok(info)
}

/// # Errors
///
/// Returns a timestamp error when `imprint` does not have the output length of `hash`.
#[inline]
pub fn timestamp_request(
    hash: HashAlgorithm,
    imprint: &[u8],
    random: [u8; 16],
) -> Result<TimestampRequest, Error> {
    if imprint.len() != hash.output_len() {
        return Err(Error::new(
            ErrorCode::Timestamp,
            "The imprint length does not match its hash algorithm.",
        ));
    }
    let mut bytes = random;
    if let Some(first) = bytes.first_mut() {
        *first &= 0x7f;
    }
    let nonce = match bytes {
        [0, second, ..] if second < 0x80 => bytes.get(1..).unwrap_or_default(),
        _ => bytes.as_slice(),
    };
    let mut writer = Writer::new();
    writer.sequence(|request| {
        request.integer_u64(1);
        request.sequence(|message| {
            message.sequence(|algorithm| algorithm.oid(hash.oid()));
            message.octet_string(imprint);
        });
        request.primitive(Tag::INTEGER, nonce);
        request.primitive(Tag::BOOLEAN, &[0xff]);
    });
    Ok(TimestampRequest {
        der: writer.finish(),
        nonce: nonce.to_vec(),
    })
}

fn accuracy(tlv: Tlv<'_>) -> DerResult<Accuracy> {
    let mut fields = Reader::children(tlv)?;
    let seconds = fields.optional(Tag::INTEGER)?;
    let millis = fields.optional(Tag::context(0, Form::Primitive))?;
    let micros = fields.optional(Tag::context(1, Form::Primitive))?;
    fields.finish()?;
    let value = |field: Option<Tlv<'_>>| -> DerResult<Option<u64>> {
        field.map(|found| integer(found)?.to_u64()).transpose()
    };
    Ok(Accuracy {
        micros: value(micros)?,
        millis: value(millis)?,
        seconds: value(seconds)?,
    })
}

fn extensions(tlv: Tlv<'_>) -> DerResult<Vec<TimestampExtension<'_>>> {
    let mut entries = Reader::children(tlv)?;
    let mut found = Vec::new();
    while let Some(entry) = entries.next()? {
        if !Tag::SEQUENCE.matches(entry) {
            return Err(Reason::UnexpectedTag.into());
        }
        let mut fields = Reader::children(entry)?;
        let kind = oid(fields.expect(Tag::OID)?)?;
        let critical = fields
            .optional(Tag::BOOLEAN)?
            .map(boolean)
            .transpose()?
            .unwrap_or_default();
        let value = octets(fields.expect(Tag::OCTET_STRING)?)?;
        fields.finish()?;
        found.push(TimestampExtension {
            critical,
            oid: kind,
            value,
        });
    }
    Ok(found)
}

fn response(tlv: Tlv<'_>) -> DerResult<TimestampResponse<'_>> {
    let mut fields = sequence(tlv)?;
    let mut status_info = sequence(fields.expect(Tag::SEQUENCE)?)?;
    let status = integer(status_info.expect(Tag::INTEGER)?)?.to_u64()?;
    let mut status_strings = Vec::new();
    if let Some(text) = status_info.optional(Tag::SEQUENCE)? {
        let mut entries = Reader::children(text)?;
        while let Some(entry) = entries.next()? {
            if !Tag::UTF8_STRING.matches(entry) {
                return Err(Reason::UnexpectedTag.into());
            }
            status_strings.push(string(entry)?);
        }
    }
    let fail_info = status_info
        .optional(Tag::BIT_STRING)?
        .map(bit_string)
        .transpose()?;
    status_info.finish()?;
    let token = fields.optional(Tag::SEQUENCE)?.map(Tlv::raw);
    fields.finish()?;
    Ok(TimestampResponse {
        fail_info,
        status,
        status_strings,
        token,
    })
}

fn sequence(tlv: Tlv<'_>) -> DerResult<Reader<'_>> {
    if Tag::SEQUENCE.matches(tlv) {
        Reader::children(tlv)
    } else {
        Err(Reason::UnexpectedTag.into())
    }
}

fn tst_info(tlv: Tlv<'_>) -> DerResult<TstInfo<'_>> {
    let mut fields = sequence(tlv)?;
    let version = integer(fields.expect(Tag::INTEGER)?)?.to_u64()?;
    let policy = oid(fields.expect(Tag::OID)?)?;
    let mut imprint = sequence(fields.expect(Tag::SEQUENCE)?)?;
    let mut algorithm = sequence(imprint.expect(Tag::SEQUENCE)?)?;
    let hash_algorithm = oid(algorithm.expect(Tag::OID)?)?;
    let hashed_message = octets(imprint.expect(Tag::OCTET_STRING)?)?;
    imprint.finish()?;
    let serial = integer(fields.expect(Tag::INTEGER)?)?;
    let time = generalized_time(fields.expect(Tag::GENERALIZED_TIME)?)?;
    let gen_time = time
        .seconds
        .checked_mul(1_000)
        .and_then(|millis| millis.checked_add(i64::from(time.millis)))
        .ok_or(Reason::TimeOutOfRange)?;
    let accuracy = fields.optional(Tag::SEQUENCE)?.map(accuracy).transpose()?;
    let ordering = fields
        .optional(Tag::BOOLEAN)?
        .map(boolean)
        .transpose()?
        .unwrap_or_default();
    let nonce = fields.optional(Tag::INTEGER)?.map(integer).transpose()?;
    let tsa = match fields.optional(Tag::context(0, Form::Constructed))? {
        Some(explicit) => {
            let mut inner = Reader::children(explicit)?;
            let name = inner.next()?.ok_or(Reason::MissingElement)?;
            inner.finish()?;
            Some(name.raw())
        }
        None => None,
    };
    let extensions = fields
        .optional(Tag::context(1, Form::Constructed))?
        .map(extensions)
        .transpose()?
        .unwrap_or_default();
    fields.finish()?;
    Ok(TstInfo {
        accuracy,
        extensions,
        gen_time,
        hash_algorithm,
        hashed_message,
        nonce,
        ordering,
        policy,
        serial,
        tsa,
        version,
    })
}
