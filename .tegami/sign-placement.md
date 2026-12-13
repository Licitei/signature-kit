---
packages:
  "@signature-kit/engine":
    replay:
      - exit-prerelease(npm:@signature-kit/engine)
  "@signature-kit/browser":
    replay:
      - exit-prerelease(npm:@signature-kit/browser)
---

## Choose where to sign

- `@signature-kit/engine/placement` adds a pure placement model. `SignaturePlacement` is a page index plus a PDF-space rectangle. `pdfToViewer` and `viewerToPdf` convert exactly between viewer pixels and PDF space across shifted CropBoxes, `/Rotate` 0/90/180/270, `UserUnit`, zoom and device pixel ratio.
- `movePlacement`, `resizePlacement` (keeps the stamp aspect ratio) and `clampPlacement` keep the stamp inside the page safe area. `snapPlacement` snaps to empty signature fields, letterhead signature zones, `____` lines next to "Assinatura"/"Assinado por" labels, and the labels themselves.
- `placementWarnings` returns typed warnings for text, existing fields, other signers, letterhead art and the page edges. Nothing is blocked silently.
- `suggestPlacement` and `suggestSignerPlacements` pick positions from geometry alone: signature zone, then text anchor, then free space after the last text. `rubricPlacements` and `rubricPlacementsFor` return rubric plans for every page except the signature pages, without overlapping other signers, and report typed notices for pages left without a rubric or rubricated over content. The context records `textPages` and `textLimited`; pages without extracted text are never auto-placed, and `mergePlacementContext` adds pages on demand.
- `@signature-kit/engine/signature-placement` adds `signatureFieldsFor`, which validates named placements before `addPdfSignatureFields`.
- The `PdfPlacementContext` RPC and `LocalClient.pdfPlacementContext` return page geometry, pdf-core text boxes, signature widgets and zones. The worker protocol is now 10.
