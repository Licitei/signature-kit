pub(crate) const CONTENT_TYPE: [u8; 9] = [0x2a, 0x86, 0x48, 0x86, 0xf7, 0x0d, 0x01, 0x09, 0x03];
pub(crate) const DATA: [u8; 9] = [0x2a, 0x86, 0x48, 0x86, 0xf7, 0x0d, 0x01, 0x07, 0x01];
pub(crate) const ECDSA_SHA256: [u8; 8] = [0x2a, 0x86, 0x48, 0xce, 0x3d, 0x04, 0x03, 0x02];
pub(crate) const ECDSA_SHA384: [u8; 8] = [0x2a, 0x86, 0x48, 0xce, 0x3d, 0x04, 0x03, 0x03];
pub(crate) const MESSAGE_DIGEST: [u8; 9] = [0x2a, 0x86, 0x48, 0x86, 0xf7, 0x0d, 0x01, 0x09, 0x04];
pub(crate) const OCSP_BASIC: [u8; 9] = [0x2b, 0x06, 0x01, 0x05, 0x05, 0x07, 0x30, 0x01, 0x01];
pub(crate) const REVOCATION_ARCHIVAL: [u8; 9] =
    [0x2a, 0x86, 0x48, 0x86, 0xf7, 0x2f, 0x01, 0x01, 0x08];
pub(crate) const RSA_ENCRYPTION: [u8; 9] = [0x2a, 0x86, 0x48, 0x86, 0xf7, 0x0d, 0x01, 0x01, 0x01];
pub(crate) const SHA1: [u8; 5] = [0x2b, 0x0e, 0x03, 0x02, 0x1a];
pub(crate) const SHA256: [u8; 9] = [0x60, 0x86, 0x48, 0x01, 0x65, 0x03, 0x04, 0x02, 0x01];
pub(crate) const SHA384: [u8; 9] = [0x60, 0x86, 0x48, 0x01, 0x65, 0x03, 0x04, 0x02, 0x02];
pub(crate) const SHA512: [u8; 9] = [0x60, 0x86, 0x48, 0x01, 0x65, 0x03, 0x04, 0x02, 0x03];
pub(crate) const SIGNATURE_POLICY: [u8; 11] = [
    0x2a, 0x86, 0x48, 0x86, 0xf7, 0x0d, 0x01, 0x09, 0x10, 0x02, 0x0f,
];
pub(crate) const SIGNED_DATA: [u8; 9] = [0x2a, 0x86, 0x48, 0x86, 0xf7, 0x0d, 0x01, 0x07, 0x02];
pub(crate) const SIGNING_CERTIFICATE: [u8; 11] = [
    0x2a, 0x86, 0x48, 0x86, 0xf7, 0x0d, 0x01, 0x09, 0x10, 0x02, 0x0c,
];
pub(crate) const SIGNING_CERTIFICATE_V2: [u8; 11] = [
    0x2a, 0x86, 0x48, 0x86, 0xf7, 0x0d, 0x01, 0x09, 0x10, 0x02, 0x2f,
];
pub(crate) const SIGNING_TIME: [u8; 9] = [0x2a, 0x86, 0x48, 0x86, 0xf7, 0x0d, 0x01, 0x09, 0x05];
pub(crate) const SPURI: [u8; 11] = [
    0x2a, 0x86, 0x48, 0x86, 0xf7, 0x0d, 0x01, 0x09, 0x10, 0x05, 0x01,
];
pub(crate) const TIMESTAMP_TOKEN: [u8; 11] = [
    0x2a, 0x86, 0x48, 0x86, 0xf7, 0x0d, 0x01, 0x09, 0x10, 0x02, 0x0e,
];
pub(crate) const TST_INFO: [u8; 11] = [
    0x2a, 0x86, 0x48, 0x86, 0xf7, 0x0d, 0x01, 0x09, 0x10, 0x01, 0x04,
];

#[cfg(test)]
mod tests {
    use signature_kit_der::Oid;

    use super::{
        CONTENT_TYPE, DATA, ECDSA_SHA256, ECDSA_SHA384, MESSAGE_DIGEST, OCSP_BASIC,
        REVOCATION_ARCHIVAL, RSA_ENCRYPTION, SHA1, SHA256, SHA384, SHA512, SIGNATURE_POLICY,
        SIGNED_DATA, SIGNING_CERTIFICATE, SIGNING_CERTIFICATE_V2, SIGNING_TIME, SPURI,
        TIMESTAMP_TOKEN, TST_INFO,
    };

    #[test]
    fn encodings_match_the_typescript_dotted_oids() {
        let table: [(&[u8], &str); 20] = [
            (&CONTENT_TYPE, "1.2.840.113549.1.9.3"),
            (&DATA, "1.2.840.113549.1.7.1"),
            (&ECDSA_SHA256, "1.2.840.10045.4.3.2"),
            (&ECDSA_SHA384, "1.2.840.10045.4.3.3"),
            (&MESSAGE_DIGEST, "1.2.840.113549.1.9.4"),
            (&OCSP_BASIC, "1.3.6.1.5.5.7.48.1.1"),
            (&REVOCATION_ARCHIVAL, "1.2.840.113583.1.1.8"),
            (&RSA_ENCRYPTION, "1.2.840.113549.1.1.1"),
            (&SHA1, "1.3.14.3.2.26"),
            (&SHA256, "2.16.840.1.101.3.4.2.1"),
            (&SHA384, "2.16.840.1.101.3.4.2.2"),
            (&SHA512, "2.16.840.1.101.3.4.2.3"),
            (&SIGNATURE_POLICY, "1.2.840.113549.1.9.16.2.15"),
            (&SIGNED_DATA, "1.2.840.113549.1.7.2"),
            (&SIGNING_CERTIFICATE, "1.2.840.113549.1.9.16.2.12"),
            (&SIGNING_CERTIFICATE_V2, "1.2.840.113549.1.9.16.2.47"),
            (&SIGNING_TIME, "1.2.840.113549.1.9.5"),
            (&SPURI, "1.2.840.113549.1.9.16.5.1"),
            (&TIMESTAMP_TOKEN, "1.2.840.113549.1.9.16.2.14"),
            (&TST_INFO, "1.2.840.113549.1.9.16.1.4"),
        ];
        for (encoded, dotted) in table {
            assert_eq!(Oid::new(encoded).unwrap().to_string(), dotted);
        }
    }
}
