---
packages:
  "@signature-kit/engine":
    replay:
      - exit-prerelease(npm:@signature-kit/engine)
  "@signature-kit/browser":
    replay:
      - exit-prerelease(npm:@signature-kit/browser)
---

## Explicit validation dependencies and technical-fault classification

### Breaking changes

- `documentValidationLayer` requires an `EvidenceFetcher` in its environment and no longer falls back to offline validation when it is missing. Use `offlineDocumentValidationLayer` for offline-only validation.
- `evidenceFetcherHttpLayer`, `httpResourceLoaderLayer` and `collectValidationData` require an explicit `NetworkPolicy`. Provide the new `defaultNetworkPolicyLayer` (checks hostnames and literal IPs, no DNS resolution), `networkPolicyLayer(options)` or, in Node, `nodeNetworkPolicyLayer(options)`, which also checks and pins every resolved address. `nodeValidationLayer` and the browser worker provide one.
- `ByteSource` (font faces and `loadImage`) accepts `Effect.Effect<Uint8Array, ComposeError>` instead of `() => Promise<Uint8Array>`.
- A custom trust anchor whose certificate cannot be decoded fails validation with `ValidationError` code `invalidTrustAnchor` instead of being skipped.

### Fixes

- Document validation reports `unreadableDocument` or `encryptedDocument` only for document faults (invalid, encrypted, damaged, incomplete or over-limit PDFs). A PDF core or codecs WebAssembly module that fails to load or does not export a required signing operation, a closed document and a closed runtime fail validation with `LocalError` and keep the `pdfCode`. A missing signing export now reports `pdfCore.WASM_LOAD_FAILED` instead of `pdfCore.UNSUPPORTED_FEATURE`.
- Signature contents, revision changes, DSS data, certificates, CMS bodies and RFC 3161 tokens that are malformed still count as missing or invalid evidence, but a backend failure while reading them fails validation instead of marking signatures as broken or timestamps as invalid.
- The trust-anchor index used to detect `forgedTrustAnchor` is cached only after it builds successfully. A codecs load failure fails validation with `LocalError` code `operationUnavailable`, and the next validation retries.
- The browser worker provides `defaultNetworkPolicyLayer` to online validation explicitly.
