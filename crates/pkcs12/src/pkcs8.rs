use signature_kit_der::{Class, Mode, integer, oid, parse};

use crate::error::Error;
use crate::node::{check_octet_string, children, element, is, is_constructed, is_primitive};

const INTEGER: u32 = 2;
const OCTET_STRING: u32 = 4;
const OID: u32 = 6;
const SEQUENCE: u32 = 16;

pub(crate) fn validate(pkcs8: &[u8]) -> Result<(), Error> {
    let root = parse(pkcs8, Mode::Ber).map_err(|error| Error {
        asn1: Some(error.code),
        ..Error::corrupted("Invalid decrypted PKCS#8.")
    })?;
    if !is_constructed(root, Class::Universal, SEQUENCE) {
        return Err(Error::corrupted(
            "Decrypted private key is not a PKCS#8 SEQUENCE.",
        ));
    }
    let fields = children(root)?;
    if !(3..=4).contains(&fields.len()) {
        return Err(Error::corrupted(
            "Decrypted private key has an invalid PKCS#8 field count.",
        ));
    }
    let version = element(&fields, 0, "Missing PKCS#8 version.")?;
    if !is_primitive(version, Class::Universal, INTEGER) || version.content().is_empty() {
        return Err(Error::corrupted(
            "Decrypted private key has an invalid PKCS#8 version.",
        ));
    }
    if integer(version)?.to_u64().ok() != Some(0) {
        return Err(Error::corrupted("Unsupported decrypted PKCS#8 version."));
    }
    let algorithm = element(&fields, 1, "Missing PKCS#8 AlgorithmIdentifier.")?;
    if !is_constructed(algorithm, Class::Universal, SEQUENCE) {
        return Err(Error::corrupted(
            "Decrypted private key has an invalid AlgorithmIdentifier.",
        ));
    }
    let algorithm_fields = children(algorithm)?;
    if !(1..=2).contains(&algorithm_fields.len()) {
        return Err(Error::corrupted(
            "Decrypted private key has an invalid AlgorithmIdentifier field count.",
        ));
    }
    let algorithm_oid = element(&algorithm_fields, 0, "Missing PKCS#8 algorithm OID.")?;
    if !is_primitive(algorithm_oid, Class::Universal, OID) {
        return Err(Error::corrupted(
            "Decrypted private key has an invalid PKCS#8 algorithm OID.",
        ));
    }
    let _algorithm = oid(algorithm_oid)?;
    let private_key = element(&fields, 2, "Missing PKCS#8 private key.")?;
    if !is(private_key, Class::Universal, OCTET_STRING) {
        return Err(Error::corrupted(
            "Decrypted private key has an invalid PKCS#8 private key field.",
        ));
    }
    check_octet_string(private_key)?;
    if let Some(&attributes) = fields.get(3)
        && !is_constructed(attributes, Class::Context, 0)
    {
        return Err(Error::corrupted(
            "Decrypted private key has invalid PKCS#8 attributes.",
        ));
    }
    Ok(())
}
