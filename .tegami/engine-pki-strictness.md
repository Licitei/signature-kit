---
packages:
  "@signature-kit/engine":
    type: patch
---

## Stricter certificate, CMS, revocation and PKCS#12 checks

These changes make some evidence that used to pass fail, and the other way round.

Required by the RFCs:

- **Revocation**: serial numbers and issuer names compare by value, so a CRL or OCSP response with a padded serial no longer reports a revoked certificate as good.
- **Names**: distinguished names match without regard to case, spacing or string type, for ASCII and Latin-1 letters. `AC São Paulo` and `AC SÃO PAULO` are the same authority. Other scripts still need the same case. `TeletexString` names with accents are read as Latin-1.
- **Chain**: a decoy intermediate, or an authority certificate with the same name and another key, no longer hides the valid path. Critical extensions that the engine cannot process are rejected.
- **Key identifiers** only order the search for an issuer. An issuer with another key identifier is tried last instead of being skipped.
- **CMS**: signed attributes must be DER with sorted sets, the signature must use the message digest algorithm, `ESSCertIDv2.issuerSerial` must name the signer when present, and repeated or malformed signature policy attributes are a `cms.DECODE_ERROR`.
- **CMS signer**: certificates are embedded byte for byte and only once, and a timestamp token in BER can be attached. Certificates that are not DER are rejected instead of being re-encoded.
- **Timestamp requests** always carry a minimal nonce. About one request in 65,536 used to be invalid DER.
- **PKCS#12**: files with trailing, repeated or mistyped fields are `crypto.CORRUPTED_FILE`.

Our policy, where the RFCs leave the choice to the verifier:

- **Evidence age**: OCSP responses and CRLs without `nextUpdate` count for seven days after `thisUpdate`; before, they never expired.
- **Signer certificates**: a certificate whose extended key usage lists no signing purpose, such as `serverAuth` alone, no longer builds a document signing path. Certificates with `clientAuth` or `emailProtection`, as ICP-Brasil issues, and certificates without the extension keep verifying.
- **Path search**: the search is bounded to 32 paths and 4,096 visited certificates. When it stops there and no path verified, the signature is `indeterminate` with the new reason `chainSearchLimitReached`, never `forgedTrustAnchor`. For the chain of a signature timestamp, the new warning is `timestampChainSearchLimitReached`.
- **Forged trust anchors**: `forgedTrustAnchor` is reported only when the signature by the trusted key was tested and failed in every path. A chain that only shares a name with a trusted authority is `chainUntrusted`.
- **Signer selection**: when several embedded certificates match the issuer and serial number of a CMS signer that has no `ESSCertID`, the one that verifies the signature is used.
- **PKCS#12 key derivation**: 1,000,000 iterations per key and 6,000,000 hash compressions per file, charged before each derivation runs. A file over the limit is the new `crypto.LIMIT_EXCEEDED`, or `pkcs12LimitExceeded` when opening an A1 certificate, not a corrupted file.
- **Certificate details**: a certificate with conflicting CPF or CNPJ entries is rejected instead of showing the last one, and so is a certificate without a readable signature algorithm or public key.
- **Unsupported keys**: a signature by a key the engine or the runtime cannot use is `cms.UNSUPPORTED_ALGORITHM` instead of a signature mismatch.

Passwords and derived keys no longer stay in the WASM memory after a PKCS#12 file is opened.

### If you build these values yourself

- A valid `path` in `SignedDataReport` has two new required fields, `alternatives` and `complete`. Code that constructs reports, such as a test double for `Codecs`, must set both.
- `SignerReport` has the new required field `matchingCertificates`, and `profile` in a `CodecCertificate` is always present.
- `verifyPath` from `@signature-kit/engine/wasm/codecs` returns the first path whose signatures hold, or why there is none. The new reasons are `searchLimitReached`, `anchorSignatureInvalid` and `pathSignatureInvalid`.
- `timestampEvidence.reason` can be `chainSearchLimitReached`. Exhaustive matches on it, on validation codes or on `LocalErrorCode` need the new cases.
- The worker protocol is version 25. Update `@signature-kit/engine` and `@signature-kit/browser` together.
