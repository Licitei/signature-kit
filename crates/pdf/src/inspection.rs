#[derive(Clone, Copy, Debug, PartialEq, Eq)]
#[expect(
    clippy::exhaustive_structs,
    reason = "the internal ABI shares this struct with the WASM crate"
)]
pub struct Limits {
    pub max_decoded_stream_bytes: usize,
    pub max_items: usize,
    pub max_items_per_page: usize,
    pub max_nesting: usize,
    pub max_objects: usize,
    pub max_pages: usize,
    pub max_pdf_bytes: usize,
    pub max_text_bytes: usize,
    pub max_total_decoded_stream_bytes: usize,
}

impl Default for Limits {
    #[expect(
        clippy::missing_inline_in_public_items,
        reason = "release LTO chooses inlining across the internal Rust boundary"
    )]
    fn default() -> Self {
        Self {
            max_pdf_bytes: 512 * 1024 * 1024,
            max_pages: 1_000_000,
            max_items_per_page: 10_000,
            max_items: 100_000,
            max_text_bytes: 4 * 1024 * 1024,
            max_decoded_stream_bytes: 256 * 1024 * 1024,
            max_total_decoded_stream_bytes: 256 * 1024 * 1024,
            max_objects: 8_000_000,
            max_nesting: 64,
        }
    }
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
#[expect(
    clippy::exhaustive_enums,
    reason = "the internal ABI shares this enum with the WASM crate"
)]
pub enum Graphics {
    Collect,
    #[default]
    Skip,
}

#[derive(Clone, Debug, Default, PartialEq, Eq)]
#[expect(
    clippy::exhaustive_structs,
    reason = "the internal ABI shares this struct with the WASM crate"
)]
pub struct InspectOptions {
    pub graphics: Graphics,
    pub links: bool,
    pub page_indexes: Option<Vec<u32>>,
    pub runs: bool,
    pub text: bool,
}

#[derive(Clone, Copy, Debug, PartialEq)]
#[expect(
    clippy::exhaustive_structs,
    reason = "the internal ABI shares this struct with the WASM crate"
)]
pub struct PageInfo {
    pub crop_box: [f64; 4],
    pub media_box: [f64; 4],
    pub rotate: i32,
    pub user_unit: f64,
}

impl PageInfo {
    #[must_use]
    #[inline]
    pub const fn visible_box(&self) -> [f64; 4] {
        let [mx0, my0, mx1, my1] = self.media_box;
        let [cx0, cy0, cx1, cy1] = self.crop_box;
        let (ml, mr) = if mx0 <= mx1 { (mx0, mx1) } else { (mx1, mx0) };
        let (mb, mt) = if my0 <= my1 { (my0, my1) } else { (my1, my0) };
        let (cl, cr) = if cx0 <= cx1 { (cx0, cx1) } else { (cx1, cx0) };
        let (cb, ct) = if cy0 <= cy1 { (cy0, cy1) } else { (cy1, cy0) };
        if cr > cl && ct > cb {
            let left = ml.max(cl);
            let bottom = mb.max(cb);
            let right = mr.min(cr);
            let top = mt.min(ct);
            if right > left && top > bottom {
                return [left, bottom, right, top];
            }
        }
        [ml, mb, mr, mt]
    }
}

#[derive(Clone, Debug, PartialEq)]
#[expect(
    clippy::exhaustive_structs,
    reason = "the internal ABI shares this struct with the WASM crate"
)]
pub struct LinkInfo {
    pub page_index: u32,
    pub rect: [f64; 4],
    pub uri: String,
}

#[derive(Clone, Debug, PartialEq)]
#[expect(
    clippy::exhaustive_structs,
    reason = "the internal ABI shares this struct with the WASM crate"
)]
pub struct TextItem {
    pub font_size: f64,
    pub rect: [f64; 4],
    pub style: u8,
    pub text: String,
}

#[derive(Clone, Debug, Default, PartialEq)]
#[expect(
    clippy::exhaustive_structs,
    reason = "the internal ABI shares this struct with the WASM crate"
)]
pub struct PageText {
    pub items: Vec<TextItem>,
    pub page_index: u32,
}

#[derive(Clone, Debug, Default, PartialEq)]
#[expect(
    clippy::exhaustive_structs,
    reason = "the internal ABI shares this struct with the WASM crate"
)]
pub struct PageGraphics {
    pub images: Vec<[f64; 4]>,
    pub page_index: u32,
    pub rulings: Vec<[f64; 5]>,
}

#[derive(Clone, Debug, Default, PartialEq)]
#[expect(
    clippy::exhaustive_structs,
    reason = "the internal ABI shares this struct with the WASM crate"
)]
pub struct Inspection {
    pub graphics: Vec<PageGraphics>,
    pub links: Vec<LinkInfo>,
    pub pages: Vec<PageInfo>,
    pub text: Vec<PageText>,
}

pub(crate) const fn visual_frame(visible_box: [f64; 4], rotate: i32) -> (f64, f64, [f64; 6]) {
    let [x0, y0, x1, y1] = visible_box;
    let width = x1 - x0;
    let height = y1 - y0;
    match rotate.rem_euclid(360_i32) {
        90_i32 => (height, width, [0.0_f64, 1.0_f64, -1.0_f64, 0.0_f64, x1, y0]),
        180_i32 => (
            width,
            height,
            [-1.0_f64, 0.0_f64, 0.0_f64, -1.0_f64, x1, y1],
        ),
        270_i32 => (height, width, [0.0_f64, -1.0_f64, 1.0_f64, 0.0_f64, x0, y1]),
        _ => (width, height, [1.0_f64, 0.0_f64, 0.0_f64, 1.0_f64, x0, y0]),
    }
}
