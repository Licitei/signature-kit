---
packages:
  "@signature-kit/engine":
    replay:
      - exit-prerelease(npm:@signature-kit/engine)
  "@signature-kit/browser":
    replay:
      - exit-prerelease(npm:@signature-kit/browser)
---

## Signable documents, rubrics and configurable stamps

- `@signature-kit/engine/signatories` declares who signs: `Signatory`, `Signatories` (one to six, unique ids), `signatureFieldName`, `rubricFieldName` and `signatoryProgress`.
- `Letterhead` accepts `signatories` and reserves one rubric slot per signatory on every page that does not carry a signature field. `letterheadZones` publishes each letterhead's safe area, art bands, rubric slots and preferred signature zone, and `letterheadStamp` derives a stamp and rubric from the letterhead. `letterheadPlacementZones` returns the same zones as `PlacementZone` values (`art`, `rubric`, `signature`) for the placement model.
- `@signature-kit/engine/pdf-models` adds the `Proposal`, `Declaration`, `Contract` and `Minutes` documents and the `Parties`, `Clauses`, `Facts`, `Roster`, `Outcomes`, `SectionTitle` and `Prose` blocks.
- `@signature-kit/engine/stamp` adds the `StampConfigSchema` schema, four plain presets and nine art presets, `stampSize` and `handwritingPath`. `@signature-kit/engine/pdf-stamps` renders stamps and rubrics as Effect UI components (`Stamp`, `RubricMark`, `stampViews`, `composeStamp`, `signatoryAppearance`), plus `SignaturePanel` (one `/Sig` field per signatory in one or two columns, never split across pages) and `RubricStrip`.
- Art stamps (`ArtStamp`, `ArtRubric`, `stampSource`, `rubricSource`) use dither, halftone, glyph art, vector drawings or a duotone photo behind the text. `StampConfig.art` selects the style, intensity, fade shape, second color and photo. The art is composed as the page background under a print-safe coverage guard, so art that covers the text fails with `printCoverageExceeded`.
- The compose IR gains the `rubric` node and `pdf-ui` the `rubric` element: a push-button form field with one widget per page.
- `PdfSignatures.prepare` accepts `appearance: { kind: "stamp", pdf, signedAt, timeZone }`, `rubric: { name, marks }` (one composed mark per widget size) and `signatory`. The rubric is stamped in the same incremental revision as the signature, as a form fill. `PdfSignatures.fields` reports `rubrics` with the revision that wrote each value.
- Stamp identity comes from the certificate. `PdfSignatures.stampFacts` (`LocalClient.pdfStampFacts`) returns the holder name, masked CPF or CNPJ, issuer, legal level and signing time. `prepare` reads the composed stamp and fails with `stampIdentityMismatch`, `signatoryMismatch`, `stampTimeOutOfRange`, `stampNeedsVisibleField` or `rubricForeignValue`.
- The signing time is fixed at `prepare` (or by the stamp facts) and used for the signature dictionary, the CMS `signingTime` and the receipt. `confirm` fails with `preparationExpired` after 15 minutes.
- Only a read-only push button named `rubric-<id>` without an action is a rubric. `signatoryProgress` reports `rubricForeign` for a value written outside the signatory's own signature revision.
- `PdfVerification.compare` accepts a signatory's own rubric and the stamp's plain URI link in the revision of their signature. Revision changes gain the `link` kind.
- The bundled fonts gain `Sacramento` and `Mr Dafoe` (OFL) for typed signatures.
- The RPC protocol version is 13.
