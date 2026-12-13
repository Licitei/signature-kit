#![forbid(unsafe_code)]

use core::cmp::Ordering;
use core::f32::consts::LOG2_E;

use crate::Tensor;
use crate::error::{VisionModelError, VisionModelErrorCode, VisionResult};

#[derive(Clone, Copy, Debug, Eq, Hash, PartialEq)]
#[non_exhaustive]
pub enum DetectionKind {
    ExistingSignature,
    RubricZone,
    SignatureSlot,
    StampObstacle,
}

impl DetectionKind {
    #[inline]
    #[must_use]
    pub const fn class_id(self) -> u32 {
        match self {
            Self::SignatureSlot => 0,
            Self::ExistingSignature => 1,
            Self::RubricZone => 2,
            Self::StampObstacle => 3,
        }
    }

    #[inline]
    #[must_use]
    pub const fn from_class_id(class_id: usize) -> Option<Self> {
        match class_id {
            0 => Some(Self::SignatureSlot),
            1 => Some(Self::ExistingSignature),
            2 => Some(Self::RubricZone),
            3 => Some(Self::StampObstacle),
            _ => None,
        }
    }
}

#[derive(Clone, Copy, Debug, Eq, Hash, PartialEq)]
#[non_exhaustive]
pub enum Orientation {
    Deg0,
    Deg180,
    Deg270,
    Deg90,
}

impl Orientation {
    #[inline]
    #[must_use]
    pub const fn degrees(self) -> u16 {
        match self {
            Self::Deg0 => 0,
            Self::Deg90 => 90,
            Self::Deg180 => 180,
            Self::Deg270 => 270,
        }
    }

    #[inline]
    #[must_use]
    pub const fn from_index(index: usize) -> Option<Self> {
        match index {
            0 => Some(Self::Deg0),
            1 => Some(Self::Deg90),
            2 => Some(Self::Deg180),
            3 => Some(Self::Deg270),
            _ => None,
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq)]
#[non_exhaustive]
pub struct CtcToken {
    pub class_id: u32,
    pub confidence: f32,
    pub timestep: u32,
}

#[derive(Clone, Copy, Debug, PartialEq)]
#[non_exhaustive]
pub struct Detection {
    pub box_norm: [f32; 4],
    pub confidence: f32,
    pub kind: DetectionKind,
}

#[derive(Clone, Copy, Debug, PartialEq)]
#[non_exhaustive]
pub struct DecodeOptions {
    pub iou_threshold: f32,
    pub max_detections: usize,
    pub score_threshold: f32,
}

impl DecodeOptions {
    #[inline]
    #[must_use]
    pub const fn new(score_threshold: f32, iou_threshold: f32, max_detections: usize) -> Self {
        Self {
            iou_threshold,
            max_detections,
            score_threshold,
        }
    }
}

impl Default for DecodeOptions {
    #[inline]
    fn default() -> Self {
        Self {
            iou_threshold: 0.45,
            max_detections: 64,
            score_threshold: 0.35,
        }
    }
}

#[derive(Clone, Debug, PartialEq)]
#[non_exhaustive]
pub struct InferenceOutput {
    pub detections: Vec<Detection>,
    pub orientation: Orientation,
    pub orientation_confidence: f32,
}

#[derive(Clone, Copy, Debug)]
struct Candidate {
    cell_x: usize,
    cell_y: usize,
    class_id: usize,
    detection: Detection,
}

#[derive(Clone, Copy, Debug)]
struct GridPlanes {
    cols: usize,
    cols_float: f32,
    height_plane: usize,
    off_x_plane: usize,
    off_y_plane: usize,
    plane_len: usize,
    rows: usize,
    rows_float: f32,
    width_plane: usize,
}

#[inline]
#[must_use]
pub(crate) fn sigmoid(x: f32) -> f32 {
    1.0 / (1.0 + (-x).exp())
}

fn box_iou(left: [f32; 4], right: [f32; 4]) -> f32 {
    let ix0 = left[0].max(right[0]);
    let iy0 = left[1].max(right[1]);
    let ix1 = left[2].min(right[2]);
    let iy1 = left[3].min(right[3]);
    let inter = (ix1 - ix0).max(0.0) * (iy1 - iy0).max(0.0);
    let area_l = (left[2] - left[0]).max(0.0) * (left[3] - left[1]).max(0.0);
    let area_r = (right[2] - right[0]).max(0.0) * (right[3] - right[1]).max(0.0);
    let union = area_l + area_r - inter;
    if union <= 0.0 { 0.0 } else { inter / union }
}

fn is_local_peak(
    det_map: &[f32],
    plane_off: usize,
    rows: usize,
    cols: usize,
    cell_y: usize,
    cell_x: usize,
    center_logit: f32,
) -> bool {
    let y_start = cell_y.saturating_sub(1);
    let y_end = cell_y.saturating_add(1).min(rows.saturating_sub(1));
    let x_start = cell_x.saturating_sub(1);
    let x_end = cell_x.saturating_add(1).min(cols.saturating_sub(1));

    for ny in y_start..=y_end {
        let row_off = plane_off.saturating_add(ny.saturating_mul(cols));
        for nx in x_start..=x_end {
            if ny == cell_y && nx == cell_x {
                continue;
            }
            if let Some(&neighbor) = det_map.get(row_off.saturating_add(nx))
                && neighbor > center_logit
            {
                return false;
            }
        }
    }
    true
}

fn collect_class_candidates(
    det_map: &[f32],
    grid: GridPlanes,
    class_id: usize,
    kind: DetectionKind,
    score_threshold: f32,
    candidates: &mut Vec<Candidate>,
) -> VisionResult<()> {
    let plane_off = class_id.saturating_mul(grid.plane_len);
    for cell_y in 0..grid.rows {
        let row_idx = u16::try_from(cell_y).map_err(|_err| {
            VisionModelError::new(
                VisionModelErrorCode::InferenceFailed,
                "grid y coordinate exceeds u16 range",
            )
        })?;
        let row_local = cell_y.saturating_mul(grid.cols);
        for cell_x in 0..grid.cols {
            let col_idx = u16::try_from(cell_x).map_err(|_err| {
                VisionModelError::new(
                    VisionModelErrorCode::InferenceFailed,
                    "grid x coordinate exceeds u16 range",
                )
            })?;
            let cell = row_local.saturating_add(cell_x);
            let Some(&logit) = det_map.get(plane_off.saturating_add(cell)) else {
                continue;
            };
            let score = sigmoid(logit);
            if !score.is_finite() || score < score_threshold {
                continue;
            }
            if !is_local_peak(
                det_map, plane_off, grid.rows, grid.cols, cell_y, cell_x, logit,
            ) {
                continue;
            }
            let (Some(&raw_off_x), Some(&raw_off_y), Some(&raw_width), Some(&raw_height)) = (
                det_map.get(grid.off_x_plane.saturating_add(cell)),
                det_map.get(grid.off_y_plane.saturating_add(cell)),
                det_map.get(grid.width_plane.saturating_add(cell)),
                det_map.get(grid.height_plane.saturating_add(cell)),
            ) else {
                continue;
            };

            let cx = (f32::from(col_idx) + sigmoid(raw_off_x)) / grid.cols_float;
            let cy = (f32::from(row_idx) + sigmoid(raw_off_y)) / grid.rows_float;
            let box_width = sigmoid(raw_width);
            let box_height = sigmoid(raw_height);

            let x0 = (cx - box_width * 0.5).clamp(0.0, 1.0);
            let y0 = (cy - box_height * 0.5).clamp(0.0, 1.0);
            let x1 = (cx + box_width * 0.5).clamp(0.0, 1.0);
            let y1 = (cy + box_height * 0.5).clamp(0.0, 1.0);
            if x1 <= x0 || y1 <= y0 {
                continue;
            }
            candidates.push(Candidate {
                cell_x,
                cell_y,
                class_id,
                detection: Detection {
                    box_norm: [x0, y0, x1, y1],
                    confidence: score.clamp(0.0, 1.0),
                    kind,
                },
            });
        }
    }
    Ok(())
}

/// # Errors
///
/// Returns `VisionModelErrorCode::InferenceFailed` if the detection map shape is invalid.
#[inline]
pub fn decode_detections(
    det_map: &[f32],
    num_classes: usize,
    rows: usize,
    cols: usize,
    options: DecodeOptions,
) -> VisionResult<Vec<Detection>> {
    let expected_channels = num_classes.checked_add(4).ok_or_else(|| {
        VisionModelError::new(
            VisionModelErrorCode::InferenceFailed,
            "detection head channel count overflow",
        )
    })?;
    let plane_len = rows.checked_mul(cols).ok_or_else(|| {
        VisionModelError::new(
            VisionModelErrorCode::InferenceFailed,
            "detection grid size overflow",
        )
    })?;
    let expected_len = expected_channels.checked_mul(plane_len).ok_or_else(|| {
        VisionModelError::new(
            VisionModelErrorCode::InferenceFailed,
            "detection map length overflow",
        )
    })?;
    if rows == 0 || cols == 0 || det_map.len() != expected_len {
        return Err(VisionModelError::new(
            VisionModelErrorCode::InferenceFailed,
            "detection map buffer length does not match expected shape",
        ));
    }

    let cols_int = u16::try_from(cols).map_err(|_err| {
        VisionModelError::new(
            VisionModelErrorCode::InferenceFailed,
            "detection grid width exceeds u16 range",
        )
    })?;
    let rows_int = u16::try_from(rows).map_err(|_err| {
        VisionModelError::new(
            VisionModelErrorCode::InferenceFailed,
            "detection grid height exceeds u16 range",
        )
    })?;

    let grid = GridPlanes {
        cols,
        cols_float: f32::from(cols_int),
        height_plane: num_classes.saturating_add(3).saturating_mul(plane_len),
        off_x_plane: num_classes.saturating_mul(plane_len),
        off_y_plane: num_classes.saturating_add(1).saturating_mul(plane_len),
        plane_len,
        rows,
        rows_float: f32::from(rows_int),
        width_plane: num_classes.saturating_add(2).saturating_mul(plane_len),
    };

    let mut candidates = Vec::new();
    for class_id in 0..num_classes {
        let Some(kind) = DetectionKind::from_class_id(class_id) else {
            continue;
        };
        collect_class_candidates(
            det_map,
            grid,
            class_id,
            kind,
            options.score_threshold,
            &mut candidates,
        )?;
    }

    candidates.sort_by(|left, right| {
        right
            .detection
            .confidence
            .total_cmp(&left.detection.confidence)
            .then_with(|| left.class_id.cmp(&right.class_id))
            .then_with(|| left.cell_y.cmp(&right.cell_y))
            .then_with(|| left.cell_x.cmp(&right.cell_x))
    });

    let mut kept: Vec<Detection> = Vec::new();
    for candidate in candidates {
        if kept.len() >= options.max_detections {
            break;
        }
        let suppressed = kept.iter().any(|existing| {
            existing.kind == candidate.detection.kind
                && box_iou(existing.box_norm, candidate.detection.box_norm) > options.iou_threshold
        });
        if !suppressed {
            kept.push(candidate.detection);
        }
    }

    Ok(kept)
}

/// # Errors
///
/// Returns `VisionModelErrorCode::InferenceFailed` if `orient_logits` does not contain 4 finite values.
#[inline]
pub fn decode_orientation(orient_logits: &[f32]) -> VisionResult<(Orientation, f32)> {
    if orient_logits.len() != 4 {
        return Err(VisionModelError::new(
            VisionModelErrorCode::InferenceFailed,
            "orientation logits must have exactly 4 entries",
        ));
    }
    let mut best_idx = 0_usize;
    let mut best_val = f32::NEG_INFINITY;
    for (idx, &logit) in orient_logits.iter().enumerate() {
        if !logit.is_finite() {
            return Err(VisionModelError::new(
                VisionModelErrorCode::InferenceFailed,
                "orientation logit is not finite",
            ));
        }
        if logit.total_cmp(&best_val) == Ordering::Greater {
            best_val = logit;
            best_idx = idx;
        }
    }

    let mut exp_sum = 0.0_f32;
    let mut best_exp = 0.0_f32;
    for (idx, &logit) in orient_logits.iter().enumerate() {
        let exp_val = (logit - best_val).exp();
        exp_sum += exp_val;
        if idx == best_idx {
            best_exp = exp_val;
        }
    }
    let confidence = if exp_sum > 0.0 && exp_sum.is_finite() {
        (best_exp / exp_sum).clamp(0.0, 1.0)
    } else {
        0.0
    };
    let orientation = Orientation::from_index(best_idx).ok_or_else(|| {
        VisionModelError::new(
            VisionModelErrorCode::InferenceFailed,
            "orientation argmax out of bounds",
        )
    })?;
    Ok((orientation, confidence))
}

/// # Errors
///
/// Returns `VisionModelErrorCode::InferenceFailed` if `logits_chw` does not match `num_classes * timesteps`
/// or contains non-finite values.
#[inline]
pub fn decode_ctc_greedy(
    logits_chw: &[f32],
    num_classes: usize,
    timesteps: usize,
) -> VisionResult<Vec<CtcToken>> {
    let expected = num_classes.checked_mul(timesteps).ok_or_else(|| {
        VisionModelError::new(
            VisionModelErrorCode::InferenceFailed,
            "ctc logits shape overflow",
        )
    })?;
    if num_classes == 0 || timesteps == 0 || logits_chw.len() != expected {
        return Err(VisionModelError::new(
            VisionModelErrorCode::InferenceFailed,
            "ctc logits length does not match num_classes * timesteps",
        ));
    }

    let mut tokens = Vec::new();
    decode_ctc(
        logits_chw,
        num_classes,
        timesteps,
        timesteps,
        1,
        &mut tokens,
    )?;
    Ok(tokens)
}

/// # Errors
/// Rejects non-sequence tensors or non-finite logits.
#[inline]
pub fn decode_ctc_into(logits: &Tensor<'_>, tokens: &mut Vec<CtcToken>) -> VisionResult<()> {
    if logits.height != 1 || logits.channels == 0 || logits.width == 0 {
        return Err(VisionModelError::new(
            VisionModelErrorCode::InferenceFailed,
            "invalid CTC sequence",
        ));
    }
    tokens.clear();
    decode_ctc(
        logits.data,
        logits.channels,
        logits.width,
        1,
        logits.stride,
        tokens,
    )
}

fn decode_ctc(
    data: &[f32],
    num_classes: usize,
    timesteps: usize,
    class_stride: usize,
    time_stride: usize,
    tokens: &mut Vec<CtcToken>,
) -> VisionResult<()> {
    let mut prev_class: Option<usize> = None;

    for step in 0..timesteps {
        let mut best_cls = 0_usize;
        let mut best_val = f32::NEG_INFINITY;
        for cls in 0..num_classes {
            let idx = cls
                .saturating_mul(class_stride)
                .saturating_add(step.saturating_mul(time_stride));
            let Some(&logit) = data.get(idx) else {
                continue;
            };
            if !logit.is_finite() {
                return Err(VisionModelError::new(
                    VisionModelErrorCode::InferenceFailed,
                    "ctc logit is not finite",
                ));
            }
            if logit.total_cmp(&best_val) == Ordering::Greater {
                best_val = logit;
                best_cls = cls;
            }
        }

        if best_cls != 0 && prev_class != Some(best_cls) {
            let mut exp_sum = 0.0_f32;
            for cls in 0..num_classes {
                let idx = cls
                    .saturating_mul(class_stride)
                    .saturating_add(step.saturating_mul(time_stride));
                if let Some(&logit) = data.get(idx) {
                    exp_sum += ((logit - best_val) * LOG2_E).exp2();
                }
            }
            let confidence = if exp_sum > 0.0 && exp_sum.is_finite() {
                (1.0 / exp_sum).clamp(0.0, 1.0)
            } else {
                0.0
            };
            let class_id = u32::try_from(best_cls).map_err(|_err| {
                VisionModelError::new(
                    VisionModelErrorCode::InferenceFailed,
                    "ctc class id exceeds u32 range",
                )
            })?;
            let timestep = u32::try_from(step).map_err(|_err| {
                VisionModelError::new(
                    VisionModelErrorCode::InferenceFailed,
                    "ctc timestep exceeds u32 range",
                )
            })?;
            tokens.push(CtcToken {
                class_id,
                confidence,
                timestep,
            });
        }
        prev_class = Some(best_cls);
    }

    Ok(())
}
