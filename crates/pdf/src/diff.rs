use alloc::collections::VecDeque;
use core::cmp::Ordering;
use core::mem;
use core::str;
use std::collections::HashMap;

use crate::display::{
    DisplayList, Matrix, NO_BLOB, OP_BLEND, OP_CLIP, OP_DASH, OP_FILL, OP_FILL_COLOR,
    OP_FILL_GRADIENT, OP_GLYPH, OP_GLYPH_DEFINE, OP_IMAGE, OP_LINE_CAP, OP_LINE_JOIN,
    OP_LINE_WIDTH, OP_MITER, OP_PATH, OP_RESTORE, OP_SAVE, OP_SHADE, OP_STROKE, OP_STROKE_COLOR,
    OP_STROKE_GRADIENT, OP_TEXT, OP_TEXT_CLIP, OP_TRANSFORM, PathData, VERB_CLOSE, VERB_CUBIC,
    VERB_LINE, VERB_MOVE, VERB_QUAD, multiply,
};
use crate::document::{Document, Page, borrow_pages};
use crate::failure::{Failure, Outcome};
use crate::inspection::Limits;
use crate::layout::{TextOptions, opened_text};
use crate::num::{bounded, f64_to_usize, sort_total, unit_to_u8, usize_to_f64, widen};
use crate::photo::jpeg_pixels;
use crate::render::{RenderSession, RenderedPage, opened_render};

const CELL_SHIFT: u32 = 3;
const CELL_SIZE: usize = 1 << CELL_SHIFT;
const CURVE_STEPS: usize = 8;
const GLYPH_CLIP: u8 = 4;
const GLYPH_FILL: u8 = 1;
const GLYPH_STROKE: u8 = 2;
const IDENTITY: Matrix = [1.0, 0.0, 0.0, 1.0, 0.0, 0.0];
const IMAGE_FLIP: Matrix = [1.0, 0.0, 0.0, -1.0, 0.0, 1.0];
const MAX_LCS_CELLS: usize = 0x0004_0000;
const MAX_RASTER_PIXELS: usize = 0x0100_0000;
const MAX_RENDER_SCALE: f64 = 16.0;
const RULE_EVENODD: u8 = 1;
const TEXT_FILL: u8 = 16;
const TEXT_STROKE: u8 = 32;

const FONT_5X7: [[u8; 7]; 95] = [
    [0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00],
    [0x04, 0x04, 0x04, 0x04, 0x04, 0x00, 0x04],
    [0x0a, 0x0a, 0x00, 0x00, 0x00, 0x00, 0x00],
    [0x0a, 0x1f, 0x0a, 0x0a, 0x1f, 0x0a, 0x00],
    [0x04, 0x0f, 0x14, 0x0e, 0x05, 0x1e, 0x04],
    [0x19, 0x19, 0x02, 0x04, 0x08, 0x13, 0x13],
    [0x08, 0x14, 0x14, 0x08, 0x15, 0x12, 0x0d],
    [0x04, 0x04, 0x00, 0x00, 0x00, 0x00, 0x00],
    [0x02, 0x04, 0x08, 0x08, 0x08, 0x04, 0x02],
    [0x08, 0x04, 0x02, 0x02, 0x02, 0x04, 0x08],
    [0x00, 0x0a, 0x04, 0x1f, 0x04, 0x0a, 0x00],
    [0x00, 0x04, 0x04, 0x1f, 0x04, 0x04, 0x00],
    [0x00, 0x00, 0x00, 0x00, 0x04, 0x04, 0x08],
    [0x00, 0x00, 0x00, 0x1f, 0x00, 0x00, 0x00],
    [0x00, 0x00, 0x00, 0x00, 0x00, 0x0c, 0x0c],
    [0x01, 0x02, 0x02, 0x04, 0x08, 0x08, 0x10],
    [0x0e, 0x11, 0x13, 0x15, 0x19, 0x11, 0x0e],
    [0x04, 0x0c, 0x04, 0x04, 0x04, 0x04, 0x0e],
    [0x0e, 0x11, 0x01, 0x06, 0x08, 0x10, 0x1f],
    [0x1f, 0x02, 0x04, 0x06, 0x01, 0x11, 0x0e],
    [0x02, 0x06, 0x0a, 0x12, 0x1f, 0x02, 0x02],
    [0x1f, 0x10, 0x1e, 0x01, 0x01, 0x11, 0x0e],
    [0x06, 0x08, 0x10, 0x1e, 0x11, 0x11, 0x0e],
    [0x1f, 0x01, 0x02, 0x04, 0x08, 0x08, 0x08],
    [0x0e, 0x11, 0x11, 0x0e, 0x11, 0x11, 0x0e],
    [0x0e, 0x11, 0x11, 0x0f, 0x01, 0x02, 0x0c],
    [0x00, 0x0c, 0x0c, 0x00, 0x0c, 0x0c, 0x00],
    [0x00, 0x0c, 0x0c, 0x00, 0x0c, 0x04, 0x08],
    [0x02, 0x04, 0x08, 0x10, 0x08, 0x04, 0x02],
    [0x00, 0x00, 0x1f, 0x00, 0x1f, 0x00, 0x00],
    [0x08, 0x04, 0x02, 0x01, 0x02, 0x04, 0x08],
    [0x0e, 0x11, 0x02, 0x04, 0x04, 0x00, 0x04],
    [0x0e, 0x11, 0x17, 0x15, 0x17, 0x10, 0x0f],
    [0x0e, 0x11, 0x11, 0x1f, 0x11, 0x11, 0x11],
    [0x1e, 0x11, 0x11, 0x1e, 0x11, 0x11, 0x1e],
    [0x0e, 0x11, 0x10, 0x10, 0x10, 0x11, 0x0e],
    [0x1c, 0x12, 0x11, 0x11, 0x11, 0x12, 0x1c],
    [0x1f, 0x10, 0x10, 0x1e, 0x10, 0x10, 0x1f],
    [0x1f, 0x10, 0x10, 0x1e, 0x10, 0x10, 0x10],
    [0x0e, 0x11, 0x10, 0x17, 0x11, 0x11, 0x0f],
    [0x11, 0x11, 0x11, 0x1f, 0x11, 0x11, 0x11],
    [0x0e, 0x04, 0x04, 0x04, 0x04, 0x04, 0x0e],
    [0x07, 0x02, 0x02, 0x02, 0x12, 0x12, 0x0c],
    [0x11, 0x12, 0x14, 0x18, 0x14, 0x12, 0x11],
    [0x10, 0x10, 0x10, 0x10, 0x10, 0x10, 0x1f],
    [0x11, 0x1b, 0x15, 0x15, 0x11, 0x11, 0x11],
    [0x11, 0x19, 0x15, 0x13, 0x11, 0x11, 0x11],
    [0x0e, 0x11, 0x11, 0x11, 0x11, 0x11, 0x0e],
    [0x1e, 0x11, 0x11, 0x1e, 0x10, 0x10, 0x10],
    [0x0e, 0x11, 0x11, 0x11, 0x15, 0x12, 0x0d],
    [0x1e, 0x11, 0x11, 0x1e, 0x14, 0x12, 0x11],
    [0x0f, 0x10, 0x10, 0x0e, 0x01, 0x01, 0x1e],
    [0x1f, 0x04, 0x04, 0x04, 0x04, 0x04, 0x04],
    [0x11, 0x11, 0x11, 0x11, 0x11, 0x11, 0x0e],
    [0x11, 0x11, 0x11, 0x11, 0x11, 0x0a, 0x04],
    [0x11, 0x11, 0x11, 0x15, 0x15, 0x1b, 0x11],
    [0x11, 0x11, 0x0a, 0x04, 0x0a, 0x11, 0x11],
    [0x11, 0x11, 0x0a, 0x04, 0x04, 0x04, 0x04],
    [0x1f, 0x01, 0x02, 0x04, 0x08, 0x10, 0x1f],
    [0x0e, 0x08, 0x08, 0x08, 0x08, 0x08, 0x0e],
    [0x10, 0x08, 0x08, 0x04, 0x02, 0x02, 0x01],
    [0x0e, 0x02, 0x02, 0x02, 0x02, 0x02, 0x0e],
    [0x04, 0x0a, 0x11, 0x00, 0x00, 0x00, 0x00],
    [0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x1f],
    [0x08, 0x04, 0x00, 0x00, 0x00, 0x00, 0x00],
    [0x00, 0x00, 0x0e, 0x01, 0x0f, 0x11, 0x0f],
    [0x10, 0x10, 0x1e, 0x11, 0x11, 0x11, 0x1e],
    [0x00, 0x00, 0x0f, 0x10, 0x10, 0x10, 0x0f],
    [0x01, 0x01, 0x0f, 0x11, 0x11, 0x11, 0x0f],
    [0x00, 0x00, 0x0e, 0x11, 0x1f, 0x10, 0x0e],
    [0x06, 0x08, 0x1e, 0x08, 0x08, 0x08, 0x08],
    [0x00, 0x00, 0x0f, 0x11, 0x0f, 0x01, 0x0e],
    [0x10, 0x10, 0x1e, 0x11, 0x11, 0x11, 0x11],
    [0x04, 0x00, 0x0c, 0x04, 0x04, 0x04, 0x0e],
    [0x02, 0x00, 0x06, 0x02, 0x02, 0x12, 0x0c],
    [0x10, 0x10, 0x12, 0x14, 0x18, 0x14, 0x12],
    [0x0c, 0x04, 0x04, 0x04, 0x04, 0x04, 0x0e],
    [0x00, 0x00, 0x1a, 0x15, 0x15, 0x11, 0x11],
    [0x00, 0x00, 0x1e, 0x11, 0x11, 0x11, 0x11],
    [0x00, 0x00, 0x0e, 0x11, 0x11, 0x11, 0x0e],
    [0x00, 0x00, 0x1e, 0x11, 0x1e, 0x10, 0x10],
    [0x00, 0x00, 0x0f, 0x11, 0x0f, 0x01, 0x01],
    [0x00, 0x00, 0x16, 0x19, 0x10, 0x10, 0x10],
    [0x00, 0x00, 0x0f, 0x10, 0x0e, 0x01, 0x1e],
    [0x08, 0x08, 0x1e, 0x08, 0x08, 0x09, 0x06],
    [0x00, 0x00, 0x11, 0x11, 0x11, 0x13, 0x0d],
    [0x00, 0x00, 0x11, 0x11, 0x11, 0x0a, 0x04],
    [0x00, 0x00, 0x11, 0x11, 0x15, 0x15, 0x0a],
    [0x00, 0x00, 0x11, 0x0a, 0x04, 0x0a, 0x11],
    [0x00, 0x00, 0x11, 0x11, 0x0f, 0x01, 0x0e],
    [0x00, 0x00, 0x1f, 0x02, 0x04, 0x08, 0x1f],
    [0x02, 0x04, 0x04, 0x08, 0x04, 0x04, 0x02],
    [0x04, 0x04, 0x04, 0x04, 0x04, 0x04, 0x04],
    [0x08, 0x04, 0x04, 0x02, 0x04, 0x04, 0x08],
    [0x00, 0x00, 0x08, 0x15, 0x02, 0x00, 0x00],
];

#[derive(Clone, Copy, Debug, PartialEq)]
#[expect(
    clippy::exhaustive_structs,
    reason = "the public diff API exposes its options struct directly"
)]
#[expect(
    clippy::module_name_repetitions,
    reason = "the public diff API names its options struct explicitly"
)]
pub struct DiffOptions {
    pub check_visual: bool,
    pub pixel_tolerance: u8,
    pub render_scale: f64,
}

impl Default for DiffOptions {
    #[expect(
        clippy::missing_inline_in_public_items,
        reason = "release LTO chooses inlining across the internal Rust boundary"
    )]
    fn default() -> Self {
        Self {
            check_visual: true,
            pixel_tolerance: 12,
            render_scale: 1.0,
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
#[expect(
    clippy::exhaustive_enums,
    reason = "the public diff API defines the closed set of text diff change kinds"
)]
#[expect(
    clippy::module_name_repetitions,
    reason = "the public diff API names its change kind explicitly"
)]
pub enum DiffChangeKind {
    Added,
    Modified,
    Removed,
}

#[derive(Clone, Debug, PartialEq, Eq)]
#[expect(
    clippy::exhaustive_structs,
    reason = "the public diff API exposes text diff changes directly"
)]
pub struct TextDiffChange {
    pub has_numeric_change: bool,
    pub kind: DiffChangeKind,
    pub left_text: Option<String>,
    pub right_text: Option<String>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
#[expect(
    clippy::exhaustive_enums,
    reason = "the public diff API defines the closed set of page diff statuses"
)]
pub enum PageDiffStatus {
    AddedPage,
    Identical,
    RemovedPage,
    TextAndVisualChanged,
    TextChanged,
    VisualOnlyChanged,
}

#[derive(Clone, Debug, PartialEq)]
#[expect(
    clippy::exhaustive_structs,
    reason = "the public diff API exposes per-page diff results directly"
)]
#[expect(
    clippy::module_name_repetitions,
    reason = "the public diff API names its page diff struct explicitly"
)]
pub struct PageDiff {
    pub changed_regions: Vec<[f64; 4]>,
    pub page_index: u32,
    pub status: PageDiffStatus,
    pub text_changes: Vec<TextDiffChange>,
    pub visual_diff_ratio: f64,
}

#[derive(Clone, Debug, PartialEq)]
#[expect(
    clippy::exhaustive_structs,
    reason = "the public diff API exposes the diff report directly"
)]
pub struct PdfDiffReport {
    pub identical: bool,
    pub left_pages: u32,
    pub pages: Vec<PageDiff>,
    pub right_pages: u32,
}

#[derive(Clone, Copy)]
enum BlobFormat {
    Jpeg,
    Rgba,
}

#[derive(Clone, Copy)]
enum GradientLayout {
    Pattern,
    Shading,
}

#[derive(Clone, Copy)]
enum LineOp<'line> {
    Added(&'line str),
    Equal,
    Removed(&'line str),
}

#[derive(Clone, Copy)]
struct CellBox {
    max_x: usize,
    max_y: usize,
    min_x: usize,
    min_y: usize,
}

struct Edge {
    dir: i32,
    x0: f64,
    x1: f64,
    y0: f64,
    y1: f64,
}

struct ImageDraw {
    alpha: u8,
    blob: u32,
    format: BlobFormat,
    height: u32,
    mask: u32,
    mask_format: BlobFormat,
    mask_height: u32,
    mask_width: u32,
    width: u32,
}

#[derive(Clone, Copy)]
struct Viewport {
    height: usize,
    inverse: Matrix,
    transform: Matrix,
    view: [f64; 4],
    width: usize,
}

struct Canvas {
    height: usize,
    pixels: Vec<u8>,
    width: usize,
}

impl Canvas {
    fn blend_pixel(&mut self, px: usize, py: usize, color: [u8; 4], clip: [usize; 4]) {
        if px < clip[0] || px >= clip[2] || py < clip[1] || py >= clip[3] {
            return;
        }
        let alpha = color[3];
        if alpha == 0 {
            return;
        }
        let offset = py
            .saturating_mul(self.width)
            .saturating_add(px)
            .saturating_mul(4);
        let Some(dst) = self.pixels.get_mut(offset..offset.saturating_add(4)) else {
            return;
        };
        if alpha == 255 {
            dst.copy_from_slice(&color);
            return;
        }
        let src_a = u16::from(alpha);
        let inv_a = 255_u16.saturating_sub(src_a);
        for (dst_ch, &src_ch) in dst.iter_mut().take(3).zip(color.iter().take(3)) {
            let mixed = u16::from(src_ch)
                .saturating_mul(src_a)
                .saturating_add(u16::from(*dst_ch).saturating_mul(inv_a));
            *dst_ch = div_255(mixed);
        }
        if let Some(dst_alpha) = dst.get_mut(3) {
            let tail = div_255(u16::from(*dst_alpha).saturating_mul(inv_a));
            *dst_alpha = alpha.saturating_add(tail);
        }
    }

    fn new(width: usize, height: usize) -> Self {
        let len = width.saturating_mul(height).saturating_mul(4);
        Self {
            height,
            pixels: vec![255_u8; len],
            width,
        }
    }

    fn pixel(&self, px: usize, py: usize) -> Option<[u8; 4]> {
        if px >= self.width || py >= self.height {
            return None;
        }
        let offset = py
            .saturating_mul(self.width)
            .saturating_add(px)
            .saturating_mul(4);
        let slice = self.pixels.get(offset..offset.saturating_add(4))?;
        <[u8; 4]>::try_from(slice).ok()
    }
}

#[derive(Clone)]
struct GradientPaint {
    coords: [f64; 6],
    matrix: Matrix,
    radial: bool,
    stops: Vec<(f64, [u8; 4])>,
}

impl GradientPaint {
    fn middle_color(&self) -> [u8; 4] {
        let mid = self.stops.len() >> 1_u32;
        self.stops
            .get(mid)
            .map_or([0, 0, 0, 255], |&(_, color)| color)
    }

    fn sample_at(&self, raw_pos: f64) -> [u8; 4] {
        let Some(&(first_t, first_c)) = self.stops.first() else {
            return [0, 0, 0, 255];
        };
        let pos = bounded(raw_pos, 0.0_f64, 1.0_f64);
        if pos <= first_t {
            return first_c;
        }
        let mut prev = (first_t, first_c);
        for &(next_t, next_c) in self.stops.iter().skip(1) {
            if pos <= next_t {
                let span = next_t - prev.0;
                if span <= 0.0_f64 {
                    return next_c;
                }
                let frac = (pos - prev.0) / span;
                let mut out = [0_u8; 4];
                for (slot, (&c0, &c1)) in out.iter_mut().zip(prev.1.iter().zip(next_c.iter())) {
                    let val = f64::from(c0) + (f64::from(c1) - f64::from(c0)) * frac;
                    *slot = unit_to_u8(val / 255.0_f64);
                }
                return out;
            }
            prev = (next_t, next_c);
        }
        prev.1
    }

    fn sample_device(&self, px: f64, py: f64, inverse_pattern: &Matrix) -> [u8; 4] {
        let (gx, gy) = apply_matrix(inverse_pattern, px, py);
        if self.radial {
            let dx = gx - self.coords[0];
            let dy = gy - self.coords[1];
            let dist = (dx * dx + dy * dy).sqrt();
            let r0 = self.coords[2].max(0.0_f64);
            let r1 = self.coords[5].max(r0 + 1e-6_f64);
            return self.sample_at((dist - r0) / (r1 - r0));
        }
        let dx = self.coords[2] - self.coords[0];
        let dy = self.coords[3] - self.coords[1];
        let len_sq = dx * dx + dy * dy;
        if len_sq <= 1e-12_f64 {
            return self.middle_color();
        }
        let pos = ((gx - self.coords[0]) * dx + (gy - self.coords[1]) * dy) / len_sq;
        self.sample_at(pos)
    }
}

#[derive(Clone)]
struct PaintState {
    clip: [usize; 4],
    ctm: Matrix,
    fill_color: [u8; 4],
    fill_gradient: Option<GradientPaint>,
    line_width: f64,
    stroke_color: [u8; 4],
    stroke_gradient: Option<GradientPaint>,
}

struct OpReader<'ops> {
    data: &'ops [u8],
    pos: usize,
}

impl<'ops> OpReader<'ops> {
    const fn done(&self) -> bool {
        self.pos >= self.data.len()
    }

    fn f32(&mut self) -> Option<f64> {
        let bytes: [u8; 4] = self.take(4)?.try_into().ok()?;
        Some(f64::from(f32::from_le_bytes(bytes)))
    }

    fn gradient(&mut self, layout: GradientLayout) -> Option<GradientPaint> {
        let flags = self.u8()?;
        let mut coords = [0.0_f64; 6];
        for slot in &mut coords {
            *slot = self.f32()?;
        }
        let matrix = match layout {
            GradientLayout::Pattern => self.matrix()?,
            GradientLayout::Shading => IDENTITY,
        };
        let count = widen(self.u32()?);
        let mut stops = Vec::with_capacity(count.min(256));
        for _ in 0..count {
            let offset = self.f32()?;
            let color: [u8; 4] = self.take(4)?.try_into().ok()?;
            stops.push((
                if offset.is_finite() {
                    bounded(offset, 0.0_f64, 1.0_f64)
                } else {
                    0.0_f64
                },
                color,
            ));
        }
        Some(GradientPaint {
            coords,
            matrix,
            radial: (flags & 1) != 0,
            stops,
        })
    }

    fn matrix(&mut self) -> Option<Matrix> {
        let mut out = [0.0_f64; 6];
        for slot in &mut out {
            *slot = self.f32()?;
        }
        Some(out)
    }

    fn path(&mut self) -> Option<PathData> {
        let verb_count = widen(self.u32()?);
        let verbs = self.take(verb_count)?.to_vec();
        let coord_count = widen(self.u32()?);
        let coord_bytes = self.take(coord_count.checked_mul(4)?)?;
        let mut coords = Vec::with_capacity(coord_count);
        for &chunk in coord_bytes.as_chunks::<4>().0 {
            coords.push(f32::from_le_bytes(chunk));
        }
        Some(PathData { coords, verbs })
    }

    fn take(&mut self, len: usize) -> Option<&'ops [u8]> {
        let end = self.pos.checked_add(len)?;
        let slice = self.data.get(self.pos..end)?;
        self.pos = end;
        Some(slice)
    }

    fn u32(&mut self) -> Option<u32> {
        let bytes: [u8; 4] = self.take(4)?.try_into().ok()?;
        Some(u32::from_le_bytes(bytes))
    }

    fn u8(&mut self) -> Option<u8> {
        let byte = self.data.get(self.pos).copied()?;
        self.pos = self.pos.saturating_add(1);
        Some(byte)
    }
}

struct Rasterizer<'blobs> {
    blobs: &'blobs [Vec<u8>],
    canvas: Canvas,
    current_path: Vec<Vec<(f64, f64)>>,
    glyphs: HashMap<u32, PathData>,
    pending_text_clip: Option<[usize; 4]>,
    stack: Vec<PaintState>,
    state: PaintState,
    viewport: Viewport,
}

impl<'blobs> Rasterizer<'blobs> {
    fn apply_text_clip(&mut self) {
        if let Some(bounds) = self.pending_text_clip.take() {
            let x0 = self.state.clip[0].max(bounds[0]);
            let y0 = self.state.clip[1].max(bounds[1]);
            let x1 = self.state.clip[2].min(bounds[2]).max(x0);
            let y1 = self.state.clip[3].min(bounds[3]).max(y0);
            self.state.clip = [x0, y0, x1, y1];
        }
    }

    fn execute_op(&mut self, code: u8, reader: &mut OpReader<'_>) -> bool {
        let device = multiply(&self.state.ctm, &self.viewport.transform);
        match code {
            OP_SAVE => self.stack.push(self.state.clone()),
            OP_RESTORE => {
                if let Some(prev) = self.stack.pop() {
                    self.state = prev;
                }
            }
            OP_TRANSFORM => {
                let Some(ctm) = reader.matrix() else {
                    return false;
                };
                self.state.ctm = ctm;
            }
            OP_PATH => {
                let Some(path) = reader.path() else {
                    return false;
                };
                self.current_path = flatten_path(&path, &device);
            }
            OP_FILL => {
                let Some(rule) = reader.u8() else {
                    return false;
                };
                self.paint_fill(rule);
            }
            OP_STROKE => self.paint_stroke(&device),
            OP_CLIP => {
                if reader.u8().is_none() {
                    return false;
                }
                self.state.clip = subpaths_bounds(&self.current_path, self.state.clip);
            }
            OP_FILL_COLOR => {
                let Some(bytes) = reader.take(4) else {
                    return false;
                };
                if let Ok(color) = <[u8; 4]>::try_from(bytes) {
                    self.state.fill_color = color;
                    self.state.fill_gradient = None;
                }
            }
            OP_STROKE_COLOR => {
                let Some(bytes) = reader.take(4) else {
                    return false;
                };
                if let Ok(color) = <[u8; 4]>::try_from(bytes) {
                    self.state.stroke_color = color;
                    self.state.stroke_gradient = None;
                }
            }
            OP_LINE_WIDTH => {
                let Some(width) = reader.f32() else {
                    return false;
                };
                if width.is_finite() && width >= 0.0_f64 {
                    self.state.line_width = width;
                }
            }
            OP_LINE_CAP | OP_LINE_JOIN | OP_BLEND => return reader.u8().is_some(),
            OP_MITER => return reader.f32().is_some(),
            OP_DASH => {
                let Some(count) = reader.u32() else {
                    return false;
                };
                let byte_len = widen(count).saturating_add(1).saturating_mul(4);
                return reader.take(byte_len).is_some();
            }
            OP_GLYPH_DEFINE => {
                let (Some(id), Some(path)) = (reader.u32(), reader.path()) else {
                    return false;
                };
                drop(self.glyphs.insert(id, path));
            }
            OP_GLYPH => return self.paint_glyph(reader, &device),
            OP_TEXT_CLIP => self.apply_text_clip(),
            OP_TEXT => return self.paint_text(reader, &device),
            OP_IMAGE => {
                let Some(op) = read_image_op(reader) else {
                    return false;
                };
                draw_image_op(&mut self.canvas, self.blobs, &op, &device, self.state.clip);
            }
            OP_SHADE => return self.paint_shade(reader, &device),
            OP_FILL_GRADIENT => {
                let Some(grad) = reader.gradient(GradientLayout::Pattern) else {
                    return false;
                };
                self.state.fill_gradient = Some(grad);
            }
            OP_STROKE_GRADIENT => {
                let Some(grad) = reader.gradient(GradientLayout::Pattern) else {
                    return false;
                };
                self.state.stroke_gradient = Some(grad);
            }
            _ => return false,
        }
        true
    }

    fn new(blobs: &'blobs [Vec<u8>], viewport: &Viewport) -> Self {
        let full_clip = [0, 0, viewport.width, viewport.height];
        Self {
            blobs,
            canvas: Canvas::new(viewport.width, viewport.height),
            current_path: Vec::new(),
            glyphs: HashMap::new(),
            pending_text_clip: None,
            stack: Vec::new(),
            state: PaintState {
                clip: full_clip,
                ctm: IDENTITY,
                fill_color: [0, 0, 0, 255],
                fill_gradient: None,
                line_width: 1.0,
                stroke_color: [0, 0, 0, 255],
                stroke_gradient: None,
            },
            viewport: *viewport,
        }
    }

    fn paint_fill(&mut self, rule: u8) {
        let grad_pair = self.state.fill_gradient.as_ref().and_then(|grad| {
            let pattern_device = multiply(&grad.matrix, &self.viewport.transform);
            invert_matrix(&pattern_device).map(|inv| (grad, inv))
        });
        fill_polylines(
            &mut self.canvas,
            &self.current_path,
            rule,
            self.state.fill_color,
            grad_pair.as_ref().map(|(grad, inv)| (*grad, inv)),
            self.state.clip,
        );
    }

    fn paint_glyph(&mut self, reader: &mut OpReader<'_>, device: &Matrix) -> bool {
        let (Some(modes), Some(id), Some(local)) = (reader.u8(), reader.u32(), reader.matrix())
        else {
            return false;
        };
        let Some(glyph_path) = self.glyphs.get(&id) else {
            return true;
        };
        let matrix = multiply(&local, device);
        let flattened = flatten_path(glyph_path, &matrix);
        if (modes & GLYPH_FILL) != 0 {
            let color = self
                .state
                .fill_gradient
                .as_ref()
                .map_or(self.state.fill_color, GradientPaint::middle_color);
            fill_polylines(
                &mut self.canvas,
                &flattened,
                0,
                color,
                None,
                self.state.clip,
            );
        }
        if (modes & GLYPH_STROKE) != 0 {
            let width_px = (self.state.line_width * device_scale(device)).max(1.0_f64);
            stroke_polylines(
                &mut self.canvas,
                &flattened,
                width_px * 0.5_f64,
                self.state.stroke_color,
                None,
                self.state.clip,
            );
        }
        if (modes & GLYPH_CLIP) != 0 {
            let bounds = subpaths_bounds(&flattened, self.state.clip);
            self.pending_text_clip = Some(self.pending_text_clip.map_or(bounds, |prev| {
                [
                    prev[0].min(bounds[0]),
                    prev[1].min(bounds[1]),
                    prev[2].max(bounds[2]),
                    prev[3].max(bounds[3]),
                ]
            }));
        }
        true
    }

    fn paint_shade(&mut self, reader: &mut OpReader<'_>, device: &Matrix) -> bool {
        let Some(grad) = reader.gradient(GradientLayout::Shading) else {
            return false;
        };
        if let Some(inv) = invert_matrix(device) {
            for py in self.state.clip[1]..self.state.clip[3] {
                let cy = usize_to_f64(py) + 0.5_f64;
                for px in self.state.clip[0]..self.state.clip[2] {
                    let cx = usize_to_f64(px) + 0.5_f64;
                    let color = grad.sample_device(cx, cy, &inv);
                    self.canvas.blend_pixel(px, py, color, self.state.clip);
                }
            }
        }
        true
    }

    fn paint_stroke(&mut self, device: &Matrix) {
        let width_px = (self.state.line_width * device_scale(device)).max(1.0_f64);
        let grad_pair = self.state.stroke_gradient.as_ref().and_then(|grad| {
            let pattern_device = multiply(&grad.matrix, &self.viewport.transform);
            invert_matrix(&pattern_device).map(|inv| (grad, inv))
        });
        stroke_polylines(
            &mut self.canvas,
            &self.current_path,
            width_px * 0.5_f64,
            self.state.stroke_color,
            grad_pair.as_ref().map(|(grad, inv)| (*grad, inv)),
            self.state.clip,
        );
    }

    fn paint_text(&mut self, reader: &mut OpReader<'_>, device: &Matrix) -> bool {
        let (Some(flags), Some(local), Some(width), Some(len)) =
            (reader.u8(), reader.matrix(), reader.f32(), reader.u32())
        else {
            return false;
        };
        let Some(text_bytes) = reader.take(widen(len)) else {
            return false;
        };
        if let Ok(text) = str::from_utf8(text_bytes) {
            let matrix = multiply(&local, device);
            if (flags & TEXT_FILL) != 0 {
                let color = self
                    .state
                    .fill_gradient
                    .as_ref()
                    .map_or(self.state.fill_color, GradientPaint::middle_color);
                draw_fallback_text(
                    &mut self.canvas,
                    text,
                    width,
                    &matrix,
                    color,
                    self.state.clip,
                );
            } else if (flags & TEXT_STROKE) != 0 {
                draw_fallback_text(
                    &mut self.canvas,
                    text,
                    width,
                    &matrix,
                    self.state.stroke_color,
                    self.state.clip,
                );
            }
        }
        true
    }
}

#[expect(
    clippy::missing_errors_doc,
    reason = "the TypeScript bindings document the public error contract"
)]
#[expect(
    clippy::missing_inline_in_public_items,
    reason = "release LTO chooses inlining across the internal Rust boundary"
)]
#[expect(
    clippy::module_name_repetitions,
    reason = "diff_pdfs is the explicit top-level public API"
)]
pub fn diff_pdfs(
    left: &[u8],
    right: &[u8],
    options: &DiffOptions,
    limits: &Limits,
) -> Outcome<PdfDiffReport> {
    if options.check_visual
        && (!options.render_scale.is_finite()
            || options.render_scale <= 0.0_f64
            || options.render_scale > MAX_RENDER_SCALE)
    {
        return Err(Failure::request("diff render_scale out of range"));
    }
    let left_doc = Document::open(left, limits)?;
    let right_doc = Document::open(right, limits)?;
    let left_entries: Vec<(usize, Page)> = left_doc.pages()?.into_iter().enumerate().collect();
    let right_entries: Vec<(usize, Page)> = right_doc.pages()?.into_iter().enumerate().collect();
    let left_borrowed = borrow_pages(&left_entries);
    let right_borrowed = borrow_pages(&right_entries);

    let text_options = TextOptions {
        drop_running: false,
        markdown: false,
        merge_across_pages: false,
    };
    let left_texts = opened_text(&left_doc, &left_borrowed, limits, text_options)?;
    let right_texts = opened_text(&right_doc, &right_borrowed, limits, text_options)?;

    let common = left_entries.len().min(right_entries.len());
    let total = left_entries.len().max(right_entries.len());
    let (left_rendered, right_rendered) = render_common_pages(
        &left_doc,
        &right_doc,
        &left_borrowed,
        &right_borrowed,
        common,
        *options,
        limits,
    )?;

    let mut pages = Vec::with_capacity(total);
    for index in 0..total {
        let page_index = u32::try_from(index)
            .ok()
            .ok_or_else(Failure::page_out_of_range)?;
        let entry = if index >= left_entries.len() {
            unmatched_page_diff(
                page_index,
                right_texts.get(index).map(String::as_str),
                right_entries
                    .get(index)
                    .map(|(_, page)| page.info().crop_box),
                DiffChangeKind::Added,
                PageDiffStatus::AddedPage,
                *options,
            )
        } else if index >= right_entries.len() {
            unmatched_page_diff(
                page_index,
                left_texts.get(index).map(String::as_str),
                left_entries
                    .get(index)
                    .map(|(_, page)| page.info().crop_box),
                DiffChangeKind::Removed,
                PageDiffStatus::RemovedPage,
                *options,
            )
        } else {
            matched_page_diff(
                page_index,
                left_texts.get(index).map(String::as_str),
                right_texts.get(index).map(String::as_str),
                left_rendered.get(index),
                right_rendered.get(index),
                *options,
            )
        };
        pages.push(entry);
    }

    let left_count = u32::try_from(left_entries.len())
        .ok()
        .ok_or_else(Failure::page_out_of_range)?;
    let right_count = u32::try_from(right_entries.len())
        .ok()
        .ok_or_else(Failure::page_out_of_range)?;
    let identical = left_count == right_count
        && pages
            .iter()
            .all(|page| page.status == PageDiffStatus::Identical);

    Ok(PdfDiffReport {
        identical,
        left_pages: left_count,
        pages,
        right_pages: right_count,
    })
}

fn render_common_pages(
    left_doc: &Document<'_>,
    right_doc: &Document<'_>,
    left_borrowed: &[(usize, &Page)],
    right_borrowed: &[(usize, &Page)],
    common: usize,
    options: DiffOptions,
    limits: &Limits,
) -> Outcome<(Vec<RenderedPage>, Vec<RenderedPage>)> {
    if !options.check_visual || common == 0 {
        return Ok((Vec::new(), Vec::new()));
    }
    let mut left_session = RenderSession::default();
    let mut right_session = RenderSession::default();
    let left_common = left_borrowed.get(..common).unwrap_or_default();
    let right_common = right_borrowed.get(..common).unwrap_or_default();
    Ok((
        opened_render(
            left_doc,
            left_common,
            options.render_scale,
            limits,
            &mut left_session,
        )?,
        opened_render(
            right_doc,
            right_common,
            options.render_scale,
            limits,
            &mut right_session,
        )?,
    ))
}

fn unmatched_page_diff(
    page_index: u32,
    text: Option<&str>,
    crop_box: Option<[f64; 4]>,
    kind: DiffChangeKind,
    status: PageDiffStatus,
    options: DiffOptions,
) -> PageDiff {
    let lines = text.map_or_else(Vec::new, normalized_lines);
    let text_changes = lines
        .into_iter()
        .map(|line| match kind {
            DiffChangeKind::Added => TextDiffChange {
                has_numeric_change: has_numeric_delta(None, Some(&line)),
                kind,
                left_text: None,
                right_text: Some(line),
            },
            DiffChangeKind::Removed | DiffChangeKind::Modified => TextDiffChange {
                has_numeric_change: has_numeric_delta(Some(&line), None),
                kind,
                left_text: Some(line),
                right_text: None,
            },
        })
        .collect();
    let (visual_diff_ratio, changed_regions) = if options.check_visual {
        (1.0_f64, crop_box.into_iter().collect())
    } else {
        (0.0_f64, Vec::new())
    };
    PageDiff {
        changed_regions,
        page_index,
        status,
        text_changes,
        visual_diff_ratio,
    }
}

fn matched_page_diff(
    page_index: u32,
    left_text: Option<&str>,
    right_text: Option<&str>,
    left_rendered: Option<&RenderedPage>,
    right_rendered: Option<&RenderedPage>,
    options: DiffOptions,
) -> PageDiff {
    let left_lines = left_text.map_or_else(Vec::new, normalized_lines);
    let right_lines = right_text.map_or_else(Vec::new, normalized_lines);
    let text_changes = diff_lines(&left_lines, &right_lines);

    let (visual_diff_ratio, changed_regions) = if options.check_visual {
        match (left_rendered, right_rendered) {
            (Some(left_page), Some(right_page)) => compare_rendered_pages(
                left_page,
                right_page,
                options.render_scale,
                options.pixel_tolerance,
            ),
            _ => (0.0_f64, Vec::new()),
        }
    } else {
        (0.0_f64, Vec::new())
    };

    let has_text = !text_changes.is_empty();
    let has_visual =
        options.check_visual && (!changed_regions.is_empty() || visual_diff_ratio > 0.0_f64);
    let status = match (has_text, has_visual) {
        (false, false) => PageDiffStatus::Identical,
        (true, false) => PageDiffStatus::TextChanged,
        (false, true) => PageDiffStatus::VisualOnlyChanged,
        (true, true) => PageDiffStatus::TextAndVisualChanged,
    };
    PageDiff {
        changed_regions,
        page_index,
        status,
        text_changes,
        visual_diff_ratio,
    }
}

fn normalized_lines(text: &str) -> Vec<String> {
    text.lines()
        .map(|line| line.split_whitespace().collect::<Vec<_>>().join(" "))
        .filter(|line| !line.is_empty())
        .collect()
}

fn diff_lines(left: &[String], right: &[String]) -> Vec<TextDiffChange> {
    let mut prefix = 0_usize;
    while prefix < left.len() && prefix < right.len() && left.get(prefix) == right.get(prefix) {
        prefix = prefix.saturating_add(1);
    }
    let mut left_end = left.len();
    let mut right_end = right.len();
    while left_end > prefix && right_end > prefix {
        let left_tail = left.get(left_end.saturating_sub(1));
        let right_tail = right.get(right_end.saturating_sub(1));
        if left_tail != right_tail {
            break;
        }
        left_end = left_end.saturating_sub(1);
        right_end = right_end.saturating_sub(1);
    }
    let left_mid = left.get(prefix..left_end).unwrap_or_default();
    let right_mid = right.get(prefix..right_end).unwrap_or_default();
    if left_mid.is_empty() && right_mid.is_empty() {
        return Vec::new();
    }
    let ops = lcs_diff_ops(left_mid, right_mid);
    group_diff_ops(&ops)
}

fn lcs_diff_ops<'line>(left: &'line [String], right: &'line [String]) -> Vec<LineOp<'line>> {
    let rows = left.len();
    let cols = right.len();
    if rows == 0 {
        return right
            .iter()
            .map(|line| LineOp::Added(line.as_str()))
            .collect();
    }
    if cols == 0 {
        return left
            .iter()
            .map(|line| LineOp::Removed(line.as_str()))
            .collect();
    }
    let stride = cols.saturating_add(1);
    let cells = rows.saturating_add(1).saturating_mul(stride);
    if cells > MAX_LCS_CELLS {
        let mut fallback = Vec::with_capacity(rows.saturating_add(cols));
        for line in left {
            fallback.push(LineOp::Removed(line.as_str()));
        }
        for line in right {
            fallback.push(LineOp::Added(line.as_str()));
        }
        return fallback;
    }

    let mut table = vec![0_u32; cells];
    for row in (0..rows).rev() {
        for col in (0..cols).rev() {
            let value = if left.get(row) == right.get(col) {
                let diag = row
                    .saturating_add(1)
                    .saturating_mul(stride)
                    .saturating_add(col.saturating_add(1));
                table.get(diag).copied().unwrap_or(0).saturating_add(1)
            } else {
                let down = row
                    .saturating_add(1)
                    .saturating_mul(stride)
                    .saturating_add(col);
                let next = row
                    .saturating_mul(stride)
                    .saturating_add(col.saturating_add(1));
                table
                    .get(down)
                    .copied()
                    .unwrap_or(0)
                    .max(table.get(next).copied().unwrap_or(0))
            };
            let cell = row.saturating_mul(stride).saturating_add(col);
            if let Some(slot) = table.get_mut(cell) {
                *slot = value;
            }
        }
    }

    let mut ops = Vec::with_capacity(rows.saturating_add(cols));
    let mut row = 0_usize;
    let mut col = 0_usize;
    while row < rows && col < cols {
        if left.get(row) == right.get(col) {
            ops.push(LineOp::Equal);
            row = row.saturating_add(1);
            col = col.saturating_add(1);
        } else {
            let down = table
                .get(
                    row.saturating_add(1)
                        .saturating_mul(stride)
                        .saturating_add(col),
                )
                .copied()
                .unwrap_or(0);
            let next = table
                .get(
                    row.saturating_mul(stride)
                        .saturating_add(col.saturating_add(1)),
                )
                .copied()
                .unwrap_or(0);
            if down >= next {
                if let Some(line) = left.get(row) {
                    ops.push(LineOp::Removed(line.as_str()));
                }
                row = row.saturating_add(1);
            } else {
                if let Some(line) = right.get(col) {
                    ops.push(LineOp::Added(line.as_str()));
                }
                col = col.saturating_add(1);
            }
        }
    }
    while row < rows {
        if let Some(line) = left.get(row) {
            ops.push(LineOp::Removed(line.as_str()));
        }
        row = row.saturating_add(1);
    }
    while col < cols {
        if let Some(line) = right.get(col) {
            ops.push(LineOp::Added(line.as_str()));
        }
        col = col.saturating_add(1);
    }
    ops
}

fn flush_hunk(
    pending_removed: &mut Vec<&str>,
    pending_added: &mut Vec<&str>,
    output: &mut Vec<TextDiffChange>,
) {
    let paired = pending_removed.len().min(pending_added.len());
    for idx in 0..paired {
        if let (Some(&left_str), Some(&right_str)) =
            (pending_removed.get(idx), pending_added.get(idx))
        {
            output.push(TextDiffChange {
                has_numeric_change: has_numeric_delta(Some(left_str), Some(right_str)),
                kind: DiffChangeKind::Modified,
                left_text: Some(left_str.to_owned()),
                right_text: Some(right_str.to_owned()),
            });
        }
    }
    for &left_str in pending_removed.get(paired..).unwrap_or_default() {
        output.push(TextDiffChange {
            has_numeric_change: has_numeric_delta(Some(left_str), None),
            kind: DiffChangeKind::Removed,
            left_text: Some(left_str.to_owned()),
            right_text: None,
        });
    }
    for &right_str in pending_added.get(paired..).unwrap_or_default() {
        output.push(TextDiffChange {
            has_numeric_change: has_numeric_delta(None, Some(right_str)),
            kind: DiffChangeKind::Added,
            left_text: None,
            right_text: Some(right_str.to_owned()),
        });
    }
    pending_removed.clear();
    pending_added.clear();
}

fn group_diff_ops(ops: &[LineOp<'_>]) -> Vec<TextDiffChange> {
    let mut changes = Vec::new();
    let mut removed: Vec<&str> = Vec::new();
    let mut added: Vec<&str> = Vec::new();
    for &op in ops {
        match op {
            LineOp::Equal => flush_hunk(&mut removed, &mut added, &mut changes),
            LineOp::Removed(line) => removed.push(line),
            LineOp::Added(line) => added.push(line),
        }
    }
    flush_hunk(&mut removed, &mut added, &mut changes);
    changes
}

fn has_numeric_delta(left: Option<&str>, right: Option<&str>) -> bool {
    match (left, right) {
        (Some(left_str), Some(right_str)) => {
            extract_numeric_tokens(left_str) != extract_numeric_tokens(right_str)
        }
        (Some(line), None) | (None, Some(line)) => !extract_numeric_tokens(line).is_empty(),
        (None, None) => false,
    }
}

fn currency_prefix(text: &str) -> Option<(&'static str, usize)> {
    for (prefix, canonical) in [
        ("US$", "US$"),
        ("USD", "USD"),
        ("BRL", "BRL"),
        ("EUR", "EUR"),
        ("R$", "R$"),
        ("U$", "U$"),
        ("$", "$"),
        ("\u{20ac}", "\u{20ac}"),
        ("\u{00a3}", "\u{00a3}"),
    ] {
        if text.starts_with(prefix) {
            return Some((canonical, prefix.len()));
        }
    }
    None
}

const fn is_numeric_separator(ch: char) -> bool {
    matches!(ch, '.' | ',' | '/' | '-' | ':')
}

fn extract_numeric_tokens(text: &str) -> Vec<String> {
    let mut tokens = Vec::new();
    let mut pos = 0_usize;
    while let Some(rest) = text.get(pos..) {
        if rest.is_empty() {
            break;
        }
        if let Some((canonical, prefix_len)) = currency_prefix(rest) {
            let after_prefix = rest.get(prefix_len..).unwrap_or_default();
            let trimmed = after_prefix.trim_start();
            let ws_len = after_prefix.len().saturating_sub(trimmed.len());
            if trimmed.chars().next().is_some_and(|ch| ch.is_ascii_digit()) {
                let (number, num_len) = scan_numeric_run(trimmed);
                let mut token = String::with_capacity(canonical.len().saturating_add(number.len()));
                token.push_str(canonical);
                token.push_str(number);
                tokens.push(token);
                pos = pos
                    .saturating_add(prefix_len)
                    .saturating_add(ws_len)
                    .saturating_add(num_len);
                continue;
            }
        }
        let Some(first) = rest.chars().next() else {
            break;
        };
        if first.is_ascii_digit() {
            let (number, num_len) = scan_numeric_run(rest);
            tokens.push(number.to_owned());
            pos = pos.saturating_add(num_len);
        } else {
            pos = pos.saturating_add(first.len_utf8());
        }
    }
    tokens
}

fn scan_numeric_run(text: &str) -> (&str, usize) {
    let mut end = 0_usize;
    let mut iter = text.char_indices().peekable();
    while let Some((index, ch)) = iter.next() {
        let continues = ch.is_ascii_digit()
            || (is_numeric_separator(ch)
                && iter
                    .peek()
                    .is_some_and(|&(_, next_ch)| next_ch.is_ascii_digit()));
        if continues {
            end = index.saturating_add(ch.len_utf8());
        } else {
            if ch == '%' {
                end = index.saturating_add(ch.len_utf8());
            }
            break;
        }
    }
    (text.get(..end).unwrap_or_default(), end)
}

fn div_255(value: u16) -> u8 {
    let biased = u32::from(value).saturating_add(128);
    let rounded = biased.saturating_add(biased >> 8_u32) >> 8_u32;
    u8::try_from(rounded.min(255)).unwrap_or(255)
}

fn compute_viewport(view: [f64; 4], rotate: i32, requested_scale: f64) -> Viewport {
    let [x0, y0, x1, y1] = view;
    let raw_w = (x1 - x0).abs().max(1.0_f64);
    let raw_h = (y1 - y0).abs().max(1.0_f64);
    let norm_rot = rotate.rem_euclid(360);
    let sideways = norm_rot == 90_i32 || norm_rot == 270_i32;
    let (base_w, base_h) = if sideways {
        (raw_h, raw_w)
    } else {
        (raw_w, raw_h)
    };
    let max_pixels = usize_to_f64(MAX_RASTER_PIXELS);
    let est_pixels = (base_w * requested_scale) * (base_h * requested_scale);
    let scale = if est_pixels > max_pixels && est_pixels > 0.0_f64 {
        requested_scale * (max_pixels / est_pixels).sqrt()
    } else {
        requested_scale
    };
    let width = f64_to_usize((base_w * scale).ceil()).max(1);
    let height = f64_to_usize((base_h * scale).ceil()).max(1);
    let transform: Matrix = match norm_rot {
        90_i32 => [0.0, scale, scale, 0.0, -y0 * scale, -x0 * scale],
        180_i32 => [-scale, 0.0, 0.0, scale, x1 * scale, -y0 * scale],
        270_i32 => [0.0, -scale, -scale, 0.0, y1 * scale, x1 * scale],
        _ => [scale, 0.0, 0.0, -scale, -x0 * scale, y1 * scale],
    };
    let inverse = invert_matrix(&transform).unwrap_or(IDENTITY);
    Viewport {
        height,
        inverse,
        transform,
        view,
        width,
    }
}

fn invert_matrix(matrix: &Matrix) -> Option<Matrix> {
    let [a, b, c, d, e, f] = *matrix;
    let det = a * d - b * c;
    if det == 0.0_f64 || !det.is_finite() {
        return None;
    }
    Some([
        d / det,
        -b / det,
        -c / det,
        a / det,
        (c * f - d * e) / det,
        (b * e - a * f) / det,
    ])
}

fn apply_matrix(matrix: &Matrix, x: f64, y: f64) -> (f64, f64) {
    (
        matrix[0] * x + matrix[2] * y + matrix[4],
        matrix[1] * x + matrix[3] * y + matrix[5],
    )
}

fn device_scale(matrix: &Matrix) -> f64 {
    (matrix[0] * matrix[3] - matrix[1] * matrix[2]).abs().sqrt()
}

fn read_image_op(reader: &mut OpReader<'_>) -> Option<ImageDraw> {
    let flags = reader.u8()?;
    let alpha = reader.u8()?;
    let blob = reader.u32()?;
    let width = reader.u32()?;
    let height = reader.u32()?;
    let mask = reader.u32()?;
    let mask_width = reader.u32()?;
    let mask_height = reader.u32()?;
    let _matte = reader.take(4)?;
    Some(ImageDraw {
        alpha,
        blob,
        format: if (flags & 1) != 0 {
            BlobFormat::Jpeg
        } else {
            BlobFormat::Rgba
        },
        height,
        mask,
        mask_format: if (flags & 2) != 0 {
            BlobFormat::Jpeg
        } else {
            BlobFormat::Rgba
        },
        mask_height,
        mask_width,
        width,
    })
}

fn decode_blob_rgba(
    blobs: &[Vec<u8>],
    blob_id: u32,
    format: BlobFormat,
    expected_w: u32,
    expected_h: u32,
) -> Option<(usize, usize, Vec<u8>)> {
    if blob_id == NO_BLOB {
        return None;
    }
    let data = blobs.get(widen(blob_id))?;
    if matches!(format, BlobFormat::Rgba) {
        let img_w = widen(expected_w);
        let img_h = widen(expected_h);
        let needed = img_w.checked_mul(img_h)?.checked_mul(4)?;
        if data.len() >= needed {
            return Some((img_w, img_h, data.get(..needed)?.to_vec()));
        }
        return None;
    }
    let decoded = jpeg_pixels(data, [0, 0], [0, u32::MAX]).ok()?;
    let img_w = widen(decoded.width);
    let img_h = widen(decoded.height);
    let count = img_w.checked_mul(img_h)?;
    let mut rgba = Vec::with_capacity(count.checked_mul(4)?);
    match decoded.channels {
        1 => {
            for &gray in decoded.samples.iter().take(count) {
                rgba.extend_from_slice(&[gray, gray, gray, 255]);
            }
        }
        3 => {
            for &[red, green, blue] in decoded.samples.as_chunks::<3>().0.iter().take(count) {
                rgba.extend_from_slice(&[red, green, blue, 255]);
            }
        }
        4 => {
            for &px in decoded.samples.as_chunks::<4>().0.iter().take(count) {
                rgba.extend_from_slice(&px);
            }
        }
        _ => return None,
    }
    Some((img_w, img_h, rgba))
}

fn flatten_path(path: &PathData, matrix: &Matrix) -> Vec<Vec<(f64, f64)>> {
    let mut subpaths: Vec<Vec<(f64, f64)>> = Vec::new();
    let mut current: Vec<(f64, f64)> = Vec::new();
    let mut cursor = 0_usize;
    let mut pen = (0.0_f64, 0.0_f64);
    let mut start = (0.0_f64, 0.0_f64);
    let mut next_coord = || -> Option<f64> {
        let value = path.coords.get(cursor).copied()?;
        cursor = cursor.saturating_add(1);
        Some(f64::from(value))
    };

    for &verb in &path.verbs {
        match verb {
            VERB_MOVE => {
                if !current.is_empty() {
                    subpaths.push(mem::take(&mut current));
                }
                let (Some(x), Some(y)) = (next_coord(), next_coord()) else {
                    break;
                };
                pen = apply_matrix(matrix, x, y);
                start = pen;
                current.push(pen);
            }
            VERB_LINE => {
                let (Some(x), Some(y)) = (next_coord(), next_coord()) else {
                    break;
                };
                pen = apply_matrix(matrix, x, y);
                current.push(pen);
            }
            VERB_QUAD => {
                let (Some(cx), Some(cy), Some(x), Some(y)) =
                    (next_coord(), next_coord(), next_coord(), next_coord())
                else {
                    break;
                };
                let p0 = pen;
                let p1 = apply_matrix(matrix, cx, cy);
                let p2 = apply_matrix(matrix, x, y);
                for step in 1..=CURVE_STEPS {
                    let frac = usize_to_f64(step) / usize_to_f64(CURVE_STEPS);
                    let inv = 1.0_f64 - frac;
                    let qx = inv * inv * p0.0 + 2.0_f64 * inv * frac * p1.0 + frac * frac * p2.0;
                    let qy = inv * inv * p0.1 + 2.0_f64 * inv * frac * p1.1 + frac * frac * p2.1;
                    current.push((qx, qy));
                }
                pen = p2;
            }
            VERB_CUBIC => {
                let (Some(x1), Some(y1), Some(x2), Some(y2), Some(x3), Some(y3)) = (
                    next_coord(),
                    next_coord(),
                    next_coord(),
                    next_coord(),
                    next_coord(),
                    next_coord(),
                ) else {
                    break;
                };
                let p0 = pen;
                let p1 = apply_matrix(matrix, x1, y1);
                let p2 = apply_matrix(matrix, x2, y2);
                let p3 = apply_matrix(matrix, x3, y3);
                for step in 1..=CURVE_STEPS {
                    let frac = usize_to_f64(step) / usize_to_f64(CURVE_STEPS);
                    let inv = 1.0_f64 - frac;
                    let inv2 = inv * inv;
                    let frac2 = frac * frac;
                    let qx = inv2 * inv * p0.0
                        + 3.0_f64 * inv2 * frac * p1.0
                        + 3.0_f64 * inv * frac2 * p2.0
                        + frac2 * frac * p3.0;
                    let qy = inv2 * inv * p0.1
                        + 3.0_f64 * inv2 * frac * p1.1
                        + 3.0_f64 * inv * frac2 * p2.1
                        + frac2 * frac * p3.1;
                    current.push((qx, qy));
                }
                pen = p3;
            }
            VERB_CLOSE => {
                if !current.is_empty() {
                    current.push(start);
                    subpaths.push(mem::take(&mut current));
                }
                pen = start;
            }
            _ => break,
        }
    }
    if !current.is_empty() {
        subpaths.push(current);
    }
    subpaths
}

fn fill_polylines(
    canvas: &mut Canvas,
    subpaths: &[Vec<(f64, f64)>],
    rule: u8,
    color: [u8; 4],
    gradient: Option<(&GradientPaint, &Matrix)>,
    clip: [usize; 4],
) {
    let mut edges: Vec<Edge> = Vec::new();
    let mut min_y = f64::INFINITY;
    let mut max_y = f64::NEG_INFINITY;
    for subpath in subpaths {
        if subpath.len() < 2 {
            continue;
        }
        let closed_end = subpath.first().copied();
        let len = subpath.len();
        for idx in 0..len {
            let Some(&p0) = subpath.get(idx) else {
                continue;
            };
            let Some(p1) = subpath.get(idx.saturating_add(1)).copied().or(closed_end) else {
                continue;
            };
            if (p1.1 - p0.1).abs() <= 1e-9_f64 {
                continue;
            }
            let (edge, lo, hi) = if p0.1 < p1.1 {
                (
                    Edge {
                        dir: 1,
                        x0: p0.0,
                        x1: p1.0,
                        y0: p0.1,
                        y1: p1.1,
                    },
                    p0.1,
                    p1.1,
                )
            } else {
                (
                    Edge {
                        dir: -1,
                        x0: p1.0,
                        x1: p0.0,
                        y0: p1.1,
                        y1: p0.1,
                    },
                    p1.1,
                    p0.1,
                )
            };
            min_y = min_y.min(lo);
            max_y = max_y.max(hi);
            edges.push(edge);
        }
    }
    if edges.is_empty() || !min_y.is_finite() || !max_y.is_finite() {
        return;
    }
    let y_start = f64_to_usize(min_y.floor().max(0.0_f64)).max(clip[1]);
    let y_end = f64_to_usize(max_y.ceil().max(0.0_f64)).min(clip[3]);
    if y_start >= y_end {
        return;
    }

    let mut crossings: Vec<(f64, i32)> = Vec::new();
    for py in y_start..y_end {
        let sy = usize_to_f64(py) + 0.5_f64;
        crossings.clear();
        for edge in &edges {
            if sy >= edge.y0 && sy < edge.y1 {
                let frac = (sy - edge.y0) / (edge.y1 - edge.y0);
                let hit_x = edge.x0 + (edge.x1 - edge.x0) * frac;
                crossings.push((hit_x, edge.dir));
            }
        }
        if crossings.len() < 2 {
            continue;
        }
        sort_total(&mut crossings, &|left, right| left.0.total_cmp(&right.0));
        let mut winding = 0_i32;
        let mut even_odd = false;
        for pair in crossings.windows(2) {
            let [first, second] = pair else {
                continue;
            };
            winding = winding.saturating_add(first.1);
            even_odd = !even_odd;
            let inside = if rule == RULE_EVENODD {
                even_odd
            } else {
                winding != 0_i32
            };
            if !inside {
                continue;
            }
            let x_start = f64_to_usize(first.0.floor().max(0.0_f64)).max(clip[0]);
            let x_end = f64_to_usize(second.0.ceil().max(0.0_f64)).min(clip[2]);
            for px in x_start..x_end {
                let px_color = gradient.map_or(color, |(grad, inv)| {
                    grad.sample_device(usize_to_f64(px) + 0.5_f64, sy, inv)
                });
                canvas.blend_pixel(px, py, px_color, clip);
            }
        }
    }
}

fn stroke_polylines(
    canvas: &mut Canvas,
    subpaths: &[Vec<(f64, f64)>],
    half_width: f64,
    color: [u8; 4],
    gradient: Option<(&GradientPaint, &Matrix)>,
    clip: [usize; 4],
) {
    let hw = half_width.max(0.5_f64);
    let mut quads: Vec<Vec<(f64, f64)>> = Vec::new();
    for subpath in subpaths {
        for pair in subpath.windows(2) {
            let [p0, p1] = pair else {
                continue;
            };
            let dx = p1.0 - p0.0;
            let dy = p1.1 - p0.1;
            let len = (dx * dx + dy * dy).sqrt();
            if len <= 1e-6_f64 {
                quads.push(vec![
                    (p0.0 - hw, p0.1 - hw),
                    (p0.0 + hw, p0.1 - hw),
                    (p0.0 + hw, p0.1 + hw),
                    (p0.0 - hw, p0.1 + hw),
                ]);
                continue;
            }
            let nx = -dy * (hw / len);
            let ny = dx * (hw / len);
            quads.push(vec![
                (p0.0 + nx, p0.1 + ny),
                (p1.0 + nx, p1.1 + ny),
                (p1.0 - nx, p1.1 - ny),
                (p0.0 - nx, p0.1 - ny),
            ]);
        }
    }
    fill_polylines(canvas, &quads, 0, color, gradient, clip);
}

fn subpaths_bounds(subpaths: &[Vec<(f64, f64)>], clip: [usize; 4]) -> [usize; 4] {
    let mut min_x = f64::INFINITY;
    let mut min_y = f64::INFINITY;
    let mut max_x = f64::NEG_INFINITY;
    let mut max_y = f64::NEG_INFINITY;
    for subpath in subpaths {
        for &(px, py) in subpath {
            min_x = min_x.min(px);
            min_y = min_y.min(py);
            max_x = max_x.max(px);
            max_y = max_y.max(py);
        }
    }
    if !min_x.is_finite() {
        return clip;
    }
    let x0 = f64_to_usize(min_x.floor().max(0.0_f64)).max(clip[0]);
    let y0 = f64_to_usize(min_y.floor().max(0.0_f64)).max(clip[1]);
    let x1 = f64_to_usize(max_x.ceil().max(0.0_f64)).min(clip[2]);
    let y1 = f64_to_usize(max_y.ceil().max(0.0_f64)).min(clip[3]);
    [x0, y0, x1.max(x0), y1.max(y0)]
}

fn glyph_bitmap(ch: char) -> [u8; 7] {
    let code = u32::from(ch);
    if (0x20..=0x7e).contains(&code) {
        let index = widen(code.saturating_sub(0x20));
        if let Some(&rows) = FONT_5X7.get(index) {
            return rows;
        }
    }
    let mut hash = code.wrapping_mul(0x9e37_79b1).wrapping_add(0x517c_c1b7);
    let mut rows = [0_u8; 7];
    for row in &mut rows {
        hash = hash.wrapping_mul(1_664_525).wrapping_add(1_013_904_223);
        let bits = u8::try_from((hash >> 24_u32) & 0x1f).unwrap_or(0);
        *row = bits | 0x04;
    }
    rows
}

fn draw_fallback_text(
    canvas: &mut Canvas,
    text: &str,
    width: f64,
    matrix: &Matrix,
    color: [u8; 4],
    clip: [usize; 4],
) {
    let count = text.chars().count();
    if count == 0 {
        return;
    }
    let total_w = if width.is_finite() && width > 0.0_f64 {
        width
    } else {
        usize_to_f64(count) * 0.55_f64
    };
    let cell_w = total_w / usize_to_f64(count);
    let glyph_w = cell_w * 0.84_f64;
    let dot_w = glyph_w / 5.0_f64;
    let dot_h = 0.72_f64 / 7.0_f64;

    for (char_idx, ch) in text.chars().enumerate() {
        if ch.is_whitespace() {
            continue;
        }
        let bitmap = glyph_bitmap(ch);
        let base_u = usize_to_f64(char_idx) * cell_w;
        for (row_idx, &row_bits) in bitmap.iter().enumerate() {
            if row_bits == 0 {
                continue;
            }
            let v_top = 0.72_f64 - usize_to_f64(row_idx) * dot_h;
            let v_bot = v_top - dot_h;
            for col in 0_usize..5 {
                let shift = 4_u32.saturating_sub(u32::try_from(col).unwrap_or(0));
                if (row_bits >> shift) & 1 == 0 {
                    continue;
                }
                let u0 = base_u + usize_to_f64(col) * dot_w;
                let u1 = u0 + dot_w;
                let p0 = apply_matrix(matrix, u0, v_bot);
                let p1 = apply_matrix(matrix, u1, v_bot);
                let p2 = apply_matrix(matrix, u1, v_top);
                let p3 = apply_matrix(matrix, u0, v_top);
                let min_x = p0.0.min(p1.0).min(p2.0).min(p3.0);
                let max_x = p0.0.max(p1.0).max(p2.0).max(p3.0);
                let min_y = p0.1.min(p1.1).min(p2.1).min(p3.1);
                let max_y = p0.1.max(p1.1).max(p2.1).max(p3.1);
                let x0 = f64_to_usize(min_x.floor().max(0.0_f64)).max(clip[0]);
                let x1 = f64_to_usize(max_x.ceil().max(0.0_f64))
                    .max(x0.saturating_add(1))
                    .min(clip[2]);
                let y0 = f64_to_usize(min_y.floor().max(0.0_f64)).max(clip[1]);
                let y1 = f64_to_usize(max_y.ceil().max(0.0_f64))
                    .max(y0.saturating_add(1))
                    .min(clip[3]);
                for py in y0..y1 {
                    for px in x0..x1 {
                        canvas.blend_pixel(px, py, color, clip);
                    }
                }
            }
        }
    }
}

fn draw_image_op(
    canvas: &mut Canvas,
    blobs: &[Vec<u8>],
    op: &ImageDraw,
    device: &Matrix,
    clip: [usize; 4],
) {
    let Some((src_w, src_h, rgba)) =
        decode_blob_rgba(blobs, op.blob, op.format, op.width, op.height)
    else {
        return;
    };
    if src_w == 0 || src_h == 0 {
        return;
    }
    let mask = if op.mask == NO_BLOB {
        None
    } else {
        decode_blob_rgba(
            blobs,
            op.mask,
            op.mask_format,
            op.mask_width,
            op.mask_height,
        )
    };
    let img_matrix = multiply(&IMAGE_FLIP, device);
    let Some(inv) = invert_matrix(&img_matrix) else {
        return;
    };
    let corners = [
        apply_matrix(&img_matrix, 0.0, 0.0),
        apply_matrix(&img_matrix, 1.0, 0.0),
        apply_matrix(&img_matrix, 1.0, 1.0),
        apply_matrix(&img_matrix, 0.0, 1.0),
    ];
    let min_x = corners
        .iter()
        .map(|&(px, _)| px)
        .fold(f64::INFINITY, f64::min);
    let max_x = corners
        .iter()
        .map(|&(px, _)| px)
        .fold(f64::NEG_INFINITY, f64::max);
    let min_y = corners
        .iter()
        .map(|&(_, py)| py)
        .fold(f64::INFINITY, f64::min);
    let max_y = corners
        .iter()
        .map(|&(_, py)| py)
        .fold(f64::NEG_INFINITY, f64::max);
    let x0 = f64_to_usize(min_x.floor().max(0.0_f64)).max(clip[0]);
    let x1 = f64_to_usize(max_x.ceil().max(0.0_f64)).min(clip[2]);
    let y0 = f64_to_usize(min_y.floor().max(0.0_f64)).max(clip[1]);
    let y1 = f64_to_usize(max_y.ceil().max(0.0_f64)).min(clip[3]);
    let tex_w = usize_to_f64(src_w);
    let tex_h = usize_to_f64(src_h);
    for py in y0..y1 {
        let cy = usize_to_f64(py) + 0.5_f64;
        for px in x0..x1 {
            let cx = usize_to_f64(px) + 0.5_f64;
            let (tex_u, tex_v) = apply_matrix(&inv, cx, cy);
            if !(0.0_f64..1.0_f64).contains(&tex_u) || !(0.0_f64..1.0_f64).contains(&tex_v) {
                continue;
            }
            let sx = f64_to_usize((tex_u * tex_w).floor()).min(src_w.saturating_sub(1));
            let sy = f64_to_usize((tex_v * tex_h).floor()).min(src_h.saturating_sub(1));
            let idx = sy
                .saturating_mul(src_w)
                .saturating_add(sx)
                .saturating_mul(4);
            let Some(mut color) = rgba
                .get(idx..idx.saturating_add(4))
                .and_then(|slice| <[u8; 4]>::try_from(slice).ok())
            else {
                continue;
            };
            if let Some((mw, mh, mdata)) = &mask
                && *mw > 0
                && *mh > 0
            {
                let mx =
                    f64_to_usize((tex_u * usize_to_f64(*mw)).floor()).min(mw.saturating_sub(1));
                let my =
                    f64_to_usize((tex_v * usize_to_f64(*mh)).floor()).min(mh.saturating_sub(1));
                let midx = my.saturating_mul(*mw).saturating_add(mx).saturating_mul(4);
                if let Some(&mask_alpha) = mdata.get(midx) {
                    color[3] = div_255(u16::from(color[3]).saturating_mul(u16::from(mask_alpha)));
                }
            }
            if op.alpha < 255 {
                color[3] = div_255(u16::from(color[3]).saturating_mul(u16::from(op.alpha)));
            }
            canvas.blend_pixel(px, py, color, clip);
        }
    }
}

fn rasterize_display_list(list: &DisplayList, viewport: &Viewport) -> Canvas {
    let mut raster = Rasterizer::new(&list.blobs, viewport);
    let mut reader = OpReader {
        data: &list.ops,
        pos: 0,
    };
    while !reader.done() {
        let Some(code) = reader.u8() else {
            break;
        };
        if !raster.execute_op(code, &mut reader) {
            break;
        }
    }
    raster.canvas
}

fn exact_rect(left: [f64; 4], right: [f64; 4]) -> bool {
    left.iter()
        .zip(right.iter())
        .all(|(lhs, rhs)| lhs.to_bits() == rhs.to_bits())
}

fn compare_rendered_pages(
    left: &RenderedPage,
    right: &RenderedPage,
    scale: f64,
    tolerance: u8,
) -> (f64, Vec<[f64; 4]>) {
    if exact_rect(left.view, right.view)
        && left.rotate == right.rotate
        && left.list.ops == right.list.ops
        && left.list.blobs == right.list.blobs
    {
        return (0.0_f64, Vec::new());
    }
    let left_vp = compute_viewport(left.view, left.rotate, scale);
    let right_vp = compute_viewport(right.view, right.rotate, scale);
    let left_canvas = rasterize_display_list(&left.list, &left_vp);
    let right_canvas = rasterize_display_list(&right.list, &right_vp);
    diff_canvases(&left_canvas, &right_canvas, &left_vp, tolerance)
}

fn diff_canvases(
    left: &Canvas,
    right: &Canvas,
    viewport: &Viewport,
    tolerance: u8,
) -> (f64, Vec<[f64; 4]>) {
    let width = left.width.max(right.width);
    let height = left.height.max(right.height);
    let total_pixels = width.saturating_mul(height);
    if total_pixels == 0 {
        return (0.0_f64, Vec::new());
    }
    let grid_w = width.div_ceil(CELL_SIZE);
    let grid_h = height.div_ceil(CELL_SIZE);
    let mut cells: Vec<Option<CellBox>> = vec![None; grid_w.saturating_mul(grid_h)];
    let mut changed_pixels = 0_usize;

    for py in 0..height {
        let cy = py >> CELL_SHIFT;
        for px in 0..width {
            let changed = match (left.pixel(px, py), right.pixel(px, py)) {
                (Some(lpx), Some(rpx)) => {
                    let delta = lpx[0]
                        .abs_diff(rpx[0])
                        .max(lpx[1].abs_diff(rpx[1]))
                        .max(lpx[2].abs_diff(rpx[2]))
                        .max(lpx[3].abs_diff(rpx[3]));
                    delta > tolerance
                }
                _ => true,
            };
            if !changed {
                continue;
            }
            changed_pixels = changed_pixels.saturating_add(1);
            let cx = px >> CELL_SHIFT;
            let cell_idx = cy.saturating_mul(grid_w).saturating_add(cx);
            if let Some(slot) = cells.get_mut(cell_idx) {
                *slot = Some(slot.map_or(
                    CellBox {
                        max_x: px,
                        max_y: py,
                        min_x: px,
                        min_y: py,
                    },
                    |existing| CellBox {
                        max_x: existing.max_x.max(px),
                        max_y: existing.max_y.max(py),
                        min_x: existing.min_x.min(px),
                        min_y: existing.min_y.min(py),
                    },
                ));
            }
        }
    }

    if changed_pixels == 0 {
        return (0.0_f64, Vec::new());
    }

    let ratio = usize_to_f64(changed_pixels) / usize_to_f64(total_pixels);
    let mut regions = cluster_changed_cells(&cells, grid_w, grid_h, viewport);
    sort_total(&mut regions, &|lhs, rhs| {
        let by_y = rhs[3].total_cmp(&lhs[3]);
        if by_y == Ordering::Equal {
            lhs[0].total_cmp(&rhs[0])
        } else {
            by_y
        }
    });
    (ratio, regions)
}

fn cluster_changed_cells(
    cells: &[Option<CellBox>],
    grid_w: usize,
    grid_h: usize,
    viewport: &Viewport,
) -> Vec<[f64; 4]> {
    let mut visited = vec![false; cells.len()];
    let mut regions: Vec<[f64; 4]> = Vec::new();
    let mut queue: VecDeque<(usize, usize)> = VecDeque::new();

    for start_y in 0..grid_h {
        for start_x in 0..grid_w {
            let start_idx = start_y.saturating_mul(grid_w).saturating_add(start_x);
            let Some(first_box) = cells.get(start_idx).copied().flatten() else {
                continue;
            };
            if visited.get(start_idx).copied().unwrap_or(true) {
                continue;
            }
            if let Some(flag) = visited.get_mut(start_idx) {
                *flag = true;
            }
            queue.push_back((start_x, start_y));
            let mut cluster = first_box;

            while let Some((cx, cy)) = queue.pop_front() {
                let y_lo = cy.saturating_sub(1);
                let y_hi = cy.saturating_add(1).min(grid_h.saturating_sub(1));
                let x_lo = cx.saturating_sub(1);
                let x_hi = cx.saturating_add(1).min(grid_w.saturating_sub(1));
                for ny in y_lo..=y_hi {
                    for nx in x_lo..=x_hi {
                        let nidx = ny.saturating_mul(grid_w).saturating_add(nx);
                        if visited.get(nidx).copied().unwrap_or(true) {
                            continue;
                        }
                        let Some(nbox) = cells.get(nidx).copied().flatten() else {
                            continue;
                        };
                        if let Some(flag) = visited.get_mut(nidx) {
                            *flag = true;
                        }
                        cluster.min_x = cluster.min_x.min(nbox.min_x);
                        cluster.min_y = cluster.min_y.min(nbox.min_y);
                        cluster.max_x = cluster.max_x.max(nbox.max_x);
                        cluster.max_y = cluster.max_y.max(nbox.max_y);
                        queue.push_back((nx, ny));
                    }
                }
            }

            regions.push(pixel_box_to_pdf_rect(cluster, viewport));
        }
    }
    regions
}

fn pixel_box_to_pdf_rect(cluster: CellBox, viewport: &Viewport) -> [f64; 4] {
    let px0 = usize_to_f64(cluster.min_x);
    let py0 = usize_to_f64(cluster.min_y);
    let px1 = usize_to_f64(cluster.max_x.saturating_add(1));
    let py1 = usize_to_f64(cluster.max_y.saturating_add(1));
    let corners = [
        apply_matrix(&viewport.inverse, px0, py0),
        apply_matrix(&viewport.inverse, px1, py0),
        apply_matrix(&viewport.inverse, px1, py1),
        apply_matrix(&viewport.inverse, px0, py1),
    ];
    let min_x = corners
        .iter()
        .map(|&(px, _)| px)
        .fold(f64::INFINITY, f64::min);
    let max_x = corners
        .iter()
        .map(|&(px, _)| px)
        .fold(f64::NEG_INFINITY, f64::max);
    let min_y = corners
        .iter()
        .map(|&(_, py)| py)
        .fold(f64::INFINITY, f64::min);
    let max_y = corners
        .iter()
        .map(|&(_, py)| py)
        .fold(f64::NEG_INFINITY, f64::max);
    let [vx0, vy0, vx1, vy1] = viewport.view;
    [
        bounded(min_x, vx0, vx1),
        bounded(min_y, vy0, vy1),
        bounded(max_x, vx0, vx1),
        bounded(max_y, vy0, vy1),
    ]
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::test_pdf::{document, page, text};

    fn rects_overlap(lhs: [f64; 4], rhs: [f64; 4]) -> bool {
        lhs[0] <= rhs[2] && lhs[2] >= rhs[0] && lhs[1] <= rhs[3] && lhs[3] >= rhs[1]
    }

    #[test]
    fn identical_pdfs_report_zero_changes_and_zero_visual_diff() {
        let content = [
            text(72.0, 720.0, 12.0, "CONTRATO DE PRESTACAO DE SERVICOS"),
            text(72.0, 690.0, 12.0, "Valor total: R$ 100.000,00"),
            text(72.0, 660.0, 12.0, "Multa rescisoria: 10%"),
        ]
        .concat();
        let pdf = document(&[page(content)], &[]);
        let report = diff_pdfs(&pdf, &pdf, &DiffOptions::default(), &Limits::default())
            .expect("diff identical pdfs");
        assert!(report.identical);
        assert_eq!(report.left_pages, 1);
        assert_eq!(report.right_pages, 1);
        assert_eq!(report.pages.len(), 1);
        assert_eq!(report.pages[0].status, PageDiffStatus::Identical);
        assert_eq!(report.pages[0].text_changes, []);
        assert_eq!(
            report.pages[0].visual_diff_ratio.to_bits(),
            0.0_f64.to_bits()
        );
        assert_eq!(report.pages[0].changed_regions, Vec::<[f64; 4]>::new());
    }

    #[test]
    fn detects_sneaky_monetary_pegadinha_with_overlapping_visual_region() {
        let left = document(
            &[page(
                [
                    text(72.0, 720.0, 12.0, "CONTRATO SOCIAL"),
                    text(72.0, 680.0, 12.0, "Valor acordado: R$ 100.000,00"),
                    text(72.0, 640.0, 12.0, "CNPJ: 12.345.678/0001-90"),
                ]
                .concat(),
            )],
            &[],
        );
        let right = document(
            &[page(
                [
                    text(72.0, 720.0, 12.0, "CONTRATO SOCIAL"),
                    text(72.0, 680.0, 12.0, "Valor acordado: R$ 180.000,00"),
                    text(72.0, 640.0, 12.0, "CNPJ: 12.345.678/0001-90"),
                ]
                .concat(),
            )],
            &[],
        );

        let report = diff_pdfs(&left, &right, &DiffOptions::default(), &Limits::default())
            .expect("diff contract");
        assert!(!report.identical);
        assert_eq!(report.pages.len(), 1);
        let page_diff = &report.pages[0];
        assert_eq!(page_diff.status, PageDiffStatus::TextAndVisualChanged);
        assert_eq!(page_diff.text_changes.len(), 1);
        assert_eq!(page_diff.text_changes[0].kind, DiffChangeKind::Modified);
        assert!(page_diff.text_changes[0].has_numeric_change);
        assert_eq!(
            page_diff.text_changes[0].left_text.as_deref(),
            Some("Valor acordado: R$ 100.000,00")
        );
        assert_eq!(
            page_diff.text_changes[0].right_text.as_deref(),
            Some("Valor acordado: R$ 180.000,00")
        );
        assert!(page_diff.visual_diff_ratio > 0.0_f64);
        assert_ne!(page_diff.changed_regions, Vec::<[f64; 4]>::new());

        let value_line_box = [70.0_f64, 675.0_f64, 320.0_f64, 698.0_f64];
        assert!(
            page_diff
                .changed_regions
                .iter()
                .any(|&region| rects_overlap(region, value_line_box)),
            "expected changed region overlapping {value_line_box:?}, got {:?}",
            page_diff.changed_regions
        );
    }

    #[test]
    fn flags_cpf_cnpj_percentage_and_date_changes_but_not_pure_prose() {
        let left = document(
            &[page(
                [
                    text(72.0, 720.0, 12.0, "Foro da comarca de Sao Paulo"),
                    text(72.0, 690.0, 12.0, "Multa de 2% por atraso"),
                    text(72.0, 660.0, 12.0, "CPF 123.456.789-00"),
                    text(72.0, 630.0, 12.0, "Vencimento em 10/05/2026"),
                ]
                .concat(),
            )],
            &[],
        );
        let right = document(
            &[page(
                [
                    text(72.0, 720.0, 12.0, "Foro da comarca de Campinas"),
                    text(72.0, 690.0, 12.0, "Multa de 15% por atraso"),
                    text(72.0, 660.0, 12.0, "CPF 123.456.789-99"),
                    text(72.0, 630.0, 12.0, "Vencimento em 10/08/2026"),
                ]
                .concat(),
            )],
            &[],
        );
        let options = DiffOptions {
            check_visual: false,
            ..DiffOptions::default()
        };
        let report =
            diff_pdfs(&left, &right, &options, &Limits::default()).expect("text-only diff");
        assert!(!report.identical);
        assert_eq!(report.pages[0].status, PageDiffStatus::TextChanged);
        assert_eq!(
            report.pages[0].visual_diff_ratio.to_bits(),
            0.0_f64.to_bits()
        );
        assert_eq!(report.pages[0].changed_regions, Vec::<[f64; 4]>::new());
        assert_eq!(report.pages[0].text_changes.len(), 4);
        assert!(!report.pages[0].text_changes[0].has_numeric_change);
        assert!(report.pages[0].text_changes[1].has_numeric_change);
        assert!(report.pages[0].text_changes[2].has_numeric_change);
        assert!(report.pages[0].text_changes[3].has_numeric_change);
    }

    #[test]
    fn catches_visual_only_tamper_when_text_is_identical() {
        let base_text = text(72.0, 720.0, 12.0, "Termo de Recebimento Definitivo");
        let left = document(
            &[page(format!("{base_text}0 0 0 rg 100 400 80 40 re f\n"))],
            &[],
        );
        let right = document(
            &[page(format!(
                "{base_text}0 0 0 rg 100 400 80 40 re f\n1 0 0 rg 300 200 60 30 re f\n"
            ))],
            &[],
        );
        let report = diff_pdfs(&left, &right, &DiffOptions::default(), &Limits::default())
            .expect("visual-only diff");
        assert!(!report.identical);
        let page_diff = &report.pages[0];
        assert_eq!(page_diff.status, PageDiffStatus::VisualOnlyChanged);
        assert_eq!(page_diff.text_changes, []);
        assert!(page_diff.visual_diff_ratio > 0.0_f64);
        assert_eq!(page_diff.changed_regions.len(), 1);
        let region = page_diff.changed_regions[0];
        assert!(
            rects_overlap(region, [298.0_f64, 198.0_f64, 362.0_f64, 232.0_f64]),
            "unexpected visual region {region:?}"
        );
        assert!((region[0] - 300.0_f64).abs() <= 2.0_f64, "x0={}", region[0]);
        assert!((region[1] - 200.0_f64).abs() <= 2.0_f64, "y0={}", region[1]);
        assert!((region[2] - 360.0_f64).abs() <= 2.0_f64, "x1={}", region[2]);
        assert!((region[3] - 230.0_f64).abs() <= 2.0_f64, "y1={}", region[3]);
    }

    #[test]
    fn catches_visual_only_tamper_inside_embedded_raster_image() {
        let left_hex = "000000".repeat(16);
        let mut right_hex = "000000".repeat(5);
        right_hex.push_str("ff0000ff0000");
        right_hex.push_str(&"000000".repeat(9));
        let left_img = format!("BI /W 4 /H 4 /CS /RGB /BPC 8 /F /AHx ID {left_hex}> EI");
        let right_img = format!("BI /W 4 /H 4 /CS /RGB /BPC 8 /F /AHx ID {right_hex}> EI");
        let left = document(
            &[page(format!(
                "{}q 40 0 0 40 200 300 cm\n{left_img}\nQ\n",
                text(72.0, 720.0, 12.0, "Scanned page")
            ))],
            &[],
        );
        let right = document(
            &[page(format!(
                "{}q 40 0 0 40 200 300 cm\n{right_img}\nQ\n",
                text(72.0, 720.0, 12.0, "Scanned page")
            ))],
            &[],
        );
        let report = diff_pdfs(&left, &right, &DiffOptions::default(), &Limits::default())
            .expect("scanned image diff");
        assert!(!report.identical);
        assert_eq!(report.pages[0].status, PageDiffStatus::VisualOnlyChanged);
        assert_eq!(report.pages[0].text_changes, []);
        assert!(report.pages[0].visual_diff_ratio > 0.0_f64);
        assert!(
            report.pages[0]
                .changed_regions
                .iter()
                .any(|&region| rects_overlap(region, [200.0_f64, 300.0_f64, 240.0_f64, 340.0_f64])),
            "expected changed region inside image box, got {:?}",
            report.pages[0].changed_regions
        );
    }

    #[test]
    fn reports_added_and_removed_pages_cleanly() {
        let one_page = document(&[page(text(72.0, 720.0, 12.0, "Pagina 1"))], &[]);
        let two_pages = document(
            &[
                page(text(72.0, 720.0, 12.0, "Pagina 1")),
                page(text(72.0, 720.0, 12.0, "Anexo R$ 50.000,00")),
            ],
            &[],
        );

        let added = diff_pdfs(
            &one_page,
            &two_pages,
            &DiffOptions::default(),
            &Limits::default(),
        )
        .expect("diff added page");
        assert!(!added.identical);
        assert_eq!(added.left_pages, 1);
        assert_eq!(added.right_pages, 2);
        assert_eq!(added.pages[0].status, PageDiffStatus::Identical);
        assert_eq!(added.pages[1].status, PageDiffStatus::AddedPage);
        assert_eq!(added.pages[1].text_changes.len(), 1);
        assert_eq!(added.pages[1].text_changes[0].kind, DiffChangeKind::Added);
        assert!(added.pages[1].text_changes[0].has_numeric_change);
        assert_eq!(
            added.pages[1].visual_diff_ratio.to_bits(),
            1.0_f64.to_bits()
        );

        let removed = diff_pdfs(
            &two_pages,
            &one_page,
            &DiffOptions::default(),
            &Limits::default(),
        )
        .expect("diff removed page");
        assert!(!removed.identical);
        assert_eq!(removed.left_pages, 2);
        assert_eq!(removed.right_pages, 1);
        assert_eq!(removed.pages[0].status, PageDiffStatus::Identical);
        assert_eq!(removed.pages[1].status, PageDiffStatus::RemovedPage);
        assert_eq!(removed.pages[1].text_changes.len(), 1);
        assert_eq!(
            removed.pages[1].text_changes[0].kind,
            DiffChangeKind::Removed
        );
        assert!(removed.pages[1].text_changes[0].has_numeric_change);
        assert_eq!(
            removed.pages[1].visual_diff_ratio.to_bits(),
            1.0_f64.to_bits()
        );
    }

    #[test]
    fn diff_pdfs_handles_empty_zero_page_documents_and_invalid_options() {
        let empty_pdf = document(&[], &[]);
        let one_page = document(&[page(text(72.0, 720.0, 12.0, "Only page"))], &[]);

        for check_visual in [false, true] {
            let options = DiffOptions {
                check_visual,
                ..DiffOptions::default()
            };
            let both_empty =
                diff_pdfs(&empty_pdf, &empty_pdf, &options, &Limits::default()).unwrap();
            assert!(both_empty.identical);
            assert_eq!(both_empty.left_pages, 0);
            assert_eq!(both_empty.right_pages, 0);
            assert_eq!(both_empty.pages.len(), 0);

            let added = diff_pdfs(&empty_pdf, &one_page, &options, &Limits::default()).unwrap();
            assert!(!added.identical);
            assert_eq!(added.left_pages, 0);
            assert_eq!(added.right_pages, 1);
            assert_eq!(added.pages[0].status, PageDiffStatus::AddedPage);

            let removed = diff_pdfs(&one_page, &empty_pdf, &options, &Limits::default()).unwrap();
            assert!(!removed.identical);
            assert_eq!(removed.left_pages, 1);
            assert_eq!(removed.right_pages, 0);
            assert_eq!(removed.pages[0].status, PageDiffStatus::RemovedPage);
        }

        for bad_scale in [0.0_f64, -1.0_f64, f64::NAN, f64::INFINITY, 17.0_f64] {
            let options = DiffOptions {
                check_visual: true,
                render_scale: bad_scale,
                ..DiffOptions::default()
            };
            assert!(
                diff_pdfs(&empty_pdf, &empty_pdf, &options, &Limits::default()).is_err(),
                "expected rejection for render_scale={bad_scale}"
            );
        }
    }
}
