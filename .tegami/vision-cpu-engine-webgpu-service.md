---
packages:
  "@signature-kit/engine":
    replay:
      - exit-prerelease(npm:@signature-kit/engine)
  "@signature-kit/browser":
    replay:
      - exit-prerelease(npm:@signature-kit/browser)
---

## Vision CPU backends move to the engine; WebGPU is a service

SKVM parsing, CPU inference, detection decoding and the `vision.wasm` backend now live in `@signature-kit/engine/vision-cpu`. `@signature-kit/engine/node-vision` exports `nodeVisionLayer(skvmBytes, options?, wasmUrl?)`, which runs the JavaScript CPU path or reads `vision.wasm` from a file URL. `@signature-kit/browser/vision` keeps only the WebGPU backend and the browser layers.

Breaking changes in `@signature-kit/browser/vision`:

- WebGPU comes from the new `WebGpu` service. Provide `WebGpu.layerNavigator` (it reads `navigator.gpu` and reports no adapter when WebGPU is missing) or `WebGpu.layer(provider)`. `visionDetectorWebGpuLayer` requires `WebGpu`. `visionDetectorBrowserLayer` uses it when provided and runs on the CPU otherwise.
- The third argument of `visionDetectorBrowserLayer` and `visionDetectorCpuLayer` is the compiled `vision.wasm` module instead of a `{ gpu, wasmModule }` bag, and the `VisionBrowserRuntime` type is removed. `visionDetectorWebGpuLayer` no longer takes a third argument; its GPU comes from `WebGpu`.
- `parseSkvmModel`, `inferSkvmChwCpu`, `inferSkvmSlotChwCpu`, `decodeSkvmDetections`, `decodeSkvmOrientation`, `VisionDetectorOptionsSchema`, `VisionBackendSelectionSchema` and the `VisionDetectorOptions` and `VisionBackendSelection` types are imported from `@signature-kit/engine/vision-cpu`.

Fixes:

- A lost WebGPU device is observed. Auto mode falls back to the CPU and forced WebGPU fails with `vision.BACKEND_UNAVAILABLE`.
- `vision.wasm` pointers and lengths are read as unsigned 32-bit values, every upload is released on every exit, and a trapped instance is discarded and rebuilt on the next page.
- `vision.wasm` results are bounds-checked against memory and must hold exactly the declared records. Unknown class ids, non-finite values and out-of-range values fail with `vision.INFERENCE_FAILED` instead of being skipped or truncated. Class 3 maps to `stampObstacle`.
- The `vision.wasm` exports are checked for arity as well as presence.
- `maxDetections` is bounded to the unsigned 32-bit range on every backend, and vision page indices are bounded to the WASM page index range.
- Schema failures on vision options, page input, results and exports carry `schemaName` and `issueMessage` on `VisionError` and keep the localized message.
