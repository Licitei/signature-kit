---
packages:
  "@signature-kit/engine":
    replay:
      - exit-prerelease(npm:@signature-kit/engine)
  "@signature-kit/browser":
    replay:
      - exit-prerelease(npm:@signature-kit/browser)
---

## WASM split per engine

The tools engine (`signature-kit.wasm`), the signing engine (`signature-kit-signing.wasm`) and the composer (`compose.wasm`) ship as separate modules with their own size budgets. `@signature-kit/browser/signing-worker` loads only the signing engine and returns `operationUnavailable` for tools operations.
