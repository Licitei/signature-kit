use crate::num::{f64_to_i64, fold_char, fold_string, sort_total, usize_to_f64, widen};
use core::cmp::Ordering;
use core::mem;

use crate::columns::regions;
use crate::document::{Document, Page, PageRequest, borrow_pages};
use crate::failure::{Failure, FailureCode, Outcome};
use crate::inspection::{Graphics, Limits, LinkInfo};
use crate::markdown::{
    MdBlock, MdItem, MdLine, MdRun, Words, body_size, document_metrics, join_pages, page_blocks,
    push_run_text, render_page,
};
use crate::table::{
    Cell, Grid, GridCell, Rule, Table, TableEdges, append_continuation, column_of,
    horizontal_rule_groups, merge_row, render_text, ruled_grids,
};
use crate::text::{Capture, PageContent, Reposition, Ruling, Session, extract_content};

const CELL_GAP: f64 = 1.75;
const TABLE_CELL_GAP: f64 = 0.65;
const INTRA_WORD_SCALE: f64 = 4.0;
const COMPACT_GAP_EM: f64 = 1.0;
const WORD_GAP: f64 = 0.12;
const LINE_PITCH: f64 = 1.6;
const CELL_EM: f64 = 20.0;
const SIZE_TOLERANCE: f64 = 0.25;
const SAME_LINE: f64 = 0.5;
const ISOLATED_SLACK_EM: f64 = 2.0;
const LOOKBACK: usize = 8;
const NAIVE_SPANS: usize = 8;
const CORE_TOP: f64 = 0.15;
const CORE_BOTTOM: f64 = 0.2;
const DUPLICATE_OVERLAP: f64 = 0.5;
const MAX_CUT_DEPTH: usize = 48;
const FLOWING_LINES: usize = 3;
const SCRIPT_RATIO: f64 = 0.8;
const SCRIPT_REACH: f64 = 0.3;
const SCRIPT_GAP: f64 = 0.5;
const SCRIPT_OVERLAP: f64 = 0.2;
const SCRIPT_CHARS: usize = 6;
const SCRIPT_FLOOR: f64 = 0.45;
const FOOTNOTE_SIZE: f64 = 0.91;
const PROSE_JOINS: usize = 3;

const ROW_GAP: f64 = 2.6;

const WRAP_GAP: f64 = 1.7;

const HEADER_BAND: f64 = 0.1;

const ALIGNED_SIZE: f64 = 0.15;

const MIN_FILLED_CELLS: usize = 2;

const MARKER_CHARS: usize = 12;

const TEXT_RECURRING: Recurring = Recurring {
    min_pages: 2,
    share: 2,
};

const MARKDOWN_RECURRING: Recurring = Recurring {
    min_pages: 3,
    share: 20,
};

const FURNITURE_BLOCKS: usize = 3;

const FURNITURE_PITCH: f64 = 2.0;

const FURNITURE_MIN_PAGES: usize = 3;

const FURNITURE_SHARE: usize = 20;

#[derive(Clone, Copy, Debug)]
pub(crate) struct Frag<'data> {
    pub bold: bool,
    pub italic: bool,
    pub size: f64,
    pub text: &'data str,
    pub x0: f64,
    pub x1: f64,
    pub y0: f64,
    pub y1: f64,
}

impl Frag<'_> {
    const fn center(&self) -> f64 {
        f64::midpoint(self.y0, self.y1)
    }

    fn height(&self) -> f64 {
        self.y1 - self.y0
    }
}

pub(crate) struct Line {
    pub center: f64,
    pub height: f64,
    pub least: f64,
    pub members: Vec<usize>,
    pub size: f64,
}

impl Line {
    fn accepts(&self, frags: &[Frag<'_>], frag: &Frag<'_>) -> Option<Script> {
        if (self.center - frag.center()).abs() <= SAME_LINE * self.height.min(frag.height()) {
            return Some(Script::Baseline);
        }
        let mixed = frag.size <= SCRIPT_RATIO * self.size || self.least <= SCRIPT_RATIO * frag.size;
        (mixed
            && self
                .members
                .iter()
                .filter_map(|&member| frags.get(member))
                .any(|member| scripted(member, frag) || scripted(frag, member)))
        .then_some(Script::Scripted)
    }

    fn admit(&mut self, index: usize, frag: &Frag<'_>, script: Script) {
        self.members.push(index);
        self.height = self.height.min(frag.height());
        if matches!(script, Script::Scripted) && self.size <= SCRIPT_RATIO * frag.size {
            self.center = frag.center();
        }
        self.size = self.size.max(frag.size);
        self.least = self.least.min(frag.size);
    }

    fn new(index: usize, frag: &Frag<'_>) -> Self {
        Self {
            center: frag.center(),
            height: frag.height(),
            least: frag.size,
            members: vec![index],
            size: frag.size,
        }
    }
}

struct Segment {
    bold: bool,
    center: f64,
    continuation: bool,
    italic: bool,
    members: Vec<usize>,
    size: f64,
    x0: f64,
    x1: f64,
    y0: f64,
    y1: f64,
}

#[derive(Debug)]
struct Block {
    bottom: f64,
    last: usize,
    last_center: f64,
    last_size: f64,
    last_x0: f64,
    last_x1: f64,
    segments: Vec<usize>,
    table: Option<usize>,
    top: f64,
    x0: f64,
    x1: f64,
}

struct Sweep {
    order: Vec<usize>,
    reach: Vec<f64>,
    starts: Vec<f64>,
}

impl Sweep {
    fn new(spans: impl Iterator<Item = (usize, f64, f64)>) -> Self {
        let mut items: Vec<(usize, f64, f64)> = spans.collect();
        sort_total(&mut items, &|left, right| left.1.total_cmp(&right.1));
        let mut reach = Vec::with_capacity(items.len());
        let mut furthest = f64::NEG_INFINITY;
        for item in &items {
            furthest = furthest.max(item.2);
            reach.push(furthest);
        }
        Self {
            order: items.iter().map(|item| item.0).collect(),
            starts: items.iter().map(|item| item.1).collect(),
            reach,
        }
    }

    fn unique(&self, x0: f64, x1: f64, mut accept: impl FnMut(usize) -> bool) -> Option<usize> {
        let upper = self.starts.partition_point(|&start| start < x1);
        let mut found = None;
        for position in (0..upper).rev() {
            if self.reach.get(position).is_none_or(|&reach| reach <= x0) {
                break;
            }
            let Some(&id) = self.order.get(position) else {
                break;
            };
            if accept(id) {
                if found.is_some() {
                    return None;
                }
                found = Some(id);
            }
        }
        found
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub(crate) enum Band {
    Bottom,
    Free,
    Top,
}

#[derive(Clone, Copy)]
enum CutOrder {
    ColumnsFirst,
    RowsFirst,
}

#[derive(Clone, Copy)]
enum Direction {
    Ascending,
    Descending,
}

#[derive(Clone, Copy)]
enum FragOrder {
    Center,
    X0,
}

#[derive(Clone, Copy, Debug)]
#[expect(
    clippy::exhaustive_enums,
    reason = "the internal ABI shares this enum with the WASM crate"
)]
pub enum RunningContent {
    Drop,
    Keep,
}

#[derive(Clone, Copy)]
enum MergeSpan {
    Narrow,
    Wide,
}

#[derive(Clone, Copy)]
enum Script {
    Baseline,
    Scripted,
}

#[derive(Clone, Copy, Debug)]
#[expect(
    clippy::exhaustive_enums,
    reason = "the internal ABI shares this enum with the WASM crate"
)]
pub enum TableMerge {
    AcrossPages,
    PerPage,
}

struct Piece {
    band: Band,
    lead: &'static str,
    text: String,
}

#[derive(Clone, Copy)]
struct Mode {
    aligned: bool,
    markdown: bool,
    text: bool,
}

#[derive(Clone, Copy)]
struct Context<'ctx> {
    extent: Option<[f64; 4]>,
    links: &'ctx [LinkRect],
    mode: Mode,
}

struct View<'ctx, 'data> {
    extent: Option<[f64; 4]>,
    frags: &'ctx [Frag<'data>],
    links: &'ctx [LinkRect],
    mode: Mode,
    segments: &'ctx [Segment],
}

#[derive(Default)]
struct PoolOut {
    md: Vec<MdItem>,
    pieces: Vec<Piece>,
    tables: Vec<Table>,
}

#[derive(Default)]
struct PageLayout {
    body_sample: (f64, usize),
    height: f64,
    md: Vec<MdItem>,
    pieces: Vec<Piece>,
    tables: Vec<Table>,
}

impl PageLayout {
    fn compact(&mut self) {
        for item in &mut self.md {
            if let MdItem::Line(line) = item {
                line.runs.shrink_to_fit();
                line.text.shrink_to_fit();
            }
        }
        for piece in &mut self.pieces {
            piece.text.shrink_to_fit();
        }
        self.md.shrink_to_fit();
        self.pieces.shrink_to_fit();
        self.tables.shrink_to_fit();
    }
}

type LinkRect = ([f64; 4], usize);

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
#[expect(
    clippy::exhaustive_structs,
    reason = "the internal ABI shares this struct with the WASM crate"
)]
pub struct TextOptions {
    pub drop_running: bool,
    pub markdown: bool,
    pub merge_across_pages: bool,
}

type RunningKeys = Vec<((bool, String), usize)>;
#[derive(Clone, Copy)]
struct Recurring {
    min_pages: usize,
    share: usize,
}
type FurnitureKey = (String, i64, i64);

fn lookup_running(dropped: &RunningKeys, band: Band, key: &str) -> Option<usize> {
    let top = band == Band::Top;
    let idx = dropped
        .binary_search_by(|((entry_top, entry_key), _)| {
            entry_top
                .cmp(&top)
                .then_with(|| entry_key.as_str().cmp(key))
        })
        .ok()?;
    dropped.get(idx).map(|entry| entry.1)
}
fn scripted(base: &Frag<'_>, script: &Frag<'_>) -> bool {
    if script.size > SCRIPT_RATIO * base.size || script.size < SCRIPT_FLOOR * base.size {
        return false;
    }
    let reach = SCRIPT_REACH * base.height();
    let nested = script.y0 >= base.y0 - reach && script.y1 <= base.y1 + reach;
    let slack = SCRIPT_GAP * base.size;
    let overlap = SCRIPT_OVERLAP * script.size;
    let after = script.x0 >= base.x1 - overlap && script.x0 <= base.x1 + slack;
    let before = script.x1 <= base.x0 + overlap && script.x1 >= base.x0 - slack;
    nested
        && (after || before)
        && script
            .text
            .chars()
            .filter(|ch| !ch.is_whitespace())
            .nth(SCRIPT_CHARS)
            .is_none()
}

fn turn(quarter: usize, x: f64, y: f64) -> (f64, f64) {
    match quarter & 3 {
        0 => (x, y),
        1 => (y, -x),
        2 => (-x, -y),
        _ => (-y, x),
    }
}
fn quarter_of(direction: (f64, f64)) -> usize {
    let (dx, dy) = direction;
    if dx.abs() >= dy.abs() {
        if dx >= 0.0 { 0 } else { 2 }
    } else if dy >= 0.0 {
        1
    } else {
        3
    }
}

fn page_quarter(rotate: i32) -> usize {
    let normalized = rotate.rem_euclid(360);
    usize::try_from(normalized.div_euclid(90)).unwrap_or(0) & 3
}

fn compare(left: f64, right: f64) -> Ordering {
    left.total_cmp(&right)
}

fn sort_frag_indices(order: &mut [usize], frags: &[Frag<'_>], by: FragOrder) {
    sort_total(order, &|&a, &b| match (frags.get(a), frags.get(b)) {
        (Some(left), Some(right)) => match by {
            FragOrder::Center => compare(right.center(), left.center())
                .then_with(|| compare(left.x0, right.x0))
                .then_with(|| a.cmp(&b)),
            FragOrder::X0 => compare(left.x0, right.x0).then_with(|| a.cmp(&b)),
        },
        _ => Ordering::Equal,
    });
}

fn sort_block_indices_reading(order: &mut [usize], blocks: &[Block]) {
    sort_total(order, &|&a, &b| match (blocks.get(a), blocks.get(b)) {
        (Some(left), Some(right)) => {
            compare(right.top, left.top).then_with(|| compare(left.x0, right.x0))
        }
        _ => Ordering::Equal,
    });
}

#[inline(never)]
fn cluster_lines(frags: &[Frag<'_>]) -> Vec<Line> {
    let mut order: Vec<usize> = (0..frags.len()).collect();
    sort_frag_indices(&mut order, frags, FragOrder::Center);
    let mut lines: Vec<Line> = Vec::new();
    for index in order {
        let Some(frag) = frags.get(index) else {
            continue;
        };
        let start = lines.len().saturating_sub(LOOKBACK);
        let target = lines
            .iter()
            .enumerate()
            .skip(start)
            .rev()
            .find_map(|(position, line)| {
                line.accepts(frags, frag).map(|script| (position, script))
            });
        match target
            .and_then(|(position, script)| lines.get_mut(position).map(|line| (line, script)))
        {
            Some((line, script)) => line.admit(index, frag, script),
            None => lines.push(Line::new(index, frag)),
        }
    }
    for line in &mut lines {
        sort_frag_indices(&mut line.members, frags, FragOrder::X0);
    }
    lines
}

fn line_cell_split_em(frags: &[Frag<'_>], members: &[usize]) -> f64 {
    let mut compact: Vec<f64> = Vec::new();
    let mut previous: Option<&Frag<'_>> = None;
    for frag in members.iter().filter_map(|&index| frags.get(index)) {
        if let Some(left) = previous {
            let gap = frag.x0 - left.x1;
            let em = left.size.max(frag.size);
            if gap > 0.0_f64 && em > 0.0_f64 && gap / em <= COMPACT_GAP_EM {
                compact.push(gap / em);
            }
        }
        previous = Some(frag);
    }
    if compact.is_empty() {
        return CELL_GAP;
    }
    sort_total(&mut compact, &f64::total_cmp);
    let bucket = usize::midpoint(0, compact.len());
    let typical = compact.get(bucket).copied().unwrap_or(WORD_GAP);
    CELL_GAP.max(typical * INTRA_WORD_SCALE)
}

fn deduplicated(frags: &[Frag<'_>], members: &[usize]) -> Vec<usize> {
    if members.len() < 2 {
        return members.to_vec();
    }
    let mut kept: Vec<usize> = Vec::with_capacity(members.len());
    for &index in members {
        let Some(frag) = frags.get(index) else {
            continue;
        };
        let duplicate = kept
            .last()
            .and_then(|&previous| frags.get(previous))
            .is_some_and(|prior| {
                let overlap = prior.x1.min(frag.x1) - prior.x0.max(frag.x0);
                let width = (frag.x1 - frag.x0).min(prior.x1 - prior.x0);
                prior.text == frag.text && width > 0.0_f64 && overlap >= DUPLICATE_OVERLAP * width
            });
        if !duplicate {
            kept.push(index);
        }
    }
    kept
}

#[inline(never)]
fn split_segments_with(
    frags: &[Frag<'_>],
    line: &Line,
    fixed_em: Option<f64>,
    out: &mut Vec<Segment>,
) {
    let members = deduplicated(frags, &line.members);
    let split_em = fixed_em.unwrap_or_else(|| line_cell_split_em(frags, &members));
    let mut current: Option<Segment> = None;
    let mut right_edge = f64::NEG_INFINITY;
    let mut right_size = 0.0_f64;
    for index in members {
        let Some(frag) = frags.get(index) else {
            continue;
        };
        let gap = frag.x0 - right_edge;
        let em = frag.size.max(right_size);
        let size_jump_split = fixed_em.is_none()
            && !similar_size(frag.size, right_size)
            && gap > 1.0_f64 * frag.size.min(right_size);
        let split = current.is_some() && (gap > split_em * em || size_jump_split);
        if split && let Some(done) = current.take() {
            out.push(done);
        }
        if let Some(segment) = current.as_mut() {
            segment.members.push(index);
            segment.x0 = segment.x0.min(frag.x0);
            segment.x1 = segment.x1.max(frag.x1);
            segment.y0 = segment.y0.min(frag.y0);
            segment.y1 = segment.y1.max(frag.y1);
            segment.size = segment.size.max(frag.size);
            segment.bold &= frag.bold;
            segment.italic &= frag.italic;
            segment.center = line.center;
        } else {
            let continuation = fixed_em.is_none()
                && frag.text.chars().next().is_some_and(|ch| {
                    ch.is_lowercase() || matches!(ch, ',' | ';' | ')' | ':' | '.')
                });
            current = Some(Segment {
                members: vec![index],
                x0: frag.x0,
                x1: frag.x1,
                y0: frag.y0,
                y1: frag.y1,
                size: frag.size,
                center: line.center,
                continuation,
                bold: frag.bold,
                italic: frag.italic,
            });
        }
        right_edge = right_edge.max(frag.x1);
        right_size = frag.size;
    }
    if let Some(done) = current {
        out.push(done);
    }
}

fn split_segments(frags: &[Frag<'_>], line: &Line, out: &mut Vec<Segment>) {
    split_segments_with(frags, line, None, out);
}

fn overlaps(first_x0: f64, first_x1: f64, second_x0: f64, second_x1: f64) -> bool {
    first_x1.min(second_x1) - first_x0.max(second_x0) > 0.0
}

fn similar_size(first: f64, second: f64) -> bool {
    (first - second).abs() <= SIZE_TOLERANCE * first.max(second)
}

fn fits(block: &Block, segment: &Segment) -> bool {
    overlaps(block.last_x0, block.last_x1, segment.x0, segment.x1)
        && similar_size(block.last_size, segment.size)
}

fn naive_targets(blocks: &[Block], active: &[usize], line: &[Segment]) -> Vec<Option<usize>> {
    line.iter()
        .map(|segment| {
            let mut matches = active
                .iter()
                .copied()
                .filter(|&id| blocks.get(id).is_some_and(|block| fits(block, segment)));
            let (Some(target), None) = (matches.next(), matches.next()) else {
                return None;
            };
            let exclusive = blocks
                .get(target)
                .is_some_and(|block| line.iter().filter(|other| fits(block, other)).count() == 1);
            exclusive.then_some(target)
        })
        .collect()
}

fn line_targets(blocks: &[Block], active: &[usize], line: &[Segment]) -> Vec<Option<usize>> {
    let finite = active.iter().all(|&id| {
        blocks
            .get(id)
            .is_some_and(|block| block.last_x0.is_finite() && block.last_x1.is_finite())
    }) && line
        .iter()
        .all(|segment| segment.x0.is_finite() && segment.x1.is_finite());
    if !finite || (active.len() <= NAIVE_SPANS && line.len() <= NAIVE_SPANS) {
        return naive_targets(blocks, active, line);
    }
    swept_targets(blocks, active, line)
}

fn swept_targets(blocks: &[Block], active: &[usize], line: &[Segment]) -> Vec<Option<usize>> {
    let open = Sweep::new(active.iter().filter_map(|&id| {
        blocks
            .get(id)
            .map(|block| (id, block.last_x0, block.last_x1))
    }));
    let current = Sweep::new(
        line.iter()
            .enumerate()
            .map(|(index, segment)| (index, segment.x0, segment.x1)),
    );
    line.iter()
        .map(|segment| {
            let target = open.unique(segment.x0, segment.x1, |id| {
                blocks.get(id).is_some_and(|block| fits(block, segment))
            })?;
            let block = blocks.get(target)?;
            current
                .unique(block.last_x0, block.last_x1, |index| {
                    line.get(index).is_some_and(|other| fits(block, other))
                })
                .map(|_| target)
        })
        .collect()
}

fn join_isolated_rows(segments: &mut [Segment], ranges: &mut [(usize, usize)]) {
    let single = |position: Option<usize>| {
        let &(start, end) = ranges.get(position?)?;
        (end.saturating_sub(start) == 1)
            .then(|| segments.get(start))
            .flatten()
    };
    let mut joined: Vec<usize> = Vec::new();
    for (position, &(start, end)) in ranges.iter().enumerate() {
        if end.saturating_sub(start) < 2 {
            continue;
        }
        let (Some(above), Some(below), Some(line)) = (
            single(position.checked_sub(1)),
            single(position.checked_add(1)),
            segments.get(start..end),
        ) else {
            continue;
        };
        let size = line_size(line);
        let center = line.first().map_or(0.0_f64, |segment| segment.center);
        let pitch = LINE_PITCH * size;
        let adjacent = above.center > center
            && above.center - center <= pitch
            && center > below.center
            && center - below.center <= pitch;
        let similar = line
            .iter()
            .chain([above, below])
            .all(|segment| similar_size(segment.size, size));
        let slack = ISOLATED_SLACK_EM * size;
        let x0 = line
            .iter()
            .map(|segment| segment.x0)
            .fold(f64::INFINITY, f64::min);
        let x1 = line
            .iter()
            .map(|segment| segment.x1)
            .fold(f64::NEG_INFINITY, f64::max);
        let aligned = (above.x0 - x0).abs() <= slack && (below.x0 - x0).abs() <= slack;
        let inside = aligned && x1 <= above.x1.max(below.x1) + slack;
        if adjacent && similar && inside {
            joined.push(position);
        }
    }
    for position in joined {
        let Some(range) = ranges.get_mut(position) else {
            continue;
        };
        let (start, end) = *range;
        let Some((head, rest)) = segments
            .get_mut(start..end)
            .and_then(|line| line.split_first_mut())
        else {
            continue;
        };
        for segment in rest {
            head.members.append(&mut segment.members);
            head.x1 = head.x1.max(segment.x1);
            head.y0 = head.y0.min(segment.y0);
            head.y1 = head.y1.max(segment.y1);
            head.size = head.size.max(segment.size);
            head.bold &= segment.bold;
            head.italic &= segment.italic;
        }
        range.1 = start.saturating_add(1);
    }
}

#[inline(never)]
fn build_blocks(segments: &[Segment], ranges: &[(usize, usize)]) -> Vec<Block> {
    let mut blocks: Vec<Block> = Vec::new();
    let mut active: Vec<usize> = Vec::new();
    for &(start, end) in ranges {
        let Some(line) = segments.get(start..end) else {
            continue;
        };
        let Some(first) = line.first() else {
            continue;
        };
        active.retain(|&id| {
            blocks.get(id).is_some_and(|block| {
                block.last_center - first.center <= LINE_PITCH * block.last_size
            })
        });
        let row_break = line.len() >= 2
            && line
                .iter()
                .any(|segment| (segment.x1 - segment.x0) < CELL_EM * segment.size)
            && !line.iter().all(|segment| segment.continuation);
        let targets = if row_break {
            let candidate = line_targets(&blocks, &active, line);
            let continues_columns = line.len() == 2
                && candidate.iter().all(Option::is_some)
                && candidate.iter().flatten().any(|&id| {
                    blocks.get(id).is_some_and(|block| {
                        block.segments.len() >= 2
                            && (block.x1 - block.x0) >= CELL_EM * block.last_size
                    })
                });
            if continues_columns {
                candidate
            } else {
                Vec::new()
            }
        } else {
            line_targets(&blocks, &active, line)
        };
        for (offset, segment) in line.iter().enumerate() {
            let segment_index = start.saturating_add(offset);
            let claimed = targets.get(offset).copied().flatten();
            if let Some(block) = claimed.and_then(|id| blocks.get_mut(id)) {
                block.segments.push(segment_index);
                block.x0 = block.x0.min(segment.x0);
                block.x1 = block.x1.max(segment.x1);
                block.top = block.top.max(segment.y1 - CORE_TOP * segment.size);
                block.bottom = block.bottom.min(segment.y0 + CORE_BOTTOM * segment.size);
                block.last = segment_index;
                block.last_x0 = segment.x0;
                block.last_x1 = segment.x1;
                block.last_center = segment.center;
                block.last_size = segment.size;
            } else {
                active.push(blocks.len());
                blocks.push(Block {
                    table: None,
                    segments: vec![segment_index],
                    x0: segment.x0,
                    x1: segment.x1,
                    top: segment.y1 - CORE_TOP * segment.size,
                    bottom: segment.y0 + CORE_BOTTOM * segment.size,
                    last: segment_index,
                    last_x0: segment.x0,
                    last_x1: segment.x1,
                    last_center: segment.center,
                    last_size: segment.size,
                });
            }
        }
    }
    blocks
}

fn by_start(
    blocks: &[Block],
    ids: &[usize],
    key: fn(&Block) -> (f64, f64),
    direction: Direction,
) -> Vec<usize> {
    let mut sorted: Vec<usize> = ids.to_vec();
    sort_total(
        &mut sorted,
        &|&a, &b| match (blocks.get(a), blocks.get(b)) {
            (Some(left), Some(right)) => {
                let (left_start, _) = key(left);
                let (right_start, _) = key(right);
                match direction {
                    Direction::Ascending => compare(left_start, right_start),
                    Direction::Descending => compare(right_start, left_start),
                }
            }
            _ => Ordering::Equal,
        },
    );
    sorted
}

fn cut_bands(
    blocks: &[Block],
    ids: &[usize],
    out: &mut Vec<Vec<usize>>,
    key: fn(&Block) -> (f64, f64),
    direction: Direction,
) {
    let sorted = by_start(blocks, ids, key, direction);
    let mut band: Vec<usize> = Vec::new();
    let mut frontier = match direction {
        Direction::Ascending => f64::NEG_INFINITY,
        Direction::Descending => f64::INFINITY,
    };
    for id in sorted {
        let Some(block) = blocks.get(id) else {
            continue;
        };
        let (start, end) = key(block);
        let separated = !band.is_empty()
            && match direction {
                Direction::Ascending => start >= frontier,
                Direction::Descending => start <= frontier,
            };
        if separated {
            out.push(mem::take(&mut band));
            frontier = match direction {
                Direction::Ascending => f64::NEG_INFINITY,
                Direction::Descending => f64::INFINITY,
            };
        }
        band.push(id);
        frontier = match direction {
            Direction::Ascending => frontier.max(end),
            Direction::Descending => frontier.min(end),
        };
    }
    if !band.is_empty() {
        out.push(band);
    }
}

fn flowing(blocks: &[Block], band: &[usize]) -> bool {
    band.iter()
        .filter_map(|&id| blocks.get(id))
        .any(|block| block.table.is_none() && block.segments.len() >= FLOWING_LINES)
}

const fn vertical_key(block: &Block) -> (f64, f64) {
    (block.top, block.bottom)
}

const fn horizontal_key(block: &Block) -> (f64, f64) {
    (block.x0, block.x1)
}

fn reading_order(
    blocks: &[Block],
    ids: Vec<usize>,
    depth: usize,
    cut_order: CutOrder,
    out: &mut Vec<usize>,
) {
    if ids.len() <= 1 || depth >= MAX_CUT_DEPTH {
        if ids.len() > 1 {
            let mut sorted = ids;
            sort_block_indices_reading(&mut sorted, blocks);
            out.extend(sorted);
        } else {
            out.extend(ids);
        }
        return;
    }
    let mut bands: Vec<Vec<usize>> = Vec::new();
    if matches!(cut_order, CutOrder::ColumnsFirst) {
        cut_bands(
            blocks,
            &ids,
            &mut bands,
            horizontal_key,
            Direction::Ascending,
        );
        if bands.len() < 2 || !bands.iter().all(|band| flowing(blocks, band)) {
            bands.clear();
        }
    }
    if bands.is_empty() {
        cut_bands(
            blocks,
            &ids,
            &mut bands,
            vertical_key,
            Direction::Descending,
        );
    }
    if bands.len() < 2 {
        bands.clear();
        cut_bands(
            blocks,
            &ids,
            &mut bands,
            horizontal_key,
            Direction::Ascending,
        );
    }
    if bands.len() < 2 {
        let mut sorted = ids;
        sort_block_indices_reading(&mut sorted, blocks);
        out.extend(sorted);
        return;
    }
    for band in bands {
        reading_order(blocks, band, depth.saturating_add(1), cut_order, out);
    }
}

fn write_segment(frags: &[Frag<'_>], segment: &Segment, out: &mut String) {
    let mut right_edge: Option<f64> = None;
    for &index in &segment.members {
        let Some(frag) = frags.get(index) else {
            continue;
        };
        if let Some(edge) = right_edge {
            let gap = frag.x0 - edge;
            let boundary_space = out.chars().next_back().is_none_or(char::is_whitespace)
                || frag.text.chars().next().is_none_or(char::is_whitespace);
            if gap > WORD_GAP * frag.size && !boundary_space {
                out.push(' ');
            }
        }
        out.push_str(frag.text);
        right_edge = Some(right_edge.map_or(frag.x1, |edge| edge.max(frag.x1)));
    }
}

fn is_row_line(line: &[Segment]) -> bool {
    line.len() >= 2
        && line
            .iter()
            .any(|segment| (segment.x1 - segment.x0) < CELL_EM * segment.size)
        && !line.iter().all(|segment| segment.continuation)
}

fn line_size(line: &[Segment]) -> f64 {
    line.iter().map(|segment| segment.size).fold(0.0, f64::max)
}

fn spans_of(line: &[Segment]) -> Vec<(f64, f64)> {
    line.iter()
        .map(|segment| (segment.x0, segment.x1))
        .collect()
}

fn near_size(first: f64, second: f64) -> bool {
    (first - second).abs() <= ALIGNED_SIZE * first.max(second)
}

fn is_marker(text: &str) -> bool {
    let trimmed_text = text.trim();
    let count = trimmed_text.chars().count();
    if count == 0 || count > MARKER_CHARS {
        return false;
    }
    if trimmed_text
        .chars()
        .all(|ch| matches!(ch, '•' | '●' | '▪' | '*' | '-' | '–' | '—' | '§'))
    {
        return true;
    }
    trimmed_text.ends_with(['.', ')', ':'])
        && trimmed_text
            .chars()
            .all(|ch| ch.is_alphanumeric() || matches!(ch, '.' | '(' | ')' | ':' | '°' | 'º'))
}

fn is_list(cells: &[Cell], columns: usize) -> bool {
    let Some(last) = columns.checked_sub(1) else {
        return false;
    };
    let mut markers = 0_usize;
    for cell in cells.iter().filter(|cell| widen(cell.col) != last) {
        let Some(first) = cell.text.lines().next() else {
            continue;
        };
        if !is_marker(first) {
            return false;
        }
        markers = markers.saturating_add(1);
    }
    markers >= 2
}

fn flows_into(upper: &str, lower: &str) -> bool {
    let above = upper.lines().next_back().unwrap_or_default().trim_end();
    let below = lower.lines().next().unwrap_or_default().trim_start();
    let mut tail = above.chars().rev();
    let (Some(last), Some(first)) = (tail.next(), below.chars().next()) else {
        return false;
    };
    let hyphenated = last == '-' && tail.next().is_some_and(char::is_alphabetic);
    first.is_lowercase() && (hyphenated || last.is_alphabetic() || last == ',')
}

fn prose_columns(cells: &[Cell], columns: usize) -> bool {
    let filled = cells
        .iter()
        .filter(|cell| !cell.text.trim().is_empty())
        .count();
    if columns < 2 || filled.saturating_mul(20) < cells.len().saturating_mul(17) {
        return false;
    }
    let mut strong_flowing = 0_usize;
    let mut long_flowing = 0_usize;
    for column in 0..columns {
        let mut pairs = 0_usize;
        let mut joins = 0_usize;
        let mut col_chars = 0_usize;
        let mut col_filled = 0_usize;
        let texts = cells
            .iter()
            .skip(column)
            .step_by(columns)
            .map(|cell| cell.text.as_str());
        for text in texts.clone() {
            let trimmed = text.trim();
            if !trimmed.is_empty() {
                col_filled = col_filled.saturating_add(1);
                col_chars = col_chars.saturating_add(trimmed.chars().count());
            }
        }
        for (upper, lower) in texts.clone().zip(texts.skip(1)) {
            if upper.trim().is_empty() || lower.trim().is_empty() {
                continue;
            }
            pairs = pairs.saturating_add(1);
            if flows_into(upper, lower) {
                joins = joins.saturating_add(1);
            }
        }
        if joins >= PROSE_JOINS && joins.saturating_mul(5) >= pairs.saturating_mul(2) {
            strong_flowing = strong_flowing.saturating_add(1);
        }
        if columns == 2 && pairs >= 1 && joins >= 1 && col_chars >= col_filled.saturating_mul(60) {
            long_flowing = long_flowing.saturating_add(1);
        }
    }
    strong_flowing >= 2 || long_flowing >= 2
}

fn line_slice<'seg>(
    segments: &'seg [Segment],
    ranges: &[(usize, usize)],
    index: usize,
) -> Option<&'seg [Segment]> {
    let &(start, end) = ranges.get(index)?;
    segments.get(start..end)
}

fn truncate_unmappable(
    rows: &mut Vec<Vec<usize>>,
    columns: &[(f64, f64)],
    segments: &[Segment],
    ranges: &[(usize, usize)],
) {
    let mappable = |line: usize| {
        line_slice(segments, ranges, line).is_some_and(|line_segs| {
            line_segs
                .iter()
                .all(|segment| column_of(columns, segment.x0, segment.x1).is_some())
        })
    };
    let Some((row_index, cut)) = rows.iter().enumerate().find_map(|(row_index, row)| {
        row.iter()
            .position(|&line| !mappable(line))
            .map(|cut| (row_index, cut))
    }) else {
        return;
    };
    let keep = if cut == 0 {
        row_index
    } else {
        row_index.saturating_add(1)
    };
    rows.truncate(keep);
    if let Some(row) = rows.get_mut(row_index) {
        row.truncate(cut);
    }
}

fn aligned_cells(
    frags: &[Frag<'_>],
    rows: &[Vec<usize>],
    columns: &[(f64, f64)],
    segments: &[Segment],
    ranges: &[(usize, usize)],
) -> (Vec<Cell>, [f64; 4]) {
    let mut cells: Vec<Cell> = Vec::with_capacity(rows.len().saturating_mul(columns.len()));
    let mut bounds = [
        f64::INFINITY,
        f64::INFINITY,
        f64::NEG_INFINITY,
        f64::NEG_INFINITY,
    ];
    for (row_index, lines) in rows.iter().enumerate() {
        let (mut top, mut bottom) = (f64::NEG_INFINITY, f64::INFINITY);
        for segment in lines
            .iter()
            .filter_map(|&line| line_slice(segments, ranges, line))
            .flatten()
        {
            top = top.max(segment.y1);
            bottom = bottom.min(segment.y0);
        }
        let slot = cells.len();
        for (column_index, &(left, right)) in columns.iter().enumerate() {
            cells.push(Cell {
                row: u32::try_from(row_index).unwrap_or(u32::MAX),
                col: u32::try_from(column_index).unwrap_or(u32::MAX),
                row_span: 1,
                col_span: 1,
                page_index: 0,
                bbox: [left, bottom, right, top],
                text: String::new(),
            });
        }
        for segment in lines
            .iter()
            .filter_map(|&line| line_slice(segments, ranges, line))
            .flatten()
        {
            let Some(column) = column_of(columns, segment.x0, segment.x1) else {
                continue;
            };
            if let Some(cell) = cells.get_mut(slot.saturating_add(column)) {
                if !cell.text.is_empty() {
                    cell.text.push('\n');
                }
                write_segment(frags, segment, &mut cell.text);
            }
        }
        bounds[1] = bounds[1].min(bottom);
        bounds[3] = bounds[3].max(top);
    }
    bounds[0] = columns.first().map_or(0.0_f64, |column| column.0);
    bounds[2] = columns.last().map_or(0.0_f64, |column| column.1);
    (cells, bounds)
}

fn has_word(text: &str) -> bool {
    let mut run = 0_usize;
    for ch in text.chars() {
        if ch.is_alphabetic() {
            run = run.saturating_add(1);
            if run >= 2 {
                return true;
            }
        } else {
            run = 0;
        }
    }
    false
}

fn roman_page_value(text: &str) -> Option<u32> {
    if text.is_empty() || text.len() > 6 {
        return None;
    }
    let mut total = 0_u32;
    let mut previous = 0_u32;
    for ch in text.chars().rev() {
        let value = match ch {
            'i' => 1,
            'v' => 5,
            'x' => 10,
            'l' => 50,
            'c' => 100,
            _ => return None,
        };
        if value < previous {
            total = total.checked_sub(value)?;
        } else {
            total = total.saturating_add(value);
        }
        previous = value;
    }
    (total > 0 && total <= 200).then_some(total)
}

fn page_number_value(text: &str) -> Option<(bool, u32)> {
    let trimmed = text.trim();
    if trimmed.is_empty() || trimmed.len() > 6 {
        return None;
    }
    if trimmed.bytes().all(|byte| byte.is_ascii_digit()) {
        let value = trimmed.parse::<u32>().ok()?;
        return (value > 0 && value <= 2500).then_some((false, value));
    }
    roman_page_value(trimmed).map(|value| (true, value))
}

fn is_toc(cells: &[Cell], columns: usize) -> bool {
    if columns != 2 {
        return false;
    }
    let rows = cells.len().checked_div(columns).unwrap_or(0);
    if rows < 3 {
        return false;
    }
    let Some(first_page) = cells.get(1).and_then(|cell| page_number_value(&cell.text)) else {
        return false;
    };
    let mut prev = first_page;
    let mut page_hits = 0_usize;
    let mut title_hits = 0_usize;
    let mut resets = 0_usize;
    for row in 0..rows {
        let left = cells
            .get(row.saturating_mul(2))
            .map_or("", |cell| cell.text.trim());
        let right = cells
            .get(row.saturating_mul(2).saturating_add(1))
            .map_or("", |cell| cell.text.trim());
        if has_word(left) {
            title_hits = title_hits.saturating_add(1);
        }
        if let Some(current) = page_number_value(right) {
            if row > 0 {
                if current.0 == prev.0 {
                    if current.1 < prev.1 {
                        return false;
                    }
                } else if prev.0 && !current.0 && resets == 0 {
                    resets = 1;
                } else {
                    return false;
                }
            }
            prev = current;
            page_hits = page_hits.saturating_add(1);
        }
    }
    page_hits >= 3
        && page_hits.saturating_mul(5) >= rows.saturating_mul(4)
        && title_hits.saturating_mul(5) >= rows.saturating_mul(4)
}

fn is_sparse_chart(cells: &[Cell], rows: usize, columns: usize) -> bool {
    let total = cells.len();
    if total == 0 {
        return true;
    }
    let filled = cells
        .iter()
        .filter(|cell| !cell.text.trim().is_empty())
        .count();
    let worded = cells.iter().filter(|cell| has_word(&cell.text)).count();
    if total >= 12 && filled.saturating_mul(3) < total && worded.saturating_mul(4) < filled.max(1) {
        return true;
    }
    rows >= 3
        && columns >= 3
        && filled.saturating_mul(2) < total
        && worded == 0
        && cells
            .iter()
            .all(|cell| cell.text.trim().chars().count() <= 6)
}

fn nearest_column(columns: &[(f64, f64)], x: f64) -> Option<usize> {
    columns
        .iter()
        .enumerate()
        .map(|(index, &(x0, x1))| {
            let distance = if x < x0 {
                x0 - x
            } else if x > x1 {
                x - x1
            } else {
                0.0_f64
            };
            (index, distance)
        })
        .min_by(|a, b| a.1.total_cmp(&b.1))
        .map(|(index, _)| index)
}

fn project_segment_tokens(
    frags: &[Frag<'_>],
    segment: &Segment,
    columns: &[(f64, f64)],
) -> Vec<(usize, String)> {
    let mut mapped: Vec<(usize, String)> = Vec::new();
    for &id in &segment.members {
        let Some(frag) = frags.get(id) else {
            continue;
        };
        let trimmed = frag.text.trim();
        let total = trimmed.len();
        if total == 0 {
            continue;
        }
        let span = frag.x1 - frag.x0;
        let mut cursor = 0_usize;
        while let Some(rest) = trimmed.get(cursor..) {
            let lead = rest.len().saturating_sub(rest.trim_start().len());
            cursor = cursor.saturating_add(lead);
            let Some(tail) = trimmed.get(cursor..) else {
                break;
            };
            if tail.is_empty() {
                break;
            }
            let word_len = tail.find(char::is_whitespace).unwrap_or(tail.len());
            let word = tail.get(..word_len).unwrap_or_default();
            let mid = usize_to_f64(cursor) + usize_to_f64(word_len) * 0.5_f64;
            let cx = frag.x0 + span * (mid / usize_to_f64(total));
            if let Some(col) = nearest_column(columns, cx) {
                if let Some(last) = mapped.last_mut()
                    && last.0 == col
                {
                    last.1.push(' ');
                    last.1.push_str(word);
                } else {
                    mapped.push((col, word.to_owned()));
                }
            }
            cursor = cursor.saturating_add(word_len);
        }
    }
    mapped
}

fn header_caption_like(text: &str) -> bool {
    let mut words = text.split_whitespace();
    let Some(first) = words.next() else {
        return false;
    };
    let folded = fold_string(first.trim_end_matches(':'));
    matches!(
        folded.as_str(),
        "table" | "figure" | "fig." | "tabela" | "figura" | "quadro" | "diagram" | "chart"
    )
}

fn append_col_text(texts: &mut [String], col: usize, piece: &str, count: &mut usize) {
    if let Some(slot) = texts.get_mut(col) {
        if slot.is_empty() {
            *count = count.saturating_add(1);
        } else {
            slot.push(' ');
        }
        slot.push_str(piece);
    }
}

fn prepend_header_row(
    cells: &mut Vec<Cell>,
    columns: &[(f64, f64)],
    texts: Vec<String>,
    bottom: f64,
    top: f64,
) {
    for cell in cells.iter_mut() {
        cell.row = cell.row.saturating_add(1);
    }
    let mut prefix: Vec<Cell> = Vec::with_capacity(columns.len().saturating_add(cells.len()));
    for (col_index, (&(left, right), text)) in columns.iter().zip(texts).enumerate() {
        prefix.push(Cell {
            row: 0,
            col: u32::try_from(col_index).unwrap_or(u32::MAX),
            row_span: 1,
            col_span: 1,
            page_index: 0,
            bbox: [left, bottom, right, top],
            text,
        });
    }
    prefix.append(cells);
    *cells = prefix;
}

#[inline(never)]
fn prepend_aligned_header(
    frags: &[Frag<'_>],
    header_line: &[Segment],
    first_line: &[Segment],
    columns: &[(f64, f64)],
    base_size: f64,
    cells: &mut Vec<Cell>,
    bounds: &mut [f64; 4],
) -> bool {
    let (Some(header_first), Some(row_first)) = (header_line.first(), first_line.first()) else {
        return false;
    };
    let gap = header_first.center - row_first.center;
    if gap <= 0.0_f64 || gap > ROW_GAP * base_size || !near_size(base_size, line_size(header_line))
    {
        return false;
    }
    let h_x0 = header_line
        .iter()
        .map(|segment| segment.x0)
        .fold(f64::INFINITY, f64::min);
    let h_x1 = header_line
        .iter()
        .map(|segment| segment.x1)
        .fold(f64::NEG_INFINITY, f64::max);
    let (Some(&(first_c0, first_c1)), Some(&(last_c0, _))) = (columns.first(), columns.last())
    else {
        return false;
    };
    if h_x0 > first_c1 + base_size
        || h_x1 < last_c0 - base_size
        || h_x0 < first_c0 - 3.0_f64 * base_size
    {
        return false;
    }
    let first_text = header_first
        .members
        .first()
        .and_then(|&id| frags.get(id))
        .map_or("", |frag| frag.text.trim_start());
    let last_text = header_line
        .last()
        .and_then(|seg| seg.members.last())
        .and_then(|&id| frags.get(id))
        .map_or("", |frag| frag.text.trim_end());
    if first_text.is_empty()
        || header_caption_like(first_text)
        || last_text.ends_with(['.', '!', '?'])
    {
        return false;
    }
    let mut texts: Vec<String> = vec![String::new(); columns.len()];
    let mut hits = 0_usize;
    for segment in header_line {
        if let Some(col) = column_of(columns, segment.x0, segment.x1) {
            let mut piece = String::new();
            write_segment(frags, segment, &mut piece);
            append_col_text(&mut texts, col, &piece, &mut hits);
        } else {
            for (col, text) in project_segment_tokens(frags, segment, columns) {
                append_col_text(&mut texts, col, &text, &mut hits);
            }
        }
    }
    let min_hits = if columns.len() >= 3 {
        columns.len().div_ceil(2)
    } else {
        2
    };
    if hits < min_hits {
        return false;
    }
    let top = header_line
        .iter()
        .map(|segment| segment.y1)
        .fold(f64::NEG_INFINITY, f64::max);
    let bottom = header_line
        .iter()
        .map(|segment| segment.y0)
        .fold(f64::INFINITY, f64::min);
    prepend_header_row(cells, columns, texts, bottom, top);
    bounds[3] = bounds[3].max(top);
    true
}

fn row_column_bold(line: &[Segment], columns: &[(f64, f64)]) -> Vec<bool> {
    let mut col_bold = vec![false; columns.len()];
    for segment in line {
        if let Some(col) = column_of(columns, segment.x0, segment.x1)
            && let Some(slot) = col_bold.get_mut(col)
        {
            *slot = segment.bold;
        }
    }
    col_bold
}

fn is_multi_col_wrap(
    frags: &[Frag<'_>],
    line: &[Segment],
    rows: &[Vec<usize>],
    columns: &[(f64, f64)],
    col_bold: &[bool],
    segments: &[Segment],
    ranges: &[(usize, usize)],
) -> bool {
    let prev_has_col0 = rows.last().is_some_and(|prev_row| {
        prev_row.iter().any(|&prev_line_idx| {
            line_slice(segments, ranges, prev_line_idx).is_some_and(|prev_segs| {
                prev_segs
                    .iter()
                    .any(|seg| column_of(columns, seg.x0, seg.x1) == Some(0))
            })
        })
    });
    if !prev_has_col0 {
        return false;
    }
    let mut used_wrap: Vec<usize> = Vec::new();
    let cols_ok = line.iter().all(|seg| {
        let col = column_of(columns, seg.x0, seg.x1);
        let fresh = col.is_some_and(|c| c > 0 && !used_wrap.contains(&c));
        if let Some(c) = col {
            used_wrap.push(c);
        }
        let bold_ok = !seg.bold || col.and_then(|c| col_bold.get(c).copied()).unwrap_or(false);
        fresh && bold_ok
    });
    cols_ok
        && rows
            .last()
            .and_then(|row| row.last())
            .and_then(|&idx| line_slice(segments, ranges, idx))
            .is_some_and(|prev_segs| {
                prev_segs.iter().any(|seg| {
                    column_of(columns, seg.x0, seg.x1).is_some_and(|c| used_wrap.contains(&c))
                        && seg
                            .members
                            .last()
                            .and_then(|&id| frags.get(id))
                            .is_some_and(|frag| !frag.text.trim_end().ends_with(['.', '!', '?']))
                })
            })
}

fn line_wraps_row(
    line: &[Segment],
    columns: &[(f64, f64)],
    col_bold: &[bool],
    gap: f64,
    base_size: f64,
    size: f64,
) -> bool {
    if gap > WRAP_GAP * base_size || !near_size(base_size, size) {
        return false;
    }
    let mut used: Vec<usize> = Vec::new();
    line.iter().all(|segment| {
        let column = column_of(columns, segment.x0, segment.x1);
        let fresh = column.is_some_and(|inner_column| !used.contains(&inner_column));
        if let Some(found) = column {
            used.push(found);
        }
        let bold_ok = !segment.bold
            || column
                .and_then(|found| col_bold.get(found).copied())
                .unwrap_or(false);
        fresh && bold_ok
    })
}

#[inline(never)]
fn aligned_tables(
    frags: &[Frag<'_>],
    segments: &[Segment],
    ranges: &[(usize, usize)],
) -> (Vec<Table>, Vec<bool>) {
    let mut tables: Vec<Table> = Vec::new();
    let mut consumed = vec![false; ranges.len()];
    let mut index = 0_usize;
    while let Some(first) = line_slice(segments, ranges, index) {
        if !is_row_line(first) {
            index = index.saturating_add(1);
            continue;
        }
        let Some(mut columns) = merge_row(&[], &spans_of(first)) else {
            index = index.saturating_add(1);
            continue;
        };
        let base_size = line_size(first);
        let mut rows: Vec<Vec<usize>> = vec![vec![index]];
        let mut col_bold = row_column_bold(first, &columns);
        let mut last = index;
        let mut next = index.saturating_add(1);
        while let (Some(line), Some(previous)) = (
            line_slice(segments, ranges, next),
            line_slice(segments, ranges, last),
        ) {
            let gap = previous.first().map_or(0.0_f64, |segment| segment.center)
                - line.first().map_or(0.0_f64, |segment| segment.center);
            let size = line_size(line);
            if is_row_line(line) {
                if gap > ROW_GAP * base_size || !near_size(base_size, size) {
                    break;
                }
                if gap <= 1.35_f64 * base_size
                    && is_multi_col_wrap(frags, line, &rows, &columns, &col_bold, segments, ranges)
                {
                    if let Some(row) = rows.last_mut() {
                        row.push(next);
                    }
                } else {
                    let Some(merged) = merge_row(&columns, &spans_of(line)) else {
                        break;
                    };
                    columns = merged;
                    col_bold = row_column_bold(line, &columns);
                    rows.push(vec![next]);
                }
            } else if line_wraps_row(line, &columns, &col_bold, gap, base_size, size) {
                if let Some(row) = rows.last_mut() {
                    row.push(next);
                }
            } else {
                break;
            }
            last = next;
            next = next.saturating_add(1);
        }
        truncate_unmappable(&mut rows, &columns, segments, ranges);
        if let Some(&end) = rows.last().and_then(|row| row.last()) {
            last = end;
        }
        let accepted = rows.len() >= 3 || (rows.len() == 2 && columns.len() >= 3);
        if !accepted {
            index = index.saturating_add(1);
            continue;
        }
        let (mut cells, mut bounds) = aligned_cells(frags, &rows, &columns, segments, ranges);
        if is_list(&cells, columns.len())
            || prose_columns(&cells, columns.len())
            || is_toc(&cells, columns.len())
            || is_sparse_chart(&cells, rows.len(), columns.len())
        {
            index = last.saturating_add(1);
            continue;
        }
        let (start_index, total_rows) = if let Some(prev_index) = index.checked_sub(1)
            && !consumed.get(prev_index).copied().unwrap_or(true)
            && let Some(header_line) = line_slice(segments, ranges, prev_index)
            && prepend_aligned_header(
                frags,
                header_line,
                first,
                &columns,
                base_size,
                &mut cells,
                &mut bounds,
            ) {
            (prev_index, rows.len().saturating_add(1))
        } else {
            (index, rows.len())
        };
        let header_line = line_slice(segments, ranges, start_index).unwrap_or(first);
        let second_line = if start_index < index {
            Some(first)
        } else {
            rows.get(1)
                .and_then(|row| row.first())
                .and_then(|&line| line_slice(segments, ranges, line))
        };
        let header_emphasized = header_line.iter().all(|segment| segment.bold)
            && second_line.is_some_and(|second| second.iter().any(|segment| !segment.bold));
        tables.push(Table {
            page_index: 0,
            header_emphasized,
            row_axis_x: false,
            last_page_index: 0,
            edges: TableEdges::default(),
            bbox: bounds,
            ruled: false,
            rows: u32::try_from(total_rows).unwrap_or(u32::MAX),
            cols: u32::try_from(columns.len()).unwrap_or(u32::MAX),
            columns,
            cells,
        });
        for flag in consumed
            .iter_mut()
            .take(last.saturating_add(1))
            .skip(start_index)
        {
            *flag = true;
        }
        index = last.saturating_add(1);
    }
    (tables, consumed)
}

fn cell_text(frags: &[Frag<'_>]) -> String {
    match frags {
        [] => return String::new(),
        [only] => return only.text.replace("\n\n", "\n"),
        [_, _, ..] => {}
    }
    let mut sink = PoolOut::default();
    let mode = Mode {
        markdown: false,
        aligned: false,
        text: true,
    };
    let context = Context {
        extent: None,
        links: &[],
        mode,
    };
    layout_pool(frags, &[], context, &mut sink);
    assemble(&sink.pieces, &Vec::new(), 0).replace("\n\n", "\n")
}

fn emit_single_ruled_row(
    grid: &Grid,
    row_index: usize,
    row_cells: &[(usize, usize, &[Frag<'_>])],
    out_row_start: usize,
    out: &mut Vec<Cell>,
) -> usize {
    for &(col_span, col, inside) in row_cells {
        let shape = GridCell {
            row: row_index,
            col,
            row_span: 1,
            col_span,
        };
        out.push(Cell {
            row: u32::try_from(out_row_start).unwrap_or(u32::MAX),
            col: u32::try_from(col).unwrap_or(u32::MAX),
            row_span: 1,
            col_span: u32::try_from(col_span).unwrap_or(1),
            page_index: 0,
            bbox: grid.cell_rect(shape),
            text: cell_text(inside),
        });
    }
    1
}

#[inline(never)]
fn expand_ruled_band(
    grid: &Grid,
    row_index: usize,
    row_cells: &[(usize, usize, &[Frag<'_>])],
    out_row_start: usize,
    out: &mut Vec<Cell>,
) -> usize {
    let cols = grid.cols();
    if cols < 2 || row_cells.len() != cols || row_cells.iter().any(|&(span, _, _)| span != 1) {
        return emit_single_ruled_row(grid, row_index, row_cells, out_row_start, out);
    }
    let mut tagged: Vec<(usize, Frag<'_>)> = Vec::new();
    for &(_, col, inside) in row_cells {
        for &frag in inside {
            tagged.push((col, frag));
        }
    }
    let flat: Vec<Frag<'_>> = tagged.iter().map(|&(_, frag)| frag).collect();
    let visual = cluster_lines(&flat);
    if visual.len() < 2 {
        return emit_single_ruled_row(grid, row_index, row_cells, out_row_start, out);
    }
    let mut sub_rows: Vec<(Vec<Vec<Frag<'_>>>, f64, f64)> = Vec::new();
    let mut prev_center = f64::INFINITY;
    let mut multi_col_rows = 0_usize;
    for line in &visual {
        let mut by_col: Vec<Vec<Frag<'_>>> = vec![Vec::new(); cols];
        let mut populated = 0_usize;
        for &member in &line.members {
            if let Some(&(col, frag)) = tagged.get(member)
                && let Some(slot) = by_col.get_mut(col)
            {
                if slot.is_empty() {
                    populated = populated.saturating_add(1);
                }
                slot.push(frag);
            }
        }
        let gap = prev_center - line.center;
        let flows = sub_rows.last().is_some_and(|(prev_cols, _, _)| {
            by_col.iter().enumerate().any(|(c, next_frags)| {
                next_frags.first().is_some_and(|next_first| {
                    prev_cols
                        .get(c)
                        .and_then(|prev_frags| prev_frags.last())
                        .is_some_and(|prev_last| flows_into(prev_last.text, next_first.text))
                })
            })
        });
        let starts_new = if sub_rows.is_empty() {
            true
        } else if populated >= 2 {
            gap > 1.42_f64 * line.size && !flows
        } else {
            gap > 1.75_f64 * line.size && !flows
        };
        if starts_new {
            if populated >= 2 {
                multi_col_rows = multi_col_rows.saturating_add(1);
            }
            sub_rows.push((by_col, line.center, line.size));
        } else if let Some((last_cols, _, _)) = sub_rows.last_mut() {
            for (slot, mut incoming) in last_cols.iter_mut().zip(by_col) {
                slot.append(&mut incoming);
            }
        }
        prev_center = line.center;
    }
    if sub_rows.len() < 3 || multi_col_rows < 3 {
        return emit_single_ruled_row(grid, row_index, row_cells, out_row_start, out);
    }
    let count = sub_rows.len();
    for (offset, (cols_frags, center, size)) in sub_rows.into_iter().enumerate() {
        let top = cols_frags
            .iter()
            .flatten()
            .map(|frag| frag.y1)
            .fold(center + size * 0.5_f64, f64::max);
        let bottom = cols_frags
            .iter()
            .flatten()
            .map(|frag| frag.y0)
            .fold(center - size * 0.5_f64, f64::min);
        for (col, frags_in) in cols_frags.iter().enumerate() {
            let left = grid.xs.get(col).copied().unwrap_or(0.0_f64);
            let right = grid.xs.get(col.saturating_add(1)).copied().unwrap_or(left);
            out.push(Cell {
                row: u32::try_from(out_row_start.saturating_add(offset)).unwrap_or(u32::MAX),
                col: u32::try_from(col).unwrap_or(u32::MAX),
                row_span: 1,
                col_span: 1,
                page_index: 0,
                bbox: [left, bottom, right, top],
                text: cell_text(frags_in),
            });
        }
    }
    count
}

fn strip_empty_edge_columns(cells: &mut Vec<Cell>, columns: &mut Vec<(f64, f64)>) {
    while columns.len() > 2 {
        let last_col = columns.len().saturating_sub(1);
        let last_empty = cells.iter().all(|cell| {
            let col = widen(cell.col);
            let span = widen(cell.col_span);
            if col == last_col {
                cell.text.trim().is_empty()
            } else {
                col.saturating_add(span) <= last_col || span > 1
            }
        });
        if !last_empty {
            break;
        }
        cells.retain(|cell| widen(cell.col) != last_col);
        for cell in cells.iter_mut() {
            let col = widen(cell.col);
            let span = widen(cell.col_span);
            if col.saturating_add(span) > last_col {
                cell.col_span = u32::try_from(last_col.saturating_sub(col).max(1)).unwrap_or(1);
            }
        }
        let _: Option<(f64, f64)> = columns.pop();
    }
}

#[inline(never)]
fn prepend_ruled_header(
    rest: &mut Vec<Frag<'_>>,
    columns: &[(f64, f64)],
    cells: &mut Vec<Cell>,
    total_rows: &mut usize,
    bbox: &mut [f64; 4],
) {
    let cols = columns.len();
    if cols < 2 {
        return;
    }
    let [gx0, _, gx1, gtop] = *bbox;
    let mut texts = vec![String::new(); cols];
    let mut distinct = 0_usize;
    let mut picked: Vec<usize> = Vec::new();
    let mut min_c = f64::INFINITY;
    let mut max_c = f64::NEG_INFINITY;
    let mut top = gtop;
    let mut bottom = gtop;
    let mut size = 0.0_f64;
    for (idx, frag) in rest.iter().enumerate() {
        let cx = f64::midpoint(frag.x0, frag.x1);
        let cy = f64::midpoint(frag.y0, frag.y1);
        if cy <= gtop
            || cy > gtop + 2.5_f64 * frag.size.max(10.0_f64)
            || cx < gx0 - 4.0_f64
            || cx > gx1 + 4.0_f64
        {
            continue;
        }
        let Some(col) = columns
            .iter()
            .position(|&(left, right)| frag.x0 >= left - 4.0_f64 && frag.x1 <= right + 4.0_f64)
        else {
            return;
        };
        if picked.is_empty() && header_caption_like(frag.text.trim()) {
            return;
        }
        min_c = min_c.min(cy);
        max_c = max_c.max(cy);
        size = size.max(frag.size);
        top = top.max(frag.y1);
        bottom = bottom.min(frag.y0);
        append_col_text(&mut texts, col, frag.text.trim(), &mut distinct);
        picked.push(idx);
    }
    if picked.len() < 2
        || max_c - min_c > SAME_LINE * size
        || distinct < 2
        || distinct.saturating_mul(2) < cols
    {
        return;
    }
    prepend_header_row(cells, columns, texts, bottom, top);
    *total_rows = total_rows.saturating_add(1);
    bbox[3] = bbox[3].max(top);
    let mut pos = 0_usize;
    rest.retain(|_| {
        let keep = !picked.contains(&pos);
        pos = pos.saturating_add(1);
        keep
    });
}

#[inline(never)]
fn convert_ruled_grid(grid: &Grid, cells: &[Vec<Frag<'_>>]) -> (Vec<Cell>, usize) {
    let mut converted: Vec<Cell> = Vec::with_capacity(grid.cells.len());
    let mut row_cursor = 0_usize;
    for row in 0..grid.rows() {
        let touches_span = grid.cells.iter().any(|shape| {
            shape.row_span > 1 && shape.row <= row && row < shape.row.saturating_add(shape.row_span)
        });
        if row == 0 || touches_span {
            for (shape, inside) in grid
                .cells
                .iter()
                .zip(cells)
                .filter(|(shape, _)| shape.row == row)
            {
                converted.push(Cell {
                    row: u32::try_from(row_cursor).unwrap_or(u32::MAX),
                    col: u32::try_from(shape.col).unwrap_or(u32::MAX),
                    row_span: u32::try_from(shape.row_span).unwrap_or(1),
                    col_span: u32::try_from(shape.col_span).unwrap_or(1),
                    page_index: 0,
                    bbox: grid.cell_rect(*shape),
                    text: cell_text(inside),
                });
            }
            row_cursor = row_cursor.saturating_add(1);
        } else {
            let band: Vec<(usize, usize, &[Frag<'_>])> = grid
                .cells
                .iter()
                .zip(cells)
                .filter(|(shape, _)| shape.row == row)
                .map(|(shape, inside)| (shape.col_span, shape.col, inside.as_slice()))
                .collect();
            let added = expand_ruled_band(grid, row, &band, row_cursor, &mut converted);
            row_cursor = row_cursor.saturating_add(added);
        }
    }
    (converted, row_cursor)
}

#[inline(never)]
fn ruled_tables<'data>(
    frags: &[Frag<'data>],
    rulings: &[Rule],
) -> Option<(Vec<Frag<'data>>, Vec<Table>)> {
    let grids = ruled_grids(rulings);
    if grids.is_empty() {
        return None;
    }
    let mut members: Vec<Vec<Vec<Frag<'data>>>> = grids
        .iter()
        .map(|grid| vec![Vec::new(); grid.cells.len()])
        .collect();
    let mut rest: Vec<Frag<'data>> = Vec::new();
    for frag in frags {
        let (cx, cy) = (
            f64::midpoint(frag.x0, frag.x1),
            f64::midpoint(frag.y0, frag.y1),
        );
        let home = grids
            .iter()
            .enumerate()
            .find_map(|(grid, shape)| shape.locate(cx, cy).map(|cell| (grid, cell)));
        match home.and_then(|(grid, cell)| {
            let cells = members.get_mut(grid)?;
            cells.get_mut(cell)
        }) {
            Some(cell) => cell.push(*frag),
            None => rest.push(*frag),
        }
    }
    let mut tables = Vec::new();
    for (grid, cells) in grids.iter().zip(members) {
        let filled = cells.iter().filter(|cell| !cell.is_empty()).count();
        let min_filled = if grid.cols() == 1 {
            3
        } else {
            MIN_FILLED_CELLS
        };
        if filled < min_filled {
            rest.extend(cells.into_iter().flatten());
            continue;
        }
        let (mut converted, mut total_rows) = convert_ruled_grid(grid, &cells);
        if is_sparse_chart(&converted, total_rows, grid.cols()) {
            rest.extend(cells.into_iter().flatten());
            continue;
        }
        let mut columns: Vec<(f64, f64)> = grid
            .xs
            .iter()
            .copied()
            .zip(grid.xs.iter().copied().skip(1))
            .collect();
        let mut bbox = grid.bounds();
        prepend_ruled_header(
            &mut rest,
            &columns,
            &mut converted,
            &mut total_rows,
            &mut bbox,
        );
        strip_empty_edge_columns(&mut converted, &mut columns);
        let styled_row = |row| {
            let mut glyphs = grid
                .cells
                .iter()
                .zip(&cells)
                .skip_while(|(shape, _)| shape.row < row)
                .take_while(|(shape, _)| shape.row == row)
                .flat_map(|(_, in_cell)| in_cell.iter())
                .peekable();
            glyphs.peek().is_some() && glyphs.all(|frag| frag.bold)
        };
        let header_emphasized = styled_row(0) && !styled_row(1);
        tables.push(Table {
            page_index: 0,
            header_emphasized,
            row_axis_x: false,
            last_page_index: 0,
            edges: TableEdges::default(),
            bbox,
            ruled: true,
            rows: u32::try_from(total_rows).unwrap_or(u32::MAX),
            cols: u32::try_from(columns.len()).unwrap_or(u32::MAX),
            columns,
            cells: converted,
        });
    }
    Some((rest, tables))
}

fn split_table_segments(frags: &[Frag<'_>], line: &Line) -> Vec<Segment> {
    let mut out = Vec::new();
    split_segments_with(frags, line, Some(TABLE_CELL_GAP), &mut out);
    out
}

fn infer_table_columns(rows: &[Vec<Segment>]) -> Vec<(f64, f64)> {
    let multi: Vec<&[Segment]> = rows
        .iter()
        .filter(|row| row.len() >= 2)
        .map(Vec::as_slice)
        .collect();
    if multi.is_empty() {
        return Vec::new();
    }
    let max_cols = multi.iter().map(|row| row.len()).max().unwrap_or(0);
    let mut intervals: Vec<(f64, f64)> = Vec::new();
    let use_max_only =
        max_cols >= 3 && multi.iter().filter(|row| row.len() == max_cols).count() >= 1;
    for row in &multi {
        if use_max_only && row.len().saturating_mul(2) < max_cols {
            continue;
        }
        for segment in *row {
            intervals.push((segment.x0, segment.x1));
        }
    }
    sort_total(&mut intervals, &|a, b| a.0.total_cmp(&b.0));
    let mut columns: Vec<(f64, f64)> = Vec::new();
    for (x0, x1) in intervals {
        if let Some(last) = columns.last_mut()
            && x0 <= last.1 + 1.0_f64
        {
            last.1 = last.1.max(x1);
        } else {
            columns.push((x0, x1));
        }
    }
    columns
}

fn is_prose_band(frags: &[Frag<'_>], lines: &[Line], box_width: f64) -> bool {
    let mut prev: Option<(&str, bool)> = None;
    let mut flowing_wide = 0_usize;
    for (idx, line) in lines.iter().enumerate() {
        let (Some(&first_id), Some(&last_id)) = (line.members.first(), line.members.last()) else {
            continue;
        };
        let (Some(first), Some(last)) = (frags.get(first_id), frags.get(last_id)) else {
            continue;
        };
        if idx == 0 && header_caption_like(first.text.trim()) {
            return true;
        }
        let width = last.x1 - first.x0;
        let chars: usize = line
            .members
            .iter()
            .filter_map(|&id| frags.get(id))
            .map(|frag| frag.text.len())
            .fold(0_usize, usize::saturating_add);
        if let Some((upper, wide)) = prev
            && wide
            && flows_into(upper, first.text)
        {
            flowing_wide = flowing_wide.saturating_add(1);
        }
        prev = Some((last.text, width >= box_width * 0.72_f64 && chars >= 45));
    }
    flowing_wide >= 2
}

fn rule_between(ys: &[f64], upper_y: f64, lower_y: f64) -> bool {
    ys.iter()
        .skip(1)
        .any(|&rule_y| rule_y < upper_y && rule_y > lower_y)
}

fn frags_in_box<'data>(frags: &[Frag<'data>], bbox: [f64; 4]) -> Vec<Frag<'data>> {
    let [x0, y0, x1, y1] = bbox;
    frags
        .iter()
        .copied()
        .filter(|frag| {
            let cx = f64::midpoint(frag.x0, frag.x1);
            let cy = f64::midpoint(frag.y0, frag.y1);
            cx >= x0 - 4.0_f64 && cx <= x1 + 4.0_f64 && cy >= y0 - 2.0_f64 && cy <= y1 + 2.0_f64
        })
        .collect()
}

#[inline(never)]
fn build_single_col_booktabs(inside: &[Frag<'_>], x0: f64, x1: f64, ys: &[f64]) -> Option<Table> {
    if ys.len() < 3 {
        return None;
    }
    let (&y_top, &y_bot) = (ys.first()?, ys.last()?);
    let mut band_cells: Vec<Cell> = Vec::new();
    let mut non_empty = 0_usize;
    for (band_index, pair) in ys.windows(2).enumerate() {
        let &[top, bottom] = pair else {
            continue;
        };
        let band_frags = frags_in_box(inside, [x0, bottom, x1, top]);
        let text = cell_text(&band_frags);
        if !text.trim().is_empty() {
            non_empty = non_empty.saturating_add(1);
        }
        band_cells.push(Cell {
            row: u32::try_from(band_index).unwrap_or(u32::MAX),
            col: 0,
            row_span: 1,
            col_span: 1,
            page_index: 0,
            bbox: [x0, bottom, x1, top],
            text,
        });
    }
    let header_ok = band_cells.first().is_some_and(|cell| {
        let trimmed = cell.text.trim();
        !trimmed.is_empty() && trimmed.chars().count() <= 50 && !trimmed.ends_with('.')
    });
    (non_empty >= 2 && header_ok).then_some(Table {
        page_index: 0,
        header_emphasized: false,
        row_axis_x: false,
        last_page_index: 0,
        edges: TableEdges::default(),
        bbox: [x0, y_bot, x1, y_top],
        ruled: true,
        rows: u32::try_from(band_cells.len()).unwrap_or(u32::MAX),
        cols: 1,
        columns: vec![(x0, x1)],
        cells: band_cells,
    })
}

#[inline(never)]
fn map_horizontal_line(
    inside: &[Frag<'_>],
    segs: &[Segment],
    columns: &[(f64, f64)],
    line_idx: usize,
    rule_count: usize,
) -> (Vec<String>, usize, bool) {
    let cols = columns.len();
    let mut texts = vec![String::new(); cols];
    let mut occupied = 0_usize;
    if let [only] = segs
        && line_idx == 0
        && cols == 2
        && rule_count == 2
        && only.bold
        && columns
            .iter()
            .filter(|&&(c0, c1)| only.x1 > c0 && only.x0 < c1)
            .count()
            >= 2
    {
        if let Some(first_slot) = texts.first_mut() {
            write_segment(inside, only, first_slot);
        }
        return (texts, 1, true);
    }
    for seg in segs {
        if let Some(col) = column_of(columns, seg.x0, seg.x1) {
            let mut piece = String::new();
            write_segment(inside, seg, &mut piece);
            append_col_text(&mut texts, col, &piece, &mut occupied);
        } else if columns
            .iter()
            .filter(|&&(c0, c1)| seg.x1 > c0 && seg.x0 < c1)
            .count()
            >= 2
        {
            for (col, piece) in project_segment_tokens(inside, seg, columns) {
                append_col_text(&mut texts, col, &piece, &mut occupied);
            }
        } else if let Some(col) = nearest_column(columns, f64::midpoint(seg.x0, seg.x1)) {
            let mut piece = String::new();
            write_segment(inside, seg, &mut piece);
            append_col_text(&mut texts, col, &piece, &mut occupied);
        }
    }
    (texts, occupied, false)
}

#[inline(never)]
fn finalize_horizontal_table(
    row_texts: Vec<(Vec<String>, f64, f64, bool)>,
    columns: Vec<(f64, f64)>,
    bbox: [f64; 4],
) -> Option<Table> {
    if row_texts.len() < 2 {
        return None;
    }
    let cols = columns.len();
    let total_rows = row_texts.len();
    let [x0, _, x1, _] = bbox;
    let mut cells: Vec<Cell> = Vec::with_capacity(total_rows.saturating_mul(cols));
    for (row_idx, (texts, top, bottom, spanning)) in row_texts.into_iter().enumerate() {
        if spanning {
            let text = texts.into_iter().next().unwrap_or_default();
            cells.push(Cell {
                row: u32::try_from(row_idx).unwrap_or(u32::MAX),
                col: 0,
                row_span: 1,
                col_span: u32::try_from(cols).unwrap_or(1),
                page_index: 0,
                bbox: [x0, bottom, x1, top],
                text,
            });
            continue;
        }
        for (col_idx, (&(left, right), text)) in columns.iter().zip(texts).enumerate() {
            cells.push(Cell {
                row: u32::try_from(row_idx).unwrap_or(u32::MAX),
                col: u32::try_from(col_idx).unwrap_or(u32::MAX),
                row_span: 1,
                col_span: 1,
                page_index: 0,
                bbox: [left, bottom, right, top],
                text,
            });
        }
    }
    let valid = !(is_list(&cells, cols)
        || prose_columns(&cells, cols)
        || is_toc(&cells, cols)
        || is_sparse_chart(&cells, total_rows, cols));
    let header_has_word = cells
        .iter()
        .take_while(|cell| cell.row == 0)
        .any(|cell| has_word(&cell.text));
    let filled = cells
        .iter()
        .filter(|cell| !cell.text.trim().is_empty())
        .count();
    let fill_ok = if cols >= 3 {
        filled.saturating_mul(2) >= cells.len()
    } else {
        filled.saturating_mul(20) >= cells.len().saturating_mul(9)
    };
    (valid && header_has_word && fill_ok).then_some(Table {
        page_index: 0,
        header_emphasized: false,
        row_axis_x: false,
        last_page_index: 0,
        edges: TableEdges::default(),
        bbox,
        ruled: true,
        rows: u32::try_from(total_rows).unwrap_or(u32::MAX),
        cols: u32::try_from(cols).unwrap_or(u32::MAX),
        columns,
        cells,
    })
}

#[inline(never)]
fn build_horizontal_table(frags: &[Frag<'_>], x0: f64, x1: f64, ys: &[f64]) -> Option<Table> {
    let (&y_top, &y_bot) = (ys.first()?, ys.last()?);
    let inside = frags_in_box(frags, [x0, y_bot, x1, y_top]);
    if inside.is_empty() {
        return None;
    }
    let lines = cluster_lines(&inside);
    if lines.len() < 2 || is_prose_band(&inside, &lines, x1 - x0) {
        return None;
    }
    let seg_lines: Vec<Vec<Segment>> = lines
        .iter()
        .map(|line| split_table_segments(&inside, line))
        .collect();
    let columns = infer_table_columns(&seg_lines);
    if columns.len() < 2 {
        return build_single_col_booktabs(&inside, x0, x1, ys);
    }
    let mut row_texts: Vec<(Vec<String>, f64, f64, bool)> = Vec::new();
    let mut prev_center = f64::INFINITY;
    for (line_idx, (line, segs)) in lines.iter().zip(&seg_lines).enumerate() {
        let (texts, occupied, spanning_title) =
            map_horizontal_line(&inside, segs, &columns, line_idx, ys.len());
        let separated = prev_center.is_finite() && rule_between(ys, prev_center, line.center);
        let gap = prev_center - line.center;
        let in_header_band = ys.get(1).is_some_and(|&mid| line.center > mid);
        let wraps_previous = !row_texts.is_empty()
            && !separated
            && !spanning_title
            && occupied == 1
            && gap <= 1.45_f64 * line.size
            && (in_header_band
                || row_texts
                    .last()
                    .is_some_and(|(prev_cols, _, _, prev_span)| {
                        !*prev_span
                            && texts.iter().enumerate().any(|(c, txt)| {
                                !txt.is_empty()
                                    && prev_cols.get(c).is_some_and(|prior| {
                                        !prior.is_empty() && flows_into(prior, txt)
                                    })
                            })
                    }));
        let line_top = segs
            .iter()
            .map(|seg| seg.y1)
            .fold(line.center + line.size * 0.5_f64, f64::max);
        let line_bot = segs
            .iter()
            .map(|seg| seg.y0)
            .fold(line.center - line.size * 0.5_f64, f64::min);
        if wraps_previous && let Some((prev_cols, _, prev_bot, _)) = row_texts.last_mut() {
            for (slot, piece) in prev_cols.iter_mut().zip(texts) {
                if !piece.is_empty() {
                    if !slot.is_empty() {
                        slot.push('\n');
                    }
                    slot.push_str(&piece);
                }
            }
            *prev_bot = prev_bot.min(line_bot);
        } else {
            row_texts.push((texts, line_top, line_bot, spanning_title));
        }
        prev_center = line.center;
    }
    finalize_horizontal_table(row_texts, columns, [x0, y_bot, x1, y_top])
}

#[inline(never)]
fn horizontal_tables<'data>(
    frags: &[Frag<'data>],
    rulings: &[Rule],
    excluded: &[[f64; 4]],
) -> Option<(Vec<Frag<'data>>, Vec<Table>)> {
    let groups = horizontal_rule_groups(rulings, excluded);
    if groups.is_empty() {
        return None;
    }
    let mut tables: Vec<Table> = Vec::new();
    let mut consumed_boxes: Vec<[f64; 4]> = Vec::new();
    for group in groups {
        let mut span_start = 0_usize;
        let len = group.ys.len();
        let mut idx = 0_usize;
        while idx.saturating_add(1) < len {
            let (Some(&top), Some(&bot)) = (group.ys.get(idx), group.ys.get(idx.saturating_add(1)))
            else {
                break;
            };
            let band_frags = frags_in_box(frags, [group.x0, bot, group.x1, top]);
            let band_lines = cluster_lines(&band_frags);
            let bad = band_lines.is_empty()
                || is_prose_band(&band_frags, &band_lines, group.x1 - group.x0);
            if bad {
                if idx > span_start
                    && let Some(sub_ys) = group.ys.get(span_start..=idx)
                    && let Some(table) = build_horizontal_table(frags, group.x0, group.x1, sub_ys)
                {
                    consumed_boxes.push(table.bbox);
                    tables.push(table);
                }
                span_start = idx.saturating_add(1);
            }
            idx = idx.saturating_add(1);
        }
        if len > span_start.saturating_add(1)
            && let Some(sub_ys) = group.ys.get(span_start..len)
            && let Some(table) = build_horizontal_table(frags, group.x0, group.x1, sub_ys)
        {
            consumed_boxes.push(table.bbox);
            tables.push(table);
        }
    }
    if tables.is_empty() {
        return None;
    }
    let rest: Vec<Frag<'data>> = frags
        .iter()
        .copied()
        .filter(|frag| {
            let cx = f64::midpoint(frag.x0, frag.x1);
            let cy = f64::midpoint(frag.y0, frag.y1);
            !consumed_boxes.iter().any(|&[x0, y0, x1, y1]| {
                cx >= x0 - 4.0_f64 && cx <= x1 + 4.0_f64 && cy >= y0 - 2.0_f64 && cy <= y1 + 2.0_f64
            })
        })
        .collect();
    Some((rest, tables))
}

fn band_of(extent: Option<[f64; 4]>, bottom: f64, top: f64) -> Band {
    let Some([_, low, _, high]) = extent else {
        return Band::Free;
    };
    let reach = HEADER_BAND * (high - low);
    if bottom >= high - reach {
        Band::Top
    } else if top <= low + reach {
        Band::Bottom
    } else {
        Band::Free
    }
}
fn link_at(links: &[LinkRect], frag: &Frag<'_>) -> Option<usize> {
    let (cx, cy) = (
        f64::midpoint(frag.x0, frag.x1),
        f64::midpoint(frag.y0, frag.y1),
    );
    links
        .iter()
        .find(|([x0, y0, x1, y1], _)| {
            *x0 - 1.0_f64 <= cx && cx <= *x1 + 1.0_f64 && *y0 - 1.0_f64 <= cy && cy <= *y1 + 1.0_f64
        })
        .map(|(_, index)| *index)
}

fn push_md_line(items: &mut Vec<MdItem>, line: MdLine, span: MergeSpan) {
    let allow_wide = matches!(span, MergeSpan::Wide);
    let trailing_page = allow_wide && page_number_value(line.text.trim()).is_some();
    if let Some(MdItem::Line(last)) = items.last_mut()
        && (last.center - line.center).abs() <= SAME_LINE * last.size.min(line.size)
        && line.x0 >= last.x1
        && (trailing_page
            || (allow_wide
                && similar_size(last.size, line.size)
                && line.x0 - last.x1 <= 3.5_f64 * last.size.max(line.size))
            || line.x0 - last.x1 <= 1.5_f64 * last.size.min(line.size))
    {
        last.x1 = line.x1;
        last.size = last.size.max(line.size);
        last.append(line);
        return;
    }
    items.push(MdItem::Line(line));
}

fn md_line(
    frags: &[Frag<'_>],
    segment: &Segment,
    extent: Option<[f64; 4]>,
    links: &[LinkRect],
) -> MdLine {
    let mut text = String::new();
    let runs = segment
        .members
        .iter()
        .filter_map(|&index| frags.get(index))
        .map(|frag| MdRun {
            text: push_run_text(&mut text, frag.text),
            x0: frag.x0,
            x1: frag.x1,
            size: frag.size,
            bold: frag.bold,
            italic: frag.italic,
            link: link_at(links, frag),
        })
        .collect();
    let lettered = segment
        .members
        .iter()
        .filter_map(|&index| frags.get(index))
        .filter(|frag| frag.text.chars().any(char::is_alphanumeric))
        .map(|frag| frag.size)
        .fold(0.0_f64, f64::max);
    MdLine {
        runs,
        text,
        x0: segment.x0,
        x1: segment.x1,
        center: segment.center,
        size: if lettered > 0.0_f64 {
            lettered
        } else {
            segment.size
        },
        band: band_of(extent, segment.center, segment.center),
    }
}

fn dominant_size(frags: &[Frag<'_>]) -> f64 {
    body_size(
        frags
            .iter()
            .map(|frag| (frag.size, frag.text.len()))
            .collect(),
    )
}

fn emit(
    view: &View<'_, '_>,
    blocks: &[Block],
    ids: &[usize],
    tables: &[Table],
    opening: &'static str,
    out: &mut PoolOut,
) {
    let mut previous: Option<&Block> = None;
    for &id in ids {
        let Some(block) = blocks.get(id) else {
            continue;
        };
        if let Some(index) = block.table
            && let Some(table) = tables.get(index)
        {
            let band = band_of(view.extent, table.bbox[1], table.bbox[3]);
            if view.mode.markdown {
                out.md.push(MdItem::Table {
                    index,
                    band,
                    top: table.bbox[3],
                });
            } else {
                out.pieces.push(Piece {
                    text: render_text(table),
                    lead: if previous.is_some() { "\n\n" } else { opening },
                    band,
                });
            }
            previous = Some(block);
            continue;
        }
        if view.mode.markdown {
            let merge_first = previous.is_some_and(|before| {
                before.table.is_none() && before.segments.len() == 1 && block.segments.len() == 1
            });
            for (row, &segment_index) in block.segments.iter().enumerate() {
                if let Some(segment) = view.segments.get(segment_index) {
                    let span = if row == 0 && merge_first {
                        MergeSpan::Wide
                    } else {
                        MergeSpan::Narrow
                    };
                    push_md_line(
                        &mut out.md,
                        md_line(view.frags, segment, view.extent, view.links),
                        span,
                    );
                }
            }
            previous = Some(block);
            continue;
        }
        let leading = previous.map_or(opening, |before| separator(view.segments, before, block));
        for (row, &segment_index) in block.segments.iter().enumerate() {
            let Some(segment) = view.segments.get(segment_index) else {
                continue;
            };
            let mut text = String::new();
            write_segment(view.frags, segment, &mut text);
            out.pieces.push(Piece {
                text,
                lead: if row == 0 { leading } else { "\n" },
                band: band_of(view.extent, segment.center, segment.center),
            });
        }
        previous = Some(block);
    }
}

fn footnote_cut(blocks: &[Block], segments: &[Segment], order: &[usize], limit: f64) -> usize {
    let small = |id: &usize| {
        blocks.get(*id).is_some_and(|block| {
            block.table.is_none()
                && block
                    .segments
                    .iter()
                    .filter_map(|&index| segments.get(index))
                    .all(|segment| segment.size < limit)
        })
    };
    let trailing = order.iter().rev().take_while(|id| small(id)).count();
    if trailing == order.len() {
        return order.len();
    }
    order.len().saturating_sub(trailing)
}

#[inline(never)]
fn flow_region(
    frags: &[Frag<'_>],
    lines: &[Line],
    mut table_ids: Vec<usize>,
    tables: &mut Vec<Table>,
    context: Context<'_>,
    out: &mut PoolOut,
    late: Option<(f64, &mut PoolOut)>,
) {
    let mut segments: Vec<Segment> = Vec::with_capacity(lines.len());
    let mut ranges: Vec<(usize, usize)> = Vec::with_capacity(lines.len());
    for line in lines {
        let before = segments.len();
        split_segments(frags, line, &mut segments);
        if segments.len() > before {
            ranges.push((before, segments.len()));
        }
    }
    if context.mode.aligned {
        let (found, consumed) = aligned_tables(frags, &segments, &ranges);
        if !found.is_empty() {
            for table in found {
                table_ids.push(tables.len());
                tables.push(table);
            }
            let mut taken = consumed.into_iter();
            ranges.retain(|_| !taken.next().unwrap_or(false));
        }
    }
    if !context.mode.text {
        return;
    }
    join_isolated_rows(&mut segments, &mut ranges);
    let mut blocks = build_blocks(&segments, &ranges);
    for &index in &table_ids {
        let Some(table) = tables.get(index) else {
            continue;
        };
        let [x0, y0, x1, y1] = table.bbox;
        blocks.push(Block {
            table: Some(index),
            segments: Vec::new(),
            x0,
            x1,
            top: y1,
            bottom: y0,
            last: 0,
            last_x0: x0,
            last_x1: x1,
            last_center: y1,
            last_size: 0.0,
        });
    }
    let ids: Vec<usize> = (0..blocks.len()).collect();
    let mut order: Vec<usize> = Vec::with_capacity(blocks.len());
    let cut_order = if context.mode.markdown {
        CutOrder::ColumnsFirst
    } else {
        CutOrder::RowsFirst
    };
    reading_order(&blocks, ids, 0, cut_order, &mut order);
    let view = View {
        frags,
        segments: &segments,
        extent: context.extent,
        links: context.links,
        mode: context.mode,
    };
    let opening = if out.pieces.is_empty() { "" } else { "\n" };
    let cut = late.as_ref().map_or(order.len(), |&(limit, _)| {
        footnote_cut(&blocks, &segments, &order, limit)
    });
    let (body, notes) = order.split_at(cut.min(order.len()));
    emit(&view, &blocks, body, tables, opening, out);
    if let Some((_, sink)) = late
        && !notes.is_empty()
    {
        let lead = if sink.pieces.is_empty() { "" } else { "\n\n" };
        emit(&view, &blocks, notes, tables, lead, sink);
    }
}

#[inline(never)]
fn layout_pool(frags: &[Frag<'_>], rulings: &[Rule], context: Context<'_>, out: &mut PoolOut) {
    if frags.is_empty() {
        return;
    }
    let ruled = if rulings.is_empty() {
        None
    } else {
        ruled_tables(frags, rulings)
    };
    let (mut owned, mut tables) = match ruled {
        Some((rest, tables)) => (Some(rest), tables),
        None => (None, Vec::new()),
    };
    if !rulings.is_empty() && (context.mode.aligned || !context.mode.text) {
        let excluded: Vec<[f64; 4]> = tables.iter().map(|table| table.bbox).collect();
        let current = owned.as_deref().unwrap_or(frags);
        if let Some((rest, mut hor_tables)) = horizontal_tables(current, rulings, &excluded) {
            owned = Some(rest);
            tables.append(&mut hor_tables);
        }
    }
    let free: &[Frag<'_>] = owned.as_deref().unwrap_or(frags);
    let lines = cluster_lines(free);
    let rects: Vec<[f64; 4]> = tables.iter().map(|table| table.bbox).collect();
    match regions(free, &lines, &rects) {
        None => {
            let ids = (0..tables.len()).collect();
            flow_region(free, &lines, ids, &mut tables, context, out, None);
        }
        Some(found) => {
            let limit = FOOTNOTE_SIZE * dominant_size(free);
            let mut late = PoolOut::default();
            let spans_y: Vec<(f64, f64)> = found
                .iter()
                .map(|region| {
                    let mut low = f64::INFINITY;
                    let mut high = f64::NEG_INFINITY;
                    for &index in &region.frags {
                        if let Some(frag) = free.get(index) {
                            low = low.min(frag.y0);
                            high = high.max(frag.y1);
                        }
                    }
                    for &index in &region.tables {
                        if let Some(&[_, y0, _, y1]) = rects.get(index) {
                            low = low.min(y0);
                            high = high.max(y1);
                        }
                    }
                    (low, high)
                })
                .collect();
            for (position, region) in found.into_iter().enumerate() {
                let local: Vec<Frag<'_>> = region
                    .frags
                    .iter()
                    .filter_map(|&index| free.get(index))
                    .copied()
                    .collect();
                let local_lines = cluster_lines(&local);
                let side_by_side = spans_y
                    .get(position)
                    .zip(spans_y.get(position.saturating_add(1)))
                    .is_some_and(|(&(low, _), &(_, next_high))| low < next_high);
                let deferred = side_by_side.then_some((limit, &mut late));
                flow_region(
                    &local,
                    &local_lines,
                    region.tables,
                    &mut tables,
                    context,
                    out,
                    deferred,
                );
            }
            if let Some(first) = late.pieces.first_mut()
                && !out.pieces.is_empty()
            {
                first.lead = "\n\n";
            }
            out.pieces.append(&mut late.pieces);
            out.md.append(&mut late.md);
        }
    }
    if !context.mode.text || context.mode.markdown {
        out.tables.extend(tables);
    }
}

fn separator(segments: &[Segment], before: &Block, after: &Block) -> &'static str {
    let (Some(last), Some(first)) = (
        segments.get(before.last),
        after
            .segments
            .first()
            .and_then(|&index| segments.get(index)),
    ) else {
        return "\n\n";
    };
    let drop = last.center - first.center;
    if before.segments.len() == 1 && drop.abs() <= SAME_LINE * last.size.min(first.size) {
        " "
    } else if drop > 0.0 && drop <= LINE_PITCH * last.size {
        "\n"
    } else {
        "\n\n"
    }
}

pub(crate) fn running_key(text: &str) -> String {
    let mut key = String::with_capacity(text.len());
    let mut digits = false;
    let mut space = false;
    for ch in text.chars() {
        if ch.is_ascii_digit() {
            if !digits {
                key.push('#');
            }
            digits = true;
            space = false;
        } else if ch.is_whitespace() {
            if !space && !key.is_empty() {
                key.push(' ');
            }
            space = true;
            digits = false;
        } else {
            key.push(fold_char(ch));
            digits = false;
            space = false;
        }
    }
    key.truncate(key.trim_end().len());
    key
}

#[inline(never)]
fn running_keys(pages: &[Vec<(Band, &str)>], recurring: Recurring) -> RunningKeys {
    let mut entries: Vec<((bool, String), usize, String)> = Vec::new();
    for (position, page) in pages.iter().enumerate() {
        for &(band, text) in page {
            let top = match band {
                Band::Free => continue,
                Band::Top => true,
                Band::Bottom => false,
            };
            let key = running_key(text);
            if key.is_empty() {
                continue;
            }
            let digits: String = text.chars().filter(char::is_ascii_digit).collect();
            entries.push(((top, key), position, digits));
        }
    }
    sort_total(&mut entries, &|left, right| {
        left.0.cmp(&right.0).then_with(|| left.1.cmp(&right.1))
    });
    let mut out: RunningKeys = Vec::new();
    let mut start = 0_usize;
    while let Some((key, first_pos, first_digits)) = entries.get(start) {
        let mut end = start.saturating_add(1);
        let mut count = 1_usize;
        let mut last = *first_pos;
        let mut varying = false;
        while let Some((next_key, pos, digits)) = entries.get(end) {
            if next_key != key {
                break;
            }
            if *pos != last {
                last = *pos;
                count = count.saturating_add(1);
                varying |= digits != first_digits;
            }
            end = end.saturating_add(1);
        }
        if count >= recurring.min_pages.min(pages.len())
            && count >= 2
            && count.saturating_mul(recurring.share) >= pages.len()
        {
            out.push((key.clone(), if varying { usize::MAX } else { *first_pos }));
        }
        start = end;
    }
    out
}

fn assemble(pieces: &[Piece], dropped: &RunningKeys, position: usize) -> String {
    let mut out = String::with_capacity(
        pieces
            .iter()
            .map(|piece| piece.text.len().saturating_add(2))
            .sum(),
    );
    for piece in pieces {
        if is_dropped(dropped, piece.band, &piece.text, position) {
            continue;
        }
        if !out.is_empty() {
            out.push_str(piece.lead);
        }
        out.push_str(&piece.text);
    }
    out
}

fn turn_rect(quarter: usize, rect: [f64; 4]) -> [f64; 4] {
    let [x0, y0, x1, y1] = rect;
    let (ax, ay) = turn(quarter, x0, y0);
    let (bx, by) = turn(quarter, x1, y1);
    [ax.min(bx), ay.min(by), ax.max(bx), ay.max(by)]
}

pub(crate) fn prose_layout(content: &PageContent, page: &Page, links: &[LinkInfo]) -> Vec<MdItem> {
    let mode = Mode {
        markdown: true,
        aligned: false,
        text: true,
    };
    let boxes: Vec<LinkRect> = links
        .iter()
        .enumerate()
        .map(|(id, link)| (link.rect, id))
        .collect();
    page_layout(
        content,
        page.info.rotate,
        Some(page.info.visible_box()),
        mode,
        &boxes,
    )
    .md
}

fn visible_rulings(rulings: &[Ruling], visible_box: Option<[f64; 4]>, turns: usize) -> Vec<Rule> {
    rulings
        .iter()
        .filter(|ruling| {
            visible_box.is_none_or(|[cx0, cy0, cx1, cy1]| {
                let rx0 = ruling.x0.min(ruling.x1);
                let rx1 = ruling.x0.max(ruling.x1);
                let ry0 = ruling.y0.min(ruling.y1);
                let ry1 = ruling.y0.max(ruling.y1);
                rx1 >= cx0 - 1.0_f64
                    && rx0 <= cx1 + 1.0_f64
                    && ry1 >= cy0 - 1.0_f64
                    && ry0 <= cy1 + 1.0_f64
            })
        })
        .map(|ruling| {
            let [x0, y0, x1, y1] = turn_rect(turns, [ruling.x0, ruling.y0, ruling.x1, ruling.y1]);
            Rule { x0, x1, y0, y1 }
        })
        .collect()
}

#[inline(never)]
fn page_layout(
    content: &PageContent,
    rotate: i32,
    extent: Option<[f64; 4]>,
    mode: Mode,
    links: &[LinkRect],
) -> PageLayout {
    let page = page_quarter(rotate);
    let mut pools: [Vec<Frag<'_>>; 4] = [Vec::new(), Vec::new(), Vec::new(), Vec::new()];
    let mut weights = [0_usize; 4];
    let rulings = content.rulings.as_slice();
    let visible_box = extent.filter(|&[x0, y0, x1, y1]| x1 > x0 && y1 > y0);
    for run in &content.runs {
        let text = content.text_of(run);
        if text.is_empty() || !run.direction.0.is_finite() || !run.direction.1.is_finite() {
            continue;
        }
        if let Some([cx0, cy0, cx1, cy1]) = visible_box {
            let [x0, y0, x1, y1] = run.rect;
            if x0.max(x1) <= cx0 || x0.min(x1) >= cx1 || y0.max(y1) <= cy0 || y0.min(y1) >= cy1 {
                continue;
            }
        }
        let visible = turn(page, run.direction.0, run.direction.1);
        let quarter = quarter_of(visible);
        let turns = (page.saturating_add(quarter)) & 3;
        let [x0, y0, x1, y1] = run.rect;
        let (ax, ay) = turn(turns, x0, y0);
        let (bx, by) = turn(turns, x1, y1);
        let frag = Frag {
            x0: ax.min(bx),
            y0: ay.min(by),
            x1: ax.max(bx),
            y1: ay.max(by),
            size: run.font_size.abs().max(1e-3),
            bold: run.bold,
            italic: run.italic,
            text,
        };
        if !(frag.x0.is_finite()
            && frag.x1.is_finite()
            && frag.y0.is_finite()
            && frag.y1.is_finite())
        {
            continue;
        }
        if let (Some(pool), Some(weight)) = (pools.get_mut(quarter), weights.get_mut(quarter)) {
            *weight = (*weight).saturating_add(text.len());
            pool.push(frag);
        }
    }
    let mut ranking: Vec<usize> = (0..4)
        .filter(|&quarter| weights.get(quarter).copied().unwrap_or(0) > 0)
        .collect();
    sort_total(&mut ranking, &|&a, &b| {
        weights
            .get(b)
            .copied()
            .unwrap_or(0)
            .cmp(&weights.get(a).copied().unwrap_or(0))
            .then(a.cmp(&b))
    });
    let mut layout = PageLayout::default();
    for (rank, quarter) in ranking.into_iter().enumerate() {
        let Some(pool) = pools.get(quarter) else {
            continue;
        };
        let turns = (page.saturating_add(quarter)) & 3;
        let ruled_lines = visible_rulings(rulings, visible_box, turns);
        let pool_extent = extent
            .filter(|_| rank == 0)
            .map(|rect| turn_rect(turns, rect));
        let turned: Vec<LinkRect> = links
            .iter()
            .map(|&(rect, index)| (turn_rect(turns, rect), index))
            .collect();
        let mut sink = PoolOut::default();
        let pool_context = Context {
            extent: pool_extent,
            links: &turned,
            mode,
        };
        if rank == 0 && !pool.is_empty() {
            let chars = pool
                .iter()
                .map(|frag| frag.text.len())
                .fold(0_usize, usize::saturating_add);
            layout.body_sample = (dominant_size(pool), chars);
        }
        layout_pool(pool, &ruled_lines, pool_context, &mut sink);
        if !layout.md.is_empty() && !sink.md.is_empty() {
            layout.md.push(MdItem::Break);
        }
        for item in &mut sink.md {
            if let MdItem::Table { index, .. } = item {
                *index = index.saturating_add(layout.tables.len());
            }
        }
        layout.md.append(&mut sink.md);
        if !layout.pieces.is_empty()
            && let Some(first) = sink.pieces.first_mut()
        {
            first.lead = "\n\n";
        }
        layout.pieces.append(&mut sink.pieces);
        let back = 4_usize.saturating_sub(turns & 3) & 3;
        for mut table in sink.tables {
            table.row_axis_x = turns & 1 != 0;
            if let Some([left, bottom, _, top]) = pool_extent {
                for (start, end) in &mut table.columns {
                    *start -= left;
                    *end -= left;
                }
                let edge = (top - bottom) * 0.18_f64;
                table.edges.near_bottom = table.bbox[1] <= bottom + edge;
                table.edges.near_top = table.bbox[3] >= top - edge;
            }
            table.bbox = turn_rect(back, table.bbox);
            for cell in &mut table.cells {
                cell.bbox = turn_rect(back, cell.bbox);
            }
            layout.tables.push(table);
        }
    }
    layout
}
#[must_use]
#[expect(
    clippy::missing_inline_in_public_items,
    reason = "release LTO chooses inlining across the internal Rust boundary"
)]
pub fn text_limits() -> Limits {
    Limits {
        max_items_per_page: 250_000,
        max_items: usize::MAX,
        max_text_bytes: 1 << 30,
        ..Limits::default()
    }
}
fn single_page(
    document: &Document<'_>,
    page: &Page,
    page_index: usize,
    links: &[LinkRect],
    limits: &Limits,
    session: &mut Session,
    mode: Mode,
) -> Outcome<PageLayout> {
    let capture = Capture {
        graphics: Graphics::Skip,
        reposition: Reposition::Split,
        structure: true,
        split_style: mode.markdown,
        skip_rulings: false,
    };
    match extract_content(document, page, limits, capture, session) {
        Ok(content) => {
            let mut layout = page_layout(
                &content,
                page.info.rotate,
                Some(page.info.visible_box()),
                mode,
                links,
            );
            for table in &mut layout.tables {
                table.page_index = u32::try_from(page_index).unwrap_or(u32::MAX);
                table.last_page_index = table.page_index;
                for cell in &mut table.cells {
                    cell.page_index = table.page_index;
                }
            }
            layout.height = page.info.crop_box[3] - page.info.crop_box[1];
            layout.compact();
            Ok(layout)
        }
        Err(failure) if failure.code == FailureCode::LimitExceeded => Err(failure),
        Err(_) => Ok(PageLayout::default()),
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
pub fn document_text(
    bytes: &[u8],
    page_indexes: PageRequest<&[u32]>,
    limits: &Limits,
    options: TextOptions,
) -> Outcome<Vec<String>> {
    let document = Document::open(bytes, limits)?;
    let pages = document.selected_page_entries(page_indexes)?;
    opened_text(&document, &borrow_pages(&pages), limits, options)
}

#[inline(never)]
#[expect(
    clippy::missing_errors_doc,
    reason = "the TypeScript bindings document the public error contract"
)]
pub fn opened_text(
    document: &Document<'_>,
    selected: &[(usize, &Page)],
    limits: &Limits,
    options: TextOptions,
) -> Outcome<Vec<String>> {
    let mode = Mode {
        markdown: options.markdown,
        aligned: options.markdown,
        text: true,
    };
    let mut all_links = Vec::new();
    let mut link_ends = Vec::new();
    if options.markdown {
        link_ends.reserve(selected.len());
        for &(position, page) in selected {
            if let Ok(page_index) = u32::try_from(position) {
                document.page_links(page, page_index, &mut all_links)?;
            }
            link_ends.push(all_links.len());
        }
    }
    let mut session = Session::default();
    let mut layouts: Vec<PageLayout> = Vec::with_capacity(selected.len());
    let mut link_start = 0_usize;
    for (ordinal, &(position, page)) in selected.iter().enumerate() {
        let link_end = link_ends.get(ordinal).copied().unwrap_or(link_start);
        let scoped: Vec<LinkRect> = all_links
            .get(link_start..link_end)
            .unwrap_or_default()
            .iter()
            .zip(link_start..)
            .map(|(link, index)| (link.rect, index))
            .collect();
        link_start = link_end;
        layouts.push(single_page(
            document,
            page,
            position,
            &scoped,
            limits,
            &mut session,
            mode,
        )?);
    }
    if options.markdown {
        return markdown_pages(&mut layouts, &all_links, options, limits);
    }
    let dropped = if options.drop_running && layouts.len() >= 2 {
        running_keys(
            &layouts
                .iter()
                .map(|layout| {
                    layout
                        .pieces
                        .iter()
                        .map(|piece| (piece.band, piece.text.as_str()))
                        .collect()
                })
                .collect::<Vec<_>>(),
            TEXT_RECURRING,
        )
    } else {
        Vec::new()
    };
    let mut texts: Vec<String> = Vec::with_capacity(layouts.len());
    let mut total_bytes = 0_usize;
    for (position, layout) in layouts.iter().enumerate() {
        let text = assemble(&layout.pieces, &dropped, position);
        total_bytes = total_bytes.saturating_add(text.len());
        if total_bytes > limits.max_text_bytes {
            return Err(Failure::limit("text bytes exceed limit"));
        }
        texts.push(text);
    }
    Ok(texts)
}

fn furniture_key(block: &MdBlock, height: f64) -> Option<FurnitureKey> {
    let key = running_key(block.plain());
    (!key.is_empty()).then(|| {
        (
            key,
            f64_to_i64((block.top() / FURNITURE_PITCH).round()),
            f64_to_i64(height.round()),
        )
    })
}

const fn at_page_edge(index: usize, len: usize) -> bool {
    index < FURNITURE_BLOCKS || index.saturating_add(FURNITURE_BLOCKS) >= len
}

#[inline(never)]
fn drop_furniture(pages: &mut [Vec<MdBlock>], heights: &[f64]) {
    let mut entries: Vec<(FurnitureKey, usize)> = Vec::new();
    for (position, blocks) in pages.iter().enumerate() {
        let height = heights.get(position).copied().unwrap_or(0.0_f64);
        for (index, block) in blocks.iter().enumerate() {
            if at_page_edge(index, blocks.len())
                && let Some(key) = furniture_key(block, height)
            {
                entries.push((key, position));
            }
        }
    }
    sort_total(&mut entries, &|left, right| {
        left.0.cmp(&right.0).then_with(|| left.1.cmp(&right.1))
    });
    let threshold = FURNITURE_MIN_PAGES.max(pages.len().checked_div(FURNITURE_SHARE).unwrap_or(0));
    let mut recurring: Vec<(FurnitureKey, usize)> = Vec::new();
    let mut start = 0_usize;
    while let Some((key, first)) = entries.get(start) {
        let mut end = start.saturating_add(1);
        let mut count = 1_usize;
        let mut last = *first;
        while let Some((next_key, pos)) = entries.get(end) {
            if next_key != key {
                break;
            }
            if *pos != last {
                last = *pos;
                count = count.saturating_add(1);
            }
            end = end.saturating_add(1);
        }
        if count >= threshold {
            recurring.push((key.clone(), *first));
        }
        start = end;
    }
    if recurring.is_empty() {
        return;
    }
    for (position, blocks) in pages.iter_mut().enumerate() {
        let height = heights.get(position).copied().unwrap_or(0.0_f64);
        let len = blocks.len();
        let mut index = 0_usize;
        blocks.retain(|block| {
            let edge = at_page_edge(index, len);
            index = index.saturating_add(1);
            !(edge
                && furniture_key(block, height)
                    .and_then(|key| {
                        let found = recurring
                            .binary_search_by(|(entry, _)| entry.cmp(&key))
                            .ok()?;
                        recurring.get(found)
                    })
                    .is_some_and(|&(_, first)| first != position))
        });
    }
}

fn is_dropped(dropped: &RunningKeys, band: Band, text: &str, position: usize) -> bool {
    band != Band::Free
        && !dropped.is_empty()
        && lookup_running(dropped, band, &running_key(text)).is_some_and(|first| first != position)
}

fn continuation_tables(
    blocks: &[MdBlock],
    running: &RunningKeys,
) -> (Option<usize>, Option<usize>) {
    let mut content = blocks.iter().filter(|block| {
        let band = block.band();
        block.table_index().is_some()
            || band == Band::Free
            || running.is_empty()
            || lookup_running(running, band, &running_key(block.plain())).is_none()
    });
    let first = content.next();
    let last = content.next_back().or(first);
    (
        first.and_then(MdBlock::table_index),
        last.and_then(MdBlock::table_index),
    )
}

fn merge_tables(
    layouts: &mut [PageLayout],
    pages: &[Vec<MdBlock>],
    running_content: RunningContent,
) {
    if pages.len() < 2 {
        return;
    }
    let running = if matches!(running_content, RunningContent::Drop) {
        running_keys(
            &pages
                .iter()
                .map(|blocks| {
                    blocks
                        .iter()
                        .filter(|block| block.table_index().is_none())
                        .map(|block| (block.band(), block.plain()))
                        .collect()
                })
                .collect::<Vec<_>>(),
            TEXT_RECURRING,
        )
    } else {
        Vec::new()
    };
    let mut previous: Option<(usize, usize)> = None;
    for (position, blocks) in pages.iter().enumerate() {
        let (head, tail) = continuation_tables(blocks, &running);
        let (earlier, current) = layouts.split_at_mut(position);
        let Some(layout) = current.first_mut() else {
            break;
        };
        let joined = previous.filter(|&(page, index)| {
            let Some(origin) = earlier
                .get_mut(page)
                .and_then(|past| past.tables.get_mut(index))
            else {
                return false;
            };
            let Some(next) = head.and_then(|table| layout.tables.get_mut(table)) else {
                return false;
            };
            next.edges.near_top
                && origin.last_page_index.checked_add(1) == Some(next.page_index)
                && append_continuation(origin, next)
        });
        previous = tail.and_then(|index| {
            let table = layout.tables.get(index)?;
            if !table.edges.near_bottom {
                return None;
            }
            if head == tail && joined.is_some() {
                return joined;
            }
            Some((position, index))
        });
    }
}

fn merged_document_tables(
    document: &Document<'_>,
    selected: &[(usize, &Page)],
    limits: &Limits,
    running: RunningContent,
) -> Outcome<Vec<Table>> {
    let mode = Mode {
        aligned: true,
        markdown: true,
        text: true,
    };
    let mut session = Session::default();
    let mut layouts = Vec::with_capacity(selected.len());
    let mut total_bytes = 0_usize;
    for &(position, page) in selected {
        let layout = single_page(document, page, position, &[], limits, &mut session, mode)?;
        total_bytes = layout
            .tables
            .iter()
            .flat_map(|table| &table.cells)
            .fold(total_bytes, |sum, cell| sum.saturating_add(cell.text.len()));
        if total_bytes > limits.max_text_bytes {
            return Err(Failure::limit("table text bytes exceed limit"));
        }
        layouts.push(layout);
    }
    let slices: Vec<&[MdItem]> = layouts.iter().map(|layout| layout.md.as_slice()).collect();
    let metrics = document_metrics(&slices);
    let blocks: Vec<_> = layouts
        .iter()
        .map(|layout| page_blocks(&layout.md, None, metrics, &Words::default()))
        .collect();
    merge_tables(&mut layouts, &blocks, running);
    let mut out = Vec::new();
    for layout in layouts {
        for table in layout.tables {
            if table.rows != 0 {
                out.push(table);
            }
        }
    }
    Ok(out)
}

#[inline(never)]
fn markdown_pages(
    layouts: &mut [PageLayout],
    links: &[LinkInfo],
    options: TextOptions,
    limits: &Limits,
) -> Outcome<Vec<String>> {
    let slices: Vec<&[MdItem]> = layouts.iter().map(|layout| layout.md.as_slice()).collect();
    let mut metrics = document_metrics(&slices);
    let words = Words::collect(&slices);
    let all_samples: Vec<(f64, usize)> = layouts
        .iter()
        .map(|layout| layout.body_sample)
        .filter(|entry| entry.1 > 0)
        .collect();
    if !all_samples.is_empty() {
        metrics.cap_body(body_size(all_samples));
    }
    let mut pages: Vec<Vec<MdBlock>> = layouts
        .iter_mut()
        .map(|layout| {
            let blocks = page_blocks(&layout.md, Some(&layout.tables), metrics, &words);
            layout.md = Vec::new();
            blocks
        })
        .collect();
    if options.merge_across_pages && pages.len() >= 2 {
        merge_tables(
            layouts,
            &pages,
            if options.drop_running {
                RunningContent::Drop
            } else {
                RunningContent::Keep
            },
        );
        for (layout, blocks) in layouts.iter().zip(&mut pages) {
            blocks.retain_mut(|block| {
                let Some(table) = block
                    .table_index()
                    .and_then(|index| layout.tables.get(index))
                else {
                    return true;
                };
                if table.last_page_index != table.page_index {
                    block.update_table(table);
                }
                table.rows != 0
            });
        }
    }
    if options.drop_running && pages.len() >= 2 {
        let dropped = running_keys(
            &pages
                .iter()
                .map(|blocks| {
                    blocks
                        .iter()
                        .map(|block| (block.band(), block.plain()))
                        .collect()
                })
                .collect::<Vec<_>>(),
            MARKDOWN_RECURRING,
        );
        for (position, blocks) in pages.iter_mut().enumerate() {
            blocks.retain(|block| !is_dropped(&dropped, block.band(), block.plain(), position));
        }
        if pages.len() >= FURNITURE_MIN_PAGES {
            let heights: Vec<f64> = layouts.iter().map(|layout| layout.height).collect();
            drop_furniture(&mut pages, &heights);
        }
    }
    if pages.len() >= 2 {
        join_pages(&mut pages, metrics, &words);
    }
    let mut texts: Vec<String> = Vec::with_capacity(pages.len());
    let mut total_bytes = 0_usize;
    for blocks in &pages {
        let text = render_page(blocks, links);
        total_bytes = total_bytes.saturating_add(text.len());
        if total_bytes > limits.max_text_bytes {
            return Err(Failure::limit("text bytes exceed limit"));
        }
        texts.push(text);
    }
    Ok(texts)
}

#[expect(
    clippy::missing_errors_doc,
    reason = "the TypeScript bindings document the public error contract"
)]
#[expect(
    clippy::missing_inline_in_public_items,
    reason = "release LTO chooses inlining across the internal Rust boundary"
)]
pub fn document_tables(
    bytes: &[u8],
    page_indexes: PageRequest<&[u32]>,
    limits: &Limits,
    merge: TableMerge,
    running: RunningContent,
) -> Outcome<Vec<Table>> {
    let document = Document::open(bytes, limits)?;
    let pages = document.selected_page_entries(page_indexes)?;
    opened_tables(&document, &borrow_pages(&pages), limits, merge, running)
}

#[inline(never)]
#[expect(
    clippy::missing_errors_doc,
    reason = "the TypeScript bindings document the public error contract"
)]
pub fn opened_tables(
    document: &Document<'_>,
    selected: &[(usize, &Page)],
    limits: &Limits,
    merge: TableMerge,
    running: RunningContent,
) -> Outcome<Vec<Table>> {
    if matches!(merge, TableMerge::AcrossPages) {
        return merged_document_tables(document, selected, limits, running);
    }
    let mode = Mode {
        markdown: false,
        aligned: true,
        text: false,
    };
    let mut session = Session::default();
    let mut tables: Vec<Table> = Vec::new();
    let mut total_bytes = 0_usize;
    for &(position, page) in selected {
        let layout = single_page(document, page, position, &[], limits, &mut session, mode)?;
        for table in layout.tables {
            total_bytes = table
                .cells
                .iter()
                .fold(total_bytes, |sum, cell| sum.saturating_add(cell.text.len()));
            tables.push(table);
        }
        if total_bytes > limits.max_text_bytes {
            return Err(Failure::limit("table text bytes exceed limit"));
        }
    }
    Ok(tables)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::inspection::TextItem;
    use crate::text::Run;
    use core::hint::black_box;
    use core::iter;
    use std::time::Instant;

    const SIZE: f64 = 10.0;
    const OPTIONS: TextOptions = TextOptions {
        markdown: false,
        merge_across_pages: false,
        drop_running: true,
    };

    struct Piece {
        bold: bool,
        direction: (f64, f64),
        italic: bool,
        item: TextItem,
    }

    fn page_text(pieces: &[Piece], rotate: i32) -> String {
        let mut content = PageContent::default();
        for piece in pieces {
            let start = u32::try_from(content.text.len()).unwrap();
            content.text.push_str(&piece.item.text);
            content.runs.push(Run {
                rect: piece.item.rect,
                font_size: piece.item.font_size,
                text: start..u32::try_from(content.text.len()).unwrap(),
                direction: piece.direction,
                bold: piece.bold,
                italic: piece.italic,
            });
        }
        let mode = Mode {
            markdown: false,
            aligned: false,
            text: true,
        };
        let layout = page_layout(&content, rotate, None, mode, &[]);
        assemble(&layout.pieces, &Vec::new(), 0)
    }

    fn run(x: f64, baseline: f64, width: f64, text: &str) -> Piece {
        Piece {
            item: TextItem {
                rect: [x, baseline - 2.24, x + width, baseline + 9.45],
                font_size: SIZE,
                style: 0,
                text: text.to_owned(),
            },
            direction: (1.0, 0.0),
            bold: false,
            italic: false,
        }
    }

    fn turned(rect: [f64; 4], direction: (f64, f64), text: &str) -> Piece {
        Piece {
            item: TextItem {
                rect,
                font_size: SIZE,
                style: 0,
                text: text.to_owned(),
            },
            direction,
            bold: false,
            italic: false,
        }
    }

    fn segment(x0: f64, x1: f64, center: f64, size: f64) -> Segment {
        Segment {
            members: Vec::new(),
            x0,
            x1,
            y0: center - size / 2.0,
            y1: center + size / 2.0,
            size,
            center,
            continuation: false,
            bold: false,
            italic: false,
        }
    }

    #[test]
    fn zero_width_segment_maps_to_its_column() {
        assert_eq!(
            column_of(&[(10.0_f64, 50.0_f64), (100.0_f64, 160.0_f64)], 50.0, 50.0),
            Some(0)
        );
        assert_eq!(
            column_of(
                &[(10.0_f64, 50.0_f64), (100.0_f64, 100.0_f64)],
                100.0,
                120.0
            ),
            Some(1)
        );
        assert_eq!(
            merge_row(&[(10.0_f64, 50.0_f64)], &[(50.0_f64, 50.0_f64)]),
            Some(vec![(10.0_f64, 50.0_f64)])
        );
    }

    #[test]
    fn rows_are_truncated_before_an_unmappable_wrap_line() {
        let columns = [(50.0_f64, 100.0_f64), (200.0_f64, 260.0_f64)];
        let segments = [
            segment(50.0, 90.0, 700.0, SIZE),
            segment(200.0, 250.0, 700.0, SIZE),
            segment(60.0, 230.0, 690.0, SIZE),
            segment(50.0, 90.0, 700.0, SIZE),
        ];
        let ranges = [(0, 2), (2, 3), (3, 4)];
        let mut wrapped = vec![vec![0, 1], vec![2]];
        truncate_unmappable(&mut wrapped, &columns, &segments, &ranges);
        assert_eq!(wrapped, [vec![0]]);
        let mut split = vec![vec![0], vec![1, 2]];
        truncate_unmappable(&mut split, &columns, &segments, &ranges);
        assert_eq!(split, [vec![0]]);
    }

    fn open_block(x0: f64, x1: f64, size: f64) -> Block {
        Block {
            table: None,
            segments: Vec::new(),
            x0,
            x1,
            top: 0.0,
            bottom: 0.0,
            last: 0,
            last_x0: x0,
            last_x1: x1,
            last_center: 0.0,
            last_size: size,
        }
    }

    #[test]
    fn swept_line_targets_match_the_exhaustive_search() {
        let mut state = 0x853C_49E6_748F_EA9B_u64;
        let mut draw = move |bound: u64| {
            state ^= state << 13_i32;
            state ^= state >> 7_i32;
            state ^= state << 17_i32;
            u32::try_from(state.rem_euclid(bound)).unwrap()
        };
        for _ in 0_i32..2_000_i32 {
            let count = usize::try_from(draw(12)).unwrap();
            let blocks: Vec<Block> = iter::repeat_with(|| {
                let x0 = f64::from(draw(100));
                open_block(x0, x0 + f64::from(draw(40)), 9.0 + f64::from(draw(3)))
            })
            .take(count)
            .collect();
            let active: Vec<usize> = (0..blocks.len())
                .filter(|_| f64::from(draw(4)) > 0.0_f64)
                .collect();
            let width = usize::try_from(draw(10)).unwrap() + 1;
            let line: Vec<Segment> = iter::repeat_with(|| {
                let x0 = f64::from(draw(100));
                segment(x0, x0 + f64::from(draw(30)), 0.0, 9.0 + f64::from(draw(3)))
            })
            .take(width)
            .collect();
            assert_eq!(
                swept_targets(&blocks, &active, &line),
                naive_targets(&blocks, &active, &line)
            );
            assert_eq!(
                line_targets(&blocks, &active, &line),
                naive_targets(&blocks, &active, &line)
            );
        }
        let blocks = vec![open_block(0.0, f64::NAN, SIZE), open_block(0.0, 10.0, SIZE)];
        let line = [segment(2.0, 4.0, 0.0, SIZE)];
        assert_eq!(
            line_targets(&blocks, &[0, 1], &line),
            naive_targets(&blocks, &[0, 1], &line)
        );
    }

    #[test]
    fn very_long_lines_build_blocks_in_near_linear_time() {
        let words = 8000_u32;
        let lines = 20_u32;
        let mut segments = Vec::new();
        let mut ranges = Vec::new();
        for line in 0..lines {
            let start = segments.len();
            for word in 0..words {
                let x = f64::from(word) * 300.0_f64;
                segments.push(segment(x, x + 250.0, 1000.0 - f64::from(line) * 12.0, SIZE));
            }
            ranges.push((start, segments.len()));
        }
        let started = Instant::now();
        let blocks = build_blocks(&segments, &ranges);
        assert!(started.elapsed().as_secs() < 5);
        assert_eq!(blocks.len(), usize::try_from(words).unwrap());
        assert!(
            blocks
                .iter()
                .all(|block| block.segments.len() == usize::try_from(lines).unwrap())
        );
    }

    #[test]
    fn items_are_ordered_by_line_then_position() {
        let runs = vec![
            run(120.0, 700.0, 40.0, "world"),
            run(50.0, 688.0, 60.0, "second line"),
            run(50.0, 700.0, 60.0, "hello"),
        ];
        assert_eq!(page_text(&runs, 0), "hello world\nsecond line");
    }

    #[test]
    fn spaces_follow_the_gap_between_items() {
        let runs = vec![
            run(50.0, 700.0, 20.0, "wor"),
            run(70.2, 700.0, 10.0, "ds"),
            run(85.0, 700.0, 20.0, "apart"),
        ];
        assert_eq!(page_text(&runs, 0), "words apart");
    }

    #[test]
    fn two_text_columns_are_read_column_by_column() {
        let mut runs = Vec::new();
        for (index, baseline) in [700.0_f64, 688.0_f64, 676.0_f64].into_iter().enumerate() {
            runs.push(run(300.0, baseline, 230.0, &format!("right {index}")));
            runs.push(run(50.0, baseline, 230.0, &format!("left {index}")));
        }
        assert_eq!(
            page_text(&runs, 0),
            "left 0\nleft 1\nleft 2\n\nright 0\nright 1\nright 2"
        );
    }

    #[test]
    fn label_value_rows_stay_row_major() {
        let mut runs = Vec::new();
        for (baseline, label, value) in [
            (700.0_f64, "Data:", "22/12/2026."),
            (688.0_f64, "Hor\u{e1}rio:", "09h:00min."),
            (676.0_f64, "Local:", "Sala 3"),
        ] {
            runs.push(run(50.0, baseline, 40.0, label));
            runs.push(run(250.0, baseline, 60.0, value));
        }
        assert_eq!(
            page_text(&runs, 0),
            "Data: 22/12/2026.\nHor\u{e1}rio: 09h:00min.\nLocal: Sala 3"
        );
    }

    #[test]
    fn wrapped_value_cells_keep_their_lines_together() {
        let runs = vec![
            run(50.0, 700.0, 40.0, "Prazo"),
            run(250.0, 700.0, 120.0, "180 dias corridos, contados"),
            run(250.0, 688.0, 120.0, "da ordem de servi\u{e7}o"),
            run(50.0, 660.0, 40.0, "Local"),
            run(250.0, 660.0, 120.0, "Avenida Central"),
        ];
        assert_eq!(
            page_text(&runs, 0),
            "Prazo 180 dias corridos, contados\nda ordem de servi\u{e7}o\n\nLocal Avenida Central"
        );
    }

    #[test]
    fn page_rotation_reads_in_the_visible_orientation() {
        let runs = vec![
            turned(
                [100.0_f64, 50.0_f64, 111.7_f64, 110.0_f64],
                (0.0_f64, -1.0_f64),
                "top line",
            ),
            turned(
                [88.0_f64, 50.0_f64, 99.7_f64, 110.0_f64],
                (0.0_f64, -1.0_f64),
                "bottom line",
            ),
        ];
        assert_eq!(page_text(&runs, 90), "top line\nbottom line");
        let upside_down = vec![
            turned(
                [100.0_f64, 50.0_f64, 140.0_f64, 61.7_f64],
                (-1.0_f64, 0.0_f64),
                "last",
            ),
            turned(
                [100.0_f64, 38.0_f64, 140.0_f64, 49.7_f64],
                (-1.0_f64, 0.0_f64),
                "first",
            ),
        ];
        assert_eq!(page_text(&upside_down, 180), "first\nlast");
    }

    #[test]
    fn sideways_text_is_emitted_after_the_main_pool() {
        let runs = vec![
            turned(
                [20.0_f64, 100.0_f64, 31.7_f64, 160.0_f64],
                (0.0_f64, 1.0_f64),
                "margin note",
            ),
            run(50.0, 700.0, 200.0, "main body text on the page"),
        ];
        assert_eq!(
            page_text(&runs, 0),
            "main body text on the page\n\nmargin note"
        );
    }

    #[test]
    fn overdrawn_duplicates_are_dropped() {
        let runs = vec![
            run(50.0, 700.0, 40.0, "Bold"),
            run(50.4, 700.0, 40.0, "Bold"),
            run(95.0, 700.0, 30.0, "text"),
        ];
        assert_eq!(page_text(&runs, 0), "Bold text");
    }

    #[test]
    fn out_of_order_pieces_land_where_they_are_drawn() {
        let runs = vec![
            run(289.0, 700.0, 66.0, "60 (sessenta)"),
            run(366.0, 700.0, 11.0, "as"),
            run(358.0, 700.0, 7.6, "di"),
            run(377.5, 700.0, 3.0, ","),
        ];
        assert_eq!(page_text(&runs, 0), "60 (sessenta) dias,");
    }

    #[test]
    fn degenerate_input_produces_empty_text() {
        assert_eq!(page_text(&[], 0), "");
        let runs = vec![
            run(f64::NAN, 700.0, 10.0, "nan"),
            run(10.0, f64::INFINITY, 10.0, "inf"),
            run(10.0, 10.0, 10.0, ""),
            Piece {
                item: TextItem {
                    rect: [0.0_f64; 4],
                    font_size: 0.0,
                    style: 0,
                    text: "x".to_owned(),
                },
                direction: (f64::NAN, 0.0_f64),
                bold: false,
                italic: false,
            },
        ];
        assert_eq!(page_text(&runs, 0), "");
    }

    #[test]
    fn hostile_layouts_stay_bounded() {
        let mut runs = Vec::new();
        for index in 0_i32..4_000_i32 {
            let x = f64::from(index.rem_euclid(97_i32)) * 7.0_f64;
            let y = f64::from(index.rem_euclid(211_i32)) * 3.0_f64;
            runs.push(run(x, y, 30.0, "ab"));
        }
        let text = page_text(&runs, 270);
        assert_ne!(text, "");
        let mut nested = Vec::new();
        for index in 0_i32..200_i32 {
            let offset = f64::from(index) * 2.0_f64;
            nested.push(run(offset, 700.0 - offset, 500.0 - offset, "n"));
        }
        assert_ne!(page_text(&nested, 0), "");
    }

    #[test]
    fn mutated_documents_never_panic() {
        let fixtures: [&[u8]; 5] = [
            include_bytes!("../tests/fixtures/pdf/links.pdf"),
            include_bytes!("../tests/fixtures/pdf/helvetica-winansi.pdf"),
            include_bytes!("../tests/fixtures/pdf/react-pdf-declaration.pdf"),
            include_bytes!("../tests/fixtures/pdf/rotated-cropped.pdf"),
            include_bytes!("../tests/fixtures/pdf/object-streams.pdf"),
        ];
        let limits = text_limits();
        let mut state = 0x9E37_79B9_7F4A_7C15_u64;
        let mut next = move || {
            state ^= state << 13_i32;
            state ^= state >> 7_i32;
            state ^= state << 17_i32;
            state
        };
        for fixture in fixtures {
            drop(document_text(fixture, PageRequest::Indexes(None), &limits, OPTIONS).unwrap());
            for _ in 0_i32..150_i32 {
                let mut bytes = fixture.to_vec();
                for _ in 0..=(next() & 7) {
                    let at = usize::try_from(next()).unwrap_or(0).rem_euclid(bytes.len());
                    if let Some(byte) = bytes.get_mut(at) {
                        *byte ^= u8::try_from(next().rem_euclid(255)).unwrap_or(1).max(1);
                    }
                }
                let cut = usize::try_from(next())
                    .unwrap_or(0)
                    .rem_euclid(bytes.len() + 1);
                if next().is_multiple_of(4) {
                    bytes.truncate(cut);
                }
                drop(black_box(document_text(
                    &bytes,
                    PageRequest::Indexes(None),
                    &limits,
                    OPTIONS,
                )));
            }
        }
    }

    #[test]
    fn page_selection_validates_indexes() {
        let limits = text_limits();
        let error = document_text(
            b"%PDF-1.4\n",
            PageRequest::Indexes(Some(&[0])),
            &limits,
            OPTIONS,
        )
        .unwrap_err();
        assert_eq!(error.code, FailureCode::InvalidPdf);
        let oversized = Limits {
            max_pdf_bytes: 4,
            ..Limits::default()
        };
        let error_2 = document_text(
            b"%PDF-1.4\n",
            PageRequest::Indexes(None),
            &oversized,
            OPTIONS,
        )
        .unwrap_err();
        assert_eq!(error_2.code, FailureCode::LimitExceeded);
    }
}

#[cfg(test)]
mod structure_tests {
    use super::*;
    use crate::test_pdf::build;
    use crate::test_pdf::stream_object;
    use crate::test_pdf::{PageSpec, Shuffle, bold, document, grid, page, rule, text};
    use core::fmt::Write as _;
    use core::hint::black_box;
    use proptest::prelude::*;
    use std::collections::HashMap;

    const PLAIN: TextOptions = TextOptions {
        markdown: false,
        merge_across_pages: false,
        drop_running: false,
    };
    const MARKDOWN: TextOptions = TextOptions {
        markdown: true,
        merge_across_pages: false,
        drop_running: false,
    };
    const OPTIONS: TextOptions = TextOptions {
        markdown: false,
        merge_across_pages: false,
        drop_running: true,
    };

    const LEFT_COLUMN: [&str; 8] = [
        "Dynamic languages such as JavaScript are hard",
        "to compile because no concrete type information",
        "is available, so traditional compilers emit code",
        "that handles every possible type combination at",
        "runtime and they are slower than they could be,",
        "which is why we present a new alternative that",
        "records hot loops while the program is running",
        "and is now the de facto standard for client-",
    ];

    const RIGHT_COLUMN: [&str; 7] = [
        "side web programming and it is used for the",
        "application logic of browser based productivity",
        "applications such as mail, documents and many",
        "collaboration suites that need fast startup and",
        "high performance, so virtual machines must keep",
        "both a low startup time and a good steady state",
        "for every client-side page the user may load.",
    ];

    const NARROW_COLUMNS: [[&str; 6]; 3] = [
        [
            "Bona fide residents of Puerto",
            "Rico are no longer required to",
            "have three or more qualifying",
            "children to be eligible for the",
            "credit under the new rules and",
            "may claim it if they have one.",
        ],
        [
            "Most paid preparers must file",
            "returns electronically when they",
            "prepare and file them, and your",
            "preparer may make you aware of",
            "this requirement and the options",
            "that are available to you now.",
        ],
        [
            "You can pay your taxes by making",
            "electronic payments online from",
            "a mobile device using the app or",
            "in cash, or by check or money",
            "order, and paying electronically",
            "is quick, easy and much faster.",
        ],
    ];

    fn tables_of(bytes: &[u8]) -> Vec<Table> {
        document_tables(
            bytes,
            PageRequest::Indexes(None),
            &text_limits(),
            TableMerge::PerPage,
            RunningContent::Drop,
        )
        .unwrap()
    }

    fn pages_of(bytes: &[u8], options: TextOptions) -> Vec<String> {
        document_text(bytes, PageRequest::Indexes(None), &text_limits(), options).unwrap()
    }

    #[test]
    fn markdown_fixtures_match_hand_written_goldens() {
        macro_rules! fixture {
            ($name:literal) => {
                (
                    $name,
                    include_bytes!(concat!("../tests/fixtures/pdf/", $name, ".pdf")).as_slice(),
                    include_str!(concat!("../tests/fixtures/pdf/", $name, ".md")),
                )
            };
        }
        let options = TextOptions {
            markdown: true,
            merge_across_pages: false,
            drop_running: true,
        };
        for (name, bytes, golden) in [
            fixture!("markdown-basics"),
            fixture!("markdown-hyphenation"),
            fixture!("markdown-page-continue"),
            fixture!("markdown-nested-lists"),
            fixture!("markdown-two-column"),
            fixture!("markdown-headings-react"),
        ] {
            let pages = pages_of(bytes, options);
            let joined = pages
                .iter()
                .filter(|page| !page.is_empty())
                .cloned()
                .collect::<Vec<_>>()
                .join("\n\n");
            assert_eq!(joined, golden.trim_end(), "{name}");
        }
    }

    fn cell(table: &Table, row: u32, col: u32) -> &Cell {
        table
            .cells
            .iter()
            .find(|cell| cell.row == row && cell.col == col)
            .unwrap()
    }

    fn price_table(top: f64) -> String {
        let rows = [top, top - 20.0_f64, top - 40.0_f64, top - 60.0_f64];
        let mut out = grid(&rows, &[50.0_f64, 200.0_f64, 350.0_f64]);
        for (index, (left, right)) in [("Item", "Valor"), ("Cimento", "12,50"), ("Areia", "8,00")]
            .into_iter()
            .enumerate()
        {
            let baseline = top - 12.0_f64 - 20.0_f64 * usize_to_f64(index);
            out.push_str(&text(55.0, baseline, 10.0, left));
            out.push_str(&text(205.0, baseline, 10.0, right));
        }
        out
    }

    #[test]
    fn ruled_grid_becomes_a_table() {
        let bytes = document(&[page(price_table(700.0))], &[]);
        let tables = tables_of(&bytes);
        assert_eq!(tables.len(), 1);
        let table = &tables[0];
        assert_eq!((table.page_index, table.rows, table.cols), (0, 3, 2));
        assert_eq!(table.cells.len(), 6);
        assert_eq!(cell(table, 0, 0).text, "Item");
        assert_eq!(cell(table, 2, 1).text, "8,00");
        assert!(
            (table.bbox[0] - 50.0).abs() < 1e-6_f64 && (table.bbox[2] - 350.0).abs() < 1e-6_f64
        );
        assert!(
            (table.bbox[1] - 640.0).abs() < 1e-6_f64 && (table.bbox[3] - 700.0).abs() < 1e-6_f64
        );
        let pages = pages_of(&bytes, PLAIN);
        assert_eq!(pages, ["Item Valor\nCimento 12,50\nAreia 8,00"]);
        let markdown = pages_of(&bytes, MARKDOWN);
        assert_eq!(
            markdown,
            ["| Item | Valor |\n| --- | --- |\n| Cimento | 12,50 |\n| Areia | 8,00 |"]
        );
    }

    #[test]
    fn merged_cells_report_spans() {
        let mut content = String::new();
        for y in [700.0_f64, 680.0_f64, 660.0_f64] {
            content.push_str(&rule(50.0, y, 350.0, y));
        }
        content.push_str(&rule(50.0, 660.0, 50.0, 700.0));
        content.push_str(&rule(350.0, 660.0, 350.0, 700.0));
        content.push_str(&rule(200.0, 660.0, 200.0, 680.0));
        content.push_str(&text(60.0, 688.0, 10.0, "Precos unitarios"));
        content.push_str(&text(60.0, 668.0, 10.0, "Cimento"));
        content.push_str(&text(210.0, 668.0, 10.0, "12,50"));
        let bytes = document(&[page(content)], &[]);
        let tables = tables_of(&bytes);
        assert_eq!(tables.len(), 1);
        let table = &tables[0];
        assert_eq!((table.rows, table.cols, table.cells.len()), (2, 2, 3));
        let header = cell(table, 0, 0);
        assert_eq!((header.row_span, header.col_span), (1, 2));
        assert_eq!(header.text, "Precos unitarios");
        assert!(
            (header.bbox[0] - 50.0).abs() < 1e-6_f64 && (header.bbox[2] - 350.0).abs() < 1e-6_f64
        );
        assert!(table.cells.iter().all(|cell| cell.col <= 1));
        let markdown = pages_of(&bytes, MARKDOWN);
        assert_eq!(
            markdown,
            ["| Precos unitarios |  |\n| --- | --- |\n| Cimento | 12,50 |"]
        );
    }

    #[test]
    fn row_spans_cover_missing_horizontal_edges() {
        let mut content = grid(
            &[700.0_f64, 680.0_f64, 660.0_f64, 640.0_f64],
            &[50.0_f64, 200.0_f64, 350.0_f64],
        );
        content = content.replace(
            "0.5 w 50 660 m 350 660 l S\n",
            "0.5 w 200 660 m 350 660 l S\n",
        );
        content.push_str(&text(55.0, 668.0, 10.0, "Grupo"));
        content.push_str(&text(205.0, 688.0, 10.0, "a"));
        content.push_str(&text(205.0, 668.0, 10.0, "b"));
        content.push_str(&text(205.0, 648.0, 10.0, "c"));
        let tables = tables_of(&document(&[page(content)], &[]));
        let spanning = tables[0]
            .cells
            .iter()
            .find(|cell| cell.text == "Grupo")
            .unwrap();
        assert_eq!((spanning.row, spanning.row_span), (1, 2));
    }

    fn borderless(rows: &[(&str, &str, &str)], top: f64) -> String {
        let mut out = String::new();
        for (index, (a, b, c)) in rows.iter().enumerate() {
            let baseline = top - 14.0_f64 * usize_to_f64(index);
            out.push_str(&text(50.0, baseline, 10.0, a));
            out.push_str(&text(200.0, baseline, 10.0, b));
            out.push_str(&text(350.0, baseline, 10.0, c));
        }
        out
    }

    fn alphanumerics(page: &str) -> usize {
        page.chars().filter(|ch| ch.is_alphanumeric()).count()
    }

    fn assert_no_markdown_loss(name: &str, bytes: &[u8]) {
        let plain = pages_of(bytes, OPTIONS).concat();
        let markdown = pages_of(bytes, MARKDOWN).concat();
        assert!(
            alphanumerics(&markdown) >= alphanumerics(&plain),
            "{name}:\n{plain}\n---\n{markdown}"
        );
    }

    #[test]
    fn bold_row_wrap_spanning_columns_is_not_dropped() {
        let mut content = String::new();
        content.push_str(&bold(50.0, 700.0, 10.0, "Item"));
        content.push_str(&bold(200.0, 700.0, 10.0, "Qtd"));
        content.push_str(&bold(350.0, 700.0, 10.0, "Valor"));
        content.push_str(&text(
            50.0,
            688.0,
            10.0,
            "TAILAH RICARDO BARBOSA assina o termo",
        ));
        content.push_str(&borderless(
            &[
                ("Cimento", "10", "125,00"),
                ("Areia", "4", "32,00"),
                ("Brita", "7", "91,00"),
            ],
            674.0,
        ));
        let bytes = document(&[page(content)], &[]);
        let markdown = pages_of(&bytes, MARKDOWN);
        assert!(
            markdown[0].contains("TAILAH RICARDO BARBOSA"),
            "{}",
            markdown[0]
        );
        assert_no_markdown_loss("bold-row-wrap", &bytes);
    }

    #[test]
    fn markdown_keeps_every_character_of_the_fixture_corpus() {
        macro_rules! fixture {
            ($name:literal) => {
                (
                    $name,
                    include_bytes!(concat!("../tests/fixtures/pdf/", $name, ".pdf")).as_slice(),
                )
            };
        }
        for (name, bytes) in [
            fixture!("broken-xref"),
            fixture!("habilitacao-150"),
            fixture!("helvetica-winansi"),
            fixture!("icp-signed"),
            fixture!("incremental-update"),
            fixture!("links"),
            fixture!("object-streams"),
            fixture!("react-pdf-declaration"),
            fixture!("rotated-cropped"),
            fixture!("markdown-basics"),
            fixture!("markdown-headings-react"),
            fixture!("markdown-hyphenation"),
            fixture!("markdown-nested-lists"),
            fixture!("markdown-page-continue"),
            fixture!("markdown-two-column"),
        ] {
            assert_no_markdown_loss(name, bytes);
        }
    }

    #[test]
    fn markdown_drops_recurring_page_edge_blocks_outside_the_bands() {
        let mut pages = Vec::new();
        for index in 0_i32..4_i32 {
            let shift = 30.0_f64 * f64::from(index);
            let mut content = String::new();
            content.push_str(&text(50.0, 650.0, 10.0, "FUNDACAO OSWALDO CRUZ"));
            content.push_str(&text(
                50.0,
                600.0 - shift,
                10.0,
                "Clausula repetida no corpo.",
            ));
            content.push_str(&text(
                50.0,
                400.0 - shift,
                10.0,
                &format!("Texto proprio da pagina {index}."),
            ));
            content.push_str(&text(
                50.0,
                150.0,
                10.0,
                &format!("Portaria 12/2026 pg. {}", index + 1_i32),
            ));
            pages.push(page(content));
        }
        let bytes = document(&pages, &[]);
        let options = TextOptions {
            markdown: true,
            merge_across_pages: false,
            drop_running: true,
        };
        let markdown = pages_of(&bytes, options);
        assert!(
            markdown[0].contains("FUNDACAO OSWALDO CRUZ"),
            "{}",
            markdown[0]
        );
        assert!(
            markdown[0].contains("Portaria 12/2026 pg. 1"),
            "{}",
            markdown[0]
        );
        for page_markdown in &markdown[1..] {
            assert!(!page_markdown.contains("FUNDACAO"), "{page_markdown}");
            assert!(!page_markdown.contains("Portaria"), "{page_markdown}");
            assert!(
                page_markdown.contains("Clausula repetida no corpo."),
                "{page_markdown}"
            );
            assert!(
                page_markdown.contains("Texto proprio da pagina"),
                "{page_markdown}"
            );
        }
        let kept = pages_of(&bytes, MARKDOWN);
        assert!(
            kept.iter()
                .all(|page_markdown| page_markdown.contains("Portaria"))
        );
    }

    #[test]
    fn borderless_aligned_columns_become_a_table() {
        let content = borderless(
            &[
                ("Item", "Qtd", "Valor"),
                ("Cimento", "10", "125,00"),
                ("Areia", "4", "32,00"),
                ("Brita", "7", "91,00"),
            ],
            700.0,
        );
        let bytes = document(&[page(content)], &[]);
        let tables = tables_of(&bytes);
        assert_eq!(tables.len(), 1);
        let table = &tables[0];
        assert_eq!((table.rows, table.cols), (4, 3));
        assert_eq!(cell(table, 1, 2).text, "125,00");
        assert_eq!(cell(table, 3, 0).text, "Brita");
        let markdown = pages_of(&bytes, MARKDOWN);
        assert_eq!(
            markdown,
            [
                "| Item | Qtd | Valor |\n| --- | --- | --- |\n| Cimento | 10 | 125,00 |\n| Areia | 4 | 32,00 |\n| Brita | 7 | 91,00 |"
            ]
        );
        let plain = pages_of(&bytes, PLAIN);
        assert_eq!(
            plain,
            ["Item Qtd Valor\nCimento 10 125,00\nAreia 4 32,00\nBrita 7 91,00"]
        );
    }

    #[test]
    fn numbered_clauses_are_not_tables() {
        let mut content = String::new();
        for (index, (marker, body)) in [
            ("3.1.", "Os licitantes cadastrarao a proposta no sistema."),
            ("3.2.", "A fase de habilitacao sucedera a de lances."),
            ("3.2.1.", "Documentos poderao ser exigidos depois."),
            ("a)", "Declaracao de inexistencia de fatos."),
        ]
        .iter()
        .enumerate()
        {
            let baseline = 700.0_f64 - 14.0_f64 * usize_to_f64(index);
            content.push_str(&text(50.0, baseline, 10.0, marker));
            content.push_str(&text(120.0, baseline, 10.0, body));
        }
        let bytes = document(&[page(content)], &[]);
        assert_eq!(tables_of(&bytes), []);
        let markdown = pages_of(&bytes, MARKDOWN);
        assert!(!markdown[0].contains("| --- |"), "{}", markdown[0]);
        assert!(is_marker("(12)"));
        assert!(is_marker("IV."));
        assert!(is_marker("\u{2022}"));
        assert!(!is_marker("12"));
        assert!(!is_marker("Valor:  total geral do item"));
    }

    #[test]
    fn wrapped_cell_lines_stay_in_their_row() {
        let mut content = borderless(
            &[
                ("Item", "Qtd", "Valor"),
                ("Cimento", "10", "125,00"),
                ("Areia", "4", "32,00"),
            ],
            700.0,
        );
        content.push_str(&text(50.0, 660.0, 10.0, "fina lavada"));
        let tables = tables_of(&document(&[page(content)], &[]));
        assert_eq!(tables.len(), 1);
        assert_eq!(tables[0].rows, 3);
        assert_eq!(cell(&tables[0], 2, 0).text, "Areia\nfina lavada");
    }

    #[test]
    fn heading_below_a_table_is_not_merged_into_the_last_cell() {
        let mut content = borderless(
            &[
                ("Item", "Qtd", "Valor"),
                ("Cimento", "10", "125,00"),
                ("Areia", "4", "32,00"),
            ],
            700.0,
        );
        content.push_str(&bold(50.0, 658.0, 10.0, "Observacoes"));
        let bytes = document(&[page(content.clone())], &[]);
        let tables = tables_of(&bytes);
        assert_eq!(tables[0].cells.len(), 9);
        assert_eq!(cell(&tables[0], 2, 0).text, "Areia");
        let markdown = pages_of(&bytes, MARKDOWN);
        assert!(markdown[0].ends_with("| Areia | 4 | 32,00 |\n\n## Observacoes"));
        let mut large = borderless(
            &[
                ("Item", "Qtd", "Valor"),
                ("Cimento", "10", "125,00"),
                ("Areia", "4", "32,00"),
            ],
            700.0,
        );
        large.push_str(&text(50.0, 658.0, 14.0, "Observacoes"));
        let tables_2 = tables_of(&document(&[page(large)], &[]));
        assert_eq!(cell(&tables_2[0], 2, 0).text, "Areia");
    }

    #[test]
    fn ruled_table_does_not_swallow_the_heading_below_it() {
        let mut content = price_table(700.0);
        content.push_str(&bold(50.0, 622.0, 12.0, "Informacoes Adicionais"));
        let bytes = document(&[page(content)], &[]);
        let tables = tables_of(&bytes);
        assert_eq!(tables.len(), 1);
        assert!(
            tables[0]
                .cells
                .iter()
                .all(|cell| !cell.text.contains("Informacoes"))
        );
        let pages = pages_of(&bytes, PLAIN);
        assert!(pages[0].ends_with("Areia 8,00\n\nInformacoes Adicionais"));
    }

    #[test]
    fn horizontal_fill_in_tables_tocs_and_off_page_text_are_handled() {
        let mut fill_in = String::new();
        fill_in.push_str(&rule(56.0, 652.0, 282.0, 652.0));
        fill_in.push_str(&rule(56.0, 554.0, 282.0, 554.0));
        fill_in.push_str(&bold(60.0, 636.0, 9.0, "Added cation"));
        fill_in.push_str(&bold(140.0, 636.0, 9.0, "Settling Rate"));
        for (idx, ion) in ["K+", "Na+", "Ca2+", "Al3+"].into_iter().enumerate() {
            fill_in.push_str(&text(60.0, 616.0 - usize_to_f64(idx) * 16.0, 9.0, ion));
        }
        let fill_tables = tables_of(&document(&[page(fill_in)], &[]));
        assert_eq!(fill_tables.len(), 1);
        assert_eq!((fill_tables[0].rows, fill_tables[0].cols), (5, 2));
        assert_eq!(cell(&fill_tables[0], 1, 0).text, "K+");
        assert_eq!(cell(&fill_tables[0], 1, 1).text, "");

        let mut toc = String::new();
        for (idx, (title, pg)) in [
            ("Introduction", "1"),
            ("1. Methods", "5"),
            ("2. Results", "12"),
            ("3. Discussion", "24"),
        ]
        .into_iter()
        .enumerate()
        {
            let baseline = 700.0_f64 - usize_to_f64(idx) * 16.0_f64;
            toc.push_str(&text(56.0, baseline, 10.0, title));
            toc.push_str(&text(360.0, baseline, 10.0, pg));
        }
        assert_eq!(tables_of(&document(&[page(toc)], &[])).len(), 0);

        let mut cropped = String::new();
        for idx in 0_usize..5_usize {
            let baseline = 700.0_f64 - usize_to_f64(idx) * 14.0_f64;
            cropped.push_str(&text(56.0, baseline, 10.0, "Visible chapter prose line"));
            cropped.push_str(&text(650.0, baseline, 10.0, "Off page spread content"));
        }
        let cropped_bytes = document(&[page(cropped)], &[]);
        assert_eq!(tables_of(&cropped_bytes).len(), 0);
        let cropped_md = pages_of(&cropped_bytes, MARKDOWN);
        assert!(cropped_md[0].contains("Visible chapter prose"));
        assert!(!cropped_md[0].contains("Off page spread"));
    }

    #[test]
    fn tables_split_by_a_page_break_are_reported_per_page() {
        let bytes = document(&[page(price_table(160.0)), page(price_table(780.0))], &[]);
        let tables = tables_of(&bytes);
        assert_eq!(tables.len(), 2);
        assert_eq!((tables[0].page_index, tables[1].page_index), (0, 1));
        assert_eq!(tables[0].rows, tables[1].rows);
        let second = document_tables(
            &bytes,
            PageRequest::Indexes(Some(&[1])),
            &text_limits(),
            TableMerge::PerPage,
            RunningContent::Drop,
        )
        .unwrap();
        assert_eq!(second.len(), 1);
        assert_eq!(second[0].page_index, 1);
        let missing = document_tables(
            &bytes,
            PageRequest::Indexes(Some(&[5])),
            &text_limits(),
            TableMerge::PerPage,
            RunningContent::Drop,
        )
        .unwrap_err();
        assert_eq!(missing.code, FailureCode::PageOutOfRange);
    }

    #[test]
    fn markdown_renders_a_continuation_once() {
        let bytes = document(&[page(price_table(160.0)), page(price_table(780.0))], &[]);
        let markdown = pages_of(
            &bytes,
            TextOptions {
                merge_across_pages: true,
                ..MARKDOWN
            },
        );
        assert_eq!(markdown[0].matches("| Item | Valor |").count(), 1);
        assert_eq!(markdown[0].matches("| Areia | 8,00 |").count(), 2);
        assert_eq!(markdown[1], "");
    }

    #[test]
    fn rotated_continuations_use_visible_columns_and_keep_page_boxes() {
        let rotated = |top| PageSpec {
            content: format!("q 0 1 -1 0 600 0 cm\n{}Q\n", price_table(top)),
            rotate: 90,
        };
        let bytes = document(&[rotated(125.0_f64), rotated(580.0_f64)], &[]);
        let fragments = tables_of(&bytes);
        assert_eq!(fragments.len(), 2);
        let tables = document_tables(
            &bytes,
            PageRequest::Indexes(None),
            &text_limits(),
            TableMerge::AcrossPages,
            RunningContent::Drop,
        )
        .unwrap();
        assert_eq!(tables.len(), 1);
        let table = &tables[0];
        assert_eq!(
            (table.page_index, table.last_page_index, table.rows),
            (0, 1, 5)
        );
        assert_eq!(table.bbox, fragments[0].bbox);
        assert_eq!(cell(table, 3, 0).bbox, cell(&fragments[1], 1, 0).bbox);
    }

    #[test]
    fn column_spans_in_header_do_not_block_headerless_continuations() {
        let columns = [50.0_f64, 150.0_f64, 250.0_f64, 350.0_f64];
        let mut first = grid(
            &[160.0_f64, 140.0_f64, 120.0_f64, 100.0_f64],
            &[50.0_f64, 250.0_f64, 350.0_f64],
        );
        first.push_str(&rule(150.0_f64, 100.0_f64, 150.0_f64, 140.0_f64));
        first.push_str(&text(55.0_f64, 148.0_f64, 10.0_f64, "Item and category"));
        first.push_str(&text(255.0_f64, 148.0_f64, 10.0_f64, "Price"));
        let mut second = grid(&[750.0_f64, 730.0_f64, 710.0_f64], &columns);
        for (page, baselines) in [
            (&mut first, [128.0_f64, 108.0_f64]),
            (&mut second, [738.0_f64, 718.0_f64]),
        ] {
            for y in baselines {
                page.push_str(&text(55.0_f64, y, 10.0_f64, "Cement"));
                page.push_str(&text(155.0_f64, y, 10.0_f64, "Building"));
                page.push_str(&text(255.0_f64, y, 10.0_f64, "12.50"));
            }
        }
        let bytes = document(&[page(first), page(second)], &[]);
        assert_eq!(tables_of(&bytes).len(), 2);
        let tables = document_tables(
            &bytes,
            PageRequest::Indexes(None),
            &text_limits(),
            TableMerge::AcrossPages,
            RunningContent::Drop,
        )
        .unwrap();
        assert_eq!(tables.len(), 1);
        assert_eq!((tables[0].rows, tables[0].cols), (5, 3));
        assert_eq!(cell(&tables[0], 0, 0).col_span, 2);
        assert_eq!(cell(&tables[0], 3, 1).text, "Building");
    }

    #[test]
    fn prose_and_table_share_a_page_in_reading_order() {
        let mut content = String::new();
        content.push_str(&text(
            50.0,
            780.0,
            10.0,
            "Introducao ao termo de referencia desta compra.",
        ));
        content.push_str(&text(
            50.0,
            766.0,
            10.0,
            "O quadro abaixo lista os itens previstos.",
        ));
        content.push_str(&price_table(740.0));
        content.push_str(&text(50.0, 600.0, 10.0, "Os valores incluem tributos."));
        let bytes = document(&[page(content)], &[]);
        let markdown = pages_of(&bytes, MARKDOWN);
        let page_text = &markdown[0];
        let intro = page_text.find("Introducao").unwrap();
        let table = page_text.find("| Item | Valor |").unwrap();
        let outro = page_text.find("Os valores").unwrap();
        assert!(intro < table && table < outro, "{page_text}");
        assert!(page_text.contains(
            "Introducao ao termo de referencia desta compra. O quadro abaixo lista os itens previstos."
        ));
        assert!(page_text.contains("| Areia | 8,00 |\n\nOs valores incluem tributos."));
        let plain = pages_of(&bytes, PLAIN);
        assert!(plain[0].contains("Item Valor\nCimento 12,50\nAreia 8,00\n\nOs valores"));
    }

    #[test]
    fn rotated_pages_report_tables_in_visible_orientation() {
        let content = format!("q 0 1 -1 0 600 0 cm\n{}Q\n", price_table(500.0));
        let spec = PageSpec {
            content,
            rotate: 90,
        };
        let bytes = document(&[spec], &[]);
        let tables = tables_of(&bytes);
        assert_eq!(tables.len(), 1);
        let table = &tables[0];
        assert_eq!((table.rows, table.cols), (3, 2));
        assert_eq!(cell(table, 0, 0).text, "Item");
        assert_eq!(cell(table, 2, 1).text, "8,00");
        let [x0, y0, x1, y1] = table.bbox;
        assert!(
            (x0 - 100.0).abs() < 1e-6_f64 && (x1 - 160.0).abs() < 1e-6_f64,
            "{:?}",
            table.bbox
        );
        assert!(
            (y0 - 50.0).abs() < 1e-6_f64 && (y1 - 350.0).abs() < 1e-6_f64,
            "{:?}",
            table.bbox
        );
        assert_eq!(
            pages_of(&bytes, PLAIN),
            ["Item Valor\nCimento 12,50\nAreia 8,00"]
        );
    }

    #[test]
    fn decorative_rules_and_empty_grids_are_not_tables() {
        let mut content = grid(
            &[700.0_f64, 680.0_f64, 660.0_f64],
            &[50.0_f64, 200.0_f64, 350.0_f64],
        );
        content.push_str(&text(50.0, 600.0, 10.0, "Texto solto"));
        let bytes = document(&[page(content)], &[]);
        assert_eq!(tables_of(&bytes), []);
        assert_eq!(pages_of(&bytes, PLAIN), ["Texto solto"]);
        let underline = format!(
            "{}{}",
            text(50.0, 700.0, 10.0, "Titulo sublinhado"),
            rule(50.0, 697.0, 150.0, 697.0)
        );
        assert_eq!(tables_of(&document(&[page(underline)], &[])), []);
    }

    #[test]
    fn page_sized_frames_do_not_count_as_tables() {
        let mut content = String::from("0.5 w 0 0 600 800 re S\n");
        content.push_str("30 30 540 740 re S\n");
        content.push_str(&rule(30.0, 400.0, 570.0, 400.0));
        content.push_str(&rule(300.0, 30.0, 300.0, 770.0));
        content.push_str(&text(40.0, 700.0, 10.0, "Quadro externo"));
        content.push_str(&text(310.0, 700.0, 10.0, "Coluna direita"));
        let tables = tables_of(&document(&[page(content)], &[]));
        assert!(tables.len() <= 1);
        let frame_only = format!(
            "0 0 600 800 re S {}",
            text(40.0, 700.0, 10.0, "Somente moldura")
        );
        assert_eq!(tables_of(&document(&[page(frame_only)], &[])), []);
    }

    #[test]
    fn two_text_columns_are_not_mistaken_for_a_table() {
        let mut content = String::new();
        for index in 0_i32..8_i32 {
            let baseline = 700.0_f64 - 12.0_f64 * f64::from(index);
            content.push_str(&text(
                50.0,
                baseline,
                10.0,
                "A coluna da esquerda traz um texto corrido bem longo que ocupa a largura toda",
            ));
            content.push_str(&text(
                320.0,
                baseline,
                10.0,
                "A coluna da direita traz outro texto corrido bem longo que ocupa a largura",
            ));
        }
        let bytes = document(&[page(content)], &[]);
        assert_eq!(tables_of(&bytes), []);
    }

    fn running_page(index: usize, header: &str, body: &[&str]) -> PageSpec {
        let mut content = String::new();
        content.push_str(&text(50.0, 50.0, 9.0, "Contato 3716-9911"));
        content.push_str(&text(50.0, 770.0, 9.0, header));
        content.push_str(&text(480.0, 770.0, 9.0, &format!("Pagina {index} de 4")));
        for (line, value) in body.iter().enumerate() {
            content.push_str(&text(50.0, 600.0 - 14.0 * usize_to_f64(line), 10.0, value));
        }
        content.push_str(&text(
            50.0,
            30.0,
            9.0,
            &format!("Edital 12/2026 - pg. {index}"),
        ));
        page(content)
    }

    fn running_document(header: impl Fn(usize) -> String) -> Vec<u8> {
        let bodies: [&[&str]; 4] = [
            &["Primeira linha do edital", "a sessao sera realizada na"],
            &["plataforma eletronica indicada", "Segunda linha"],
            &["Terceira pagina"],
            &["Quarta pagina"],
        ];
        let pages: Vec<PageSpec> = bodies
            .iter()
            .enumerate()
            .map(|(index, body)| running_page(index.saturating_add(1), &header(index), body))
            .collect();
        document(&pages, &[])
    }

    #[test]
    fn running_headers_and_footers_are_dropped() {
        let bytes = running_document(|_| "Prefeitura Municipal de Marilac".to_owned());
        let kept = pages_of(&bytes, PLAIN);
        assert!(kept[0].contains("Prefeitura Municipal de Marilac"));
        assert!(kept[0].contains("Edital 12/2026 - pg. 1"));
        let options = TextOptions {
            markdown: false,
            merge_across_pages: false,
            drop_running: true,
        };
        let dropped = pages_of(&bytes, options);
        assert_eq!(
            dropped,
            [
                "Prefeitura Municipal de Marilac\n\nPrimeira linha do edital\na sessao sera realizada na\n\nContato 3716-9911",
                "plataforma eletronica indicada\nSegunda linha",
                "Terceira pagina",
                "Quarta pagina",
            ]
        );
        let joined = dropped[..2].join("\n\n");
        assert!(joined.contains("realizada na\n\nContato 3716-9911\n\nplataforma"));
    }

    #[test]
    fn varying_headers_below_half_of_the_pages_are_kept() {
        let bytes = running_document(|index| format!("Capitulo {}", ["A", "B", "C", "D"][index]));
        let options = TextOptions {
            markdown: false,
            merge_across_pages: false,
            drop_running: true,
        };
        let pages = pages_of(&bytes, options);
        assert!(pages[0].starts_with("Capitulo A"));
        assert!(pages[1].starts_with("Capitulo B"));
        assert!(!pages[1].contains("Pagina 2"));
        assert!(!pages[1].contains("Edital 12/2026"));
    }

    #[test]
    fn single_pages_and_selected_pages_never_lose_their_header() {
        let bytes = running_document(|_| "Prefeitura Municipal de Marilac".to_owned());
        let options = TextOptions {
            markdown: false,
            merge_across_pages: false,
            drop_running: true,
        };
        let one = document_text(
            &bytes,
            PageRequest::Indexes(Some(&[0])),
            &text_limits(),
            options,
        )
        .unwrap();
        assert!(one[0].contains("Prefeitura Municipal de Marilac"));
    }

    #[test]
    fn running_keys_normalize_digits_and_spacing() {
        assert_eq!(running_key("Pagina  12  de 120"), "pagina # de #");
        assert_eq!(running_key("  7 "), "#");
        assert_eq!(running_key("Edital 12/2026"), "edital #/#");
        assert_eq!(running_key(""), "");
    }

    #[test]
    fn tables_inside_the_header_band_are_dropped_when_repeated() {
        let mut pages = Vec::new();
        for index in 0_i32..3_i32 {
            let mut content = grid(
                &[780.0_f64, 760.0_f64, 740.0_f64],
                &[50.0_f64, 250.0_f64, 450.0_f64],
            );
            content.push_str(&text(55.0, 768.0, 9.0, "Orgao"));
            content.push_str(&text(
                255.0,
                768.0,
                9.0,
                &format!("Pagina {}", index + 1_i32),
            ));
            content.push_str(&text(55.0, 748.0, 9.0, "Edital"));
            content.push_str(&text(255.0, 748.0, 9.0, "12/2026"));
            content.push_str(&text(50.0, 500.0, 10.0, "Corpo do documento"));
            pages.push(page(content));
        }
        let bytes = document(&pages, &[]);
        let options = TextOptions {
            markdown: false,
            merge_across_pages: false,
            drop_running: true,
        };
        assert_eq!(
            pages_of(&bytes, options),
            [
                "Corpo do documento",
                "Corpo do documento",
                "Corpo do documento"
            ]
        );
    }

    #[test]
    fn mutated_structured_documents_never_panic() {
        let mut content = price_table(700.0);
        content.push_str(&borderless(
            &[("A", "B", "C"), ("D", "E", "F"), ("G", "H", "I")],
            500.0,
        ));
        let fixture = document(&[page(content)], &[]);
        let limits = text_limits();
        let mut state = 0x2545_F491_4F6C_DD1D_u64;
        let mut next = move || {
            state ^= state << 13_i32;
            state ^= state >> 7_i32;
            state ^= state << 17_i32;
            state
        };
        for _ in 0_i32..300_i32 {
            let mut bytes = fixture.clone();
            for _ in 0..=next().rem_euclid(6) {
                let at = usize::try_from(next()).unwrap_or(0).rem_euclid(bytes.len());
                if let Some(byte) = bytes.get_mut(at) {
                    *byte = u8::try_from(next().rem_euclid(255)).unwrap_or(1).max(1);
                }
            }
            drop(black_box(document_tables(
                &bytes,
                PageRequest::Indexes(None),
                &limits,
                TableMerge::PerPage,
                RunningContent::Drop,
            )));
            drop(black_box(document_text(
                &bytes,
                PageRequest::Indexes(None),
                &limits,
                MARKDOWN,
            )));
        }
    }

    #[test]
    fn page_limit_violations_propagate_instead_of_emptying_pages() {
        let mut content = String::new();
        for index in 0_i32..20_i32 {
            content.push_str(&text(50.0, 700.0 - f64::from(index) * 20.0, 10.0, "linha"));
        }
        let bytes = document(&[page(text(50.0, 700.0, 10.0, "ok")), page(content)], &[]);
        let tight = Limits {
            max_items_per_page: 10,
            ..text_limits()
        };
        for options in [PLAIN, MARKDOWN] {
            let error =
                document_text(&bytes, PageRequest::Indexes(None), &tight, options).unwrap_err();
            assert_eq!(error.code, FailureCode::LimitExceeded);
        }
        let error = document_tables(
            &bytes,
            PageRequest::Indexes(None),
            &tight,
            TableMerge::PerPage,
            RunningContent::Drop,
        )
        .unwrap_err();
        assert_eq!(error.code, FailureCode::LimitExceeded);
        assert_eq!(
            document_text(&bytes, PageRequest::Indexes(Some(&[0])), &tight, PLAIN).unwrap(),
            ["ok"]
        );
    }

    #[test]
    fn malformed_page_content_still_degrades_to_an_empty_page() {
        let font = "/Resources << /Font << /F1 3 0 R >> >>";
        let broken = build(&[
            (1, "<< /Type /Catalog /Pages 2 0 R >>".to_owned()),
            (
                2,
                "<< /Type /Pages /Kids [4 0 R 6 0 R] /Count 2 >>".to_owned(),
            ),
            (
                3,
                "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>".to_owned(),
            ),
            (
                4,
                format!(
                    "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 600 800] /Contents 5 0 R {font} >>"
                ),
            ),
            (5, stream_object("", &text(50.0, 700.0, 10.0, "first"))),
            (
                6,
                format!(
                    "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 600 800] /Contents 7 0 R {font} >>"
                ),
            ),
            (7, stream_object("/Filter /FlateDecode", "xxxxx")),
        ]);
        let pages = pages_of(&broken, PLAIN);
        assert_eq!(pages, ["first", ""]);
    }

    #[test]
    fn markdown_links_follow_the_selected_pages() {
        let font = "/Resources << /Font << /F1 3 0 R >> >>";
        let link = |uri: &str| {
            format!(
                "<< /Type /Annot /Subtype /Link /Rect [45 695 120 712] /A << /S /URI /URI ({uri}) >> >>"
            )
        };
        let page = |contents: u32, annot: u32| {
            format!(
                "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 600 800] /Contents {contents} 0 R /Annots [{annot} 0 R] {font} >>"
            )
        };
        let bytes = build(&[
            (1, "<< /Type /Catalog /Pages 2 0 R >>".to_owned()),
            (
                2,
                "<< /Type /Pages /Kids [4 0 R 7 0 R] /Count 2 >>".to_owned(),
            ),
            (
                3,
                "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>".to_owned(),
            ),
            (4, page(5, 6)),
            (5, stream_object("", &text(50.0, 700.0, 10.0, "Site one"))),
            (6, link("https://example.com/one")),
            (7, page(8, 9)),
            (8, stream_object("", &text(50.0, 700.0, 10.0, "Site two"))),
            (9, link("https://example.com/two")),
        ]);
        let all = pages_of(&bytes, MARKDOWN);
        assert!(all[0].contains("(https://example.com/one)"), "{all:?}");
        assert!(all[1].contains("(https://example.com/two)"), "{all:?}");
        let second = document_text(
            &bytes,
            PageRequest::Indexes(Some(&[1])),
            &text_limits(),
            MARKDOWN,
        )
        .unwrap();
        assert_eq!(second, [all[1].clone()]);
        let reversed = document_text(
            &bytes,
            PageRequest::Indexes(Some(&[1, 0])),
            &text_limits(),
            MARKDOWN,
        )
        .unwrap();
        assert_eq!(reversed, [all[1].clone(), all[0].clone()]);
    }

    #[test]
    fn hostile_rulings_stay_bounded() {
        let mut content = String::new();
        for index in 0_i32..3_000_i32 {
            let y = 10.0_f64 + f64::from(index.rem_euclid(700_i32));
            let x = 10.0_f64 + f64::from(index.rem_euclid(500_i32));
            write!(
                content,
                "{x} {y} m {} {y} l S {x} {y} m {x} {} l S ",
                x + 40.0_f64,
                y + 30.0_f64
            )
            .unwrap();
        }
        content.push_str(&text(50.0, 700.0, 10.0, "texto"));
        let bytes = document(&[page(content)], &[]);
        drop(
            document_tables(
                &bytes,
                PageRequest::Indexes(None),
                &text_limits(),
                TableMerge::PerPage,
                RunningContent::Drop,
            )
            .unwrap(),
        );
        drop(document_text(&bytes, PageRequest::Indexes(None), &text_limits(), MARKDOWN).unwrap());
    }

    fn column_lines(x: f64, top: f64, size: f64, pitch: f64, lines: &[&str]) -> String {
        let mut out = String::new();
        for (index, line) in lines.iter().enumerate() {
            out.push_str(&text(x, top - pitch * usize_to_f64(index), size, line));
        }
        out
    }

    fn position(haystack: &str, needle: &str) -> usize {
        haystack
            .find(needle)
            .unwrap_or_else(|| panic!("{needle:?} missing from {haystack:?}"))
    }

    fn two_column_article() -> Vec<u8> {
        let mut content = bold(
            150.0,
            760.0,
            16.0,
            "Trace Based Compilation For Dynamic Code",
        );
        content.push_str(&text(
            160.0,
            735.0,
            10.0,
            "Someone Example and Another Person Example",
        ));
        content.push_str(&bold(50.0, 690.0, 11.0, "Abstract"));
        content.push_str(&column_lines(50.0, 672.0, 10.0, 12.0, &LEFT_COLUMN));
        content.push_str(&column_lines(305.0, 690.0, 10.0, 12.0, &RIGHT_COLUMN));
        content.push_str(&text(
            50.0,
            120.0,
            7.0,
            "Permission to make copies of this work is granted for classroom use.",
        ));
        document(&[page(content)], &[])
    }

    #[test]
    fn two_column_article_reads_the_whole_left_column_first() {
        let bytes = two_column_article();
        for options in [MARKDOWN, PLAIN] {
            let pages = pages_of(&bytes, options);
            let out = pages.first().unwrap();
            let title = position(out, "Trace Based Compilation");
            let left_start = position(out, "Dynamic languages such as JavaScript");
            let left_end = position(out, "records hot loops while the program");
            let right_start = position(out, "web programming and it is used");
            let right_end = position(out, "page the user may load");
            let note = position(out, "Permission to make copies");
            assert!(title < left_start, "{out}");
            assert!(left_start < left_end && left_end < right_start, "{out}");
            assert!(right_start < right_end && right_end < note, "{out}");
        }
        let markdown = pages_of(&bytes, MARKDOWN).concat();
        assert!(
            markdown.contains("the de facto standard for client-side web programming"),
            "{markdown}"
        );
    }

    fn narrow_columns() -> Vec<u8> {
        let mut content = String::new();
        for (column, lines) in NARROW_COLUMNS.iter().enumerate() {
            let x = 42.0_f64 + 135.0_f64 * usize_to_f64(column);
            content.push_str(&column_lines(x, 700.0, 8.0, 9.5, lines));
        }
        document(&[page(content)], &[])
    }

    #[test]
    fn tight_three_column_pages_read_column_by_column() {
        let bytes = narrow_columns();
        for options in [MARKDOWN, PLAIN] {
            let out = pages_of(&bytes, options).concat();
            let flat = out.split_whitespace().collect::<Vec<_>>().join(" ");
            assert!(
                flat.contains("Bona fide residents of Puerto Rico are no longer required to have"),
                "{out}"
            );
            let first = position(&flat, "may claim it if they have one.");
            let second = position(&flat, "Most paid preparers must file");
            let third = position(&flat, "You can pay your taxes");
            assert!(first < second && second < third, "{out}");
            assert!(!out.contains('|'), "{out}");
        }
        assert_eq!(tables_of(&bytes).len(), 0);
    }

    #[test]
    fn tight_justified_word_gaps_become_spaces() {
        let content = concat!(
            "BT /F1 10 Tf 1 0 0 1 50 700 Tm ",
            "[(is)-197(a)20(v)25(ailable,)-196(traditional)-197(compilers)] TJ ET\n",
            "BT /F1 10 Tf 1 0 0 1 50 680 Tm ",
            "[(W)80(e)-170(spe)-60(ci)-40(fic)15(ation)] TJ ET\n",
        );
        let bytes = document(&[page(content.to_owned())], &[]);
        for options in [MARKDOWN, PLAIN] {
            let out = pages_of(&bytes, options).concat();
            assert!(out.contains("is available, traditional compilers"), "{out}");
            assert!(out.contains("We speci"), "{out}");
            assert!(!out.contains("spe ci"), "{out}");
        }
    }

    #[test]
    fn numbered_code_lines_keep_their_indented_statement() {
        let mut content = String::new();
        let rows: [(&str, f64, &str); 6] = [
            ("1", 58.0, "for (var i = 2; i < 100; ++i) {"),
            ("2", 66.0, "if (!primes[i])"),
            ("3", 74.0, "continue;"),
            ("4", 66.0, "for (var k = i + i; i < 100; k += i)"),
            ("5", 120.0, "primes[k] = false;"),
            ("6", 58.0, "}"),
        ];
        for (row, (number, x, code)) in rows.iter().enumerate() {
            let y = 700.0_f64 - 10.0_f64 * usize_to_f64(row);
            content.push_str(&text(50.0, y, 8.0, number));
            content.push_str(&text(*x, y, 8.0, code));
        }
        let bytes = document(&[page(content)], &[]);
        for options in [MARKDOWN, PLAIN] {
            let out = pages_of(&bytes, options).concat();
            let flat = out.split_whitespace().collect::<Vec<_>>().join(" ");
            assert!(flat.contains("5 primes[k] = false; 6 }"), "{out}");
        }
    }

    #[test]
    fn wide_gutter_index_pages_read_column_by_column() {
        let mut content = String::new();
        for row in 0_usize..14_usize {
            let y = 700.0_f64 - 9.0_f64 * usize_to_f64(row);
            let odd = row.rem_euclid(2) == 1;
            let (first, second, third) = if odd {
                (
                    format!("Subtopic about it {row}"),
                    format!("Income statement {row}"),
                    format!("Related entry {row}"),
                )
            } else {
                (
                    format!("Heading {row} about topics 12"),
                    format!("11{row}0S:"),
                    format!("Another heading {row} 7"),
                )
            };
            let indent = if odd { 11.0_f64 } else { 0.0_f64 };
            content.push_str(&text(42.0 + indent, y, 7.5, &first));
            content.push_str(&text(145.0 + indent, y, 7.5, &second));
            content.push_str(&text(252.0 + indent, y, 7.5, &third));
            let level = 11.0_f64 * usize_to_f64(row.rem_euclid(4));
            content.push_str(&text(
                350.0 + level,
                y,
                7.5,
                &format!("Worksheet entry {row} 8"),
            ));
        }
        let bytes = document(&[page(content)], &[]);
        assert_eq!(tables_of(&bytes).len(), 0);
        let out = pages_of(&bytes, MARKDOWN).concat();
        let first = position(&out, "Subtopic about it 13");
        let second = position(&out, "1100S:");
        let third = position(&out, "Another heading 0 7");
        let fourth = position(&out, "Worksheet entry 0 8");
        assert!(first < second && second < third && third < fourth, "{out}");
        assert!(
            out.contains("Heading 0 about topics 12\n\nSubtopic about it 1"),
            "{out}"
        );
    }

    fn shared_break_row(row: usize) -> f64 {
        let gap = if row >= 4 { 12.0_f64 } else { 0.0_f64 };
        700.0_f64 - 12.0_f64 * usize_to_f64(row) - gap
    }

    #[test]
    fn large_margin_icons_do_not_bridge_the_column_gutter() {
        let mut content = String::new();
        for (row, line) in LEFT_COLUMN.iter().enumerate() {
            content.push_str(&text(50.0, shared_break_row(row), 10.0, line));
        }
        for (row, line) in RIGHT_COLUMN.iter().enumerate() {
            let x = if (1..=3).contains(&row) {
                310.0_f64
            } else {
                285.0_f64
            };
            content.push_str(&text(x, shared_break_row(row), 10.0, line));
        }
        content.push_str(&text(285.0, shared_break_row(2) - 13.7, 48.0, "!"));
        let bytes = document(&[page(content)], &[]);
        for options in [MARKDOWN, PLAIN] {
            let out = pages_of(&bytes, options).concat();
            let left_end = position(&out, "records hot loops while the program");
            let right_start = position(&out, "side web programming");
            assert!(left_end < right_start, "{out}");
        }
    }

    #[test]
    fn coincident_paragraph_breaks_keep_prose_columns() {
        let column = |x: f64, breaks: &[usize], lines: &[&str]| {
            let mut out = String::new();
            let mut y = 740.0_f64;
            for row in 0_usize..20_usize {
                if breaks.contains(&row) {
                    y -= 12.0_f64;
                }
                let line = lines
                    .get(row.rem_euclid(lines.len()))
                    .copied()
                    .unwrap_or_default();
                out.push_str(&text(x, y, 10.0, line));
                y -= 12.0_f64;
            }
            out
        };
        let mut content = column(50.0_f64, &[5, 10, 15], &LEFT_COLUMN);
        content.push_str(&column(285.0_f64, &[5, 10, 15, 16, 17, 18], &RIGHT_COLUMN));
        let bytes = document(&[page(content)], &[]);
        for options in [MARKDOWN, PLAIN] {
            let out = pages_of(&bytes, options).concat();
            let left_late = position(&out, "and is now the de facto standard");
            let right_start = position(&out, "side web programming");
            assert!(left_late < right_start, "{out}");
        }
    }

    #[test]
    fn bulleted_column_keeps_its_gutter() {
        let mut content = String::new();
        for (row, line) in LEFT_COLUMN.iter().enumerate() {
            content.push_str(&text(50.0, shared_break_row(row), 10.0, line));
        }
        for (row, line) in RIGHT_COLUMN.iter().enumerate() {
            let y = shared_break_row(row);
            if row == 0 || row == 4 {
                content.push_str(&text(285.0, y, 10.0, "\\225"));
            }
            content.push_str(&text(297.0, y, 10.0, line));
        }
        let bytes = document(&[page(content)], &[]);
        for options in [MARKDOWN, PLAIN] {
            let out = pages_of(&bytes, options).concat();
            let left_end = position(&out, "records hot loops while the program");
            let right_start = position(&out, "side web programming");
            assert!(left_end < right_start, "{out}");
        }
    }

    #[test]
    fn index_columns_are_lists_not_tables() {
        let entries = |label: &str| -> Vec<String> {
            (0_usize..7_usize)
                .flat_map(|index| {
                    [
                        format!("{label} heading number {index} 12"),
                        format!("Subentry about {label} topic 34"),
                    ]
                })
                .collect()
        };
        let (left, right) = (entries("Alpha"), entries("Omega"));
        let mut content = String::new();
        for (row, (first, second)) in left.iter().zip(&right).enumerate() {
            let y = 700.0_f64 - 9.0_f64 * usize_to_f64(row);
            let indent = if row.rem_euclid(2) == 0 {
                0.0_f64
            } else {
                11.0_f64
            };
            content.push_str(&text(42.0 + indent, y, 8.0, first));
            content.push_str(&text(178.0 + indent, y, 8.0, second));
        }
        let bytes = document(&[page(content)], &[]);
        assert_eq!(tables_of(&bytes).len(), 0);
        let out = pages_of(&bytes, MARKDOWN).concat();
        assert!(
            position(&out, "Alpha heading number 6") < position(&out, "Omega heading number 0"),
            "{out}"
        );
    }

    fn continued_paper() -> Vec<u8> {
        let mut first = column_lines(
            50.0,
            700.0,
            10.0,
            12.0,
            &[
                "To evaluate the importance of each component we varied",
                "the base model in different ways, measuring the change",
                "in performance on English to German translation on the",
            ],
        );
        first.push_str(&text(50.0, 64.5, 6.0, "\\206"));
        first.push_str(&text(
            53.6,
            60.0,
            8.0,
            "Work performed while at the research lab.",
        ));
        first.push_str(&text(
            50.0,
            48.0,
            8.0,
            "We used values of 2.8 and 3.7 TFLOPS for each GPU and",
        ));
        let mut second = text(
            50.0,
            760.0,
            10.0,
            "Table 3: Variations on the base model and their scores.",
        );
        second.push_str(&column_lines(
            50.0,
            700.0,
            10.0,
            12.0,
            &[
                "development set, which we report in the table above.",
                "We used beam search as described in the previous section.",
            ],
        ));
        document(&[page(first), page(second)], &[])
    }

    #[test]
    fn page_continuations_skip_footnotes_and_captions() {
        let pages = pages_of(&continued_paper(), MARKDOWN);
        let all = pages.join("\n\n");
        assert!(
            all.contains(
                "on English to German translation on the development set, which we report"
            ),
            "{all}"
        );
        assert!(
            all.contains("\u{2020} Work performed while at the research lab."),
            "{all}"
        );
        assert!(
            all.contains("TFLOPS for each GPU and\n") || all.ends_with("TFLOPS for each GPU and"),
            "{all}"
        );
        assert!(
            all.contains("Table 3: Variations on the base model and their scores."),
            "{all}"
        );
        assert!(!all.contains("translation on the Table 3"), "{all}");
    }

    fn word_counts(text: &str) -> HashMap<String, usize> {
        let mut counts = HashMap::new();
        for word in text.split(|ch: char| !ch.is_ascii_alphabetic()) {
            if !word.is_empty() {
                let count = counts.entry(word.to_owned()).or_insert(0_usize);
                *count = count.saturating_add(1);
            }
        }
        counts
    }

    fn column_page(
        seed: u64,
        columns: usize,
        size: u8,
        gutter: u8,
        rows: &[u8],
    ) -> (Vec<u8>, String) {
        const VOCABULARY: [&str; 12] = [
            "alpha", "bravo", "charlie", "delta", "echo", "foxtrot", "golf", "hotel", "india",
            "juliet", "kilo", "lima",
        ];
        let mut random = Shuffle(seed | 1);
        let points = f64::from(size);
        let gap = f64::from(gutter);
        let width = 520.0_f64 / usize_to_f64(columns) - gap;
        let mut content = String::new();
        let mut expected = String::new();
        for (column, &lines) in rows.iter().enumerate().take(columns) {
            let x = 40.0_f64 + (width + gap) * usize_to_f64(column);
            let top = 740.0_f64 - usize_to_f64(usize::try_from(random.next(60)).unwrap());
            for row in 0..usize::from(lines) {
                let fit =
                    f64_to_i64((width / (points * 0.6_f64)).max(6.0_f64)).saturating_sub(8_i64);
                let mut line = String::new();
                while i64::try_from(line.len()).unwrap() < fit {
                    if !line.is_empty() {
                        line.push(' ');
                    }
                    line.push_str(VOCABULARY[usize::try_from(random.next(12)).unwrap()]);
                }
                if line.is_empty() {
                    line.push_str(VOCABULARY[row.rem_euclid(12)]);
                }
                let y = top - points * 1.2_f64 * usize_to_f64(row);
                content.push_str(&text(x, y, points, &line));
                expected.push(' ');
                expected.push_str(&line);
            }
        }
        (document(&[page(content)], &[]), expected)
    }

    fn block_strategy() -> impl Strategy<Value = Block> {
        (
            0_u16..800,
            0_u16..800,
            0_u16..600,
            0_u16..600,
            0_usize..5,
            any::<bool>(),
        )
            .prop_map(|(first, second, left, right, lines, table)| {
                let (top, bottom) = (f64::from(first.max(second)), f64::from(first.min(second)));
                let (x0, x1) = (f64::from(left.min(right)), f64::from(left.max(right)));
                Block {
                    bottom,
                    last: 0,
                    last_center: top,
                    last_size: 10.0,
                    last_x0: x0,
                    last_x1: x1,
                    segments: vec![0; lines],
                    table: table.then_some(0),
                    top,
                    x0,
                    x1,
                }
            })
    }

    proptest! {
        #![proptest_config(ProptestConfig::with_cases(2_000))]

        #[test]
        fn reading_order_is_a_permutation(
            blocks in prop::collection::vec(block_strategy(), 0..64),
            columns_first in any::<bool>(),
        ) {
            let cut_order = if columns_first {
                CutOrder::ColumnsFirst
            } else {
                CutOrder::RowsFirst
            };
            let mut order = Vec::new();
            reading_order(&blocks, (0..blocks.len()).collect(), 0, cut_order, &mut order);
            order.sort_unstable();
            prop_assert_eq!(order, (0..blocks.len()).collect::<Vec<_>>());
        }
    }

    proptest! {
        #![proptest_config(ProptestConfig::with_cases(96))]

        #[test]
        fn column_layouts_keep_every_word_exactly_once(
            seed in any::<u64>(),
            columns in 1_usize..=5,
            size in 6_u8..14,
            gutter in 2_u8..48,
            rows in prop::collection::vec(1_u8..40, 5),
        ) {
            let (bytes, expected) = column_page(seed, columns, size, gutter, &rows);
            let want = word_counts(&expected);
            for options in [PLAIN, MARKDOWN] {
                prop_assert_eq!(&word_counts(&pages_of(&bytes, options).concat()), &want);
            }
        }
    }
}
