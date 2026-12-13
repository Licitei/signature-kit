use crate::db::{dense_page, scalar};
use crate::resize::input_shape;
use core::array;
use core::hint::black_box;
use std::env;
use std::fs;
use std::path::PathBuf;
use std::process::{self, Command};
use std::time::Instant;

use signature_kit_crypto::sha2::sha256;

use crate::{
    ALIGN_BYTES, DecodeOptions, DetectionKind, HEADER_SIZE, LAYER_DESC_SIZE, LAYER_DESC_SIZE_V2,
    LAYER_FLAG_EXPLICIT_PAD, LAYER_FLAG_INT8_ACT, LAYER_FLAG_PREPACKED_NR8_K4,
    LAYER_FLAG_RESIDUAL_ADD, LAYER_FLAG_RESIDUAL_FROM_AUX, Orientation, SKVM_MAGIC,
    SKVM_MODEL_KIND_OCR_DET_V1, SKVM_MODEL_KIND_OCR_REC_V1, SKVM_MODEL_KIND_SIGN_SPOTTER_V1,
    SKVM_VERSION, SKVM_VERSION_V2, SLOT_BACKBONE, SLOT_DET_HEAD, SLOT_DET_OUT, SLOT_MAIN,
    SLOT_ORIENT_OUT, SkvmModel, VisionModelErrorCode, decode_ctc_greedy, decode_detections,
    decode_orientation,
};

const PARITY_PY_SCRIPT: &str = r#"
import sys
from pathlib import Path
import numpy as np

ml_dir = Path(sys.argv[1])
skvm_path = Path(sys.argv[2])
input_path = Path(sys.argv[3])
det_path = Path(sys.argv[4])
orient_path = Path(sys.argv[5])

sys.path.insert(0, str(ml_dir))
from model_spec import (
    ACT_RELU6, OP_DWCONV3X3, OP_GAP_LINEAR, OP_HEAD_DECODE, OP_PWCONV1X1,
    SLOT_DET_HEAD, SLOT_MAIN, SLOT_ORIENT_OUT, build_sign_spotter_specs,
)
from export_skvm import init_random_layers, serialize_skvm

specs = build_sign_spotter_specs()
layers = init_random_layers(specs, seed=1337)
raw_bytes, _ = serialize_skvm(layers)
skvm_path.write_bytes(raw_bytes)

rng = np.random.default_rng(42)
inp = rng.uniform(0.0, 1.0, size=(3, 64, 64)).astype(np.float32)
input_path.write_bytes(np.ascontiguousarray(inp, dtype="<f4").tobytes())

slots = {SLOT_MAIN: inp}
for item in layers:
    spec = item.spec
    if spec.op == OP_HEAD_DECODE:
        continue
    x = slots[spec.input_slot]
    q_w = item.weights
    scales = item.scales
    bias = item.bias
    if spec.op == OP_DWCONV3X3:
        c, h, w = x.shape
        w_f = q_w.reshape(c, 3, 3).astype(np.float32) * scales[:, None, None]
        padded = np.pad(x, ((0, 0), (1, 1), (1, 1)), mode="constant")
        oh = (h + spec.stride - 1) // spec.stride
        ow = (w + spec.stride - 1) // spec.stride
        out = np.zeros((c, oh, ow), dtype=np.float32)
        for ky in range(3):
            for kx in range(3):
                patch = padded[:, ky : ky + oh * spec.stride : spec.stride, kx : kx + ow * spec.stride : spec.stride]
                out += patch * w_f[:, ky, kx][:, None, None]
        out += bias[:, None, None]
    elif spec.op == OP_PWCONV1X1:
        sub = x[:, ::spec.stride, ::spec.stride] if spec.stride > 1 else x
        w_f = q_w.reshape(spec.out_channels, spec.in_channels).astype(np.float32) * scales[:, None]
        out = np.tensordot(w_f, sub, axes=([1], [0])) + bias[:, None, None]
    elif spec.op == OP_GAP_LINEAR:
        gap = x.mean(axis=(1, 2))
        w_f = q_w.reshape(spec.out_channels, spec.in_channels).astype(np.float32) * scales[:, None]
        out = w_f @ gap + bias
    else:
        raise ValueError(f"Unknown op {spec.op}")
    if spec.residual:
        out = out + x
    if spec.activation == ACT_RELU6:
        out = np.clip(out, 0.0, 6.0)
    slots[spec.output_slot] = out.astype(np.float32)

det_path.write_bytes(np.ascontiguousarray(slots[SLOT_DET_HEAD], dtype="<f4").tobytes())
orient_path.write_bytes(np.ascontiguousarray(slots[SLOT_ORIENT_OUT], dtype="<f4").tobytes())
"#;

const GOLDEN_SIGN_SPOTTER_SHA256: [u8; 32] = [
    0x7f, 0xe4, 0x48, 0x8b, 0xa2, 0xa2, 0x00, 0x19, 0xde, 0xe5, 0xef, 0x77, 0xf8, 0xf8, 0x9a, 0x0f,
    0x73, 0xff, 0xd1, 0x71, 0x58, 0x93, 0x74, 0xe9, 0x95, 0x9b, 0x71, 0xc0, 0x51, 0x6d, 0x80, 0x34,
];

const GOLDEN_DET_MAP_BITS: [u32; 128] = [
    0xbcc3_cea4,
    0xbc31_3ae4,
    0xbd09_1b08,
    0xbd15_b8b8,
    0xbe14_e8ab,
    0xbde1_a9b3,
    0xbb0a_0980,
    0xbd42_4ab3,
    0xbe15_e62a,
    0xbe0b_9c6a,
    0xba22_7f00,
    0xbc75_e30c,
    0xbe17_b2c2,
    0xbe23_8815,
    0xbd91_ff84,
    0xbd99_a2a1,
    0x3cce_3758,
    0xbdc9_cdc4,
    0xbe03_6b10,
    0xbdeb_0cf8,
    0x3ddd_a122,
    0x3ca0_79e8,
    0xbe16_d55e,
    0xbd87_dcee,
    0x3dd5_7a4e,
    0x3d60_5e35,
    0xbd31_2c7c,
    0xbd12_11f0,
    0x3e07_eba5,
    0x3e0d_8f1e,
    0x3e79_300b,
    0x3de5_83a1,
    0x3deb_5336,
    0x3eb5_586a,
    0x3ead_ed6f,
    0x3e6d_9b05,
    0x3ea6_a071,
    0x3e5f_417b,
    0x3eec_f4d6,
    0x3ef9_a576,
    0x3d72_9ebe,
    0xbd00_4f70,
    0x3eb0_16cc,
    0x3ef6_74bf,
    0x3dba_4abf,
    0x3d07_5e20,
    0x3df7_f32c,
    0x3ec5_3abd,
    0xb987_bf00,
    0x3d50_c48d,
    0x3d63_5bc2,
    0x3db3_d49b,
    0xbc9b_face,
    0xbc13_28a4,
    0xbd06_0c8f,
    0x3d1c_aceb,
    0xbce1_721c,
    0xbcaa_f6e2,
    0xbcc6_320c,
    0x3cac_051c,
    0xbd91_586d,
    0xbe08_fa91,
    0xbe15_f53a,
    0xbd9d_3d46,
    0x3e4f_141b,
    0x3e39_6467,
    0x3dc6_0d72,
    0x3e05_d2aa,
    0x3ebf_df4a,
    0x3ea5_e97c,
    0x3e1c_fc83,
    0x3ea9_0ba1,
    0x3ed4_dee3,
    0x3ea2_5ceb,
    0x3e83_cceb,
    0x3ef6_724f,
    0x3ece_4215,
    0x3e91_8ea9,
    0x3ebb_46ad,
    0x3e6e_9406,
    0xbd93_7ec0,
    0xbd6f_08b7,
    0xbd59_f63a,
    0xbd55_639c,
    0xbd96_21e5,
    0xbd5c_8f42,
    0xbd36_e29a,
    0xbd16_83b0,
    0xbd7a_814e,
    0xbd78_d526,
    0xbd22_7940,
    0xbd15_027d,
    0xbd6e_82da,
    0xbd53_46a5,
    0xbd37_5a1a,
    0xbd4b_f8bc,
    0xbea3_07ea,
    0xbed2_2b9b,
    0xbebd_eb94,
    0xbec3_2b52,
    0xbe05_536c,
    0xbc8f_e35e,
    0x3cd1_a998,
    0xbe96_318c,
    0xbe07_f66d,
    0x3e0d_a4b8,
    0x3e21_f1c1,
    0xbec4_7ed6,
    0x3e14_3f33,
    0x3e07_9281,
    0x3e2b_c928,
    0xbeb0_7b98,
    0x3eb7_e145,
    0x3de0_de4f,
    0x3dcf_34cf,
    0xbd63_a82c,
    0x3e3d_88ae,
    0x3d79_1ac0,
    0x3df0_0082,
    0x3dc3_f975,
    0x3e79_c331,
    0x3dbc_be57,
    0xbda3_b1fb,
    0xbcd2_c516,
    0x3e83_68c5,
    0x3e95_8a57,
    0x3e46_3ad6,
    0x3e8e_7c46,
];

const GOLDEN_ORIENT_BITS: [u32; 4] = [0xbe51_a5d4, 0x3e71_3824, 0x3d00_049f, 0x3d0d_3ef6];

const SIGN_SPOTTER_SPECS: [SpecRow; 35] = [
    (1, 3, 3, 3, 1, 1, 0, 0, 0),
    (2, 3, 32, 1, 2, 1, 0, 0, 0),
    (1, 32, 32, 3, 2, 1, 0, 0, 0),
    (2, 32, 64, 1, 1, 1, 0, 0, 0),
    (1, 64, 64, 3, 1, 1, 0, 0, 0),
    (2, 64, 64, 1, 1, 1, 1, 0, 0),
    (1, 64, 64, 3, 2, 1, 0, 0, 0),
    (2, 64, 128, 1, 1, 1, 0, 0, 0),
    (1, 128, 128, 3, 1, 1, 0, 0, 0),
    (2, 128, 128, 1, 1, 1, 1, 0, 0),
    (1, 128, 128, 3, 1, 1, 0, 0, 0),
    (2, 128, 128, 1, 1, 1, 1, 0, 0),
    (1, 128, 128, 3, 2, 1, 0, 0, 0),
    (2, 128, 256, 1, 1, 1, 0, 0, 0),
    (1, 256, 256, 3, 1, 1, 0, 0, 0),
    (2, 256, 256, 1, 1, 1, 1, 0, 0),
    (1, 256, 256, 3, 1, 1, 0, 0, 0),
    (2, 256, 256, 1, 1, 1, 1, 0, 0),
    (1, 256, 256, 3, 1, 1, 0, 0, 0),
    (2, 256, 256, 1, 1, 1, 1, 0, 0),
    (1, 256, 256, 3, 1, 1, 0, 0, 0),
    (2, 256, 384, 1, 1, 1, 0, 0, 0),
    (1, 384, 384, 3, 1, 1, 0, 0, 0),
    (2, 384, 384, 1, 1, 1, 1, 0, 0),
    (1, 384, 384, 3, 1, 1, 0, 0, 0),
    (2, 384, 384, 1, 1, 1, 1, 0, 0),
    (1, 384, 384, 3, 1, 1, 0, 0, 0),
    (2, 384, 384, 1, 1, 1, 1, 0, 0),
    (1, 384, 384, 3, 1, 1, 0, 0, 0),
    (2, 384, 256, 1, 1, 1, 0, 0, 1),
    (1, 256, 256, 3, 1, 1, 0, 1, 2),
    (2, 256, 128, 1, 1, 1, 0, 2, 2),
    (2, 128, 8, 1, 1, 0, 0, 2, 2),
    (4, 8, 4, 0, 0, 2, 0, 2, 4),
    (3, 256, 4, 0, 0, 0, 0, 1, 3),
];

type SpecRow = (u8, u16, u16, u16, u8, u8, u8, u32, u32);

struct TestLayerBuilder {
    activation: u8,
    bias: Vec<f32>,
    flags: u8,
    in_channels: u16,
    input_slot: u32,
    kernel_h: u16,
    kernel_w: u16,
    op: u8,
    out_channels: u16,
    output_slot: u32,
    scales: Vec<f32>,
    stride: u8,
    weights: Vec<i8>,
}

struct TestHeaderV2 {
    det_stride: u32,
    input_c: u32,
    input_h: u32,
    input_w: u32,
    model_kind: u32,
    num_classes: u32,
    num_orientations: u32,
}

struct TestLayerV2Builder {
    act_scale: f32,
    act_shift: f32,
    activation: u8,
    aux_slot: u32,
    bias: Vec<f32>,
    flags: u8,
    groups: u8,
    in_channels: u16,
    input_slot: u32,
    kernel_h: u16,
    kernel_w: u16,
    op: u8,
    out_channels: u16,
    output_slot: u32,
    pad_h: u8,
    pad_w: u8,
    scales: Vec<f32>,
    stride_h: u8,
    stride_w: u8,
    weights: Vec<i8>,
}

impl TestLayerV2Builder {
    fn no_weights(
        op: u8,
        activation: u8,
        in_channels: u16,
        out_channels: u16,
        input_slot: u32,
        output_slot: u32,
        aux_slot: u32,
    ) -> Self {
        Self {
            act_scale: 1.0,
            act_shift: 0.0,
            activation,
            aux_slot,
            bias: Vec::new(),
            flags: 0,
            groups: 1,
            in_channels,
            input_slot,
            kernel_h: 0,
            kernel_w: 0,
            op,
            out_channels,
            output_slot,
            pad_h: 0,
            pad_w: 0,
            scales: Vec::new(),
            stride_h: 0,
            stride_w: 0,
            weights: Vec::new(),
        }
    }
}

fn next_lcg(state: &mut u32) -> u32 {
    *state = state.wrapping_mul(1_664_525).wrapping_add(1_013_904_223);
    *state
}

fn pad_to_16(buf: &mut Vec<u8>) {
    let rem = buf.len().checked_rem(ALIGN_BYTES).unwrap_or(0);
    if rem != 0 {
        buf.resize(buf.len().saturating_add(ALIGN_BYTES.saturating_sub(rem)), 0);
    }
}

fn build_skvm_bytes(
    input_w: u32,
    input_h: u32,
    num_classes: u32,
    det_stride: u32,
    layers: &[TestLayerBuilder],
) -> Vec<u8> {
    let num_layers = u32::try_from(layers.len()).unwrap();
    let table_end = HEADER_SIZE.saturating_add(layers.len().saturating_mul(LAYER_DESC_SIZE));
    let payload_start = table_end
        .saturating_add(ALIGN_BYTES.saturating_sub(1))
        .checked_div(ALIGN_BYTES)
        .unwrap_or(0)
        .saturating_mul(ALIGN_BYTES);

    let mut payload: Vec<u8> = Vec::new();
    let mut descriptors: Vec<u8> = Vec::new();

    for layer in layers {
        let (w_off, w_len, s_off, s_len, b_off, b_len) = if layer.weights.is_empty() {
            (0_u32, 0_u32, 0_u32, 0_u32, 0_u32, 0_u32)
        } else {
            pad_to_16(&mut payload);
            let w_offset = u32::try_from(payload_start.saturating_add(payload.len())).unwrap();
            let w_count = u32::try_from(layer.weights.len()).unwrap();
            for &weight in &layer.weights {
                payload.push(weight.to_le_bytes()[0]);
            }

            pad_to_16(&mut payload);
            let s_offset = u32::try_from(payload_start.saturating_add(payload.len())).unwrap();
            let s_count = u32::try_from(layer.scales.len()).unwrap();
            for &scale in &layer.scales {
                payload.extend_from_slice(&scale.to_le_bytes());
            }

            pad_to_16(&mut payload);
            let b_offset = u32::try_from(payload_start.saturating_add(payload.len())).unwrap();
            let b_count = u32::try_from(layer.bias.len()).unwrap();
            for &bias_val in &layer.bias {
                payload.extend_from_slice(&bias_val.to_le_bytes());
            }

            (w_offset, w_count, s_offset, s_count, b_offset, b_count)
        };

        descriptors.push(layer.op);
        descriptors.push(layer.activation);
        descriptors.push(layer.stride);
        descriptors.push(layer.flags);
        descriptors.extend_from_slice(&layer.in_channels.to_le_bytes());
        descriptors.extend_from_slice(&layer.out_channels.to_le_bytes());
        descriptors.extend_from_slice(&layer.kernel_h.to_le_bytes());
        descriptors.extend_from_slice(&layer.kernel_w.to_le_bytes());
        descriptors.extend_from_slice(&w_off.to_le_bytes());
        descriptors.extend_from_slice(&w_len.to_le_bytes());
        descriptors.extend_from_slice(&s_off.to_le_bytes());
        descriptors.extend_from_slice(&s_len.to_le_bytes());
        descriptors.extend_from_slice(&b_off.to_le_bytes());
        descriptors.extend_from_slice(&b_len.to_le_bytes());
        descriptors.extend_from_slice(&layer.input_slot.to_le_bytes());
        descriptors.extend_from_slice(&layer.output_slot.to_le_bytes());
        descriptors.extend_from_slice(&0_u32.to_le_bytes());
    }

    let mut body = Vec::new();
    body.extend_from_slice(&SKVM_MAGIC);
    body.extend_from_slice(&SKVM_VERSION.to_le_bytes());
    body.extend_from_slice(&SKVM_MODEL_KIND_SIGN_SPOTTER_V1.to_le_bytes());
    body.extend_from_slice(&input_w.to_le_bytes());
    body.extend_from_slice(&input_h.to_le_bytes());
    body.extend_from_slice(&3_u32.to_le_bytes());
    body.extend_from_slice(&num_classes.to_le_bytes());
    body.extend_from_slice(&4_u32.to_le_bytes());
    body.extend_from_slice(&det_stride.to_le_bytes());
    body.extend_from_slice(&num_layers.to_le_bytes());
    body.extend_from_slice(&3_u32.to_le_bytes());
    body.extend_from_slice(&0_u32.to_le_bytes());
    body.extend_from_slice(&descriptors);
    if body.len() < payload_start {
        body.resize(payload_start, 0);
    }
    body.extend_from_slice(&payload);

    let digest = sha256(&body);
    body.extend_from_slice(&digest);
    body
}

fn build_deterministic_sign_spotter_skvm() -> Vec<u8> {
    let mut state = 0x1337_c0de_u32;
    let mut layers = Vec::with_capacity(SIGN_SPOTTER_SPECS.len());

    for (op, in_c, out_c, kernel, stride, activation, flags, input_slot, output_slot) in
        SIGN_SPOTTER_SPECS
    {
        let w_count = match op {
            1 => usize::from(out_c).saturating_mul(9),
            2 | 3 => usize::from(out_c).saturating_mul(usize::from(in_c)),
            _ => 0,
        };
        let mut weights = Vec::with_capacity(w_count);
        for _ in 0..w_count {
            let raw = (next_lcg(&mut state) >> 24_u32)
                .checked_rem(255)
                .unwrap_or(0);
            let shifted = i16::try_from(raw).unwrap().saturating_sub(127);
            weights.push(i8::try_from(shifted).unwrap());
        }
        let mut scales = Vec::new();
        let mut bias = Vec::new();
        if w_count > 0 {
            let out_len = usize::from(out_c);
            scales.reserve(out_len);
            for _ in 0..out_len {
                let bucket = (next_lcg(&mut state) >> 24_u32)
                    .checked_rem(16)
                    .unwrap_or(0)
                    .saturating_add(1);
                scales.push(f32::from(u8::try_from(bucket).unwrap()) * (1.0 / 4096.0));
            }
            bias.reserve(out_len);
            for _ in 0..out_len {
                let raw = (next_lcg(&mut state) >> 24_u32)
                    .checked_rem(33)
                    .unwrap_or(0);
                let centered =
                    i8::try_from(i16::try_from(raw).unwrap().saturating_sub(16)).unwrap();
                bias.push(f32::from(centered) * (1.0 / 128.0));
            }
        }

        layers.push(TestLayerBuilder {
            activation,
            bias,
            flags,
            in_channels: in_c,
            input_slot,
            kernel_h: kernel,
            kernel_w: kernel,
            op,
            out_channels: out_c,
            output_slot,
            scales,
            stride,
            weights,
        });
    }

    build_skvm_bytes(512, 512, 4, 16, &layers)
}

fn build_deterministic_input_64x64() -> Vec<f32> {
    let mut state = 0xcafe_babe_u32;
    let total = 3_usize.saturating_mul(64).saturating_mul(64);
    let mut data = Vec::with_capacity(total);
    for _ in 0..total {
        let byte = u8::try_from((next_lcg(&mut state) >> 24_u32) & 0xff).unwrap();
        data.push(f32::from(byte) * (1.0 / 256.0));
    }
    data
}

fn build_miniature_model_bytes() -> Vec<u8> {
    let mut dw_weights = vec![0_i8; 27];
    dw_weights[4] = 100;
    dw_weights[13] = 100;
    dw_weights[22] = 100;

    let layers = vec![
        TestLayerBuilder {
            activation: 1,
            bias: vec![0.0, 0.0, 0.0],
            flags: 0,
            in_channels: 3,
            input_slot: u32::try_from(SLOT_MAIN).unwrap(),
            kernel_h: 3,
            kernel_w: 3,
            op: 1,
            out_channels: 3,
            output_slot: u32::try_from(SLOT_MAIN).unwrap(),
            scales: vec![0.01, 0.01, 0.01],
            stride: 1,
            weights: dw_weights,
        },
        TestLayerBuilder {
            activation: 1,
            bias: vec![0.1, 0.2, 0.3, 0.4],
            flags: 0,
            in_channels: 3,
            input_slot: u32::try_from(SLOT_MAIN).unwrap(),
            kernel_h: 1,
            kernel_w: 1,
            op: 2,
            out_channels: 4,
            output_slot: u32::try_from(SLOT_BACKBONE).unwrap(),
            scales: vec![0.01, 0.01, 0.01, 0.01],
            stride: 2,
            weights: vec![100, 0, 0, 0, 100, 0, 0, 0, 100, 50, 50, 0],
        },
        TestLayerBuilder {
            activation: 1,
            bias: vec![0.0, 0.0, 0.0, 0.0],
            flags: 1,
            in_channels: 4,
            input_slot: u32::try_from(SLOT_BACKBONE).unwrap(),
            kernel_h: 1,
            kernel_w: 1,
            op: 2,
            out_channels: 4,
            output_slot: u32::try_from(SLOT_BACKBONE).unwrap(),
            scales: vec![0.01, 0.01, 0.01, 0.01],
            stride: 1,
            weights: vec![10, 0, 0, 0, 0, 10, 0, 0, 0, 0, 10, 0, 0, 0, 0, 10],
        },
        TestLayerBuilder {
            activation: 0,
            bias: vec![-2.0, -4.0, -4.0, -4.0, 0.0, 0.0, -1.0, -2.0],
            flags: 0,
            in_channels: 4,
            input_slot: u32::try_from(SLOT_BACKBONE).unwrap(),
            kernel_h: 1,
            kernel_w: 1,
            op: 2,
            out_channels: 8,
            output_slot: u32::try_from(SLOT_DET_HEAD).unwrap(),
            scales: vec![0.05; 8],
            stride: 1,
            weights: vec![
                120, 0, 0, 0, -50, 0, 0, 0, -50, 0, 0, 0, -50, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0,
                0, 0, 0, 0, 0, 0, 0,
            ],
        },
        TestLayerBuilder {
            activation: 2,
            bias: Vec::new(),
            flags: 0,
            in_channels: 8,
            input_slot: u32::try_from(SLOT_DET_HEAD).unwrap(),
            kernel_h: 0,
            kernel_w: 0,
            op: 4,
            out_channels: 4,
            output_slot: u32::try_from(SLOT_DET_OUT).unwrap(),
            scales: Vec::new(),
            stride: 0,
            weights: Vec::new(),
        },
        TestLayerBuilder {
            activation: 0,
            bias: vec![0.0, 2.0, -1.0, -1.0],
            flags: 0,
            in_channels: 4,
            input_slot: u32::try_from(SLOT_BACKBONE).unwrap(),
            kernel_h: 0,
            kernel_w: 0,
            op: 3,
            out_channels: 4,
            output_slot: u32::try_from(SLOT_ORIENT_OUT).unwrap(),
            scales: vec![0.05, 0.05, 0.05, 0.05],
            stride: 0,
            weights: vec![10, 0, 0, 0, 0, 80, 0, 0, 0, 0, 10, 0, 0, 0, 0, 10],
        },
    ];

    build_skvm_bytes(8, 8, 4, 2, &layers)
}

fn read_f32_le_slice(raw: &[u8]) -> Vec<f32> {
    raw.as_chunks::<4>()
        .0
        .iter()
        .map(|&chunk| f32::from_le_bytes(chunk))
        .collect()
}

fn python_has_numpy() -> bool {
    Command::new("python3")
        .args(["-B", "-c", "import numpy"])
        .output()
        .is_ok_and(|out| out.status.success())
}

#[test]
fn miniature_model_parses_and_runs_rgb_and_rgba_end_to_end() {
    let bytes = build_miniature_model_bytes();
    let model = SkvmModel::from_bytes(&bytes).expect("miniature model should parse");
    assert_eq!(model.header().input_width, 8);
    assert_eq!(model.header().input_height, 8);
    assert_eq!(model.layers().len(), 6);

    let mut rgb = vec![0_u8; 8 * 8 * 3];
    for pixel_idx in 0_usize..64 {
        let base = pixel_idx.saturating_mul(3);
        rgb[base] = 200;
        rgb[base.saturating_add(1)] = 250;
        rgb[base.saturating_add(2)] = 100;
    }
    let from_rgb = model
        .infer_rgb(8, 8, &rgb)
        .expect("rgb inference should succeed");
    assert_eq!(from_rgb.orientation, Orientation::Deg90);
    assert!(from_rgb.orientation_confidence > 0.8);
    assert_ne!(from_rgb.detections.len(), 0);
    assert_eq!(from_rgb.detections[0].kind, DetectionKind::SignatureSlot);

    let mut rgba = vec![255_u8; 8 * 8 * 4];
    for pixel_idx in 0_usize..64 {
        let base_rgb = pixel_idx.saturating_mul(3);
        let base_rgba = pixel_idx.saturating_mul(4);
        rgba[base_rgba] = rgb[base_rgb];
        rgba[base_rgba.saturating_add(1)] = rgb[base_rgb.saturating_add(1)];
        rgba[base_rgba.saturating_add(2)] = rgb[base_rgb.saturating_add(2)];
    }
    let from_rgba = model
        .infer_rgba(8, 8, &rgba)
        .expect("rgba inference should succeed");
    assert_eq!(from_rgba, from_rgb);
}

#[test]
fn rejects_tampered_truncated_and_malformed_models() {
    let valid = build_miniature_model_bytes();

    for short_len in [0_usize, 16, 47, 79] {
        let truncated = valid.get(..short_len.min(valid.len())).unwrap_or(&[]);
        let err = SkvmModel::from_bytes(truncated).unwrap_err();
        assert_eq!(err.code(), VisionModelErrorCode::ModelCorrupt);
    }

    for tamper_pos in [
        0_usize,
        12,
        50,
        valid.len().saturating_sub(40),
        valid.len().saturating_sub(1),
    ] {
        let mut tampered = valid.clone();
        tampered[tamper_pos] ^= 0x01;
        let err = SkvmModel::from_bytes(&tampered).unwrap_err();
        assert_eq!(err.code(), VisionModelErrorCode::ModelCorrupt);
    }

    let body_end = valid.len().saturating_sub(32);

    let mut bad_version = valid[..body_end].to_vec();
    bad_version[4..8].copy_from_slice(&99_u32.to_le_bytes());
    let digest = sha256(&bad_version);
    bad_version.extend_from_slice(&digest);
    let err = SkvmModel::from_bytes(&bad_version).unwrap_err();
    assert_eq!(err.code(), VisionModelErrorCode::UnsupportedFormat);

    let mut bad_magic = valid[..body_end].to_vec();
    bad_magic[0..4].copy_from_slice(b"NOPE");
    let digest_magic = sha256(&bad_magic);
    bad_magic.extend_from_slice(&digest_magic);
    let err_magic = SkvmModel::from_bytes(&bad_magic).unwrap_err();
    assert_eq!(err_magic.code(), VisionModelErrorCode::UnsupportedFormat);

    let mut nan_scale = valid[..body_end].to_vec();
    let scale_off = usize::try_from(u32::from_le_bytes(
        nan_scale[48 + 20..48 + 24].try_into().unwrap(),
    ))
    .unwrap();
    nan_scale[scale_off..scale_off.saturating_add(4)].copy_from_slice(&f32::NAN.to_le_bytes());
    let digest_nan = sha256(&nan_scale);
    nan_scale.extend_from_slice(&digest_nan);
    let err_nan = SkvmModel::from_bytes(&nan_scale).unwrap_err();
    assert_eq!(err_nan.code(), VisionModelErrorCode::ModelCorrupt);
}

#[test]
fn centernet_peak_suppression_nms_and_orientation_decode() {
    let rows = 4_usize;
    let cols = 4_usize;
    let plane = rows.saturating_mul(cols);
    let mut det_map = vec![-10.0_f32; 8_usize.saturating_mul(plane)];

    det_map[cols.saturating_add(1)] = 3.0;
    det_map[cols.saturating_add(2)] = 2.0;
    det_map[3_usize.saturating_mul(cols).saturating_add(3)] = 2.5;

    let offset_col_base = 4_usize.saturating_mul(plane);
    let offset_row_base = 5_usize.saturating_mul(plane);
    let width_base = 6_usize.saturating_mul(plane);
    let height_base = 7_usize.saturating_mul(plane);
    for idx in 0..plane {
        det_map[offset_col_base.saturating_add(idx)] = 0.0;
        det_map[offset_row_base.saturating_add(idx)] = 0.0;
        det_map[width_base.saturating_add(idx)] = -1.5;
        det_map[height_base.saturating_add(idx)] = -2.0;
    }

    let detections = decode_detections(&det_map, 4, rows, cols, DecodeOptions::default())
        .expect("decode should succeed");
    assert_eq!(detections.len(), 2);
    assert_eq!(detections[0].kind, DetectionKind::SignatureSlot);
    assert!(detections[0].confidence > detections[1].confidence);

    let (orient, conf) = decode_orientation(&[-2.0, -1.0, 4.0, 0.5]).expect("orientation decode");
    assert_eq!(orient, Orientation::Deg180);
    assert!(conf > 0.95);
}

#[test]
fn full_sign_spotter_35_layer_golden_parity() {
    let skvm_bytes = build_deterministic_sign_spotter_skvm();
    assert_eq!(skvm_bytes.len(), 1_037_312);

    let model = SkvmModel::from_bytes(&skvm_bytes).expect("load deterministic 35-layer .skvm");
    assert_eq!(model.sha256(), GOLDEN_SIGN_SPOTTER_SHA256);
    assert_eq!(model.layers().len(), 35);
    assert_eq!(model.header().input_width, 512);
    assert_eq!(model.header().input_height, 512);

    let input_chw = build_deterministic_input_64x64();
    let forward = model
        .infer_chw(64, 64, &input_chw)
        .expect("run deterministic 35-layer quantized forward pass");
    assert_eq!(forward.backbone_shape, [256, 4, 4]);
    assert_eq!(forward.det_shape, [8, 4, 4]);
    assert_eq!(forward.det_map.len(), GOLDEN_DET_MAP_BITS.len());
    assert_eq!(forward.orient_logits.len(), GOLDEN_ORIENT_BITS.len());

    let mut max_abs_diff = 0.0_f32;
    for (&actual, &expected_bits) in forward
        .det_map
        .iter()
        .zip(GOLDEN_DET_MAP_BITS.iter())
        .chain(forward.orient_logits.iter().zip(GOLDEN_ORIENT_BITS.iter()))
    {
        let diff = (actual - f32::from_bits(expected_bits)).abs();
        if diff > max_abs_diff {
            max_abs_diff = diff;
        }
    }

    assert!(
        max_abs_diff < 1e-4,
        "Rust 35-layer golden parity max_abs_diff exceeded 1e-4: {max_abs_diff}"
    );
}

#[test]
fn full_sign_spotter_35_layer_parity_with_export_skvm_py() {
    if !python_has_numpy() {
        return;
    }

    let manifest_dir = PathBuf::from(env!("CARGO_MANIFEST_DIR"));
    let ml_dir = manifest_dir
        .join("..")
        .join("..")
        .join("tooling")
        .join("ml")
        .join("sign-spotter");

    let unique = format!("skvm-parity-rust-{}", process::id());
    let temp_dir = env::temp_dir().join(unique);
    fs::create_dir_all(&temp_dir).expect("create temp parity dir");
    let skvm_path = temp_dir.join("sign-spotter.skvm");
    let input_path = temp_dir.join("input.f32");
    let det_path = temp_dir.join("det_map.f32");
    let orient_path = temp_dir.join("orient.f32");

    let output = Command::new("python3")
        .arg("-B")
        .arg("-c")
        .arg(PARITY_PY_SCRIPT)
        .arg(&ml_dir)
        .arg(&skvm_path)
        .arg(&input_path)
        .arg(&det_path)
        .arg(&orient_path)
        .output()
        .expect("python3 must run export_skvm parity reference");
    assert!(
        output.status.success(),
        "python3 parity script failed: {}",
        String::from_utf8_lossy(&output.stderr)
    );

    let skvm_bytes = fs::read(&skvm_path).expect("read skvm bytes");
    let input_chw = read_f32_le_slice(&fs::read(&input_path).expect("read input f32"));
    let det_ref = read_f32_le_slice(&fs::read(&det_path).expect("read det_map f32"));
    let orient_ref = read_f32_le_slice(&fs::read(&orient_path).expect("read orient f32"));
    drop(fs::remove_dir_all(&temp_dir));

    let model = SkvmModel::from_bytes(&skvm_bytes).expect("load full 35-layer sign-spotter .skvm");
    assert_eq!(model.layers().len(), 35);
    assert_eq!(model.header().input_width, 512);
    assert_eq!(model.header().input_height, 512);

    let forward = model
        .infer_chw(64, 64, &input_chw)
        .expect("run 35-layer quantized forward pass");
    assert_eq!(forward.backbone_shape, [256, 4, 4]);
    assert_eq!(forward.det_shape, [8, 4, 4]);
    assert_eq!(forward.det_map.len(), det_ref.len());
    assert_eq!(forward.orient_logits.len(), orient_ref.len());

    let mut max_abs_diff = 0.0_f32;
    for (&actual, &expected) in forward
        .det_map
        .iter()
        .zip(det_ref.iter())
        .chain(forward.orient_logits.iter().zip(orient_ref.iter()))
    {
        let diff = (actual - expected).abs();
        if diff > max_abs_diff {
            max_abs_diff = diff;
        }
    }

    assert!(
        max_abs_diff < 1e-4,
        "Rust vs export_skvm.py max_abs_diff exceeded 1e-4: {max_abs_diff}"
    );
}

#[cfg(feature = "wasm")]
#[test]
fn wasm_c_abi_round_trip() {
    use core::ptr::copy_nonoverlapping;
    use core::slice::from_raw_parts;

    use crate::{
        vision_alloc, vision_dealloc, vision_free, vision_infer_rgba, vision_load,
        vision_result_len, vision_result_ptr,
    };

    let model_bytes = build_miniature_model_bytes();
    let len_u32 = u32::try_from(model_bytes.len()).unwrap();
    let ptr_buf = vision_alloc(len_u32);
    assert!(!ptr_buf.is_null());

    #[expect(unsafe_code, reason = "test copies model bytes into C ABI buffer")]
    // SAFETY: `ptr_buf` was allocated by `vision_alloc(len_u32)` with at least `model_bytes.len()` bytes.
    unsafe {
        copy_nonoverlapping(model_bytes.as_ptr(), ptr_buf, model_bytes.len());
    };
    let handle = vision_load(ptr_buf, len_u32);
    vision_dealloc(ptr_buf, len_u32);
    assert!(handle >= 1_i32);

    let mut rgba = vec![255_u8; 8 * 8 * 4];
    for pixel_idx in 0_usize..64 {
        let base = pixel_idx.saturating_mul(4);
        rgba[base] = 200;
        rgba[base.saturating_add(1)] = 250;
        rgba[base.saturating_add(2)] = 100;
    }
    let rgba_len = u32::try_from(rgba.len()).unwrap();
    let rgba_ptr = vision_alloc(rgba_len);
    assert!(!rgba_ptr.is_null());

    #[expect(unsafe_code, reason = "test copies rgba bytes into C ABI buffer")]
    // SAFETY: `rgba_ptr` was allocated by `vision_alloc(rgba_len)` with `rgba.len()` bytes.
    unsafe {
        copy_nonoverlapping(rgba.as_ptr(), rgba_ptr, rgba.len());
    };
    let status = vision_infer_rgba(handle, 8, 8, rgba_ptr, rgba_len, 350, 450, 64);
    vision_dealloc(rgba_ptr, rgba_len);
    assert_eq!(status, 0_i32);

    let res_len = usize::try_from(vision_result_len()).unwrap();
    let res_ptr = vision_result_ptr();
    assert!(res_len >= 12);

    #[expect(unsafe_code, reason = "test reads C ABI output buffer")]
    // SAFETY: `res_ptr` points to `res_len` valid bytes written by `vision_infer_rgba`.
    let res_slice = unsafe { from_raw_parts(res_ptr, res_len) };
    assert!(res_slice.len() >= 12);
    let orientation = u32::from_le_bytes(res_slice[0..4].try_into().unwrap());
    let det_count = u32::from_le_bytes(res_slice[8..12].try_into().unwrap());
    assert_eq!(orientation, 90);
    assert!(det_count >= 1);

    assert_eq!(vision_free(handle), 0_i32);
    assert_eq!(
        vision_free(handle),
        VisionModelErrorCode::ModelNotLoaded.as_abi_code()
    );
}

#[test]
#[ignore = "manual performance benchmark"]
#[expect(
    clippy::print_stdout,
    reason = "manual benchmark reports measured latency numbers to stdout"
)]
fn bench_sign_spotter_35_layer_cpu() {
    let skvm_bytes = build_deterministic_sign_spotter_skvm();
    let model = SkvmModel::from_bytes(&skvm_bytes).expect("load deterministic 35-layer .skvm");
    let mut ws = model.create_workspace().expect("create workspace");

    let input_64 = build_deterministic_input_64x64();
    drop(
        model
            .infer_chw_with_workspace(64, 64, &input_64, &mut ws)
            .expect("warmup 64x64"),
    );
    let iters_64 = 50_usize;
    let start_64 = Instant::now();
    for _ in 0..iters_64 {
        let out = model
            .infer_chw_with_workspace(64, 64, &input_64, &mut ws)
            .expect("infer 64x64");
        let _ignored: &crate::RawForwardOutput = black_box(&out);
    }
    let ms_64 = start_64.elapsed().as_secs_f64() * 1_000.0_f64
        / f64::from(u32::try_from(iters_64).unwrap());

    let mut state = 0xcafe_babe_u32;
    let total_512 = 3_usize.saturating_mul(512).saturating_mul(512);
    let mut input_512 = Vec::with_capacity(total_512);
    for _ in 0..total_512 {
        let byte = u8::try_from((next_lcg(&mut state) >> 24_u32) & 0xff).unwrap();
        input_512.push(f32::from(byte) * (1.0 / 256.0));
    }
    drop(
        model
            .infer_chw_with_workspace(512, 512, &input_512, &mut ws)
            .expect("warmup 512x512"),
    );
    let iters_512 = 10_usize;
    let start_512 = Instant::now();
    for _ in 0..iters_512 {
        let out = model
            .infer_chw_with_workspace(512, 512, &input_512, &mut ws)
            .expect("infer 512x512");
        let _ignored: &crate::RawForwardOutput = black_box(&out);
    }
    let ms_512 = start_512.elapsed().as_secs_f64() * 1_000.0_f64
        / f64::from(u32::try_from(iters_512).unwrap());

    println!("BENCH_RESULT 64x64={ms_64:.3}ms 512x512={ms_512:.3}ms");
}

fn pack_nr8_k4_i8(out_c: usize, k_dim: usize, row_major: &[i8]) -> Vec<i8> {
    let n_pad = out_c.div_ceil(8).saturating_mul(8);
    let k_pad = k_dim.div_ceil(4).saturating_mul(4);
    let k_blocks = k_pad.checked_div(4).unwrap_or(0);
    let n_blocks = n_pad.checked_div(8).unwrap_or(0);
    let mut out = vec![0_i8; n_blocks.saturating_mul(k_blocks).saturating_mul(32)];
    for nb in 0..n_blocks {
        for kb in 0..k_blocks {
            let panel = nb
                .saturating_mul(k_blocks)
                .saturating_add(kb)
                .saturating_mul(32);
            for nr in 0..8_usize {
                let oc = nb.saturating_mul(8).saturating_add(nr);
                if oc >= out_c {
                    continue;
                }
                for kr in 0..4_usize {
                    let k_idx = kb.saturating_mul(4).saturating_add(kr);
                    if k_idx < k_dim {
                        let dst_idx = panel
                            .saturating_add(nr.saturating_mul(4))
                            .saturating_add(kr);
                        let src_idx = oc.saturating_mul(k_dim).saturating_add(k_idx);
                        out[dst_idx] = row_major[src_idx];
                    }
                }
            }
        }
    }
    out
}

fn build_skvm_v2_bytes(hdr: &TestHeaderV2, layers: &[TestLayerV2Builder]) -> Vec<u8> {
    let num_layers = u32::try_from(layers.len()).unwrap();
    let table_end = HEADER_SIZE.saturating_add(layers.len().saturating_mul(LAYER_DESC_SIZE_V2));
    let payload_start = table_end.div_ceil(ALIGN_BYTES).saturating_mul(ALIGN_BYTES);

    let mut payload: Vec<u8> = Vec::new();
    let mut descriptors: Vec<u8> = Vec::new();

    for layer in layers {
        let (w_off, w_len, s_off, s_len, b_off, b_len) = if layer.weights.is_empty() {
            (0_u32, 0_u32, 0_u32, 0_u32, 0_u32, 0_u32)
        } else {
            pad_to_16(&mut payload);
            let w_offset = u32::try_from(payload_start.saturating_add(payload.len())).unwrap();
            let w_count = u32::try_from(layer.weights.len()).unwrap();
            for &weight in &layer.weights {
                payload.push(weight.to_le_bytes()[0]);
            }

            pad_to_16(&mut payload);
            let s_offset = u32::try_from(payload_start.saturating_add(payload.len())).unwrap();
            let s_count = u32::try_from(layer.scales.len()).unwrap();
            for &scale in &layer.scales {
                payload.extend_from_slice(&scale.to_le_bytes());
            }

            pad_to_16(&mut payload);
            let b_offset = u32::try_from(payload_start.saturating_add(payload.len())).unwrap();
            let b_count = u32::try_from(layer.bias.len()).unwrap();
            for &bias_val in &layer.bias {
                payload.extend_from_slice(&bias_val.to_le_bytes());
            }

            (w_offset, w_count, s_offset, s_count, b_offset, b_count)
        };

        descriptors.push(layer.op);
        descriptors.push(layer.activation);
        descriptors.push(layer.stride_h);
        descriptors.push(layer.flags);
        descriptors.extend_from_slice(&layer.in_channels.to_le_bytes());
        descriptors.extend_from_slice(&layer.out_channels.to_le_bytes());
        descriptors.extend_from_slice(&layer.kernel_h.to_le_bytes());
        descriptors.extend_from_slice(&layer.kernel_w.to_le_bytes());
        descriptors.extend_from_slice(&w_off.to_le_bytes());
        descriptors.extend_from_slice(&w_len.to_le_bytes());
        descriptors.extend_from_slice(&s_off.to_le_bytes());
        descriptors.extend_from_slice(&s_len.to_le_bytes());
        descriptors.extend_from_slice(&b_off.to_le_bytes());
        descriptors.extend_from_slice(&b_len.to_le_bytes());
        descriptors.extend_from_slice(&layer.input_slot.to_le_bytes());
        descriptors.extend_from_slice(&layer.output_slot.to_le_bytes());
        descriptors.extend_from_slice(&layer.aux_slot.to_le_bytes());
        descriptors.push(layer.stride_w);
        descriptors.push(layer.pad_h);
        descriptors.push(layer.pad_w);
        descriptors.push(layer.groups);
        descriptors.extend_from_slice(&layer.act_scale.to_le_bytes());
        descriptors.extend_from_slice(&layer.act_shift.to_le_bytes());
        descriptors.extend_from_slice(&0_u32.to_le_bytes());
    }

    let mut body = Vec::new();
    body.extend_from_slice(&SKVM_MAGIC);
    body.extend_from_slice(&SKVM_VERSION_V2.to_le_bytes());
    body.extend_from_slice(&hdr.model_kind.to_le_bytes());
    body.extend_from_slice(&hdr.input_w.to_le_bytes());
    body.extend_from_slice(&hdr.input_h.to_le_bytes());
    body.extend_from_slice(&hdr.input_c.to_le_bytes());
    body.extend_from_slice(&hdr.num_classes.to_le_bytes());
    body.extend_from_slice(&hdr.num_orientations.to_le_bytes());
    body.extend_from_slice(&hdr.det_stride.to_le_bytes());
    body.extend_from_slice(&num_layers.to_le_bytes());
    body.extend_from_slice(&7_u32.to_le_bytes());
    body.extend_from_slice(&0_u32.to_le_bytes());
    body.extend_from_slice(&descriptors);
    if body.len() < payload_start {
        body.resize(payload_start, 0);
    }
    body.extend_from_slice(&payload);

    let digest = sha256(&body);
    body.extend_from_slice(&digest);
    body
}

#[test]
fn workspace_reuses_ping_pong_arena_across_inferences() {
    let skvm_bytes = build_deterministic_sign_spotter_skvm();
    let model = SkvmModel::from_bytes(&skvm_bytes).expect("load model");
    let mut ws = model.create_workspace().expect("allocate workspace");
    let initial_len = ws.arena_len();
    assert!(initial_len > 0);

    let input = build_deterministic_input_64x64();
    let first = model
        .infer_chw_with_workspace(64, 64, &input, &mut ws)
        .expect("first inference");
    assert_eq!(ws.arena_len(), initial_len);

    let second = model
        .infer_chw_with_workspace(64, 64, &input, &mut ws)
        .expect("second inference");
    assert_eq!(ws.arena_len(), initial_len);
    assert_eq!(first, second);
}

#[test]
fn skvm_v2_prepacked_panels_epilogue_and_ops_5_to_12() {
    let conv_w: Vec<i8> = vec![0, 0, 0, 0, 100, 0, 0, 0, 0, 0, 0, 0, 0, 50, 0, 0, 0, 0];
    let pw_packed = pack_nr8_k4_i8(2, 4, &[100, 0, 0, 0, 0, 100, 0, 0]);
    let mut dw5_w = vec![0_i8; 50];
    dw5_w[12] = 100;
    dw5_w[37] = 100;

    let layers = vec![
        TestLayerV2Builder {
            act_scale: 1.0,
            act_shift: 0.0,
            activation: 3,
            aux_slot: 0,
            bias: vec![0.0, 0.0],
            flags: 0,
            groups: 1,
            in_channels: 1,
            input_slot: 0,
            kernel_h: 3,
            kernel_w: 3,
            op: 5,
            out_channels: 2,
            output_slot: 1,
            pad_h: 1,
            pad_w: 1,
            scales: vec![0.01, 0.01],
            stride_h: 2,
            stride_w: 2,
            weights: conv_w,
        },
        TestLayerV2Builder::no_weights(6, 0, 2, 2, 1, 2, 0),
        TestLayerV2Builder::no_weights(7, 0, 2, 4, 2, 3, 2),
        TestLayerV2Builder {
            act_scale: 2.0,
            act_shift: 0.5,
            activation: 5,
            aux_slot: 0,
            bias: vec![0.0, 0.0],
            flags: LAYER_FLAG_PREPACKED_NR8_K4,
            groups: 1,
            in_channels: 4,
            input_slot: 3,
            kernel_h: 1,
            kernel_w: 1,
            op: 2,
            out_channels: 2,
            output_slot: 4,
            pad_h: 0,
            pad_w: 0,
            scales: vec![0.01, 0.01],
            stride_h: 1,
            stride_w: 1,
            weights: pw_packed,
        },
        TestLayerV2Builder::no_weights(8, 4, 2, 2, 4, 5, 0),
        TestLayerV2Builder::no_weights(9, 0, 2, 2, 4, 6, 5),
        TestLayerV2Builder {
            act_scale: 1.0,
            act_shift: 0.0,
            activation: 0,
            aux_slot: 0,
            bias: vec![0.0, 0.0],
            flags: 0,
            groups: 1,
            in_channels: 2,
            input_slot: 6,
            kernel_h: 5,
            kernel_w: 5,
            op: 1,
            out_channels: 2,
            output_slot: 7,
            pad_h: 2,
            pad_w: 2,
            scales: vec![0.01, 0.01],
            stride_h: 1,
            stride_w: 1,
            weights: dw5_w,
        },
    ];

    let hdr = TestHeaderV2 {
        det_stride: 4,
        input_c: 1,
        input_h: 4,
        input_w: 4,
        model_kind: SKVM_MODEL_KIND_OCR_DET_V1,
        num_classes: 1,
        num_orientations: 0,
    };
    let bytes = build_skvm_v2_bytes(&hdr, &layers);
    let model = SkvmModel::from_bytes(&bytes).expect("parse v2 model");
    assert_eq!(model.header().version, SKVM_VERSION_V2);
    assert_eq!(model.header().model_kind, SKVM_MODEL_KIND_OCR_DET_V1);

    let mut ws = model.create_workspace().expect("create v2 workspace");
    let input = vec![1.0_f32; 16];
    let (shape, out) = model
        .infer_slot_chw_with_workspace(4, 4, &input, 7, &mut ws)
        .expect("run v2 graph");
    assert_eq!(shape, [2, 4, 4]);

    let hs = |val: f32| val * ((val + 3.0).clamp(0.0, 6.0) / 6.0);
    let hsig = |val: f32| (val + 3.0).clamp(0.0, 6.0) / 6.0;
    let silu = |val: f32| val / (1.0 + (-val).exp());
    let expected_c0 = silu(hs(1.0) * 2.0 + 0.5) * hsig(silu(hs(1.0) * 2.0 + 0.5));
    let expected_c1 = silu(hs(0.5) * 2.0 + 0.5) * hsig(silu(hs(0.5) * 2.0 + 0.5));
    assert!((out[0] - expected_c0).abs() < 1e-4);
    assert!((out[16] - expected_c1).abs() < 1e-4);
}

#[test]
fn skvm_v2_h1_sequence_dwconv_int8_act_and_ctc_greedy() {
    let mut seq_dw = vec![0_i8; 20];
    for ch in 0..4_usize {
        seq_dw[ch.saturating_mul(5).saturating_add(2)] = 100;
    }
    let pw_packed = pack_nr8_k4_i8(
        4,
        4,
        &[100, 0, 0, 0, 0, 100, 0, 0, 0, 0, 100, 0, 0, 0, 0, 100],
    );

    let layers = vec![
        TestLayerV2Builder {
            act_scale: 1.0,
            act_shift: 0.0,
            activation: 0,
            aux_slot: 0,
            bias: vec![0.0, 1.0, 0.0, 0.0],
            flags: LAYER_FLAG_EXPLICIT_PAD,
            groups: 1,
            in_channels: 1,
            input_slot: 0,
            kernel_h: 1,
            kernel_w: 1,
            op: 2,
            out_channels: 4,
            output_slot: 1,
            pad_h: 0,
            pad_w: 0,
            scales: vec![0.01; 4],
            stride_h: 1,
            stride_w: 1,
            weights: vec![100, 0, 0, 0],
        },
        TestLayerV2Builder {
            act_scale: 1.0,
            act_shift: 0.0,
            activation: 0,
            aux_slot: 0,
            bias: vec![0.0; 4],
            flags: LAYER_FLAG_EXPLICIT_PAD,
            groups: 1,
            in_channels: 4,
            input_slot: 1,
            kernel_h: 1,
            kernel_w: 5,
            op: 1,
            out_channels: 4,
            output_slot: 2,
            pad_h: 0,
            pad_w: 2,
            scales: vec![0.01; 4],
            stride_h: 1,
            stride_w: 1,
            weights: seq_dw,
        },
        TestLayerV2Builder {
            act_scale: 1.0,
            act_shift: 0.0,
            activation: 0,
            aux_slot: 1,
            bias: vec![0.0; 4],
            flags: LAYER_FLAG_PREPACKED_NR8_K4
                | LAYER_FLAG_INT8_ACT
                | LAYER_FLAG_RESIDUAL_ADD
                | LAYER_FLAG_RESIDUAL_FROM_AUX,
            groups: 1,
            in_channels: 4,
            input_slot: 2,
            kernel_h: 1,
            kernel_w: 1,
            op: 2,
            out_channels: 4,
            output_slot: 3,
            pad_h: 0,
            pad_w: 0,
            scales: vec![0.01; 4],
            stride_h: 1,
            stride_w: 1,
            weights: pw_packed,
        },
        TestLayerV2Builder::no_weights(12, 0, 4, 2, 3, 4, 0),
    ];

    let hdr = TestHeaderV2 {
        det_stride: 1,
        input_c: 1,
        input_h: 1,
        input_w: 6,
        model_kind: SKVM_MODEL_KIND_OCR_REC_V1,
        num_classes: 4,
        num_orientations: 0,
    };
    let bytes = build_skvm_v2_bytes(&hdr, &layers);
    let model = SkvmModel::from_bytes(&bytes).expect("parse v2 ctc model");
    let mut ws = model.create_workspace().expect("create workspace");
    let input = vec![0.5_f32; 6];
    let (shape, ctc_raw) = model
        .infer_slot_chw_with_workspace(1, 6, &input, 4, &mut ws)
        .expect("run v2 ctc model");
    assert_eq!(shape, [2, 1, 6]);
    for step in 0..6_usize {
        assert!((ctc_raw[step] - 1.0).abs() < 1e-4);
        assert!(ctc_raw[step.saturating_add(6)] > 0.5);
    }

    let logits_chw = vec![
        5.0, -2.0, -2.0, 5.0, -2.0, -2.0, -2.0, 6.0, 6.0, -2.0, -2.0, 6.0, -2.0, -2.0, -2.0, -2.0,
        6.0, -2.0,
    ];
    let tokens = decode_ctc_greedy(&logits_chw, 3, 6).expect("decode ctc");
    assert_eq!(tokens.len(), 3);
    assert_eq!(tokens[0].class_id, 1);
    assert_eq!(tokens[1].class_id, 2);
    assert_eq!(tokens[2].class_id, 1);
    assert!(tokens[0].confidence > 0.99);
}

#[test]
fn real_rec_ptbr_v1_executes_via_skvm_v2_when_present() {
    let home = env::var("HOME").unwrap_or_default();
    let artifact = PathBuf::from(home)
        .join(".cache")
        .join("signature-kit-ml")
        .join("artifacts")
        .join("rec_ptbr_v1.skvm");
    if !artifact.exists() || !python_has_numpy() {
        return;
    }

    let unique = format!("skvm-v2-rec-ptbr-{}", process::id());
    let temp_dir = env::temp_dir().join(unique);
    fs::create_dir_all(&temp_dir).expect("create temp dir");
    let v2_path = temp_dir.join("rec_ptbr_v1_v2.skvm");

    let py_convert = r#"
import hashlib, json, struct, sys
from pathlib import Path

src = Path(sys.argv[1]).read_bytes()
dst = Path(sys.argv[2])
ver, hdr_len = struct.unpack("<II", src[4:12])
meta = json.loads(src[12:12+hdr_len])
raw_start = ((12 + hdr_len + 15) // 16) * 16
raw = src[raw_start : len(src) - 32]

act_map = {"none": 0, "relu6": 1, "sigmoid": 2, "hardswish": 3, "hardsigmoid": 4, "silu": 5}
layers = meta["layers"]
table_end = 48 + len(layers) * 64
payload_start = ((table_end + 15) // 16) * 16
payload = bytearray()
descs = bytearray()

def pad16(buf):
    rem = len(buf) % 16
    if rem:
        buf.extend(b"\x00" * (16 - rem))

cur_slot = 0
saved_slot = 1
for idx, l in enumerate(layers):
    kh, kw = l["kernel"]
    sh, sw = l["stride"]
    ph, pw = l["padding"]
    g = l["groups"]
    in_c, out_c = l["in_ch"], l["out_ch"]
    op = 2 if (kh == 1 and kw == 1 and g == 1) else 5
    flags = 8 # EXPLICIT_PAD
    if l["residual_start"]:
        in_slot = cur_slot
        out_slot = 2
        saved_slot = cur_slot
        aux_slot = 0
        act = act_map[l["act"]]
    elif l["residual_add"]:
        in_slot = 2
        out_slot = 0
        aux_slot = saved_slot
        flags |= 1 | 4 # RESIDUAL_ADD | RESIDUAL_FROM_AUX
        act = act_map[l["post_add_act"]]
        cur_slot = 0
    else:
        in_slot = cur_slot
        out_slot = 0
        aux_slot = 0
        act = act_map[l["act"]]
        cur_slot = 0

    w_bytes = raw[l["w_offset"]:l["w_offset"]+l["w_bytes"]]
    s_bytes = raw[l["s_offset"]:l["s_offset"]+l["s_bytes"]]
    b_bytes = raw[l["b_offset"]:l["b_offset"]+l["b_bytes"]]

    pad16(payload); w_off = payload_start + len(payload); payload.extend(w_bytes)
    pad16(payload); s_off = payload_start + len(payload); payload.extend(s_bytes)
    pad16(payload); b_off = payload_start + len(payload); payload.extend(b_bytes)

    descs.extend(struct.pack(
        "<4B4H9I4B2fI",
        op, act, sh, flags, in_c, out_c, kh, kw,
        w_off, len(w_bytes), s_off, len(s_bytes)//4, b_off, len(b_bytes)//4,
        in_slot, out_slot, aux_slot, sw, ph, pw, g, 1.0, 0.0, 0
    ))

body = bytearray(struct.pack(
    "<4s11I", b"SKVM", 2, 2, 128, meta["input_height"], meta["input_channels"],
    len(meta["charset"]), 0, meta["horizontal_stride"], len(layers), 3, 0
))
body.extend(descs)
if len(body) < payload_start:
    body.extend(b"\x00" * (payload_start - len(body)))
body.extend(payload)
body.extend(hashlib.sha256(body).digest())
dst.write_bytes(body)
"#;

    let out = Command::new("python3")
        .args(["-B", "-c", py_convert])
        .arg(&artifact)
        .arg(&v2_path)
        .output()
        .expect("run python converter");
    assert!(
        out.status.success(),
        "rec_ptbr_v1 conversion failed: {}",
        String::from_utf8_lossy(&out.stderr)
    );

    let v2_bytes = fs::read(&v2_path).expect("read v2 bytes");
    drop(fs::remove_dir_all(&temp_dir));

    let model = SkvmModel::from_bytes(&v2_bytes).expect("load real rec_ptbr_v1 as .skvm v2");
    assert_eq!(model.header().version, SKVM_VERSION_V2);
    assert_eq!(model.header().model_kind, SKVM_MODEL_KIND_OCR_REC_V1);
    assert_eq!(model.layers().len(), 24);

    let mut ws = model.create_workspace().expect("create rec workspace");
    let input = vec![0.0_f32; 48 * 128];
    let (shape, logits) = model
        .infer_slot_chw_with_workspace(48, 128, &input, 0, &mut ws)
        .expect("run real 24-layer rec_ptbr_v1 inference");
    assert_eq!(shape, [128, 1, 32]);
    let tokens = decode_ctc_greedy(&logits, 128, 32).expect("ctc greedy decode");
    assert!(tokens.len() <= 32);
}

#[test]
#[ignore = "requires offline canonical exports and original interpreter tensors"]
#[expect(
    clippy::print_stdout,
    reason = "manual artifact verification reports numerical drift"
)]
fn canonical_artifacts() {
    let root = PathBuf::from(env::var_os("HOME").unwrap())
        .join(".cache/signature-kit-ml/artifacts/canonical");
    let mut workspace = crate::InferenceWorkspace::empty();
    for (name, width, height, channels, slots) in [
        ("det_db_v1", 960, 384, 3, &[0_usize][..]),
        ("page_vision_v2", 640, 896, 3, &[1, 2, 3, 4][..]),
        ("rec_latin_v4", 352, 48, 1, &[0][..]),
    ] {
        let read = |suffix: &str| fs::read(root.join(format!("{name}.{suffix}"))).unwrap();
        let bytes = read("skvm");
        let model = SkvmModel::from_bytes(&bytes).unwrap();
        assert_eq!(
            model.sha256(),
            sha256(&bytes[..bytes.len().saturating_sub(32)])
        );
        let pixels = read("pixels");
        let outputs = model
            .forward_pixels(width, height, channels, &pixels, &mut workspace)
            .unwrap();
        for (idx, &slot) in slots.iter().enumerate() {
            let tensor = outputs.tensor(slot).unwrap();
            let expected = read_f32_le_slice(&read(&format!("{idx}.f32")));
            assert_eq!(expected.len(), tensor.pixels().flatten().count());
            let mut max_err = 0.0_f32;
            for (&actual, reference) in tensor.pixels().flatten().zip(expected) {
                assert!(actual.is_finite());
                max_err = max_err.max((actual - reference).abs());
            }
            println!(
                "{name} slot={slot} shape={}x{}x{} max_abs={max_err}",
                tensor.height, tensor.width, tensor.channels
            );
            assert!(max_err < 0.001);
        }
        let charset = fs::read_to_string(root.join("charset.txt")).unwrap();
        let recognize = |tensor: &crate::Tensor<'_>| {
            let mut tokens = Vec::new();
            crate::decode_ctc_into(tensor, &mut tokens).unwrap();
            tokens
                .iter()
                .map(|token| {
                    charset
                        .lines()
                        .nth(usize::try_from(token.class_id).unwrap())
                        .unwrap()
                })
                .collect::<String>()
        };
        if name == "rec_latin_v4" {
            let text = recognize(&outputs.tensor(0).unwrap());
            println!("CTC: {text}");
            assert_eq!(text, fs::read_to_string(root.join("expected.txt")).unwrap());
        }
        if name == "det_db_v1" {
            let mut db = crate::DbScratch::new(480 * 192).unwrap();
            let lines = db
                .detect(&outputs.tensor(0).unwrap(), [960, 384], 0.35, 0.6, 1.35)
                .unwrap();
            let (ordered, _theta) = crate::order_lines(lines, [960, 384], 0.4).unwrap();
            let quads = read_f32_le_slice(&fs::read(root.join("boxes.f32")).unwrap());
            assert_eq!(ordered.len(), 2);
            assert_eq!(quads.len(), 16);
            let rec =
                SkvmModel::from_bytes(&fs::read(root.join("rec_latin_v4.skvm")).unwrap()).unwrap();
            let gray: Vec<_> = pixels.iter().step_by(3).copied().collect();
            let mut buf = vec![0.0; 48 * 1600];
            let mut lines_text = Vec::new();
            for (line, reference) in ordered.iter().zip(quads.as_chunks::<8>().0) {
                println!("DB confidence={}", line.score);
                for (coord, &expected) in
                    line.quad.iter().flat_map(|pt| [pt.0, pt.1]).zip(reference)
                {
                    assert!((coord - expected).abs() < 0.05);
                }
                let crop = crate::crop_line(&gray, [960, 384], line.quad, &mut buf).unwrap();
                let logits = rec
                    .forward_chw(
                        48,
                        crop.width(),
                        &buf[..48_usize.saturating_mul(crop.width())],
                        &mut workspace,
                    )
                    .unwrap()
                    .tensor(0)
                    .unwrap();
                lines_text.push(recognize(&logits));
            }
            println!("OCR {}", lines_text.join(" / "));
            assert_eq!(
                lines_text.join("\n"),
                fs::read_to_string(root.join("lines.txt")).unwrap()
            );
        }
    }
}

fn graph_header(kind: u32) -> TestHeaderV2 {
    TestHeaderV2 {
        model_kind: kind,
        input_h: 48,
        input_w: 1600,
        input_c: 1,
        det_stride: 4,
        num_classes: 1,
        num_orientations: 0,
    }
}

#[test]
fn bilinear_add_borrows_heads_and_reuses_lateral_slot() {
    let hdr = graph_header(SKVM_MODEL_KIND_OCR_DET_V1);
    let mut layers = [
        TestLayerV2Builder::no_weights(6, 0, 1, 1, 0, 1, 0),
        TestLayerV2Builder::no_weights(10, 0, 1, 1, 0, 1, 1),
        TestLayerV2Builder::no_weights(8, 0, 1, 1, 1, 2, 0),
    ];
    let model = SkvmModel::from_bytes(&build_skvm_v2_bytes(&hdr, &layers)).unwrap();
    let mut ws = crate::InferenceWorkspace::empty();
    for (height, width) in [(1_usize, 1_usize), (1, 3), (4, 1), (3, 4), (4, 5)] {
        let values: Vec<_> = (0..height.saturating_mul(width)).map(scalar).collect();
        let heads = model.forward_chw(height, width, &values, &mut ws).unwrap();
        let map = heads.tensor(1).unwrap();
        let pooled = heads.tensor(2).unwrap();
        assert_eq!(pooled.shape(), [1, 1, 1]);
        assert_eq!(
            map.shape(),
            [height.saturating_mul(2), width.saturating_mul(2), 1]
        );
        let mut sum = 0.0;
        for (idx, px) in map.pixels().enumerate() {
            let y = idx.checked_div(map.width).unwrap();
            let x = idx.checked_rem(map.width).unwrap();
            let weight = |pos, src, len: usize| {
                let coord = (scalar(pos) * 0.5 - 0.25).clamp(0.0, scalar(len.saturating_sub(1)));
                (1.0 - (coord - scalar(src)).abs()).max(0.0)
            };
            let mut expected = values[(y >> 1_u8).saturating_mul(width).saturating_add(x >> 1_u8)];
            for (pos, val) in values.iter().enumerate() {
                expected += val
                    * weight(x, pos.checked_rem(width).unwrap(), width)
                    * weight(y, pos.checked_div(width).unwrap(), height);
            }
            assert!((px[0] - expected).abs() < 1e-5);
            sum += expected;
        }
        assert!(
            (pooled.pixels().next().unwrap()[0] - sum / scalar(map.pixels().len())).abs() < 1e-5
        );
        assert_eq!(
            heads.tensor(3).unwrap_err().code(),
            VisionModelErrorCode::InferenceFailed
        );
    }
    layers[1].aux_slot = 3;
    assert_eq!(
        SkvmModel::from_bytes(&build_skvm_v2_bytes(&hdr, &layers))
            .unwrap()
            .forward_chw(1, 1, &[0.0], &mut ws)
            .unwrap_err()
            .code(),
        VisionModelErrorCode::InferenceFailed
    );
    layers[1].out_channels = 2;
    assert_eq!(
        SkvmModel::from_bytes(&build_skvm_v2_bytes(&hdr, &layers))
            .unwrap_err()
            .code(),
        VisionModelErrorCode::ModelCorrupt
    );
}

#[test]
fn pixel_input_preserves_aspect_and_signed_range() {
    let mut ws = crate::InferenceWorkspace::empty();
    for (kind, shape) in [
        (SKVM_MODEL_KIND_OCR_DET_V1, [64, 128, 1]),
        (SKVM_MODEL_KIND_OCR_REC_V1, [48, 96, 1]),
    ] {
        let layers = [TestLayerV2Builder::no_weights(8, 0, 1, 1, 0, 1, 0)];
        let mut bytes = build_skvm_v2_bytes(&graph_header(kind), &layers);
        for signed in [true, false] {
            if !signed {
                bytes[40] = 3;
                let len = bytes.len().saturating_sub(32);
                let digest = sha256(&bytes[..len]);
                bytes[len..].copy_from_slice(&digest);
            }
            let model = SkvmModel::from_bytes(&bytes).unwrap();
            let mut pixels = vec![0_u8; 64 * 32];
            pixels[32..64].fill(255);
            let input = model
                .forward_pixels(64, 32, 1, &pixels, &mut ws)
                .unwrap()
                .tensor(0)
                .unwrap();
            assert_eq!(input.shape(), shape);
            let mut row = input.pixels();
            assert!((row.next().unwrap()[0] - if signed { -1.0 } else { 0.0 }).abs() < 1e-6);
            assert!(
                (input.pixels().nth(shape[1].saturating_sub(1)).unwrap()[0] - 1.0).abs() < 1e-6
            );
        }
    }
    assert_eq!(
        input_shape(SKVM_MODEL_KIND_OCR_REC_V1, 2, 1000, 48, 1600).unwrap(),
        (48, 1600)
    );
    assert_eq!(
        input_shape(SKVM_MODEL_KIND_OCR_DET_V1, 2000, 1000, 960, 960).unwrap(),
        (960, 480)
    );
}

fn logits_map<F>(side: usize, foreground: F) -> Vec<f32>
where
    F: Fn(usize, usize) -> bool,
{
    let mut data = Vec::new();
    for y in (0..side).step_by(2) {
        for x in (0..side).step_by(2) {
            for (dx, dy) in [(0, 0), (1, 0), (0, 1), (1, 1)] {
                data.push(if foreground(x.saturating_add(dx), y.saturating_add(dy)) {
                    8.0
                } else {
                    -8.0
                });
            }
        }
    }
    data
}

fn map_tensor(data: &[f32], size: usize) -> crate::Tensor<'_> {
    crate::Tensor {
        channels: 4,
        stride: 4,
        width: size >> 1_u8,
        height: size >> 1_u8,
        data,
    }
}

#[test]
fn db_polygon_score_calipers_and_miter() {
    use crate::{DbScratch, Point};
    let mut scratch = DbScratch::new(16 * 16).unwrap();
    let frame = logits_map(16, |x, y| {
        (3..=12).contains(&x) && (4..=9).contains(&y) && (x == 3 || x == 12 || y == 4 || y == 9)
    });
    let feat = map_tensor(&frame, 16);
    assert_eq!(
        scratch
            .detect(&feat, [32, 32], 0.5, 0.6, 1.0)
            .unwrap()
            .len(),
        0
    );
    let lines = scratch.detect(&feat, [32, 32], 0.5, 0.4, 1.0).unwrap();
    assert_eq!(lines.len(), 1);
    assert!((lines[0].score - 28.0 / 60.0).abs() < 0.001);
    assert_eq!(
        lines[0].quad,
        [
            Point(2.25, 4.25),
            Point(29.75, 4.25),
            Point(29.75, 23.75),
            Point(2.25, 23.75)
        ]
    );
    let skew = logits_map(16, |x, y| {
        x.abs_diff(y) <= 1 && (6..=20).contains(&x.saturating_add(y))
    });
    let rotated = scratch
        .detect(&map_tensor(&skew, 16), [48, 48], 0.5, 0.6, 1.0)
        .unwrap();
    assert_eq!(rotated.len(), 1);
    let [a, b, c, d] = rotated[0].quad;
    assert!(((b - a).0.abs() - (b - a).1.abs()).abs() < 0.001);
    assert!((b - a).dot(c - b).abs() < 0.001);
    assert!(((a + c) - (b + d)).len() < 0.001);
    let corners = logits_map(16, |x, y| x == y);
    assert_eq!(
        scratch
            .detect(&map_tensor(&corners, 16), [64, 64], 0.5, 0.7, 1.35)
            .unwrap()
            .len(),
        0
    );
    let diag = logits_map(16, |x, y| x == y && (2..14).contains(&x));
    assert_eq!(
        scratch
            .detect(&map_tensor(&diag, 16), [64, 64], 0.5, 0.7, 1.35)
            .unwrap()
            .len(),
        1
    );
    let tiny = DbScratch::new(32)
        .unwrap()
        .detect(&feat, [32, 32], 0.5, 0.4, 1.0)
        .unwrap_err();
    assert_eq!(tiny.code(), VisionModelErrorCode::CapacityExceeded);
}

#[test]
fn db_top_k_and_pathological_map_limits() {
    let data = logits_map(200, |x, y| {
        x.checked_rem(6).unwrap() < 4 && y.checked_rem(6).unwrap() < 4
    });
    let mut scratch = crate::DbScratch::new(512 * 512).unwrap();
    let lines = scratch
        .detect(&map_tensor(&data, 200), [400, 400], 0.5, 0.6, 1.0)
        .unwrap();
    assert_eq!(lines.len(), 1000);
    let dense = vec![1.0; 512 * 512];
    assert_eq!(
        scratch
            .detect(&map_tensor(&dense, 512), [512, 512], 0.5, 0.6, 1.0)
            .unwrap_err()
            .code(),
        VisionModelErrorCode::CapacityExceeded
    );
}

#[test]
fn affine_and_perspective_crops_rotate_invert_and_project_words() {
    use crate::{CtcToken, Point, crop_line};
    let mut buffer = vec![0.0; 48 * 1600];
    let mut gray = vec![0; 100 * 100];
    for row in gray.as_chunks_mut::<100>().0.iter_mut().skip(20).take(20) {
        row[20..80].fill(255);
    }
    let [a, b, c, d] = [
        Point(0.0, 0.0),
        Point(99.0, 0.0),
        Point(99.0, 50.0),
        Point(0.0, 50.0),
    ];
    let crop = crop_line(&gray, [100, 100], [a, b, c, d], &mut buffer).unwrap();
    assert!(buffer[0] > 0.99);
    assert!(buffer[30_usize.saturating_mul(crop.width()).saturating_add(42)] < -0.99);
    let tall = crop_line(
        &gray,
        [100, 100],
        [a, Point(20.0, 0.0), Point(20.0, 90.0), Point(0.0, 90.0)],
        &mut buffer,
    )
    .unwrap();
    assert_eq!(tall.width(), 196);
    let clipped = [a, b, Point(84.0, 50.0), d];
    let warped = crop_line(&gray, [100, 100], clipped, &mut buffer).unwrap();
    let token = |class_id, timestep| CtcToken {
        class_id,
        timestep,
        confidence: 1.0,
    };
    let tokens = [
        token(8, 2),
        token(3, 6),
        token(1, 7),
        token(4, 10),
        token(9, 21),
    ];
    let mut boxes = Vec::new();
    warped
        .words(&tokens, 1, |word, quad| boxes.push((word.len(), quad)))
        .unwrap();
    assert_eq!(boxes.len(), 2);
    assert_eq!(boxes[0].0, 2);
    assert_eq!(boxes[0].1[0], a);
    assert!((boxes[1].1[2] - clipped[2]).len() < 0.001);
    assert!(boxes[1].1[1].0 > boxes[1].1[2].0);
    assert_eq!(
        crop_line(&gray, [100, 100], [a; 4], &mut buffer)
            .unwrap_err()
            .code(),
        VisionModelErrorCode::InvalidInput
    );
    assert_eq!(
        crop_line(&gray, [100, 100], clipped, &mut [])
            .unwrap_err()
            .code(),
        VisionModelErrorCode::CapacityExceeded
    );
}

#[test]
fn mutual_neighbors_skew_rows_and_column_order() {
    use crate::{Line, Point, order_lines};
    let line = |x: f32, y: f32, width: f32, slope: f32| {
        let start = Point(x, y);
        let end = start + Point(width, width * slope);
        let down = Point(0.0, 10.0);
        Line {
            quad: [start, end, end + down, start + down],
            score: 0.9,
        }
    };
    let mut fragments = [
        line(66.0, 8.0, 30.0, 0.1),
        line(0.0, 1.0, 30.0, 0.1),
        line(33.0, 4.0, 30.0, 0.1),
        line(30.0, 30.0, 40.0, 0.1),
    ];
    let (ordered, theta) = order_lines(&mut fragments, [120, 60], 0.4).unwrap();
    assert_eq!(ordered.len(), 2);
    assert!((ordered[0].quad[1].0 - 96.0).abs() < 0.01);
    assert!((theta - 0.1).abs() < 0.02);
    let mut columns = Vec::new();
    for row in (0_u16..6).rev() {
        for x in [125.0, 10.0] {
            columns.push(line(x, 20.0 * f32::from(row), 60.0, 0.0));
        }
    }
    let (sorted, _angle) = order_lines(&mut columns, [200, 140], 0.4).unwrap();
    assert_eq!(sorted.len(), 12);
    assert_eq!(sorted[5].quad[0], Point(10.0, 100.0));
    assert_eq!(sorted[6].quad[0], Point(125.0, 0.0));
    let mut row = [line(85.0, 0.0, 30.0, 0.0), line(20.0, 4.0, 30.0, 0.0)];
    let (sorted_row, _row_angle) = order_lines(&mut row, [200, 140], 0.4).unwrap();
    assert_eq!(sorted_row[0].quad[0], Point(20.0, 4.0));
}

#[test]
fn bilinear_slot_aliases_shapes_and_truncation() {
    let mut hdr = graph_header(SKVM_MODEL_KIND_OCR_DET_V1);
    let mut ws = crate::InferenceWorkspace::empty();
    let build = |output, aux| {
        [
            TestLayerV2Builder::no_weights(6, 0, 1, 1, 0, 1, 0),
            TestLayerV2Builder::no_weights(10, 0, 1, 1, 0, output, aux),
        ]
    };
    for slot in [0, 1, 15] {
        let bytes = build_skvm_v2_bytes(&hdr, &build(slot, 1));
        for end in 0..bytes.len() {
            assert_eq!(
                SkvmModel::from_bytes(&bytes[..end]).unwrap_err().code(),
                VisionModelErrorCode::ModelCorrupt
            );
        }
        let model = SkvmModel::from_bytes(&bytes).unwrap();
        for (height, width) in [(1_usize, 3_usize), (3, 5), (4, 6)] {
            let data = vec![2.0; height.saturating_mul(width)];
            let result = model
                .forward_chw(height, width, &data, &mut ws)
                .unwrap()
                .tensor(usize::try_from(slot).unwrap())
                .unwrap();
            assert_eq!(
                result.shape(),
                [height.saturating_mul(2), width.saturating_mul(2), 1]
            );
            assert!(result.pixels().all(|px| px == [4.0]));
        }
        assert_eq!(
            model
                .forward_chw(1, 1, &[f32::MAX], &mut ws)
                .unwrap_err()
                .code(),
            VisionModelErrorCode::InferenceFailed
        );
        for (height, width) in [(0, 1), (1, 0), (usize::MAX, 2), (2, usize::MAX)] {
            assert_eq!(
                model
                    .forward_chw(height, width, &[], &mut ws)
                    .unwrap_err()
                    .code(),
                VisionModelErrorCode::InvalidInput
            );
        }
    }
    for (slot, aux) in [(16, 1), (u32::MAX, 1), (1, 16), (1, 0)] {
        assert_eq!(
            SkvmModel::from_bytes(&build_skvm_v2_bytes(&hdr, &build(slot, aux)))
                .unwrap_err()
                .code(),
            VisionModelErrorCode::ModelCorrupt
        );
    }
    let mut mismatch = build(1, 1);
    mismatch[0].op = 8;
    let odd = SkvmModel::from_bytes(&build_skvm_v2_bytes(&hdr, &mismatch)).unwrap();
    assert_eq!(
        odd.forward_chw(3, 3, &[0.0; 9], &mut ws)
            .unwrap_err()
            .code(),
        VisionModelErrorCode::InferenceFailed
    );
    hdr.input_w = 0;
    assert_eq!(
        SkvmModel::from_bytes(&build_skvm_v2_bytes(&hdr, &build(0, 1)))
            .unwrap_err()
            .code(),
        VisionModelErrorCode::ModelCorrupt
    );
    hdr.input_w = u32::MAX;
    let model = SkvmModel::from_bytes(&build_skvm_v2_bytes(&hdr, &build(0, 1))).unwrap();
    assert_eq!(
        model
            .forward_pixels(1, 1, 1, &[0], &mut ws)
            .unwrap_err()
            .code(),
        VisionModelErrorCode::InvalidInput
    );
}

#[test]
fn db_full_maps_reuse_bounded_scratch() {
    let mut scratch = crate::DbScratch::new(480 * 480).unwrap();
    let mut check = |data: &[f32]| {
        scratch
            .detect(&map_tensor(data, 480), [960, 960], 0.5, 0.6, 1.35)
            .map(|lines| lines.len())
            .map_err(|err| err.code())
    };
    let checker = logits_map(480, |x, y| x.is_multiple_of(2) == y.is_multiple_of(2));
    let islands = logits_map(480, |x, y| x.is_multiple_of(2) && y.is_multiple_of(2));
    let border = logits_map(480, |x, y| x.min(y) == 0 || x.max(y) == 479);
    let spiral = logits_map(480, |x, y| {
        let d = x
            .min(y)
            .min(479_usize.saturating_sub(x))
            .min(479_usize.saturating_sub(y));
        let ring = if x == d && y == d.saturating_add(1) {
            d.saturating_add(1)
        } else {
            d
        };
        ring.is_multiple_of(2)
    });
    for invalid in [f32::NAN, f32::INFINITY, f32::NEG_INFINITY] {
        assert_eq!(
            check(&vec![invalid; 480 * 480]),
            Err(VisionModelErrorCode::InvalidInput)
        );
    }
    for _pass in 0_u8..2 {
        assert_eq!(check(&checker), Ok(0));
        assert_eq!(check(&islands), Ok(0));
        assert_eq!(check(&spiral), Err(VisionModelErrorCode::CapacityExceeded));
        assert_eq!(check(&border), Ok(0));
        assert_eq!(
            check(&vec![1.0; 480 * 480]),
            Err(VisionModelErrorCode::CapacityExceeded)
        );
        assert_eq!(check(&vec![0.0; 480 * 480]), Ok(0));
    }
}

#[test]
fn degenerate_crops_and_empty_word_sequences() {
    use crate::{Point, crop_line};
    let mut buf = vec![0.0; 48 * 1600];
    let gray = vec![255; 2048 * 2];
    let rect = |width, height| {
        [
            Point(0.0, 0.0),
            Point(width, 0.0),
            Point(width, height),
            Point(0.0, height),
        ]
    };
    for quad in [rect(0.0, 1.0), rect(1.0, 1e-7), rect(f32::INFINITY, 1.0)] {
        assert_eq!(
            crop_line(&gray, [2048, 2], quad, &mut buf)
                .unwrap_err()
                .code(),
            VisionModelErrorCode::InvalidInput
        );
    }
    let crop = crop_line(&gray, [2048, 2], rect(2047.0, 1.0), &mut buf).unwrap();
    assert_eq!(crop.width(), 1600);
    let mut emitted = 0_usize;
    crop.words(&[], 1, |_, _| emitted = emitted.saturating_add(1))
        .unwrap();
    for data in [[1.0, 0.0, 1.0, 0.0], [0.0, 1.0, 0.0, 1.0]] {
        let mut tokens = Vec::new();
        crate::decode_ctc_into(
            &crate::Tensor {
                channels: 2,
                stride: 2,
                width: 2,
                height: 1,
                data: &data,
            },
            &mut tokens,
        )
        .unwrap();
        crop.words(&tokens, 1, |_, _| emitted = emitted.saturating_add(1))
            .unwrap();
    }
    assert_eq!(emitted, 0);
}

#[test]
fn reading_order_rejects_nonfinite_geometry() {
    for value in [f32::NAN, f32::INFINITY, f32::NEG_INFINITY] {
        let mut line = crate::Line::default();
        line.quad[1].1 = value;
        assert_eq!(
            crate::order_lines(&mut [line], [640, 480], 0.4)
                .unwrap_err()
                .code(),
            VisionModelErrorCode::InvalidInput
        );
    }
}

#[test]
fn db_scores_deferred_background_and_retraced_collinear_edges() {
    let mut scratch = crate::DbScratch::new(32 * 32).unwrap();
    let mut frame = logits_map(32, |x, y| {
        (4..12).contains(&x) && (4..12).contains(&y) && (x == 4 || x == 11 || y == 4 || y == 11)
    });
    for value in &mut frame {
        if *value < 0.0 {
            *value = -2.0;
        }
    }
    for threshold in [0.12, 0.35, 0.5] {
        let lines = scratch
            .detect(&map_tensor(&frame, 32), [64, 64], threshold, 0.0, 1.0)
            .unwrap();
        assert_eq!(lines.len(), 1);
        assert!(
            (lines[0].score - (28.0 * 0.999_664_66 + 36.0 * 0.119_202_92) / 64.0).abs() < 0.00001
        );
    }
    let low = scratch
        .detect(&map_tensor(&frame, 32), [64, 64], 0.1, 0.0, 1.0)
        .unwrap();
    assert_eq!(low.len(), 1);
    assert_eq!(low[0].quad[0], crate::Point::default());
    for axis in [false, true] {
        let line = logits_map(32, |x, y| {
            let (along, across) = if axis { (x, y) } else { (y, x) };
            (4..28).contains(&along) && across == 16
        });
        let detected = scratch
            .detect(&map_tensor(&line, 32), [96, 96], 0.5, 0.6, 1.35)
            .unwrap();
        assert_eq!(detected.len(), 1);
        let [a, b, c, d] = detected[0].quad;
        assert!((b - a).cross(d - a) > 0.0);
        assert!(((a + c) - (b + d)).len() < 0.001);
    }
}

#[test]
fn compact_stem_keeps_rgb_taps_and_zero_padding_across_odd_rows() {
    let header = TestHeaderV2 {
        input_h: 9,
        input_w: 17,
        input_c: 3,
        num_orientations: 4,
        ..graph_header(SKVM_MODEL_KIND_SIGN_SPOTTER_V1)
    };
    let mut weights = vec![0; 27];
    weights[0] = 1;
    weights[13] = 2;
    weights[26] = 4;
    let layers = [
        TestLayerV2Builder {
            kernel_h: 3,
            kernel_w: 3,
            stride_h: 2,
            stride_w: 2,
            bias: vec![0.0],
            scales: vec![1.0],
            weights,
            ..TestLayerV2Builder::no_weights(5, 0, 3, 1, 0, 1, 0)
        },
        TestLayerV2Builder {
            kernel_h: 1,
            kernel_w: 9,
            stride_h: 1,
            stride_w: 1,
            bias: vec![0.0],
            scales: vec![1.0],
            weights: vec![1; 9],
            ..TestLayerV2Builder::no_weights(1, 0, 1, 1, 1, 0, 0)
        },
    ];
    let bytes = build_skvm_v2_bytes(&header, &layers);
    let model = SkvmModel::from_bytes_with_payloads::<false>(&bytes).unwrap();
    let mut ws = model.create_workspace().unwrap();
    assert!(ws.arena_len() < 9 * 17 * 8);
    let mut chw = vec![1.0; 9 * 17 * 3];
    chw[153..306].fill(-1.0);
    let rgb = [255, 0, 255].repeat(9 * 17);
    let rgba = [255, 0, 255, 0].repeat(9 * 17);
    for (stride, pixels) in [(3, rgb), (4, rgba), (0, Vec::new())] {
        let outputs = if stride == 0 {
            model.forward_chw(9, 17, &chw, &mut ws)
        } else {
            model.forward_pixels(17, 9, stride, &pixels, &mut ws)
        }
        .unwrap();
        let stem = outputs.tensor(1).unwrap();
        assert_eq!(stem.shape(), [5, 9, 1]);
        let mut values = stem.pixels();
        let filtered = outputs.tensor(0).unwrap();
        let mut sums = filtered.pixels();
        for y in 0_usize..5 {
            let row = array::from_fn::<_, 9, _>(|x| {
                let left = f32::from(u8::from(x > 0 && y > 0));
                let right = f32::from(u8::from(x < 8 && y < 4));
                left - 2.0 + 4.0 * right
            });
            for (x, expected) in row.iter().enumerate() {
                assert_eq!(values.next().unwrap(), &[*expected]);
                let sum = row[x.saturating_sub(4)..x.saturating_add(5).min(9)]
                    .iter()
                    .sum::<f32>();
                assert_eq!(sums.next().unwrap(), &[sum]);
            }
        }
    }
}

#[test]
fn detector_routes_dense_portraits_only() {
    let mut hdr = graph_header(SKVM_MODEL_KIND_OCR_DET_V1);
    hdr.input_h = 960;
    hdr.input_w = 960;
    let layers = [TestLayerV2Builder::no_weights(8, 0, 1, 1, 0, 1, 0)];
    let model = SkvmModel::from_bytes(&build_skvm_v2_bytes(&hdr, &layers)).unwrap();
    let mut ws = crate::InferenceWorkspace::empty();
    let mut pixels = vec![255; 640 * 800];
    let fill = |data: &mut [u8], period: usize| {
        for (y, row) in data.as_chunks_mut::<640>().0.iter_mut().enumerate() {
            row.fill(255);
            if y.rem_euclid(period) < 7 {
                for px in row.iter_mut().step_by(3) {
                    *px = 0;
                }
            }
        }
    };
    fill(&mut pixels, 16);
    let tensor = model
        .forward_pixels(640, 800, 1, &pixels, &mut ws)
        .unwrap()
        .tensor(0)
        .unwrap();
    assert_eq!(tensor.shape(), [1472, 640, 1]);
    assert!(!dense_page(&pixels, 800, 640, 1));
    assert!(!dense_page(&pixels[..640 * 799], 640, 799, 1));
    pixels[640 * 240..].fill(255);
    assert!(!dense_page(&pixels, 640, 800, 1));
    fill(&mut pixels, 17);
    let sparse = model
        .forward_pixels(640, 800, 1, &pixels, &mut ws)
        .unwrap()
        .tensor(0)
        .unwrap();
    assert_eq!(sparse.shape(), [960, 768, 1]);
    for (y, row) in pixels.as_chunks_mut::<640>().0.iter_mut().enumerate() {
        row.fill(if y.is_multiple_of(12) { 0 } else { 255 });
    }
    assert!(!dense_page(&pixels, 640, 800, 1));
    for (channels, raster) in [(1, &pixels[..99]), (0, &[][..])] {
        assert_eq!(
            model
                .forward_pixels(640, 800, channels, raster, &mut ws)
                .unwrap_err()
                .code(),
            VisionModelErrorCode::InvalidInput
        );
    }
    for (height, width, expected) in [
        (2200, 1100, (960, 480)),
        (2400, 1200, (1280, 640)),
        (1800, 3600, (768, 1536)),
    ] {
        assert_eq!(
            input_shape(SKVM_MODEL_KIND_OCR_DET_V1, height, width, 960, 960).unwrap(),
            expected
        );
    }
}

#[test]
fn paper_gain_is_local_chroma_gated_and_reusable() {
    use crate::resize::normalize_paper;
    let mut out = Vec::new();
    let mut page = vec![255; 128 * 128];
    for row in page.as_chunks_mut::<128>().0 {
        row[..48].fill(100);
        row[12..16].fill(0);
    }
    normalize_paper(&page, 128, 128, 1, &mut out).unwrap();
    assert_eq!(out[8], 218);
    assert_eq!(out[13], 0);
    assert_eq!(out[112], 228);
    let capacity = out.capacity();
    page.fill(255);
    normalize_paper(&page, 128, 128, 1, &mut out).unwrap();
    assert_eq!(out.len(), 0);
    for (blue, expected) in [(140, true), (139, false)] {
        let rgba = [170, 150, blue, 57].repeat(64 * 64);
        normalize_paper(&rgba, 64, 64, 4, &mut out).unwrap();
        assert_eq!(!out.is_empty(), expected);
        if expected {
            assert!(out[0] > 170);
            assert_eq!(out[3], 57);
        }
    }
    assert_eq!(capacity, out.capacity());
}

#[test]
#[ignore = "requires offline Apex exports and reference rasters"]
#[expect(
    clippy::print_stdout,
    reason = "offline verification reports recognized text"
)]
fn canonical_apex_ocr() {
    use crate::{DbScratch, InferenceWorkspace, LayerOp, LineScratch, Point, order_lines};
    let root = PathBuf::from(env::var_os("HOME").unwrap())
        .join(".cache/signature-kit-ml/artifacts/canonical");
    let read = |name: &str| fs::read(root.join(name)).unwrap();
    let det = SkvmModel::from_bytes(&read("det_apex_v3.skvm")).unwrap();
    let rec = SkvmModel::from_bytes(&read("rec_apex_v5.skvm")).unwrap();
    assert_eq!(det.layers().len(), 49);
    assert!(
        det.layers()
            .iter()
            .any(|op| op.op == LayerOp::UpsampleBilinear2xAdd)
    );
    for (model, slots) in [(&det, 6), (&rec, 3)] {
        assert_eq!(
            model
                .layers()
                .iter()
                .map(|op| op.output_slot)
                .max()
                .unwrap()
                .saturating_add(1),
            slots
        );
    }
    let charset = fs::read_to_string(root.join("charset.txt")).unwrap();
    let text = |tokens: &[crate::CtcToken]| {
        tokens
            .iter()
            .map(|tok| {
                charset
                    .lines()
                    .nth(usize::try_from(tok.class_id).unwrap())
                    .unwrap()
            })
            .collect::<String>()
    };
    let mut ws = InferenceWorkspace::empty();
    let mut scratch = LineScratch::new();
    let gray: Vec<_> = read("det_db_v1.pixels")
        .into_iter()
        .step_by(3)
        .enumerate()
        .map(|(idx, val)| {
            let gain = 45_000_usize.saturating_add(idx.rem_euclid(960).saturating_mul(43));
            u8::try_from(usize::from(val).saturating_mul(gain).div_euclid(100_000)).unwrap()
        })
        .collect();
    let features = det
        .forward_pixels(960, 384, 1, &gray, &mut ws)
        .unwrap()
        .tensor(0)
        .unwrap();
    let mut db = DbScratch::new(480 * 192).unwrap();
    let size = [960, 384];
    let lines = db.detect(&features, size, 0.35, 0.48, 1.4).unwrap();
    let (ordered, _) = order_lines(lines, size, 0.25).unwrap();
    let mut lines_text = Vec::new();
    for line in ordered {
        scratch
            .prepare(ws.normalized_pixels().unwrap(), size, line.quad)
            .unwrap();
        let (_, tokens) = scratch.recognize(&rec, &mut ws).unwrap();
        lines_text.push(text(tokens));
    }
    println!("Apex OCR {}", lines_text.join(" / "));
    assert_eq!(
        lines_text.join("\n"),
        fs::read_to_string(root.join("lines.txt")).unwrap()
    );
    let strip = read("rec_latin_v4.pixels")
        .as_chunks::<352>()
        .0
        .iter()
        .flat_map(|row| row.repeat(6))
        .collect::<Vec<_>>();
    scratch
        .prepare(
            &strip,
            [2112, 48],
            [
                Point(0.0, 4.0),
                Point(2112.0, 4.0),
                Point(2112.0, 44.0),
                Point(0.0, 44.0),
            ],
        )
        .unwrap();
    let (crop, tokens) = scratch.recognize(&rec, &mut ws).unwrap();
    let wide = text(tokens);
    println!("Apex long line: {wide}");
    assert!(crop.width() > 1600);
    assert!(tokens.is_sorted_by(|a, b| a.timestep < b.timestep));
    assert_eq!(
        wide,
        format!(
            "{}{}",
            "Contrato 123".repeat(5),
            fs::read_to_string(root.join("expected.txt")).unwrap()
        )
    );
    crop.words(tokens, 1, |_, quad| {
        assert!(quad[0].0 <= quad[2].0 && quad[2].0 <= 2112.0);
    })
    .unwrap();
}
