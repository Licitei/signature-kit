---
packages:
  "@signature-kit/engine":
    type: patch
---

## Explicit validation dependencies and technical-fault classification

- `documentValidationLayer` requires an `EvidenceFetcher` in its environment. It no longer falls back to offline validation when the fetcher is missing. Provide `offlineDocumentValidationLayer` for offline-only validation.
- `evidenceFetcherHttpLayer` and `httpResourceLoaderLayer` require an explicit `NetworkPolicy`. Provide `defaultNetworkPolicyLayer` (checks hostnames only), `networkPolicyLayer(options)` or, in Node, `nodeNetworkPolicyLayer(options)`, which also checks every resolved address. `collectValidationData` reads the same `NetworkPolicy`. `nodeValidationLayer` and the browser worker already provide one.
- Document validation reports `unreadableDocument` or `encryptedDocument` only for document faults (invalid, encrypted, damaged, incomplete or over-limit PDFs). A PDF core or codecs WebAssembly module that fails to load, a closed document and a closed runtime now fail the validation with `LocalError`, so a valid PDF is never reported as unreadable because of an infrastructure fault.
- The trust-anchor index used to detect `forgedTrustAnchor` is cached only after it builds successfully. A codecs load failure fails the validation with `LocalError` code `operationUnavailable` and the next validation retries it. A trust anchor whose certificate cannot be decoded is a defect instead of being skipped.
- Validation reads certificates, CMS bodies and RFC 3161 tokens without discarding technical faults: a malformed certificate, CMS or token still counts as missing or invalid evidence, but a codecs load failure fails the validation with `LocalError` instead of being reported as an invalid timestamp or an unknown certificate.
- `ByteSource` (font faces and `loadImage`) accepts `Effect.Effect<Uint8Array, ComposeError>` instead of `() => Promise<Uint8Array>`.
