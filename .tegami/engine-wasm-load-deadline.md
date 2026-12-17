---
packages:
  "@signature-kit/browser":
    type: patch
  "@signature-kit/engine":
    type: patch
---

## A deadline for WebAssembly and font downloads

- Every browser WebAssembly module and font download (PDF core, signing core, codecs, parsers, compose, compose art and bundled fonts, including the signing worker's background prefetch) now has one deadline over the request, the body and the compile step: 30 seconds by default. A stalled origin no longer hangs the load until the RPC deadline.
- A load past the deadline aborts its request and fails with `phase: "fetch"` and a new timeout code: `PdfCoreError` `pdfCore.WASM_LOAD_TIMEOUT`, `ParsersError` `wasmLoadTimeout` or `ComposeError` `assetLoadTimeout`, each with `pt-BR` and `en-US` messages. Interruption still aborts the request without a timeout error. Timeouts are not cached: the next call retries.
- `@signature-kit/engine/wasm/config` exports the `WasmLoadTimeout` reference, `WasmLoadOptionsSchema` and `wasmLoadLayer({ timeoutMillis })`, which decodes a positive integer number of milliseconds into a `Duration` (an invalid value is a defect when the layer is built).
- `localWorker` from `@signature-kit/browser/worker-server` takes `wasmLoad: { timeoutMillis }` to change the deadline in your own worker.
- Through the worker, the client receives these as `LocalError` with `pdfCode: "pdfCore.WASM_LOAD_TIMEOUT"` (for example `pdfInspectFailed`), `LocalError` `pdfComposeFailed` with `composeCode: "assetLoadTimeout"`, or `ParsersError` `wasmLoadTimeout`. A call that arrives during the worker's background prefetch shares that download and its deadline. A shorter client request deadline still fails first with `workerTimeout`.

**Protocol 24.** The new codes cross the worker boundary in `LocalError.pdfCode`, `LocalError.composeCode` and `ParsersError.code`, which a protocol 23 peer cannot decode. Client and worker now announce RPC protocol 24, and a 23 peer fails the `Hello` with `protocolMismatch`. Upgrade the browser client and worker together.
