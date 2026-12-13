#!/usr/bin/env python3
"""Export trained SignSpotter v1 checkpoint to ONNX opset 17 + INT8 quantization.

Also prints SHA-256 checksums and CPU latency benchmarks using onnxruntime.
"""

from __future__ import annotations

import argparse
import hashlib
import json
import time
from pathlib import Path

import numpy as np
import torch

from model_spec import INPUT_CHANNELS, INPUT_SIZE
from train import SignSpotter


def sha256_file(path: Path) -> str:
    h = hashlib.sha256()
    with path.open("rb") as f:
        for chunk in iter(lambda: f.read(1 << 20), b""):
            h.update(chunk)
    return h.hexdigest()


def benchmark_onnx(path: Path, warmup: int = 5, runs: int = 25) -> dict:
    import onnxruntime as ort

    opts = ort.SessionOptions()
    opts.intra_op_num_threads = 4
    session = ort.InferenceSession(str(path), sess_options=opts, providers=["CPUExecutionProvider"])
    dummy = np.random.rand(1, INPUT_CHANNELS, INPUT_SIZE, INPUT_SIZE).astype(np.float32)

    for _ in range(warmup):
        session.run(None, {"image": dummy})

    times_ms = []
    for _ in range(runs):
        t0 = time.perf_counter()
        outputs = session.run(None, {"image": dummy})
        times_ms.append((time.perf_counter() - t0) * 1000.0)

    return {
        "cpu_p50_ms": round(float(np.percentile(times_ms, 50)), 2),
        "cpu_p95_ms": round(float(np.percentile(times_ms, 95)), 2),
        "output_shapes": [list(o.shape) for o in outputs],
    }


def export_onnx(args: argparse.Namespace) -> None:
    model = SignSpotter()
    if args.checkpoint is not None:
        ckpt = torch.load(args.checkpoint, map_location="cpu", weights_only=True)
        state = ckpt["model_state_dict"] if "model_state_dict" in ckpt else ckpt
        model.load_state_dict(state)
    model.eval()

    args.output_dir.mkdir(parents=True, exist_ok=True)
    fp32_path = args.output_dir / "sign_spotter_fp32.onnx"
    int8_path = args.output_dir / "sign_spotter_int8.onnx"

    dummy = torch.randn(1, INPUT_CHANNELS, INPUT_SIZE, INPUT_SIZE, dtype=torch.float32)
    torch.onnx.export(
        model,
        dummy,
        str(fp32_path),
        export_params=True,
        opset_version=17,
        do_constant_folding=True,
        input_names=["image"],
        output_names=["det_map", "orient_logits"],
        dynamic_axes={"image": {0: "batch"}, "det_map": {0: "batch"}, "orient_logits": {0: "batch"}},
    )

    from onnxruntime.quantization import QuantType, quantize_dynamic

    quantize_dynamic(
        model_input=str(fp32_path),
        model_output=str(int8_path),
        weight_type=QuantType.QInt8,
    )

    report = {
        "fp32": {
            "path": str(fp32_path),
            "bytes": fp32_path.stat().st_size,
            "mib": round(fp32_path.stat().st_size / (1024.0 * 1024.0), 3),
            "sha256": sha256_file(fp32_path),
            "benchmark": benchmark_onnx(fp32_path),
        },
        "int8": {
            "path": str(int8_path),
            "bytes": int8_path.stat().st_size,
            "mib": round(int8_path.stat().st_size / (1024.0 * 1024.0), 3),
            "sha256": sha256_file(int8_path),
            "benchmark": benchmark_onnx(int8_path),
        },
    }
    print(json.dumps(report, indent=2))


def main() -> None:
    parser = argparse.ArgumentParser(description="Export SignSpotter v1 to ONNX opset 17 + INT8.")
    parser.add_argument("--checkpoint", type=Path, default=None, help="Path to trained best.pt checkpoint")
    parser.add_argument("--output-dir", type=Path, default=Path("runs/onnx"), help="Output directory")
    args = parser.parse_args()
    export_onnx(args)


if __name__ == "__main__":
    main()
