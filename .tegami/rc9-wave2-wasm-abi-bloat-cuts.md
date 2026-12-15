---
packages:
  "@signature-kit/engine":
    replay:
      - exit-prerelease(npm:@signature-kit/engine)
  "@signature-kit/browser":
    replay:
      - exit-prerelease(npm:@signature-kit/browser)
---

## Shared WASM allocation and simpler engine imports

All six engines now use `sk_alloc` and `sk_free` for 8-byte aligned buffers. Raw WASM callers must initialize input bytes before use. The browser worker imports parsers from `@signature-kit/engine/parsers`. Use that path and `@signature-kit/engine/node` in place of the former `/wasm/parsers` and `/wasm/node` aliases.

The engine removes the entire `@signature-kit/engine/pdf-models` subpath, including its schemas and types. It also removes `CatalogEntry`, `CatalogGrid` and `CatalogGridProps` from `@signature-kit/engine/pdf-blocks`. Compose signable documents with `Letterhead`, `DocumentHeader`, `ProposalItems`, `Facts` and `SignaturePanel`. The six error families still classify and localize engine failures. The unused `PdfError`, `SigningError`, `ParserError` and `RuntimeError` constructors have been removed.
