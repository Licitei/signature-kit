---
packages:
  "@signature-kit/engine":
    replay:
      - exit-prerelease(npm:@signature-kit/engine)
---

## External signers, detached CMS and ICP-Brasil PDF profiles

- Sign arbitrary bytes with an A1 or external RSA or ECDSA signer through `@signature-kit/engine/cades`. Verify detached signatures, chains and RFC 3161 timestamps.
- Use the same signer for PDF preparation and confirmation. Build timestamped, long-term and archival revisions through `@signature-kit/engine/icp-brasil`.
- Validation reports distinguish observed structure from verified evidence. Inconclusive OCSP responses allow CRL fallback. Incomplete TSA evidence and indeterminate reports no longer receive a legal classification.
