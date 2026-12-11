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

use crate::decode::DecodeOptions;
use crate::error::VisionModelErrorCode;
use crate::model::SkvmModel;

static STATE: Mutex<VisionState> = Mutex::new(VisionState::new());

struct VisionState {
    last_result: Vec<u8>,
    models: BTreeMap<i32, SkvmModel>,
    next_handle: i32,
}

impl VisionState {
    const fn new() -> Self {
        Self {
            last_result: Vec::new(),
            models: BTreeMap::new(),
            next_handle: 1,
        }
    }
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
    let Some(model) = state.models.get(&handle) else {
        return VisionModelErrorCode::ModelNotLoaded.as_abi_code();
    };
    let output = match model.infer_rgba_with_options(width, height, rgba, options) {
        Ok(res) => res,
        Err(err) => return err.code().as_abi_code(),
    };

    let Ok(det_count) = u32::try_from(output.detections.len()) else {
        return VisionModelErrorCode::InferenceFailed.as_abi_code();
    };
    let mut encoded =
        Vec::with_capacity(12_usize.saturating_add(output.detections.len().saturating_mul(24)));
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
    state.last_result = encoded;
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
