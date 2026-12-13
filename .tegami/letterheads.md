---
packages:
  "@signature-kit/engine":
    replay:
      - exit-prerelease(npm:@signature-kit/engine)
---

## PDF documents in Effect UI

- `@signature-kit/engine/pdf-ui` is an Effect UI vocabulary for PDF documents. Its elements are `document`, `page`, `header`, `footer`, `view`, `row`, `text`, `span`, `link`, `list`, `table`, `image`, `pageNumber`, `signature` and the other primitives. `composeView` renders a component tree into the compose IR and writes the PDF in the Rust/WASM engine. `@effect/ui` is a peer dependency.
- `@signature-kit/engine/pdf-blocks` adds `DocumentHeader`, `SignatureBlock`, `ProposalItems` (repeated header and totals) and `CatalogGrid`.
- `@signature-kit/engine/pdf-letterheads` has nine letterhead designs as Effect UI view functions: `classic`, `topBand`, `sideStripe`, `minimal`, `formal`, `editorial`, `ledger`, `corner` and `institutional`.
- `Brand` now requires only `name`. `typography` selects `Plex Sans`, `Plex Serif`, `Plex Mono` or `Geist`. Contacts are written as `tel:`, `mailto:` and `https:` links.
- `@signature-kit/engine/rich-text` converts Tiptap/ProseMirror JSON into compose nodes.
- `@signature-kit/engine/fonts` and `wasm/fonts` load the bundled faces lazily through the `FontLibrary` service.
- The compose IR gains:
  - lists
  - per-side borders
  - `textIndent`
  - `keepWithNext`
  - honest `keepTogether` breaks
  - inline links
  - vertical margins on splitting columns
- The compose IR rejects non-PNG/JPEG images with `unsupportedImage`.
