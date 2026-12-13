---
packages:
  "@signature-kit/engine":
    replay:
      - exit-prerelease(npm:@signature-kit/engine)
  "@signature-kit/browser":
    replay:
      - exit-prerelease(npm:@signature-kit/browser)
---

## PDF toolbox

`PdfCore` gains `optimize` (lossless rewrite, opt-in JPEG recompression with `jpegQuality` and `maxImageDpi` downsampling, and sanitize switches), page `transform` (select, delete, reorder, rotate, crop, insert blank pages, flatten), `split` with exact byte limits, book-to-Markdown extraction and `findText` anchors. The browser worker exposes `optimizePdf`, `transformPdf` and `splitPdf`.
