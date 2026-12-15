---
packages:
  "@signature-kit/engine":
    replay:
      - exit-prerelease(npm:@signature-kit/engine)
---

## Node layers share one runtime and match the browser workers

`nodePdfEngineLayer`, every `nodePdfSigningLayer({ fonts })` and `nodeValidationLayer` from `@signature-kit/engine/node` are now built on one shared runtime layer. Before this change, merging the signing layer with the validation layer built two `Documents` stores, two `A1Sessions` registries and two `LocalRuntime` instances, so a handle opened in one failed in the other. A merged layer now has one of each, so a document can be composed, signed, validated and released in the same runtime. Each `nodePdfSigningLayer({ fonts })` still builds its own stamp resolver, so two signing layers with different fonts in one layer graph each sign with their own fonts.

The Node layers now provide what the browser workers provide. `nodePdfEngineLayer` includes `PdfVerification` (`verify` and `compare`). `nodePdfSigningLayer()` includes `Batches` with the default `BatchConfig`. `nodeComposeLayer` now provides `FontLibrary` as well as `ComposeRuntime`, so `composeDocument` runs on it alone. `nodeValidationLayer()` is offline by default, like a browser worker without `validationNetwork`: pass `network` options to fetch evidence. The `network: false` option is removed. `nodeValidationLayer` decodes its options with `NodeValidationOptionsSchema`: `network: false`, an unknown option or any other invalid value fails the layer build with a defect instead of choosing a validation mode.

`extractTextWithPdf` now fails with `LocalError` code `pdfReadFailed`, with the core code in `pdfCode`, when the PDF core cannot read a PDF. The browser worker already returned that error.

`nodeFileSystemLayer` is now `NodeFileSystem.layer` and `NodePath.layer` from `@effect/platform-node`. The old layer implemented only `readFile`, so `pdfCoreFileSource(path)` could not open files. `@effect/platform-node` is an optional peer dependency that `@signature-kit/engine/node` requires. `nodePdfCoreLayer` now also provides `FileSystem` and `Path`.

`@signature-kit/engine/node` re-exports `PdfCore`, `PdfCoreError`, `PdfCoreErrorCodeValue`, `pdfCoreFileSource` and `isSignatureKitError`, and `@signature-kit/engine/errors` now exports `PdfCoreError` and `PdfCoreErrorCodeValue`, so Node applications do not import `@signature-kit/engine/wasm/*`. `pdfCoreNodeSource(file, size)` is removed: use `pdfCoreFileSource(path)` in a scope.
