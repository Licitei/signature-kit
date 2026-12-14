---
packages:
  "@signature-kit/engine":
    replay:
      - exit-prerelease(npm:@signature-kit/engine)
  "@signature-kit/browser":
    replay:
      - exit-prerelease(npm:@signature-kit/browser)
---

## Node PDF signing, certificate serial numbers and target-size optimization in Promise APIs

- `@signature-kit/engine/node` (`@signature-kit/engine/wasm/node`) now exports `signPdfNode` and `nodePdfSigningLayer` (`createPdfSignerClient` in `@signature-kit/engine/promise`) for complete PAdES PDF signing with configurable stamps and zero-PII events in plain Node/Bun apps without `effect`.
- `A1SigningProfile` now includes `serialNumber` directly on `parseA1Node().profile` and `readA1Certificate().profile`.
- `@signature-kit/browser/promise` `PdfDocument` now exposes `optimizeToTarget(targetMaxBytes, options)` backed by the worker's `optimizePdfToTarget` RPC.
