---
packages:
  "@signature-kit/engine":
    replay:
      - exit-prerelease(npm:@signature-kit/engine)
  "@signature-kit/browser":
    replay:
      - exit-prerelease(npm:@signature-kit/browser)
---

## Browser Promise client, worker tools, viewer and zero-PII events

Add disposable Promise clients (`@signature-kit/browser/promise`), privacy-preserving zero-PII events on the default worker, worker-side document composition (`withFonts`), configurable stamps, validation reports, rubric fields, lazy parsers and text extraction, and an accent-insensitive, rotation-aware page viewer (`mountPage`). Improve worker startup and cleanup in Safari and browsers with restricted storage.
