use alloc::collections::BTreeMap;
use core::fmt::{Result as FmtResult, Write as _};

use signature_kit_pdf_core::{
    deflate::zlib_compress,
    failure::{Failure, Outcome},
    num::fixed,
    write::Composition,
};

use crate::layout::{Area, Item, Page, Paint};
use crate::pdf::{literal_bytes, pdf_rect, unicode_string};
use crate::spec::{Attachment, Field, Lines};

const ATTACHMENT_LIMIT: usize = 64 * 1024 * 1024;
const BACKGROUND: &str = "0.97255 0.98039 0.97647";
const BORDER: &str = "0.65882 0.70588 0.69412";
const INK: &str = "0.07843 0.12941 0.15294";

#[derive(Clone, Copy, Debug)]
pub(crate) struct Destination {
    pub(crate) page: usize,
    pub(crate) x: f64,
    pub(crate) y: f64,
}

#[derive(Clone, Copy, Debug)]
pub(crate) struct Hit<'doc> {
    pub(crate) destination: Destination,
    pub(crate) id: &'doc str,
    pub(crate) level: u8,
    pub(crate) title: &'doc str,
}

#[derive(Debug)]
struct Entry {
    children: Vec<usize>,
    destination: Destination,
    parent: Option<usize>,
    title: String,
}

pub(crate) fn explicit(pages: &[u32], destination: Destination) -> String {
    let page = pages.get(destination.page).copied().unwrap_or_default();
    format!(
        "[{page} 0 R /XYZ {} {} null]",
        fixed(destination.x, 0),
        fixed(destination.y, 0),
    )
}

pub(crate) fn page_marks<'doc>(page: &Page<'doc>, index: usize, hits: &mut Vec<Hit<'doc>>) {
    if cfg!(not(feature = "typography")) {
        return;
    }
    let [_, height] = page.size;
    for item in &page.items {
        visit(item, index, height, [0.0_f64, 0.0_f64], hits);
    }
}

fn visit<'doc>(
    item: &Item<'doc>,
    page: usize,
    height: f64,
    origin: [f64; 2],
    hits: &mut Vec<Hit<'doc>>,
) {
    let [ox, oy] = origin;
    let x = item.area.x + ox;
    let y = item.area.y + oy;
    match &item.paint {
        Paint::Mark(mark) => hits.push(Hit {
            destination: Destination {
                page,
                x,
                y: (height - y + 6.0_f64).min(height),
            },
            id: mark.id,
            level: mark.level,
            title: mark.title,
        }),
        Paint::Group(_, children) | Paint::Clip(_, _, children) => {
            for child in children {
                visit(child, page, height, [x, y], hits);
            }
        }
        Paint::Anchor(..)
        | Paint::Dither(_)
        | Paint::Drawing(_)
        | Paint::Field(_)
        | Paint::Image(..)
        | Paint::Link(_)
        | Paint::Photo(..)
        | Paint::Shape(..)
        | Paint::Text(_) => {}
    }
}

pub(crate) fn outline(pdf: &mut Composition, pages: &[u32], hits: &[Hit<'_>]) -> Option<u32> {
    if cfg!(not(feature = "typography")) {
        return None;
    }
    let mut entries: Vec<Entry> = Vec::new();
    let mut roots = Vec::new();
    let mut stack: Vec<(u8, usize)> = Vec::new();
    for hit in hits.iter().filter(|hit| hit.level > 0) {
        while stack.last().is_some_and(|(level, _)| *level >= hit.level) {
            let _closed: Option<(u8, usize)> = stack.pop();
        }
        let index = entries.len();
        let parent = stack.last().map(|(_, parent)| *parent);
        match parent.and_then(|at| entries.get_mut(at)) {
            Some(entry) => entry.children.push(index),
            None => roots.push(index),
        }
        entries.push(Entry {
            children: Vec::new(),
            destination: hit.destination,
            parent,
            title: String::from(if hit.title.is_empty() {
                hit.id
            } else {
                hit.title
            }),
        });
        stack.push((hit.level, index));
    }
    if entries.is_empty() {
        return None;
    }
    let root = pdf.reserve();
    let numbers: Vec<u32> = entries.iter().map(|_| pdf.reserve()).collect();
    let number = |index: usize| numbers.get(index).copied().unwrap_or_default();
    let descendants = |start: &[usize]| -> usize {
        let mut pending = start.to_vec();
        let mut count = 0_usize;
        while let Some(index) = pending.pop() {
            count = count.saturating_add(1);
            if let Some(entry) = entries.get(index) {
                pending.extend(entry.children.iter().copied());
            }
        }
        count
    };
    for (index, entry) in entries.iter().enumerate() {
        let siblings = entry
            .parent
            .and_then(|parent| entries.get(parent))
            .map_or(roots.as_slice(), |parent| parent.children.as_slice());
        let position = siblings.iter().position(|sibling| *sibling == index);
        let mut body = format!(
            "<< /Title {} /Parent {} 0 R /Dest {}",
            unicode_string(&entry.title),
            entry.parent.map_or(root, number),
            explicit(pages, entry.destination)
        );
        if let Some(previous) = position
            .and_then(|at| at.checked_sub(1))
            .and_then(|at| siblings.get(at))
        {
            let _written: FmtResult = write!(body, " /Prev {} 0 R", number(*previous));
        }
        if let Some(next) = position
            .and_then(|at| at.checked_add(1))
            .and_then(|at| siblings.get(at))
        {
            let _written: FmtResult = write!(body, " /Next {} 0 R", number(*next));
        }
        if let (Some(first), Some(last)) = (entry.children.first(), entry.children.last()) {
            let _written: FmtResult = write!(
                body,
                " /First {} 0 R /Last {} 0 R /Count {}",
                number(*first),
                number(*last),
                descendants(&entry.children)
            );
        }
        body.push_str(" >>");
        pdf.set(number(index), body);
    }
    let first = roots.first().copied().map_or(0, number);
    let last = roots.last().copied().map_or(0, number);
    pdf.set(
        root,
        format!(
            "<< /Type /Outlines /First {first} 0 R /Last {last} 0 R /Count {} >>",
            descendants(&roots)
        ),
    );
    Some(root)
}

pub(crate) fn names(
    pdf: &mut Composition,
    pages: &[u32],
    destinations: &BTreeMap<&str, Destination>,
    attachments: &[Attachment<'_>],
    #[cfg(feature = "typography")] archival_date: Option<&str>,
) -> Outcome<(String, Vec<u32>)> {
    let mut entries = String::new();
    if cfg!(not(feature = "typography")) {
        return if attachments.is_empty() {
            Ok((entries, Vec::new()))
        } else {
            Err(Failure::request(
                "Attachments are not part of this engine build",
            ))
        };
    }
    if !destinations.is_empty() {
        entries.push_str("/Dests << /Names [");
        for (id, destination) in destinations {
            let _written: FmtResult = write!(
                entries,
                "{} {} ",
                literal_bytes(id),
                explicit(pages, *destination)
            );
        }
        entries.push_str("] >> ");
    }
    let mut files = BTreeMap::new();
    let mut total = 0_usize;
    for attachment in attachments {
        total = total.saturating_add(attachment.bytes.len());
        if total > ATTACHMENT_LIMIT {
            return Err(Failure::limit("Attachments are too large"));
        }
        let key = unicode_string(attachment.name);
        #[cfg(not(feature = "typography"))]
        let modified = attachment.modified;
        #[cfg(feature = "typography")]
        let modified = match (attachment.modified, archival_date) {
            ("", Some("")) => "D:19700101000000Z",
            ("", Some(created)) => created,
            _ => attachment.modified,
        };
        let specification = embed(pdf, attachment, modified);
        if files.insert(key, specification).is_some() {
            return Err(Failure::request("Attachment names must be unique"));
        }
    }
    let mut associated = Vec::new();
    if !files.is_empty() {
        entries.push_str("/EmbeddedFiles << /Names [");
        for (key, specification) in &files {
            let _written: FmtResult = write!(entries, "{key} {specification} 0 R ");
            associated.push(*specification);
        }
        entries.push_str("] >> ");
    }
    Ok((entries, associated))
}

fn embed(pdf: &mut Composition, attachment: &Attachment<'_>, modified: &str) -> u32 {
    let mut dictionary = String::from("/Type /EmbeddedFile /Filter /FlateDecode");
    if !attachment.media_type.is_empty() {
        let _written: FmtResult = write!(dictionary, " /Subtype /{}", name(attachment.media_type));
    }
    let _size: FmtResult = write!(dictionary, " /Params << /Size {}", attachment.bytes.len());
    if !modified.is_empty() {
        let _date: FmtResult = write!(dictionary, " /ModDate {}", literal_bytes(modified));
    }
    dictionary.push_str(" >>");
    let stream = pdf.stream(&dictionary, &zlib_compress(attachment.bytes));
    let ascii: String = attachment
        .name
        .chars()
        .map(|character| {
            if character.is_ascii_graphic() || character == ' ' {
                character
            } else {
                '_'
            }
        })
        .collect();
    let mut specification = format!(
        "<< /Type /Filespec /F {} /UF {} /EF << /F {stream} 0 R /UF {stream} 0 R >> /AFRelationship /{}",
        literal_bytes(&ascii),
        unicode_string(attachment.name),
        attachment.relationship.name()
    );
    if !attachment.description.is_empty() {
        let _written: FmtResult = write!(
            specification,
            " /Desc {}",
            unicode_string(attachment.description)
        );
    }
    specification.push_str(" >>");
    pdf.add(specification)
}

fn name(value: &str) -> String {
    let mut output = String::new();
    for byte in value.bytes() {
        if byte.is_ascii_alphanumeric() || matches!(byte, b'.' | b'+' | b'-' | b'_') {
            output.push(char::from(byte));
        } else {
            let _written: FmtResult = write!(output, "#{byte:02X}");
        }
    }
    output
}

pub(crate) fn text_field(
    pdf: &mut Composition,
    page: (u32, f64),
    area: Area,
    field: &Field<'_>,
    font: u32,
    lines: &[String],
) -> u32 {
    let (reference, height) = page;
    let size = if field.size > 0.0_f64 {
        field.size
    } else {
        10.0_f64
    };
    let Area {
        width,
        height: box_height,
        ..
    } = area;
    let f4 = |value: f64| fixed(value, 4);
    let mut content = format!(
        "{BACKGROUND} rg 0 0 {} {} re f {BORDER} RG 0.75 w 0.375 0.375 {} {} re S\n/Tx BMC q 1 1 {} {} re W n BT /F0 {} Tf {INK} rg ",
        f4(width),
        f4(box_height),
        f4(width - 0.75_f64),
        f4(box_height - 0.75_f64),
        f4(width - 2.0_f64),
        f4(box_height - 2.0_f64),
        f4(size),
    );
    let leading = size * 1.2_f64;
    let mut y = if field.lines == Lines::Multiple {
        box_height - 3.0_f64 - size * 0.9_f64
    } else {
        (box_height - size) * 0.5_f64 + size * 0.22_f64
    };
    for line in lines {
        let _written: FmtResult = writeln!(content, "1 0 0 1 4 {} Tm <{line}> Tj", f4(y));
        y -= leading;
    }
    content.push_str("ET Q EMC\n");
    let appearance = pdf.stream(
        &format!(
            "/Type /XObject /Subtype /Form /BBox [0 0 {} {}] /Resources << /Font << /F0 {font} 0 R >> >> /Filter /FlateDecode",
            f4(width),
            f4(box_height),
        ),
        &zlib_compress(content.as_bytes()),
    );
    let flags = if field.lines == Lines::Multiple {
        4_096_i32
    } else {
        0_i32
    };
    pdf.add(format!(
        "<< /Type /Annot /Subtype /Widget /FT /Tx /F 4 /Ff {flags} /T {} /V {} /DA (/F0 {} Tf {INK} rg) /P {reference} 0 R /Rect {} /MK << /BG [{BACKGROUND}] /BC [{BORDER}] >> /AP << /N {appearance} 0 R >> >>",
        unicode_string(field.name),
        unicode_string(field.value),
        f4(size),
        pdf_rect(height, area)
    ))
}

pub(crate) fn checkbox(
    pdf: &mut Composition,
    page: (u32, f64),
    area: Area,
    field: &Field<'_>,
) -> u32 {
    let (reference, height) = page;
    let Area {
        width,
        height: box_height,
        ..
    } = area;
    let side = width.min(box_height).max(4.0_f64);
    let bottom = (box_height - side) * 0.5_f64;
    let f4 = |value: f64| fixed(value, 4);
    let frame = format!(
        "{BACKGROUND} rg {BORDER} RG 0.9 w 0.45 {} {} {} re B\n",
        f4(bottom + 0.45_f64),
        f4(side - 0.9_f64),
        f4(side - 0.9_f64),
    );
    let check = format!(
        "{frame}{INK} RG {} w 1 J 1 j {} {} m {} {} l {} {} l S\n",
        f4(side * 0.11_f64),
        f4(side * 0.22_f64),
        f4(bottom + side * 0.52_f64),
        f4(side * 0.42_f64),
        f4(bottom + side * 0.3_f64),
        f4(side * 0.78_f64),
        f4(bottom + side * 0.74_f64),
    );
    let dictionary = format!(
        "/Type /XObject /Subtype /Form /BBox [0 0 {} {}]",
        f4(width),
        f4(box_height),
    );
    let on = pdf.stream(&dictionary, check.as_bytes());
    let off = pdf.stream(&dictionary, frame.as_bytes());
    let state = if field.checked { "Yes" } else { "Off" };
    pdf.add(format!(
        "<< /Type /Annot /Subtype /Widget /FT /Btn /F 4 /Ff 0 /T {} /V /{state} /AS /{state} /P {reference} 0 R /Rect {} /MK << /BG [{BACKGROUND}] /BC [{BORDER}] >> /AP << /N << /Yes {on} 0 R /Off {off} 0 R >> >> >>",
        unicode_string(field.name),
        pdf_rect(height, area)
    ))
}
