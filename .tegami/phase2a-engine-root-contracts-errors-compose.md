---
packages:
  "@signature-kit/engine":
    replay:
      - exit-prerelease(npm:@signature-kit/engine)
---

## Root entrypoint, pure contracts, unified error families and compose scales

`@signature-kit/engine` now has a root entrypoint. It exports the error families, the RPC contracts, `compose` and the `effect/ui` PDF host, letterheads, stamps, document validation and product events.

The RPC schemas live in `contracts/` and import no compose, font, resource or WebAssembly implementation. `ToolsRpcs` is now `ViewerRpcs`, `ComposeRpcs`, `ParsersRpcs` and `PdfToolsRpcs` merged together, and `LocalRpcs` is `SigningRpcs` plus `ToolsRpcs`. The RPC tags are unchanged.

`SignatureKitErrorSchema` is a union of six families: `CertificateError`, `PdfError`, `SigningError`, `ComposeError`, `ParserError` and `RuntimeError`. `PdfError`, `SigningError`, `ParserError` and `RuntimeError` are new tagged errors. Each family also accepts the existing `LocalError`, `PdfCoreError`, `ParsersError` and `ValidationError` codes that belong to it. `isSignatureKitError` and `formatSignatureKitError(error, locale)` use this union, and `signatureKitErrorMessages` has the pt-BR and en-US text for every family code.

`@signature-kit/engine/node` adds `nodePdfEngineLayer`, which loads only the PDF core and codecs and runs `fitPdf`. It also adds `nodeValidationLayer({ trustStore, network })` for offline and online `validateDocument`. Pass `network: false` to turn off evidence fetching. `nodeParsersLayer` still loads only `parsers.wasm`.

`fitPdf` accepts `reserveSignature`, the number of bytes to keep free for a later PAdES signature. When the source already fits `maxBytes - reserveSignature`, `fitPdf` returns the source revision and does not optimize it.

Compose themes accept `type` (font sizes for the `caption` to `display` tokens) and `space` (sizes for the `xs` to `xxl` spacing tokens). `Page.style.hyphens` and container `hyphens` are inherited by text nodes. `Image` accepts WebP bytes and embeds them through the photo pipeline. `Brand.typography` and `StampConfig.fontFamily` accept any font family name you register, such as `"Sora"`. The built-in Plex and Geist defaults have not changed. `renderStamp` and `composeStamp` accept the `fonts` for a custom family. Letterheads accept `theme` and a page `style`, and `letterheadTheme(layout)` returns the brand theme merged with your theme.
