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

Content that another page or annotation also uses is now kept only when it is visible there. If a clip, a crop box or a hidden annotation hides the redacted part everywhere else, the shared form, image, mask or glyph is rewritten without it. Text is measured with the real widths of `/Differences` encodings and with the ink of its glyphs, so slanted letters that reach into a target are removed. Fonts that only the removed text used are replaced, and fonts still in use lose the `/ToUnicode` entries, glyph names, widths and outlines of characters that no longer appear.

When the engine cannot inspect the content of a targeted page, the call now fails instead of returning it unchanged: `pdfCore.UNSUPPORTED_FEATURE` for a font or character map it cannot measure, content it cannot decode, a tiling pattern or mesh shading under a target, or shared content whose visibility it cannot decide; `pdfCore.LIMIT_EXCEEDED` for forms, fields or structure elements nested too deeply; `pdfCore.INVALID_PDF` for a malformed matrix. There is no new error code.

Annotations that touch a target are removed instead of emptied. Form widgets stay as empty fields. `/PieceInfo` and XFA are removed from the whole document, and catalog XMP is removed when it embeds thumbnails. Fields shown on other pages keep their value. The engine README lists what redaction removes and what it leaves.
