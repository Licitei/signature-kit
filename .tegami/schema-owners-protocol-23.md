---
packages:
  "@signature-kit/engine":
    replay:
      - exit-prerelease(npm:@signature-kit/engine)
  "@signature-kit/browser":
    replay:
      - exit-prerelease(npm:@signature-kit/browser)
---

## Protocol 23: batch stamp outcomes as `Result`, shared schema owners

**Protocol 23.** In `WorkerBatchPrepareInput`, each document's optional `rendered` field is now a `Schema.Result(RenderedStamp, LocalError)` instead of a union of the rendered stamp and a `LocalError`. The browser client records a failed stamp render as a `Result` failure, and the worker turns it into that item's `needsAttention` reason while its siblings still prepare. `RenderedStamp` and `RenderedStampOutcome` are exported from `@signature-kit/engine/rpc`. The stamp bytes still travel as an exact `ArrayBuffer` copy, so a slice or `SharedArrayBuffer` source is copied before it is sent. Upgrade the browser client and worker together for RPC protocol 23.

- `protocolMismatchError` is now an `Effect` that fails with `ProtocolMismatchError`, narrowed with the wire schema instead of `Object.assign`.
- `LocalError.fromPdfCore(code)` and `LocalError.fromCompose` build a `LocalError` from a PDF core or compose failure.
- Page indexes in `PdfInspection`, `PdfPlacementContext`, batch anchors, placements, text placement `pageIndexes`, `visibleRect.pageIndex` and `PdfWidget.page` are bounded to the WASM uint32 range. `PlacementBox`, `PlacementPage` and the `PdfInspection` pages reuse the PDF core box and page schemas.
- `A1Details.cpf` and `A1Details.cnpj` must be 11 and 14 digits, like the certificate's Brazilian fields.
- PDF core results that promise `Uint8Array<ArrayBuffer>` reject `SharedArrayBuffer`-backed arrays, including ZIP output, through one `ArrayBufferBytes` schema.
- One `Locale` schema (`"pt-BR" | "en-US"`) replaces the per-family locale literals: `LocalErrorMessageLocaleSchema`, `ComposeErrorMessageLocale`, `PdfCoreErrorMessageLocaleSchema`, `ParsersErrorMessageLocale`, `VisionErrorMessageLocaleSchema` and `ValidationLocale` are removed. `SignatureKitErrorLocale` stays. Each family keeps its own default locale.
- `PdfCoreDiffChangeKindSchema` moves from `@signature-kit/engine/wasm/tool-schemas` to `@signature-kit/engine/wasm/config`, where revision changes reuse it. `PdfCoreColorChannelSchema` is exported from `@signature-kit/engine/wasm/config` and `renderScaleSchema` from `@signature-kit/engine/wasm/tool-schemas`.
- `extractText` and `extractTextWithPdf` report malformed bytes or options as `ParsersError` with `code: "invalidOptions"`, a `schemaName` and an `issueMessage`. The localized message is unchanged.
- Internal: byte joins and comparisons use `Bytes.concat` and `Bytes.Equivalence` from `effect`.
