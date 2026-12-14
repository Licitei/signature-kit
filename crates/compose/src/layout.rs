use alloc::rc::Rc;
#[cfg(feature = "typography")]
use core::cell::Cell;
#[cfg(feature = "typography")]
use core::iter::repeat_n;
#[cfg(not(feature = "typography"))]
use core::marker::PhantomData;
use core::slice::from_ref;
use core::{cell::RefCell, fmt, mem};
use signature_kit_pdf_core::failure::{Failure, Outcome};
use signature_kit_pdf_core::num::fixed;
use std::collections::HashMap;

use crate::dither::Art;
use crate::figure;
use crate::graphic::Graphic;
#[cfg(feature = "art")]
use crate::guard::Guard;
use crate::hyphen::Hyphenator;
use crate::pdf::{Emitter, MAX_PAGES};
use crate::photo::Index as PhotoIndex;
use crate::spec::{
    Anchor, Field, Hyphens, Kind, Mark, Node, PageBreak, PathCommand, Run, Section, Style,
    TextStyle, Wrap,
};
#[cfg(feature = "typography")]
use crate::spec::{Balance, Binding, BookMaster, Columns, DropCap, SceneBreak, SceneBreakKind};
use crate::text::{FontMetrics, Letter, Line, Typesetter, rejoin};
use crate::vector::{Drawing, Segment};

pub(crate) const NO_COLOR: u32 = u32::MAX;
const NOTE_GAP: f64 = 3.0_f64;
const NOTE_RULE: u32 = 0x00a8_b4b1;
const NOTE_SEPARATOR: f64 = 14.0_f64;

#[derive(Clone, Copy, Debug, Default)]
pub(crate) struct Area {
    pub(crate) height: f64,
    pub(crate) width: f64,
    pub(crate) x: f64,
    pub(crate) y: f64,
}

#[derive(Clone, Copy)]
enum BlockWidth {
    Fill,
    Styled,
}

#[derive(Clone, Copy, Debug)]
struct LineControl {
    orphans: u8,
    widows: u8,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
enum PageOccupancy {
    Empty,
    Occupied,
}

enum Emitted<'doc> {
    #[cfg(feature = "typography")]
    Blank,
    Body(Block<'doc>, [f64; 2]),
}

pub(crate) enum PageTarget<'doc, 'out> {
    #[cfg(test)]
    Collect(&'out mut Vec<Page<'doc>>),
    Stream(&'out mut Emitter<'doc>),
}

impl<'doc> PageTarget<'doc, '_> {
    fn push(&mut self, page: Page<'doc>) -> Outcome<()> {
        match self {
            #[cfg(test)]
            Self::Collect(pages) => {
                pages.push(page);
                Ok(())
            }
            Self::Stream(emitter) => emitter.push(page),
        }
    }
}

#[cfg(feature = "typography")]
struct BookContext<'layout, 'faces, 'data> {
    available: f64,
    background: Option<Block<'faces>>,
    book: &'faces BookMaster<'faces>,
    bottom: f64,
    first: Option<&'layout Frame<'faces>>,
    footer: Block<'faces>,
    header_height: f64,
    layout: &'layout Layout<'faces, 'data>,
    page_height: f64,
    recto_cache: Option<([&'faces str; 7], Block<'faces>)>,
    recto_node: &'faces Node<'faces>,
    top: f64,
    verso_cache: Option<([&'faces str; 7], Block<'faces>)>,
    verso_node: &'faces Node<'faces>,
    width: f64,
}

#[cfg(feature = "typography")]
enum Assembler<'layout, 'faces, 'data> {
    Book(Box<BookContext<'layout, 'faces, 'data>>),
    Framed {
        first: &'layout Frame<'faces>,
        rest: Option<&'layout Frame<'faces>>,
    },
}

#[cfg(not(feature = "typography"))]
struct FramedAssembler<'layout, 'faces> {
    first: &'layout Frame<'faces>,
    rest: Option<&'layout Frame<'faces>>,
}

struct PageEmitter<'layout, 'faces, 'data, 'out> {
    #[cfg(not(feature = "typography"))]
    _marker: PhantomData<&'data ()>,
    #[cfg(feature = "typography")]
    assembler: Assembler<'layout, 'faces, 'data>,
    #[cfg(not(feature = "typography"))]
    assembler: FramedAssembler<'layout, 'faces>,
    size: [f64; 2],
    state: &'layout mut BookState<'faces>,
    target: &'layout mut PageTarget<'faces, 'out>,
}

impl<'faces> PageEmitter<'_, 'faces, '_, '_> {
    #[inline(never)]
    fn emit(&mut self, index: usize, emitted: Emitted<'faces>) -> Outcome<()> {
        self.state.page_number = self.state.page_number.saturating_add(1);
        #[cfg(feature = "typography")]
        let current_page = self.state.page_number.saturating_sub(1);
        let (body, origin) = match emitted {
            #[cfg(feature = "typography")]
            Emitted::Blank => return self.target.push(blank_page(self.size)),
            Emitted::Body(body, origin) => (body, origin),
        };
        #[cfg(feature = "typography")]
        let had_opener = update_marks(&body.items, &mut self.state.marks);
        #[cfg(not(feature = "typography"))]
        let page = {
            let frame = if index == 0 {
                self.assembler.first
            } else {
                self.assembler.rest.unwrap_or(self.assembler.first)
            };
            assemble_page(body, origin, frame, self.size)
        };
        #[cfg(feature = "typography")]
        let page = match &mut self.assembler {
            Assembler::Framed { first, rest } => {
                let frame = if index == 0 {
                    *first
                } else {
                    rest.unwrap_or(*first)
                };
                assemble_page(body, origin, frame, self.size)
            }
            Assembler::Book(ctx) => {
                if index == 0
                    && let Some(frame) = ctx.first
                {
                    return self
                        .target
                        .push(assemble_page(body, origin, frame, self.size));
                }
                let is_recto = (current_page & 1) == 1;
                let left = match (ctx.book.binding, is_recto) {
                    (Binding::Left, true) | (Binding::Right, false) => ctx.book.inside,
                    (Binding::Left, false) | (Binding::Right, true) => ctx.book.outside,
                };
                let is_opener = index == 0 || had_opener;
                let mut page = Block::default();
                if let Some(backdrop) = &ctx.background
                    && !backdrop.items.is_empty()
                {
                    page.add(cloned_items(backdrop), 0.0, 0.0);
                }
                if !(ctx.book.suppress_opener_header && is_opener) {
                    let (template, cache) = if is_recto {
                        (ctx.recto_node, &mut ctx.recto_cache)
                    } else {
                        (ctx.verso_node, &mut ctx.verso_cache)
                    };
                    let cached = match cache {
                        Some((cached_marks, block)) if *cached_marks == self.state.marks => block,
                        slot => {
                            ctx.layout.marks.set(self.state.marks);
                            let built = ctx.layout.block(
                                template,
                                ctx.width,
                                ctx.available,
                                BlockWidth::Styled,
                                None,
                            )?;
                            &slot.insert((self.state.marks, built)).1
                        }
                    };
                    page.add(cloned_items(cached), left, ctx.top);
                }
                page.add(body, left, ctx.top + ctx.header_height);
                page.add(
                    cloned_items(&ctx.footer),
                    left,
                    ctx.page_height - ctx.bottom - ctx.footer.height,
                );
                Page {
                    #[cfg(feature = "art")]
                    guard: None,
                    items: page.items,
                    size: self.size,
                }
            }
        };
        self.target.push(page)
    }
}

enum Sink<'sink, 'layout, 'doc, 'data, 'out> {
    #[cfg(any(test, feature = "typography"))]
    Collect(Vec<Block<'doc>>),
    Stream {
        count: usize,
        emitter: &'sink mut PageEmitter<'layout, 'doc, 'data, 'out>,
    },
}

impl fmt::Debug for Sink<'_, '_, '_, '_, '_> {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            #[cfg(any(test, feature = "typography"))]
            Self::Collect(pages) => f.debug_tuple("Collect").field(&pages.len()).finish(),
            Self::Stream { count, .. } => f.debug_tuple("Stream").field(count).finish(),
        }
    }
}

#[derive(Clone, Copy, Debug)]
pub(crate) struct BookState<'doc> {
    #[cfg(not(feature = "typography"))]
    _marker: PhantomData<&'doc str>,
    #[cfg(feature = "typography")]
    pub(crate) marks: [&'doc str; 7],
    pub(crate) page_number: usize,
}

impl<'doc> BookState<'doc> {
    pub(crate) const fn new(
        #[cfg_attr(
            not(feature = "typography"),
            expect(
                unused_variables,
                reason = "only typography builds track running head marks"
            )
        )]
        title: &'doc str,
    ) -> Self {
        Self {
            #[cfg(feature = "typography")]
            marks: [title, "", "", "", "", "", ""],
            page_number: 1,
            #[cfg(not(feature = "typography"))]
            _marker: PhantomData,
        }
    }
}

#[derive(Clone, Debug)]
pub(crate) enum Paint<'doc> {
    Anchor(&'doc str, Anchor<'doc>),
    Clip(&'doc [Segment], f64, Vec<Item<'doc>>),
    Dither(&'doc Art),
    Drawing(Rc<Drawing>),
    Field(&'doc Field<'doc>),
    Group(f64, Vec<Item<'doc>>),
    Image(u32, bool),
    Link(&'doc str),
    Mark(&'doc Mark<'doc>),
    Photo(PhotoIndex),
    Shape(Decoration, &'doc [PathCommand]),
    Text(Rc<Line>),
}

#[derive(Clone, Copy, Debug)]
pub(crate) struct Decoration {
    pub(crate) fill: u32,
    pub(crate) radius: f64,
    pub(crate) stroke: u32,
    pub(crate) thickness: f64,
}

#[derive(Clone, Debug)]
pub(crate) struct Item<'doc> {
    pub(crate) area: Area,
    pub(crate) opacity: f64,
    pub(crate) paint: Paint<'doc>,
}

#[derive(Debug, Default)]
struct Block<'doc> {
    height: f64,
    items: Vec<Item<'doc>>,
    width: f64,
}

#[derive(Debug)]
pub(crate) struct Page<'doc> {
    #[cfg(feature = "art")]
    pub(crate) guard: Option<Guard>,
    pub(crate) items: Vec<Item<'doc>>,
    pub(crate) size: [f64; 2],
}

#[derive(Debug)]
pub(crate) struct Layout<'faces, 'data> {
    pub(crate) fonts: &'faces [FontMetrics<'faces, 'data>],
    pub(crate) hyphenator: Hyphenator,
    pub(crate) images: &'faces [[u32; 2]],
    pub(crate) lines: RefCell<HashMap<LineKey, Rc<[Rc<Line>]>>>,
    #[cfg(feature = "typography")]
    pub(crate) marks: Cell<[&'faces str; 7]>,
    pub(crate) notes: &'faces [Node<'faces>],
    pub(crate) photos: &'faces [[u32; 2]],
}

#[derive(Debug, Eq, Hash, PartialEq)]
pub(crate) struct RunKey {
    kind: u8,
    style: TextStyle,
    text: String,
}

#[derive(Debug, Eq, Hash, PartialEq)]
pub(crate) struct LineKey {
    fit: u64,
    #[cfg(feature = "typography")]
    hanging_punctuation: bool,
    hyphens: Hyphens,
    indent: u64,
    line_height: u64,
    runs: Vec<RunKey>,
    text_align: u8,
    width: u64,
    wrap: Wrap,
}

#[derive(Debug)]
struct Fragment<'doc> {
    bottom: f64,
    right: f64,
    start: usize,
    style: &'doc Style,
    x: f64,
    y: f64,
}

impl Fragment<'_> {
    fn finish(&self, body: &mut Block<'_>) {
        if body.height <= self.y && body.items.len() == self.start {
            return;
        }
        body.height += self.style.padding[2];
        let mut background = Block {
            height: body.height - self.y,
            width: (body.width - self.x - self.right).max(0.0),
            items: Vec::new(),
        };
        paint_box(&mut background, self.style);
        let count = background.items.len();
        body.add(background, self.x, self.y);
        if let Some(items) = body.items.get_mut(self.start..) {
            items.rotate_right(count);
            if (self.style.opacity - 1.0).abs() > f64::EPSILON {
                for item in items {
                    item.opacity *= self.style.opacity;
                }
            }
        }
    }
}

#[derive(Debug)]
struct Flow<'sink, 'layout, 'doc, 'data, 'out> {
    body: Block<'doc>,
    capacity: f64,
    fragments: Vec<Fragment<'doc>>,
    full: f64,
    indent: f64,
    limits: Vec<f64>,
    marker: Option<Block<'doc>>,
    #[cfg_attr(
        not(feature = "typography"),
        expect(dead_code, reason = "only columns carry footnotes into a sub-flow")
    )]
    note_nodes: &'doc [Node<'doc>],
    notes: Rc<[Block<'doc>]>,
    notes_height: f64,
    origin: [f64; 2],
    page_notes: Vec<u32>,
    page_number: usize,
    pending_gap: f64,
    rest_capacity: f64,
    rest_origin: [f64; 2],
    rest_width: f64,
    sink: Sink<'sink, 'layout, 'doc, 'data, 'out>,
    #[cfg(feature = "typography")]
    suppress_next_indent: bool,
    switch_frame: bool,
    variable_width: bool,
}

#[cfg(feature = "typography")]
struct ColumnPlan<'doc> {
    first: f64,
    full: f64,
    inner: f64,
    note_nodes: &'doc [Node<'doc>],
    notes: Rc<[Block<'doc>]>,
}

struct Frame<'doc> {
    background: Block<'doc>,
    bottom: f64,
    capacity: f64,
    footer: Block<'doc>,
    #[cfg(feature = "art")]
    guard: Option<[f64; 2]>,
    header: Block<'doc>,
    left: f64,
    top: f64,
    width: f64,
}

impl<'doc> Block<'doc> {
    fn add(&mut self, block: Self, x: f64, y: f64) {
        self.items.extend(block.items.into_iter().map(|mut item| {
            item.area.x += x;
            item.area.y += y;
            item
        }));
    }

    fn baseline(&self, fallback: f64) -> f64 {
        self.items
            .iter()
            .find_map(item_baseline)
            .unwrap_or(fallback)
    }

    fn item(&mut self, paint: Paint<'doc>) {
        self.items.push(Item {
            area: Area {
                width: self.width,
                height: self.height,
                ..Area::default()
            },
            opacity: 1.0,
            paint,
        });
    }

    fn painted(width: f64, height: f64, paint: Paint<'doc>) -> Self {
        let mut block = Self {
            width,
            height,
            items: Vec::new(),
        };
        block.item(paint);
        block
    }
}

impl<'faces> Layout<'faces, '_> {
    fn block<'doc>(
        &self,
        node: &'doc Node<'doc>,
        available_width: f64,
        height: f64,
        block_width: BlockWidth,
        flex_height: Option<f64>,
    ) -> Outcome<Block<'doc>> {
        self.block_styled(
            node,
            &node.style,
            available_width,
            height,
            block_width,
            flex_height,
        )
    }

    fn block_from_letters<'doc>(
        &self,
        node: &'doc Node<'doc>,
        available_width: f64,
        height: f64,
        letters: &[Letter],
    ) -> Outcome<Block<'doc>> {
        let style = &node.style;
        let [mt, mr, mb, ml] = style.margin;
        let [pt, pr, pb, pl] = style.padding;
        let available = (available_width - ml - mr).max(0.0);
        let width = constrained(
            length(style.width, available, available),
            style.min_width,
            style.max_width,
            available,
        );
        let inner = (width - pl - pr).max(0.0);
        let fixed = length(style.height, height, 0.0);
        let mut content = Block {
            width: inner,
            ..Block::default()
        };
        for line in self.typesetter().reflow(letters, style, inner)? {
            let line_height = line.height;
            content.items.push(Item {
                area: Area {
                    x: line.offset,
                    y: content.height,
                    width: inner,
                    height: line_height,
                },
                opacity: 1.0,
                paint: Paint::Text(Rc::new(line)),
            });
            content.height += line_height;
        }
        let box_height = constrained(
            if fixed > 0.0 {
                fixed
            } else {
                pt + content.height + pb
            },
            style.min_height,
            style.max_height,
            height,
        );
        let mut box_block = Block {
            width,
            height: box_height,
            items: Vec::new(),
        };
        paint_box(&mut box_block, style);
        box_block.add(content, pl, pt);
        for item in &mut box_block.items {
            item.opacity *= style.opacity;
        }
        if style.rotate.abs() > f64::EPSILON && !box_block.items.is_empty() {
            let children = mem::take(&mut box_block.items);
            box_block.item(Paint::Group(style.rotate, children));
        }
        let mut result = Block {
            width: width + ml + mr,
            height: box_height + mt + mb,
            items: Vec::new(),
        };
        result.add(box_block, ml, mt);
        Ok(result)
    }

    #[inline(never)]
    fn block_styled<'doc>(
        &self,
        node: &'doc Node<'doc>,
        style: &Style,
        available_width: f64,
        height: f64,
        block_width: BlockWidth,
        flex_height: Option<f64>,
    ) -> Outcome<Block<'doc>> {
        let [mt, mr, mb, ml] = style.margin;
        let [pt, pr, pb, pl] = style.padding;
        let available = (available_width - ml - mr).max(0.0);
        let width = box_width(style, available, block_width);
        let inner = (width - pl - pr).max(0.0);
        let fixed = flex_height.unwrap_or_else(|| length(style.height, height, 0.0));
        let mut content = self.content(node, style, inner, height, (fixed - pt - pb).max(0.0))?;
        let box_height = constrained(
            if flex_height.is_some() || fixed > 0.0 {
                fixed
            } else {
                pt + content.height + pb
            },
            style.min_height,
            style.max_height,
            height,
        );
        content.width = inner;
        let mut box_block = Block {
            width,
            height: box_height,
            items: Vec::new(),
        };
        if !matches!(&node.kind, Kind::Shape(path) if !path.is_empty()) {
            paint_box(&mut box_block, style);
        }
        box_block.add(content, pl, pt);
        if let Kind::Link(uri, _) = &node.kind {
            box_block.item(Paint::Link(uri));
        }
        for item in &mut box_block.items {
            item.opacity *= style.opacity;
        }
        if let Kind::Clip(segments, _) = &node.kind {
            let children = mem::take(&mut box_block.items);
            box_block.item(Paint::Clip(segments, style.radius, children));
        }
        if style.rotate.abs() > f64::EPSILON && !box_block.items.is_empty() {
            let children = mem::take(&mut box_block.items);
            box_block.item(Paint::Group(style.rotate, children));
        }
        let mut result = Block {
            width: width + ml + mr,
            height: box_height + mt + mb,
            items: Vec::new(),
        };
        result.add(box_block, ml, mt);
        Ok(result)
    }

    #[cfg(feature = "typography")]
    fn book_header_height(
        &self,
        verso: &'faces Node<'faces>,
        recto: &'faces Node<'faces>,
        marks: &[&'faces str; 7],
        width: f64,
        available: f64,
    ) -> Outcome<f64> {
        let sample = [
            if marks[0].is_empty() { "M" } else { marks[0] },
            if marks[1].is_empty() { "M" } else { marks[1] },
            "M",
            "M",
            "M",
            "M",
            "M",
        ];
        self.marks.set(sample);
        let verso_sample = self.block(verso, width, available, BlockWidth::Styled, None)?;
        let recto_sample = self.block(recto, width, available, BlockWidth::Styled, None)?;
        Ok(verso_sample.height.max(recto_sample.height))
    }

    fn column<'doc>(
        &self,
        children: &'doc [Node<'doc>],
        style: &Style,
        width: f64,
        height: f64,
        fixed: f64,
    ) -> Outcome<Block<'doc>> {
        if style.wrap() && fixed > 0.0_f64 && !children.is_empty() {
            return self.wrapped_columns(children, style, width, height, fixed);
        }
        self.column_line(children, style, width, height, fixed)
    }

    #[cfg(feature = "typography")]
    fn column_balance<'doc>(
        &self,
        columns: &'doc Columns<'doc>,
        plan: &ColumnPlan<'doc>,
        pieces: Vec<Block<'doc>>,
    ) -> Vec<Block<'doc>> {
        let count = columns.count;
        let sets = pieces.len().div_ceil(count).max(1);
        let tail = pieces
            .iter()
            .skip(sets.saturating_sub(1).saturating_mul(count))
            .map(|piece| piece.height)
            .sum::<f64>();
        let ceiling = if sets == 1 { plan.first } else { plan.full };
        let mut low = (tail / f64::from(u32::try_from(count).unwrap_or(1))).min(ceiling);
        let mut high = ceiling;
        let mut best = pieces;
        for _ in 0_u8..14 {
            let middle = low.midpoint(high);
            match self.column_fill(columns, plan, Some(middle), sets) {
                Ok(attempt) if attempt.len() <= sets.saturating_mul(count) => {
                    high = middle;
                    best = attempt;
                }
                Ok(_) | Err(_) => low = middle,
            }
            if high - low < 0.5_f64 {
                break;
            }
        }
        best
    }

    #[cfg(feature = "typography")]
    fn column_fill<'doc>(
        &self,
        columns: &'doc Columns<'doc>,
        plan: &ColumnPlan<'doc>,
        last: Option<f64>,
        sets: usize,
    ) -> Outcome<Vec<Block<'doc>>> {
        let mut limits = Vec::new();
        for set in 0..sets {
            let base = if set == 0 { plan.first } else { plan.full };
            let room = if set.saturating_add(1) == sets {
                last.map_or(base, |value| value.min(base))
            } else {
                base
            };
            limits.extend(repeat_n(room, columns.count));
        }
        let mut sub = Flow::unframed(plan.inner, limits.first().copied().unwrap_or(plan.full));
        sub.full = plan.full;
        sub.limits = limits;
        sub.note_nodes = plan.note_nodes;
        sub.notes = Rc::clone(&plan.notes);
        self.flow_children(&columns.children, 0.0_f64, &mut sub)?;
        sub.next()?;
        let mut pieces = sub.into_pages();
        while pieces.last().is_some_and(|piece| piece.items.is_empty()) {
            let _empty: Option<Block<'doc>> = pieces.pop();
        }
        Ok(pieces)
    }

    fn column_line<'doc>(
        &self,
        children: &'doc [Node<'doc>],
        style: &Style,
        width: f64,
        height: f64,
        fixed: f64,
    ) -> Outcome<Block<'doc>> {
        let mut blocks: Vec<_> = children
            .iter()
            .map(|child| self.block(child, width, height, BlockWidth::Styled, None))
            .collect::<Outcome<_>>()?;
        let gaps = style.gap
            * f64::from(u32::try_from(blocks.len().saturating_sub(1)).unwrap_or(u32::MAX));
        if fixed > 0.0_f64 && !children.is_empty() {
            let bases: Vec<_> = children
                .iter()
                .zip(&blocks)
                .map(|(child, block)| {
                    let [top, _, bottom, _] = child.style.margin;
                    let basis = length(child.style.basis, fixed, block.height - top - bottom);
                    constrained(basis, child.style.min_height, child.style.max_height, fixed)
                        + top
                        + bottom
                })
                .collect();
            let delta = fixed - bases.iter().sum::<f64>() - gaps;
            let weight: f64 = children
                .iter()
                .zip(&bases)
                .map(|(child, size)| flex_weight(&child.style, *size, delta))
                .sum();
            for ((child, block), basis) in children.iter().zip(&mut blocks).zip(bases) {
                let [top, _, bottom, _] = child.style.margin;
                let size = flex_size(&child.style, basis, delta, weight);
                if (size - block.height).abs() > 0.001_f64 {
                    *block = self.block(
                        child,
                        width,
                        fixed,
                        BlockWidth::Styled,
                        Some((size - top - bottom).max(0.0)),
                    )?;
                }
            }
        }
        let used = blocks.iter().map(|block| block.height).sum::<f64>() + gaps;
        let (mut y, gap) = distribute(
            style.justify,
            (fixed - used).max(0.0),
            blocks.len(),
            style.gap,
        );
        let mut result = Block {
            width,
            height: used.max(fixed),
            items: Vec::new(),
        };
        for block in blocks {
            let next = y + block.height + gap;
            let x = cross(style.align, (width - block.width).max(0.0));
            result.add(block, x, y);
            y = next;
        }
        Ok(result)
    }

    #[cfg(feature = "typography")]
    fn column_pieces<'doc>(
        &self,
        columns: &'doc Columns<'doc>,
        width: f64,
        limit: f64,
    ) -> Outcome<Vec<Block<'doc>>> {
        let mut sub = Flow::unframed(width, limit.max(1.0_f64));
        self.flow_children(&columns.children, 0.0_f64, &mut sub)?;
        sub.next()?;
        Ok(sub.into_pages())
    }

    #[cfg(feature = "typography")]
    fn columns_block<'doc>(
        &self,
        columns: &'doc Columns<'doc>,
        width: f64,
        height: f64,
    ) -> Outcome<Block<'doc>> {
        let inner = column_width(columns, width);
        let total = self
            .column_pieces(columns, inner, height.max(1.0_f64))?
            .iter()
            .map(|piece| piece.height)
            .sum::<f64>();
        let mut limit = total / f64::from(u32::try_from(columns.count).unwrap_or(1));
        let mut pieces = self.column_pieces(columns, inner, limit)?;
        let mut tries = 0_u8;
        while pieces.len() > columns.count && tries < 40 {
            limit += (total * 0.02_f64).max(1.0_f64);
            pieces = self.column_pieces(columns, inner, limit)?;
            tries = tries.saturating_add(1);
        }
        let mut result = Block {
            width,
            ..Block::default()
        };
        let mut x = 0.0_f64;
        for piece in pieces {
            result.height = result.height.max(piece.height);
            result.add(piece, x, 0.0_f64);
            x += inner + columns.gap;
        }
        Ok(result)
    }

    fn content<'doc>(
        &self,
        node: &'doc Node<'doc>,
        style: &Style,
        width: f64,
        height: f64,
        fixed: f64,
    ) -> Outcome<Block<'doc>> {
        match &node.kind {
            Kind::View(children) | Kind::Link(_, children) | Kind::Clip(_, children) => {
                if style.column() {
                    self.column(children, style, width, height, fixed)
                } else {
                    self.row(children, style, width, height, fixed)
                }
            }
            Kind::Table(_, rows) => self.column(rows, style, width, height, fixed),
            Kind::List(marker, items) => {
                let mut block = Block {
                    width,
                    ..Block::default()
                };
                for (index, (label, body)) in items.iter().enumerate() {
                    if index > 0 {
                        block.height += style.gap;
                    }
                    let content = self.block(
                        body,
                        (width - marker).max(0.0),
                        height,
                        BlockWidth::Styled,
                        None,
                    )?;
                    let sign = self.block(label, *marker, height, BlockWidth::Fill, None)?;
                    let offset = marker_offset(&sign, &content);
                    let row = content.height.max(sign.height + offset);
                    let y = block.height;
                    block.add(sign, 0.0, y + offset);
                    block.add(content, *marker, y);
                    block.height += row;
                }
                block.height = block.height.max(fixed);
                Ok(block)
            }
            Kind::Text(runs) => self.text_block(runs, style, width),
            Kind::Shape(path) => {
                let mut block = Block {
                    width,
                    height: fixed.max(1.0),
                    items: Vec::new(),
                };
                if !path.is_empty() {
                    block.item(Paint::Shape(decoration(style), path));
                }
                Ok(block)
            }
            Kind::Anchor(name, field) => {
                let mut block = Block {
                    width,
                    height: fixed.max(12.0),
                    items: Vec::new(),
                };
                block.item(Paint::Anchor(name, *field));
                Ok(block)
            }
            Kind::Image(index, cover) => {
                let size = self
                    .images
                    .get(usize::try_from(*index).unwrap_or(usize::MAX))
                    .ok_or_else(|| Failure::request("Unknown image"))?;
                let &[iw, ih] = size;
                let image_height = if fixed > 0.0 {
                    fixed
                } else {
                    width * f64::from(ih) / f64::from(iw)
                };
                Ok(Block::painted(
                    width,
                    image_height,
                    Paint::Image(*index, *cover),
                ))
            }
            Kind::Dither(art) => Ok(art_block(art, width, fixed)),
            Kind::Graphic(graphic) => self.figure(graphic, width, fixed),
            Kind::Mark(mark) => Ok(Block::painted(width, 0.0_f64, Paint::Mark(mark))),
            Kind::Field(field) => Ok(field_block(field, width, fixed)),
            #[cfg(feature = "typography")]
            Kind::Columns(columns) => self.columns_block(columns, width, height),
            Kind::Photo(index) => self.photo_block(index, width, fixed),
            Kind::Drawing(drawing) => {
                let natural = drawing
                    .view
                    .map_or(1.0_f64, |[_, _, wide, tall]| width * tall / wide);
                let drawing_height = if fixed > 0.0_f64 { fixed } else { natural };
                Ok(Block::painted(
                    width,
                    drawing_height,
                    Paint::Drawing(Rc::clone(drawing)),
                ))
            }
            Kind::Layer(children) => self.layer(children, width, height, fixed),
            #[cfg(feature = "typography")]
            Kind::SceneBreak(scene) => self.scene_break_block(scene, width),
            Kind::Break(_) => Err(Failure::request(
                "Page breaks must be inside a flowing stack",
            )),
        }
    }

    fn figure<'doc>(
        &self,
        graphic: &'doc Graphic<'doc>,
        width: f64,
        fixed: f64,
    ) -> Outcome<Block<'doc>> {
        let (extent, items) = figure::layout(self, graphic, width, fixed)?;
        Ok(Block {
            height: extent,
            items,
            width,
        })
    }

    fn flow_body<'doc>(
        &self,
        node: &'doc Node<'doc>,
        flow: &mut Flow<'_, '_, 'doc, '_, '_>,
    ) -> Outcome<()> {
        let variable = flow.variable_width && flow.emitted_count() == 0;
        let style = &node.style;
        match &node.kind {
            Kind::View(children) if flowing_column(style) && !children.is_empty() => flow
                .container(style, |inner| {
                    self.flow_children(children, style.gap, inner)
                }),
            Kind::Table(count, rows) if flowing_column(style) => {
                flow.container(style, |inner| self.table(*count, rows, style, inner))
            }
            Kind::Break(target) => flow.break_page(*target),
            Kind::List(marker, items) if plain_list(&node.style) => {
                spaced(&node.style, flow, |inner| {
                    self.flow_list(*marker, items, node.style.gap, inner)
                })
            }
            Kind::View(children)
                if node.style.keep() && node.style.column() && unframed(&node.style) =>
            {
                if self.flow_kept(node, flow)? {
                    Ok(())
                } else {
                    spaced(&node.style, flow, |inner| {
                        self.flow_children(children, node.style.gap, inner)
                    })
                }
            }
            Kind::Text(_) if variable && !style.keep() => self.text_variable(node, flow),
            Kind::Text(_) if variable => self.place_variable(node, flow),
            Kind::Text(_) if style.keep() => {
                if self.flow_kept(node, flow)? {
                    Ok(())
                } else {
                    self.flow_text(node, flow)
                }
            }
            Kind::Text(_) => self.flow_text(node, flow),
            #[cfg(feature = "typography")]
            Kind::Columns(columns) => {
                spaced(&node.style, flow, |inner| self.flow_columns(columns, inner))
            }
            #[cfg(feature = "typography")]
            Kind::SceneBreak(scene) => self.flow_scene_break(scene, None, 0.0_f64, flow),
            Kind::Mark(_) => flow.place(
                node_kind(node),
                self.block(node, flow.width(), flow.capacity, BlockWidth::Styled, None)?,
            ),
            Kind::View(_)
            | Kind::Image(_, _)
            | Kind::Photo(_)
            | Kind::Shape(_)
            | Kind::Graphic(_)
            | Kind::Anchor(_, _)
            | Kind::Clip(_, _)
            | Kind::Dither(_)
            | Kind::Drawing(_)
            | Kind::Field(_)
            | Kind::Layer(_)
            | Kind::Table(_, _)
            | Kind::List(_, _)
            | Kind::Link(_, _) => {
                if variable {
                    return self.place_variable(node, flow);
                }
                #[cfg(feature = "typography")]
                flow.clear_indent_suppression();
                flow.place(
                    node_kind(node),
                    self.block(node, flow.width(), flow.capacity, BlockWidth::Styled, None)?,
                )
            }
        }
    }

    fn flow_children<'doc>(
        &self,
        children: &'doc [Node<'doc>],
        gap: f64,
        flow: &mut Flow<'_, '_, 'doc, '_, '_>,
    ) -> Outcome<()> {
        for (index, child) in children.iter().enumerate() {
            if index > 0 {
                flow.pending_gap += gap;
            }
            #[cfg(feature = "typography")]
            if let Kind::SceneBreak(scene) = &child.kind {
                let next = children.get(index.saturating_add(1));
                self.flow_scene_break(scene, next, gap, flow)?;
                continue;
            }
            if child.style.keep_with_next()
                && let Some(next) = children.get(index.saturating_add(1))
            {
                let own =
                    self.block(child, flow.width(), flow.capacity, BlockWidth::Styled, None)?;
                let lead = self.lead(next, flow.width(), flow.capacity)?;
                let needed = own.height + gap + lead;
                if needed > flow.available() + 0.001_f64
                    && needed <= flow.capacity
                    && flow.body.height > 0.0_f64
                {
                    flow.next()?;
                }
            }
            self.flow_body(child, flow)?;
        }
        Ok(())
    }

    #[cfg(feature = "typography")]
    fn flow_columns<'doc>(
        &self,
        columns: &'doc Columns<'doc>,
        flow: &mut Flow<'_, '_, 'doc, '_, '_>,
    ) -> Outcome<()> {
        let width = flow.width();
        let inner = column_width(columns, width);
        if flow.available() < 36.0_f64 && flow.body.height > 0.0_f64 {
            flow.next()?;
        }
        let plan = ColumnPlan {
            first: flow.available().max(0.0_f64),
            full: flow.capacity,
            inner,
            note_nodes: flow.note_nodes,
            notes: if flow.note_nodes.is_empty() {
                Rc::from(Vec::new())
            } else {
                self.note_blocks(flow.note_nodes, inner)?
            },
        };
        let mut pieces = self.column_fill(columns, &plan, None, 1_000)?;
        if pieces.is_empty() {
            return Ok(());
        }
        if columns.balance == Balance::Balanced {
            pieces = self.column_balance(columns, &plan, pieces);
        }
        let mut set = 0_usize;
        let mut rest = pieces.into_iter().peekable();
        while rest.peek().is_some() {
            if set > 0 {
                flow.next()?;
            }
            let mut row = Block {
                width,
                ..Block::default()
            };
            let mut x = 0.0_f64;
            for piece in rest.by_ref().take(columns.count) {
                row.height = row.height.max(piece.height);
                row.add(piece, x, 0.0_f64);
                x += inner + columns.gap;
            }
            if row.height > flow.available() + 0.001_f64 && flow.body.height > 0.0_f64 {
                flow.next()?;
            }
            flow.place_unchecked(row);
            set = set.saturating_add(1);
        }
        Ok(())
    }

    fn flow_kept<'doc>(
        &self,
        node: &'doc Node<'doc>,
        flow: &mut Flow<'_, '_, 'doc, '_, '_>,
    ) -> Outcome<bool> {
        let block = self.block(node, flow.width(), flow.capacity, BlockWidth::Styled, None)?;
        if block.height <= flow.capacity + 0.001_f64 {
            if block.height > flow.available() + 0.001_f64 && flow.body.height > 0.0_f64 {
                flow.next()?;
            }
            flow.place(node_kind(node), block)?;
            return Ok(true);
        }
        if flow.body.height > 0.0_f64 {
            flow.next()?;
        }
        Ok(false)
    }

    fn flow_list<'doc>(
        &self,
        marker: f64,
        items: &'doc [(Node<'doc>, Node<'doc>)],
        gap: f64,
        flow: &mut Flow<'_, '_, 'doc, '_, '_>,
    ) -> Outcome<()> {
        let outer = flow.indent;
        for (index, (label, body)) in items.iter().enumerate() {
            if index > 0 {
                flow.pending_gap += gap;
            }
            flow.indent = outer;
            let sign = self.block(label, marker, flow.capacity, BlockWidth::Fill, None)?;
            flow.indent = outer + marker;
            flow.marker = Some(sign);
            let result = self.flow_body(body, flow);
            flow.marker = None;
            result?;
        }
        flow.indent = outer;
        Ok(())
    }

    #[cfg(feature = "typography")]
    fn flow_scene_break<'doc>(
        &self,
        scene: &'doc SceneBreak<'doc>,
        next: Option<&'doc Node<'doc>>,
        gap: f64,
        flow: &mut Flow<'_, '_, 'doc, '_, '_>,
    ) -> Outcome<()> {
        flow.suppress_next_indent = true;
        let Some(following) = next else {
            return Ok(());
        };
        if flow.body.height <= 0.0_f64 {
            flow.pending_gap = 0.0_f64;
            return Ok(());
        }
        let block = self.scene_break_block(scene, flow.width())?;
        let lead = self.lead(following, flow.width(), flow.capacity)?;
        if block.height + gap + lead > flow.available() + 0.001_f64 {
            flow.next()?;
            return Ok(());
        }
        flow.place("SceneBreak", block)
    }

    fn flow_text<'doc>(
        &self,
        node: &'doc Node<'doc>,
        flow: &mut Flow<'_, '_, 'doc, '_, '_>,
    ) -> Outcome<()> {
        #[cfg(feature = "typography")]
        let suppress = mem::take(&mut flow.suppress_next_indent);
        #[cfg(not(feature = "typography"))]
        let suppress = false;
        let block = if suppress && node.style.indent > 0.0_f64 {
            let mut unindented = node.style.clone();
            unindented.indent = 0.0_f64;
            self.block_styled(
                node,
                &unindented,
                flow.width(),
                flow.capacity,
                BlockWidth::Styled,
                None,
            )?
        } else {
            self.block(node, flow.width(), flow.capacity, BlockWidth::Styled, None)?
        };
        if splits(&block) {
            flow.text(block, line_control(&node.style))
        } else {
            flow.place(node_kind(node), block)
        }
    }

    fn frame<'doc>(
        &self,
        section: &'doc Section<'doc>,
        background: Option<&'doc Node<'doc>>,
        header: Option<&'doc Node<'doc>>,
        footer: &'doc Node<'doc>,
        margins: [f64; 4],
    ) -> Outcome<Frame<'doc>> {
        let [page_width, page_height] = section.size;
        let [top, right, bottom, left] = margins;
        let width = page_width - left - right;
        let available = page_height - top - bottom;
        if width <= 0.0_f64 || available <= 0.0_f64 {
            return Err(Failure::request("Page margins exceed the page size"));
        }
        let band = match header {
            Some(node) => self.block(node, width, available, BlockWidth::Styled, None)?,
            None => Block::default(),
        };
        let tail = self.block(footer, width, available, BlockWidth::Styled, None)?;
        let capacity = available - band.height - tail.height;
        if capacity <= 0.0_f64 {
            return Err(Failure::request("Page bands exceed the page height"));
        }
        let backdrop = match background {
            Some(node) => self.block(node, page_width, page_height, BlockWidth::Styled, None)?,
            None => Block::default(),
        };
        Ok(Frame {
            background: backdrop,
            bottom,
            capacity,
            footer: tail,
            #[cfg(feature = "art")]
            guard: section.guard,
            header: band,
            left,
            top,
            width,
        })
    }

    fn layer<'doc>(
        &self,
        children: &'doc [Node<'doc>],
        width: f64,
        height: f64,
        fixed: f64,
    ) -> Outcome<Block<'doc>> {
        let room = if fixed > 0.0_f64 { fixed } else { height };
        let mut block = Block {
            width,
            height: fixed,
            items: Vec::new(),
        };
        for child in children {
            let layer = self.block(child, width, room, BlockWidth::Styled, None)?;
            if fixed <= 0.0_f64 {
                block.height = block.height.max(layer.height);
            }
            block.add(layer, 0.0_f64, 0.0_f64);
        }
        Ok(block)
    }

    fn lead<'doc>(&self, node: &'doc Node<'doc>, width: f64, capacity: f64) -> Outcome<f64> {
        match &node.kind {
            Kind::View(children) if flowing_column(&node.style) => children
                .first()
                .map_or(Ok(0.0), |first| {
                    self.lead(first, inner_width(&node.style, width), capacity)
                })
                .map(|lead| {
                    lead + node.style.margin[0] + node.style.padding[0] + node.style.padding[2]
                }),
            Kind::Table(count, rows) if flowing_column(&node.style) => {
                let take = count.saturating_add(1).min(rows.len());
                let head = self.column(
                    rows.get(..take).unwrap_or_default(),
                    &node.style,
                    inner_width(&node.style, width),
                    capacity,
                    0.0,
                )?;
                Ok(head.height
                    + node.style.margin[0]
                    + node.style.padding[0]
                    + node.style.padding[2])
            }
            Kind::List(marker, items) => items.first().map_or(Ok(0.0), |(_, body)| {
                self.lead(body, (width - marker).max(0.0), capacity)
            }),
            Kind::Break(_) | Kind::Mark(_) => Ok(0.0),
            #[cfg(feature = "typography")]
            Kind::SceneBreak(scene) => Ok(self.scene_break_block(scene, width)?.height),
            #[cfg(feature = "typography")]
            Kind::Columns(columns) => columns.children.first().map_or(Ok(0.0), |first| {
                self.lead(first, column_width(columns, width), capacity)
            }),
            Kind::View(_)
            | Kind::Text(_)
            | Kind::Image(_, _)
            | Kind::Photo(_)
            | Kind::Shape(_)
            | Kind::Graphic(_)
            | Kind::Anchor(_, _)
            | Kind::Field(_)
            | Kind::Table(_, _)
            | Kind::Clip(_, _)
            | Kind::Dither(_)
            | Kind::Drawing(_)
            | Kind::Layer(_)
            | Kind::Link(_, _) => {
                let block = self.block(node, width, capacity, BlockWidth::Styled, None)?;
                if splits(&block) && !node.style.keep() {
                    let control = line_control(&node.style);
                    let orphans = usize::from(control.orphans.max(1));
                    let widows = usize::from(control.widows.max(1));
                    let lines = if block.items.len() < orphans.saturating_add(widows) {
                        block.items.len()
                    } else {
                        orphans
                    };
                    let bottom = block
                        .items
                        .iter()
                        .take(lines)
                        .map(|item| item.area.y + item.area.height)
                        .fold(0.0_f64, f64::max);
                    Ok(bottom.min(capacity))
                } else {
                    Ok(block.height.min(capacity))
                }
            }
        }
    }

    fn note_blocks<'doc>(
        &self,
        nodes: &'doc [Node<'doc>],
        width: f64,
    ) -> Outcome<Rc<[Block<'doc>]>> {
        if cfg!(not(feature = "typography")) {
            return Ok(Rc::from(Vec::new()));
        }
        let blocks: Vec<_> = nodes
            .iter()
            .map(|node| self.block(node, width, 14_400.0_f64, BlockWidth::Styled, None))
            .collect::<Outcome<_>>()?;
        Ok(Rc::from(blocks))
    }

    fn opening<'doc>(&self, section: &'doc Section<'doc>) -> Outcome<Frame<'doc>> {
        let Some(spec) = &section.first else {
            return self.frame(
                section,
                section.background.as_ref(),
                Some(&section.header),
                &section.footer,
                section.margins,
            );
        };
        self.frame(
            section,
            spec.background.as_ref().or(section.background.as_ref()),
            Some(spec.header.as_ref().unwrap_or(&section.header)),
            spec.footer.as_ref().unwrap_or(&section.footer),
            spec.margins.unwrap_or(section.margins),
        )
    }

    fn photo_block<'doc>(
        &self,
        index: &PhotoIndex,
        width: f64,
        fixed: f64,
    ) -> Outcome<Block<'doc>> {
        let &[photo_width, photo_height] = self
            .photos
            .get(index.get())
            .ok_or_else(|| Failure::request("Unknown photo"))?;
        let height = if fixed > 0.0_f64 {
            fixed
        } else {
            width * f64::from(photo_height) / f64::from(photo_width)
        };
        let mut block = Block {
            width,
            height,
            items: Vec::new(),
        };
        block.item(Paint::Photo(index.clone()));
        Ok(block)
    }

    fn place_variable<'doc>(
        &self,
        node: &'doc Node<'doc>,
        flow: &mut Flow<'_, '_, 'doc, '_, '_>,
    ) -> Outcome<()> {
        loop {
            let block = self.block(node, flow.width(), flow.capacity, BlockWidth::Styled, None)?;
            if block.height > flow.available() + 0.001_f64 && flow.body.height > 0.0_f64 {
                flow.next()?;
                continue;
            }
            return flow.place(node_kind(node), block);
        }
    }

    fn row<'doc>(
        &self,
        children: &'doc [Node<'doc>],
        style: &Style,
        width: f64,
        height: f64,
        fixed: f64,
    ) -> Outcome<Block<'doc>> {
        let mut result = Block {
            width,
            ..Block::default()
        };
        let count = f64::from(u32::try_from(children.len()).unwrap_or(u32::MAX)).max(1.0);
        let default = ((width - style.gap * (count - 1.0)) / count).max(0.0);
        let widths: Vec<_> = children
            .iter()
            .map(|child| {
                let cs = &child.style;
                constrained(
                    length(cs.basis, width, length(cs.width, width, default)),
                    cs.min_width,
                    cs.max_width,
                    width,
                ) + cs.margin.get(1).copied().unwrap_or_default()
                    + cs.margin.get(3).copied().unwrap_or_default()
            })
            .collect();
        let mut start = 0_usize;
        let mut used = 0.0_f64;
        for (index, &item_width) in widths.iter().enumerate() {
            if style.wrap() && index > start && used + style.gap + item_width > width + 0.001_f64 {
                self.row_line(
                    &mut result,
                    children.get(start..index).unwrap_or_default(),
                    widths.get(start..index).unwrap_or_default(),
                    style,
                    height,
                    0.0,
                )?;
                result.height += style.gap;
                start = index;
                used = 0.0_f64;
            }
            used += item_width + if index > start { style.gap } else { 0.0_f64 };
        }
        self.row_line(
            &mut result,
            children.get(start..).unwrap_or_default(),
            widths.get(start..).unwrap_or_default(),
            style,
            height,
            fixed,
        )?;
        Ok(result)
    }

    fn row_line<'doc>(
        &self,
        row: &mut Block<'doc>,
        children: &'doc [Node<'doc>],
        widths: &[f64],
        style: &Style,
        height: f64,
        fixed: f64,
    ) -> Outcome<()> {
        let gaps = style.gap
            * f64::from(u32::try_from(widths.len().saturating_sub(1)).unwrap_or(u32::MAX));
        let delta = row.width - widths.iter().sum::<f64>() - gaps;
        let weight: f64 = children
            .iter()
            .zip(widths)
            .map(|(node, width)| flex_weight(&node.style, *width, delta))
            .sum();
        let boxes: Vec<_> = children
            .iter()
            .zip(widths)
            .map(|(node, width)| {
                self.block(
                    node,
                    flex_size(&node.style, *width, delta, weight),
                    height,
                    BlockWidth::Fill,
                    None,
                )
            })
            .collect::<Outcome<_>>()?;
        let baselines = if style.align == 4 {
            boxes
                .iter()
                .zip(children)
                .map(|(block, child)| {
                    block.baseline(
                        block.height - child.style.margin.get(2).copied().unwrap_or_default(),
                    )
                })
                .collect::<Vec<_>>()
        } else {
            Vec::new()
        };
        let baseline = baselines.iter().copied().fold(0.0_f64, f64::max);
        let row_height = boxes
            .iter()
            .enumerate()
            .fold(fixed, |value, (index, block)| {
                value.max(
                    block.height
                        + baselines
                            .get(index)
                            .map_or(0.0_f64, |offset| baseline - offset),
                )
            });
        let occupied = boxes.iter().map(|block| block.width).sum::<f64>() + gaps;
        let (mut x, gap) = distribute(
            style.justify,
            (row.width - occupied).max(0.0),
            boxes.len(),
            style.gap,
        );
        for (index, block) in boxes.into_iter().enumerate() {
            let next = x + block.width + gap;
            let offset = baselines.get(index).map_or_else(
                || cross(style.align, (row_height - block.height).max(0.0)),
                |offset| baseline - offset,
            );
            let y = row.height + offset;
            row.add(block, x, y);
            x = next;
        }
        row.height += row_height;
        Ok(())
    }

    #[cfg(feature = "typography")]
    #[inline(never)]
    fn scene_break_block<'doc>(
        &self,
        scene: &'doc SceneBreak<'doc>,
        width: f64,
    ) -> Outcome<Block<'doc>> {
        let mut block = Block {
            width,
            height: scene.space_before,
            items: Vec::new(),
        };
        match &scene.kind {
            SceneBreakKind::Asterism { style, text } => {
                let run = Run {
                    kind: 0,
                    reference: 0,
                    style: *style,
                    text,
                };
                let centered = Style {
                    align: 0,
                    background: NO_COLOR,
                    basis: 0.0,
                    border: NO_COLOR,
                    border_width: 0.0,
                    drop_cap: DropCap::default(),
                    fit: 0.8,
                    flags: 1,
                    gap: 0.0,
                    grow: 0.0,
                    hanging_punctuation: false,
                    height: 0.0,
                    hyphens: Hyphens::Manual,
                    indent: 0.0,
                    justify: 0,
                    line_height: 1.2,
                    margin: [0.0_f64; 4],
                    max_height: 0.0,
                    max_width: 0.0,
                    min_height: 0.0,
                    min_width: 0.0,
                    opacity: 1.0,
                    orphans: 0,
                    padding: [0.0_f64; 4],
                    radius: 0.0,
                    rotate: 0.0,
                    shrink: 1.0,
                    sides: [0.0_f64; 4],
                    text_align: 1,
                    widows: 0,
                    width,
                    wrap: Wrap::Greedy,
                };
                for line in self.typesetter().lines(from_ref(&run), &centered, width)? {
                    let line_height = line.height;
                    block.items.push(Item {
                        area: Area {
                            x: line.offset,
                            y: block.height,
                            width,
                            height: line_height,
                        },
                        opacity: 1.0,
                        paint: Paint::Text(line),
                    });
                    block.height += line_height;
                }
            }
            SceneBreakKind::Rule {
                color,
                thickness,
                width: rule_width,
            } => {
                let actual = rule_width.min(width);
                let x = ((width - actual) * 0.5_f64).max(0.0_f64);
                block.items.push(Item {
                    area: Area {
                        x,
                        y: block.height,
                        width: actual,
                        height: *thickness,
                    },
                    opacity: 1.0,
                    paint: Paint::Shape(
                        Decoration {
                            fill: *color,
                            radius: 0.0,
                            stroke: NO_COLOR,
                            thickness: 0.0,
                        },
                        &[],
                    ),
                });
                block.height += *thickness;
            }
        }
        block.height += scene.space_after;
        Ok(block)
    }

    #[cfg(test)]
    pub(crate) fn section(&self, section: &'faces Section<'faces>) -> Outcome<Vec<Page<'faces>>> {
        let mut pages = Vec::new();
        let mut state = BookState::new("");
        let mut target = PageTarget::Collect(&mut pages);
        self.section_stream(section, &mut state, &mut target)?;
        Ok(pages)
    }

    #[cfg(feature = "typography")]
    #[inline(never)]
    fn section_book(
        &self,
        section: &'faces Section<'faces>,
        book: &'faces BookMaster<'faces>,
        state: &mut BookState<'faces>,
        target: &mut PageTarget<'faces, '_>,
    ) -> Outcome<()> {
        if parity_needs_blank(book.page_break, state.page_number) {
            target.push(blank_page(section.size))?;
            state.page_number = state.page_number.saturating_add(1);
        }
        let [page_width, page_height] = section.size;
        let [top, _, bottom, _] = section.margins;
        let width = page_width - book.inside - book.outside;
        let available = page_height - top - bottom;
        if width <= 0.0_f64 || available <= 0.0_f64 {
            return Err(Failure::request("Page margins exceed the page size"));
        }
        let verso_node = book.verso_header.as_ref().unwrap_or(&section.header);
        let recto_node = book.recto_header.as_ref().unwrap_or(&section.header);
        let header_height =
            self.book_header_height(verso_node, recto_node, &state.marks, width, available)?;
        let footer = self.block(&section.footer, width, available, BlockWidth::Styled, None)?;
        let capacity = available - header_height - footer.height;
        if capacity <= 0.0_f64 {
            return Err(Failure::request("Page bands exceed the page height"));
        }
        let background = section
            .background
            .as_ref()
            .map(|node| self.block(node, page_width, page_height, BlockWidth::Styled, None))
            .transpose()?;
        let first = if let Some(spec) = &section.first {
            let recto = state.page_number & 1 == 1;
            let (left, right) = if (book.binding == Binding::Left) == recto {
                (book.inside, book.outside)
            } else {
                (book.outside, book.inside)
            };
            let header = spec.header.as_ref().or_else(|| {
                (!book.suppress_opener_header).then_some(if recto {
                    recto_node
                } else {
                    verso_node
                })
            });
            Some(self.frame(
                section,
                spec.background.as_ref().or(section.background.as_ref()),
                header,
                spec.footer.as_ref().unwrap_or(&section.footer),
                spec.margins.unwrap_or([top, right, bottom, left]),
            )?)
        } else {
            None
        };
        let first_width = first.as_ref().map_or(width, |frame| frame.width);
        let first_capacity = first.as_ref().map_or(capacity, |frame| frame.capacity);
        let notes = self.note_blocks(self.notes, first_width)?;
        let start_page = state.page_number;
        let mut emitter = PageEmitter {
            assembler: Assembler::Book(Box::new(BookContext {
                available,
                background,
                book,
                bottom,
                first: first.as_ref(),
                footer,
                header_height,
                layout: self,
                page_height,
                recto_cache: None,
                recto_node,
                top,
                verso_cache: None,
                verso_node,
                width,
            })),
            size: section.size,
            state,
            target,
        };
        let mut flow = Flow::stream(
            first_width,
            first_capacity,
            start_page,
            self.notes,
            notes,
            &mut emitter,
        );
        if let Some(frame) = &first {
            flow.origin = [frame.left, frame.top + frame.header.height];
            flow.full = capacity;
            flow.rest_capacity = capacity;
            flow.rest_width = width;
            flow.switch_frame = true;
            flow.variable_width = (first_width - width).abs() > 0.001_f64
                || (first_capacity - capacity).abs() > 0.001_f64;
        }
        self.flow_body(&section.body, &mut flow)?;
        flow.next()
    }

    #[inline(never)]
    fn section_framed(
        &self,
        section: &'faces Section<'faces>,
        state: &mut BookState<'faces>,
        target: &mut PageTarget<'faces, '_>,
    ) -> Outcome<()> {
        let first = self.opening(section)?;
        let rest = match &section.first {
            Some(_) => Some(self.frame(
                section,
                section.background.as_ref(),
                Some(&section.header),
                &section.footer,
                section.margins,
            )?),
            None => None,
        };
        let switch = rest
            .as_ref()
            .is_some_and(|frame| frames_differ(&first, frame));
        let first_width = first.width;
        let first_capacity = first.capacity;
        let first_origin = [first.left, first.top + first.header.height];
        let rest_capacity = rest.as_ref().map_or(first_capacity, |frame| frame.capacity);
        let rest_origin = rest.as_ref().map_or(first_origin, |frame| {
            [frame.left, frame.top + frame.header.height]
        });
        let rest_width = rest.as_ref().map_or(first_width, |frame| frame.width);
        let variable_width = rest.as_ref().is_some_and(|frame| {
            (frame.width - first_width).abs() > 0.001_f64
                || (frame.capacity - first_capacity).abs() > 0.001_f64
        });
        let notes = self.note_blocks(self.notes, first_width)?;
        let start_page = state.page_number;
        let mut emitter = PageEmitter {
            #[cfg(feature = "typography")]
            assembler: Assembler::Framed {
                first: &first,
                rest: rest.as_ref(),
            },
            #[cfg(not(feature = "typography"))]
            assembler: FramedAssembler {
                first: &first,
                rest: rest.as_ref(),
            },
            #[cfg(not(feature = "typography"))]
            _marker: PhantomData,
            size: section.size,
            state,
            target,
        };
        let mut flow = Flow::stream(
            first_width,
            first_capacity,
            start_page,
            self.notes,
            notes,
            &mut emitter,
        );
        flow.full = rest_capacity;
        flow.origin = first_origin;
        flow.rest_capacity = rest_capacity;
        flow.rest_origin = rest_origin;
        flow.rest_width = rest_width;
        flow.switch_frame = switch;
        flow.variable_width = variable_width;
        self.flow_body(&section.body, &mut flow)?;
        flow.next()
    }

    pub(crate) fn section_stream(
        &self,
        section: &'faces Section<'faces>,
        state: &mut BookState<'faces>,
        target: &mut PageTarget<'faces, '_>,
    ) -> Outcome<()> {
        #[cfg(feature = "typography")]
        if let Some(book) = section.book.as_deref() {
            return self.section_book(section, book, state, target);
        }
        self.section_framed(section, state, target)
    }

    fn table<'doc>(
        &self,
        count: usize,
        rows: &'doc [Node<'doc>],
        style: &Style,
        flow: &mut Flow<'_, '_, 'doc, '_, '_>,
    ) -> Outcome<()> {
        let (head, body) = rows
            .split_at_checked(count)
            .ok_or_else(|| Failure::request("Invalid table header count"))?;
        let mut header = self.column(head, style, flow.width(), flow.capacity, 0.0)?;
        if body.is_empty() {
            return flow.place("TableHeader", header);
        }
        let mut started = false;
        for row in body {
            let mut block =
                self.block(row, flow.width(), flow.capacity, BlockWidth::Styled, None)?;
            loop {
                let gap = if started || header.height > 0.0_f64 {
                    style.gap
                } else {
                    0.0_f64
                };
                let needed = block.height + gap + if started { 0.0_f64 } else { header.height };
                if needed <= flow.available() + 0.001_f64 {
                    if !started && header.height > 0.0_f64 {
                        flow.place("TableHeader", cloned_items(&header))?;
                    }
                    flow.pending_gap += gap;
                    flow.place("TableRow", block)?;
                    started = true;
                    break;
                }
                if flow.body.height <= 0.0_f64 {
                    return Err(overflow("TableRow", needed, flow.available()));
                }
                let width = flow.width();
                let capacity = flow.capacity;
                flow.next()?;
                started = false;
                if (width - flow.width()).abs() > 0.001_f64
                    || (capacity - flow.capacity).abs() > 0.001_f64
                {
                    header = self.column(head, style, flow.width(), flow.capacity, 0.0)?;
                    block =
                        self.block(row, flow.width(), flow.capacity, BlockWidth::Styled, None)?;
                }
            }
        }
        Ok(())
    }

    fn text_block<'doc>(
        &self,
        runs: &[Run<'_>],
        style: &Style,
        width: f64,
    ) -> Outcome<Block<'doc>> {
        #[cfg(feature = "typography")]
        if style.drop_cap.lines >= 2
            && let Some(layout) =
                self.typesetter()
                    .drop_cap_lines(runs, style, width, style.drop_cap)?
        {
            let mut block = Block {
                width,
                ..Block::default()
            };
            let mut group = Vec::with_capacity(layout.span.saturating_add(1));
            group.push(Item {
                area: Area {
                    x: 0.0,
                    y: layout.cap_y,
                    width: layout.cap.width,
                    height: layout.cap.height,
                },
                opacity: 1.0,
                paint: Paint::Text(Rc::clone(&layout.cap)),
            });
            let mut group_height = 0.0_f64;
            for line in layout.lines.iter().take(layout.span) {
                let line_height = line.height;
                group.push(Item {
                    area: Area {
                        x: line.offset,
                        y: group_height,
                        width,
                        height: line_height,
                    },
                    opacity: 1.0,
                    paint: Paint::Text(Rc::clone(line)),
                });
                group_height += line_height;
            }
            group_height = group_height.max(layout.cap_y + layout.cap.height);
            block.items.push(Item {
                area: Area {
                    x: 0.0,
                    y: 0.0,
                    width,
                    height: group_height,
                },
                opacity: 1.0,
                paint: Paint::Group(0.0, group),
            });
            block.height = group_height;
            for line in layout.lines.iter().skip(layout.span) {
                let line_height = line.height;
                block.items.push(Item {
                    area: Area {
                        x: line.offset,
                        y: block.height,
                        width,
                        height: line_height,
                    },
                    opacity: 1.0,
                    paint: Paint::Text(Rc::clone(line)),
                });
                block.height += line_height;
            }
            return Ok(block);
        }
        #[cfg(feature = "typography")]
        let resolved: Vec<Run<'_>>;
        #[cfg(feature = "typography")]
        let active_runs = if runs.iter().any(|run| run.kind == 7) {
            let marks = self.marks.get();
            resolved = runs
                .iter()
                .map(|run| {
                    if run.kind == 7 {
                        let slot = usize::try_from(run.reference).unwrap_or(usize::MAX);
                        Run {
                            kind: 0,
                            reference: 0,
                            style: run.style,
                            text: marks.get(slot).copied().unwrap_or_default(),
                        }
                    } else {
                        Run {
                            kind: run.kind,
                            reference: run.reference,
                            style: run.style,
                            text: run.text,
                        }
                    }
                })
                .collect();
            resolved.as_slice()
        } else {
            runs
        };
        #[cfg(not(feature = "typography"))]
        let active_runs = runs;
        let mut block = Block {
            width,
            ..Block::default()
        };
        for line in self.text_lines(active_runs, style, width)?.iter() {
            let line_height = line.height;
            block.items.push(Item {
                area: Area {
                    x: line.offset,
                    y: block.height,
                    width,
                    height: line_height,
                },
                opacity: 1.0,
                paint: Paint::Text(Rc::clone(line)),
            });
            block.height += line_height;
        }
        Ok(block)
    }

    fn text_lines(&self, runs: &[Run<'_>], style: &Style, width: f64) -> Outcome<Rc<[Rc<Line>]>> {
        let key = line_key(runs, style, width);
        if let Some(cached) = self.lines.borrow().get(&key) {
            return Ok(Rc::clone(cached));
        }
        let shaped = Rc::from(self.typesetter().lines(runs, style, width)?);
        let mut cache = self.lines.borrow_mut();
        if cache.len() < 1_024 {
            let _previous = cache.insert(key, Rc::clone(&shaped));
        }
        Ok(shaped)
    }

    fn text_variable<'doc>(
        &self,
        node: &'doc Node<'doc>,
        flow: &mut Flow<'_, '_, 'doc, '_, '_>,
    ) -> Outcome<()> {
        if (flow.rest_width - flow.body.width).abs() <= 0.001_f64 {
            return self.flow_text(node, flow);
        }
        let block = self.block(node, flow.width(), flow.capacity, BlockWidth::Styled, None)?;
        if !splits(&block) {
            return self.place_variable(node, flow);
        }
        if block.height <= flow.available() + 0.001_f64 {
            return flow.place(node_kind(node), block);
        }
        let count = fitting(flow, &block, line_control(&node.style));
        if count == 0 {
            if flow.body.height <= 0.0_f64 {
                return Err(overflow(
                    "Text",
                    block
                        .items
                        .first()
                        .map_or(block.height, |item| item.area.height),
                    flow.available(),
                ));
            }
            flow.next()?;
            return self.flow_text(node, flow);
        }
        if count >= block.items.len() {
            return flow.place(node_kind(node), block);
        }
        let rest = place_text_prefix(flow, block, count)?;
        let letters = letters_of(&rest);
        flow.next()?;
        if letters.is_empty() {
            return Ok(());
        }
        let rebuilt = self.block_from_letters(node, flow.width(), flow.capacity, &letters)?;
        if splits(&rebuilt) {
            flow.text(rebuilt, line_control(&node.style))
        } else {
            flow.place("Text", rebuilt)
        }
    }

    pub(crate) const fn typesetter(&self) -> Typesetter<'_, '_, '_> {
        Typesetter {
            fonts: self.fonts,
            hyphenator: &self.hyphenator,
        }
    }

    fn wrapped_columns<'doc>(
        &self,
        children: &'doc [Node<'doc>],
        style: &Style,
        width: f64,
        height: f64,
        fixed: f64,
    ) -> Outcome<Block<'doc>> {
        let mut columns = Vec::new();
        let mut start = 0_usize;
        let mut allocated = 0.0_f64;
        for (index, child) in children.iter().enumerate() {
            let natural = self
                .block(child, width, fixed, BlockWidth::Styled, None)?
                .height;
            if index > start && allocated + style.gap + natural > fixed + 0.001_f64 {
                columns.push(children.get(start..index).unwrap_or_default());
                start = index;
                allocated = 0.0_f64;
            }
            allocated += natural + if index == start { 0.0_f64 } else { style.gap };
        }
        columns.push(children.get(start..).unwrap_or_default());
        let count = f64::from(u32::try_from(columns.len()).unwrap_or(u32::MAX));
        let column_width = ((width - (count - 1.0_f64) * style.gap) / count).max(0.0_f64);
        let mut result = Block {
            width,
            height: fixed,
            items: Vec::new(),
        };
        let mut x = 0.0_f64;
        for column in columns {
            let line = self.column_line(column, style, column_width, height, fixed)?;
            result.add(line, x, 0.0);
            x += column_width + style.gap;
        }
        Ok(result)
    }
}

impl<'doc> Flow<'_, '_, 'doc, '_, '_> {
    fn available(&self) -> f64 {
        self.capacity
            - self.body.height
            - self.pending_gap
            - self.notes_height
            - self.fragments.last().map_or(0.0_f64, |frame| frame.bottom)
    }

    fn break_page(
        &mut self,
        #[cfg_attr(
            not(feature = "typography"),
            expect(
                unused_variables,
                reason = "only typography builds have odd/even breaks"
            )
        )]
        target: PageBreak,
    ) -> Outcome<()> {
        let empty = self.body.height <= 0.0_f64 && self.body.items.is_empty();
        if !empty {
            self.next()?;
        }
        #[cfg(feature = "typography")]
        if parity_needs_blank(target, self.page_number) {
            self.emit_blank()?;
        }
        Ok(())
    }

    #[cfg(feature = "typography")]
    const fn clear_indent_suppression(&mut self) {
        self.suppress_next_indent = false;
    }

    fn commit_notes(&mut self, items: &[Item<'doc>]) {
        let (ids, extra) = self.notes_needed(items, &[]);
        self.page_notes.extend(ids);
        self.notes_height += extra;
    }

    fn container(
        &mut self,
        style: &'doc Style,
        body: impl FnOnce(&mut Self) -> Outcome<()>,
    ) -> Outcome<()> {
        if unframed(style) {
            return spaced(style, self, body);
        }
        let [mt, mr, mb, ml] = style.margin;
        let [pt, _, pb, pl] = style.padding;
        let indent = self.indent;
        let available = (self.width() - ml - mr).max(0.0);
        let right = self.body.width - indent - ml - box_width(style, available, BlockWidth::Styled);
        let bottom = self.fragments.last().map_or(0.0_f64, |frame| frame.bottom) + pb;
        self.pending_gap += mt;
        self.fragments.push(Fragment {
            start: self.body.items.len(),
            x: indent + ml,
            y: self.body.height + self.pending_gap,
            right,
            bottom,
            style,
        });
        self.indent += ml + pl;
        self.pending_gap += pt;
        body(self)?;
        if let Some(fragment) = self.fragments.pop() {
            fragment.finish(&mut self.body);
        }
        self.indent = indent;
        self.pending_gap += mb;
        Ok(())
    }

    #[cfg(feature = "typography")]
    fn emit_blank(&mut self) -> Outcome<()> {
        if self.emitted_count() >= MAX_PAGES {
            return Err(Failure::limit("Too many composed pages"));
        }
        match &mut self.sink {
            Sink::Collect(pages) => pages.push(Block::default()),
            Sink::Stream { count, emitter } => {
                let index = *count;
                *count = count.saturating_add(1);
                emitter.emit(index, Emitted::Blank)?;
            }
        }
        self.page_number = self.page_number.saturating_add(1);
        self.pending_gap = 0.0_f64;
        Ok(())
    }

    const fn emitted_count(&self) -> usize {
        match &self.sink {
            #[cfg(any(test, feature = "typography"))]
            Sink::Collect(pages) => pages.len(),
            Sink::Stream { count, .. } => *count,
        }
    }

    fn flush_notes(&mut self) {
        if cfg!(not(feature = "typography")) || self.page_notes.is_empty() {
            return;
        }
        let mut y = self.capacity - self.notes_height + NOTE_SEPARATOR - NOTE_GAP;
        let rule = Block {
            width: (self.body.width * 0.28_f64).min(140.0_f64),
            height: 0.6_f64,
            items: Vec::new(),
        };
        let mut separator = rule;
        separator.item(Paint::Shape(
            Decoration {
                fill: NOTE_RULE,
                radius: 0.0_f64,
                stroke: NO_COLOR,
                thickness: 0.0_f64,
            },
            &[],
        ));
        self.body
            .add(separator, 0.0_f64, y - NOTE_SEPARATOR + NOTE_GAP + 4.0_f64);
        for id in mem::take(&mut self.page_notes) {
            let index = usize::try_from(id).unwrap_or(usize::MAX).saturating_sub(1);
            if let Some(note) = self.notes.get(index) {
                let height = note.height;
                self.body.add(cloned_items(note), 0.0_f64, y);
                y += height + NOTE_GAP;
            }
        }
        self.notes_height = 0.0_f64;
    }

    #[cfg(feature = "typography")]
    fn into_pages(self) -> Vec<Block<'doc>> {
        match self.sink {
            Sink::Collect(pages) => pages,
            Sink::Stream { .. } => Vec::new(),
        }
    }

    fn next(&mut self) -> Outcome<()> {
        let emitted = self.emitted_count();
        if emitted >= MAX_PAGES {
            return Err(Failure::limit("Too many composed pages"));
        }
        for fragment in self.fragments.iter().rev() {
            fragment.finish(&mut self.body);
        }
        self.flush_notes();
        let finished_origin = self.origin;
        let switching = self.switch_frame && emitted == 0;
        if switching {
            self.capacity = self.rest_capacity;
            self.origin = self.rest_origin;
        }
        let width = if switching {
            self.rest_width
        } else {
            self.body.width
        };
        let next = Block {
            width,
            ..Block::default()
        };
        let finished = mem::replace(&mut self.body, next);
        match &mut self.sink {
            #[cfg(any(test, feature = "typography"))]
            Sink::Collect(pages) => pages.push(finished),
            Sink::Stream { count, emitter } => {
                let index = *count;
                *count = count.saturating_add(1);
                emitter.emit(index, Emitted::Body(finished, finished_origin))?;
            }
        }
        self.page_number = self.page_number.saturating_add(1);
        self.pending_gap = 0.0_f64;
        let mut right = 0.0_f64;
        for fragment in &mut self.fragments {
            if switching {
                let remaining = width - fragment.x;
                let available = (remaining - right - fragment.style.margin[1]).max(0.0);
                fragment.right =
                    remaining - box_width(fragment.style, available, BlockWidth::Styled);
                right = fragment.right + fragment.style.padding[1];
            }
            fragment.start = 0;
            fragment.y = self.pending_gap;
            self.pending_gap += fragment.style.padding[0];
        }
        if let Some(&limit) = self.limits.get(self.emitted_count()) {
            self.capacity = limit;
        } else if !self.limits.is_empty() {
            self.capacity = self.full;
        }
        Ok(())
    }

    fn notes_needed(&self, items: &[Item<'doc>], seen: &[u32]) -> (Vec<u32>, f64) {
        let mut ids = Vec::new();
        if cfg!(not(feature = "typography")) || self.notes.is_empty() {
            return (ids, 0.0_f64);
        }
        for item in items {
            collect_notes(item, &mut ids);
        }
        ids.retain(|id| !self.page_notes.contains(id) && !seen.contains(id));
        ids.dedup();
        let mut extra = 0.0_f64;
        for id in &ids {
            let index = usize::try_from(*id).unwrap_or(usize::MAX).saturating_sub(1);
            if let Some(note) = self.notes.get(index) {
                extra += note.height + NOTE_GAP;
            }
        }
        if !ids.is_empty() && self.page_notes.is_empty() && seen.is_empty() {
            extra += NOTE_SEPARATOR;
        }
        (ids, extra)
    }

    fn place(&mut self, kind: &str, block: Block<'doc>) -> Outcome<()> {
        let mut attempts = 0_u16;
        loop {
            let (_, extra) = self.notes_needed(&block.items, &[]);
            let needed = block.height + extra;
            if needed <= self.available() + 0.001_f64 {
                break;
            }
            let roomier = self
                .limits
                .get(self.emitted_count().saturating_add(1))
                .copied()
                .unwrap_or(self.full)
                > self.capacity + 0.001_f64;
            if (self.body.height > 0.0_f64 || roomier) && attempts < 2_000 {
                self.next()?;
                attempts = attempts.saturating_add(1);
                continue;
            }
            return Err(overflow(kind, needed, self.available()));
        }
        self.place_unchecked(block);
        Ok(())
    }

    fn place_unchecked(&mut self, block: Block<'doc>) {
        self.commit_notes(&block.items);
        let y = self.body.height + self.pending_gap;
        if let Some(sign) = self.marker.take() {
            let offset = marker_offset(&sign, &block);
            let x = self.indent - sign.width;
            self.body.add(sign, x, y + offset);
        }
        self.body.height = y + block.height;
        self.body.add(block, self.indent, y);
        self.pending_gap = 0.0_f64;
    }

    fn right(&self) -> f64 {
        self.fragments
            .last()
            .map_or(0.0, |frame| frame.right + frame.style.padding[1])
    }

    fn stream<'sink, 'layout, 'data, 'out>(
        width: f64,
        capacity: f64,
        page_number: usize,
        note_nodes: &'doc [Node<'doc>],
        notes: Rc<[Block<'doc>]>,
        emitter: &'sink mut PageEmitter<'layout, 'doc, 'data, 'out>,
    ) -> Flow<'sink, 'layout, 'doc, 'data, 'out> {
        Flow {
            body: Block {
                width,
                ..Block::default()
            },
            capacity,
            fragments: Vec::new(),
            full: capacity,
            indent: 0.0,
            limits: Vec::new(),
            marker: None,
            note_nodes,
            notes,
            notes_height: 0.0,
            origin: [0.0_f64, 0.0_f64],
            page_notes: Vec::new(),
            page_number,
            pending_gap: 0.0,
            rest_capacity: 0.0,
            rest_origin: [0.0_f64, 0.0_f64],
            rest_width: 0.0,
            sink: Sink::Stream { count: 0, emitter },
            #[cfg(feature = "typography")]
            suppress_next_indent: false,
            switch_frame: false,
            variable_width: false,
        }
    }

    fn text(&mut self, block: Block<'doc>, control: LineControl) -> Outcome<()> {
        if block.height <= self.available() {
            return self.place("Text", block);
        }
        let mut items = block.items.as_slice();
        let first = items.first().map_or(0.0_f64, |item| item.area.y);
        let last = items
            .last()
            .map_or(0.0_f64, |item| item.area.y + item.area.height);
        let bottom = (block.height - last).max(0.0);
        let mut top = first;
        while let Some(head) = items.first() {
            let available = self.available() - top;
            let end = head.area.y;
            let mut seen = Vec::new();
            let mut extra = 0.0_f64;
            let fit = items
                .iter()
                .take_while(|item| {
                    let tail = if (item.area.y + item.area.height - last).abs() < 0.001_f64 {
                        bottom
                    } else {
                        0.0_f64
                    };
                    let (ids, more) = self.notes_needed(from_ref(*item), &seen);
                    extra += more;
                    seen.extend(ids);
                    item.area.y + item.area.height - end + tail + extra <= available + 0.001_f64
                })
                .count();
            let occupancy = if self.body.height > 0.0_f64 {
                PageOccupancy::Occupied
            } else {
                PageOccupancy::Empty
            };
            let adjusted = split_count(items.len(), fit, control, occupancy);
            if adjusted == 0 {
                if self.body.height <= 0.0_f64 {
                    return Err(overflow("Text", head.area.height + top, self.available()));
                }
                self.next()?;
                continue;
            }
            let (part, rest) = items
                .split_at_checked(adjusted)
                .ok_or_else(|| Failure::request("Invalid line split"))?;
            let line_end = part
                .last()
                .map_or(end, |item| item.area.y + item.area.height);
            let height = line_end - end + top + if rest.is_empty() { bottom } else { 0.0_f64 };
            let mut fragment = Block {
                width: block.width,
                height,
                items: part.to_vec(),
            };
            for item in &mut fragment.items {
                item.area.y += top - end;
            }
            self.place("Text", fragment)?;
            items = rest;
            top = 0.0_f64;
            if !items.is_empty() {
                self.next()?;
            }
        }
        Ok(())
    }

    #[cfg(any(test, feature = "typography"))]
    fn unframed(width: f64, capacity: f64) -> Self {
        Self {
            body: Block {
                width,
                ..Block::default()
            },
            capacity,
            fragments: Vec::new(),
            full: capacity,
            indent: 0.0,
            limits: Vec::new(),
            marker: None,
            note_nodes: &[],
            notes: Rc::from(Vec::new()),
            notes_height: 0.0,
            origin: [0.0_f64, 0.0_f64],
            page_notes: Vec::new(),
            page_number: 1,
            pending_gap: 0.0,
            rest_capacity: 0.0,
            rest_origin: [0.0_f64, 0.0_f64],
            rest_width: 0.0,
            sink: Sink::Collect(Vec::new()),
            #[cfg(feature = "typography")]
            suppress_next_indent: false,
            switch_frame: false,
            variable_width: false,
        }
    }

    fn width(&self) -> f64 {
        (self.body.width - self.indent - self.right()).max(0.0)
    }
}

fn item_baseline(item: &Item<'_>) -> Option<f64> {
    match &item.paint {
        Paint::Text(line) => Some(item.area.y + line.baseline()),
        Paint::Group(_, children) | Paint::Clip(_, _, children) => children
            .iter()
            .find_map(item_baseline)
            .map(|offset| item.area.y + offset),
        Paint::Anchor(..)
        | Paint::Dither(_)
        | Paint::Drawing(_)
        | Paint::Field(_)
        | Paint::Image(..)
        | Paint::Link(_)
        | Paint::Mark(_)
        | Paint::Photo(..)
        | Paint::Shape(..) => None,
    }
}

fn collect_notes(item: &Item<'_>, ids: &mut Vec<u32>) {
    match &item.paint {
        Paint::Text(line) => {
            for letter in &line.letters {
                if letter.style.note != 0 && !ids.contains(&letter.style.note) {
                    ids.push(letter.style.note);
                }
            }
        }
        Paint::Group(_, children) | Paint::Clip(_, _, children) => {
            for child in children {
                collect_notes(child, ids);
            }
        }
        Paint::Anchor(..)
        | Paint::Dither(_)
        | Paint::Drawing(_)
        | Paint::Field(_)
        | Paint::Image(..)
        | Paint::Link(_)
        | Paint::Mark(_)
        | Paint::Photo(..)
        | Paint::Shape(..) => {}
    }
}

#[cfg(feature = "typography")]
fn column_width(columns: &Columns<'_>, width: f64) -> f64 {
    let count = f64::from(u32::try_from(columns.count).unwrap_or(1));
    ((width - columns.gap * (count - 1.0_f64)) / count).max(1.0_f64)
}

fn assemble_page<'doc>(
    body: Block<'doc>,
    origin: [f64; 2],
    frame: &Frame<'doc>,
    size: [f64; 2],
) -> Page<'doc> {
    let mut page = Block::default();
    if !frame.background.items.is_empty() {
        page.add(cloned_items(&frame.background), 0.0, 0.0);
    }
    #[cfg(feature = "art")]
    let guard = frame.guard.map(|[edge, coverage]| Guard {
        backdrop: page.items.len(),
        body: [
            frame.left,
            frame.top + frame.header.height,
            frame.left + frame.width,
            size[1] - frame.bottom - frame.footer.height,
        ],
        coverage,
        edge,
    });
    page.add(cloned_items(&frame.header), frame.left, frame.top);
    page.add(body, origin[0], origin[1]);
    page.add(
        cloned_items(&frame.footer),
        frame.left,
        size[1] - frame.bottom - frame.footer.height,
    );
    Page {
        #[cfg(feature = "art")]
        guard,
        items: page.items,
        size,
    }
}

fn art_block(art: &Art, width: f64, fixed: f64) -> Block<'_> {
    let natural = width * 0.25_f64;
    let art_height = if fixed > 0.0_f64 { fixed } else { natural };
    Block::painted(width, art_height, Paint::Dither(art))
}

fn field_block<'doc>(field: &'doc Field<'doc>, width: f64, fixed: f64) -> Block<'doc> {
    let natural = field.size * 1.9_f64;
    let field_height = if fixed > 0.0_f64 { fixed } else { natural };
    Block::painted(width, field_height, Paint::Field(field))
}

fn cloned_items<'doc>(block: &Block<'doc>) -> Block<'doc> {
    Block {
        items: block.items.clone(),
        ..*block
    }
}

fn fitting(flow: &Flow<'_, '_, '_, '_, '_>, block: &Block<'_>, control: LineControl) -> usize {
    let items = block.items.as_slice();
    let Some(head) = items.first() else {
        return 0;
    };
    let first = head.area.y;
    let last = items
        .last()
        .map_or(0.0_f64, |item| item.area.y + item.area.height);
    let bottom = (block.height - last).max(0.0);
    let available = flow.available() - first;
    let end = head.area.y;
    let fit = items
        .iter()
        .take_while(|item| {
            let tail = if (item.area.y + item.area.height - last).abs() < 0.001_f64 {
                bottom
            } else {
                0.0_f64
            };
            item.area.y + item.area.height - end + tail <= available + 0.001_f64
        })
        .count();
    let occupancy = if flow.body.height > 0.0_f64 {
        PageOccupancy::Occupied
    } else {
        PageOccupancy::Empty
    };
    split_count(items.len(), fit, control, occupancy)
}

#[cfg(feature = "typography")]
const fn blank_page(size: [f64; 2]) -> Page<'static> {
    Page {
        #[cfg(feature = "art")]
        guard: None,
        items: Vec::new(),
        size,
    }
}

#[cfg(feature = "typography")]
const fn parity_needs_blank(target: PageBreak, page_number: usize) -> bool {
    match target {
        PageBreak::Any => false,
        PageBreak::Odd => (page_number & 1) == 0,
        PageBreak::Even => (page_number & 1) == 1,
    }
}

const fn line_control(style: &Style) -> LineControl {
    #[cfg(feature = "typography")]
    {
        let fallback = if style.widow() { 2 } else { 1 };
        LineControl {
            orphans: if style.orphans > 0 {
                style.orphans
            } else {
                fallback
            },
            widows: if style.widows > 0 {
                style.widows
            } else {
                fallback
            },
        }
    }
    #[cfg(not(feature = "typography"))]
    {
        let fallback = if style.widow() { 2 } else { 1 };
        LineControl {
            orphans: fallback,
            widows: fallback,
        }
    }
}

fn split_count(total: usize, fit: usize, control: LineControl, occupancy: PageOccupancy) -> usize {
    if fit >= total {
        return total;
    }
    let orphans = usize::from(control.orphans.max(1));
    let widows = usize::from(control.widows.max(1));
    if total < orphans.saturating_add(widows) {
        return match occupancy {
            PageOccupancy::Occupied => 0,
            PageOccupancy::Empty => fit,
        };
    }
    let max_before = total.saturating_sub(widows);
    let adjusted = fit.min(max_before);
    if adjusted < orphans {
        match occupancy {
            PageOccupancy::Occupied => 0,
            PageOccupancy::Empty => fit,
        }
    } else {
        adjusted
    }
}

#[cfg(feature = "typography")]
fn update_marks<'doc>(items: &[Item<'doc>], marks: &mut [&'doc str; 7]) -> bool {
    let mut opener = false;
    for item in items {
        match &item.paint {
            Paint::Mark(mark) => {
                if mark.level == 1 {
                    opener = true;
                }
                let slot = usize::from(mark.level);
                if let Some(target) = marks.get_mut(slot) {
                    *target = if mark.title.is_empty() {
                        mark.id
                    } else {
                        mark.title
                    };
                }
                for deeper in marks.iter_mut().skip(slot.saturating_add(1)) {
                    *deeper = "";
                }
            }
            Paint::Group(_, children) | Paint::Clip(_, _, children) => {
                opener |= update_marks(children, marks);
            }
            Paint::Anchor(..)
            | Paint::Dither(_)
            | Paint::Drawing(_)
            | Paint::Field(_)
            | Paint::Image(..)
            | Paint::Link(_)
            | Paint::Photo(_)
            | Paint::Shape(..)
            | Paint::Text(_) => {}
        }
    }
    opener
}

fn frames_differ(first: &Frame<'_>, rest: &Frame<'_>) -> bool {
    (first.width - rest.width).abs() > 0.001_f64
        || (first.capacity - rest.capacity).abs() > 0.001_f64
        || (first.left - rest.left).abs() > 0.001_f64
        || (first.top + first.header.height - rest.top - rest.header.height).abs() > 0.001_f64
}

fn letters_of(items: &[Item<'_>]) -> Vec<Letter> {
    rejoin(items.iter().filter_map(|item| match &item.paint {
        Paint::Text(line) => Some(line.as_ref()),
        Paint::Anchor(..)
        | Paint::Clip(..)
        | Paint::Dither(_)
        | Paint::Drawing(_)
        | Paint::Field(_)
        | Paint::Group(..)
        | Paint::Image(..)
        | Paint::Link(_)
        | Paint::Mark(_)
        | Paint::Photo(..)
        | Paint::Shape(..) => None,
    }))
}

fn place_text_prefix<'doc>(
    flow: &mut Flow<'_, '_, 'doc, '_, '_>,
    block: Block<'doc>,
    count: usize,
) -> Outcome<Vec<Item<'doc>>> {
    let mut items = block.items;
    let first = items.first().map_or(0.0_f64, |item| item.area.y);
    let last = items
        .last()
        .map_or(0.0_f64, |item| item.area.y + item.area.height);
    let bottom = (block.height - last).max(0.0);
    let end = items.first().map_or(0.0_f64, |item| item.area.y);
    let rest = items.split_off(count.min(items.len()));
    let line_end = items
        .last()
        .map_or(end, |item| item.area.y + item.area.height);
    let height = line_end - end + first + if rest.is_empty() { bottom } else { 0.0_f64 };
    for item in &mut items {
        item.area.y += first - end;
    }
    flow.place(
        "Text",
        Block {
            height,
            items,
            width: block.width,
        },
    )?;
    Ok(rest)
}

fn marker_offset(sign: &Block<'_>, content: &Block<'_>) -> f64 {
    let (Some(inner), Some(outer)) = (
        content.items.iter().find_map(item_baseline),
        sign.items.iter().find_map(item_baseline),
    ) else {
        return 0.0;
    };
    (inner - outer)
        .max(0.0_f64)
        .min(content.height.max(0.0_f64))
}

fn paint_box(target: &mut Block<'_>, style: &Style) {
    if !style.sided() {
        if style.background != NO_COLOR || style.border != NO_COLOR {
            target.item(Paint::Shape(decoration(style), &[]));
        }
        return;
    }
    if style.background != NO_COLOR {
        target.item(Paint::Shape(
            Decoration {
                fill: style.background,
                radius: style.radius,
                stroke: NO_COLOR,
                thickness: 0.0,
            },
            &[],
        ));
    }
    if style.border == NO_COLOR {
        return;
    }
    let [top, right, bottom, left] = style.sides;
    let Block { width, height, .. } = *target;
    for (left_edge, top_edge, span, depth) in [
        (0.0_f64, 0.0_f64, width, top),
        (width - right, 0.0_f64, right, height),
        (0.0_f64, height - bottom, width, bottom),
        (0.0_f64, 0.0_f64, left, height),
    ] {
        if span > 0.0_f64 && depth > 0.0_f64 {
            target.items.push(Item {
                area: Area {
                    x: left_edge,
                    y: top_edge,
                    width: span,
                    height: depth,
                },
                opacity: 1.0,
                paint: Paint::Shape(
                    Decoration {
                        fill: style.border,
                        radius: 0.0,
                        stroke: NO_COLOR,
                        thickness: 0.0,
                    },
                    &[],
                ),
            });
        }
    }
}

fn splits(block: &Block<'_>) -> bool {
    block.items.len() > 1
        && block.items.iter().all(|item| match &item.paint {
            Paint::Text(_) => true,
            #[cfg(feature = "typography")]
            Paint::Group(angle, children) => {
                angle.to_bits() == 0
                    && !children.is_empty()
                    && children
                        .iter()
                        .all(|child| matches!(child.paint, Paint::Text(_)))
            }
            _ => false,
        })
}

fn flex_size(style: &Style, basis: f64, delta: f64, total: f64) -> f64 {
    if total <= 0.0_f64 {
        return basis;
    }
    (basis + delta * flex_weight(style, basis, delta) / total).max(0.0)
}

fn flex_weight(style: &Style, basis: f64, delta: f64) -> f64 {
    if delta >= 0.0 {
        style.grow
    } else {
        style.shrink * basis
    }
}

fn overflow(kind: &str, measured: f64, available: f64) -> Failure {
    Failure::request(format!(
        "Non-splittable {kind} block exceeds page body (measured {}pt > available {}pt)",
        fixed(measured, 1),
        fixed(available, 1),
    ))
}

const fn node_kind(node: &Node<'_>) -> &'static str {
    match node.kind {
        Kind::Anchor(_, Anchor::SignatureField(_)) => "SignatureField",
        Kind::Anchor(..) => "Anchor",
        Kind::Break(_) => "PageBreak",
        Kind::Clip(..) => "Clip",
        #[cfg(feature = "typography")]
        Kind::Columns(_) => "Columns",
        Kind::Dither(_) => "Dither",
        Kind::Drawing(_) => "Drawing",
        Kind::Field(_) => "Field",
        Kind::Graphic(_) => "Graphic",
        Kind::Image(..) => "Image",
        Kind::Layer(_) => "Layer",
        Kind::Link(..) => "Link",
        Kind::List(..) => "List",
        Kind::Mark(_) => "Mark",
        Kind::Photo(_) => "Photo",
        #[cfg(feature = "typography")]
        Kind::SceneBreak(_) => "SceneBreak",
        Kind::Shape(_) => "Shape",
        Kind::Table(..) => "Table",
        Kind::Text(_) => "Text",
        Kind::View(_) => "View",
    }
}

fn box_width(style: &Style, available: f64, mode: BlockWidth) -> f64 {
    let outer = match mode {
        BlockWidth::Fill => available,
        BlockWidth::Styled => length(style.width, available, available),
    };
    constrained(outer, style.min_width, style.max_width, available)
}

fn inner_width(style: &Style, width: f64) -> f64 {
    let available = (width - style.margin[1] - style.margin[3]).max(0.0);
    (box_width(style, available, BlockWidth::Styled) - style.padding[1] - style.padding[3]).max(0.0)
}

fn flowing_column(style: &Style) -> bool {
    !style.keep() && style.column() && natural_height(style)
}

fn plain_list(style: &Style) -> bool {
    !style.keep() && unframed(style)
}

fn natural_height(style: &Style) -> bool {
    style.rotate.abs() < f64::EPSILON
        && style.justify == 0
        && style.align == 0
        && [style.height, style.min_height, style.max_height]
            .into_iter()
            .all(|value| value.abs() < f64::EPSILON)
}

fn unframed(style: &Style) -> bool {
    natural_height(style)
        && !style.sided()
        && style.background == NO_COLOR
        && style.border == NO_COLOR
        && [
            style.width,
            style.min_width,
            style.max_width,
            style.margin[1],
            style.margin[3],
        ]
        .into_iter()
        .chain(style.padding)
        .all(|value| value.abs() < f64::EPSILON)
        && (style.opacity - 1.0).abs() < f64::EPSILON
}

fn spaced<'sink, 'layout, 'doc, 'data, 'out>(
    style: &Style,
    flow: &mut Flow<'sink, 'layout, 'doc, 'data, 'out>,
    body: impl FnOnce(&mut Flow<'sink, 'layout, 'doc, 'data, 'out>) -> Outcome<()>,
) -> Outcome<()> {
    let [top, _, bottom, _] = style.margin;
    flow.pending_gap += top;
    body(flow)?;
    flow.pending_gap += bottom;
    Ok(())
}

fn length(value: f64, available: f64, fallback: f64) -> f64 {
    if value > 0.0 {
        value
    } else if value < 0.0 {
        available * value.abs() / 100.0
    } else {
        fallback
    }
}

fn constrained(value: f64, min: f64, max: f64, available: f64) -> f64 {
    value
        .min(length(max, available, 14400.0))
        .max(length(min, available, 0.0))
}

fn distribute(mode: u8, free: f64, count: usize, gap: f64) -> (f64, f64) {
    let total = f64::from(u32::try_from(count).unwrap_or(u32::MAX));
    match mode {
        1 => (free * 0.5, gap),
        2 => (free, gap),
        3 if count > 1 => (0.0, gap + free / (total - 1.0)),
        4 if count > 0 => (free / (total * 2.0), gap + free / total),
        _ => (0.0, gap),
    }
}

fn cross(mode: u8, free: f64) -> f64 {
    match mode {
        2 => free * 0.5,
        3 => free,
        _ => 0.0,
    }
}

const fn decoration(style: &Style) -> Decoration {
    Decoration {
        fill: style.background,
        stroke: style.border,
        thickness: style.border_width,
        radius: style.radius,
    }
}

fn line_key(runs: &[Run<'_>], style: &Style, width: f64) -> LineKey {
    let Style {
        align,
        background,
        basis,
        border,
        border_width,
        #[cfg(feature = "typography")]
        drop_cap,
        fit,
        flags,
        gap,
        grow,
        #[cfg(feature = "typography")]
        hanging_punctuation,
        height,
        hyphens,
        indent,
        justify,
        line_height,
        margin,
        max_height,
        max_width,
        min_height,
        min_width,
        opacity,
        #[cfg(feature = "typography")]
        orphans,
        padding,
        radius,
        rotate,
        shrink,
        sides,
        text_align,
        #[cfg(feature = "typography")]
        widows,
        width: requested,
        wrap,
    } = style;
    #[expect(
        clippy::no_effect_underscore_binding,
        reason = "every Style field is named so a new one fails until the line cache considers it"
    )]
    let _flow = (
        align,
        background,
        basis,
        border,
        border_width,
        #[cfg(feature = "typography")]
        drop_cap,
        flags,
        gap,
        grow,
        height,
        justify,
        margin,
        max_height,
        max_width,
        min_height,
        min_width,
        opacity,
        #[cfg(feature = "typography")]
        orphans,
        padding,
        radius,
        rotate,
        shrink,
        sides,
        #[cfg(feature = "typography")]
        widows,
        requested,
    );
    LineKey {
        fit: if style.fit_single_line() {
            fit.to_bits()
        } else {
            0
        },
        #[cfg(feature = "typography")]
        hanging_punctuation: *hanging_punctuation,
        hyphens: *hyphens,
        indent: indent.to_bits(),
        line_height: line_height.to_bits(),
        runs: runs
            .iter()
            .map(|run| RunKey {
                kind: run.kind,
                style: run.style,
                text: String::from(run.text),
            })
            .collect(),
        text_align: *text_align,
        width: width.to_bits(),
        wrap: *wrap,
    }
}

#[cfg(test)]
mod tests {
    #![allow(
        clippy::default_numeric_fallback,
        reason = "layout fixture coordinates stay next to the assertion they describe"
    )]

    use super::*;
    use crate::spec::First;
    use core::iter::repeat_with;
    use signature_kit_font::sfnt::Face;

    #[test]
    fn distributes_gaps_and_starts_a_new_page_for_a_whole_block() {
        let (offset, gap) = distribute(3, 20.0, 3, 5.0);
        assert!((offset - 0.0).abs() < f64::EPSILON);
        assert!((gap - 15.0).abs() < f64::EPSILON);
        let mut flow = Flow::unframed(0.0, 44.0);
        let first = flow.place(
            "Text",
            Block {
                height: 30.0,
                ..Block::default()
            },
        );
        let second = flow.place(
            "Text",
            Block {
                height: 20.0,
                ..Block::default()
            },
        );
        assert!(first.is_ok() && second.is_ok());
        assert_eq!(flow.emitted_count(), 1);
        assert!((flow.body.height - 20.0).abs() < f64::EPSILON);
    }

    fn style() -> Style {
        Style {
            align: 0,
            background: NO_COLOR,
            basis: 0.0,
            border: NO_COLOR,
            border_width: 0.0,
            #[cfg(feature = "typography")]
            drop_cap: DropCap::default(),
            fit: 0.8,
            flags: 1,
            gap: 0.0,
            grow: 0.0,
            #[cfg(feature = "typography")]
            hanging_punctuation: false,
            height: 0.0,
            hyphens: Hyphens::Manual,
            indent: 0.0,
            justify: 0,
            line_height: 1.24,
            margin: [0.0; 4],
            max_height: 0.0,
            max_width: 0.0,
            min_height: 0.0,
            min_width: 0.0,
            opacity: 1.0,
            #[cfg(feature = "typography")]
            orphans: 0,
            padding: [0.0; 4],
            radius: 0.0,
            rotate: 0.0,
            shrink: 1.0,
            sides: [0.0; 4],
            text_align: 0,
            #[cfg(feature = "typography")]
            widows: 0,
            width: 0.0,
            wrap: Wrap::Greedy,
        }
    }

    fn band(height: f64, color: u32) -> Node<'static> {
        Node {
            kind: Kind::View(Vec::new()),
            style: Style {
                background: color,
                height,
                ..style()
            },
        }
    }

    fn section(body: Node<'static>) -> Section<'static> {
        Section {
            background: None,
            body,
            #[cfg(feature = "typography")]
            book: None,
            first: None,
            footer: band(0.0, NO_COLOR),
            #[cfg(feature = "art")]
            guard: None,
            header: band(0.0, NO_COLOR),
            margins: [10.0, 10.0, 10.0, 10.0],
            size: [200.0, 300.0],
        }
    }

    fn shapes(page: &Page<'_>) -> Vec<(f64, f64, f64, f64, u32)> {
        page.items
            .iter()
            .filter_map(|item| match &item.paint {
                Paint::Shape(fill, _) => Some((
                    item.area.x,
                    item.area.y,
                    item.area.width,
                    item.area.height,
                    fill.fill,
                )),
                Paint::Group(_, children) => children.iter().find_map(|child| match &child.paint {
                    Paint::Shape(fill, _) => Some((
                        item.area.x + child.area.x,
                        item.area.y + child.area.y,
                        child.area.width,
                        child.area.height,
                        fill.fill,
                    )),
                    Paint::Anchor(..)
                    | Paint::Clip(..)
                    | Paint::Dither(_)
                    | Paint::Drawing(_)
                    | Paint::Field(_)
                    | Paint::Mark(_)
                    | Paint::Group(..)
                    | Paint::Image(..)
                    | Paint::Link(_)
                    | Paint::Photo(..)
                    | Paint::Text(_) => None,
                }),
                Paint::Anchor(..)
                | Paint::Clip(..)
                | Paint::Dither(_)
                | Paint::Drawing(_)
                | Paint::Field(_)
                | Paint::Image(..)
                | Paint::Link(_)
                | Paint::Mark(_)
                | Paint::Photo(..)
                | Paint::Text(_) => None,
            })
            .collect()
    }

    #[test]
    fn background_uses_the_paper_box_and_the_body_stays_in_the_margins() {
        let mut document = section(band(12.0, 0x0044_5566));
        document.background = Some(band(30.0, 0x0011_2233));
        let pages = Layout {
            fonts: &[],
            hyphenator: Hyphenator::new(),
            images: &[],
            lines: RefCell::default(),
            #[cfg(feature = "typography")]
            marks: Cell::new([""; 7]),
            notes: &[],
            photos: &[],
        }
        .section(&document)
        .expect("layout");
        let painted = shapes(&pages[0]);
        assert!(painted.iter().any(|shape| {
            shape.4 == 0x0011_2233
                && shape.0.abs() < 0.01
                && shape.1.abs() < 0.01
                && (shape.2 - 200.0).abs() < 0.01
                && (shape.3 - 30.0).abs() < 0.01
        }));
        assert!(painted.iter().any(|shape| {
            shape.4 == 0x0044_5566
                && (shape.0 - 10.0).abs() < 0.01
                && (shape.2 - 180.0).abs() < 0.01
        }));
    }

    #[test]
    fn first_page_header_is_taller_and_later_pages_use_the_continuation() {
        let mut document = section(Node {
            kind: Kind::View(vec![band(90.0, 1), band(90.0, 1), band(90.0, 1)]),
            style: style(),
        });
        document.header = band(16.0, 0x0000_aa00);
        document.first = Some(First {
            background: None,
            footer: None,
            header: Some(band(80.0, 0x00aa_0000)),
            margins: None,
        });
        let pages = Layout {
            fonts: &[],
            hyphenator: Hyphenator::new(),
            images: &[],
            lines: RefCell::default(),
            #[cfg(feature = "typography")]
            marks: Cell::new([""; 7]),
            notes: &[],
            photos: &[],
        }
        .section(&document)
        .expect("layout");
        assert_eq!(pages.len(), 2);
        let opening = shapes(&pages[0]);
        let next = shapes(&pages[1]);
        let opening_header = opening
            .iter()
            .find(|shape| shape.4 == 0x00aa_0000)
            .expect("header");
        let next_header = next
            .iter()
            .find(|shape| shape.4 == 0x0000_aa00)
            .expect("header");
        assert!((opening_header.3 - 80.0).abs() < 0.01);
        assert!((next_header.3 - 16.0).abs() < 0.01);
        let opening_body = opening.iter().find(|shape| shape.4 == 1).expect("body");
        let next_body = next.iter().find(|shape| shape.4 == 1).expect("body");
        assert!(opening_body.1 > next_body.1 + 40.0);
    }

    #[test]
    fn rotation_wraps_paint_and_leaves_the_flow_box_in_place() {
        let mut turned = style();
        turned.width = 40.0;
        turned.height = 20.0;
        turned.background = 0xabc;
        turned.rotate = 35.0;
        let mut plain = style();
        plain.width = 40.0;
        plain.height = 20.0;
        plain.background = 0xabc;
        let layout = Layout {
            fonts: &[],
            hyphenator: Hyphenator::new(),
            images: &[],
            lines: RefCell::default(),
            #[cfg(feature = "typography")]
            marks: Cell::new([""; 7]),
            notes: &[],
            photos: &[],
        };
        let turned_section = section(Node {
            kind: Kind::View(Vec::new()),
            style: turned,
        });
        let plain_section = section(Node {
            kind: Kind::View(Vec::new()),
            style: plain,
        });
        let turned_pages = layout.section(&turned_section);
        let plain_pages = layout.section(&plain_section);
        let turned_page = &turned_pages.expect("layout")[0];
        let plain_page = &plain_pages.expect("layout")[0];
        let group = turned_page
            .items
            .iter()
            .find_map(|item| match &item.paint {
                Paint::Group(degrees, children) => Some((item.area, *degrees, children)),
                Paint::Anchor(..)
                | Paint::Clip(..)
                | Paint::Dither(_)
                | Paint::Drawing(_)
                | Paint::Field(_)
                | Paint::Mark(_)
                | Paint::Image(..)
                | Paint::Link(_)
                | Paint::Photo(..)
                | Paint::Shape(..)
                | Paint::Text(_) => None,
            })
            .expect("group");
        let plain_shape = plain_page
            .items
            .iter()
            .find(|item| matches!(item.paint, Paint::Shape(..)))
            .expect("shape");
        assert!((group.0.x - plain_shape.area.x).abs() < 0.01);
        assert!((group.0.y - plain_shape.area.y).abs() < 0.01);
        assert!((group.0.width - plain_shape.area.width).abs() < 0.01);
        assert!((group.1 - 35.0).abs() < 0.01);
        assert!(group.2.iter().all(|child| child.area.x.abs() < 0.01));
    }

    fn plex() -> Face<'static> {
        Face::parse(include_bytes!(
            "../../../packages/engine/assets/fonts/IBMPlexSans-Regular.ttf"
        ))
        .expect("Plex Sans")
    }

    fn words(text: &'static str, style: Style) -> Node<'static> {
        Node {
            kind: Kind::Text(vec![Run {
                kind: 0,
                reference: 0,
                style: TextStyle {
                    color: 0,
                    face: 0,
                    link: 0,
                    size: 10.0,
                    tracking: 0.0,
                    ..TextStyle::default()
                },
                text,
            }]),
            style,
        }
    }

    fn lines_of(page: &Page<'_>) -> Vec<(f64, f64)> {
        page.items
            .iter()
            .filter(|item| matches!(item.paint, Paint::Text(_)))
            .map(|item| (item.area.x, item.area.y))
            .collect()
    }

    #[test]
    fn text_indent_moves_only_the_first_line() {
        let face = plex();
        let metrics = [FontMetrics::new(&face)];
        let layout = Layout {
            fonts: &metrics,
            hyphenator: Hyphenator::new(),
            images: &[],
            lines: RefCell::default(),
            #[cfg(feature = "typography")]
            marks: Cell::new([""; 7]),
            notes: &[],
            photos: &[],
        };
        let mut indented = style();
        indented.indent = 24.0;
        let document = section(words(
            "Declaramos para os devidos fins que a empresa atende a todos os requisitos do edital.",
            indented,
        ));
        let pages = layout.section(&document).expect("layout");
        let lines = lines_of(&pages[0]);
        assert!(lines.len() > 1);
        assert!((lines[0].0 - 34.0).abs() < 0.01, "{lines:?}");
        assert!((lines[1].0 - 10.0).abs() < 0.01, "{lines:?}");
    }

    #[test]
    fn decorated_columns_repeat_paint_and_padding_around_every_fragment() {
        let face = plex();
        let metrics = [FontMetrics::new(&face)];
        let layout = Layout {
            fonts: &metrics,
            hyphenator: Hyphenator::new(),
            images: &[],
            lines: RefCell::default(),
            #[cfg(feature = "typography")]
            marks: Cell::new([""; 7]),
            notes: &[],
            photos: &[],
        };
        let documents = [100, 80].map(|count| {
            let mut frame = Style {
                padding: [8.0, 10.0, 8.0, 10.0],
                ..style()
            };
            if count == 100 {
                frame.background = 1;
                frame.radius = 3.0;
            } else {
                frame.border = 2;
                frame.sides[3] = 2.0;
            }
            let document = section(Node {
                kind: Kind::View(repeat_with(|| words("line", style())).take(count).collect()),
                style: frame,
            });
            (count, document)
        });
        for (total, document) in &documents {
            let count = *total;
            let pages = layout.section(document).expect("split column");
            assert!(pages.len() > 1);
            assert_eq!(
                pages.iter().map(|page| lines_of(page).len()).sum::<usize>(),
                count
            );
            for page in &pages {
                let painted = shapes(page);
                let lines = lines_of(page);
                assert_eq!(painted.len(), 1);
                assert_eq!(painted[0].2, if count == 100 { 180.0 } else { 2.0 });
                assert_eq!(lines[0], (20.0, 18.0));
                assert!(painted[0].3 <= 280.001);
                assert!(matches!(page.items[0].paint, Paint::Shape(..)));
                let last = page.items.last().expect("content").area;
                assert!((last.y + last.height + 8.0 - painted[0].1 - painted[0].3).abs() < 0.001);
            }
        }
        let table = section(Node {
            kind: Kind::Table(1, vec![band(25.0, 2), band(200.0, 3), band(200.0, 4)]),
            style: Style {
                border: 1,
                border_width: 0.75,
                radius: 4.0,
                width: -80.0,
                ..style()
            },
        });
        let pages = layout.section(&table).expect("split table");
        assert_eq!(pages.len(), 2);
        for page in pages {
            let Paint::Shape(edge, _) = page.items[0].paint else {
                panic!("missing table border")
            };
            assert_eq!((edge.stroke, edge.radius, edge.thickness), (1, 4.0, 0.75));
            assert_eq!(page.items[0].area.height, 225.0);
            assert_eq!(page.items[0].area.width, 144.0);
            assert_eq!(shapes(&page)[1].4, 2);
        }
        let oversized = section(band(920.0, 1));
        let failure = layout.section(&oversized).expect_err("oversized block");
        assert!(failure.reason.contains("View"));
        assert!(failure.reason.contains("920.0pt"));
        assert!(failure.reason.contains("280.0pt"));
    }

    #[test]
    fn per_side_borders_paint_only_the_requested_edges() {
        let mut ruled = style();
        ruled.height = 20.0;
        ruled.border = 0x0012_3456;
        ruled.sides = [0.0, 0.0, 2.0, 3.0];
        let document = section(Node {
            kind: Kind::View(Vec::new()),
            style: ruled,
        });
        let pages = Layout {
            fonts: &[],
            hyphenator: Hyphenator::new(),
            images: &[],
            lines: RefCell::default(),
            #[cfg(feature = "typography")]
            marks: Cell::new([""; 7]),
            notes: &[],
            photos: &[],
        }
        .section(&document)
        .expect("layout");
        let painted = shapes(&pages[0]);
        assert_eq!(painted.len(), 2, "{painted:?}");
        assert!(painted.iter().any(|shape| (shape.1 - 28.0).abs() < 0.01
            && (shape.2 - 180.0).abs() < 0.01
            && (shape.3 - 2.0).abs() < 0.01));
        assert!(
            painted
                .iter()
                .any(|shape| (shape.2 - 3.0).abs() < 0.01 && (shape.3 - 20.0).abs() < 0.01)
        );
    }

    #[test]
    fn list_markers_follow_their_item_across_pages() {
        let face = plex();
        let metrics = [FontMetrics::new(&face)];
        let layout = Layout {
            fonts: &metrics,
            hyphenator: Hyphenator::new(),
            images: &[],
            lines: RefCell::default(),
            #[cfg(feature = "typography")]
            marks: Cell::new([""; 7]),
            notes: &[],
            photos: &[],
        };
        let items = repeat_with(|| {
            (
                words("1.", style()),
                words(
                    "Item da lista com texto suficiente para ocupar duas linhas no corpo.",
                    style(),
                ),
            )
        })
        .take(14)
        .collect();
        let document = section(Node {
            kind: Kind::View(vec![Node {
                kind: Kind::List(18.0, items),
                style: Style {
                    gap: 4.0,
                    ..style()
                },
            }]),
            style: style(),
        });
        let pages = layout.section(&document).expect("layout");
        assert!(pages.len() > 1);
        for page in &pages {
            let lines = lines_of(page);
            let markers: Vec<_> = lines
                .iter()
                .filter(|line| (line.0 - 10.0).abs() < 0.01)
                .collect();
            let bodies: Vec<_> = lines
                .iter()
                .filter(|line| (line.0 - 28.0).abs() < 0.01)
                .collect();
            assert!(
                !markers.is_empty() && bodies.len() >= markers.len(),
                "{lines:?}"
            );
            for marker in markers {
                assert!(
                    bodies.iter().any(|body| (body.1 - marker.1).abs() < 0.01),
                    "{lines:?}"
                );
            }
        }
    }

    #[test]
    fn keep_with_next_moves_a_heading_to_the_next_page() {
        let heading = Style {
            flags: 1 | 128,
            height: 20.0,
            background: 7,
            ..style()
        };
        let body = Node {
            kind: Kind::View(vec![
                band(250.0, 1),
                Node {
                    kind: Kind::View(Vec::new()),
                    style: heading,
                },
                band(40.0, 2),
            ]),
            style: style(),
        };
        let document = section(body);
        let pages = Layout {
            fonts: &[],
            hyphenator: Hyphenator::new(),
            images: &[],
            lines: RefCell::default(),
            #[cfg(feature = "typography")]
            marks: Cell::new([""; 7]),
            notes: &[],
            photos: &[],
        }
        .section(&document)
        .expect("layout");
        assert_eq!(pages.len(), 2);
        assert!(shapes(&pages[1]).iter().any(|shape| shape.4 == 7));
        assert!(shapes(&pages[1]).iter().any(|shape| shape.4 == 2));
    }

    #[test]
    fn an_oversized_kept_block_breaks_honestly() {
        let kept = Node {
            kind: Kind::View(vec![band(200.0, 3), band(200.0, 4)]),
            style: Style {
                flags: 1 | 4,
                ..style()
            },
        };
        let document = section(Node {
            kind: Kind::View(vec![band(30.0, 2), kept]),
            style: style(),
        });
        let pages = Layout {
            fonts: &[],
            hyphenator: Hyphenator::new(),
            images: &[],
            lines: RefCell::default(),
            #[cfg(feature = "typography")]
            marks: Cell::new([""; 7]),
            notes: &[],
            photos: &[],
        }
        .section(&document)
        .expect("an oversized kept block still lays out");
        assert_eq!(pages.len(), 3);
        assert!(shapes(&pages[1]).iter().any(|shape| shape.4 == 3));
        assert!(shapes(&pages[2]).iter().any(|shape| shape.4 == 4));
    }

    #[test]
    fn vertical_margins_space_a_splitting_column() {
        let spaced = Node {
            kind: Kind::View(vec![band(200.0, 3), band(200.0, 4)]),
            style: Style {
                flags: 1,
                margin: [20.0, 0.0, 15.0, 0.0],
                ..style()
            },
        };
        let document = section(Node {
            kind: Kind::View(vec![band(30.0, 2), spaced, band(10.0, 5)]),
            style: style(),
        });
        let pages = Layout {
            fonts: &[],
            hyphenator: Hyphenator::new(),
            images: &[],
            lines: RefCell::default(),
            #[cfg(feature = "typography")]
            marks: Cell::new([""; 7]),
            notes: &[],
            photos: &[],
        }
        .section(&document)
        .expect("a margined column splits");
        assert_eq!(pages.len(), 2);
        let top = |page: &Page<'_>, color: u32| {
            shapes(page)
                .iter()
                .find(|shape| shape.4 == color)
                .map(|shape| shape.1)
        };
        assert_eq!(top(&pages[0], 3), Some(60.0));
        assert_eq!(top(&pages[1], 4), Some(10.0));
        assert_eq!(top(&pages[1], 5), Some(225.0));
    }
}
