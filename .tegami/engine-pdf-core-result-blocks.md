---
packages:
  "@signature-kit/engine":
    replay:
      - exit-prerelease(npm:@signature-kit/engine)
  "@signature-kit/browser":
    replay:
      - exit-prerelease(npm:@signature-kit/browser)
---

## PDF core result blocks: bounded decoding, `pdfCore.INVALID_RESULT`, `pdfCore.MEMORY_EXHAUSTED` and borrow release

The PDF core bindings no longer keep a view of WebAssembly memory across an Effect suspension. Result blocks carry only their pointer and length, and every decoder reads them in one synchronous step through a block-bounded reader, so another operation on the same instance that grows memory can no longer detach a view mid-decode. Resident signing digests build their WebCrypto input inside the call, and SHA-2 checkpoints are read from memory after the guest call returns.

Malformed results (truncated or out-of-block records, offsets that do not fit the block, unknown statuses, unsupported result formats, invalid split bundles, lazy plans and retries, statistics above 2^53 and zero-dimension PNG sizes) now fail with `pdfCore.INVALID_RESULT` instead of `pdfCore.WASM_LOAD_FAILED`, a `RangeError` or a defect. `pdfCore.WASM_LOAD_FAILED` keeps meaning that the module did not load or lacks a required export. `optimize` decodes its statistics with `PdfCoreOptimizeResultSchema`.

A failed scoped open (`openLazy`, `openSigningDocument`) now releases its instance borrow at once instead of pinning it to the caller's scope, so the idle instance can be reclaimed, and a signing handle of `0` is never closed.

Running out of WebAssembly memory, result buffers, signing buffers, document slots or lazy document handles now fails with the new `pdfCore.MEMORY_EXHAUSTED` code (PDF core status 16) instead of `pdfCore.LIMIT_EXCEEDED`, and the parsers report the same condition as `memoryExhausted`. `pdfCore.LIMIT_EXCEEDED` now means only that the document exceeds a processing limit, so `PdfEngine` caches it with the other document faults again, while `pdfCore.MEMORY_EXHAUSTED` is retried on the next call. The PDF core instances share the `WasmHost` trap guard with the codecs module.

A lazy document that closes while a read is in flight no longer lets that read enter the PDF core: the closed check and the guest call (range feed, trim, plan, run and full-file fallback) now happen in one synchronous step. Result decoders also reject unknown signature failure codes and flags, text blocks without their offset table, inspect sections outside the block, overlapping render blobs and table page ranges above the page limit with `pdfCore.INVALID_RESULT`.
