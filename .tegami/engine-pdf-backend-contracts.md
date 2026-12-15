---
packages:
  "@signature-kit/engine":
    type: patch
  "@signature-kit/browser":
    type: patch
---

## Explicit PDF backends, reliable release notifications and safer revision lifetimes

- The PDF engine and document store now require their backend explicitly. `localRuntimeLayer` and `pdfEngineLayer` need `SigningPdfCore` and `PdfTools` from `@signature-kit/engine/wasm/pdf-signing-core`; a missing backend is a type error instead of a runtime defect. In Node, wrap `PdfCore` with `pdfCoreBackendLayer`. The `node*Layer` assemblies already do this. A signing-only runtime provides `pdfToolsUnavailableLayer`, and its tool operations fail with `operationUnavailable`. `PdfCoreLoader` is removed.
- `Documents.onRelease` registers an invalidation callback for the lifetime of a scope. Every release runs the callback, including releases made by `PdfSignatures`, batches and fitting. The browser worker no longer re-provides `Documents`, so releasing a signed or preview revision also clears its rendered-image cache.
- A revision stays open while the code using it is still running. If the revision is released or the caller is interrupted during that time, its parsed signing session closes only after the callback ends.
- **Breaking:** `PdfEngine.withRevision`, `A1Sessions.sessionLock`, `A1Sessions.certificate`, `A1Sessions.sign` and the symbol-keyed `Documents` store methods are no longer public. `A1Sessions` exposes `open`, `close`, `validate` and `details`. Rubric fields are added with `PdfSignatures.addRubricFields`.
- **Breaking:** `StampResolver` moves to `@signature-kit/engine/pdf-signatures`, and the engine no longer looks for it at runtime. `stampResolverLayer` (from `@signature-kit/engine/pdf-stamps`) renders stamp and rubric configurations. `stampResolverUnavailableLayer` accepts only pre-rendered appearances. `batchRuntimeLayer(config)` and `withA1` require a `StampResolver`. `withA1` gives callbacks an `A1Signer` that has no extra requirements. `batchesLayer` and `makePrepareOptions` are removed. `stampResolverLayer` reads `FontLibrary` when it is built. To use fonts registered with `withRegisteredFonts` in Node, provide `stampResolverLayer` above the font layer: `stampResolverLayer.pipe(Layer.provideMerge(withRegisteredFonts(fonts)), Layer.provideMerge(nodePdfSigningLayer))`.
- **Breaking:** `pdfSignaturesLayer` requires `ComposeRuntime`. `extractText` no longer reads `PdfCore` from the context. Use `extractTextWithPdf` for PDFs; it emits the same parser events.
- Scoped releases (`withA1`, `fitPdf`, batches) no longer turn a failed release into a defect. A handle or session that is already gone is ignored. Any other release failure is logged, and the operation keeps its original result.
- Worker WebAssembly downloads cancel the response body when a request fails or is interrupted. Failed parser module loads are retried on the next request instead of being cached.
