---
packages:
  "@signature-kit/browser":
    replay:
      - exit-prerelease(npm:@signature-kit/browser)
---

## Idle eviction keeps signing outputs and appended revisions open

With `idleTimeoutMs`, the tools worker now stays alive while revisions returned by `addPdfSignatureFields`, `addPdfValidationData` (when it appends), `addPdfDocumentTimestamp`, `preparePdf` (`previewRevision`) and `confirmPdf` (`signedRevision`) are open, and also for documents opened inside `withA1`. Each of them is released with `releaseDocument`, as for documents opened, composed or merged through the client. A repeated or concurrent `confirmPdf` returns the same receipt and pins the worker once per signed revision. Receipts are tracked per worker, so a preparation id that repeats on a replacement worker pins that worker's new signed revision. A call cancelled before its worker starts no longer creates a worker, and a standalone `paintPage`, `renderThumbnail` or `paintThumbnail` whose caller is interrupted is cancelled when the client closes.

`Lifecycle` is now read-only: the service exposes only `changes` and `subscribe`. Lifecycle events are published by the client through an internal service provided by `lifecycleLayer`, so applications can no longer publish `worker.*` events. `LifecycleService` is exported from `@signature-kit/browser/client`.
