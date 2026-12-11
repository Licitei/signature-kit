#!/usr/bin/env python3
"""Export SignSpotter v1 to .skvm v1 (SignatureKit Vision Model) INT8 binary format.

Folds BatchNorm into Conv weights/biases, quantizes all Conv/Linear weights to
per-channel symmetric INT8, aligns every tensor chunk to 16 bytes, and appends a
32-byte SHA-256 integrity footer.

Supports:
  - Exporting a trained PyTorch checkpoint (--checkpoint path/to/best.pt)
  - Exporting a freshly initialized SignSpotter model (--init-random) with NumPy alone
    for CI/format smoke tests without requiring PyTorch.
  - Full binary read-back verification (--verify), including SHA-256 validation,
    descriptor checks, and a quantized forward-pass sanity check.
"""

from __future__ import annotations

import argparse
import hashlib
import json
import struct
from dataclasses import dataclass
from pathlib import Path
from typing import Dict, List, Tuple

import numpy as np

from model_spec import (
    ACT_RELU6,
    DET_STRIDE,
    HEADER_FLAG_BN_FOLDED,
    HEADER_FLAG_SYM_PER_CHANNEL_INT8,
    INPUT_CHANNELS,
    INPUT_SIZE,
    LAYER_FLAG_RESIDUAL_ADD,
    NUM_CLASSES,
    NUM_ORIENTATIONS,
    OP_DWCONV3X3,
    OP_GAP_LINEAR,
    OP_HEAD_DECODE,
    OP_PWCONV1X1,
    SKVM_MAGIC,
    SKVM_MODEL_KIND_SIGN_SPOTTER_V1,
    SKVM_VERSION,
    SLOT_BACKBONE,
    SLOT_DET_HEAD,
    SLOT_MAIN,
    SLOT_ORIENT_OUT,
    LayerSpec,
    build_sign_spotter_specs,
    count_model_parameters,
    fold_batchnorm_numpy,
    quantize_per_channel_int8,
    weight_shape_for_layer,
)

HEADER_FORMAT = "<4s11I"
HEADER_SIZE = struct.calcsize(HEADER_FORMAT)
LAYER_FORMAT = "<BBBBHHHH9I"
LAYER_SIZE = struct.calcsize(LAYER_FORMAT)
ALIGN_BYTES = 16
SHA256_SIZE = 32

assert HEADER_SIZE == 48, f"Expected 48-byte header, got {HEADER_SIZE}"
assert LAYER_SIZE == 48, f"Expected 48-byte layer descriptor, got {LAYER_SIZE}"


@dataclass(frozen=True)
class QuantizedLayer:
    spec: LayerSpec
    weights: np.ndarray | None
    scales: np.ndarray | None
    bias: np.ndarray | None


def _pad_to_16(buf: bytearray) -> None:
    rem = len(buf) % ALIGN_BYTES
    if rem != 0:
        buf.extend(b"\x00" * (ALIGN_BYTES - rem))


def init_random_layers(specs: Tuple[LayerSpec, ...], seed: int = 1337) -> List[QuantizedLayer]:
    """Build freshly initialized SignSpotter layers with simulated BN folding + INT8 quant."""
    rng = np.random.default_rng(seed)
    layers: List[QuantizedLayer] = []
    for spec in specs:
        shape = weight_shape_for_layer(spec)
        if not shape:
            layers.append(QuantizedLayer(spec=spec, weights=None, scales=None, bias=None))
            continue

        fan_in = max(1, int(np.prod(shape[1:])))
        std = float(np.sqrt(2.0 / fan_in))
        weight = rng.normal(0.0, std, size=shape).astype(np.float32)
        bias = np.zeros((spec.out_channels,), dtype=np.float32)

        if spec.has_bn:
            mean = rng.normal(0.0, 0.05, size=(spec.out_channels,)).astype(np.float32)
            var = rng.uniform(0.8, 1.2, size=(spec.out_channels,)).astype(np.float32)
            gamma = rng.uniform(0.9, 1.1, size=(spec.out_channels,)).astype(np.float32)
            beta = rng.normal(0.0, 0.02, size=(spec.out_channels,)).astype(np.float32)
            folded_w, folded_b = fold_batchnorm_numpy(weight, None, mean, var, gamma, beta)
        else:
            folded_w, folded_b = weight, bias

        q_w, scales = quantize_per_channel_int8(folded_w)
        layers.append(QuantizedLayer(spec=spec, weights=q_w, scales=scales, bias=folded_b))
    return layers


def extract_from_checkpoint(checkpoint_path: Path, specs: Tuple[LayerSpec, ...]) -> List[QuantizedLayer]:
    import torch

    ckpt = torch.load(checkpoint_path, map_location="cpu", weights_only=True)
    state = ckpt["model_state_dict"] if "model_state_dict" in ckpt else ckpt
    layers: List[QuantizedLayer] = []

    for spec in specs:
        if spec.op == OP_HEAD_DECODE:
            layers.append(QuantizedLayer(spec=spec, weights=None, scales=None, bias=None))
            continue

        w = state[f"layers.{spec.name}.weight"].detach().cpu().numpy().astype(np.float32)
        b_key = f"layers.{spec.name}.bias"
        b = state[b_key].detach().cpu().numpy().astype(np.float32) if b_key in state else None

        if spec.has_bn:
            prefix = f"bns.{spec.name}"
            folded_w, folded_b = fold_batchnorm_numpy(
                w,
                b,
                state[f"{prefix}.running_mean"].detach().cpu().numpy(),
                state[f"{prefix}.running_var"].detach().cpu().numpy(),
                state[f"{prefix}.weight"].detach().cpu().numpy(),
                state[f"{prefix}.bias"].detach().cpu().numpy(),
            )
        else:
            folded_w = w
            folded_b = np.zeros((spec.out_channels,), dtype=np.float32) if b is None else b

        q_w, scales = quantize_per_channel_int8(folded_w)
        layers.append(QuantizedLayer(spec=spec, weights=q_w, scales=scales, bias=folded_b))
    return layers


def serialize_skvm(layers: List[QuantizedLayer]) -> Tuple[bytes, str]:
    num_layers = len(layers)
    table_end = HEADER_SIZE + num_layers * LAYER_SIZE
    payload_start = ((table_end + ALIGN_BYTES - 1) // ALIGN_BYTES) * ALIGN_BYTES

    payload = bytearray()
    descriptors: List[bytes] = []

    for item in layers:
        spec = item.spec
        w_off = w_len = s_off = s_len = b_off = b_len = 0

        if item.weights is not None and item.scales is not None and item.bias is not None:
            _pad_to_16(payload)
            w_off = payload_start + len(payload)
            w_bytes = np.ascontiguousarray(item.weights, dtype=np.int8).tobytes()
            w_len = len(w_bytes)
            payload.extend(w_bytes)

            _pad_to_16(payload)
            s_off = payload_start + len(payload)
            s_bytes = np.ascontiguousarray(item.scales, dtype="<f4").tobytes()
            s_len = int(item.scales.size)
            payload.extend(s_bytes)

            _pad_to_16(payload)
            b_off = payload_start + len(payload)
            b_bytes = np.ascontiguousarray(item.bias, dtype="<f4").tobytes()
            b_len = int(item.bias.size)
            payload.extend(b_bytes)

        layer_flags = LAYER_FLAG_RESIDUAL_ADD if spec.residual else 0
        kh = spec.kernel_size if spec.op in (OP_DWCONV3X3, OP_PWCONV1X1) else 0
        kw = kh
        desc = struct.pack(
            LAYER_FORMAT,
            spec.op,
            spec.activation,
            spec.stride,
            layer_flags,
            spec.in_channels,
            spec.out_channels,
            kh,
            kw,
            w_off,
            w_len,
            s_off,
            s_len,
            b_off,
            b_len,
            spec.input_slot,
            spec.output_slot,
            0,
        )
        descriptors.append(desc)

    header = struct.pack(
        HEADER_FORMAT,
        SKVM_MAGIC,
        SKVM_VERSION,
        SKVM_MODEL_KIND_SIGN_SPOTTER_V1,
        INPUT_SIZE,
        INPUT_SIZE,
        INPUT_CHANNELS,
        NUM_CLASSES,
        NUM_ORIENTATIONS,
        DET_STRIDE,
        num_layers,
        HEADER_FLAG_BN_FOLDED | HEADER_FLAG_SYM_PER_CHANNEL_INT8,
        0,
    )

    body = bytearray()
    body.extend(header)
    for desc in descriptors:
        body.extend(desc)
    if len(body) < payload_start:
        body.extend(b"\x00" * (payload_start - len(body)))
    body.extend(payload)

    digest = hashlib.sha256(body).digest()
    body.extend(digest)
    return bytes(body), digest.hex()


def read_and_verify_skvm(path: Path, run_forward: bool = True) -> Dict[str, object]:
    data = path.read_bytes()
    if len(data) < HEADER_SIZE + SHA256_SIZE:
        raise ValueError(f"SKVM file too small: {len(data)} bytes")

    body = data[:-SHA256_SIZE]
    footer = data[-SHA256_SIZE:]
    expected_digest = hashlib.sha256(body).digest()
    if footer != expected_digest:
        raise ValueError("SKVM SHA-256 integrity footer mismatch")

    (
        magic,
        version,
        model_kind,
        in_w,
        in_h,
        in_c,
        num_classes,
        num_orientations,
        det_stride,
        num_layers,
        flags,
        reserved,
    ) = struct.unpack_from(HEADER_FORMAT, body, 0)

    if magic != SKVM_MAGIC:
        raise ValueError(f"Invalid magic: {magic!r}")
    if version != SKVM_VERSION:
        raise ValueError(f"Unsupported version: {version}")
    if model_kind != SKVM_MODEL_KIND_SIGN_SPOTTER_V1:
        raise ValueError(f"Unknown model kind: {model_kind}")
    if reserved != 0:
        raise ValueError(f"Non-zero reserved header field: {reserved}")

    parsed_layers: List[Dict[str, object]] = []
    total_int8_weights = 0
    for idx in range(num_layers):
        offset = HEADER_SIZE + idx * LAYER_SIZE
        (
            op,
            activation,
            stride,
            layer_flags,
            in_ch,
            out_ch,
            kh,
            kw,
            w_off,
            w_len,
            s_off,
            s_len,
            b_off,
            b_len,
            in_slot,
            out_slot,
            layer_res,
        ) = struct.unpack_from(LAYER_FORMAT, body, offset)

        if layer_res != 0:
            raise ValueError(f"Layer {idx} has non-zero reserved field")

        weights = scales = bias = None
        if w_len > 0:
            if w_off % ALIGN_BYTES != 0 or s_off % ALIGN_BYTES != 0 or b_off % ALIGN_BYTES != 0:
                raise ValueError(f"Layer {idx} has unaligned tensor offset")
            weights = np.frombuffer(body, dtype=np.int8, count=w_len, offset=w_off)
            scales = np.frombuffer(body, dtype="<f4", count=s_len, offset=s_off)
            bias = np.frombuffer(body, dtype="<f4", count=b_len, offset=b_off)
            if scales.size != out_ch or bias.size != out_ch:
                raise ValueError(f"Layer {idx} scale/bias length mismatch")
            if not np.all(np.isfinite(scales)) or not np.all(np.isfinite(bias)):
                raise ValueError(f"Layer {idx} contains non-finite scale or bias")
            total_int8_weights += w_len

        parsed_layers.append(
            {
                "op": op,
                "activation": activation,
                "stride": stride,
                "residual": bool(layer_flags & LAYER_FLAG_RESIDUAL_ADD),
                "in_ch": in_ch,
                "out_ch": out_ch,
                "kh": kh,
                "kw": kw,
                "in_slot": in_slot,
                "out_slot": out_slot,
                "weights": weights,
                "scales": scales,
                "bias": bias,
            }
        )

    forward_shapes: Dict[str, List[int]] = {}
    if run_forward:
        # Run a fast quantized forward check at 64x64 (stride-16 -> 4x4 grid) to prove every kernel
        # executes end-to-end with finite outputs and exact slot transitions.
        x = np.full((in_c, 64, 64), 0.5, dtype=np.float32)
        slots: Dict[int, np.ndarray] = {SLOT_MAIN: x}
        for layer in parsed_layers:
            op = int(layer["op"])
            if op == OP_HEAD_DECODE:
                continue
            inp = slots[int(layer["in_slot"])]
            out_ch = int(layer["out_ch"])
            in_ch = int(layer["in_ch"])
            stride = int(layer["stride"])
            scales = layer["scales"]
            bias = layer["bias"]
            q_w = layer["weights"]
            assert isinstance(scales, np.ndarray) and isinstance(bias, np.ndarray) and isinstance(q_w, np.ndarray)

            if op == OP_DWCONV3X3:
                c, h, w = inp.shape
                w_f = q_w.reshape(c, 3, 3).astype(np.float32) * scales[:, None, None]
                padded = np.pad(inp, ((0, 0), (1, 1), (1, 1)), mode="constant")
                oh = (h + stride - 1) // stride
                ow = (w + stride - 1) // stride
                out = np.zeros((c, oh, ow), dtype=np.float32)
                for ky in range(3):
                    for kx in range(3):
                        patch = padded[:, ky : ky + oh * stride : stride, kx : kx + ow * stride : stride]
                        out += patch * w_f[:, ky, kx][:, None, None]
                out += bias[:, None, None]
            elif op == OP_PWCONV1X1:
                sub = inp[:, ::stride, ::stride] if stride > 1 else inp
                w_f = q_w.reshape(out_ch, in_ch).astype(np.float32) * scales[:, None]
                out = np.tensordot(w_f, sub, axes=([1], [0])) + bias[:, None, None]
            elif op == OP_GAP_LINEAR:
                gap = inp.mean(axis=(1, 2))
                w_f = q_w.reshape(out_ch, in_ch).astype(np.float32) * scales[:, None]
                out = w_f @ gap + bias
            else:
                raise ValueError(f"Unknown op {op}")

            if bool(layer["residual"]):
                out = out + inp
            if int(layer["activation"]) == ACT_RELU6:
                out = np.clip(out, 0.0, 6.0)
            if not np.all(np.isfinite(out)):
                raise ValueError("Non-finite output in quantized forward pass")
            slots[int(layer["out_slot"])] = out.astype(np.float32)

        forward_shapes = {
            "backbone": list(slots[SLOT_BACKBONE].shape),
            "det_map": list(slots[SLOT_DET_HEAD].shape),
            "orient_logits": list(slots[SLOT_ORIENT_OUT].shape),
        }

    return {
        "file_bytes": len(data),
        "sha256": expected_digest.hex(),
        "version": version,
        "model_kind": model_kind,
        "input": [in_c, in_h, in_w],
        "num_classes": num_classes,
        "num_orientations": num_orientations,
        "det_stride": det_stride,
        "num_layers": num_layers,
        "flags": flags,
        "total_int8_weights": total_int8_weights,
        "forward_shapes": forward_shapes,
    }


def main() -> None:
    parser = argparse.ArgumentParser(description="Export SignSpotter v1 to .skvm v1 binary INT8 format.")
    source = parser.add_mutually_exclusive_group(required=True)
    source.add_argument("--checkpoint", type=Path, help="Path to trained PyTorch .pt checkpoint")
    source.add_argument(
        "--init-random",
        action="store_true",
        help="Initialize a fresh SignSpotter model with NumPy (for smoke tests without PyTorch)",
    )
    parser.add_argument("--output", type=Path, required=True, help="Output .skvm file path")
    parser.add_argument("--seed", type=int, default=1337, help="Seed for --init-random")
    parser.add_argument("--verify", action="store_true", help="Read back and verify the exported .skvm binary")
    args = parser.parse_args()

    specs = build_sign_spotter_specs()
    param_count = count_model_parameters(specs)

    if args.init_random:
        layers = init_random_layers(specs, seed=args.seed)
    else:
        layers = extract_from_checkpoint(args.checkpoint, specs)

    raw_bytes, sha256_hex = serialize_skvm(layers)
    args.output.parent.mkdir(parents=True, exist_ok=True)
    args.output.write_bytes(raw_bytes)

    summary: Dict[str, object] = {
        "output": str(args.output),
        "param_count": param_count,
        "file_bytes": len(raw_bytes),
        "file_mib": round(len(raw_bytes) / (1024.0 * 1024.0), 3),
        "sha256": sha256_hex,
    }
    if args.verify:
        summary["verified"] = read_and_verify_skvm(args.output, run_forward=True)

    print(json.dumps(summary, indent=2))


if __name__ == "__main__":
    main()
