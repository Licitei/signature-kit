---
packages:
  "@signature-kit/browser":
    replay:
      - exit-prerelease(npm:@signature-kit/browser)
  "@signature-kit/engine":
    replay:
      - exit-prerelease(npm:@signature-kit/engine)
---

## A deadline for WebAssembly and font downloads

- Every browser WebAssembly module and font download (PDF core, signing core, codecs, parsers, compose, compose art and bundled fonts, including the signing worker's background prefetch) now has one deadline over the request, the body and the compile step: 30 seconds by default. A stalled origin no longer hangs the load until the RPC deadline.
- A load past the deadline aborts its request and fails with `phase: "fetch"` and a new timeout code: `PdfCoreError` `pdfCore.WASM_LOAD_TIMEOUT`, `ParsersError` `wasmLoadTimeout` or `ComposeError` `assetLoadTimeout`, each with `pt-BR` and `en-US` messages. Interruption still aborts the request without a timeout error. Timeouts are not cached: the next call retries.
- `@signature-kit/engine/wasm/config` exports the `WasmLoadTimeout` reference, `WasmLoadOptionsSchema` and `wasmLoadLayer({ timeoutMillis })`, which decodes a positive integer number of milliseconds into a `Duration` (an invalid value is a defect when the layer is built).
- `localWorker` from `@signature-kit/browser/worker-server` takes `wasmLoad: { timeoutMillis }` to change the deadline in your own worker.
