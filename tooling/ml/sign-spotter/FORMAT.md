# `.skvm` v1 — SignatureKit Vision Model Binary Format

`.skvm` (SignatureKit Vision Model) is a minimal, fixed-layout, zero-external-runtime binary weight format designed for browser Web Worker inference via:

1. **WebGPU (WGSL compute shaders)** when GPU acceleration is available, and
2. **Pure-Rust zero-dependency WASM CPU** fallback when running on CPU only.

BatchNorm parameters are folded into convolution weights and biases at export time (`export_skvm.py`), and all convolution/linear weights are stored as **per-channel symmetric INT8** with `f32` per-channel scales and `f32` biases. Consequently, both the WGSL and Rust WASM runtimes require only **4 tiny kernels**:

- `dwconv3x3_relu6` (op `1`)
- `pwconv1x1_relu6` (op `2`)
- `gap_linear` (op `3`)
- `head_decode` (op `4`)

---

## Byte Order & Alignment

- All multi-byte integers and IEEE-754 floats are **little-endian**.
- Every tensor payload chunk (`weights`, `scales`, `bias`) starts on a **16-byte aligned** file offset (zero-padded with `0x00`) so WebGPU storage buffers and WASM `v128` SIMD loads require zero unaligned copies.

---

## File Layout

```text
+--------------------------------------------------+  offset 0
| Header (48 bytes)                                |
+--------------------------------------------------+  offset 48
| Layer Descriptor Table (num_layers * 48 bytes)   |
+--------------------------------------------------+  aligned to 16 bytes
| Tensor Payload (16-byte aligned chunks)          |
|   per layer:                                     |
|     - weights: i8[out_c * in_per_grp * kh * kw]  |
|     - scales:  f32[out_c]                        |
|     - bias:    f32[out_c]                        |
+--------------------------------------------------+  file_len - 32
| Integrity Footer: SHA-256 (32 raw bytes)         |
+--------------------------------------------------+  file_len
```

---

## Header (48 bytes)

| Offset | Size | Type    | Field              | Description                                                       |
| ------ | ---- | ------- | ------------------ | ----------------------------------------------------------------- |
| `0`    | `4`  | `bytes` | `magic`            | ASCII `b"SKVM"` (`0x53 0x4B 0x56 0x4D`)                           |
| `4`    | `4`  | `u32`   | `version`          | Format version (`1`)                                              |
| `8`    | `4`  | `u32`   | `model_kind`       | `1` = `sign_spotter_v1`                                           |
| `12`   | `4`  | `u32`   | `input_width`      | Model input width in pixels (`512`)                               |
| `16`   | `4`  | `u32`   | `input_height`     | Model input height in pixels (`512`)                              |
| `20`   | `4`  | `u32`   | `input_channels`   | Input channels (`3`, RGB normalized `[0, 1]` or ImageNet scaled)  |
| `24`   | `4`  | `u32`   | `num_classes`      | Detection classes (`4`)                                           |
| `28`   | `4`  | `u32`   | `num_orientations` | Orientation classes (`4` -> `0, 90, 180, 270`)                    |
| `32`   | `4`  | `u32`   | `det_stride`       | Detection grid downsampling stride (`16` -> `32x32` grid)         |
| `36`   | `4`  | `u32`   | `num_layers`       | Number of entries in the Layer Descriptor Table                   |
| `40`   | `4`  | `u32`   | `flags`            | Bit `0`: `BN_FOLDED` (`1`); Bit `1`: `SYM_PER_CHANNEL_INT8` (`2`) |
| `44`   | `4`  | `u32`   | `reserved`         | Must be `0`                                                       |

### Detection Classes (`sign_spotter_v1`)

| Class ID | Name                 | Maps to `VisionDetectionKind` |
| -------- | -------------------- | ----------------------------- |
| `0`      | `signature_slot`     | `"signatureSlot"`             |
| `1`      | `existing_signature` | `"existingSignature"`         |
| `2`      | `rubric_zone`        | `"rubricZone"`                |
| `3`      | `stamp_obstacle`     | `"stampObstacle"`             |

### Orientation Classes

| Index | Degrees |
| ----- | ------- |
| `0`   | `0`     |
| `1`   | `90`    |
| `2`   | `180`   |
| `3`   | `270`   |

---

## Layer Descriptor Table (`48 bytes` per layer)

| Offset | Size | Type  | Field            | Description                                                       |
| ------ | ---- | ----- | ---------------- | ----------------------------------------------------------------- |
| `0`    | `1`  | `u8`  | `op`             | `1`=DWCONV3X3, `2`=PWCONV1X1, `3`=GAP_LINEAR, `4`=HEAD_DECODE     |
| `1`    | `1`  | `u8`  | `activation`     | `0`=NONE, `1`=RELU6, `2`=SIGMOID                                  |
| `2`    | `1`  | `u8`  | `stride`         | Spatial stride (`1` or `2`; `0` for `GAP_LINEAR` / `HEAD_DECODE`) |
| `3`    | `1`  | `u8`  | `flags`          | Bit `0`: `RESIDUAL_ADD` (add input tensor to layer output)        |
| `4`    | `2`  | `u16` | `in_channels`    | Input channels `C_in`                                             |
| `6`    | `2`  | `u16` | `out_channels`   | Output channels `C_out`                                           |
| `8`    | `2`  | `u16` | `kernel_h`       | Kernel height (`3`, `1`, or `0`)                                  |
| `10`   | `2`  | `u16` | `kernel_w`       | Kernel width (`3`, `1`, or `0`)                                   |
| `12`   | `4`  | `u32` | `weights_offset` | Byte offset from file start (`0` if op has no weights)            |
| `16`   | `4`  | `u32` | `weights_len`    | Number of `i8` bytes                                              |
| `20`   | `4`  | `u32` | `scales_offset`  | Byte offset from file start (`0` if op has no scales)             |
| `24`   | `4`  | `u32` | `scales_len`     | Number of `f32` elements (`out_channels`)                         |
| `28`   | `4`  | `u32` | `bias_offset`    | Byte offset from file start (`0` if op has no bias)               |
| `32`   | `4`  | `u32` | `bias_len`       | Number of `f32` elements (`out_channels`)                         |
| `36`   | `4`  | `u32` | `input_slot`     | Buffer slot index read by this layer                              |
| `40`   | `4`  | `u32` | `output_slot`    | Buffer slot index written by this layer                           |
| `44`   | `4`  | `u32` | `reserved`       | Must be `0`                                                       |

### Buffer Slots

| Slot | Meaning                              |
| ---- | ------------------------------------ |
| `0`  | Main backbone activation buffer      |
| `1`  | Shared backbone output (`256x32x32`) |
| `2`  | Detection head intermediate / logits |
| `3`  | Orientation head logits (`4`)        |
| `4`  | Decoded detections output            |

---

## Quantization & BatchNorm Folding Math

### BatchNorm Folding (Export Time)

Given convolution weight $W$ and bias $b$ (default $0$) followed by `BatchNorm2d(gamma, beta, mean, var, eps)`:

$$
\alpha_c = \frac{\gamma_c}{\sqrt{\text{var}_c + \varepsilon}}
$$

$$
W^{\text{folded}}_c = W_c \cdot \alpha_c, \qquad b^{\text{folded}}_c = (b_c - \text{mean}_c) \cdot \alpha_c + \beta_c
$$

### Per-Channel Symmetric INT8 Quantization

For each output channel $c \in [0, C_{\text{out}})$:

$$
s_c = \max\!\left(\frac{\max |W^{\text{folded}}_c|}{127.0},\ 10^{-8}\right)
$$

$$
q_c = \text{clip}\!\left(\text{round}\!\left(\frac{W^{\text{folded}}_c}{s_c}\right),\ -127,\ 127\right) \in \text{int8}
$$

At inference time, dequantization is a single multiply-accumulate per output channel:

$$
y_c = b^{\text{folded}}_c + s_c \sum_{k} x_k \cdot \text{f32}(q_{c,k})
$$

---

## `head_decode` (op `4`) Semantics

The detection head outputs `num_classes + 4` channels on the `(H_g, W_g) = (32, 32)` grid:

- Channels `0 .. num_classes - 1`: center heatmap logits -> apply `sigmoid` and 3×3 max-pool peak suppression.
- Channels `num_classes + 0, num_classes + 1`: sub-cell center offsets `(dx, dy)` -> apply `sigmoid` in `[0, 1]`.
- Channels `num_classes + 2, num_classes + 3`: normalized box width/height `(w, h)` -> apply `sigmoid` in `(0, 1]`.

For each local peak `(gy, gx)` with score `p >= threshold`:

```text
cx = (gx + sigmoid(dx)) / W_g
cy = (gy + sigmoid(dy)) / H_g
w  = sigmoid(rw)
h  = sigmoid(rh)
box = [clamp(cx - w/2, 0, 1), clamp(cy - h/2, 0, 1), clamp(cx + w/2, 0, 1), clamp(cy + h/2, 0, 1)]
```

---

## Integrity Footer (32 bytes)

The final 32 bytes of every `.skvm` file store the raw SHA-256 digest of `file_bytes[0 .. file_len - 32]`.
Runtimes **must** verify this digest before loading weights and fail with `VisionError("vision.MODEL_CORRUPT")` on mismatch.
