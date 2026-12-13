---
packages:
  "@signature-kit/engine":
    replay:
      - exit-prerelease(npm:@signature-kit/engine)
---

## Charts, SVG and bar codes in composed PDFs

- `@signature-kit/engine/graphics` adds `Chart` for bar, line, area, pie, donut and scatter charts. It also adds `Sparkline`, `KpiTile`, `Svg`, `QrCode` and `Barcode`. Chart specs are Schemas (`ChartSpecSchema`, `SparklineSchema`, `KpiSchema`), and the output is vector PDF with selectable text.
- `@signature-kit/engine/pdf-graphics` adds the same components as Effect UI view functions. `pdf-ui` gains the `svg` and `code` elements.
- The compose IR gains `svg`, `code` and `plot` leaf nodes. They run in a new on-demand compose engine (`compose-full.wasm`), loaded only when a document contains them; `compose.wasm` stays the same size for documents without graphics. Charts, SVG and codes are drawn with the same vector primitives as `drawing` nodes (paths, groups, clips, gradients and opacity), so there is one vector renderer. SVG gradient stops now honour `stop-opacity`.
- QR Codes cover levels L, M, Q and H and the byte, alphanumeric and numeric modes. Bar codes cover Code 128, EAN-13 and ITF.
