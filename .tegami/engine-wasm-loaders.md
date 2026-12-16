---
packages:
  "@signature-kit/engine":
    replay:
      - exit-prerelease(npm:@signature-kit/engine)
---

## WebAssembly and font loaders on `effect/http`

Browser WebAssembly modules (PDF core, signing core, codecs, parsers and compose) and bundled fonts are now fetched through the `effect/http` fetch client. The request, the response body and the compilation share one scope: an interrupted load aborts the request at once, and a failed response has its body cancelled before the error is returned. A non-OK response keeps its HTTP status on `PdfCoreError.status` and `ComposeError.status`, including bundled font loads from `fontLibraryBrowserLayer`, which used to drop it. These requests carry no trace propagation headers, so modules and fonts served from another origin do not need a CORS preflight. `PdfCoreError` and `ComposeError` load failures now carry a typed `phase` (`fetch`, `read` or `compile`), so a dropped connection, a missing file and an invalid module can be told apart. `codecsPrefetchBrowserLayer` now warms the codecs module directly instead of caching it twice.

The per-layer module caches are removed. Each loader is cached once by the service that owns it: successful loads are kept and failed loads are retried on the next call. `withWasmInstance` now discards the instance after any defect, not only a WebAssembly trap, so a `RangeError` from a bad result header no longer leaves a broken instance in use.
