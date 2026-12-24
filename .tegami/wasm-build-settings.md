---
packages:
  "@signature-kit/engine":
    type: patch
---

## Smaller WASM engines, with faster parsers and signature codecs

The compiler settings of the six WASM engines were measured again and changed per engine. Every output recorded from the test suite and the benchmarks is byte-identical to the previous build, and no engine needs a newer browser.

- `signature-kit.wasm` is 10% smaller, `signature-kit-signing.wasm` 12% and `compose.wasm` 11%, with no measurable change in overall speed.
- `codecs.wasm` is 5% smaller and builds and reads signatures about 8% faster overall.
- `parsers.wasm` parses RTF about 35% faster and DOCX and XLSX about 14% faster. It is 14 KB larger.
- `compose-art.wasm` renders 5% to 15% faster, depending on the document. It is 23 KB larger.
