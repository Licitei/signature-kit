---
packages:
  "@signature-kit/engine":
    replay:
      - exit-prerelease(npm:@signature-kit/engine)
---

## OpenTelemetry spans and metrics from inside the WASM engines

The PDF, compose and parsers engines now record their internal phases (PDF open, cross-reference parsing, repair, inspection, text, render and pages, lazy feed and runs, signature preparation, optimize, merge, inflate and deflate, document digests, compose layout and paint, font subsetting and ZIP) in a fixed-size buffer inside WebAssembly. After each call the engine reads the buffer and emits child spans of the current Effect span with their real start and end times, plus the `signature_kit.wasm.span.duration` histogram and the `signature_kit.wasm.span.work` counter. Recording turns on only while a tracer other than Effect's native tracer is active and enabled for the calling fiber, so the default runtime allocates no buffer and reads no clock. Span records carry only static span ids and numeric counters, never document text, file names or certificate data. `codecs.wasm` is unchanged. `@signature-kit/engine/wasm/trace` exports the span and counter catalogs. WebAssembly modules from this release import `env.sk_trace_now`; raw callers that instantiate them must provide it.
