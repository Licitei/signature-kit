# Vision runtime

The optional `wasm` feature exports the vision ABI from `signature_kit_vision.wasm`. Each instance owns one scratch arena shared across model handles. Free the last handle to release scratch storage. Model files and character sets are supplied separately.

## SKVM v2

The header is 48 bytes, each descriptor is 64 bytes, and the last 32 bytes contain the SHA-256 digest of the preceding bytes. The 16 graph slots are numbered from zero. Header flag `0x04` selects signed pixel normalization. Without it, pixel input uses the unit interval. `forward_chw` takes already normalized values.

Operation 10 doubles both spatial axes with half-pixel bilinear sampling and adds the tensor in the auxiliary slot. Both tensors must have the same number of channels. The lateral tensor must already have the doubled shape. This operation has no weights, kernel, stride, activation or layer flags.

Use `forward_pixels` or `forward_chw` once and borrow each output with `tensor(slot)`. The shape is height, width, channels. The pixel iterator omits internal channel padding.

## OCR

For 960-side detectors, `forward_pixels` keeps the page aspect ratio and raises the maximum side to 1280 above 2200 source pixels and 1536 above 3200. Portrait pages with a height-to-width ratio of at least 1.25, an edge autocorrelation peak of at least 0.24 and an estimated 50 or more lines use 640 × 1472 (width × height).

The detector samples local background brightness and saturation before resizing. On dim or unevenly lit low-chroma pages, `InferenceWorkspace::normalized_pixels()` borrows the corrected source in the original pixel format. For grayscale OCR, pass that slice or the original gray raster when absent to `LineScratch::prepare`. Call `LineScratch::recognize` with the recognizer and the same workspace. The returned crop and tokens share one coordinate system for `Crop::words`, including lines decoded in overlapping strips. Reuse both scratch objects across calls. The single-crop `crop_line` API retains its 1600-pixel limit.

The gray ABI performs these steps automatically. Detectors with both 7 × 7 depthwise convolution and bilinear upsample-add use the Apex box threshold, unclip ratio and merge gap (0.42, 1.48 and 0.25).

## Binary results

Upload inputs through `vision_alloc`, then release them through `vision_dealloc`. A successful `vision_load` returns a positive handle. Inference returns zero on success or a negative error code, including `-6` for exhausted scratch capacity. Read `vision_result_ptr()` and `vision_result_len()` only after success and copy the bytes before the next inference or free. Integers below are little-endian u32 and floats are little-endian f32.

| Call | Result |
| --- | --- |
| `vision_page_rgba(page, width, height, ptr, len)` | Four tensors in slot order 1–4, covering text, signature detection, orientation and layout. Each starts with three integer dimensions followed by contiguous HWC floats. |
| `vision_db_gray(det, width, height, ptr, len)` | Skew in radians, integer line count, then lines in reading order. Each line contains a confidence float and a quad. |
| `vision_ocr_gray(det, rec, width, height, ptr, len)` | Same as DB with a token list and word list appended to each line. Each list starts with its integer count. Each token contains integer class and timestep followed by confidence. Each word contains a quad. |

Gray input uses one byte per pixel. A quad contains four source-pixel coordinate pairs in TL, TR, BR, BL order. The detector and recognizer return logits in slot 0. The detector emits four subpixel channels at stride four. The recognizer uses a 48-pixel-high crop with horizontal stride four, class 0 for CTC blank and class 1 for space. Use the model's ordered charset to convert classes to text.

## Offline verification

The canonical export directory must contain the page, legacy OCR and Apex OCR SKVM models, source pixels, interpreter tensors, charset, expected text and quads. The Rust comparison uses `~/.cache/signature-kit-ml/artifacts/canonical`. Run the ABI suite against a built module with an explicit export directory.

```sh
cargo test --release -p signature-kit-vision canonical_ -- --ignored --nocapture
RUSTFLAGS="-Ctarget-feature=+simd128" cargo build -p signature-kit-vision --release --target wasm32-unknown-unknown --features wasm --locked
node crates/vision/verify-abi.mjs target/wasm32-unknown-unknown/release/signature_kit_vision.wasm "$HOME/.cache/signature-kit-ml/artifacts/canonical"
```

Each input pointer must be the start of a live upload from `vision_alloc`. The length can be shorter than the allocation for reads. Deallocation requires the original length. An invalid range returns `-3` and a failed inference clears the result.
