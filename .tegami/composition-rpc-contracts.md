---
packages:
  "@signature-kit/engine":
    type: patch
  "@signature-kit/browser":
    type: patch
---

## Complete printable views, bounded composition memory and tighter worker contracts

- `renderDocument`, `renderView` and `composeView` wait up to an explicit print budget (2 s) for provided Layers and queries, then fail with `ComposeError` (`invalidDocument`) when any Layer is still building or failed, or any query has not settled. They no longer print a view's loading state. Deferred state that cannot be serialized, such as a `Schema.Redacted` Model, still renders.
- Composition enforces the 128 MiB request budget before it copies attachments: `ComposeOptionsSchema` rejects attachments over 128 MiB in total, and the encoder reserves attachment space once, stops growing at the budget and builds the final request at its exact size.
- `compose` and `composeDocument` always validate the document. The worker composes RPC payloads, which are already decoded, through the new `composeDecodedDocument`, and validation no longer depends on object identity.
- Composition and appearance bytes (attachments, fonts, images, photos, letterhead art and logos, badge logos, stamp and rubric PDFs) cross the worker by structured clone instead of Base64. Caller buffers are never transferred or detached.
- `Hello` declares only the `protocolMismatch` error and parser methods declare only `ParsersError`; `ParserExtractText` keeps `LocalError | ParsersError`. Client-added worker errors are unchanged.
- Upgrade the browser client and worker together for RPC protocol 21.
