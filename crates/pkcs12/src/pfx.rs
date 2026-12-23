use signature_kit_crypto::kdf::{KdfBudget, bmp_password};
use signature_kit_crypto::secret::{SecretBytes, wipe_stack};
use signature_kit_der::{Class, Mode, Tag, Tlv, integer, oid, parse};

use crate::error::{Error, ErrorCode, Operation};
use crate::mac;
use crate::node::{
    children, element, implicit_octets, is_primitive, octet_string, sequence, sequence_of,
    unwrap_context,
};
use crate::oid::{
    CERT_BAG, DATA, ENCRYPTED_DATA, LOCAL_KEY_ID, SHROUDED_KEY_BAG, X509_CERTIFICATE,
};
use crate::pbe::{self, Credentials};
use crate::pkcs8;
use crate::types::{Metadata, Opened, Password};

const INTEGER: u32 = 2;
const PFX_VERSION: u64 = 3;

#[derive(Debug, Default)]
struct Bags {
    certificates: Vec<Entry>,
    keys: Vec<Entry>,
}

#[derive(Debug)]
struct Entry {
    data: Vec<u8>,
    local_key_id: Option<Vec<u8>>,
}

fn certificate(bag: Tlv<'_>) -> Result<Option<Vec<u8>>, Error> {
    let fields = sequence(bag, 2)?;
    if oid(element(&fields, 0, "Missing certId.")?)? != X509_CERTIFICATE {
        return Ok(None);
    }
    let value = unwrap_context(element(&fields, 1, "Missing certValue.")?)?;
    Ok(Some(octet_string(value)?.into_owned()))
}

fn content_info(
    info: Tlv<'_>,
    credentials: &mut Credentials<'_>,
    bags: &mut Bags,
    metadata: &mut Metadata,
) -> Result<(), Error> {
    let fields = sequence(info, 2)?;
    let id = oid(element(&fields, 0, "Missing ContentInfo OID.")?)?;
    if id == DATA {
        let content = unwrap_context(element(&fields, 1, "Missing SafeContents.")?)?;
        safe_bags(&octet_string(content)?, bags)
    } else if id == ENCRYPTED_DATA {
        let content = unwrap_context(element(&fields, 1, "Missing EncryptedData.")?)?;
        let plaintext = encrypted_data(content, credentials, metadata)?;
        safe_bags(plaintext.expose(), bags)
    } else {
        Ok(())
    }
}

fn encrypted_data(
    node: Tlv<'_>,
    credentials: &mut Credentials<'_>,
    metadata: &mut Metadata,
) -> Result<SecretBytes, Error> {
    let fields = sequence(node, 2)?;
    let encrypted_version = integer(element(&fields, 0, "Missing EncryptedData version.")?)?;
    if encrypted_version.to_u64().ok() != Some(0) {
        return Err(Error::corrupted("Unsupported EncryptedData version."));
    }
    let info = sequence(element(&fields, 1, "Missing EncryptedContentInfo.")?, 3)?;
    if oid(element(&info, 0, "Missing encrypted content type.")?)? != DATA {
        return Err(Error::corrupted("Expected data in EncryptedContentInfo."));
    }
    let algorithm = sequence(element(&info, 1, "Missing AlgorithmIdentifier.")?, 2)?;
    let algorithm_oid = oid(element(&algorithm, 0, "Missing algorithm OID.")?)?;
    let parameters = element(&algorithm, 1, "Missing algorithm parameters.")?;
    let content = element(&info, 2, "Missing encrypted content.")?;
    if content.class() != Class::Context || content.number() != 0 {
        return Err(Error::corrupted("Expected [0] IMPLICIT encrypted content."));
    }
    let ciphertext = implicit_octets(content)?;
    metadata.pbe_algorithms.push(algorithm_oid.to_string());
    pbe::decrypt(credentials, algorithm_oid, parameters, &ciphertext)
}

fn local_key_id(fields: &[Tlv<'_>]) -> Result<Option<Vec<u8>>, Error> {
    let Some(&attributes) = fields.get(2) else {
        return Ok(None);
    };
    let mut found = None;
    if attributes.tag() != Tag::SET {
        return Err(Error::corrupted("PKCS#12 bag attributes are not a SET."));
    }
    for attribute in children(attributes)? {
        let parts = sequence(attribute, 2)?;
        if oid(element(&parts, 0, "Missing attrId.")?)? != LOCAL_KEY_ID {
            continue;
        }
        let values = parts
            .get(1)
            .filter(|values| values.tag() == Tag::SET)
            .and_then(|&values| children(values).ok())
            .filter(|values| values.len() == 1)
            .ok_or(Error::corrupted(
                "PKCS#12 localKeyId attribute must contain one value.",
            ))?;
        if found.is_some() {
            return Err(Error::corrupted(
                "PKCS#12 bag contains multiple localKeyId attributes.",
            ));
        }
        let value = element(&values, 0, "PKCS#12 localKeyId attribute has no value.")?;
        found = Some(octet_string(value)?.into_owned());
    }
    Ok(found)
}

/// # Errors
///
/// Returns an [`Error`] whose [`ErrorCode`] classifies the failure: malformed
/// ASN.1, an unsupported structure or algorithm, a wrong password, a missing
/// certificate or private key, or a corrupted file (including a KDF work budget
/// exhausted by hostile iteration counts).
#[inline]
pub fn open(pfx: &[u8], password: &Password) -> Result<Opened, Error> {
    let opened = open_with_budget(pfx, password, KdfBudget::default());
    wipe_stack();
    opened
}

#[inline(never)]
pub(crate) fn open_with_budget(
    pfx: &[u8],
    password: &Password,
    budget: KdfBudget,
) -> Result<Opened, Error> {
    let mut credentials = Credentials {
        bmp: bmp_password(password.as_str()),
        budget,
        utf8: password.as_str().as_bytes(),
    };
    let mut metadata = Metadata::default();
    let fields = sequence(parse(pfx, Mode::Ber)?, 3)?;
    version(element(&fields, 0, "Missing PFX version.")?)?;
    let auth_safe = sequence(element(&fields, 1, "Missing authSafe ContentInfo.")?, 2)?;
    if oid(element(&auth_safe, 0, "Missing authSafe OID.")?)? != DATA {
        return Err(Error::new(
            ErrorCode::InvalidFormat,
            Operation::Decode,
            "Expected a data ContentInfo in authSafe.",
        ));
    }
    let content = unwrap_context(element(&auth_safe, 1, "Missing authSafe content.")?)?;
    let data = octet_string(content)?;
    if let Some(&mac_data) = fields.get(2) {
        metadata.mac = Some(mac::verify(mac_data, &data, &mut credentials)?);
    }
    let mut bags = Bags::default();
    for info in sequence_of(parse(&data, Mode::Ber)?)? {
        content_info(info, &mut credentials, &mut bags, &mut metadata)?;
    }
    let (key_index, certificate_index) = select(&bags)?;
    let key = bags
        .keys
        .get(key_index)
        .ok_or(Error::corrupted("Missing selected private key."))?;
    let private_key = private_key(&key.data, &mut credentials, &mut metadata)?;
    metadata.certificate_count = bags.certificates.len();
    let mut certificate = Vec::new();
    let mut chain = Vec::with_capacity(bags.certificates.len().saturating_sub(1));
    for (index, entry) in bags.certificates.into_iter().enumerate() {
        if index == certificate_index {
            certificate = entry.data;
        } else {
            chain.push(entry.data);
        }
    }
    Ok(Opened {
        certificate,
        chain,
        metadata,
        private_key,
    })
}

fn private_key(
    data: &[u8],
    credentials: &mut Credentials<'_>,
    metadata: &mut Metadata,
) -> Result<SecretBytes, Error> {
    let fields = sequence(parse(data, Mode::Ber)?, 2)?;
    let algorithm = sequence(element(&fields, 0, "Missing AlgorithmIdentifier.")?, 2)?;
    let algorithm_oid = oid(element(&algorithm, 0, "Missing algorithm OID.")?)?;
    let parameters = element(&algorithm, 1, "Missing algorithm parameters.")?;
    let ciphertext = octet_string(element(&fields, 1, "Missing encrypted key.")?)?;
    metadata.pbe_algorithms.push(algorithm_oid.to_string());
    let pkcs8 = pbe::decrypt(credentials, algorithm_oid, parameters, &ciphertext)?;
    if pkcs8.expose().first() != Some(&0x30) {
        return Err(Error::new(
            ErrorCode::WrongPassword,
            Operation::Decode,
            "Decrypted private key is not valid PKCS#8.",
        ));
    }
    pkcs8::validate(pkcs8.expose())?;
    Ok(pkcs8)
}

fn safe_bags(data: &[u8], bags: &mut Bags) -> Result<(), Error> {
    for bag in sequence_of(parse(data, Mode::Ber)?)? {
        let fields = sequence(bag, 3)?;
        let id = oid(element(&fields, 0, "Missing bagId.")?)?;
        let value = unwrap_context(element(&fields, 1, "Missing bagValue.")?)?;
        let local_key_id = local_key_id(&fields)?;
        if id == CERT_BAG {
            if let Some(certificate_der) = certificate(value)? {
                bags.certificates.push(Entry {
                    data: certificate_der,
                    local_key_id,
                });
            }
        } else if id == SHROUDED_KEY_BAG {
            bags.keys.push(Entry {
                data: value.raw().to_vec(),
                local_key_id,
            });
        }
    }
    Ok(())
}

fn select(bags: &Bags) -> Result<(usize, usize), Error> {
    if bags.certificates.is_empty() {
        return Err(Error::new(
            ErrorCode::NoCertificate,
            Operation::Decode,
            "No certificate in PKCS#12.",
        ));
    }
    if bags.keys.is_empty() {
        return Err(Error::new(
            ErrorCode::NoPrivateKey,
            Operation::Decode,
            "No private key in PKCS#12.",
        ));
    }
    let mut pairs = bags.keys.iter().enumerate().filter_map(|(key_index, key)| {
        let id = key.local_key_id.as_ref()?;
        let mut matches = bags
            .certificates
            .iter()
            .enumerate()
            .filter(|(_, certificate)| certificate.local_key_id.as_ref() == Some(id));
        let (certificate_index, _) = matches.next()?;
        matches
            .next()
            .is_none()
            .then_some((key_index, certificate_index))
    });
    if let (Some(pair), None) = (pairs.next(), pairs.next()) {
        return Ok(pair);
    }
    match (bags.keys.as_slice(), bags.certificates.as_slice()) {
        ([key], [certificate])
            if key.local_key_id.is_none()
                || certificate.local_key_id.is_none()
                || key.local_key_id == certificate.local_key_id =>
        {
            Ok((0, 0))
        }
        _ => Err(Error::corrupted(
            "PKCS#12 has no unambiguous private-key/certificate pairing.",
        )),
    }
}

fn version(node: Tlv<'_>) -> Result<(), Error> {
    if !is_primitive(node, Class::Universal, INTEGER) {
        return Err(Error::new(
            ErrorCode::InvalidFormat,
            Operation::Decode,
            "Expected a universal INTEGER PFX version.",
        ));
    }
    if integer(node)?.to_u64().ok() != Some(PFX_VERSION) {
        return Err(Error::new(
            ErrorCode::InvalidFormat,
            Operation::Decode,
            "Unsupported PFX version.",
        ));
    }
    Ok(())
}
