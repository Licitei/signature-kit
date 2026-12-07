use alloc::collections::BTreeMap;
use core::fmt::{Result as FmtResult, Write as _};

use signature_kit_pdf_core::{deflate::zlib_compress, write::Composition};

use crate::layout::Area;
use crate::vector::{Fill, Geometry, Gradient, Op, Segment, Stroke, Vector};

#[derive(Debug, Default)]
struct Resources {
    shadings: Vec<u32>,
    states: BTreeMap<(u16, u16), u32>,
}

fn permille(value: f64) -> u16 {
    let mut level = 0_u16;
    let target = (value.clamp(0.0_f64, 1.0_f64) * 1_000.0_f64).round();
    while f64::from(level) < target && level < 1_000 {
        level = level.saturating_add(1);
    }
    level
}

fn segments(out: &mut String, path: &[Segment]) {
    for segment in path {
        let _written: FmtResult = match *segment {
            Segment::Move([x, y]) => writeln!(out, "{x:.3} {y:.3} m"),
            Segment::Line([x, y]) => writeln!(out, "{x:.3} {y:.3} l"),
            Segment::Cubic([a, b, c, d, e, f]) => {
                writeln!(out, "{a:.3} {b:.3} {c:.3} {d:.3} {e:.3} {f:.3} c")
            }
            Segment::Close => writeln!(out, "h"),
        };
    }
}

fn function(pdf: &mut Composition, gradient: &Gradient) -> u32 {
    let mut floor = 0.0_f64;
    let mut stops: Vec<(f64, u32)> = gradient
        .stops
        .iter()
        .map(|stop| {
            floor = stop.offset.clamp(0.0_f64, 1.0_f64).max(floor);
            (floor, stop.color)
        })
        .collect();
    if stops.is_empty() {
        stops.push((0.0_f64, 0));
    }
    if let Some(&(offset, color)) = stops.first()
        && offset > 0.0_f64
    {
        stops.insert(0, (0.0_f64, color));
    }
    if let Some(&(offset, color)) = stops.last()
        && offset < 1.0_f64
    {
        stops.push((1.0_f64, color));
    }
    if stops.len() == 1
        && let Some(&(_, color)) = stops.first()
    {
        stops.push((1.0_f64, color));
    }
    let pieces: Vec<String> = stops
        .windows(2)
        .map(|pair| match pair {
            [(_, from), (_, to)] => {
                let [r0, g0, b0] = rgb(*from);
                let [r1, g1, b1] = rgb(*to);
                format!(
                    "<< /FunctionType 2 /Domain [0 1] /C0 [{r0:.4} {g0:.4} {b0:.4}] /C1 [{r1:.4} {g1:.4} {b1:.4}] /N 1 >>"
                )
            }
            _ => String::new(),
        })
        .collect();
    if let [single] = pieces.as_slice() {
        return pdf.add(single.clone());
    }
    let mut bounds = String::new();
    let mut encode = String::new();
    for (offset, _) in stops.iter().skip(1).take(pieces.len().saturating_sub(1)) {
        let _bound: FmtResult = write!(bounds, "{offset:.4} ");
    }
    for _ in &pieces {
        encode.push_str("0 1 ");
    }
    let functions = pieces.join(" ");
    pdf.add(format!(
        "<< /FunctionType 3 /Domain [0 1] /Functions [{functions}] /Bounds [{bounds}] /Encode [{encode}] >>"
    ))
}

fn shading(pdf: &mut Composition, gradient: &Gradient) -> u32 {
    let function = function(pdf, gradient);
    let (kind, coords) = match gradient.geometry {
        Geometry::Linear([x0, y0, x1, y1]) => (2_u8, format!("{x0:.4} {y0:.4} {x1:.4} {y1:.4}")),
        Geometry::Radial([fx, fy, fr, cx, cy, radius]) => (
            3_u8,
            format!("{fx:.4} {fy:.4} {fr:.4} {cx:.4} {cy:.4} {radius:.4}"),
        ),
    };
    pdf.add(format!(
        "<< /ShadingType {kind} /ColorSpace /DeviceRGB /Coords [{coords}] /Function {function} 0 R /Extend [true true] >>"
    ))
}

fn solid_of(vector: &Vector, fill: Fill) -> u32 {
    match fill {
        Fill::Solid(color) => color,
        Fill::Gradient(index) => vector
            .gradients
            .get(index)
            .and_then(|gradient| gradient.stops.first())
            .map_or(0, |stop| stop.color),
    }
}

fn state(
    pdf: &mut Composition,
    resources: &mut Resources,
    out: &mut String,
    fill: f64,
    stroke: f64,
) {
    let key = (permille(fill), permille(stroke));
    if key == (1_000, 1_000) {
        return;
    }
    let _reference: &mut u32 = resources.states.entry(key).or_insert_with(|| {
        pdf.add(format!(
            "<< /Type /ExtGState /ca {:.3} /CA {:.3} >>",
            f64::from(key.0) / 1_000.0_f64,
            f64::from(key.1) / 1_000.0_f64
        ))
    });
    let _state: FmtResult = writeln!(out, "/A{}x{} gs", key.0, key.1);
}

fn stroke_state(out: &mut String, stroke: &Stroke, color: u32) {
    let [red, green, blue] = rgb(color);
    let _style: FmtResult = writeln!(
        out,
        "{red:.4} {green:.4} {blue:.4} RG {:.3} w {} J {} j {:.2} M",
        stroke.width.max(0.0_f64),
        stroke.cap.min(2),
        stroke.join.min(2),
        stroke.miter.max(1.0_f64)
    );
    if stroke.dash.iter().any(|value| *value > 0.0_f64) {
        let mut pattern = String::new();
        for value in &stroke.dash {
            let _length: FmtResult = write!(pattern, "{:.3} ", value.max(0.0_f64));
        }
        let _dash: FmtResult = writeln!(out, "[{pattern}] 0 d");
    } else {
        out.push_str("[] 0 d\n");
    }
}

fn content(pdf: &mut Composition, vector: &Vector, resources: &mut Resources) -> String {
    let mut out = format!("1 0 0 -1 0 {:.4} cm\n", vector.height);
    let mut alphas = vec![1.0_f64];
    let mut shadings: BTreeMap<usize, usize> = BTreeMap::new();
    let mut depth = 0_usize;
    for op in &vector.ops {
        let group = alphas.last().copied().unwrap_or(1.0_f64);
        match op {
            Op::Push {
                alpha,
                clip,
                transform: [a, b, c, d, e, f],
            } => {
                depth = depth.saturating_add(1);
                let _written: FmtResult =
                    writeln!(out, "q {a:.6} {b:.6} {c:.6} {d:.6} {e:.4} {f:.4} cm");
                if let Some((path, even_odd)) = clip {
                    segments(&mut out, path);
                    out.push_str(if *even_odd { "W* n\n" } else { "W n\n" });
                }
                alphas.push(group * alpha.clamp(0.0_f64, 1.0_f64));
            }
            Op::Pop => {
                if depth > 0 {
                    depth = depth.saturating_sub(1);
                    out.push_str("Q\n");
                    let _popped = alphas.pop();
                }
            }
            Op::Path {
                even_odd,
                fill,
                fill_alpha,
                segments: path,
                stroke,
                stroke_alpha,
            } => {
                out.push_str("q\n");
                state(
                    pdf,
                    resources,
                    &mut out,
                    group * fill_alpha,
                    group * stroke_alpha,
                );
                let mut painted_fill = false;
                match fill {
                    Some(Fill::Gradient(index)) => {
                        if let Some(gradient) = vector.gradients.get(*index) {
                            let next = shadings.len();
                            let slot = *shadings.entry(*index).or_insert(next);
                            if slot == resources.shadings.len() {
                                resources.shadings.push(shading(pdf, gradient));
                            }
                            let [a, b, c, d, e, f] = gradient.transform;
                            out.push_str("q\n");
                            segments(&mut out, path);
                            out.push_str(if *even_odd { "W* n\n" } else { "W n\n" });
                            let _written: FmtResult = writeln!(
                                out,
                                "{a:.6} {b:.6} {c:.6} {d:.6} {e:.4} {f:.4} cm /Sh{slot} sh Q"
                            );
                        }
                    }
                    Some(Fill::Solid(color)) => {
                        let [red, green, blue] = rgb(*color);
                        let _written: FmtResult = writeln!(out, "{red:.4} {green:.4} {blue:.4} rg");
                        painted_fill = true;
                    }
                    None => {}
                }
                let stroking = stroke.as_ref().filter(|value| value.width > 0.0_f64);
                if let Some(value) = stroking {
                    stroke_state(&mut out, value, solid_of(vector, value.color));
                }
                if painted_fill || stroking.is_some() {
                    segments(&mut out, path);
                    out.push_str(match (painted_fill, stroking.is_some(), *even_odd) {
                        (true, true, false) => "B\n",
                        (true, true, true) => "B*\n",
                        (true, false, false) => "f\n",
                        (true, false, true) => "f*\n",
                        (false, true, _) => "S\n",
                        (false, false, _) => "n\n",
                    });
                }
                out.push_str("Q\n");
            }
        }
    }
    for _ in 0..depth {
        out.push_str("Q\n");
    }
    out
}

pub(crate) fn form(pdf: &mut Composition, vector: &Vector) -> u32 {
    let mut resources = Resources::default();
    let body = content(pdf, vector, &mut resources);
    let mut states = String::new();
    for ((fill, stroke), reference) in &resources.states {
        let _written: FmtResult = write!(states, "/A{fill}x{stroke} {reference} 0 R ");
    }
    let mut shadings = String::new();
    for (index, reference) in resources.shadings.iter().enumerate() {
        let _written: FmtResult = write!(shadings, "/Sh{index} {reference} 0 R ");
    }
    let entries = format!(
        "/Type /XObject /Subtype /Form /BBox [0 0 {:.4} {:.4}] /Resources << /ExtGState << {states} >> /Shading << {shadings} >> >> /Filter /FlateDecode",
        vector.width.max(0.001_f64),
        vector.height.max(0.001_f64)
    );
    pdf.stream(&entries, &zlib_compress(body.as_bytes()))
}

pub(crate) fn place(out: &mut String, page_height: f64, area: Area, vector: &Vector, name: usize) {
    if vector.width <= 0.0_f64 || vector.height <= 0.0_f64 {
        return;
    }
    let scale = (area.width / vector.width).min(area.height / vector.height);
    let width = vector.width * scale;
    let height = vector.height * scale;
    let x = area.x + (area.width - width) * 0.5_f64;
    let y = page_height - area.y - f64::midpoint(area.height, height);
    let _written: FmtResult = writeln!(
        out,
        "{scale:.6} 0 0 {scale:.6} {x:.4} {y:.4} cm /Vg{name} Do"
    );
}

fn rgb(color: u32) -> [f64; 3] {
    [16_u32, 8, 0].map(|shift| f64::from((color >> shift) & 0xff) / 255.0_f64)
}
