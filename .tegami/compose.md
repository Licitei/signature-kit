---
packages:
  "@signature-kit/engine":
    replay:
      - exit-prerelease(npm:@signature-kit/engine)
  "@signature-kit/browser":
    replay:
      - exit-prerelease(npm:@signature-kit/browser)
---

## In-house PDF composition

`@signature-kit/engine/compose` describes documents with typed component functions (`Document`, `Page`, `Stack`, `Heading`, `Paragraph`, tables, images and shapes) and lays them out in `compose.wasm` with bundled IBM Plex fonts. Themes, page backgrounds, first-page overrides, rotation and text decoration are supported. The browser worker exposes the same operation as `LocalClient.composePdf`.
