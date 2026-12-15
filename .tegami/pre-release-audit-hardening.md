---
packages:
  "@signature-kit/engine":
    replay:
      - exit-prerelease(npm:@signature-kit/engine)
  "@signature-kit/browser":
    replay:
      - exit-prerelease(npm:@signature-kit/browser)
---

## Worker-only private keys, offline validation and DNS-aware host checks

- Private keys no longer open on a browser main thread, meaning any scope with `window` and `document`. There, `Codecs.pkcs12` fails with `CryptoError` `crypto.UNAVAILABLE_CONTEXT`. `openA1RawSigner`, `openA1RawSignerFromBundle`, `readA1Certificate` and `A1Sessions.open` fail with `LocalError` `operationUnavailable`. The signing core from `signingWorkerModuleLoaderLayer` fails with `PdfCoreError` `pdfCore.UNSUPPORTED_FEATURE`. Dedicated workers, Node, Bun and Deno are not affected. To sign from a page, use the `@signature-kit/browser` workers.
- `A1Sessions.share`, `A1Sessions.adopt` and `SharedA1SessionSchema` are removed. A closed A1 session cannot be reinstalled.
- `nodeValidationLayer({ network: false })` uses the new `offlineDocumentValidationLayer`. An `EvidenceFetcher` elsewhere in the environment no longer turns on online validation, and `mode: "online"` fails with `networkUnavailable`.
- `NetworkPolicy` gains `resolveHost`. `nodeNetworkPolicyLayer(options)` from `@signature-kit/engine/node` resolves each host through the system resolver. If any resolved address is loopback, private, link-local, unspecified or unique-local, the request fails with `blockedHost`. `nodeValidationLayer` uses this policy. `networkPolicyLayer` still checks only the hostname. `evidenceFetcherHttpLayer` and `httpResourceLoaderLayer` check the policy before every request. A host that cannot be resolved fails with `transport` or `assetLoadFailed`.
- `xlsxRows` counts every row as at least one cell, so empty rows no longer get past `maxCells`.
- The browser signing core is reference counted like the other engines. An idle instance is released after 30 seconds, and an instance that traps is replaced on the next call. The module is compiled only once.
- In Node, concurrent cold loads of the same `.wasm` file compile it once.
- `VisionError` and `EvidenceFetchError` are now part of the `RuntimeError` family. `formatSignatureKitError` returns pt-BR and en-US text for their codes.
- `@signature-kit/engine/contracts/rpc` and `@signature-kit/engine/contracts/signing` are exported.
- The package build deletes retired `.wasm` files from `dist/wasm`. The published package contains exactly six WebAssembly engines.
- `releaseBatch` now invalidates the tools-worker copies of every preview and signed revision in the batch. This includes previews whose items were later confirmed.
- `registerFonts` accepts faces that share one backing buffer. Each shared buffer is copied, not transferred, so your buffer is not detached.
- A viewer subscriber that throws no longer blocks the other subscribers. `close()` still releases the viewer store and ends `changes`.
