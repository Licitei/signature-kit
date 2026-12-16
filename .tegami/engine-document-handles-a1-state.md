---
packages:
  "@signature-kit/engine":
    replay:
      - exit-prerelease(npm:@signature-kit/engine)
---

## Document handles recover from transient failures and A1 profiles are isolated

A document handle no longer remembers a transient failure forever. A failed Blob read, signing-module load, inspection, field read, text search, document digest or hash checkpoint is retried on the next request through the same handle, while a structurally broken PDF (`invalidPdf`, `encryptedPdf`, `unsupportedFeature`, `damagedXref`, `incompleteRevision`) stays cached and is not reparsed. `limitExceeded` is retried, because the PDF core also reports exhausted WebAssembly memory or document slots with that code. Concurrent `PdfEngine.inspect` calls on one handle share a single inspection attempt instead of running one after another under the engine lock. A failed signing-session attempt releases what it acquired before the next attempt.

PDF verification and comparison now read the revision bytes from the lease they hold, so releasing a document while a verification is running no longer fails it with `unknownHandle`. The revision lease is an `RcMap` entry: releasing a document defers closing its parsed state until the last borrower finishes.

`A1Sessions.open` returns an explicit `A1Profile` (no `serialNumber`) with its own `Date` copies, so adjusting a returned date no longer changes later details. A signer activation failure keeps the upstream `cmsCode` or `pdfCode` on the `signFailed` error. ZIP creation and extraction convert each failure once, keeping `zipCreateFailed`/`zipExtractFailed` with `pdfCode` and `zipCode`.
