---
packages:
  "@signature-kit/engine":
    replay:
      - exit-prerelease(npm:@signature-kit/engine)
---

## Lighter PDF core signing calls

The PDF core signing operations (`openSigningDocument`, `signatureFields`, `prepareSignature`, `signatures`, `revisionChanges`, `inspect`, `findText`, field and validation-data writes) no longer capture a call-site stack on every call. Their `pdfCore.*` spans, the `pdfCore.wasm.copyIn`, `pdfCore.wasm.run`, `pdfCore.wasm.decode` and `pdfCore.wasm.copyOut` phases, and their attributes stay the same.

A resident signing document keeps one parsed revision index per handle, and releasing the handle, interrupting its opening or interrupting an appendix check frees the WebAssembly handle. New tests pin these lifetimes.
