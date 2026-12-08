---
packages:
  "@signature-kit/engine": minor
---

## Dither, glyph art, generated patterns and eleven art letterheads

`Dither` draws an image, gradient, noise field, or fitted text as a 2 to 16 colour dithered image (Bayer, blue noise, Floyd–Steinberg, Atkinson, halftone dots and lines) with a chosen cell size, fade, transparent paper colour, and multiply overprint.

`Glyphs` draws the same sources as one mark per grid cell: a character ramp, a repeated phrase used as a fill, or dots and squares sized by tone. Marks are vector outlines reused as Form XObjects, so readers do not extract the art as text.

`DotGrid`, `LineField`, `GridLines`, `ContourLines`, `HalftoneDots`, `PixelGrid`, `StepBlocks`, and `WindowFrame` generate vector patterns for `Drawing`. `fitMinScale` sets how far `fitSingleLine` may shrink a line.

`pdf-letterheads` gains eleven designs built only from these primitives, one module each: `chapada`, `scanline`, `charfield`, `horizon`, `blocks`, `monogram`, `stipple`, `bitmap`, `riso`, `gazette`, and `window`. Each has a hero at the top of the first page and an art band in the footer of every page; the footer band holds the legal name, CNPJ, address, contacts, and page number once. `Letterhead` accepts an optional `artwork` photo for `chapada`, `bitmap`, and `gazette`, and a `highlights` mask for `chapada`. The building blocks are exported from `@signature-kit/engine/pdf-letterhead-parts`.

`Page` accepts `printSafe: { edge, coverage }`. The engine then rejects a background that inks past the unprinted edge (`printEdgeExceeded`) or covers more of the body area than allowed (`printCoverageExceeded`). The art letterheads apply `{ edge: 15.5, coverage: 0.08 }` by default.

Dither and glyph art compile behind the compose crate's `graphics` feature and run in `compose-graphics.wasm`.
