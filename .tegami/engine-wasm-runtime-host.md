---
packages:
  "@signature-kit/engine":
    replay:
      - exit-prerelease(npm:@signature-kit/engine)
---

## Parsers and compose engines survive traps and bad output

The parsers and compose WebAssembly engines now track a trap with the shared host flag. After a trap, or a result header outside WebAssembly memory, no further call (including `sk_free` and `pdf_compose_unregister_asset` in finalizers) reaches the broken instance; the call fails with `ParsersError` `invalidResult` or `ComposeError` `wasmFailed`, and the next call uses a fresh instance. Ordinary failures, such as a parser error code, an unknown wire tag or a compose layout error, keep the healthy instance and the compose asset registry.

`ParsersError` for rejected input now carries `schemaName` (`ParserBytes`, `CsvOptions`, `ZipLimits`, ...) and `issueMessage`, with the localized message unchanged, and a new optional `status` keeps the HTTP status of a failed parsers module fetch. Bundled compose fonts from `fetchComposeFont` are fetched through `effect/http`: a failed response body is cancelled and its status is kept on `ComposeError.status`. Export arity is checked for the compose engine.
