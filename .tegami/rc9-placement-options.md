---
packages:
  "@signature-kit/browser":
    replay:
      - exit-prerelease(npm:@signature-kit/browser)
---

## Placement controller click-to-place, keyboard nudge, fixed size and label

- `createPlacementController` requires `page` (the `PlacementPage` geometry of the rendered page). Drag, resize, click and keyboard moves clamp to its exact CropBox in PDF points, so placements on pages rendered at fractional scales no longer fail with `placementRectOutsidePage`. Movement uses the rendered orientation (`viewport.rotation`), and `toVisibleRect` exports against the original `page`, so viewer rotation no longer signs a different rectangle. The initial rectangle is fitted inside the page with `clampPlacement` and no safe margin; a `resizable: false` rectangle larger than the CropBox fails a schema assertion at construction.
- `createPlacementController` accepts `resizable` (default `true`). With `resizable: false` the controller renders no resize handle and the placement keeps its size.
- `clickToPlace: true` centers the placement on the clicked or tapped point of the page, clamped to the page bounds. It commits on release of a primary pointer that never moved more than 8 CSS pixels from where it went down; cancelled touches, page drags and gestures on the placement do not move it.
- The placement element is focusable with `role="button"` and an `aria-label` taken from `label` (default `"Signature placement"`). Arrow keys move the focused placement 1 PDF point, `Shift` + arrow 10 points, clamped to the page, and publish to `changes` like a drag.
