use alloc::collections::BTreeMap;
use core::fmt::{Result as FmtResult, Write as _};

use signature_kit_font::sfnt::Face;
use signature_kit_pdf_core::failure::{Failure, Outcome};

use crate::math::{
    TextRun, build_single_page_pdf, float_usize, measure_text, push_pdf_literal_char,
};

pub const MAX_FLOW_NODES: usize = 64;
pub const MAX_FLOW_EDGES: usize = 256;
pub const MAX_PARTICIPANTS: usize = 32;
pub const MAX_MESSAGES: usize = 128;
pub const MAX_GANTT_TASKS: usize = 128;
pub const MAX_GANTT_SECTIONS: usize = 32;

const KAPPA: f64 = 0.552_284_75_f64;
const INK: [f64; 3] = [0.09_f64, 0.12_f64, 0.17_f64];
const MUTED: [f64; 3] = [0.38_f64, 0.44_f64, 0.53_f64];
const ACCENT: [f64; 3] = [0.14_f64, 0.39_f64, 0.72_f64];
const SURFACE: [f64; 3] = [0.95_f64, 0.97_f64, 1.00_f64];
const DIAMOND_FILL: [f64; 3] = [0.99_f64, 0.96_f64, 0.89_f64];
const DIAMOND_STROKE: [f64; 3] = [0.76_f64, 0.48_f64, 0.08_f64];
const ACTIVATION_FILL: [f64; 3] = [0.85_f64, 0.91_f64, 0.98_f64];
const GRID_COLOR: [f64; 3] = [0.86_f64, 0.89_f64, 0.93_f64];
const ROW_STRIPE: [f64; 3] = [0.975_f64, 0.982_f64, 0.992_f64];
const DONE_FILL: [f64; 3] = [0.62_f64, 0.74_f64, 0.86_f64];
const ACTIVE_FILL: [f64; 3] = [0.16_f64, 0.48_f64, 0.84_f64];
const CRIT_FILL: [f64; 3] = [0.82_f64, 0.22_f64, 0.22_f64];
const MILESTONE_FILL: [f64; 3] = [0.85_f64, 0.52_f64, 0.07_f64];
const WHITE: [f64; 3] = [1.0_f64, 1.0_f64, 1.0_f64];

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
#[expect(
    clippy::exhaustive_enums,
    reason = "flowchart directions are a fixed closed set"
)]
pub enum Direction {
    LeftRight,
    TopDown,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
#[expect(
    clippy::exhaustive_enums,
    reason = "flowchart node shapes are a fixed closed set"
)]
pub enum NodeShape {
    Diamond,
    Rect,
    Rounded,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
#[expect(
    clippy::exhaustive_enums,
    reason = "flowchart edge styles are a fixed closed set"
)]
pub enum EdgeKind {
    Dashed,
    Open,
    Solid,
    Thick,
}

#[derive(Clone, Debug, Eq, PartialEq)]
#[expect(
    clippy::exhaustive_structs,
    reason = "flowchart node definition has a fixed field layout"
)]
pub struct FlowNode {
    pub id: String,
    pub label: String,
    pub shape: NodeShape,
}

#[derive(Clone, Debug, Eq, PartialEq)]
#[expect(
    clippy::exhaustive_structs,
    reason = "flowchart edge definition has a fixed field layout"
)]
pub struct FlowEdge {
    pub from: usize,
    pub kind: EdgeKind,
    pub label: Option<String>,
    pub to: usize,
}

#[derive(Clone, Debug, Eq, PartialEq)]
#[expect(
    clippy::exhaustive_structs,
    reason = "flowchart AST has a fixed field layout"
)]
pub struct Flowchart {
    pub direction: Direction,
    pub edges: Vec<FlowEdge>,
    pub nodes: Vec<FlowNode>,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
#[expect(
    clippy::exhaustive_enums,
    reason = "sequence arrow styles are a fixed closed set"
)]
pub enum ArrowKind {
    AsyncDashed,
    AsyncSolid,
    SyncDashed,
    SyncSolid,
}

#[derive(Clone, Debug, Eq, PartialEq)]
#[expect(
    clippy::exhaustive_structs,
    reason = "sequence participant record has a fixed field layout"
)]
pub struct Participant {
    pub id: String,
    pub label: String,
}

#[derive(Clone, Debug, Eq, PartialEq)]
#[expect(
    clippy::exhaustive_structs,
    reason = "sequence message record has a fixed field layout"
)]
pub struct SequenceMessage {
    pub activate_target: bool,
    pub deactivate_source: bool,
    pub from: usize,
    pub kind: ArrowKind,
    pub text: String,
    pub to: usize,
}

#[derive(Clone, Debug, Eq, PartialEq)]
#[expect(
    clippy::exhaustive_enums,
    reason = "sequence events are messages, activations, or notes"
)]
pub enum SequenceEvent {
    Activate(usize),
    Deactivate(usize),
    Message(SequenceMessage),
    Note {
        from: usize,
        text: String,
        to: usize,
    },
}

#[derive(Clone, Debug, Eq, PartialEq)]
#[expect(
    clippy::exhaustive_structs,
    reason = "sequence diagram AST has a fixed field layout"
)]
pub struct Sequence {
    pub events: Vec<SequenceEvent>,
    pub participants: Vec<Participant>,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
#[expect(
    clippy::exhaustive_enums,
    reason = "gantt task statuses are a fixed closed set"
)]
pub enum TaskStatus {
    Active,
    Critical,
    Default,
    Done,
    Milestone,
}

#[derive(Clone, Debug, Eq, PartialEq)]
#[expect(
    clippy::exhaustive_structs,
    reason = "gantt task record has a fixed field layout"
)]
pub struct GanttTask {
    pub duration_days: u32,
    pub id: Option<String>,
    pub label: String,
    pub section: usize,
    pub start_day: i64,
    pub status: TaskStatus,
}

#[derive(Clone, Debug, Eq, PartialEq)]
#[expect(
    clippy::exhaustive_structs,
    reason = "gantt diagram AST has a fixed field layout"
)]
pub struct Gantt {
    pub sections: Vec<String>,
    pub tasks: Vec<GanttTask>,
    pub title: Option<String>,
}

#[derive(Clone, Debug, Eq, PartialEq)]
#[expect(
    clippy::exhaustive_enums,
    reason = "supported Mermaid diagram kinds are flowchart, sequence, and gantt"
)]
pub enum Diagram {
    Flowchart(Flowchart),
    Gantt(Gantt),
    Sequence(Sequence),
}

#[derive(Clone, Copy, Debug, PartialEq)]
#[expect(
    clippy::exhaustive_structs,
    reason = "diagram style parameters form a fixed configuration struct"
)]
pub struct Style {
    pub font_size: f64,
    pub padding: f64,
}

impl Default for Style {
    #[inline]
    fn default() -> Self {
        Self {
            font_size: 10.0_f64,
            padding: 18.0_f64,
        }
    }
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
#[expect(
    clippy::exhaustive_enums,
    reason = "label horizontal alignment options are fixed"
)]
pub enum TextAlign {
    Center,
    Left,
    Right,
}

#[derive(Clone, Debug, PartialEq)]
#[expect(
    clippy::exhaustive_enums,
    reason = "diagram vector primitives are rectangles, polygons, and polylines"
)]
pub enum DrawPrimitive {
    Polygon {
        fill: Option<[f64; 3]>,
        points: Vec<[f64; 2]>,
        stroke: Option<[f64; 3]>,
        stroke_width: f64,
    },
    Polyline {
        dashed: bool,
        points: Vec<[f64; 2]>,
        stroke: [f64; 3],
        stroke_width: f64,
    },
    Rect {
        fill: Option<[f64; 3]>,
        height: f64,
        radius: f64,
        stroke: Option<[f64; 3]>,
        stroke_width: f64,
        width: f64,
        x: f64,
        y: f64,
    },
}

#[derive(Clone, Debug, PartialEq)]
#[expect(
    clippy::exhaustive_structs,
    reason = "placed diagram text label has a fixed coordinate contract"
)]
pub struct TextLabel {
    pub align: TextAlign,
    pub color: [f64; 3],
    pub font_size: f64,
    pub text: String,
    pub x: f64,
    pub y: f64,
}

#[derive(Clone, Debug, PartialEq)]
#[expect(
    clippy::exhaustive_structs,
    reason = "laid-out diagram geometry has fixed dimensions and primitive lists"
)]
pub struct Layout {
    pub height: f64,
    pub labels: Vec<TextLabel>,
    pub primitives: Vec<DrawPrimitive>,
    pub width: f64,
}

struct ParsedNode {
    explicit_shape: bool,
    id: String,
    label: String,
    shape: NodeShape,
}

#[derive(Clone, Copy, Eq, PartialEq)]
enum NeighborSide {
    Children,
    Parents,
}

#[derive(Clone, Copy, Eq, PartialEq)]
enum EdgeRoute {
    Back,
    Forward,
}

#[derive(Clone, Copy, Eq, PartialEq)]
enum DashStyle {
    Dashed,
    Solid,
}

impl Layout {
    #[expect(
        clippy::missing_errors_doc,
        reason = "errors are returned through the crate Outcome contract"
    )]
    #[expect(
        clippy::missing_inline_in_public_items,
        reason = "release LTO chooses inlining across crate boundaries"
    )]
    pub fn to_pdf_document(&self, face: Option<&Face<'_>>, padding: f64) -> Outcome<Vec<u8>> {
        if !padding.is_finite() || padding < 0.0_f64 {
            return Err(Failure::request("Diagram PDF padding must be non-negative"));
        }
        let page_w = (self.width + padding * 2.0_f64).max(32.0_f64);
        let page_h = (self.height + padding * 2.0_f64).max(32.0_f64);
        let mut graphics = String::new();
        emit_primitives(
            &self.primitives,
            self.height,
            padding,
            padding,
            &mut graphics,
        );
        let runs: Vec<TextRun<'_>> = self
            .labels
            .iter()
            .map(|label| TextRun {
                color: label.color,
                font_size: label.font_size,
                text: label.text.as_str(),
                x: padding + label_left_x(label, face),
                y: padding + (self.height - label.y),
            })
            .collect();
        build_single_page_pdf(page_w, page_h, &graphics, &runs, face)
    }

    #[must_use]
    #[expect(
        clippy::missing_inline_in_public_items,
        reason = "release LTO chooses inlining across crate boundaries"
    )]
    pub fn to_pdf_ops(&self, origin_x: f64, origin_y: f64, font_name: &str) -> String {
        let mut out = String::new();
        out.push_str("q\n");
        emit_primitives(&self.primitives, self.height, origin_x, origin_y, &mut out);
        for label in &self.labels {
            let [red, green, blue] = label.color;
            let text_x = label_left_x(label, None);
            let pdf_y = origin_y + (self.height - label.y);
            let _head: FmtResult = write!(
                out,
                "{red:.3} {green:.3} {blue:.3} rg BT /{font_name} {:.2} Tf 1 0 0 1 {:.3} {:.3} Tm (",
                label.font_size,
                origin_x + text_x,
                pdf_y
            );
            for ch in label.text.chars() {
                push_pdf_literal_char(&mut out, ch);
            }
            out.push_str(") Tj ET\n");
        }
        out.push_str("Q\n");
        out
    }
}

#[expect(
    clippy::missing_errors_doc,
    reason = "errors are returned through the crate Outcome contract"
)]
#[expect(
    clippy::missing_inline_in_public_items,
    reason = "release LTO chooses inlining across crate boundaries"
)]
pub fn parse(source: &str) -> Outcome<Diagram> {
    let lines: Vec<&str> = source
        .lines()
        .map(strip_mermaid_comment)
        .map(str::trim)
        .filter(|line| !line.is_empty())
        .collect();
    let Some(&header) = lines.first() else {
        return Err(Failure::request("Mermaid diagram input is empty"));
    };
    let rest = lines.get(1..).unwrap_or_default();
    let mut parts = header.split_whitespace();
    let kind = parts.next().unwrap_or_default();
    match kind {
        "flowchart" | "graph" => {
            let dir_token = parts.next().unwrap_or("TD").trim_end_matches(';');
            let direction = match dir_token {
                "TD" | "TB" => Direction::TopDown,
                "LR" => Direction::LeftRight,
                other => {
                    return Err(Failure::request(format!(
                        "Unsupported flowchart direction: {other}"
                    )));
                }
            };
            Ok(Diagram::Flowchart(parse_flowchart(direction, rest)?))
        }
        "sequenceDiagram" => Ok(Diagram::Sequence(parse_sequence(rest)?)),
        "gantt" => Ok(Diagram::Gantt(parse_gantt(rest)?)),
        other => Err(Failure::request(format!(
            "Unsupported Mermaid diagram type: {other}"
        ))),
    }
}

#[expect(
    clippy::missing_errors_doc,
    reason = "errors are returned through the crate Outcome contract"
)]
#[expect(
    clippy::missing_inline_in_public_items,
    reason = "release LTO chooses inlining across crate boundaries"
)]
pub fn layout(diagram: &Diagram, face: Option<&Face<'_>>, style: Style) -> Outcome<Layout> {
    if !style.font_size.is_finite()
        || style.font_size <= 0.0_f64
        || style.font_size > 72.0_f64
        || !style.padding.is_finite()
        || style.padding < 0.0_f64
    {
        return Err(Failure::request("Invalid Mermaid diagram style parameters"));
    }
    match diagram {
        Diagram::Flowchart(flow) => Ok(layout_flowchart(flow, face, style)),
        Diagram::Sequence(seq) => Ok(layout_sequence(seq, face, style)),
        Diagram::Gantt(gantt) => Ok(layout_gantt(gantt, face, style)),
    }
}

#[expect(
    clippy::missing_errors_doc,
    reason = "errors are returned through the crate Outcome contract"
)]
#[expect(
    clippy::missing_inline_in_public_items,
    reason = "release LTO chooses inlining across crate boundaries"
)]
pub fn render_pdf(source: &str, face: Option<&Face<'_>>, style: Style) -> Outcome<Vec<u8>> {
    let diagram = parse(source)?;
    let laid = layout(&diagram, face, style)?;
    laid.to_pdf_document(face, style.padding)
}

fn strip_mermaid_comment(line: &str) -> &str {
    line.find("%%")
        .and_then(|pos| line.get(..pos))
        .unwrap_or(line)
}

fn parse_flowchart(direction: Direction, lines: &[&str]) -> Outcome<Flowchart> {
    let mut nodes: Vec<FlowNode> = Vec::new();
    let mut ids: BTreeMap<String, usize> = BTreeMap::new();
    let mut edges: Vec<FlowEdge> = Vec::new();

    for &raw_line in lines {
        for statement in raw_line.split(';') {
            let trimmed = statement.trim();
            if trimmed.is_empty()
                || trimmed.starts_with("subgraph ")
                || trimmed == "end"
                || trimmed.starts_with("style ")
                || trimmed.starts_with("classDef ")
                || trimmed.starts_with("class ")
            {
                continue;
            }
            parse_flow_statement(trimmed, &mut nodes, &mut ids, &mut edges)?;
        }
    }
    if nodes.is_empty() {
        return Err(Failure::request("Flowchart must contain at least one node"));
    }
    Ok(Flowchart {
        direction,
        edges,
        nodes,
    })
}

fn parse_flow_statement(
    statement: &str,
    nodes: &mut Vec<FlowNode>,
    ids: &mut BTreeMap<String, usize>,
    edges: &mut Vec<FlowEdge>,
) -> Outcome<()> {
    let mut rest = statement.trim();
    let (first_node, after_first) = parse_node_token(rest)?;
    let mut left_idx = upsert_flow_node(nodes, ids, first_node)?;
    rest = after_first.trim_start();

    while !rest.is_empty() {
        let Some((kind, label, after_edge)) = parse_flow_edge_op(rest) else {
            return Err(Failure::request(format!(
                "Invalid flowchart syntax near: {rest}"
            )));
        };
        let (right_node, after_right) = parse_node_token(after_edge.trim_start())?;
        let right_idx = upsert_flow_node(nodes, ids, right_node)?;
        if edges.len() >= MAX_FLOW_EDGES {
            return Err(Failure::limit("Flowchart exceeds maximum edge limit"));
        }
        edges.push(FlowEdge {
            from: left_idx,
            kind,
            label,
            to: right_idx,
        });
        left_idx = right_idx;
        rest = after_right.trim_start();
    }
    Ok(())
}

fn upsert_flow_node(
    nodes: &mut Vec<FlowNode>,
    ids: &mut BTreeMap<String, usize>,
    parsed: ParsedNode,
) -> Outcome<usize> {
    if let Some(&idx) = ids.get(&parsed.id) {
        if parsed.explicit_shape
            && let Some(slot) = nodes.get_mut(idx)
        {
            slot.label = parsed.label;
            slot.shape = parsed.shape;
        }
        return Ok(idx);
    }
    if nodes.len() >= MAX_FLOW_NODES {
        return Err(Failure::limit("Flowchart exceeds maximum 64-node limit"));
    }
    let idx = nodes.len();
    let _prev = ids.insert(parsed.id.clone(), idx);
    nodes.push(FlowNode {
        id: parsed.id,
        label: parsed.label,
        shape: parsed.shape,
    });
    Ok(idx)
}

fn parse_node_token(input: &str) -> Outcome<(ParsedNode, &str)> {
    let bytes = input.as_bytes();
    let mut id_end = 0_usize;
    while let Some(&byte) = bytes.get(id_end) {
        if byte.is_ascii_alphanumeric() || byte == b'_' || byte == b'-' {
            if byte == b'-'
                && bytes
                    .get(id_end.saturating_add(1))
                    .is_some_and(|&next| next == b'-' || next == b'.' || next == b'>')
            {
                break;
            }
            id_end = id_end.saturating_add(1);
        } else {
            break;
        }
    }
    if id_end == 0 {
        return Err(Failure::request(format!(
            "Expected flowchart node identifier near: {input}"
        )));
    }
    let id = input.get(..id_end).unwrap_or_default().to_owned();
    let rest = input.get(id_end..).unwrap_or_default();

    let shapes: [(&str, &str, NodeShape); 4] = [
        ("([", "])", NodeShape::Rounded),
        ("[", "]", NodeShape::Rect),
        ("(", ")", NodeShape::Rounded),
        ("{", "}", NodeShape::Diamond),
    ];
    for (open, close, shape) in shapes {
        if let Some(after_open) = rest.strip_prefix(open) {
            let Some(close_pos) = after_open.find(close) else {
                return Err(Failure::request(format!(
                    "Unclosed node shape delimiter '{open}' for node {id}"
                )));
            };
            let raw_label = after_open.get(..close_pos).unwrap_or_default().trim();
            let label = raw_label
                .strip_prefix('"')
                .and_then(|inner| inner.strip_suffix('"'))
                .unwrap_or(raw_label)
                .to_owned();
            let tail = after_open
                .get(close_pos.saturating_add(close.len())..)
                .unwrap_or_default();
            return Ok((
                ParsedNode {
                    explicit_shape: true,
                    id,
                    label,
                    shape,
                },
                tail,
            ));
        }
    }

    Ok((
        ParsedNode {
            explicit_shape: false,
            label: id.clone(),
            id,
            shape: NodeShape::Rect,
        },
        rest,
    ))
}

fn parse_flow_edge_op(input: &str) -> Option<(EdgeKind, Option<String>, &str)> {
    let prefixes: [(&str, EdgeKind); 5] = [
        ("-.->", EdgeKind::Dashed),
        ("==>", EdgeKind::Thick),
        ("-->", EdgeKind::Solid),
        ("---", EdgeKind::Open),
        ("->", EdgeKind::Solid),
    ];
    for (op, kind) in prefixes {
        if let Some(after_op) = input.strip_prefix(op) {
            let trimmed = after_op.trim_start();
            if let Some(after_pipe) = trimmed.strip_prefix('|')
                && let Some(end_pipe) = after_pipe.find('|')
            {
                let label = after_pipe.get(..end_pipe)?.trim().to_owned();
                let tail = after_pipe.get(end_pipe.saturating_add(1)..)?;
                return Some((kind, (!label.is_empty()).then_some(label), tail));
            }
            return Some((kind, None, trimmed));
        }
    }
    if let Some(after_dash) = input.strip_prefix("-- ")
        && let Some(end_pos) = after_dash.find("-->")
    {
        let label = after_dash.get(..end_pos)?.trim().to_owned();
        let tail = after_dash.get(end_pos.saturating_add(3)..)?;
        return Some((EdgeKind::Solid, (!label.is_empty()).then_some(label), tail));
    }
    if let Some(after_dot) = input.strip_prefix("-. ")
        && let Some(end_pos) = after_dot.find(".->")
    {
        let label = after_dot.get(..end_pos)?.trim().to_owned();
        let tail = after_dot.get(end_pos.saturating_add(3)..)?;
        return Some((EdgeKind::Dashed, (!label.is_empty()).then_some(label), tail));
    }
    None
}

fn layout_flowchart(flow: &Flowchart, face: Option<&Face<'_>>, style: Style) -> Layout {
    let count = flow.nodes.len();
    let back_edges = find_back_edges(count, &flow.edges);
    let ranks = assign_ranks(count, &flow.edges, &back_edges);
    let max_rank = ranks.iter().copied().max().unwrap_or(0);
    let mut layers: Vec<Vec<usize>> = vec![Vec::new(); max_rank.saturating_add(1)];
    for (idx, &rank) in ranks.iter().enumerate() {
        if let Some(layer) = layers.get_mut(rank) {
            layer.push(idx);
        }
    }
    reduce_crossings(&mut layers, &flow.edges, &back_edges);

    let sizes: Vec<[f64; 2]> = flow
        .nodes
        .iter()
        .map(|node| measure_flow_node(node, face, style.font_size))
        .collect();
    let (rects, total_w, total_h, channel) =
        place_flow_layers(&layers, &sizes, flow.direction, &back_edges);

    let mut primitives = Vec::new();
    let mut labels = Vec::new();
    emit_flow_edges(
        flow,
        &rects,
        &back_edges,
        channel,
        face,
        style,
        &mut primitives,
        &mut labels,
    );
    emit_flow_nodes(flow, &rects, style, &mut primitives, &mut labels);

    Layout {
        height: total_h,
        labels,
        primitives,
        width: total_w,
    }
}

fn place_flow_layers(
    layers: &[Vec<usize>],
    sizes: &[[f64; 2]],
    direction: Direction,
    back_edges: &[bool],
) -> (Vec<[f64; 4]>, f64, f64, f64) {
    let rank_gap = match direction {
        Direction::TopDown => 42.0_f64,
        Direction::LeftRight => 54.0_f64,
    };
    let node_gap = 26.0_f64;
    let layer_extents: Vec<(f64, f64)> = layers
        .iter()
        .map(|layer| {
            let mut primary_max = 0.0_f64;
            let mut cross_sum = 0.0_f64;
            for (pos, &node_idx) in layer.iter().enumerate() {
                let [node_w, node_h] = sizes.get(node_idx).copied().unwrap_or([80.0_f64, 32.0_f64]);
                let (primary, cross) = match direction {
                    Direction::TopDown => (node_h, node_w),
                    Direction::LeftRight => (node_w, node_h),
                };
                primary_max = primary_max.max(primary);
                cross_sum += cross;
                if pos > 0 {
                    cross_sum += node_gap;
                }
            }
            (primary_max, cross_sum)
        })
        .collect();

    let max_cross = layer_extents
        .iter()
        .map(|&(_, cross)| cross)
        .fold(0.0_f64, f64::max);
    let back_margin = if back_edges.iter().any(|&flag| flag) {
        28.0_f64
    } else {
        0.0_f64
    };

    let mut rects: Vec<[f64; 4]> = vec![[0.0_f64; 4]; sizes.len()];
    let mut primary_cursor = 0.0_f64;
    for (rank_idx, layer) in layers.iter().enumerate() {
        let (primary_extent, cross_extent) = layer_extents
            .get(rank_idx)
            .copied()
            .unwrap_or((36.0_f64, 80.0_f64));
        let mut cross_cursor = (max_cross - cross_extent) * 0.5_f64;
        for &node_idx in layer {
            let [node_w, node_h] = sizes.get(node_idx).copied().unwrap_or([80.0_f64, 32.0_f64]);
            let rect = match direction {
                Direction::TopDown => [
                    cross_cursor,
                    primary_cursor + (primary_extent - node_h) * 0.5_f64,
                    node_w,
                    node_h,
                ],
                Direction::LeftRight => [
                    primary_cursor + (primary_extent - node_w) * 0.5_f64,
                    cross_cursor,
                    node_w,
                    node_h,
                ],
            };
            if let Some(slot) = rects.get_mut(node_idx) {
                *slot = rect;
            }
            cross_cursor += match direction {
                Direction::TopDown => node_w + node_gap,
                Direction::LeftRight => node_h + node_gap,
            };
        }
        primary_cursor += primary_extent + rank_gap;
    }
    let total_primary = (primary_cursor - rank_gap).max(40.0_f64);
    let (total_w, total_h) = match direction {
        Direction::TopDown => (max_cross + back_margin, total_primary),
        Direction::LeftRight => (total_primary, max_cross + back_margin),
    };
    (rects, total_w, total_h, max_cross + 16.0_f64)
}

#[expect(
    clippy::too_many_arguments,
    reason = "edge emission threads layout geometry and primitive output buffers"
)]
fn emit_flow_edges(
    flow: &Flowchart,
    rects: &[[f64; 4]],
    back_edges: &[bool],
    channel: f64,
    face: Option<&Face<'_>>,
    style: Style,
    primitives: &mut Vec<DrawPrimitive>,
    labels: &mut Vec<TextLabel>,
) {
    for (edge_idx, edge) in flow.edges.iter().enumerate() {
        let Some(&from_r) = rects.get(edge.from) else {
            continue;
        };
        let Some(&to_r) = rects.get(edge.to) else {
            continue;
        };
        let route = if back_edges.get(edge_idx).copied().unwrap_or(false) {
            EdgeRoute::Back
        } else {
            EdgeRoute::Forward
        };
        let points = route_flow_edge(from_r, to_r, flow.direction, route, channel);
        let stroke_w = match edge.kind {
            EdgeKind::Thick => 2.1_f64,
            EdgeKind::Dashed | EdgeKind::Open | EdgeKind::Solid => 1.15_f64,
        };
        primitives.push(DrawPrimitive::Polyline {
            dashed: matches!(edge.kind, EdgeKind::Dashed),
            points: points.clone(),
            stroke: MUTED,
            stroke_width: stroke_w,
        });
        if !matches!(edge.kind, EdgeKind::Open)
            && let (Some(&tail), Some(&tip)) =
                (points.get(points.len().saturating_sub(2)), points.last())
        {
            primitives.push(arrowhead(tail, tip, 7.0_f64, 3.6_f64, MUTED));
        }
        if let Some(text) = &edge.label {
            let mid = polyline_midpoint(&points);
            let label_size = (style.font_size * 0.85_f64).max(7.5_f64);
            let tw = measure_text(text, label_size, face);
            let pill_w = tw + 8.0_f64;
            let pill_h = label_size + 5.0_f64;
            primitives.push(DrawPrimitive::Rect {
                fill: Some(WHITE),
                height: pill_h,
                radius: 3.0_f64,
                stroke: Some(GRID_COLOR),
                stroke_width: 0.6_f64,
                width: pill_w,
                x: mid[0] - pill_w * 0.5_f64,
                y: mid[1] - pill_h * 0.5_f64,
            });
            labels.push(TextLabel {
                align: TextAlign::Center,
                color: INK,
                font_size: label_size,
                text: text.clone(),
                x: mid[0],
                y: mid[1] + label_size * 0.34_f64,
            });
        }
    }
}

fn emit_flow_nodes(
    flow: &Flowchart,
    rects: &[[f64; 4]],
    style: Style,
    primitives: &mut Vec<DrawPrimitive>,
    labels: &mut Vec<TextLabel>,
) {
    for (idx, node) in flow.nodes.iter().enumerate() {
        let Some(&[nx, ny, width, height]) = rects.get(idx) else {
            continue;
        };
        match node.shape {
            NodeShape::Rect => primitives.push(DrawPrimitive::Rect {
                fill: Some(SURFACE),
                height,
                radius: 2.0_f64,
                stroke: Some(ACCENT),
                stroke_width: 1.2_f64,
                width,
                x: nx,
                y: ny,
            }),
            NodeShape::Rounded => primitives.push(DrawPrimitive::Rect {
                fill: Some(SURFACE),
                height,
                radius: (height * 0.45_f64).min(12.0_f64),
                stroke: Some(ACCENT),
                stroke_width: 1.2_f64,
                width,
                x: nx,
                y: ny,
            }),
            NodeShape::Diamond => primitives.push(DrawPrimitive::Polygon {
                fill: Some(DIAMOND_FILL),
                points: vec![
                    [nx + width * 0.5_f64, ny],
                    [nx + width, ny + height * 0.5_f64],
                    [nx + width * 0.5_f64, ny + height],
                    [nx, ny + height * 0.5_f64],
                ],
                stroke: Some(DIAMOND_STROKE),
                stroke_width: 1.2_f64,
            }),
        }
        labels.push(TextLabel {
            align: TextAlign::Center,
            color: INK,
            font_size: style.font_size,
            text: node.label.clone(),
            x: nx + width * 0.5_f64,
            y: ny + height * 0.5_f64 + style.font_size * 0.34_f64,
        });
    }
}

fn measure_flow_node(node: &FlowNode, face: Option<&Face<'_>>, font_size: f64) -> [f64; 2] {
    let tw = measure_text(&node.label, font_size, face);
    match node.shape {
        NodeShape::Diamond => [
            (tw * 1.48_f64 + 28.0_f64).max(76.0_f64),
            (font_size * 2.8_f64 + 16.0_f64).max(46.0_f64),
        ],
        NodeShape::Rect | NodeShape::Rounded => [
            (tw + 26.0_f64).max(68.0_f64),
            (font_size * 1.6_f64 + 14.0_f64).max(30.0_f64),
        ],
    }
}

fn find_back_edges(node_count: usize, edges: &[FlowEdge]) -> Vec<bool> {
    let mut adj: Vec<Vec<(usize, usize)>> = vec![Vec::new(); node_count];
    for (idx, edge) in edges.iter().enumerate() {
        if let Some(list) = adj.get_mut(edge.from) {
            list.push((edge.to, idx));
        }
    }
    let mut state = vec![0_u8; node_count];
    let mut back = vec![false; edges.len()];
    for start in 0..node_count {
        if state.get(start).copied().unwrap_or(0) != 0 {
            continue;
        }
        let mut stack: Vec<(usize, usize)> = vec![(start, 0)];
        if let Some(slot) = state.get_mut(start) {
            *slot = 1;
        }
        while let Some((node, next_pos)) = stack.pop() {
            let neighbors = adj.get(node).map_or(&[][..], Vec::as_slice);
            if let Some(&(target, edge_idx)) = neighbors.get(next_pos) {
                stack.push((node, next_pos.saturating_add(1)));
                match state.get(target).copied().unwrap_or(0) {
                    0 => {
                        if let Some(slot) = state.get_mut(target) {
                            *slot = 1;
                        }
                        stack.push((target, 0));
                    }
                    1 => {
                        if let Some(flag) = back.get_mut(edge_idx) {
                            *flag = true;
                        }
                    }
                    _ => {}
                }
            } else if let Some(slot) = state.get_mut(node) {
                *slot = 2;
            }
        }
    }
    back
}

fn assign_ranks(node_count: usize, edges: &[FlowEdge], back_edges: &[bool]) -> Vec<usize> {
    let mut indeg = vec![0_usize; node_count];
    let mut out: Vec<Vec<usize>> = vec![Vec::new(); node_count];
    for (idx, edge) in edges.iter().enumerate() {
        if back_edges.get(idx).copied().unwrap_or(false) || edge.from == edge.to {
            continue;
        }
        if let Some(list) = out.get_mut(edge.from) {
            list.push(edge.to);
        }
        if let Some(slot) = indeg.get_mut(edge.to) {
            *slot = slot.saturating_add(1);
        }
    }
    let mut queue: Vec<usize> = (0..node_count)
        .filter(|&node| indeg.get(node).copied().unwrap_or(0) == 0)
        .collect();
    let mut ranks = vec![0_usize; node_count];
    let mut head = 0_usize;
    while let Some(&node) = queue.get(head) {
        head = head.saturating_add(1);
        let node_rank = ranks.get(node).copied().unwrap_or(0);
        for &target in out.get(node).map_or(&[][..], Vec::as_slice) {
            if let Some(slot) = ranks.get_mut(target) {
                *slot = (*slot).max(node_rank.saturating_add(1));
            }
            if let Some(deg) = indeg.get_mut(target) {
                *deg = deg.saturating_sub(1);
                if *deg == 0 {
                    queue.push(target);
                }
            }
        }
    }
    ranks
}

fn reduce_crossings(layers: &mut [Vec<usize>], edges: &[FlowEdge], back_edges: &[bool]) {
    let layer_count = layers.len();
    if layer_count <= 1 {
        return;
    }
    for pass in 0..4_usize {
        if pass.is_multiple_of(2) {
            for rank in 1..layer_count {
                sort_layer_by_barycenter(
                    layers,
                    rank,
                    rank.saturating_sub(1),
                    edges,
                    back_edges,
                    NeighborSide::Parents,
                );
            }
        } else {
            for rank in (0..layer_count.saturating_sub(1)).rev() {
                sort_layer_by_barycenter(
                    layers,
                    rank,
                    rank.saturating_add(1),
                    edges,
                    back_edges,
                    NeighborSide::Children,
                );
            }
        }
    }
}

fn sort_layer_by_barycenter(
    layers: &mut [Vec<usize>],
    rank: usize,
    ref_rank: usize,
    edges: &[FlowEdge],
    back_edges: &[bool],
    side: NeighborSide,
) {
    let mut ref_pos: BTreeMap<usize, usize> = BTreeMap::new();
    if let Some(ref_layer) = layers.get(ref_rank) {
        for (idx, &node) in ref_layer.iter().enumerate() {
            let _prev = ref_pos.insert(node, idx);
        }
    }
    let Some(layer) = layers.get_mut(rank) else {
        return;
    };
    let mut scored: Vec<(usize, f64, usize)> = layer
        .iter()
        .enumerate()
        .map(|(orig_pos, &node)| {
            let mut sum = 0.0_f64;
            let mut deg = 0_usize;
            for (edge_idx, edge) in edges.iter().enumerate() {
                if back_edges.get(edge_idx).copied().unwrap_or(false) {
                    continue;
                }
                let neighbor = match side {
                    NeighborSide::Parents if edge.to == node => Some(edge.from),
                    NeighborSide::Children if edge.from == node => Some(edge.to),
                    NeighborSide::Parents | NeighborSide::Children => None,
                };
                if let Some(other) = neighbor
                    && let Some(&pos) = ref_pos.get(&other)
                {
                    sum += float_usize(pos);
                    deg = deg.saturating_add(1);
                }
            }
            let bary = if deg > 0 {
                sum / float_usize(deg)
            } else {
                float_usize(orig_pos)
            };
            (node, bary, orig_pos)
        })
        .collect();
    scored.sort_by(|left, right| {
        left.1
            .total_cmp(&right.1)
            .then_with(|| left.2.cmp(&right.2))
    });
    *layer = scored.into_iter().map(|(node, _, _)| node).collect();
}

fn route_flow_edge(
    from: [f64; 4],
    to: [f64; 4],
    direction: Direction,
    route: EdgeRoute,
    channel: f64,
) -> Vec<[f64; 2]> {
    let [fx, fy, fw, fh] = from;
    let [tx, ty, tw, th] = to;
    match (direction, route) {
        (Direction::TopDown, EdgeRoute::Forward) => {
            let sx = fx + fw * 0.5_f64;
            let sy = fy + fh;
            let ex = tx + tw * 0.5_f64;
            let ey = ty;
            if (sx - ex).abs() < 1.0_f64 {
                vec![[sx, sy], [ex, ey]]
            } else {
                let mid_y = f64::midpoint(sy, ey);
                vec![[sx, sy], [sx, mid_y], [ex, mid_y], [ex, ey]]
            }
        }
        (Direction::TopDown, EdgeRoute::Back) => {
            let sy = fy + fh * 0.5_f64;
            let ey = ty + th * 0.5_f64;
            vec![[fx + fw, sy], [channel, sy], [channel, ey], [tx + tw, ey]]
        }
        (Direction::LeftRight, EdgeRoute::Forward) => {
            let sx = fx + fw;
            let sy = fy + fh * 0.5_f64;
            let ex = tx;
            let ey = ty + th * 0.5_f64;
            if (sy - ey).abs() < 1.0_f64 {
                vec![[sx, sy], [ex, ey]]
            } else {
                let mid_x = f64::midpoint(sx, ex);
                vec![[sx, sy], [mid_x, sy], [mid_x, ey], [ex, ey]]
            }
        }
        (Direction::LeftRight, EdgeRoute::Back) => {
            let sx = fx + fw * 0.5_f64;
            let ex = tx + tw * 0.5_f64;
            vec![[sx, fy + fh], [sx, channel], [ex, channel], [ex, ty + th]]
        }
    }
}

fn segment_len(first: [f64; 2], second: [f64; 2]) -> f64 {
    let dx = second[0] - first[0];
    let dy = second[1] - first[1];
    (dx * dx + dy * dy).sqrt()
}

fn polyline_midpoint(points: &[[f64; 2]]) -> [f64; 2] {
    if points.len() < 2 {
        return points.first().copied().unwrap_or([0.0_f64, 0.0_f64]);
    }
    let mut total = 0.0_f64;
    for pair in points.windows(2) {
        if let [first, second] = *pair {
            total += segment_len(first, second);
        }
    }
    let half = total * 0.5_f64;
    let mut acc = 0.0_f64;
    for pair in points.windows(2) {
        if let [first, second] = *pair {
            let seg = segment_len(first, second);
            if acc + seg >= half && seg > 1e-6_f64 {
                let ratio = (half - acc) / seg;
                return [
                    first[0] + (second[0] - first[0]) * ratio,
                    first[1] + (second[1] - first[1]) * ratio,
                ];
            }
            acc += seg;
        }
    }
    points.first().copied().unwrap_or([0.0_f64, 0.0_f64])
}

fn arrowhead(
    tail: [f64; 2],
    tip: [f64; 2],
    length: f64,
    half_width: f64,
    color: [f64; 3],
) -> DrawPrimitive {
    let dx = tip[0] - tail[0];
    let dy = tip[1] - tail[1];
    let dist = (dx * dx + dy * dy).sqrt().max(1e-6_f64);
    let ux = dx / dist;
    let uy = dy / dist;
    let bx = tip[0] - ux * length;
    let by = tip[1] - uy * length;
    let px = -uy * half_width;
    let py = ux * half_width;
    DrawPrimitive::Polygon {
        fill: Some(color),
        points: vec![tip, [bx + px, by + py], [bx - px, by - py]],
        stroke: None,
        stroke_width: 0.0_f64,
    }
}

fn parse_sequence(lines: &[&str]) -> Outcome<Sequence> {
    let mut participants: Vec<Participant> = Vec::new();
    let mut ids: BTreeMap<String, usize> = BTreeMap::new();
    let mut events: Vec<SequenceEvent> = Vec::new();

    for &line in lines {
        if let Some(rest) = line
            .strip_prefix("participant ")
            .or_else(|| line.strip_prefix("actor "))
        {
            let (id, label) = rest.split_once(" as ").map_or_else(
                || {
                    let clean = rest.trim().to_owned();
                    (clean.clone(), clean)
                },
                |(left, right)| (left.trim().to_owned(), right.trim().to_owned()),
            );
            let _idx = upsert_participant(&mut participants, &mut ids, &id, Some(&label))?;
            continue;
        }
        if let Some(target) = line.strip_prefix("activate ") {
            let idx = upsert_participant(&mut participants, &mut ids, target.trim(), None)?;
            events.push(SequenceEvent::Activate(idx));
            continue;
        }
        if let Some(target) = line.strip_prefix("deactivate ") {
            let idx = upsert_participant(&mut participants, &mut ids, target.trim(), None)?;
            events.push(SequenceEvent::Deactivate(idx));
            continue;
        }
        if let Some(rest) = line.strip_prefix("Note ")
            && let Some((spec, text)) = rest.split_once(':')
        {
            let trimmed_spec = spec.trim();
            let target_spec = trimmed_spec
                .strip_prefix("over ")
                .or_else(|| trimmed_spec.strip_prefix("right of "))
                .or_else(|| trimmed_spec.strip_prefix("left of "))
                .unwrap_or(trimmed_spec);
            let (first_id, second_id) = target_spec.split_once(',').map_or_else(
                || (target_spec.trim(), target_spec.trim()),
                |(left, right)| (left.trim(), right.trim()),
            );
            let from = upsert_participant(&mut participants, &mut ids, first_id, None)?;
            let to = upsert_participant(&mut participants, &mut ids, second_id, None)?;
            events.push(SequenceEvent::Note {
                from,
                text: text.trim().to_owned(),
                to,
            });
            continue;
        }
        if let Some(msg) = parse_sequence_message(line, &mut participants, &mut ids)? {
            if events.len() >= MAX_MESSAGES.saturating_mul(2) {
                return Err(Failure::limit("Sequence diagram exceeds message limit"));
            }
            events.push(SequenceEvent::Message(msg));
        }
    }
    if participants.is_empty() {
        return Err(Failure::request(
            "Sequence diagram must contain at least one participant",
        ));
    }
    Ok(Sequence {
        events,
        participants,
    })
}

fn upsert_participant(
    participants: &mut Vec<Participant>,
    ids: &mut BTreeMap<String, usize>,
    id: &str,
    explicit_label: Option<&str>,
) -> Outcome<usize> {
    if id.is_empty() {
        return Err(Failure::request("Participant identifier cannot be empty"));
    }
    if let Some(&idx) = ids.get(id) {
        if let (Some(label), Some(slot)) = (explicit_label, participants.get_mut(idx)) {
            label.clone_into(&mut slot.label);
        }
        return Ok(idx);
    }
    if participants.len() >= MAX_PARTICIPANTS {
        return Err(Failure::limit("Sequence diagram exceeds participant limit"));
    }
    let idx = participants.len();
    let _prev = ids.insert(id.to_owned(), idx);
    participants.push(Participant {
        id: id.to_owned(),
        label: explicit_label.unwrap_or(id).to_owned(),
    });
    Ok(idx)
}

fn parse_sequence_message(
    line: &str,
    participants: &mut Vec<Participant>,
    ids: &mut BTreeMap<String, usize>,
) -> Outcome<Option<SequenceMessage>> {
    let operators: [(&str, ArrowKind); 4] = [
        ("-->>", ArrowKind::SyncDashed),
        ("->>", ArrowKind::SyncSolid),
        ("-->", ArrowKind::AsyncDashed),
        ("->", ArrowKind::AsyncSolid),
    ];
    for (op, kind) in operators {
        if let Some(op_pos) = line.find(op) {
            let left = line.get(..op_pos).unwrap_or_default().trim();
            let right_full = line
                .get(op_pos.saturating_add(op.len())..)
                .unwrap_or_default();
            let (mut target_part, text) = right_full.split_once(':').map_or_else(
                || (right_full.trim(), ""),
                |(target, message)| (target.trim(), message.trim()),
            );
            let mut activate_target = false;
            let mut deactivate_source = false;
            if let Some(stripped) = target_part.strip_prefix('+') {
                activate_target = true;
                target_part = stripped.trim();
            } else if let Some(stripped) = target_part.strip_prefix('-') {
                deactivate_source = true;
                target_part = stripped.trim();
            }
            let from = upsert_participant(participants, ids, left, None)?;
            let to = upsert_participant(participants, ids, target_part, None)?;
            return Ok(Some(SequenceMessage {
                activate_target,
                deactivate_source,
                from,
                kind,
                text: text.to_owned(),
                to,
            }));
        }
    }
    Ok(None)
}

fn layout_sequence(seq: &Sequence, face: Option<&Face<'_>>, style: Style) -> Layout {
    let box_h = (style.font_size * 1.8_f64 + 10.0_f64).max(28.0_f64);
    let (centers, box_widths, total_w) = compute_sequence_columns(seq, face, style);

    let mut y_pos = box_h + 24.0_f64;
    let mut active_starts: Vec<Vec<f64>> = vec![Vec::new(); seq.participants.len()];
    let mut activations: Vec<(usize, f64, f64)> = Vec::new();
    let mut message_primitives = Vec::new();
    let mut labels = Vec::new();

    for event in &seq.events {
        emit_sequence_event(
            event,
            &centers,
            face,
            style,
            &mut y_pos,
            &mut active_starts,
            &mut activations,
            &mut message_primitives,
            &mut labels,
        );
    }

    let lifeline_bottom = y_pos + 6.0_f64;
    for (idx, stack) in active_starts.into_iter().enumerate() {
        for start_y in stack {
            activations.push((idx, start_y, lifeline_bottom - 4.0_f64));
        }
    }

    let mut primitives = Vec::new();
    for &cx in &centers {
        primitives.push(DrawPrimitive::Polyline {
            dashed: true,
            points: vec![[cx, box_h], [cx, lifeline_bottom]],
            stroke: MUTED,
            stroke_width: 0.9_f64,
        });
    }
    for (idx, start_y, end_y) in activations {
        let cx = centers.get(idx).copied().unwrap_or(40.0_f64);
        primitives.push(DrawPrimitive::Rect {
            fill: Some(ACTIVATION_FILL),
            height: (end_y - start_y).max(12.0_f64),
            radius: 1.5_f64,
            stroke: Some(ACCENT),
            stroke_width: 0.9_f64,
            width: 10.0_f64,
            x: cx - 5.0_f64,
            y: start_y,
        });
    }
    primitives.extend(message_primitives);
    emit_sequence_boxes(
        seq,
        &centers,
        &box_widths,
        box_h,
        lifeline_bottom,
        style,
        &mut primitives,
        &mut labels,
    );

    Layout {
        height: lifeline_bottom + box_h,
        labels,
        primitives,
        width: total_w,
    }
}

fn compute_sequence_columns(
    seq: &Sequence,
    face: Option<&Face<'_>>,
    style: Style,
) -> (Vec<f64>, Vec<f64>, f64) {
    let box_widths: Vec<f64> = seq
        .participants
        .iter()
        .map(|participant| {
            (measure_text(&participant.label, style.font_size, face) + 24.0_f64).max(76.0_f64)
        })
        .collect();
    let mut min_span_gap = 128.0_f64;
    for event in &seq.events {
        if let SequenceEvent::Message(msg) = event {
            let span = msg.from.abs_diff(msg.to).max(1);
            let label_w = measure_text(&msg.text, style.font_size * 0.9_f64, face) + 26.0_f64;
            min_span_gap = min_span_gap.max(label_w / float_usize(span));
        }
    }
    let mut centers = Vec::with_capacity(seq.participants.len());
    let mut cursor = 0.0_f64;
    for (idx, &bw) in box_widths.iter().enumerate() {
        let half = bw * 0.5_f64;
        if idx == 0 {
            centers.push(half);
            cursor = half;
        } else {
            let prev_half = box_widths
                .get(idx.saturating_sub(1))
                .copied()
                .unwrap_or(76.0_f64)
                * 0.5_f64;
            cursor += (prev_half + half + 24.0_f64).max(min_span_gap);
            centers.push(cursor);
        }
    }
    let total_w = centers.last().copied().unwrap_or(80.0_f64)
        + box_widths.last().copied().unwrap_or(80.0_f64) * 0.5_f64
        + 24.0_f64;
    (centers, box_widths, total_w)
}

#[expect(
    clippy::too_many_arguments,
    reason = "sequence event emission threads timeline state and output buffers"
)]
fn emit_sequence_event(
    event: &SequenceEvent,
    centers: &[f64],
    face: Option<&Face<'_>>,
    style: Style,
    y_pos: &mut f64,
    active_starts: &mut [Vec<f64>],
    activations: &mut Vec<(usize, f64, f64)>,
    primitives: &mut Vec<DrawPrimitive>,
    labels: &mut Vec<TextLabel>,
) {
    let row_step = 34.0_f64;
    match event {
        SequenceEvent::Activate(idx) => {
            if let Some(stack) = active_starts.get_mut(*idx) {
                stack.push(*y_pos - 10.0_f64);
            }
        }
        SequenceEvent::Deactivate(idx) => {
            if let Some(start_y) = active_starts.get_mut(*idx).and_then(Vec::pop) {
                activations.push((*idx, start_y, *y_pos));
            }
        }
        SequenceEvent::Note { from, to, text } => {
            let x0 = centers.get(*from).copied().unwrap_or(40.0_f64);
            let x1 = centers.get(*to).copied().unwrap_or(x0);
            let note_size = (style.font_size * 0.88_f64).max(8.0_f64);
            let tw = measure_text(text, note_size, face) + 16.0_f64;
            let width = ((x0.max(x1) + 36.0_f64) - (x0.min(x1) - 36.0_f64)).max(tw);
            let cx = f64::midpoint(x0, x1);
            let height = note_size + 12.0_f64;
            primitives.push(DrawPrimitive::Rect {
                fill: Some(DIAMOND_FILL),
                height,
                radius: 2.0_f64,
                stroke: Some(DIAMOND_STROKE),
                stroke_width: 0.9_f64,
                width,
                x: cx - width * 0.5_f64,
                y: *y_pos - height * 0.5_f64,
            });
            labels.push(TextLabel {
                align: TextAlign::Center,
                color: INK,
                font_size: note_size,
                text: text.clone(),
                x: cx,
                y: *y_pos + note_size * 0.34_f64,
            });
            *y_pos += row_step;
        }
        SequenceEvent::Message(msg) => {
            let x0 = centers.get(msg.from).copied().unwrap_or(40.0_f64);
            let x1 = centers.get(msg.to).copied().unwrap_or(x0);
            let dashed = matches!(msg.kind, ArrowKind::AsyncDashed | ArrowKind::SyncDashed);
            let label_size = (style.font_size * 0.9_f64).max(8.0_f64);
            if msg.from == msg.to {
                let loop_w = 30.0_f64;
                let loop_h = 18.0_f64;
                primitives.push(DrawPrimitive::Polyline {
                    dashed,
                    points: vec![
                        [x0, *y_pos],
                        [x0 + loop_w, *y_pos],
                        [x0 + loop_w, *y_pos + loop_h],
                        [x0, *y_pos + loop_h],
                    ],
                    stroke: INK,
                    stroke_width: 1.1_f64,
                });
                primitives.push(arrowhead(
                    [x0 + loop_w, *y_pos + loop_h],
                    [x0, *y_pos + loop_h],
                    6.5_f64,
                    3.4_f64,
                    INK,
                ));
                labels.push(TextLabel {
                    align: TextAlign::Left,
                    color: INK,
                    font_size: label_size,
                    text: msg.text.clone(),
                    x: x0 + 6.0_f64,
                    y: *y_pos - 4.0_f64,
                });
                *y_pos += row_step + loop_h * 0.5_f64;
            } else {
                primitives.push(DrawPrimitive::Polyline {
                    dashed,
                    points: vec![[x0, *y_pos], [x1, *y_pos]],
                    stroke: INK,
                    stroke_width: 1.1_f64,
                });
                primitives.push(arrowhead([x0, *y_pos], [x1, *y_pos], 7.0_f64, 3.5_f64, INK));
                labels.push(TextLabel {
                    align: TextAlign::Center,
                    color: INK,
                    font_size: label_size,
                    text: msg.text.clone(),
                    x: f64::midpoint(x0, x1),
                    y: *y_pos - 5.0_f64,
                });
                if msg.activate_target
                    && let Some(stack) = active_starts.get_mut(msg.to)
                {
                    stack.push(*y_pos);
                }
                if msg.deactivate_source
                    && let Some(start_y) = active_starts.get_mut(msg.from).and_then(Vec::pop)
                {
                    activations.push((msg.from, start_y, *y_pos));
                }
                *y_pos += row_step;
            }
        }
    }
}

#[expect(
    clippy::too_many_arguments,
    reason = "participant header/footer boxes share layout metrics and output buffers"
)]
fn emit_sequence_boxes(
    seq: &Sequence,
    centers: &[f64],
    box_widths: &[f64],
    box_h: f64,
    lifeline_bottom: f64,
    style: Style,
    primitives: &mut Vec<DrawPrimitive>,
    labels: &mut Vec<TextLabel>,
) {
    for (idx, participant) in seq.participants.iter().enumerate() {
        let cx = centers.get(idx).copied().unwrap_or(40.0_f64);
        let bw = box_widths.get(idx).copied().unwrap_or(76.0_f64);
        for box_y in [0.0_f64, lifeline_bottom] {
            primitives.push(DrawPrimitive::Rect {
                fill: Some(SURFACE),
                height: box_h,
                radius: 4.0_f64,
                stroke: Some(ACCENT),
                stroke_width: 1.2_f64,
                width: bw,
                x: cx - bw * 0.5_f64,
                y: box_y,
            });
            labels.push(TextLabel {
                align: TextAlign::Center,
                color: INK,
                font_size: style.font_size,
                text: participant.label.clone(),
                x: cx,
                y: box_y + box_h * 0.5_f64 + style.font_size * 0.34_f64,
            });
        }
    }
}

fn parse_gantt(lines: &[&str]) -> Outcome<Gantt> {
    let mut title: Option<String> = None;
    let mut sections: Vec<String> = Vec::new();
    let mut tasks: Vec<GanttTask> = Vec::new();
    let mut end_by_id: BTreeMap<String, i64> = BTreeMap::new();
    let mut last_end: Option<i64> = None;

    for &line in lines {
        if let Some(rest) = line.strip_prefix("title ") {
            title = Some(rest.trim().to_owned());
            continue;
        }
        if line.starts_with("dateFormat ")
            || line.starts_with("axisFormat ")
            || line.starts_with("excludes ")
        {
            continue;
        }
        if let Some(sec) = line.strip_prefix("section ") {
            if sections.len() >= MAX_GANTT_SECTIONS {
                return Err(Failure::limit("Gantt diagram exceeds section limit"));
            }
            sections.push(sec.trim().to_owned());
            continue;
        }
        let Some((label_part, spec_part)) = line.split_once(':') else {
            continue;
        };
        if tasks.len() >= MAX_GANTT_TASKS {
            return Err(Failure::limit("Gantt diagram exceeds task limit"));
        }
        if sections.is_empty() {
            sections.push(String::from("Schedule"));
        }
        let section = sections.len().saturating_sub(1);
        let parsed = parse_gantt_task(
            label_part.trim(),
            spec_part.trim(),
            section,
            &end_by_id,
            last_end,
        )?;
        let finish = parsed
            .start_day
            .saturating_add(i64::from(parsed.duration_days));
        if let Some(id) = &parsed.id {
            let _prev = end_by_id.insert(id.clone(), finish);
        }
        last_end = Some(finish);
        tasks.push(parsed);
    }

    if tasks.is_empty() {
        return Err(Failure::request(
            "Gantt diagram must contain at least one task",
        ));
    }
    Ok(Gantt {
        sections,
        tasks,
        title,
    })
}

fn parse_gantt_task(
    label: &str,
    spec: &str,
    section: usize,
    end_by_id: &BTreeMap<String, i64>,
    last_end: Option<i64>,
) -> Outcome<GanttTask> {
    let parts: Vec<&str> = spec
        .split(',')
        .map(str::trim)
        .filter(|part| !part.is_empty())
        .collect();
    if parts.is_empty() {
        return Err(Failure::request(format!(
            "Gantt task '{label}' is missing date or duration"
        )));
    }
    let mut status = TaskStatus::Default;
    let mut id: Option<String> = None;
    let mut start_day: Option<i64> = None;
    let mut duration_days: Option<u32> = None;

    for token in parts {
        match token {
            "done" => status = TaskStatus::Done,
            "active" => status = TaskStatus::Active,
            "crit" => status = TaskStatus::Critical,
            "milestone" => status = TaskStatus::Milestone,
            other => {
                if let Some(dep) = other.strip_prefix("after ") {
                    let dep_end = end_by_id.get(dep.trim()).copied().ok_or_else(|| {
                        Failure::request(format!("Unknown gantt dependency: {dep}"))
                    })?;
                    start_day = Some(dep_end);
                } else if let Some(day) = parse_iso_date(other) {
                    if let Some(start) = start_day {
                        let span = day.saturating_sub(start).max(0);
                        duration_days = Some(u32::try_from(span).unwrap_or(1));
                    } else {
                        start_day = Some(day);
                    }
                } else if let Some(days) = parse_duration_days(other) {
                    duration_days = Some(days);
                } else if id.is_none() {
                    id = Some(other.to_owned());
                }
            }
        }
    }

    let resolved_start = start_day
        .or(last_end)
        .ok_or_else(|| Failure::request(format!("Gantt task '{label}' has no start date")))?;
    let resolved_duration = if matches!(status, TaskStatus::Milestone) {
        duration_days.unwrap_or(0)
    } else {
        duration_days.unwrap_or(1).max(1)
    };
    Ok(GanttTask {
        duration_days: resolved_duration,
        id,
        label: label.to_owned(),
        section,
        start_day: resolved_start,
        status,
    })
}

fn parse_iso_date(token: &str) -> Option<i64> {
    let mut segs = token.split('-');
    let year: i64 = segs.next()?.parse().ok()?;
    let month: u32 = segs.next()?.parse().ok()?;
    let day: u32 = segs.next()?.parse().ok()?;
    if segs.next().is_some() || !(1..=12).contains(&month) || !(1..=31).contains(&day) {
        return None;
    }
    Some(days_from_civil(year, month, day))
}

fn parse_duration_days(token: &str) -> Option<u32> {
    let len = token.len();
    if len < 2 {
        return None;
    }
    let unit = token.as_bytes().last().copied()?;
    let num: u32 = token.get(..len.saturating_sub(1))?.parse().ok()?;
    match unit {
        b'd' => Some(num),
        b'w' => Some(num.saturating_mul(7)),
        b'm' => Some(num.saturating_mul(30)),
        b'h' => Some(num.div_ceil(24)),
        _ => None,
    }
}

fn days_from_civil(year: i64, month: u32, day: u32) -> i64 {
    let adj_year = if month <= 2 {
        year.saturating_sub(1)
    } else {
        year
    };
    let era = if adj_year >= 0 {
        adj_year.checked_div(400).unwrap_or(0)
    } else {
        adj_year.saturating_sub(399).checked_div(400).unwrap_or(0)
    };
    let yoe = adj_year.saturating_sub(era.saturating_mul(400));
    let month_i = i64::from(month);
    let m_adj = if month_i > 2 {
        month_i.saturating_sub(3)
    } else {
        month_i.saturating_add(9)
    };
    let doy = m_adj
        .saturating_mul(153)
        .saturating_add(2)
        .checked_div(5)
        .unwrap_or(0)
        .saturating_add(i64::from(day))
        .saturating_sub(1);
    let doe = yoe
        .saturating_mul(365)
        .saturating_add(yoe.checked_div(4).unwrap_or(0))
        .saturating_sub(yoe.checked_div(100).unwrap_or(0))
        .saturating_add(doy);
    era.saturating_mul(146_097)
        .saturating_add(doe)
        .saturating_sub(719_468)
}

fn civil_from_days(days: i64) -> (i64, u32, u32) {
    let shifted = days.saturating_add(719_468);
    let era = if shifted >= 0 {
        shifted.checked_div(146_097).unwrap_or(0)
    } else {
        shifted
            .saturating_sub(146_096)
            .checked_div(146_097)
            .unwrap_or(0)
    };
    let doe = shifted.saturating_sub(era.saturating_mul(146_097));
    let yoe = doe
        .saturating_sub(doe.checked_div(1_460).unwrap_or(0))
        .saturating_add(doe.checked_div(36_524).unwrap_or(0))
        .saturating_sub(doe.checked_div(146_096).unwrap_or(0))
        .checked_div(365)
        .unwrap_or(0);
    let base_y = yoe.saturating_add(era.saturating_mul(400));
    let doy = doe.saturating_sub(
        yoe.saturating_mul(365)
            .saturating_add(yoe.checked_div(4).unwrap_or(0))
            .saturating_sub(yoe.checked_div(100).unwrap_or(0)),
    );
    let mp = doy
        .saturating_mul(5)
        .saturating_add(2)
        .checked_div(153)
        .unwrap_or(0);
    let day = doy
        .saturating_sub(
            mp.saturating_mul(153)
                .saturating_add(2)
                .checked_div(5)
                .unwrap_or(0),
        )
        .saturating_add(1);
    let month_i = if mp < 10 {
        mp.saturating_add(3)
    } else {
        mp.saturating_sub(9)
    };
    let year = if month_i <= 2 {
        base_y.saturating_add(1)
    } else {
        base_y
    };
    (
        year,
        u32::try_from(month_i).unwrap_or(1),
        u32::try_from(day).unwrap_or(1),
    )
}

fn layout_gantt(gantt: &Gantt, face: Option<&Face<'_>>, style: Style) -> Layout {
    let min_day = gantt
        .tasks
        .iter()
        .map(|task| task.start_day)
        .min()
        .unwrap_or(0);
    let max_day = gantt
        .tasks
        .iter()
        .map(|task| {
            task.start_day
                .saturating_add(i64::from(task.duration_days.max(1)))
        })
        .max()
        .unwrap_or_else(|| min_day.saturating_add(1));
    let span_days = max_day.saturating_sub(min_day).max(1);

    let max_label_w = gantt
        .tasks
        .iter()
        .map(|task| measure_text(&task.label, style.font_size, face))
        .chain(
            gantt
                .sections
                .iter()
                .map(|sec| measure_text(sec, style.font_size, face)),
        )
        .fold(96.0_f64, f64::max);
    let left_col_w = max_label_w + 24.0_f64;
    let chart_w = 340.0_f64;
    let total_w = left_col_w + chart_w + 18.0_f64;
    let title_h = if gantt.title.is_some() {
        26.0_f64
    } else {
        0.0_f64
    };
    let header_y = title_h + 22.0_f64;
    let row_h = 24.0_f64;
    let total_h = header_y + float_usize(gantt.tasks.len()) * row_h + 10.0_f64;

    let mut primitives = Vec::new();
    let mut labels = Vec::new();
    if let Some(title) = &gantt.title {
        labels.push(TextLabel {
            align: TextAlign::Center,
            color: INK,
            font_size: style.font_size * 1.25_f64,
            text: title.clone(),
            x: total_w * 0.5_f64,
            y: style.font_size * 1.4_f64,
        });
    }
    emit_gantt_axis(
        min_day,
        span_days,
        left_col_w,
        chart_w,
        title_h,
        header_y,
        total_h,
        style,
        &mut primitives,
        &mut labels,
    );
    emit_gantt_rows(
        gantt,
        min_day,
        span_days,
        left_col_w,
        chart_w,
        total_w,
        header_y,
        row_h,
        style,
        &mut primitives,
        &mut labels,
    );

    Layout {
        height: total_h,
        labels,
        primitives,
        width: total_w,
    }
}

#[expect(
    clippy::too_many_arguments,
    reason = "axis emission takes chart geometry bounds and output buffers"
)]
fn emit_gantt_axis(
    min_day: i64,
    span_days: i64,
    left_col_w: f64,
    chart_w: f64,
    title_h: f64,
    header_y: f64,
    total_h: f64,
    style: Style,
    primitives: &mut Vec<DrawPrimitive>,
    labels: &mut Vec<TextLabel>,
) {
    let ticks = 5_i64;
    let tick_font = (style.font_size * 0.82_f64).max(7.5_f64);
    for tick in 0..=ticks {
        let tick_num = u32::try_from(tick).unwrap_or(0);
        let total_ticks = u32::try_from(ticks).unwrap_or(1);
        let frac = f64::from(tick_num) / f64::from(total_ticks);
        let pos_x = left_col_w + frac * chart_w;
        primitives.push(DrawPrimitive::Polyline {
            dashed: false,
            points: vec![[pos_x, header_y - 4.0_f64], [pos_x, total_h - 6.0_f64]],
            stroke: GRID_COLOR,
            stroke_width: 0.7_f64,
        });
        let offset = span_days
            .saturating_mul(tick)
            .checked_div(ticks)
            .unwrap_or(0);
        let (yr, mo, dy) = civil_from_days(min_day.saturating_add(offset));
        labels.push(TextLabel {
            align: TextAlign::Center,
            color: MUTED,
            font_size: tick_font,
            text: format!("{yr:04}-{mo:02}-{dy:02}"),
            x: pos_x,
            y: title_h + tick_font + 4.0_f64,
        });
    }
}

#[expect(
    clippy::too_many_arguments,
    reason = "row emission threads gantt dimensions and primitive buffers"
)]
fn emit_gantt_rows(
    gantt: &Gantt,
    min_day: i64,
    span_days: i64,
    left_col_w: f64,
    chart_w: f64,
    total_w: f64,
    header_y: f64,
    row_h: f64,
    style: Style,
    primitives: &mut Vec<DrawPrimitive>,
    labels: &mut Vec<TextLabel>,
) {
    let span_f = f64::from(u32::try_from(span_days).unwrap_or(1));
    let mut last_section: Option<usize> = None;
    for (row_idx, task) in gantt.tasks.iter().enumerate() {
        let row_y = header_y + float_usize(row_idx) * row_h;
        if row_idx.is_multiple_of(2) {
            primitives.push(DrawPrimitive::Rect {
                fill: Some(ROW_STRIPE),
                height: row_h,
                radius: 0.0_f64,
                stroke: None,
                stroke_width: 0.0_f64,
                width: total_w,
                x: 0.0_f64,
                y: row_y,
            });
        }
        if last_section != Some(task.section) {
            if let Some(sec_name) = gantt.sections.get(task.section) {
                labels.push(TextLabel {
                    align: TextAlign::Left,
                    color: ACCENT,
                    font_size: (style.font_size * 0.80_f64).max(7.0_f64),
                    text: sec_name.clone(),
                    x: 4.0_f64,
                    y: row_y + style.font_size * 0.85_f64,
                });
            }
            last_section = Some(task.section);
        }
        labels.push(TextLabel {
            align: TextAlign::Right,
            color: INK,
            font_size: style.font_size * 0.92_f64,
            text: task.label.clone(),
            x: left_col_w - 8.0_f64,
            y: row_y + row_h * 0.64_f64,
        });

        let start_offset = task.start_day.saturating_sub(min_day).max(0);
        let start_f = f64::from(u32::try_from(start_offset).unwrap_or(0));
        let x0 = left_col_w + (start_f / span_f) * chart_w;
        let bar_cy = row_y + row_h * 0.5_f64;

        if matches!(task.status, TaskStatus::Milestone) {
            let radius = 6.0_f64;
            primitives.push(DrawPrimitive::Polygon {
                fill: Some(MILESTONE_FILL),
                points: vec![
                    [x0, bar_cy - radius],
                    [x0 + radius, bar_cy],
                    [x0, bar_cy + radius],
                    [x0 - radius, bar_cy],
                ],
                stroke: Some(INK),
                stroke_width: 0.8_f64,
            });
        } else {
            let dur_f = f64::from(task.duration_days.max(1));
            let bar_w = ((dur_f / span_f) * chart_w).max(6.0_f64);
            let bar_h = row_h * 0.56_f64;
            let fill = match task.status {
                TaskStatus::Done => DONE_FILL,
                TaskStatus::Active => ACTIVE_FILL,
                TaskStatus::Critical => CRIT_FILL,
                TaskStatus::Default | TaskStatus::Milestone => ACCENT,
            };
            primitives.push(DrawPrimitive::Rect {
                fill: Some(fill),
                height: bar_h,
                radius: 3.0_f64,
                stroke: None,
                stroke_width: 0.0_f64,
                width: bar_w,
                x: x0,
                y: bar_cy - bar_h * 0.5_f64,
            });
        }
    }
}

pub(crate) fn label_left_x(label: &TextLabel, face: Option<&Face<'_>>) -> f64 {
    match label.align {
        TextAlign::Left => label.x,
        TextAlign::Center => label.x - measure_text(&label.text, label.font_size, face) * 0.5_f64,
        TextAlign::Right => label.x - measure_text(&label.text, label.font_size, face),
    }
}

fn emit_primitives(primitives: &[DrawPrimitive], height: f64, ox: f64, oy: f64, out: &mut String) {
    for prim in primitives {
        match prim {
            DrawPrimitive::Rect {
                x,
                y,
                width,
                height: rect_h,
                radius,
                fill,
                stroke,
                stroke_width,
            } => {
                let px = ox + x;
                let py = oy + (height - y - rect_h);
                write_paint_header(*fill, *stroke, *stroke_width, DashStyle::Solid, out);
                if *radius <= 0.1_f64 {
                    let _rect: FmtResult =
                        write!(out, "{px:.3} {py:.3} {width:.3} {rect_h:.3} re ");
                } else {
                    let rad = radius.min(width * 0.5_f64).min(rect_h * 0.5_f64);
                    let ctrl = rad * KAPPA;
                    let x1 = px + width;
                    let y1 = py + rect_h;
                    let _path: FmtResult = write!(
                        out,
                        "{:.3} {py:.3} m {:.3} {py:.3} l {:.3} {py:.3} {x1:.3} {:.3} {x1:.3} {:.3} c {x1:.3} {:.3} l {x1:.3} {:.3} {:.3} {y1:.3} {:.3} {y1:.3} c {:.3} {y1:.3} l {:.3} {y1:.3} {px:.3} {:.3} {px:.3} {:.3} c {px:.3} {:.3} l {px:.3} {:.3} {:.3} {py:.3} {:.3} {py:.3} c h ",
                        px + rad,
                        x1 - rad,
                        x1 - rad + ctrl,
                        py + rad - ctrl,
                        py + rad,
                        y1 - rad,
                        y1 - rad + ctrl,
                        x1 - rad + ctrl,
                        x1 - rad,
                        px + rad,
                        px + rad - ctrl,
                        y1 - rad + ctrl,
                        y1 - rad,
                        py + rad,
                        py + rad - ctrl,
                        px + rad - ctrl,
                        px + rad
                    );
                }
                write_paint_op(*fill, *stroke, out);
            }
            DrawPrimitive::Polygon {
                points,
                fill,
                stroke,
                stroke_width,
            } => {
                let Some(&[sx, sy]) = points.first() else {
                    continue;
                };
                write_paint_header(*fill, *stroke, *stroke_width, DashStyle::Solid, out);
                let _head: FmtResult = write!(out, "{:.3} {:.3} m ", ox + sx, oy + (height - sy));
                for &[px, py] in points.iter().skip(1) {
                    let _seg: FmtResult =
                        write!(out, "{:.3} {:.3} l ", ox + px, oy + (height - py));
                }
                out.push_str("h ");
                write_paint_op(*fill, *stroke, out);
            }
            DrawPrimitive::Polyline {
                points,
                stroke,
                stroke_width,
                dashed,
            } => {
                let Some(&[sx, sy]) = points.first() else {
                    continue;
                };
                let dash_style = if *dashed {
                    DashStyle::Dashed
                } else {
                    DashStyle::Solid
                };
                write_paint_header(None, Some(*stroke), *stroke_width, dash_style, out);
                let _head: FmtResult = write!(out, "{:.3} {:.3} m ", ox + sx, oy + (height - sy));
                for &[px, py] in points.iter().skip(1) {
                    let _seg: FmtResult =
                        write!(out, "{:.3} {:.3} l ", ox + px, oy + (height - py));
                }
                out.push_str("S\n");
                if *dashed {
                    out.push_str("[] 0 d\n");
                }
            }
        }
    }
}

fn write_paint_header(
    fill: Option<[f64; 3]>,
    stroke: Option<[f64; 3]>,
    stroke_width: f64,
    dash_style: DashStyle,
    out: &mut String,
) {
    if let Some([red, green, blue]) = fill {
        let _fill: FmtResult = write!(out, "{red:.3} {green:.3} {blue:.3} rg ");
    }
    if let Some([red, green, blue]) = stroke {
        let _stroke: FmtResult = write!(
            out,
            "{stroke_width:.3} w 1 J 1 j {red:.3} {green:.3} {blue:.3} RG "
        );
    }
    if dash_style == DashStyle::Dashed {
        out.push_str("[4 3] 0 d ");
    }
}

fn write_paint_op(fill: Option<[f64; 3]>, stroke: Option<[f64; 3]>, out: &mut String) {
    match (fill.is_some(), stroke.is_some()) {
        (true, true) => out.push_str("B\n"),
        (true, false) => out.push_str("f\n"),
        (false, true) => out.push_str("S\n"),
        (false, false) => out.push_str("n\n"),
    }
}
