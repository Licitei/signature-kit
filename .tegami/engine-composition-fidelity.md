---
packages:
  "@signature-kit/engine":
    replay:
      - exit-prerelease(npm:@signature-kit/engine)
---

## Composition output fixes

- `richText` sets the checkbox of a task item on the same line as its text, and wrapped lines align with the text instead of the checkbox. Task lists flow like other lists, so a long item continues on the next page. A task that starts with a nested list or has no text keeps its checkbox on a line of its own, and regular items in the same list keep their bullet or number. `List` accepts `markers` to set the label of each item.
- `richText` renders images from `data:` URIs and WebP bytes. Bytes in an unsupported format, bytes without a readable header, PNG or WebP bytes that are cut off and malformed `data:` URIs now fail with `unsupportedImage` instead of disappearing from the document. An image whose bytes were never supplied is still left out. `markdownNodes` accepts WebP too.
- `data:` URIs above 64 MiB per image or 128 MiB per document fail with `invalidDocument` before they are decoded.
- An `Image`, `Photo` or dither source whose PNG has no `IEND` chunk or whose WebP is shorter than its header says fails with `unsupportedImage` instead of `composeFailed`. The check does not decode the pixels. JPEG files behave as before: one without an end marker prints, and `Image` still embeds one whose pixels are cut off.
- `fontsFor` and `withFonts` load the faces used only by a running head and the theme font of a document without text, which failed with `invalidFont` before.
- In `pdf-ui`, text styles set on `h.page` (font family, language, hyphenation, line height) also apply to headers, footers and backgrounds.
- In `pdf-ui`, repeated headings get their own destinations (`h-resumo`, `h-resumo-1`), so every table of contents entry links to its own page. When two elements set the same explicit `id`, the first keeps it and the later ones get a suffix (`resumo-1`); a link to that `id` goes to the first. `breakBefore` on a heading moves the heading and its destination together. `h.fragment` works as a table row and as a list item.
- `breakBefore` works on a page body and on children of columns, rows, lists, tables and kept-together stacks. It was ignored or failed with "Page breaks must be inside a flowing stack". A list with a background, border, padding or horizontal margin moves whole.
- The signature badge no longer prints the CPF or CNPJ suffix of the certificate common name next to the masked document, and an e-CPF badge shows the CPF even when the certificate also names a company.
- `autoPlace` compares form fields and text lines in the same coordinates on rotated pages, so a line far from a field is no longer discarded.
- `Sparkline` accepts palette tokens such as `ink`, and `SparklineSchema` rejects malformed colors. Multi-decade time axes no longer start with a tick outside the plot.
- Markdown composed with a branded letterhead keeps the brand colors when `options.theme` overrides only some fields.
- Composing an already decoded document over RPC validates the tree once instead of twice. Requests are encoded in place: documents with large attachments use one buffer instead of two.
- `parseMarkdown` no longer searches again for a closer that does not exist ahead. In 50 KB of a repeated pattern, `[a](b` went from about 1.2 s to 10 ms, `www.-(` from about 4 s to 5 ms, a heading with a long run of spaces from 2.2 s to under 1 ms, and backtick runs after backslashes from about 220 ms to 20 ms. Ordinary documents change little: 943 KB of this repository's documentation takes about 29 ms instead of 31 ms.
- Markdown fails with `invalidDocument` when quotes and lists, or emphasis, links and images, nest more than 48 levels, and when its tables add up to more than 500,000 cells, counting the empty cells of short rows. Deep nesting overflowed the stack before. `markdownNodes`, `markdownToPdf` and `composeDocumentInput` return the error; `parseMarkdown` throws it. Inline math nested deeper than 48 groups prints the rest of its source.
- `markdownNodes` checks a link target and loads an image once per document instead of once per use. In 50 KB, 6,000 references to one 25 KB target went from more than 2 s to about 40 ms.
- A node with more than 100,000 children, or a text or list with more than 10,000 runs or items, fails with `invalidDocument` and a reason that names the count. It failed with "Invalid compose request" before, and more than about 120,000 blocks in `h.fragment` overflowed the stack.
- A Markdown table with many short rows composes faster: 1,000 one-cell rows under a 100-column header went from 3.9 s to 145 ms, with the same PDF.
- `markdownNodes` and `pdf-ui` assign ids to many repeated headings faster: 10,000 identical ones (40 KB) went from about 3.6 s to 70 ms. Long headings that share a prefix no longer slow it down.
- `autoPlace` is faster on pages with many ruled lines. On an 8-column table it went from about 40 ms to 13 ms at 160 rows and from over 100 ms to about 30 ms at 320 rows, with identical placements. Pages with few lines change little.
