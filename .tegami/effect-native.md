---
packages:
  "@signature-kit/engine":
    replay:
      - exit-prerelease(npm:@signature-kit/engine)
  "@signature-kit/browser":
    replay:
      - exit-prerelease(npm:@signature-kit/browser)
---

## Effect crypto services and named worker options

Engine layers hash, sign and generate identifiers through Effect's `Digest`, `SecureRandom` and `Signature` services. `localRuntimeLayer`, `pdfEngineLayer`, `pdfSignaturesLayer`, `batchesLayer` and `pdfVerificationLayer` list them as requirements; provide `webCryptoLayer` from `@signature-kit/engine/engine` next to them. `requestTimestampForImprint` requires `Digest` and `SecureRandom`.

`localWorker` and `signingWorker` take one options object: `localWorker({ tracing: true, signingWorkers: 2, createSigningHelper })`. Their entry points are `@signature-kit/browser/worker-server` and `@signature-kit/browser/signing-worker-server`.

The Canvas 2D painter (`paintDisplayList`, `prepareDisplayListImages`, `renderDisplayListImage`, `displayListImageBlobs`) moved to `@signature-kit/browser/canvas`. `displayListViewport` is in `@signature-kit/engine/wasm/display-list`.

Errors that wrap an ASN.1 decode failure carry its code in `asn1Code` instead of copying its message. Hash algorithm names are lowercase (`"sha256"`, `"sha384"`, `"sha512"`) in `a1Hash` options and revision digests.
