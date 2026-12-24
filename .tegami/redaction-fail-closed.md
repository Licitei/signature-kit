---
packages:
  "@signature-kit/engine":
    replay:
      - exit-prerelease(npm:@signature-kit/engine)
  "@signature-kit/browser":
    replay:
      - exit-prerelease(npm:@signature-kit/browser)
---

## Redaction removes what it can read under a target or fails

Security fix. `PdfCore.redact`, `PdfEngine.redact` and `redactPdf` could return a file that still held content from under a target rectangle. Redact such files again from the original with this version.

Redaction now also removes soft masks, explicit masks and alternates of a redacted image, page thumbnails, link and widget actions, replies, popups, file attachments, form options, tooltips and captions, XFA, marked-content property lists, `/Alt`, `/E` and other structure attributes, vector outline points, soft-mask groups and Type 3 glyph procedures. Rebuilt pages and forms list only the resources their content still uses, so an original object cannot survive under an unused name or in an inherited resource dictionary.

A target covers one place. When another page, form or annotation draws the same content again, that use keeps it only if all of it is provably visible there. If the use hides it, by a clip, the crop box, an invisible text mode, zero opacity, a switched-off layer or a hidden annotation, the use gets a copy without it. If neither can be shown, the call fails: only plainly painted text, images and outlines count as visible, so a dashed outline, a text clip, a blend mode, a soft mask, a Type 3 font that reads the same text or an unresolved layer fails with `pdfCore.UNSUPPORTED_FEATURE`. So does a word that another page shows only partly, for example when a document places the same page twice and crops the second copy through that word; give the other use its own target and the call succeeds. Four cases can look hidden to a reader but count as visible and keep the content: a use covered by an opaque object painted later, text in the same color as its background, content hidden by the blend mode of a later object, and image samples that are transparent under the image's own mask. Give each of those uses its own target.

Text is measured with the real widths of `/Differences` encodings and with the ink of its glyphs where the outline is known, so slanted letters that reach into a target are removed. Fonts that only the removed text used are replaced. Fonts still in use lose the `/ToUnicode` entries, glyph names, widths and outlines of characters that no longer appear, except where the font program cannot be rebuilt with identical outlines or uses a predefined Unicode character map. The engine README lists what such a font can still tell.

When the engine cannot inspect the content of a targeted page, the call now fails instead of returning it unchanged: `pdfCore.UNSUPPORTED_FEATURE` for a font or character map it cannot measure, content it cannot decode, a tiling pattern or mesh shading under a target, or removed content that is used again where it is neither provably visible nor provably hidden; `pdfCore.LIMIT_EXCEEDED` for forms, fields or structure elements nested too deeply; `pdfCore.INVALID_PDF` for a malformed matrix. There is no new error code.

Annotations that overlap a target are removed instead of emptied; content that only touches the edge of a target is outside it, and an image loses every sample that a target overlaps by more than 1e-9 points. Form widgets stay as empty fields. A field whose widgets are all away from the targets keeps its value, but a field with one widget under a target loses it on every page, because its widgets share one value. `/PieceInfo` and XFA are removed from the whole document, and catalog XMP is removed when it embeds thumbnails. The engine README lists what redaction removes and what it leaves.
