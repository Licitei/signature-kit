---
packages:
  "@signature-kit/engine":
    replay:
      - exit-prerelease(npm:@signature-kit/engine)
  "@signature-kit/browser":
    replay:
      - exit-prerelease(npm:@signature-kit/browser)
---

## Released documents stop serving reads, Node signing takes custom fonts, one parser event per extraction

- Releasing a document now drops its cached page views right away, even if a signature in progress still holds the revision. `readPage`, `renderPage`, `inspect` and `findText` on a released handle fail with `unknownHandle`, so a worker can no longer rebuild an image cache after it has been told about the release. The parsed signing session stays open until the running callback ends.
- **Breaking:** `nodePdfSigningLayer` is now a function. Call `nodePdfSigningLayer()` for the default assembly, or `nodePdfSigningLayer({ fonts })` to register custom font faces before the stamp resolver is built, so `StampConfig.fontFamily` can use them. Composing `withRegisteredFonts` around the layer is no longer needed, and it no longer type-checks.
- `extractText` and `extractTextWithPdf` emit exactly one `parser.parsed` or `parser.failed` event per call. Format detection and the nested CSV, ZIP and XLSX parsers no longer emit their own events.
- Browser WebAssembly loads close the connection when they are interrupted while the response body is being read.
