use std::env;
use std::fs;
use std::path::PathBuf;
use std::process::{self, Command};

use signature_kit_crypto::sha2::sha256;

use crate::{
    ALIGN_BYTES, DecodeOptions, DetectionKind, HEADER_SIZE, LAYER_DESC_SIZE, Orientation,
    SKVM_MAGIC, SKVM_MODEL_KIND_SIGN_SPOTTER_V1, SKVM_VERSION, SLOT_BACKBONE, SLOT_DET_HEAD,
    SLOT_DET_OUT, SLOT_MAIN, SLOT_ORIENT_OUT, SkvmModel, VisionModelErrorCode, decode_detections,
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
    bad_version[4..8].copy_from_slice(&2_u32.to_le_bytes());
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
fn full_sign_spotter_35_layer_parity_with_export_skvm_py() {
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
    #[expect(unsafe_code, reason = "test loads model through C ABI")]
    // SAFETY: `ptr_buf` holds `len_u32` valid initialized bytes.
    let handle = unsafe { vision_load(ptr_buf, len_u32) };
    #[expect(unsafe_code, reason = "test releases C ABI buffer")]
    // SAFETY: `ptr_buf` was allocated by `vision_alloc(len_u32)`.
    unsafe {
        vision_dealloc(ptr_buf, len_u32);
    };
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
    #[expect(unsafe_code, reason = "test runs C ABI inference")]
    // SAFETY: `rgba_ptr` holds `rgba_len` valid initialized bytes.
    let status = unsafe { vision_infer_rgba(handle, 8, 8, rgba_ptr, rgba_len, 350, 450, 64) };
    #[expect(unsafe_code, reason = "test releases C ABI rgba buffer")]
    // SAFETY: `rgba_ptr` was allocated by `vision_alloc(rgba_len)`.
    unsafe {
        vision_dealloc(rgba_ptr, rgba_len);
    };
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
