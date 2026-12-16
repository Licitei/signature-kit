---
packages:
  "@signature-kit/engine":
    replay:
      - exit-prerelease(npm:@signature-kit/engine)
---

## Codecs WebAssembly host fails malformed results and traps with typed errors

The codecs engine now reports a trap, an out-of-bounds result header and any malformed result payload (truncated, trailing bytes, unknown discriminants, invalid flags, out-of-range integers or unknown failure codes) as a `PdfCoreError` with the new code `pdfCore.INVALID_RESULT`, instead of a defect or a silent fallback. A trapped instance is never re-entered to free memory; it is discarded and the next call runs on a fresh instance. Codecs calls hold the shared instance exclusively from borrow to invalidation, so a late failure on a discarded instance can no longer evict its replacement. Codec reports (`CodecCertificate`, `SignerReport`, `SignedDataReport`, `OcspReport`, `CrlReport` and the rest) are derived from exported Schemas, and the codecs module rejects exports with the wrong arity at load time.
