---
packages:
  "@signature-kit/engine":
    replay:
      - exit-prerelease(npm:@signature-kit/engine)
---

## Faster signing sessions on large PDFs

Resident signing documents reuse one revision scan across field reads, preparation, verification and revision comparison, and skip the historical DocMDP/FieldMDP scan when the file is structurally a single unsigned, uncertified revision. One-shot `prepareSignature` no longer keeps a third copy of the PDF in WebAssembly memory.
