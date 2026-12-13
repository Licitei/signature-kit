"""Shared SignSpotter architecture specification and .skvm v1 math helpers.

Kept free of PyTorch imports so dataset verification, .skvm export smoke tests,
and binary read-back validation run with NumPy alone.
"""

from __future__ import annotations

from dataclasses import dataclass
from typing import Tuple

import numpy as np

SKVM_MAGIC = b"SKVM"
SKVM_VERSION = 1
SKVM_MODEL_KIND_SIGN_SPOTTER_V1 = 1

OP_DWCONV3X3 = 1
OP_PWCONV1X1 = 2
OP_GAP_LINEAR = 3
OP_HEAD_DECODE = 4

ACT_NONE = 0
ACT_RELU6 = 1
ACT_SIGMOID = 2

HEADER_FLAG_BN_FOLDED = 1 << 0
HEADER_FLAG_SYM_PER_CHANNEL_INT8 = 1 << 1

LAYER_FLAG_RESIDUAL_ADD = 1 << 0

SLOT_MAIN = 0
SLOT_BACKBONE = 1
SLOT_DET_HEAD = 2
SLOT_ORIENT_OUT = 3
SLOT_DET_OUT = 4

INPUT_SIZE = 512
INPUT_CHANNELS = 3
DET_STRIDE = 16
GRID_SIZE = INPUT_SIZE // DET_STRIDE

DETECTION_CLASSES: Tuple[str, ...] = (
    "signature_slot",
    "existing_signature",
    "rubric_zone",
    "stamp_obstacle",
)
ORIENTATION_DEGREES: Tuple[int, ...] = (0, 90, 180, 270)
NUM_CLASSES = len(DETECTION_CLASSES)
NUM_ORIENTATIONS = len(ORIENTATION_DEGREES)


@dataclass(frozen=True)
class LayerSpec:
    name: str
    op: int
    in_channels: int
    out_channels: int
    kernel_size: int
    stride: int
    activation: int
    residual: bool
    input_slot: int
    output_slot: int
    has_bn: bool = True


def build_sign_spotter_specs(
    num_classes: int = NUM_CLASSES,
    num_orientations: int = NUM_ORIENTATIONS,
) -> Tuple[LayerSpec, ...]:
    """Return the canonical SignSpotter v1 layer graph (~0.98M params, <1.05 MB INT8).

    Every parameterized layer maps strictly to DWCONV3X3, PWCONV1X1, or GAP_LINEAR
    so WebGPU WGSL and Rust WASM runtimes only implement 4 tiny kernels.
    """
    specs = [
        # Stem: 3x512x512 -> 32x256x256
        LayerSpec("stem_dw", OP_DWCONV3X3, 3, 3, 3, 1, ACT_RELU6, False, SLOT_MAIN, SLOT_MAIN),
        LayerSpec("stem_pw", OP_PWCONV1X1, 3, 32, 1, 2, ACT_RELU6, False, SLOT_MAIN, SLOT_MAIN),
        # Stage 1: 32x256x256 -> 64x128x128
        LayerSpec("s1_b0_dw", OP_DWCONV3X3, 32, 32, 3, 2, ACT_RELU6, False, SLOT_MAIN, SLOT_MAIN),
        LayerSpec("s1_b0_pw", OP_PWCONV1X1, 32, 64, 1, 1, ACT_RELU6, False, SLOT_MAIN, SLOT_MAIN),
        LayerSpec("s1_b1_dw", OP_DWCONV3X3, 64, 64, 3, 1, ACT_RELU6, False, SLOT_MAIN, SLOT_MAIN),
        LayerSpec("s1_b1_pw", OP_PWCONV1X1, 64, 64, 1, 1, ACT_RELU6, True, SLOT_MAIN, SLOT_MAIN),
        # Stage 2: 64x128x128 -> 128x64x64
        LayerSpec("s2_b0_dw", OP_DWCONV3X3, 64, 64, 3, 2, ACT_RELU6, False, SLOT_MAIN, SLOT_MAIN),
        LayerSpec("s2_b0_pw", OP_PWCONV1X1, 64, 128, 1, 1, ACT_RELU6, False, SLOT_MAIN, SLOT_MAIN),
        LayerSpec("s2_b1_dw", OP_DWCONV3X3, 128, 128, 3, 1, ACT_RELU6, False, SLOT_MAIN, SLOT_MAIN),
        LayerSpec("s2_b1_pw", OP_PWCONV1X1, 128, 128, 1, 1, ACT_RELU6, True, SLOT_MAIN, SLOT_MAIN),
        LayerSpec("s2_b2_dw", OP_DWCONV3X3, 128, 128, 3, 1, ACT_RELU6, False, SLOT_MAIN, SLOT_MAIN),
        LayerSpec("s2_b2_pw", OP_PWCONV1X1, 128, 128, 1, 1, ACT_RELU6, True, SLOT_MAIN, SLOT_MAIN),
        # Stage 3: 128x64x64 -> 256x32x32 (stride 16)
        LayerSpec("s3_b0_dw", OP_DWCONV3X3, 128, 128, 3, 2, ACT_RELU6, False, SLOT_MAIN, SLOT_MAIN),
        LayerSpec("s3_b0_pw", OP_PWCONV1X1, 128, 256, 1, 1, ACT_RELU6, False, SLOT_MAIN, SLOT_MAIN),
        LayerSpec("s3_b1_dw", OP_DWCONV3X3, 256, 256, 3, 1, ACT_RELU6, False, SLOT_MAIN, SLOT_MAIN),
        LayerSpec("s3_b1_pw", OP_PWCONV1X1, 256, 256, 1, 1, ACT_RELU6, True, SLOT_MAIN, SLOT_MAIN),
        LayerSpec("s3_b2_dw", OP_DWCONV3X3, 256, 256, 3, 1, ACT_RELU6, False, SLOT_MAIN, SLOT_MAIN),
        LayerSpec("s3_b2_pw", OP_PWCONV1X1, 256, 256, 1, 1, ACT_RELU6, True, SLOT_MAIN, SLOT_MAIN),
        LayerSpec("s3_b3_dw", OP_DWCONV3X3, 256, 256, 3, 1, ACT_RELU6, False, SLOT_MAIN, SLOT_MAIN),
        LayerSpec("s3_b3_pw", OP_PWCONV1X1, 256, 256, 1, 1, ACT_RELU6, True, SLOT_MAIN, SLOT_MAIN),
        # Stage 4: wide context refinement at 32x32 -> shared SLOT_BACKBONE (256x32x32)
        LayerSpec("s4_b0_dw", OP_DWCONV3X3, 256, 256, 3, 1, ACT_RELU6, False, SLOT_MAIN, SLOT_MAIN),
        LayerSpec("s4_b0_pw", OP_PWCONV1X1, 256, 384, 1, 1, ACT_RELU6, False, SLOT_MAIN, SLOT_MAIN),
        LayerSpec("s4_b1_dw", OP_DWCONV3X3, 384, 384, 3, 1, ACT_RELU6, False, SLOT_MAIN, SLOT_MAIN),
        LayerSpec("s4_b1_pw", OP_PWCONV1X1, 384, 384, 1, 1, ACT_RELU6, True, SLOT_MAIN, SLOT_MAIN),
        LayerSpec("s4_b2_dw", OP_DWCONV3X3, 384, 384, 3, 1, ACT_RELU6, False, SLOT_MAIN, SLOT_MAIN),
        LayerSpec("s4_b2_pw", OP_PWCONV1X1, 384, 384, 1, 1, ACT_RELU6, True, SLOT_MAIN, SLOT_MAIN),
        LayerSpec("s4_b3_dw", OP_DWCONV3X3, 384, 384, 3, 1, ACT_RELU6, False, SLOT_MAIN, SLOT_MAIN),
        LayerSpec("s4_b3_pw", OP_PWCONV1X1, 384, 384, 1, 1, ACT_RELU6, True, SLOT_MAIN, SLOT_MAIN),
        LayerSpec("s4_b4_dw", OP_DWCONV3X3, 384, 384, 3, 1, ACT_RELU6, False, SLOT_MAIN, SLOT_MAIN),
        LayerSpec("s4_b4_pw", OP_PWCONV1X1, 384, 256, 1, 1, ACT_RELU6, False, SLOT_MAIN, SLOT_BACKBONE),
        # Detection head: CenterNet/FCOS anchor-free (heatmap[num_classes] + offset[2] + wh[2])
        LayerSpec("det_dw", OP_DWCONV3X3, 256, 256, 3, 1, ACT_RELU6, False, SLOT_BACKBONE, SLOT_DET_HEAD),
        LayerSpec("det_pw", OP_PWCONV1X1, 256, 128, 1, 1, ACT_RELU6, False, SLOT_DET_HEAD, SLOT_DET_HEAD),
        LayerSpec(
            "det_out",
            OP_PWCONV1X1,
            128,
            num_classes + 4,
            1,
            1,
            ACT_NONE,
            False,
            SLOT_DET_HEAD,
            SLOT_DET_HEAD,
            has_bn=False,
        ),
        LayerSpec(
            "det_decode",
            OP_HEAD_DECODE,
            num_classes + 4,
            num_classes,
            0,
            0,
            ACT_SIGMOID,
            False,
            SLOT_DET_HEAD,
            SLOT_DET_OUT,
            has_bn=False,
        ),
        # Orientation head: GAP(256) -> Linear(256 -> 4)
        LayerSpec(
            "orient_head",
            OP_GAP_LINEAR,
            256,
            num_orientations,
            0,
            0,
            ACT_NONE,
            False,
            SLOT_BACKBONE,
            SLOT_ORIENT_OUT,
            has_bn=False,
        ),
    ]
    return tuple(specs)


def weight_shape_for_layer(spec: LayerSpec) -> Tuple[int, ...]:
    if spec.op == OP_DWCONV3X3:
        return (spec.out_channels, 1, spec.kernel_size, spec.kernel_size)
    if spec.op == OP_PWCONV1X1:
        return (spec.out_channels, spec.in_channels, 1, 1)
    if spec.op == OP_GAP_LINEAR:
        return (spec.out_channels, spec.in_channels)
    return ()


def count_model_parameters(specs: Tuple[LayerSpec, ...]) -> int:
    total = 0
    for spec in specs:
        shape = weight_shape_for_layer(spec)
        if not shape:
            continue
        w_count = 1
        for dim in shape:
            w_count *= dim
        total += w_count + spec.out_channels
    return total


def fold_batchnorm_numpy(
    weight: np.ndarray,
    bias: np.ndarray | None,
    running_mean: np.ndarray,
    running_var: np.ndarray,
    gamma: np.ndarray,
    beta: np.ndarray,
    eps: float = 1e-5,
) -> Tuple[np.ndarray, np.ndarray]:
    """Fold BatchNorm2d into preceding Conv2d weight and bias in float32."""
    w = np.asarray(weight, dtype=np.float32)
    b = np.zeros((w.shape[0],), dtype=np.float32) if bias is None else np.asarray(bias, dtype=np.float32)
    mean = np.asarray(running_mean, dtype=np.float32)
    var = np.asarray(running_var, dtype=np.float32)
    g = np.asarray(gamma, dtype=np.float32)
    bt = np.asarray(beta, dtype=np.float32)

    inv_std = g / np.sqrt(var + np.float32(eps))
    reshape_dims = (w.shape[0],) + (1,) * (w.ndim - 1)
    folded_w = w * inv_std.reshape(reshape_dims)
    folded_b = (b - mean) * inv_std + bt
    return folded_w.astype(np.float32), folded_b.astype(np.float32)


def quantize_per_channel_int8(weight: np.ndarray) -> Tuple[np.ndarray, np.ndarray]:
    """Symmetric per-output-channel INT8 quantization into [-127, 127]."""
    w = np.asarray(weight, dtype=np.float32)
    out_c = w.shape[0]
    flat = w.reshape(out_c, -1)
    max_abs = np.max(np.abs(flat), axis=1)
    scales = np.maximum(max_abs / np.float32(127.0), np.float32(1e-8)).astype(np.float32)
    reshape_dims = (out_c,) + (1,) * (w.ndim - 1)
    q = np.clip(np.rint(w / scales.reshape(reshape_dims)), -127, 127).astype(np.int8)
    return q, scales
