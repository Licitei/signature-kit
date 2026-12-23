---
packages:
  "@signature-kit/engine":
    replay:
      - exit-prerelease(npm:@signature-kit/engine)
  "@signature-kit/browser":
    replay:
      - exit-prerelease(npm:@signature-kit/browser)
---

## Redaction removes every representation of the content or fails

Security fix. `PdfCore.redact`, `PdfEngine.redact` and `redactPdf` could return a file that still held content from under a target rectangle. Redact such files again from the original with this version.

Redaction now also removes soft masks, explicit masks and alternates of a redacted image, page thumbnails, link and widget actions, replies, popups, file attachments, form options, tooltips and captions, XFA, marked-content property lists, `/Alt`, `/E` and other structure attributes, vector outline points, soft-mask groups and Type 3 glyph procedures. Rebuilt pages and forms list only the resources their content still uses, so an original object cannot survive under an unused name or in an inherited resource dictionary.

When the engine cannot inspect the content of a targeted page, the call now fails instead of returning it unchanged: `pdfCore.UNSUPPORTED_FEATURE` for a font or character map it cannot measure, content it cannot decode, or a tiling pattern or mesh shading under a target; `pdfCore.LIMIT_EXCEEDED` for forms nested too deeply; `pdfCore.INVALID_PDF` for a malformed matrix. There is no new error code.

Annotations that touch a target are removed instead of emptied. Form widgets stay as empty fields. `/PieceInfo` and XFA are removed from the whole document, and catalog XMP is removed when it embeds thumbnails. The engine README lists what redaction removes and what it leaves.
