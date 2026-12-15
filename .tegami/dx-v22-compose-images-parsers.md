---
packages:
  "@signature-kit/engine":
    replay:
      - exit-prerelease(npm:@signature-kit/engine)
---

## Compose blocks, image loading, rich-text images, font families and spreadsheet matrices

- `@signature-kit/engine/compose` exports `mergeStyles` (`cx` stays as an alias) and `ComposeNode` builders for `SignatureBlock`, `PageCount`, `PageFooter` and `Facts` (`columns`, `layout: "stacked" | "inline"`, per-fact `hint`, `itemStyle`, `labelStyle`, `valueStyle`, `hintStyle`). The `pdf-blocks`, `pdf-models` and letterhead view helpers now render through these builders. `DataTable` can expand each row into several table rows with `fragments`, columns choose `repeat: "all" | "first" | "last"` or `renderFragment`, `rowStyle` receives fragment metadata, and `headerRowStyle` and `footer` rows are available. Tables without `fragments` render as before.
- `renderLetterhead` (`pdf-letterheads`) and `renderLetterheadPromise` (`promise`) build a letterhead document from `body`, `beforeFooter` and `footer` nodes. `Letterhead` accepts `footer`, which is placed in the footer band of every design, including `customImage` without a brand. `BrandLogo` may omit `width` and `height`: they are read from the PNG, JPEG or WebP header. `maxWidth` and `maxHeight` cap the logo box.
- `pdf-images` exports `readImageDimensions`, `readImage` and `loadImage`. `loadImage` accepts bytes, a `Blob`, an http(s), data or blob URL, or an async loader, through `HttpClient`. The Promise entry points are `readImagePromise` and `loadImagePromise(source, { signal })`.
- Rich text keeps inline images in paragraphs and headings instead of dropping them, accepts a document, a single node or an array of nodes, and adds `plainTextBullets` to turn typed `•`, `-`, `*` or `–` lines into lists. `richText` and `markdownNodes` take an optional batch image resolver. `richTextNodesPromise` and `markdownNodesPromise` accept `resolveImages(sources)`, which is called once with every unique image source in the tree.
- `fonts` exports `loadFontFamily` and `createFontFamily({ family, faces })`. Faces load from URLs, bytes or async loaders. Concurrent `load` calls share one request per face, and a failed load is retried on the next call. `promise` exports a `createFontFamily` that returns `{ load(): Promise<ComposeFont[]> }`.
- `writeXlsx` also accepts matrix sheets (`rows: (string | number | boolean | null | undefined | XlsxCellValue)[][]`), and `mergedRanges` accepts plain references. `xlsxRows(sheet, { values: "text" | "raw", empty })` returns a sheet as a 2D array with sparse cells kept at their row and column positions. `zipCreate` accepts `{ name, data }` entries with bytes or UTF-8 text, and the Promise client also accepts `Blob` data. The Promise `parseCsv` accepts a string, and `writeCsv` returns text with `output: "text"`.
