---
packages:
  "@signature-kit/engine": minor
---

## Dither, glyph art, pixel grids and six art letterheads

`Dither` draws an image, gradient, noise field, or fitted text as a 2 to 16 colour dithered image (Bayer, blue noise, Floyd–Steinberg, Atkinson, halftone dots and lines) with a chosen cell size, transparent paper colour, and multiply overprint. `fade` dissolves the art into the paper along an angle or, with `center` and `radius`, outward along an ellipse, which draws half-moons, arcs, and rising suns that blend into the page.

`Glyphs` draws the same sources as one mark per grid cell: a character ramp, a repeated phrase used as a fill, or dots and squares sized by tone. Marks are vector outlines reused as Form XObjects, so readers do not extract the art as text.

`PixelGrid` generates vector dot and square grids for `Drawing`, and `noiseProfile` gives it a seeded height profile. `fitMinScale` sets how far `fitSingleLine` may shrink a line.

`pdf-letterheads` gains six designs built only from these primitives, one module each: `chapada`, `scanline`, `horizon`, `stipple`, `bitmap`, and `riso`. Each has a hero at the top of the first page and footer art on every page. The art bleeds past the page edge and ends in curves that fade into the paper. The legal name, CNPJ, address, contacts, and page number appear once above the footer art. `Letterhead` accepts an optional `artwork` photo for `chapada` and `bitmap`, and a `highlights` mask for `chapada`. The building blocks are exported from `@signature-kit/engine/pdf-letterhead-parts`.

`Page` accepts `printSafe: { edge, coverage }`, both optional. The engine then rejects a background that inks past the unprinted edge (`printEdgeExceeded`) or covers more of the body area than allowed (`printCoverageExceeded`). The art letterheads apply `{ coverage: 0.08 }` by default; pass `printSafe` with an `edge` to pull the art inside the area an office printer reaches.

Dither, glyph art and the print-safe guard compile behind the compose crate's `art` feature and run in `compose-art.wasm`, the top engine that also holds photos (it replaces `compose-photo.wasm`). The runtime loads it only for documents that contain one of these nodes or a `printSafe` option; `compose.wasm` and `compose-full.wasm` do not include this code and reject such documents with a `ComposeError`.
