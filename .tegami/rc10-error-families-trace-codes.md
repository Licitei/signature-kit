---
packages:
  "@signature-kit/engine":
    replay:
      - exit-prerelease(npm:@signature-kit/engine)
---

## Error families match the engine's real error classes

`SignatureKitErrorSchema` no longer accepts the structural `PdfError`, `SigningError`, `ParserError` and `RuntimeError` tags, which no engine error carries. It now accepts `CryptoError`, `RevocationError` and `NetworkPolicyError`, and `formatSignatureKitError` localizes them in pt-BR and en-US. `@signature-kit/engine/errors` re-exports the three classes. The crypto, revocation and network-policy configs export `cryptoErrorMessages`, `revocationErrorMessages` and `networkPolicyErrorMessages`.

## Event and span error codes cover evidence, network, revocation and vision failures

`EventErrorCode` now includes the `EvidenceFetchError`, `NetworkPolicyError`, `RevocationError` and `VisionError` codes, so product events and sanitized spans report them instead of `unexpected`. A sanitized span names its exception after the error tag only when the tag and code belong to the same engine error class.
