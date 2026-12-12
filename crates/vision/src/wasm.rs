#![expect(
    unsafe_code,
    reason = "the C ABI boundary hands raw pointers across the WebAssembly import surface"
)]

use alloc::alloc::{alloc, dealloc};
use alloc::collections::BTreeMap;
use core::alloc::Layout;
use core::ptr;
use core::slice;
use std::sync::Mutex;

use crate::db::{CAPACITY, INVALID};
use crate::decode::{CtcToken, DecodeOptions, decode_ctc_into};
use crate::error::VisionModelErrorCode;
use crate::model::SkvmModel;
use crate::ops::InferenceWorkspace;
use crate::{
    DbScratch, Point, Quad, SKVM_MODEL_KIND_OCR_DET_V1, SKVM_MODEL_KIND_OCR_REC_V1,
    SKVM_MODEL_KIND_SIGN_SPOTTER_V1, VisionModelError, VisionResult, crop_line, order_lines,
};

static STATE: Mutex<VisionState> = Mutex::new(VisionState::new());

struct VisionState {
    crop: Vec<f32>,
    db: Option<DbScratch>,
    last_result: Vec<u8>,
    models: BTreeMap<i32, SkvmModel>,
    next_handle: i32,
    tokens: Vec<CtcToken>,
    workspace: InferenceWorkspace,
}

impl VisionState {
    const fn new() -> Self {
        Self {
            crop: Vec::new(),
            db: None,
            last_result: Vec::new(),
            models: BTreeMap::new(),
            next_handle: 1,
            tokens: Vec::new(),
            workspace: InferenceWorkspace::empty(),
        }
    }

    fn run(
        &mut self,
        handle: i32,
        rec: Option<i32>,
        size: [u16; 2],
        image: &[u8],
    ) -> VisionResult<()> {
        let missing =
            || VisionModelError::new(VisionModelErrorCode::ModelNotLoaded, "unknown model handle");
        let model = self.models.get(&handle).ok_or_else(missing)?;
        let [width, height] = size.map(u32::from);
        let result = &mut self.last_result;
        let Some(rec_handle) = rec else {
            if model.header().model_kind != SKVM_MODEL_KIND_SIGN_SPOTTER_V1 {
                return Err(INVALID);
            }
            let outputs = model.forward_pixels(width, height, 4, image, &mut self.workspace)?;
            for (slot, channels) in [(1, 2), (2, 8), (3, 4), (4, 5)] {
                let tensor = outputs.tensor(slot)?;
                if tensor.channels != channels {
                    return Err(INVALID);
                }
                for dim in tensor.shape() {
                    push_count(result, dim)?;
                }
                for value in tensor.pixels().flatten() {
                    result.extend_from_slice(&value.to_le_bytes());
                }
            }
            return Ok(());
        };
        if model.header().model_kind != SKVM_MODEL_KIND_OCR_DET_V1 {
            return Err(INVALID);
        }
        let recognition = if rec_handle == 0_i32 {
            None
        } else {
            let loaded = self.models.get(&rec_handle).ok_or_else(missing)?;
            if loaded.header().model_kind != SKVM_MODEL_KIND_OCR_REC_V1 {
                return Err(INVALID);
            }
            Some(loaded)
        };
        let features = model
            .forward_pixels(width, height, 1, image, &mut self.workspace)?
            .tensor(0)?;
        if self.db.is_none() {
            self.db = Some(DbScratch::new(1024 * 1024)?);
        }
        let candidates = self
            .db
            .as_mut()
            .ok_or(CAPACITY)?
            .detect(&features, size, 0.35, 0.6, 1.35)?;
        let (lines, theta) = order_lines(candidates, size, 0.4)?;
        result.extend_from_slice(&theta.to_le_bytes());
        push_count(result, lines.len())?;
        for line in lines {
            result.extend_from_slice(&line.score.to_le_bytes());
            push_quad(result, line.quad);
            if let Some(recognizer) = recognition {
                self.crop.resize(48 * 1600, 0.0);
                let crop = crop_line(image, size, line.quad, &mut self.crop)?;
                let input = self
                    .crop
                    .get(..crop.width().saturating_mul(48))
                    .ok_or(CAPACITY)?;
                let logits = recognizer
                    .forward_chw(48, crop.width(), input, &mut self.workspace)?
                    .tensor(0)?;
                decode_ctc_into(&logits, &mut self.tokens)?;
                push_count(result, self.tokens.len())?;
                for token in &self.tokens {
                    result.extend_from_slice(&token.class_id.to_le_bytes());
                    result.extend_from_slice(&token.timestep.to_le_bytes());
                    result.extend_from_slice(&token.confidence.to_le_bytes());
                }
                let offset = result.len();
                let mut words = 0_u32;
                result.extend_from_slice(&words.to_le_bytes());
                crop.words(&self.tokens, 1, |_tokens, quad| {
                    words = words.saturating_add(1);
                    push_quad(result, quad);
                })?;
                result
                    .get_mut(offset..offset.saturating_add(4))
                    .ok_or(CAPACITY)?
                    .copy_from_slice(&words.to_le_bytes());
            }
        }
        Ok(())
    }
}

fn push_count(out: &mut Vec<u8>, count: usize) -> VisionResult<()> {
    out.extend_from_slice(&u32::try_from(count).map_err(|_err| CAPACITY)?.to_le_bytes());
    Ok(())
}

fn push_quad(out: &mut Vec<u8>, quad: Quad) {
    for Point(x, y) in quad {
        out.extend_from_slice(&x.to_le_bytes());
        out.extend_from_slice(&y.to_le_bytes());
    }
}

unsafe fn run_image(
    handle: i32,
    rec: Option<i32>,
    width: u16,
    height: u16,
    ptr_buf: *const u8,
    len: u32,
) -> i32 {
    let Ok(mut state) = STATE.lock() else {
        return VisionModelErrorCode::InferenceFailed.as_abi_code();
    };
    state.last_result.clear();
    let Ok(size) = usize::try_from(len) else {
        return INVALID.code().as_abi_code();
    };
    if ptr_buf.is_null() || size == 0 || isize::try_from(size).is_err() {
        return INVALID.code().as_abi_code();
    }
    // SAFETY: The ABI caller owns this readable buffer for the call.
    let image = unsafe { slice::from_raw_parts(ptr_buf, size) };
    match state.run(handle, rec, [width, height], image) {
        Ok(()) => 0,
        Err(err) => {
            state.last_result.clear();
            err.code().as_abi_code()
        }
    }
}

/// # Safety
/// The input must remain readable for len bytes and disjoint from the result buffer.
#[unsafe(no_mangle)]
#[must_use]
pub unsafe extern "C" fn vision_page_rgba(
    handle: i32,
    width: u16,
    height: u16,
    rgba: *const u8,
    len: u32,
) -> i32 {
    // SAFETY: The input lifetime and length are guaranteed by the caller.
    unsafe { run_image(handle, None, width, height, rgba, len) }
}

/// # Safety
/// The input must remain readable for len bytes and disjoint from the result buffer.
#[unsafe(no_mangle)]
#[must_use]
pub unsafe extern "C" fn vision_db_gray(
    handle: i32,
    width: u16,
    height: u16,
    gray: *const u8,
    len: u32,
) -> i32 {
    // SAFETY: The input lifetime and length are guaranteed by the caller.
    unsafe { run_image(handle, Some(0), width, height, gray, len) }
}

/// # Safety
/// The input must remain readable for len bytes and disjoint from the result buffer.
#[unsafe(no_mangle)]
#[must_use]
pub unsafe extern "C" fn vision_ocr_gray(
    handle: i32,
    rec: i32,
    width: u16,
    height: u16,
    gray: *const u8,
    len: u32,
) -> i32 {
    if rec <= 0_i32 {
        return INVALID.code().as_abi_code();
    }
    // SAFETY: The input lifetime and length are guaranteed by the caller.
    unsafe { run_image(handle, Some(rec), width, height, gray, len) }
}

#[cfg(all(target_arch = "wasm32", target_feature = "simd128"))]
#[expect(
    clippy::cast_ptr_alignment,
    reason = "wasm32 v128_load performs unaligned 128-bit loads"
)]
#[inline]
pub(crate) fn dot_i8_panel_nr8_simd128(a_row: &[i8], w_panel: &[i8], k_blocks4: usize) -> [i32; 8] {
    use core::arch::wasm32::{
        i16x8, i16x8_extend_high_i8x16, i16x8_extend_low_i8x16, i32x4_add, i32x4_dot_i16x8,
        i32x4_extract_lane, i32x4_splat, v128, v128_load,
    };

    let mut acc01 = i32x4_splat(0);
    let mut acc23 = i32x4_splat(0);
    let mut acc45 = i32x4_splat(0);
    let mut acc67 = i32x4_splat(0);

    let (a_quads, _) = a_row.as_chunks::<4>();
    let (w_panels, _) = w_panel.as_chunks::<32>();

    for (a4, w32) in a_quads.iter().zip(w_panels.iter()).take(k_blocks4) {
        let a0 = i16::from(a4[0]);
        let a1 = i16::from(a4[1]);
        let a2 = i16::from(a4[2]);
        let a3 = i16::from(a4[3]);
        let a_vec = i16x8(a0, a1, a2, a3, a0, a1, a2, a3);

        let (lo_slice, hi_slice) = w32.split_at(16);
        let lo_ptr = lo_slice.as_ptr().cast::<v128>();
        let hi_ptr = hi_slice.as_ptr().cast::<v128>();
        // SAFETY: `lo_slice` has 16 initialized bytes and `v128_load` supports unaligned loads.
        let w_lo_bytes = unsafe { v128_load(lo_ptr) };
        // SAFETY: `hi_slice` has 16 initialized bytes and `v128_load` supports unaligned loads.
        let w_hi_bytes = unsafe { v128_load(hi_ptr) };

        let w01 = i16x8_extend_low_i8x16(w_lo_bytes);
        let w23 = i16x8_extend_high_i8x16(w_lo_bytes);
        let w45 = i16x8_extend_low_i8x16(w_hi_bytes);
        let w67 = i16x8_extend_high_i8x16(w_hi_bytes);

        acc01 = i32x4_add(acc01, i32x4_dot_i16x8(a_vec, w01));
        acc23 = i32x4_add(acc23, i32x4_dot_i16x8(a_vec, w23));
        acc45 = i32x4_add(acc45, i32x4_dot_i16x8(a_vec, w45));
        acc67 = i32x4_add(acc67, i32x4_dot_i16x8(a_vec, w67));
    }

    [
        i32x4_extract_lane::<0>(acc01).saturating_add(i32x4_extract_lane::<1>(acc01)),
        i32x4_extract_lane::<2>(acc01).saturating_add(i32x4_extract_lane::<3>(acc01)),
        i32x4_extract_lane::<0>(acc23).saturating_add(i32x4_extract_lane::<1>(acc23)),
        i32x4_extract_lane::<2>(acc23).saturating_add(i32x4_extract_lane::<3>(acc23)),
        i32x4_extract_lane::<0>(acc45).saturating_add(i32x4_extract_lane::<1>(acc45)),
        i32x4_extract_lane::<2>(acc45).saturating_add(i32x4_extract_lane::<3>(acc45)),
        i32x4_extract_lane::<0>(acc67).saturating_add(i32x4_extract_lane::<1>(acc67)),
        i32x4_extract_lane::<2>(acc67).saturating_add(i32x4_extract_lane::<3>(acc67)),
    ]
}

#[unsafe(no_mangle)]
#[must_use]
pub extern "C" fn vision_alloc(len: u32) -> *mut u8 {
    let Ok(size) = usize::try_from(len) else {
        return ptr::null_mut();
    };
    if size == 0 {
        return ptr::null_mut();
    }
    let Ok(layout) = Layout::from_size_align(size, 16) else {
        return ptr::null_mut();
    };
    // SAFETY: `size` is non-zero and `layout` is a valid 16-byte aligned layout.
    unsafe { alloc(layout) }
}

/// # Safety
///
/// `ptr_buf` must be null or a pointer previously returned by `vision_alloc` with the exact same `len`.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn vision_dealloc(ptr_buf: *mut u8, len: u32) {
    if ptr_buf.is_null() {
        return;
    }
    let Ok(size) = usize::try_from(len) else {
        return;
    };
    if size == 0 {
        return;
    }
    if let Ok(layout) = Layout::from_size_align(size, 16) {
        // SAFETY: `ptr_buf` was allocated with `vision_alloc(len)` using the same 16-byte aligned layout.
        unsafe { dealloc(ptr_buf, layout) };
    }
}

/// # Safety
///
/// `ptr_buf` must be valid for reads of `len` bytes for the duration of this call.
#[unsafe(no_mangle)]
#[must_use]
pub unsafe extern "C" fn vision_load(ptr_buf: *const u8, len: u32) -> i32 {
    if ptr_buf.is_null() {
        return VisionModelErrorCode::InvalidInput.as_abi_code();
    }
    let Ok(size) = usize::try_from(len) else {
        return VisionModelErrorCode::InvalidInput.as_abi_code();
    };
    if size == 0 {
        return VisionModelErrorCode::ModelCorrupt.as_abi_code();
    }
    // SAFETY: Caller guarantees `ptr_buf` is valid for reads of `size` bytes.
    let bytes = unsafe { slice::from_raw_parts(ptr_buf, size) };
    let model = match SkvmModel::from_bytes(bytes) {
        Ok(loaded) => loaded,
        Err(err) => return err.code().as_abi_code(),
    };
    let Ok(mut state) = STATE.lock() else {
        return VisionModelErrorCode::InferenceFailed.as_abi_code();
    };
    let handle = state.next_handle;
    let Some(next) = handle.checked_add(1) else {
        return VisionModelErrorCode::InferenceFailed.as_abi_code();
    };
    state.next_handle = next;
    drop(state.models.insert(handle, model));
    handle
}

#[unsafe(no_mangle)]
#[must_use]
pub extern "C" fn vision_free(handle: i32) -> i32 {
    let Ok(mut state) = STATE.lock() else {
        return VisionModelErrorCode::InferenceFailed.as_abi_code();
    };
    if state.models.remove(&handle).is_some() {
        if state.models.is_empty() {
            let next_handle = state.next_handle;
            *state = VisionState {
                next_handle,
                ..VisionState::new()
            };
        }
        0
    } else {
        VisionModelErrorCode::ModelNotLoaded.as_abi_code()
    }
}

/// # Safety
///
/// `rgba_ptr` must be valid for reads of `rgba_len` bytes for the duration of this call.
#[unsafe(no_mangle)]
#[must_use]
pub unsafe extern "C" fn vision_infer_rgba(
    handle: i32,
    width: u32,
    height: u32,
    rgba_ptr: *const u8,
    rgba_len: u32,
    score_threshold_milli: u32,
    iou_threshold_milli: u32,
    max_detections: u32,
) -> i32 {
    if rgba_ptr.is_null() {
        return VisionModelErrorCode::InvalidInput.as_abi_code();
    }
    let Ok(size) = usize::try_from(rgba_len) else {
        return VisionModelErrorCode::InvalidInput.as_abi_code();
    };
    let Ok(max_det) = usize::try_from(max_detections) else {
        return VisionModelErrorCode::InvalidInput.as_abi_code();
    };
    let Ok(score_u16) = u16::try_from(score_threshold_milli.min(1000)) else {
        return VisionModelErrorCode::InvalidInput.as_abi_code();
    };
    let Ok(iou_u16) = u16::try_from(iou_threshold_milli.min(1000)) else {
        return VisionModelErrorCode::InvalidInput.as_abi_code();
    };
    let options = DecodeOptions::new(
        f32::from(score_u16) / 1000.0,
        f32::from(iou_u16) / 1000.0,
        max_det,
    );
    // SAFETY: Caller guarantees `rgba_ptr` is valid for reads of `size` bytes.
    let rgba = unsafe { slice::from_raw_parts(rgba_ptr, size) };

    let Ok(mut state) = STATE.lock() else {
        return VisionModelErrorCode::InferenceFailed.as_abi_code();
    };
    let VisionState {
        models,
        workspace,
        last_result: encoded,
        ..
    } = &mut *state;
    let Some(entry) = models.get(&handle) else {
        return VisionModelErrorCode::ModelNotLoaded.as_abi_code();
    };
    let output = match entry.infer_rgba_with_workspace(width, height, rgba, options, workspace) {
        Ok(res) => res,
        Err(err) => return err.code().as_abi_code(),
    };

    let Ok(det_count) = u32::try_from(output.detections.len()) else {
        return VisionModelErrorCode::InferenceFailed.as_abi_code();
    };
    encoded.clear();
    encoded.extend_from_slice(&u32::from(output.orientation.degrees()).to_le_bytes());
    encoded.extend_from_slice(&output.orientation_confidence.to_le_bytes());
    encoded.extend_from_slice(&det_count.to_le_bytes());
    for det in &output.detections {
        encoded.extend_from_slice(&det.kind.class_id().to_le_bytes());
        encoded.extend_from_slice(&det.confidence.to_le_bytes());
        for coord in det.box_norm {
            encoded.extend_from_slice(&coord.to_le_bytes());
        }
    }
    0
}

#[unsafe(no_mangle)]
#[must_use]
pub extern "C" fn vision_result_ptr() -> *const u8 {
    let Ok(state) = STATE.lock() else {
        return ptr::null();
    };
    state.last_result.as_ptr()
}

#[unsafe(no_mangle)]
#[must_use]
pub extern "C" fn vision_result_len() -> u32 {
    let Ok(state) = STATE.lock() else {
        return 0;
    };
    u32::try_from(state.last_result.len()).unwrap_or(0)
}
