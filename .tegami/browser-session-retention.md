---
packages:
  "@signature-kit/browser":
    replay:
      - exit-prerelease(npm:@signature-kit/browser)
---

## Idle eviction keeps signing outputs and appended revisions open

With `idleTimeoutMs`, the tools worker now stays alive while revisions returned by `addPdfSignatureFields`, `addPdfValidationData` (when it appends), `addPdfDocumentTimestamp`, `preparePdf` (`previewRevision`) and `confirmPdf` (`signedRevision`) are open, and also for documents opened inside `withA1`. Each of them is released with `releaseDocument`, as for documents opened, composed or merged through the client. A repeated `confirmPdf` returns the same receipt without pinning the worker again, and `releasePdf` forgets the preparation.

`Lifecycle` is now read-only: the service exposes only `changes` and `subscribe`. Lifecycle events are published by the client through an internal service provided by `lifecycleLayer`, so applications can no longer publish `worker.*` events. `LifecycleService` is exported from `@signature-kit/browser/client`.
