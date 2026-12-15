---
packages:
  "@signature-kit/browser":
    type: patch
---

## Canvas cleanup on failure and retryable worker telemetry

`renderDisplayListImage` and masked image decoding from `@signature-kit/browser/canvas` now zero every page and mask canvas they allocate when the work fails or is interrupted, so a failed render or mask build no longer keeps its backing store until garbage collection. A successfully built masked image is still released by its paint scope or image cache. The display-list image cache keeps its options, stats, oversize bypass and eviction behavior, and also records `signatureKit.canvas.imageCache.lookups` (by `result`: `hit` or `miss`) and `signatureKit.canvas.imageCache.evictions` counters, which carry no document data. In the worker, an observability configuration whose exporters fail to build no longer disables telemetry for the life of the worker: the failed attempt releases what it acquired, a later configuration can install, and concurrent installs wait for the first and build once.
