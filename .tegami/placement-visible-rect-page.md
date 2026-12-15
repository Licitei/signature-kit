---
packages:
  "@signature-kit/browser":
    replay:
      - exit-prerelease(npm:@signature-kit/browser)
---

## `toVisibleRect` exports against the page geometry

- `toVisibleRect(placement, page)` takes the `PlacementPage` geometry (`{ pageIndex, ...page }` from `client.readPage`, or a page of `pdfPlacementContext`) and no longer accepts a rendered viewport. A viewport carries only the combined page and viewer rotation, so with viewer rotation it produced a rectangle in the rotated frame, and `signPdf` signed at a different position. The result now matches the `placement.toVisibleRect` Effect and the rectangle drawn on screen for every combination of `/Rotate` and viewer rotation.
