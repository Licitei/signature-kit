---
packages:
  "@signature-kit/engine":
    type: patch
---

## Stricter certificate, CMS, revocation and PKCS#12 checks

These changes make some evidence that used to pass fail, and the other way round. Each follows an RFC clause.

- **Revocation**: serial numbers and issuer names compare by value, so a CRL or OCSP response with a padded serial no longer reports a revoked certificate as good. OCSP responses and CRLs without `nextUpdate` count for seven days after `thisUpdate`; before, they never expired.
- **Chain**: a decoy intermediate, or an authority certificate with the same name and another key, no longer hides the valid path. `path` in `SignedDataReport` gains `alternatives`, and `verifiedPath` from `@signature-kit/engine/wasm/codecs` returns the first path whose signatures hold.
- **Signer certificates**: a certificate whose extended key usage lists no signing purpose, such as `serverAuth` alone, no longer builds a document signing path. ICP-Brasil certificates with `clientAuth` and `emailProtection`, and certificates without the extension, keep verifying. Critical extensions that the engine cannot process are rejected.
- **CMS**: signed attributes must be DER with sorted sets, the signature must use the message digest algorithm, `ESSCertIDv2.issuerSerial` must name the signer when present, and repeated or malformed signature policy attributes are a `cms.DECODE_ERROR`.
- **CMS signer**: certificates are embedded byte for byte and only once, and a timestamp token in BER can be attached. Certificates that are not DER are rejected instead of being re-encoded.
- **Timestamp requests** always carry a minimal nonce. About one request in 65,536 used to be invalid DER.
- **PKCS#12**: files with trailing, repeated or mistyped fields are `crypto.CORRUPTED_FILE`. Key derivation is limited to 1,000,000 iterations per key and 6,000,000 hash compressions per file, before any work starts. Passwords and derived keys no longer stay in the WASM memory after the file is opened.
- **Certificate details**: a certificate with conflicting CPF or CNPJ entries is rejected instead of showing the last one.
