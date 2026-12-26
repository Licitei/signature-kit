---
packages:
  "@signature-kit/engine":
    type: patch
  "@signature-kit/browser":
    type: patch
---

## Signature verdicts only accept changes proven harmless

- A change after a signature is permitted only when its role in the document is proven. Objects that a signed page, layer or script also uses can no longer be passed off as validation data, form appearances or annotations. Page geometry inherited from `/Pages` or stored in indirect boxes counts as page content.
- A signature added later earns the signing permissions only after it verifies. An unverified signature with a visible widget is now a violation for the signatures before it.
- A changed value or appearance of a read-only field counts as page content. Calculated fields, and rubrics stamped in the revision of a verified signature, are still permitted.
- `verifyPdf` and `validateDocument` fail on a document whose revisions cannot be read reliably, instead of reporting no signatures. Signatures stored inline, reachable only through `/Perms`, or hidden by a later revision are reported, and rewriting operations protect them. Usage-rights signatures are counted in `usageRightsSignatures`.
- Signing and verification share one reader for DocMDP, FieldMDP and `/Lock`. A DocMDP transform without `/P` means permission 2 (ISO 32000-1, Table 254), `/Lock` without DocMDP is enforced, and rubric fields cannot be added to a locked document.
- `comparePdf` accepts a link in a signing revision only when it opens an `https://` address and sits inside the widget signed in that revision. Annotations that carry scripts are violations under every DocMDP permission.
- Repeated dictionary keys, conflicting cross-reference rows, objects without a row and a lowered `/SigFlags` in a later revision are unknown changes. So are object-stream rows with a wrong index or container, object-stream members without a row, object headers whose generation differs from their row, references added with another generation than the row of their object, and `/Annots` on a `/Pages` node. A signed file whose own structure is contradictory accepts no later change.
- A document timestamp added after a signature must paint nothing, and neither may any other widget added in its revision. An appearance state that cannot be resolved counts as painting. An appearance shared with another field, or with a widget that has no field, is not a form fill.
- New warnings keep a result from being plainly valid while the change stays permitted: `signedTextCovered` when something added later lies over text that the signature covers, `signedTextNotChecked` when the signed text could not be read in full for that check, and `fieldAppearanceChanged` when a field is redrawn without a value change. `comparePdf` can answer `signedTextCovered` and `signedTextNotChecked`. The check uses the annotation rectangle, not the drawing, so highlights, underlines and outlines over signed text warn too, as does a visible signature whose rectangle overlaps signed text. An annotation without its own appearance counts as the whole page, except links, text notes, file attachments, pop-ups and form fields. Moving an annotation to another page, removing, hiding or moving a signed annotation that showed text, and setting the value of a field whose widgets lie over signed text warn as well. Invisible signatures, timestamps, and notes or signatures on blank space do not.
- New change kinds: `metadata` separates document information, XMP metadata and developer extensions from unknown changes, and `fieldAppearance` separates a redrawn field from a form fill.
- FieldMDP and `/Lock` restrict only the fields they name. Comments added, edited or deleted under DocMDP permission 3 stay permitted, and `/M` dates and an indirect `/V` or `/Lock` are accepted with the change they belong to.
- Rubrics are drawn when the signature field is created while signing, and signing fails instead of leaving a rubric blank.
- A custom stamp must show the certificate name in visible text on its page. Text that is invisible, clip-only, almost transparent, smaller than 1 pt, clipped or off the page no longer counts. `stampReason` tells a stamp without readable text from one that contradicts the certificate, and `stampCheck: "textOnly"` in the preparation records that images, drawings and colors are not checked.
- Numbers in rewritten objects keep their exact value. Before, a later co-signature, validation data or timestamp could round a page size written with more than 10 decimals, as LibreOffice does, and earlier signatures were reported as invalid.
- Comparing revisions is linear in the number of links and shares its work between signatures.
