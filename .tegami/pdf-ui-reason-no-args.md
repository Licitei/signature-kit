---
packages:
  "@signature-kit/engine":
    replay:
      - exit-prerelease(npm:@signature-kit/engine)
---

## Print failure reasons name only the view structure

- When `renderDocument`, `renderView` or `composeView` refuse an incomplete view, the `ComposeError` reason no longer includes query arguments or child keys. A failed query is reported by its query name and entry index, and component paths keep component and slot names with each key left empty, as in `/Signatories/Secret[]`. Arguments and keys can carry personal data such as a CPF.
