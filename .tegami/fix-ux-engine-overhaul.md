---
packages:
  "@signature-kit/engine":
    replay:
      - exit-prerelease(npm:@signature-kit/engine)
---

## Placement, stamps, validation and composition UX fixes

- Signature placement rejects `create` rectangles outside the page crop box with `placementRectOutsidePage` (zero-area invisible fields are still accepted). Text-anchored stamps try the opposite side of the anchor before covering it, unless the position is `over`. `autoPlace` never gives two signers overlapping boxes and never places a box over a signed field.
- Visible signatures print the signing date in the stamp time zone (Brasília by default), for example `31/12/2026, 21:41 (UTC-03:00)`.
- Stamps and badges compose at the field size, print the organization on its own line apart from the CPF or CNPJ, wrap long text and keep a 4 pt minimum font (`MIN_STAMP_FONT_SIZE`). Text that would leave the stamp now fails a `strict` fit with a `ComposeError` and makes a `shrink` fit retry at a larger size.
- A main `stampConfig` without the `name` field, or with the `rubric` layout, fails before signing with `stampNameMissing` ("Inclua o nome do titular no selo da assinatura.").
- Previews are honest: `previewFacts` defaults to the `electronic` level, `SignaturePreview` accepts `level` to simulate ICP-Brasil, and `pages` leaves rubric previews empty on single-page documents. `SignaturePanel` wraps its cells into one column on narrow pages.
- Encrypted PDFs report `encryptedDocument` in validation instead of an unreadable document, and errors carrying the encrypted PDF code format as `pdfPasswordRequired`. `PdfEngine.decrypt` with a wrong password fails with `pdfWrongPassword` ("A senha do PDF está incorreta.").
- Validation summaries name algorithms for people (`SHA-256 · RSA PKCS#1 v1.5`, `ECDSA P-256`), say "Não foi possível identificar os algoritmos" for malformed or missing evidence, and hide generated `signature-*` field names. Reports carry the ECDSA `curve`.
- Rich-text tables keep cells under their columns when earlier rows use `rowspan`.
- `ProposalItems` splits very long descriptions (`descriptionFragments`) into rows that can break across pages, with the quantity, prices and totals on the last fragment.
- Classic letterhead safe zones grow when long legal names, addresses or contacts wrap (`footerGrowth`). `BrandLogo.scale` shrinks the logo box. `Letterhead` and `renderLetterhead` accept `footer` as one node, an array of nodes that replaces the design footer, or `false` to remove it; the rubric strip and art footers stay.
