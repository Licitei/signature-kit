---
packages:
  "@signature-kit/engine":
    replay:
      - exit-prerelease(npm:@signature-kit/engine)
  "@signature-kit/browser":
    replay:
      - exit-prerelease(npm:@signature-kit/browser)
---

## WebAssembly boundary fixes and a smaller tools worker

- `openLazy({ pageLimit })` returns the first N pages from `inspect` and `findText` when a damaged file needs whole-file recovery. `inspect` used to read page index N, or fail with `pdfCore.PAGE_OUT_OF_RANGE`, and `findText` searched every page.
- The PDF engine rejects allocation, signing buffer and result pointers outside WebAssembly memory with `pdfCore.INVALID_RESULT` and replaces the instance. Inspection, text search, comparison and table results with missing or trailing bytes also fail with `pdfCore.INVALID_RESULT`.
- A trapped PDF instance is released as soon as its last operation ends, instead of after the idle time.
- `sha256`, `sha512` and the validation evidence of a prepared signature own their bytes, so keeping a digest no longer keeps the whole result in memory.
- Listing the signatures of a resident document reports the real input size in its tracing span.
- `scanXml` fails with `memoryExhausted` instead of `invalidOptions` when WebAssembly memory runs out.
- The tools worker no longer emits an unused 0.87 MB `signature-kit-signing.wasm`. The new `@signature-kit/engine/wasm/tools-browser` subpath exports the tools loaders without a reference to the signing engine; `@signature-kit/engine/wasm/browser` keeps its exports.
- Reads that select every page skip one allocation and one release in WebAssembly, and lazy reads load all byte ranges of a round through one buffer. Reading one page of a 200-page document lazily takes about 4% less time.
