#![cfg_attr(not(feature = "wasm"), forbid(unsafe_code))]
#![expect(
    clippy::pub_use,
    reason = "the crate exposes one flat API over private modules"
)]

extern crate alloc;

mod db;
mod decode;
mod error;
mod gemm;
mod model;
mod ocr;
mod ops;
mod resize;
#[cfg(test)]
mod tests;
#[cfg(feature = "wasm")]
mod wasm;

pub use db::{DbScratch, Line, Point, Quad};
pub use decode::{
    CtcToken, DecodeOptions, Detection, DetectionKind, InferenceOutput, Orientation,
    decode_ctc_greedy, decode_ctc_into, decode_detections, decode_orientation,
};
pub use error::{VisionModelError, VisionModelErrorCode, VisionResult};
pub use model::{
    ALIGN_BYTES, HEADER_SIZE, LAYER_DESC_SIZE, LAYER_DESC_SIZE_V2, LAYER_FLAG_EXPLICIT_PAD,
    LAYER_FLAG_INT8_ACT, LAYER_FLAG_PREPACKED_NR8_K4, LAYER_FLAG_RESIDUAL_ADD,
    LAYER_FLAG_RESIDUAL_FROM_AUX, MODEL_FLAG_SIGNED_INPUT, RawForwardOutput, SHA256_SIZE,
    SKVM_MAGIC, SKVM_MODEL_KIND_OCR_DET_V1, SKVM_MODEL_KIND_OCR_REC_V1,
    SKVM_MODEL_KIND_SIGN_SPOTTER_V1, SKVM_VERSION, SKVM_VERSION_V2, SLOT_BACKBONE, SLOT_DET_HEAD,
    SLOT_DET_OUT, SLOT_MAIN, SLOT_ORIENT_OUT, SkvmHeader, SkvmLayer, SkvmModel,
};
pub use ocr::{Crop, LineScratch, crop_line, order_lines};
pub use ops::{Activation, InferenceWorkspace, LayerOp, Tensor};
#[cfg(feature = "wasm")]
pub use wasm::{
    vision_alloc, vision_db_gray, vision_dealloc, vision_free, vision_infer_rgba, vision_load,
    vision_ocr_gray, vision_page_rgba, vision_result_len, vision_result_ptr,
};
