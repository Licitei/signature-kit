---
packages:
  "@signature-kit/engine":
    replay:
      - exit-prerelease(npm:@signature-kit/engine)
---

## PDF signing boundaries and multi-page decorated containers

Fix PDF co-signing after portal footers (`%%EOF` trailing bytes), report displaced cross-references (`DAMAGED_XREF`), and preserve stamp dimensions near page edges. Paginate decorated tables and stacks (`border*`, `background`, `borderRadius`), include block measurements in overflow errors, and keep signature field names out of page text with an optional `placeholder`.
