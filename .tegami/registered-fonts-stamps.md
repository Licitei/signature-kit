---
packages:
  "@signature-kit/engine":
    replay:
      - exit-prerelease(npm:@signature-kit/engine)
  "@signature-kit/browser":
    replay:
      - exit-prerelease(npm:@signature-kit/browser)
---

## Custom registered fonts in signature stamps

`extendFontLibrary` and `withRegisteredFonts` are exported from `@signature-kit/engine`, `@signature-kit/engine/fonts` and `@signature-kit/engine/node`, so Node signing layers can register custom font faces once and use them in `StampConfig.fontFamily`.

In `@signature-kit/browser`, fonts registered through `registerFonts` are now shared with stamp resolution (`PdfResolveStamp` and single-worker signing) and are automatically re-registered if the tools worker is reclaimed or respawned.
