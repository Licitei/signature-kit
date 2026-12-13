---
packages:
  "@signature-kit/engine":
    replay:
      - exit-prerelease(npm:@signature-kit/engine)
---

## Opt-in bookmarks for pdf-ui headings

`heading` without options is now only a styled title and stays on the base `compose.wasm`. `.outline(true)` (or `.outline("Title")`) adds a bookmark, `.id("target")` adds a named destination, and a `toc` in the document still turns every heading into a bookmark. Run `lang` and document `subject`, `keywords` and `language` metadata (Info dictionary and Catalog `/Lang`) no longer require `compose-full.wasm`.
