---
packages:
  "@signature-kit/engine":
    replay:
      - exit-prerelease(npm:@signature-kit/engine)
  "@signature-kit/browser":
    replay:
      - exit-prerelease(npm:@signature-kit/browser)
---

## Complete printable views, bounded composition memory and tighter worker contracts

- `renderDocument`, `renderView` and `composeView` print only views that finished loading. They wait until every provided Layer and enabled query settles, for up to 2 s, and then fail with `ComposeError` (`invalidDocument`) if anything is still loading, failed (including a query or `queryMany` entry that ended in a typed failure), kept off the server (`{ server: false }`) or deferred because its state cannot be serialized (such as a `Schema.Redacted` Model). Disabled queries and empty `queryMany` lists do not block printing.
- Composition checks the 128 MiB request budget before it copies attachments. `ComposeOptionsSchema` rejects attachments over 128 MiB in total, the encoder accounts for fonts, images, photos, the request header and attachment metadata before it reserves attachment space, and a graphic whose payload exceeds the budget fails with `invalidDocument` instead of reaching the engine. The aggregate check reads lengths through the intrinsic typed-array getters, so an overridden `byteLength` cannot bypass it.
- `compose` and `composeDocument` always validate the document, and the worker composes through them. Validation no longer depends on object identity, and `composeDecoded` is no longer exported.
- The browser client validates `composeDocument` input before sending it. Invalid or over-budget input fails with `LocalError` (`pdfComposeFailed`, `composeCode: "invalidDocument"`) instead of a defect.
- Composition, stamp and appearance bytes (including the options `PdfResolveStamp` returns) cross the worker as binary through structured clone instead of Base64, as dedicated exact copies: subarrays send only their bytes and `SharedArrayBuffer` views are copied. Caller buffers are never transferred. The public JSON codecs of the domain schemas still use Base64.
- `Hello` declares only the `protocolMismatch` error and parser methods declare only `ParsersError`; `ParserExtractText` keeps `LocalError | ParsersError`.
- Upgrade the browser client and worker together for RPC protocol 21.
