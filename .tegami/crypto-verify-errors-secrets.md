---
packages:
  "@signature-kit/engine":
    replay:
      - exit-prerelease(npm:@signature-kit/engine)
  "@signature-kit/browser":
    replay:
      - exit-prerelease(npm:@signature-kit/browser)
---

## Signature verification errors and secret cleanup

- `verifySignatureCheck` (`@signature-kit/engine/wasm/codecs`) now returns `Effect<boolean, CryptoError>`. `false` only means the signature does not match its data. A public key that cannot be imported or used fails with the `CryptoError` from `effect/crypto`, and an unsupported curve or hash fails with an `Unsupported` reason.
- CMS verification fails with `cms.VERIFY_ERROR` when a key cannot be used and with `cms.UNSUPPORTED_ALGORITHM` for an unsupported signature or message digest algorithm (such as SHA-224), instead of reporting `signatureMismatch` or `digestMismatch`.
- PDF verification reports `integrity: "unsupported"` for unsupported CMS algorithms and fails with `LocalError` `pdfReadFailed` carrying `cmsCode` or `pdfCode` when a signature or timestamp cannot be verified for technical reasons, instead of reporting it as invalid.
- RFC 3161 timestamp checks fail with `cms.VERIFY_ERROR` or `cms.UNSUPPORTED_ALGORITHM` when the TSA key cannot be used and no other token verifies, instead of `invalidToken`. OCSP and CRL evidence reports the new `unverifiableSignature` revocation reason.
- The ECDSA self-check of detached CMS signatures reports codec load failures as `PdfCoreError` instead of returning `false`.
- PDF decryption passwords, PKCS#12 requests and decoded private keys are wiped on failure and interruption paths. The browser worker wipes the PFX it receives for `A1Open` and `A1Read`. Opening a PKCS#12 file can be interrupted while the codecs module loads.
