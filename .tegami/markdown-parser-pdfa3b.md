---
packages:
  "@signature-kit/engine": minor
---

## Markdown, PDF/A-3b and the ASCII letterhead

- `@signature-kit/engine/markdown` is a CommonMark + GFM parser written in TypeScript with no dependencies. `parseMarkdown` returns a Schema-backed `MarkdownDocument` with ATX and setext headings, paragraphs, soft and hard breaks, emphasis, strong, strikethrough, code spans, links, reference links, images, autolinks, escapes and entities, nested ordered, unordered and task lists, nested blockquotes, fenced and indented code, pipe tables with column alignment, thematic breaks, inline `$TeX$`, display `$$TeX$$` and ```` ```mermaid ```` diagrams.
- `markdownNodes(source, { images })` compiles Markdown to compose nodes: text, lists, tables, rules, images, `MathFormula` and `Diagram`. Images come from `data:` URIs or from `options.images`. A missing or unsupported image fails with `ComposeError` `unsupportedImage`. Only `https:`, `http:`, `mailto:`, `tel:` and `#anchor` targets become PDF links.
- `ComposeOptions.conformance: "pdfa-3b"` writes PDF/A-3b output on the full engine: an sRGB ICC v2 output intent, an uncompressed XMP packet whose `pdfaid`, Dublin Core, `pdf` and `xmp` fields match the document information dictionary, a trailer `/ID`, link annotations with the print flag, appearance streams on empty signature fields, and a catalog `/AF` array that lists every embedded file.
- `ComposeAttachment.relationship` sets `/AFRelationship` (`Source`, `Data`, `Alternative`, `Supplement` or `Unspecified`; `Supplement` stays the default). Use `Data` or `Alternative` to embed the NF-e, NFS-e or DANFE XML next to its printed copy. Under PDF/A-3b, attachments without `modifiedAt` take the document creation date.
- `ascii` letterhead: the brand name drawn with monospaced characters between registration marks, with character fields that grow denser toward the top and bottom edges. It uses the `Glyphs` and `RegistrationMarks` primitives, so no WASM is added.
