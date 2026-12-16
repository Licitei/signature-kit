---
packages:
  "@signature-kit/browser":
    replay:
      - exit-prerelease(npm:@signature-kit/browser)
---

## Viewer, placement and thumbnail lifecycle fixes

- `PlacementController.attach`, `detach` and closing the controller now run one at a time. Concurrent `attach` calls leave exactly one overlay and one set of listeners, and an `attach` that runs after the controller closes fails with `runtimeClosed`.
- Page renders that a caller abandons (for example when the viewer moves to another page) now belong to the viewer, the thumbnail cache, or the scope of the `mountPage` call that started them. Interrupting the caller still returns at once; closing the owner waits for the render to finish and closes its `ImageBitmap`, instead of leaving it to an unowned fiber.
- `createThumbnailCache` closes its internal resources once its scope has closed and the last thumbnail lease is released. Thumbnail leases that were admitted before the cache closed still complete.
- A zoom or device pixel ratio that is not a finite positive number is now rejected with a schema decode defect (for example from `viewer.setZoom(0)`) instead of a `RangeError`.
- Text layers and search highlights measure glyphs with a canvas context owned by each viewer or mounted page, not a module-global one.
