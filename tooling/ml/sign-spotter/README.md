# SignSpotter v1 — Synthetic Dataset, ROCm Training & `.skvm` / ONNX INT8 Pipeline

Dev-only training and export tooling for SignatureKit's opt-in scanned-PDF vision detector (**SignSpotter v1**, ~0.98M params, **< 1.1 MB INT8**).
**Never published to npm.**

SignSpotter runs strictly on scanned/image-only pages (`needsOcrPages(context)` in `@signature-kit/engine/vision`) to detect:

- `signature_slot` (lines, boxes, table cells, multi-signer blocks)
- `existing_signature` (handwritten cursive strokes & digital ICP-Brasil badge stamps — treated as obstacles so `autoPlace` NEVER signs over an existing signature!)
- `rubric_zone` (corner/margin initials boxes)
- `stamp_obstacle` (cartório / protocol rubber stamps)
- `page_orientation` (`0`, `90`, `180`, `270` degrees)

For production browser Web Worker inference with **zero external ML runtime**, export to **`.skvm` v1** (`export_skvm.py`, spec in [FORMAT.md](./FORMAT.md)):

- **WebGPU (WGSL compute shaders)** when GPU is available
- **Pure-Rust zero-dependency WASM CPU** fallback when CPU only

---

## 1. AMD RX 9050 (RDNA 4) Linux ROCm Setup

Create an isolated virtual environment and install ROCm PyTorch:

```bash
python3 -m venv .venv-ml
source .venv-ml/bin/activate
pip install --upgrade pip

# PyTorch with ROCm 6.3+ (Linux AMD Radeon RX 9050 / RDNA 4)
pip install torch torchvision --index-url https://download.pytorch.org/whl/rocm6.3
pip install pillow numpy onnx onnxruntime
```

Verify ROCm visibility (`torch.cuda.is_available()` is `True` under PyTorch ROCm/HIP):

```bash
python3 -c "import torch; print(torch.__version__, torch.cuda.is_available(), torch.cuda.get_device_name(0) if torch.cuda.is_available() else 'cpu')"
```

> **Note (RDNA 4 / gfx120x):** If your distro ROCm runtime requires an architecture override before native gfx1200/gfx1201 kernels ship in your wheel, prefix training with `HSA_OVERRIDE_GFX_VERSION=12.0.0` (or the ROCm nightly wheel from `https://download.pytorch.org/whl/nightly/rocm6.4`). `train.py` automatically falls back to CPU if no GPU is detected.

---

## 2. Generate Synthetic Brazilian Procurement / Contract Dataset

Generates 512×512 PNGs + JSON (`annotations.json`) + YOLO labels (`labels/{train,val}/*.txt`, `dataset.yaml`) with realistic scanner augmentations (rotation jitter, 4-way page orientation, uneven lighting/shadow gradients, Gaussian noise, dust specks, defocus blur, and JPEG compression artifacts):

```bash
python3 tooling/ml/sign-spotter/generate_dataset.py \
  --output ~/.cache/ci-tmp/sign-spotter-data \
  --count 8000 \
  --val-ratio 0.1 \
  --seed 42
```

---

## 3. Train on AMD RX 9050 (ROCm)

Trains in minutes on RX 9050 using BF16 autocast, AdamW + cosine LR with warmup, CenterNet focal + L1 box loss, and 4-way orientation cross-entropy:

```bash
python3 tooling/ml/sign-spotter/train.py \
  --data ~/.cache/ci-tmp/sign-spotter-data \
  --output ~/.cache/ci-tmp/sign-spotter-runs \
  --epochs 40 \
  --batch-size 32 \
  --lr 3e-3
```

Checkpoints are written to `best.pt` (highest `0.7 * mAP50 + 0.3 * orient_acc`) and `last.pt`.

---

## 4. Export to `.skvm` v1 (Zero-External-Runtime WebGPU / Rust WASM)

Folds BatchNorm into Conv weights/biases, quantizes every Conv/Linear layer to per-channel symmetric INT8, aligns tensor chunks to 16 bytes, appends a 32-byte SHA-256 footer, and verifies binary read-back + forward execution:

```bash
python3 tooling/ml/sign-spotter/export_skvm.py \
  --checkpoint ~/.cache/ci-tmp/sign-spotter-runs/best.pt \
  --output ~/.cache/ci-tmp/sign-spotter-runs/sign_spotter_v1.skvm \
  --verify
```

To smoke-test `.skvm` export & verification without PyTorch installed:

```bash
python3 tooling/ml/sign-spotter/export_skvm.py \
  --init-random \
  --output ~/.cache/ci-tmp/sign_spotter_smoke.skvm \
  --verify
```

---

## 5. Optional: Export to ONNX Opset 17 + INT8 Benchmark

For cross-checking accuracy and CPU latency against `onnxruntime`:

```bash
python3 tooling/ml/sign-spotter/export_onnx.py \
  --checkpoint ~/.cache/ci-tmp/sign-spotter-runs/best.pt \
  --output-dir ~/.cache/ci-tmp/sign-spotter-onnx
```

Prints file sizes (< 2 MB target for INT8), SHA-256 checksums, and CPU p50/p95 latency.

---

## 6. Pairing with Apache-2.0 PP-OCRv4 / PP-OCRv5 Mobile Latin

In the browser Web Worker, compose `VisionDetector` (SignSpotter `.skvm`) with an Apache-2.0 **PP-OCRv4 / PP-OCRv5 Mobile Latin** `OcrEngine` through `@signature-kit/engine/vision`:

1. Call `needsOcrPages(context)` first — digital PDFs return `[]` and pay **0 ms** and **0 bytes** of ML overhead.
2. On scanned pages only, render the page to an RGBA buffer (`OcrPageInput`), run `VisionDetector.detectPage` (`.skvm` via WebGPU WGSL or Rust WASM CPU) and `OcrEngine.recognizePage` (PP-OCRv4/v5 Mobile Latin, quantized INT8).
3. Merge both results via `mergeOcrIntoPlacementContext` + `mergeVisionIntoPlacementContext` and feed the enriched `PlacementContext` straight into `autoPlace(...)`.
4. `VisionPageResult.backend` reports `"webgpu"` or `"wasm-cpu"` for client telemetry.
