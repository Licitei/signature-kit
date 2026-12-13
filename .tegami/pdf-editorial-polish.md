---
packages:
  "@signature-kit/engine":
    replay:
      - exit-prerelease(npm:@signature-kit/engine)
---

## PDF editorial layout, formulas and diagrams

- Compose selectable TeX formulas and Mermaid diagrams with `MathFormula`, `Diagram`, `h.math.source(...)` and `h.diagram.source(...)`. These blocks load the art engine on demand.
- Set `breakBefore` to `odd` or `even` on flow blocks, control `widows`, `orphans` and `hangingPunctuation`, and insert `h.softBreak` in text. Duplicate page bands now fail with a composition error.
- Letterheads accept a `displayName` for the heading and retain the full legal name in the footer. Art letterheads keep their coverage limit when only a print edge is specified.
- Stamps support alphanumeric CNPJ identifiers, improve contrast and adapt handwriting to short fields. The ICP-Brasil badge now uses São Paulo time. QR codes include four white modules on each side.
- Proposals round unit prices to cents before multiplying quantities and round each line before summing. Signature rows and validation findings can continue on another page.
