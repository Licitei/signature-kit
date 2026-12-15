---
packages:
  "@signature-kit/engine":
    replay:
      - exit-prerelease(npm:@signature-kit/engine)
---

## Smaller WebAssembly engines

`compose-full.wasm` is gone. Documents with charts, SVG, codes, typography features, photos or art now render on `compose-art.wasm`. Plain documents still render on `compose.wasm`. The package now ships six WebAssembly files instead of seven.

`signature-kit-signing.wasm` no longer links the ZIP engine, which makes it about 15 KB smaller. A signing-only worker still supports `exportZip`: it loads `parsers.wasm` the first time you create an archive. `zipExtract` is still available only in the tools engine.

`pdf_core_add_rubric_fields` and `pdf_core_zip_create` are now part of the tools export schema only. This matches what the signing engine builds.
