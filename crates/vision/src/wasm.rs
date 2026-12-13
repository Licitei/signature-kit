#![expect(
    unsafe_code,
    reason = "the C ABI boundary hands raw pointers across the WebAssembly import surface"
)]

use core::ptr;
use std::sync::Mutex;

use crate::db::{CAPACITY, INVALID};
use crate::decode::DecodeOptions;
use crate::error::VisionModelErrorCode;
use crate::model::SkvmModel;
use crate::ops::InferenceWorkspace;
use crate::{
    ALIGN_BYTES, DbScratch, LineScratch, Point, Quad, SKVM_MODEL_KIND_OCR_DET_V1,
    SKVM_MODEL_KIND_OCR_REC_V1, SKVM_MODEL_KIND_SIGN_SPOTTER_V1, VisionModelError, VisionResult,
    order_lines,
};

static STATE: Mutex<VisionState> = Mutex::new(VisionState::new());
static UPLOADS: Mutex<Vec<Vec<u8>>> = Mutex::new(Vec::new());

#[derive(Clone, Copy)]
enum Inference {
    Db,
    Ocr(i32),
    Page,
}

struct VisionState {
    db: Option<DbScratch>,
    last_result: Vec<u8>,
    line: LineScratch,
    models: Vec<(i32, SkvmModel)>,
    next_handle: i32,
    workspace: InferenceWorkspace,
}

impl VisionState {
    const fn new() -> Self {
        Self {
            db: None,
            last_result: Vec::new(),
            line: LineScratch::new(),
            models: Vec::new(),
            next_handle: 1,
            workspace: InferenceWorkspace::empty(),
        }
    }

    fn run(
        &mut self,
        handle: i32,
        mode: Inference,
        size: [u16; 2],
        image: &[u8],
    ) -> VisionResult<()> {
        let missing =
            || VisionModelError::new(VisionModelErrorCode::ModelNotLoaded, "unknown model handle");
        let lookup = |id| {
            self.models
                .iter()
                .find(|(key, _)| *key == id)
                .map(|(_, model)| model)
                .ok_or_else(missing)
        };
        let model = lookup(handle)?;
        let [width, height] = size.map(u32::from);
        let result = &mut self.last_result;
        if matches!(mode, Inference::Page) {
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
        }
        if model.header().model_kind != SKVM_MODEL_KIND_OCR_DET_V1 {
            return Err(INVALID);
        }
        let recognition = if let Inference::Ocr(rec_handle) = mode {
            if rec_handle <= 0_i32 {
                return Err(INVALID);
            }
            let loaded = lookup(rec_handle)?;
            if loaded.header().model_kind != SKVM_MODEL_KIND_OCR_REC_V1 {
                return Err(INVALID);
            }
            Some(loaded)
        } else {
            None
        };
        let features = model
            .forward_pixels(width, height, 1, image, &mut self.workspace)?
            .tensor(0)?;
        let map_size = features
            .width
            .saturating_mul(features.height)
            .saturating_mul(4)
            .min(1024 * 1024);
        if self
            .db
            .as_ref()
            .is_none_or(|scratch| scratch.capacity() < map_size)
        {
            self.db = Some(DbScratch::new(map_size)?);
        }
        let (score, ratio, gap) = if model.layers().iter().any(|layer| {
            layer.op == crate::LayerOp::DwConv3x3 && layer.kernel_h == 7 && layer.kernel_w == 7
        }) && model
            .layers()
            .iter()
            .any(|layer| layer.op == crate::LayerOp::UpsampleBilinear2xAdd)
        {
            (0.42, 1.48, 0.25)
        } else {
            (0.6, 1.35, 0.4)
        };
        let candidates = self
            .db
            .as_mut()
            .ok_or(CAPACITY)?
            .detect(&features, size, 0.35, score, ratio)?;
        let (lines, theta) = order_lines(candidates, size, gap)?;
        result.extend_from_slice(&theta.to_le_bytes());
        push_count(result, lines.len())?;
        for line in lines {
            result.extend_from_slice(&line.score.to_le_bytes());
            push_quad(result, line.quad);
            if let Some(recognizer) = recognition {
                let gray = self.workspace.normalized_pixels().unwrap_or(image);
                self.line.prepare(gray, size, line.quad)?;
                let (crop, tokens) = self.line.recognize(recognizer, &mut self.workspace)?;
                push_count(result, tokens.len())?;
                for token in tokens {
                    result.extend_from_slice(&token.class_id.to_le_bytes());
                    result.extend_from_slice(&token.timestep.to_le_bytes());
                    result.extend_from_slice(&token.confidence.to_le_bytes());
                }
                let offset = result.len();
                let mut words = 0_u32;
                result.extend_from_slice(&words.to_le_bytes());
                crop.words(tokens, 1, |_tokens, quad| {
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

fn aligned(buffer: &[u8]) -> Option<&[u8]> {
    buffer.get(buffer.as_ptr().align_offset(ALIGN_BYTES)..)
}

fn uploaded(buffers: &[Vec<u8>], address: *const u8, len: u32) -> Option<&[u8]> {
    let size = usize::try_from(len).ok()?;
    buffers
        .iter()
        .filter_map(|buf| aligned(buf))
        .find(|buf| buf.as_ptr() == address)?
        .get(..size)
}

fn run_image(
    handle: i32,
    mode: Inference,
    width: u16,
    height: u16,
    ptr_buf: *const u8,
    len: u32,
) -> i32 {
    let Ok(mut state) = STATE.lock() else {
        return VisionModelErrorCode::InferenceFailed.as_abi_code();
    };
    state.last_result.clear();
    let Ok(buffers) = UPLOADS.lock() else {
        return INVALID.code().as_abi_code();
    };
    let Some(image) = uploaded(&buffers, ptr_buf, len) else {
        return INVALID.code().as_abi_code();
    };
    if len == 0 {
        return INVALID.code().as_abi_code();
    }
    match state.run(handle, mode, [width, height], image) {
        Ok(()) => 0,
        Err(err) => {
            state.last_result.clear();
            err.code().as_abi_code()
        }
    }
}

#[unsafe(no_mangle)]
#[must_use]
pub extern "C" fn vision_page_rgba(
    handle: i32,
    width: u16,
    height: u16,
    rgba: *const u8,
    len: u32,
) -> i32 {
    run_image(handle, Inference::Page, width, height, rgba, len)
}

#[unsafe(no_mangle)]
#[must_use]
pub extern "C" fn vision_db_gray(
    handle: i32,
    width: u16,
    height: u16,
    gray: *const u8,
    len: u32,
) -> i32 {
    run_image(handle, Inference::Db, width, height, gray, len)
}

#[unsafe(no_mangle)]
#[must_use]
pub extern "C" fn vision_ocr_gray(
    handle: i32,
    rec: i32,
    width: u16,
    height: u16,
    gray: *const u8,
    len: u32,
) -> i32 {
    run_image(handle, Inference::Ocr(rec), width, height, gray, len)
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
    let mut buffer = Vec::<u8>::new();
    if size == 0
        || buffer
            .try_reserve_exact(size.saturating_add(ALIGN_BYTES.saturating_sub(1)))
            .is_err()
    {
        return ptr::null_mut();
    }
    let Ok(mut buffers) = UPLOADS.lock() else {
        return ptr::null_mut();
    };
    let start = buffer.as_ptr().align_offset(ALIGN_BYTES);
    buffer.resize(start.saturating_add(size), 0);
    let address = buffer.as_mut_ptr().wrapping_add(start);
    buffers.push(buffer);
    address
}

#[unsafe(no_mangle)]
pub extern "C" fn vision_dealloc(ptr_buf: *mut u8, len: u32) {
    if let Ok(mut buffers) = UPLOADS.lock()
        && let Some(index) = buffers.iter().position(|buf| {
            aligned(buf).is_some_and(|bytes| {
                ptr::eq(bytes.as_ptr(), ptr_buf) && u32::try_from(bytes.len()) == Ok(len)
            })
        })
    {
        drop(buffers.swap_remove(index));
    }
}

#[unsafe(no_mangle)]
#[must_use]
pub extern "C" fn vision_load(ptr_buf: *const u8, len: u32) -> i32 {
    let Ok(buffers) = UPLOADS.lock() else {
        return INVALID.code().as_abi_code();
    };
    let Some(bytes) = uploaded(&buffers, ptr_buf, len) else {
        return INVALID.code().as_abi_code();
    };
    let model = match SkvmModel::from_bytes_with_payloads::<false>(bytes) {
        Ok(loaded) => loaded,
        Err(err) => return err.code().as_abi_code(),
    };
    drop(buffers);
    let Ok(mut state) = STATE.lock() else {
        return VisionModelErrorCode::InferenceFailed.as_abi_code();
    };
    let handle = state.next_handle;
    let Some(next) = handle.checked_add(1) else {
        return VisionModelErrorCode::InferenceFailed.as_abi_code();
    };
    state.next_handle = next;
    state.models.push((handle, model));
    handle
}

#[unsafe(no_mangle)]
#[must_use]
pub extern "C" fn vision_free(handle: i32) -> i32 {
    let Ok(mut state) = STATE.lock() else {
        return VisionModelErrorCode::InferenceFailed.as_abi_code();
    };
    let Some(index) = state.models.iter().position(|(id, _)| *id == handle) else {
        return VisionModelErrorCode::ModelNotLoaded.as_abi_code();
    };
    drop(state.models.swap_remove(index));
    if state.models.is_empty() {
        let next_handle = state.next_handle;
        *state = VisionState {
            next_handle,
            ..VisionState::new()
        };
    }
    0
}

#[unsafe(no_mangle)]
#[must_use]
pub extern "C" fn vision_infer_rgba(
    handle: i32,
    width: u32,
    height: u32,
    rgba_ptr: *const u8,
    rgba_len: u32,
    score_threshold_milli: u32,
    iou_threshold_milli: u32,
    max_detections: u32,
) -> i32 {
    let Ok(mut state) = STATE.lock() else {
        return VisionModelErrorCode::InferenceFailed.as_abi_code();
    };
    state.last_result.clear();
    let Ok(buffers) = UPLOADS.lock() else {
        return INVALID.code().as_abi_code();
    };
    let Some(rgba) = uploaded(&buffers, rgba_ptr, rgba_len) else {
        return INVALID.code().as_abi_code();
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
    let VisionState {
        models,
        workspace,
        last_result: encoded,
        ..
    } = &mut *state;
    let Some((_, entry)) = models.iter().find(|(id, _)| *id == handle) else {
        return VisionModelErrorCode::ModelNotLoaded.as_abi_code();
    };
    let output = match entry.infer_rgba_with_workspace(width, height, rgba, options, workspace) {
        Ok(res) => res,
        Err(err) => return err.code().as_abi_code(),
    };

    let Ok(det_count) = u32::try_from(output.detections.len()) else {
        return VisionModelErrorCode::InferenceFailed.as_abi_code();
    };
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

#[cfg(kani)]
mod proofs {
    use super::{ALIGN_BYTES, aligned, uploaded};

    #[kani::proof]
    #[kani::unwind(4)]
    fn uploads_require_a_live_base_and_bounded_length() {
        let mut buffers = vec![vec![0; ALIGN_BYTES + 3], vec![1; ALIGN_BYTES + 3]];
        let live = aligned(&buffers[0]).unwrap();
        let address = live.as_ptr();
        let len: u32 = kani::any();
        let found = uploaded(&buffers, address, len);
        assert_eq!(found.is_some(), len as usize <= live.len());
        if let Some(bytes) = found {
            assert_eq!(bytes.len(), len as usize);
            assert_eq!(bytes.as_ptr(), address);
        }
        assert!(uploaded(&buffers, address.wrapping_add(1), len).is_none());
        kani::cover!(found.is_some() && len > 0);
        kani::cover!(found.is_none() && len == u32::MAX);
        drop(buffers.swap_remove(0));
        let freed = uploaded(&buffers, address, len);
        assert!(freed.is_none());
        kani::cover!(len == 1 && freed.is_none());
    }
}
