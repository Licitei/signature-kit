---
packages:
  "@signature-kit/engine":
    type: patch
---

## Signature verification errors and secret cleanup

- A public key that cannot be imported or used, or an unsupported curve or hash, no longer reads as an invalid signature. CMS verification fails with `cms.VERIFY_ERROR` or `cms.UNSUPPORTED_ALGORITHM`, RFC 3161 tokens fail with `cms.TIMESTAMP_ERROR`, and OCSP or CRL evidence reports the new `unverifiableSignature` revocation reason. A signature that does not match its data is still reported as a mismatch.
- The ECDSA self-check of detached CMS signatures reports codec load failures as `PdfCoreError` instead of returning `false`.
- PDF decryption passwords, PKCS#12 requests and decoded private keys are wiped on failure and interruption paths, not only after a successful call.
