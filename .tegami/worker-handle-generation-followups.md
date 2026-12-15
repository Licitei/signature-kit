---
packages:
  "@signature-kit/browser":
    replay:
      - exit-prerelease(npm:@signature-kit/browser)
---

## Keep returned revisions open and reject stale handles locally

Revisions returned by `optimizePdf`, `optimizePdfToTarget`, `transformPdf`, `splitPdf`, `redactPdf` and `sanitizePdf` now keep an idle tools worker alive until they are released, like documents from `openDocument`. Calls that take a handle (inspect, read, render, find text, export, merge, compare, verify, validate and the PDF tools) now fail with `staleHandle` on the client, without sending the request, when the handle belongs to a worker that has since been replaced.
