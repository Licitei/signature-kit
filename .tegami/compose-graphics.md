---
packages:
  "@signature-kit/engine": minor
---

## Charts, SVG and bar codes in composed PDFs

- `@signature-kit/engine/graphics` adds `Chart` for bar, line, area, pie, donut and scatter charts. It also adds `Sparkline`, `KpiTile`, `Svg`, `QrCode` and `Barcode`. Chart specs are Schemas (`ChartSpecSchema`, `SparklineSchema`, `KpiSchema`), and the output is vector PDF with selectable text.
- `@signature-kit/engine/pdf-graphics` adds the same components as Effect UI view functions. `pdf-ui` gains the `svg` and `code` elements.
- The compose IR gains `svg`, `code` and `plot` leaf nodes. They run in a new `compose-graphics.wasm` engine, loaded only when a document contains them; `compose.wasm` stays the same size for documents without graphics.
- QR Codes cover levels L, M, Q and H and the byte, alphanumeric and numeric modes. Bar codes cover Code 128, EAN-13 and ITF.
