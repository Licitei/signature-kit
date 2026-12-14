---
packages:
  "@signature-kit/engine":
    replay:
      - exit-prerelease(npm:@signature-kit/engine)
---

## Markdown and text extraction fixes, Promise and Node entry points

- Markdown no longer opens inline math at a `$` that follows an ASCII letter (`R$`, `US$`, `CA$`) or that precedes a signed or unsigned number (`$-100`, `$+50`, `$5`). `parseMarkdown("Desconto de R$-100,00 até R$-200,00.")` is plain text.
- Inline `$…$` math is set as Unicode: `\sum`, `\int`, `\prod`, Greek letters, `\le`, `\ge`, `\neq`, `\approx`, `\times`, `\cdot`, `\pm`, `\infty`, `\to`, `\frac{a}{b}`, `\sqrt{…}`, and `^`/`_` scripts. Digit scripts use superscript and subscript digits; other scripts are smaller spans on a shifted baseline. `inlineMathText(latex)` returns the plain-text form.
- `markdownNodes` options: `resolveImage(src)` supplies image bytes on demand; `onMissingImage: "error" | "alt" | "skip"` (default `"error"`) replaces a missing image with its italic alt text or drops it; `onInvalidDiagram: "error" | "codeBlock"` (default `"error"`) renders an unsupported Mermaid diagram type as a monospaced code block.
- `extractText` detects CSV only when most lines share a multi-column structure and do not read as prose, so comma-separated Portuguese sentences are `txt`. The sniff sample never cuts a UTF-8 code point. Spreadsheet rows collapse runs of more than 64 empty columns to one tab, so a stray cell in column `XFD` no longer adds 16,383 tabs.
- `extractTextWithPdf` declares `Parsers | PdfCore` in its requirements. `signIcpBrasilPdf` requires `EvidenceFetcher` at compile time for `AD-RV` and `AD-RA` only; `collectValidationData` requires it too.
- `staticPdf(render)` and `renderView(render)` in `@signature-kit/engine/pdf-ui` build a view from `(h) => h.document(…)` without `component(…).make(…)`.
- `parsersErrorMessages` (`pt-BR`, `en-US`) sits next to `ParsersError`. `@signature-kit/engine/errors` exports `formatSignatureKitError(error, locale = "pt-BR")` for `LocalError`, `PdfCoreError`, `ComposeError`, `ParsersError` and `ValidationError`; other values get a generic message, never their raw text.
- `Brand.cnpj` accepts unmasked 14-character CNPJs and decodes them to `XX.XXX.XXX/XXXX-XX`, still checking the check digits. `formatCnpj` and `tryCnpj` are exported from `@signature-kit/engine/letterheads`.
- `StampField` adds `"organization"`, which prints the organization on its own line; without it the document line keeps the organization as before. `assertStampContrast(config)` fails with `ComposeError` when stamp colors are below WCAG AA (4.5:1).
- `@signature-kit/engine/wasm/node` adds Node and Bun layers that need no `@effect/platform-node`: `nodeFileSystemLayer`, `nodeParsersLayer`, `nodeComposeLayer`, `nodeFontLibraryLayer`, `nodeCodecsLayer`, `nodePdfCoreLayer` and `nodeEngineLayer`, and Promise functions: `composePdfNode`, `renderPdfViewNode`, `markdownToPdfNode`, `createParsersNode`, `extractTextNode`, `parseA1Node`, `signDetachedCmsNode` and `verifyDetachedCmsNode`.
- `@signature-kit/engine/promise` is the portable Promise entry point: `renderViewPromise`, `markdownNodesPromise`, `createComposeClient(layer)`, `createParsersClient(layer)`, `createCmsClient(codecsLayer)`, `parseA1CertificatePromise` and `formatSignatureKitError`. Apps call these with `async`/`await` and never import `effect`.
