---
packages:
  "@signature-kit/browser":
    type: patch
  "@signature-kit/engine":
    type: patch
---

## The browser client cancels superseded work, survives worker loss and stops copying whole PDFs

Interrupting `paintPage`, `paintThumbnail`, a viewer paint or a thumbnail request now cancels the render in the worker instead of letting every abandoned page finish first, and a bitmap that still arrives after the interruption is closed. A viewer opened from a `source` recovers from a worker crash or idle eviction also while it waits for a password, and concurrent operations share one reopened document instead of leaking one each. A newer paint, search or validation waits for the older one to stop before it starts, so an older page can no longer be published over a newer one. Concurrent `createThumbnailCache` requests for one source open it once. A mount superseded by a newer `mountPage` clears its canvas immediately, and a page mounted while its caller stays open no longer holds the superseded one. Closing the scope of a `mountPage` call that is still running leaves nothing mounted. Leaving a thumbnail request returns at once, and the other borrowers of the same thumbnail keep it.

The client reports `worker.crashed` before `worker.disposed` for a worker it kills after a deadline, no longer respawns an evicted or crashed worker only to release a document or preparation that died with it, and releases an abandoned preparation even when a dead worker generation had prepared the same id. Idle eviction also waits for the cleanup of an abandoned call.

In the default two-worker setup, a stamp on a document held by the signing worker is composed from its signature fields alone, and `exportZip` runs in the worker that owns most of the documents. Neither copies the PDFs through the page any more. The `PdfResolveStamp` request gained an optional `fields` property for this.

Display lists that declare more gradient stops or dash entries than their bytes hold fail with `pdfCore.PAINT_FAILED` instead of allocating for the declared count. JPEG soft masks use the size of the decoded JPEG, and an image decode in flight completes when its cache closes.
