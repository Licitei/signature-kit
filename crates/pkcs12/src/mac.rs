use signature_kit_crypto::hash::Hash;
use signature_kit_crypto::hmac::hmac;
use signature_kit_crypto::kdf::{Pkcs12Purpose, pkcs12_kdf};
use signature_kit_crypto::secret::constant_time_eq;
use signature_kit_der::{Tlv, oid};

use crate::error::{Error, ErrorCode, Operation, WRONG_PASSWORD};
use crate::node::{digest_parameters, element, iterations, octet_string, sequence};
use crate::pbe::Credentials;
use crate::types::MacMetadata;

pub(crate) fn verify(
    mac: Tlv<'_>,
    data: &[u8],
    credentials: &mut Credentials<'_>,
) -> Result<MacMetadata, Error> {
    let fields = sequence(mac, 3)?;
    let digest_info = sequence(element(&fields, 0, "Missing MAC DigestInfo.")?, 2)?;
    let algorithm = sequence(
        element(&digest_info, 0, "Missing MAC AlgorithmIdentifier.")?,
        2,
    )?;
    let algorithm_oid = oid(element(&algorithm, 0, "Missing MAC algorithm OID.")?)?;
    let expected = octet_string(element(&digest_info, 1, "Missing MAC digest.")?)?;
    let salt = octet_string(element(&fields, 1, "Missing MAC salt.")?)?;
    let hash = Hash::from_oid(algorithm_oid.as_bytes())
        .ok_or(Error::unsupported("Unsupported PKCS#12 MAC hash."))?;
    digest_parameters(&algorithm)?;
    let count = match fields.get(2) {
        Some(&node) => iterations(node, "Unreasonable MAC iteration count.")?,
        None => 1,
    };
    let key = pkcs12_kdf(
        hash,
        credentials.bmp.expose(),
        &salt,
        count,
        Pkcs12Purpose::Mac,
        hash.output_len(),
        &mut credentials.budget,
    )
    .map_err(Error::from_crypto)?;
    let computed = hmac(hash, key.expose(), data);
    if !constant_time_eq(computed.as_bytes(), &expected) {
        return Err(Error::new(
            ErrorCode::WrongPassword,
            Operation::Mac,
            WRONG_PASSWORD,
        ));
    }
    Ok(MacMetadata {
        algorithm: hash,
        iterations: count,
    })
}
