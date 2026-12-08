use alloc::rc::Rc;
use core::{cell::RefCell, mem};
use signature_kit_pdf_core::failure::{Failure, Outcome};
use std::collections::HashMap;

use crate::dither::Art;
use crate::figure;
use crate::graphic::Graphic;
#[cfg(feature = "graphics")]
use crate::guard::Guard;
use crate::photo::Index as PhotoIndex;
use crate::spec::{Kind, Node, PathCommand, Run, Section, Style, TextStyle};
use crate::text::{FontMetrics, Letter, Line, lines as shape_lines, reflow};
use crate::vector::{Drawing, Segment};

pub(crate) const NO_COLOR: u32 = u32::MAX;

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

#[derive(Clone, Copy)]
enum Widows {
    Allow,
    Avoid,
}

#[derive(Clone, Debug)]
pub(crate) enum Paint<'doc> {
    Anchor(&'doc str, bool),
    Clip(&'doc [Segment], f64, Vec<Item<'doc>>),
    Dither(&'doc Art),
    Drawing(Rc<Drawing>),
    Group(f64, Vec<Item<'doc>>),
    Image(u32, bool),
    Link(&'doc str),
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
    #[cfg(feature = "graphics")]
    pub(crate) guard: Option<Guard>,
    pub(crate) items: Vec<Item<'doc>>,
    pub(crate) size: [f64; 2],
}

#[derive(Debug)]
pub(crate) struct Layout<'faces, 'data> {
    pub(crate) fonts: &'faces [FontMetrics<'faces, 'data>],
    pub(crate) images: &'faces [[u32; 2]],
    pub(crate) lines: RefCell<HashMap<LineKey, Rc<[Rc<Line>]>>>,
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
    indent: u64,
    line_height: u64,
    runs: Vec<RunKey>,
    text_align: u8,
    width: u64,
}

#[derive(Debug)]
struct Flow<'doc> {
    body: Block<'doc>,
    capacity: f64,
    framed: bool,
    indent: f64,
    marker: Option<Block<'doc>>,
    origin: [f64; 2],
    origins: Vec<[f64; 2]>,
    pages: Vec<Block<'doc>>,
    pending_gap: f64,
    rest_capacity: f64,
    rest_origin: [f64; 2],
    rest_width: f64,
    switch_frame: bool,
    variable_width: bool,
}

struct Frame<'doc> {
    background: Block<'doc>,
    bottom: f64,
    capacity: f64,
    footer: Block<'doc>,
    #[cfg(feature = "graphics")]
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
}

impl Layout<'_, '_> {
    fn art(paint: Paint<'_>, width: f64, fixed: f64, natural: f64) -> Block<'_> {
        let mut block = Block {
            width,
            height: if fixed > 0.0_f64 { fixed } else { natural },
            items: Vec::new(),
        };
        block.item(paint);
        block
    }

    fn block<'doc>(
        &self,
        node: &'doc Node<'doc>,
        available_width: f64,
        height: f64,
        block_width: BlockWidth,
        flex_height: Option<f64>,
    ) -> Outcome<Block<'doc>> {
        let style = &node.style;
        let [mt, mr, mb, ml] = style.margin;
        let [pt, pr, pb, pl] = style.padding;
        let available = (available_width - ml - mr).max(0.0);
        let outer = match block_width {
            BlockWidth::Fill => available,
            BlockWidth::Styled => length(style.width, available, available),
        };
        let width = constrained(outer, style.min_width, style.max_width, available);
        let inner = (width - pl - pr).max(0.0);
        let fixed = flex_height.unwrap_or_else(|| length(style.height, height, 0.0));
        let mut content = self.content(node, inner, height, (fixed - pt - pb).max(0.0))?;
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
        for line in reflow(self.fonts, letters, style, inner)? {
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

    fn content<'doc>(
        &self,
        node: &'doc Node<'doc>,
        width: f64,
        height: f64,
        fixed: f64,
    ) -> Outcome<Block<'doc>> {
        let style = &node.style;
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
            Kind::Text(runs) => {
                let mut block = Block {
                    width,
                    ..Block::default()
                };
                for line in self.text_lines(runs, style, width)?.iter() {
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
                let mut block = Block {
                    width,
                    height: image_height,
                    items: Vec::new(),
                };
                block.item(Paint::Image(*index, *cover));
                Ok(block)
            }
            Kind::Dither(dither) => Ok(Self::art(
                Paint::Dither(dither),
                width,
                fixed,
                width * 0.25_f64,
            )),
            Kind::Graphic(graphic) => self.figure(graphic, width, fixed),
            Kind::Photo(index) => self.photo_block(index, width, fixed),
            Kind::Drawing(drawing) => Ok(Self::art(
                Paint::Drawing(Rc::clone(drawing)),
                width,
                fixed,
                drawing
                    .view
                    .map_or(1.0_f64, |[_, _, wide, tall]| width * tall / wide),
            )),
            Kind::Layer(children) => self.layer(children, width, height, fixed),
            Kind::Break => Err(Failure::request(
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

    fn flow<'doc>(&self, node: &'doc Node<'doc>, flow: &mut Flow<'doc>) -> Outcome<()> {
        match &node.kind {
            Kind::Break => flow.next(),
            Kind::View(children) if plain_column(&node.style) => {
                spaced(&node.style, flow, |inner| {
                    self.flow_children(children, node.style.gap, inner)
                })
            }
            Kind::List(marker, items) if plain_list(&node.style) => {
                spaced(&node.style, flow, |inner| {
                    self.flow_list(*marker, items, node.style.gap, inner)
                })
            }
            Kind::View(children) if kept_column(&node.style) => {
                if self.flow_kept(node, flow)? {
                    Ok(())
                } else {
                    spaced(&node.style, flow, |inner| {
                        self.flow_children(children, node.style.gap, inner)
                    })
                }
            }
            Kind::Text(_) if node.style.keep() => {
                if self.flow_kept(node, flow)? {
                    Ok(())
                } else {
                    self.flow_text(node, flow)
                }
            }
            Kind::Table(count, rows) if plain_column(&node.style) => {
                let (head, body) = rows
                    .split_at_checked(*count)
                    .ok_or_else(|| Failure::request("Invalid table header count"))?;
                let header = self.column(head, &node.style, flow.width(), flow.capacity, 0.0)?;
                let blocks = body
                    .iter()
                    .map(|row| {
                        self.block(row, flow.width(), flow.capacity, BlockWidth::Styled, None)
                    })
                    .collect::<Outcome<_>>()?;
                spaced(&node.style, flow, |inner| {
                    inner.table(header, blocks, node.style.gap)
                })
            }
            Kind::Text(_) => self.flow_text(node, flow),
            Kind::View(_)
            | Kind::Image(_, _)
            | Kind::Photo(_)
            | Kind::Shape(_)
            | Kind::Graphic(_)
            | Kind::Anchor(_, _)
            | Kind::Clip(_, _)
            | Kind::Dither(_)
            | Kind::Drawing(_)
            | Kind::Layer(_)
            | Kind::Table(_, _)
            | Kind::List(_, _)
            | Kind::Link(_, _) => flow.place(self.block(
                node,
                flow.width(),
                flow.capacity,
                BlockWidth::Styled,
                None,
            )?),
        }
    }

    fn flow_body<'doc>(&self, node: &'doc Node<'doc>, flow: &mut Flow<'doc>) -> Outcome<()> {
        if flow.variable_width && flow.pages.is_empty() {
            self.flow_variable(node, flow)
        } else {
            self.flow(node, flow)
        }
    }

    fn flow_children<'doc>(
        &self,
        children: &'doc [Node<'doc>],
        gap: f64,
        flow: &mut Flow<'doc>,
    ) -> Outcome<()> {
        for (index, child) in children.iter().enumerate() {
            if index > 0 {
                flow.pending_gap += gap;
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

    fn flow_kept<'doc>(&self, node: &'doc Node<'doc>, flow: &mut Flow<'doc>) -> Outcome<bool> {
        let block = self.block(node, flow.width(), flow.capacity, BlockWidth::Styled, None)?;
        if block.height <= flow.capacity + 0.001_f64 {
            if block.height > flow.available() + 0.001_f64 && flow.body.height > 0.0_f64 {
                flow.next()?;
            }
            flow.place(block)?;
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
        flow: &mut Flow<'doc>,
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

    fn flow_text<'doc>(&self, node: &'doc Node<'doc>, flow: &mut Flow<'doc>) -> Outcome<()> {
        let block = self.block(node, flow.width(), flow.capacity, BlockWidth::Styled, None)?;
        if splits(&block) {
            flow.text(block, widow_policy(&node.style))
        } else {
            flow.place(block)
        }
    }

    fn flow_variable<'doc>(&self, node: &'doc Node<'doc>, flow: &mut Flow<'doc>) -> Outcome<()> {
        match &node.kind {
            Kind::Break => flow.next(),
            Kind::View(children) if plain_column(&node.style) => {
                spaced(&node.style, flow, |inner| {
                    self.flow_children(children, node.style.gap, inner)
                })
            }
            Kind::List(marker, items) if plain_list(&node.style) => {
                spaced(&node.style, flow, |inner| {
                    self.flow_list(*marker, items, node.style.gap, inner)
                })
            }
            Kind::View(children) if kept_column(&node.style) => {
                if self.flow_kept(node, flow)? {
                    Ok(())
                } else {
                    spaced(&node.style, flow, |inner| {
                        self.flow_children(children, node.style.gap, inner)
                    })
                }
            }
            Kind::Table(count, rows) if plain_column(&node.style) => {
                spaced(&node.style, flow, |inner| {
                    self.table_variable(*count, rows, &node.style, inner)
                })
            }
            Kind::Text(_) if !node.style.keep() => self.text_variable(node, flow),
            Kind::View(_)
            | Kind::Text(_)
            | Kind::Image(_, _)
            | Kind::Photo(_)
            | Kind::Shape(_)
            | Kind::Graphic(_)
            | Kind::Anchor(_, _)
            | Kind::Clip(_, _)
            | Kind::Dither(_)
            | Kind::Drawing(_)
            | Kind::Layer(_)
            | Kind::Table(_, _)
            | Kind::List(_, _)
            | Kind::Link(_, _) => self.place_variable(node, flow),
        }
    }

    fn frame<'doc>(
        &self,
        section: &'doc Section<'doc>,
        background: Option<&'doc Node<'doc>>,
        header: &'doc Node<'doc>,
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
        let band = self.block(header, width, available, BlockWidth::Styled, None)?;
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
            #[cfg(feature = "graphics")]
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
            Kind::View(children) if plain_column(&node.style) => children
                .first()
                .map_or(Ok(0.0), |first| self.lead(first, width, capacity))
                .map(|lead| lead + node.style.margin[0]),
            Kind::Table(count, rows) if plain_column(&node.style) => {
                let take = count.saturating_add(1).min(rows.len());
                let head = self.column(
                    rows.get(..take).unwrap_or_default(),
                    &node.style,
                    width,
                    capacity,
                    0.0,
                )?;
                Ok(head.height + node.style.margin[0])
            }
            Kind::List(marker, items) => items.first().map_or(Ok(0.0), |(_, body)| {
                self.lead(body, (width - marker).max(0.0), capacity)
            }),
            Kind::Break => Ok(0.0),
            Kind::View(_)
            | Kind::Text(_)
            | Kind::Image(_, _)
            | Kind::Photo(_)
            | Kind::Shape(_)
            | Kind::Graphic(_)
            | Kind::Anchor(_, _)
            | Kind::Table(_, _)
            | Kind::Clip(_, _)
            | Kind::Dither(_)
            | Kind::Drawing(_)
            | Kind::Layer(_)
            | Kind::Link(_, _) => {
                let block = self.block(node, width, capacity, BlockWidth::Styled, None)?;
                if splits(&block) && !node.style.keep() {
                    let lines = if node.style.widow() { 2 } else { 1 };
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

    fn opening<'doc>(&self, section: &'doc Section<'doc>) -> Outcome<Frame<'doc>> {
        let Some(spec) = &section.first else {
            return self.frame(
                section,
                section.background.as_ref(),
                &section.header,
                &section.footer,
                section.margins,
            );
        };
        self.frame(
            section,
            spec.background.as_ref().or(section.background.as_ref()),
            spec.header.as_ref().unwrap_or(&section.header),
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

    fn place_variable<'doc>(&self, node: &'doc Node<'doc>, flow: &mut Flow<'doc>) -> Outcome<()> {
        loop {
            let block = self.block(node, flow.width(), flow.capacity, BlockWidth::Styled, None)?;
            if block.height > flow.capacity + 0.001_f64 {
                return Err(Failure::request(
                    "A non-splittable block exceeds the page body",
                ));
            }
            if block.height > flow.available() + 0.001_f64 {
                if flow.body.height <= 0.0_f64 {
                    return Err(Failure::request(
                        "A non-splittable block exceeds the page body",
                    ));
                }
                flow.next()?;
                continue;
            }
            return flow.place(block);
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

    pub(crate) fn section<'doc>(&self, section: &'doc Section<'doc>) -> Outcome<Vec<Page<'doc>>> {
        if section.background.is_none() && section.first.is_none() {
            self.section_uniform(section)
        } else {
            self.section_framed(section)
        }
    }

    fn section_framed<'doc>(&self, section: &'doc Section<'doc>) -> Outcome<Vec<Page<'doc>>> {
        let first = self.opening(section)?;
        let rest = match &section.first {
            Some(_) => Some(self.frame(
                section,
                section.background.as_ref(),
                &section.header,
                &section.footer,
                section.margins,
            )?),
            None => None,
        };
        let switch = rest
            .as_ref()
            .is_some_and(|frame| frames_differ(&first, frame));
        let mut flow = Flow {
            body: Block {
                width: first.width,
                ..Block::default()
            },
            capacity: first.capacity,
            framed: true,
            indent: 0.0,
            marker: None,
            origin: [first.left, first.top + first.header.height],
            origins: Vec::new(),
            pages: Vec::new(),
            pending_gap: 0.0,
            rest_capacity: rest.as_ref().map_or(first.capacity, |frame| frame.capacity),
            rest_origin: rest
                .as_ref()
                .map_or([first.left, first.top + first.header.height], |frame| {
                    [frame.left, frame.top + frame.header.height]
                }),
            rest_width: rest.as_ref().map_or(first.width, |frame| frame.width),
            switch_frame: switch,
            variable_width: rest.as_ref().is_some_and(|frame| {
                (frame.width - first.width).abs() > 0.001_f64
                    || (frame.capacity - first.capacity).abs() > 0.001_f64
            }),
        };
        self.flow_body(&section.body, &mut flow)?;
        flow.next()?;
        let origins = flow.origins;
        Ok(flow
            .pages
            .into_iter()
            .enumerate()
            .map(|(index, body)| {
                let frame = if index == 0 {
                    &first
                } else {
                    rest.as_ref().unwrap_or(&first)
                };
                let origin = origins
                    .get(index)
                    .copied()
                    .unwrap_or([frame.left, frame.top + frame.header.height]);
                assemble_page(body, origin, frame, section.size)
            })
            .collect())
    }

    fn section_uniform<'doc>(&self, section: &'doc Section<'doc>) -> Outcome<Vec<Page<'doc>>> {
        let [page_width, height] = section.size;
        let [top, right, bottom, left] = section.margins;
        let width = page_width - left - right;
        let available = height - top - bottom;
        if width <= 0.0_f64 || available <= 0.0_f64 {
            return Err(Failure::request("Page margins exceed the page size"));
        }
        let header = self.block(&section.header, width, available, BlockWidth::Styled, None)?;
        let footer = self.block(&section.footer, width, available, BlockWidth::Styled, None)?;
        let capacity = available - header.height - footer.height;
        if capacity <= 0.0_f64 {
            return Err(Failure::request("Page bands exceed the page height"));
        }
        let mut flow = Flow {
            body: Block {
                width,
                ..Block::default()
            },
            capacity,
            framed: false,
            indent: 0.0,
            marker: None,
            origin: [0.0_f64, 0.0_f64],
            origins: Vec::new(),
            pages: Vec::new(),
            pending_gap: 0.0,
            rest_capacity: 0.0,
            rest_origin: [0.0_f64, 0.0_f64],
            rest_width: 0.0,
            switch_frame: false,
            variable_width: false,
        };
        self.flow(&section.body, &mut flow)?;
        flow.next()?;
        Ok(flow
            .pages
            .into_iter()
            .map(|body| {
                let mut page = Block::default();
                page.add(
                    Block {
                        items: header.items.clone(),
                        ..Block::default()
                    },
                    left,
                    top,
                );
                page.add(body, left, top + header.height);
                page.add(
                    Block {
                        items: footer.items.clone(),
                        ..Block::default()
                    },
                    left,
                    height - bottom - footer.height,
                );
                Page {
                    #[cfg(feature = "graphics")]
                    guard: None,
                    size: section.size,
                    items: page.items,
                }
            })
            .collect())
    }

    fn table_variable<'doc>(
        &self,
        count: usize,
        rows: &'doc [Node<'doc>],
        style: &Style,
        flow: &mut Flow<'doc>,
    ) -> Outcome<()> {
        let (head, body) = rows
            .split_at_checked(count)
            .ok_or_else(|| Failure::request("Invalid table header count"))?;
        if body.is_empty() {
            return flow.place(self.column(head, style, flow.width(), flow.capacity, 0.0)?);
        }
        let mut started = false;
        for row in body {
            loop {
                let header = self.column(head, style, flow.width(), flow.capacity, 0.0)?;
                let block =
                    self.block(row, flow.width(), flow.capacity, BlockWidth::Styled, None)?;
                let repeated = header.height
                    + if header.height > 0.0_f64 {
                        style.gap
                    } else {
                        0.0_f64
                    };
                if repeated + block.height > flow.capacity + 0.001_f64 {
                    return Err(Failure::request(
                        "A table row and its header exceed the page body",
                    ));
                }
                let needed = block.height + if started { style.gap } else { repeated };
                if needed > flow.available() + 0.001_f64 {
                    if flow.body.height <= 0.0_f64 {
                        return Err(Failure::request(
                            "A table row and its header exceed the page body",
                        ));
                    }
                    flow.next()?;
                    started = false;
                    continue;
                }
                if !started && header.height > 0.0_f64 {
                    flow.place(header)?;
                    flow.pending_gap = style.gap;
                } else if started {
                    flow.pending_gap = style.gap;
                }
                flow.place(block)?;
                started = true;
                break;
            }
        }
        Ok(())
    }

    fn text_lines(&self, runs: &[Run<'_>], style: &Style, width: f64) -> Outcome<Rc<[Rc<Line>]>> {
        let key = line_key(runs, style, width);
        if let Some(cached) = self.lines.borrow().get(&key) {
            return Ok(Rc::clone(cached));
        }
        let shaped = Rc::from(shape_lines(self.fonts, runs, style, width)?);
        let mut cache = self.lines.borrow_mut();
        if cache.len() < 4_096 {
            let _previous = cache.insert(key, Rc::clone(&shaped));
        }
        Ok(shaped)
    }

    fn text_variable<'doc>(&self, node: &'doc Node<'doc>, flow: &mut Flow<'doc>) -> Outcome<()> {
        if (flow.rest_width - flow.body.width).abs() <= 0.001_f64 {
            return self.flow_text(node, flow);
        }
        let block = self.block(node, flow.width(), flow.capacity, BlockWidth::Styled, None)?;
        if !splits(&block) {
            return self.place_variable(node, flow);
        }
        if block.height <= flow.available() + 0.001_f64 {
            return flow.place(block);
        }
        let count = fitting(flow, &block, widow_policy(&node.style));
        if count == 0 {
            if flow.body.height <= 0.0_f64 {
                return Err(Failure::request("A text line exceeds the page body"));
            }
            flow.next()?;
            return self.flow_text(node, flow);
        }
        if count >= block.items.len() {
            return flow.place(block);
        }
        let rest = place_text_prefix(flow, block, count)?;
        let letters = letters_of(&rest);
        flow.next()?;
        if letters.is_empty() {
            return Ok(());
        }
        let rebuilt = self.block_from_letters(node, flow.width(), flow.capacity, &letters)?;
        if splits(&rebuilt) {
            flow.text(rebuilt, widow_policy(&node.style))
        } else {
            flow.place(rebuilt)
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

impl<'doc> Flow<'doc> {
    fn available(&self) -> f64 {
        self.capacity - self.body.height - self.pending_gap
    }

    fn next(&mut self) -> Outcome<()> {
        if self.pages.len() >= 1000 {
            return Err(Failure::limit("Too many composed pages"));
        }
        if self.framed {
            self.origins.push(self.origin);
        }
        let switching = self.switch_frame && self.pages.is_empty();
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
        self.pages.push(mem::replace(&mut self.body, next));
        self.pending_gap = 0.0_f64;
        Ok(())
    }

    fn place(&mut self, block: Block<'doc>) -> Outcome<()> {
        if block.height > self.capacity + 0.001_f64 {
            return Err(Failure::request(
                "A non-splittable block exceeds the page body",
            ));
        }
        if block.height > self.available() + 0.001_f64 {
            self.next()?;
        }
        let y = self.body.height + self.pending_gap;
        if let Some(sign) = self.marker.take() {
            let offset = marker_offset(&sign, &block);
            let x = self.indent - sign.width;
            self.body.add(sign, x, y + offset);
        }
        self.body.height = y + block.height;
        self.body.add(block, self.indent, y);
        self.pending_gap = 0.0_f64;
        Ok(())
    }

    fn table(&mut self, head: Block<'doc>, rows: Vec<Block<'doc>>, gap: f64) -> Outcome<()> {
        if rows.is_empty() {
            return self.place(head);
        }
        let mut started = false;
        for row in rows {
            let repeated = head.height + if head.height > 0.0_f64 { gap } else { 0.0_f64 };
            if repeated + row.height > self.capacity + 0.001_f64 {
                return Err(Failure::request(
                    "A table row and its header exceed the page body",
                ));
            }
            let needed = row.height + if started { gap } else { repeated };
            if needed > self.available() + 0.001_f64 {
                self.next()?;
                started = false;
            }
            if !started && head.height > 0.0_f64 {
                self.place(Block {
                    width: head.width,
                    height: head.height,
                    items: head.items.clone(),
                })?;
                self.pending_gap = gap;
            } else if started {
                self.pending_gap = gap;
            }
            self.place(row)?;
            started = true;
        }
        Ok(())
    }

    fn text(&mut self, block: Block<'doc>, widows: Widows) -> Outcome<()> {
        let avoid_widows = matches!(widows, Widows::Avoid);
        if block.height <= self.available() {
            return self.place(block);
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
            let adjusted = if avoid_widows && items.len().saturating_sub(fit) == 1 && fit > 2 {
                fit.saturating_sub(1)
            } else {
                fit
            };
            if adjusted == 0
                || (avoid_widows && adjusted == 1 && items.len() > 1 && self.body.height > 0.0_f64)
            {
                if self.body.height <= 0.0_f64 {
                    return Err(Failure::request("A text line exceeds the page body"));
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
            self.place(fragment)?;
            items = rest;
            top = 0.0_f64;
            if !items.is_empty() {
                self.next()?;
            }
        }
        Ok(())
    }

    fn width(&self) -> f64 {
        (self.body.width - self.indent).max(0.0)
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
        | Paint::Image(..)
        | Paint::Link(_)
        | Paint::Photo(..)
        | Paint::Shape(..) => None,
    }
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
    #[cfg(feature = "graphics")]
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
        #[cfg(feature = "graphics")]
        guard,
        items: page.items,
        size,
    }
}

fn cloned_items<'doc>(block: &Block<'doc>) -> Block<'doc> {
    Block {
        items: block.items.clone(),
        ..Block::default()
    }
}

fn fitting(flow: &Flow<'_>, block: &Block<'_>, widows: Widows) -> usize {
    let avoid_widows = matches!(widows, Widows::Avoid);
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
    let adjusted = if avoid_widows && items.len().saturating_sub(fit) == 1 && fit > 2 {
        fit.saturating_sub(1)
    } else {
        fit
    };
    if adjusted == 0 || (avoid_widows && adjusted == 1 && items.len() > 1 && flow.body.height > 0.0)
    {
        0
    } else {
        adjusted
    }
}

const fn widow_policy(style: &Style) -> Widows {
    if style.widow() {
        Widows::Avoid
    } else {
        Widows::Allow
    }
}

fn frames_differ(first: &Frame<'_>, rest: &Frame<'_>) -> bool {
    (first.width - rest.width).abs() > 0.001_f64
        || (first.capacity - rest.capacity).abs() > 0.001_f64
        || (first.left - rest.left).abs() > 0.001_f64
        || (first.top + first.header.height - rest.top - rest.header.height).abs() > 0.001_f64
}

fn letters_of(items: &[Item<'_>]) -> Vec<Letter> {
    let mut letters = Vec::new();
    for item in items {
        if let Paint::Text(line) = &item.paint {
            letters.extend(line.letters.iter().copied());
        }
    }
    letters
}

fn place_text_prefix<'doc>(
    flow: &mut Flow<'doc>,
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
    flow.place(Block {
        height,
        items,
        width: block.width,
    })?;
    Ok(rest)
}

fn marker_offset(sign: &Block<'_>, content: &Block<'_>) -> f64 {
    let (Some(inner), Some(outer)) = (
        content.items.iter().find_map(item_baseline),
        sign.items.iter().find_map(item_baseline),
    ) else {
        return 0.0;
    };
    (inner - outer).clamp(0.0, content.height.max(0.0))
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
        && block
            .items
            .iter()
            .all(|item| matches!(item.paint, Paint::Text(_)))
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

fn plain_column(style: &Style) -> bool {
    !style.keep() && kept_column(style)
}

fn plain_list(style: &Style) -> bool {
    !style.keep() && unframed(style)
}

fn kept_column(style: &Style) -> bool {
    style.column() && unframed(style)
}

fn unframed(style: &Style) -> bool {
    style.rotate.abs() < f64::EPSILON
        && !style.sided()
        && style.justify == 0
        && style.align == 0
        && style.background == NO_COLOR
        && style.border == NO_COLOR
        && [
            style.width,
            style.height,
            style.min_width,
            style.max_width,
            style.min_height,
            style.max_height,
        ]
        .into_iter()
        .chain([style.margin[1], style.margin[3]])
        .chain(style.padding)
        .all(|value| value.abs() < f64::EPSILON)
        && (style.opacity - 1.0).abs() < f64::EPSILON
}

fn spaced<'doc>(
    style: &Style,
    flow: &mut Flow<'doc>,
    body: impl FnOnce(&mut Flow<'doc>) -> Outcome<()>,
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
        fit,
        flags,
        gap,
        grow,
        height,
        indent,
        justify,
        line_height,
        margin,
        max_height,
        max_width,
        min_height,
        min_width,
        opacity,
        padding,
        radius,
        rotate,
        shrink,
        sides,
        text_align,
        width: requested,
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
        padding,
        radius,
        rotate,
        shrink,
        sides,
        requested,
    );
    LineKey {
        fit: if style.fit_single_line() {
            fit.to_bits()
        } else {
            0
        },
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
        let mut flow = Flow {
            body: Block::default(),
            capacity: 44.0,
            framed: false,
            indent: 0.0,
            marker: None,
            origin: [0.0_f64, 0.0_f64],
            origins: Vec::new(),
            pages: Vec::new(),
            pending_gap: 0.0,
            rest_capacity: 0.0,
            rest_origin: [0.0_f64, 0.0_f64],
            rest_width: 0.0,
            switch_frame: false,
            variable_width: false,
        };
        let first = flow.place(Block {
            height: 30.0,
            ..Block::default()
        });
        let second = flow.place(Block {
            height: 20.0,
            ..Block::default()
        });
        assert!(first.is_ok() && second.is_ok());
        assert_eq!(flow.pages.len(), 1);
        assert!((flow.body.height - 20.0).abs() < f64::EPSILON);
    }

    fn style() -> Style {
        Style {
            align: 0,
            background: NO_COLOR,
            basis: 0.0,
            border: NO_COLOR,
            border_width: 0.0,
            fit: 0.8,
            flags: 1,
            gap: 0.0,
            grow: 0.0,
            height: 0.0,
            indent: 0.0,
            justify: 0,
            line_height: 1.24,
            margin: [0.0; 4],
            max_height: 0.0,
            max_width: 0.0,
            min_height: 0.0,
            min_width: 0.0,
            opacity: 1.0,
            padding: [0.0; 4],
            radius: 0.0,
            rotate: 0.0,
            shrink: 1.0,
            sides: [0.0; 4],
            text_align: 0,
            width: 0.0,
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
            first: None,
            footer: band(0.0, NO_COLOR),
            #[cfg(feature = "graphics")]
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
                | Paint::Image(..)
                | Paint::Link(_)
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
            images: &[],
            lines: RefCell::default(),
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
            images: &[],
            lines: RefCell::default(),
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
            images: &[],
            lines: RefCell::default(),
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
                style: TextStyle {
                    color: 0,
                    face: 0,
                    link: 0,
                    size: 10.0,
                    tracking: 0.0,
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
            images: &[],
            lines: RefCell::default(),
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
            images: &[],
            lines: RefCell::default(),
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
            images: &[],
            lines: RefCell::default(),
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
            images: &[],
            lines: RefCell::default(),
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
            images: &[],
            lines: RefCell::default(),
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
            images: &[],
            lines: RefCell::default(),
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
