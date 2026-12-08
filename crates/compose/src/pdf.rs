use alloc::collections::btree_map::Entry;
use alloc::collections::{BTreeMap, BTreeSet};
use core::fmt::{Result as FmtResult, Write as _};
use core::mem;
use std::collections::HashMap;

use signature_kit_font::{sfnt::Face, subset::GlyphSet};
use signature_kit_pdf_core::{
    deflate::zlib_compress,
    failure::{Failure, Outcome},
    write::Composition,
};

use crate::dither::Art;
#[cfg(feature = "graphics")]
use crate::dither::Scene;
#[cfg(feature = "graphics")]
use crate::draw::BLENDS;
use crate::draw::{Canvas, IDENTITY, Matrix, Resources, State, clip, concat};
#[cfg(feature = "graphics")]
use crate::guard::{self, Probe, Rect, Survey};
use crate::images::Image;
use crate::layout::{Area, Decoration, Item, NO_COLOR, Page, Paint};
#[cfg(feature = "graphics")]
use crate::mosaic::Sheet;
use crate::photo::{Index as PhotoIndex, Painter};
use crate::spec::{PathCommand, TextStyle, link_allowed};
use crate::text::{Letter, Line, Symbol, glyph};

#[derive(Clone, Copy)]
enum AnchorKind {
    SignatureField,
    Text,
}

#[derive(Clone, Copy)]
enum ImageFit {
    Contain,
    Cover,
}

#[derive(Debug)]
struct Writer<'data> {
    adjustments: HashMap<u64, String>,
    artwork: String,
    #[cfg_attr(
        not(feature = "graphics"),
        expect(
            dead_code,
            reason = "art is cached only when the graphics feature is enabled"
        )
    )]
    dithers: HashMap<String, (u32, [f64; 2])>,
    faces: &'data [Face<'data>],
    fields: BTreeMap<String, u32>,
    fitted_faces: BTreeSet<usize>,
    glyphs: Vec<GlyphSet>,
    images: &'data [Image<'data>],
    inherited: f64,
    links: &'data [&'data str],
    matrix: Matrix,
    opacities: BTreeMap<u16, u32>,
    pdf: Composition,
    #[cfg(feature = "graphics")]
    probe: Option<Probe>,
    photos: Painter<'data>,
    resources: Resources,
    #[cfg(feature = "graphics")]
    surveys: Vec<(String, Survey)>,
}

#[derive(Clone, Copy, Debug)]
struct PageContext {
    height: f64,
    number: usize,
    reference: u32,
    total: usize,
}

impl Writer<'_> {
    fn adjustment(&mut self, out: &mut String, value: f64) {
        let key = value.to_bits();
        if let Some(rendered) = self.adjustments.get(&key) {
            out.push_str(rendered);
        } else if self.adjustments.len() < 1_024 {
            let rendered = format!("{value:.4} ");
            out.push_str(&rendered);
            let _previous = self.adjustments.insert(key, rendered);
        } else {
            let _written: FmtResult = write!(out, "{value:.4} ");
        }
    }

    fn anchor(
        &mut self,
        out: &mut String,
        page: PageContext,
        area: Area,
        name: &str,
        kind: AnchorKind,
    ) -> Outcome<Option<u32>> {
        let y = page.height - area.y - area.height + 4.0_f64;
        let _written: FmtResult =
            writeln!(out, "BT /F0 8 Tf 3 Tr 1 0 0 1 {:.4} {y:.4} Tm [", area.x);
        let mut hex = false;
        for character in name.chars() {
            let face = self
                .faces
                .first()
                .ok_or_else(|| Failure::request("Missing anchor font"))?;
            push_glyph(
                out,
                &mut hex,
                self.cid(0, character, glyph(face, character)?)?,
            );
        }
        close_glyphs(out, &mut hex);
        out.push_str("] TJ ET\n");
        if matches!(kind, AnchorKind::Text) {
            return Ok(None);
        }
        let encoded = unicode_string(name);
        let rect = pdf_rect(page.height, area);
        let annotation = self.pdf.add(format!(
            "<< /Type /Annot /Subtype /Widget /FT /Sig /F 4 /T {encoded} /P {} 0 R /Rect {rect} >>",
            page.reference
        ));
        if self.fields.insert(String::from(name), annotation).is_some() {
            return Err(Failure::request("Signature field names must be unique"));
        }
        Ok(Some(annotation))
    }

    fn cid(&mut self, font: usize, character: char, glyph: u16) -> Outcome<u16> {
        let set = self
            .glyphs
            .get_mut(font)
            .ok_or_else(|| Failure::request("Unknown glyph set"))?;
        set.cid(character, glyph)
            .ok_or_else(|| Failure::limit("Too many unique glyphs"))
    }

    fn counter_width(&self, style: TextStyle, number: &str) -> Outcome<f64> {
        let face = self
            .faces
            .get(style.face)
            .ok_or_else(|| Failure::request("Unknown page counter font"))?;
        let mut width = style.tracking;
        for character in number.chars() {
            let advance = face
                .width(glyph(face, character)?)
                .ok_or_else(|| Failure::request("Missing page counter width"))?;
            width += advance * style.size / 1_000.0_f64;
        }
        Ok(width)
    }

    #[cfg(not(feature = "graphics"))]
    #[expect(
        clippy::unused_self,
        reason = "mirrors the graphics build, where art is rasterised into the document"
    )]
    const fn dither(
        &self,
        _out: &mut String,
        _height: f64,
        _area: Area,
        _visible: f64,
        art: &Art,
    ) -> Outcome<()> {
        match art.0 {}
    }

    #[cfg(feature = "graphics")]
    fn dither(
        &mut self,
        out: &mut String,
        height: f64,
        area: Area,
        visible: f64,
        art: &Art,
    ) -> Outcome<()> {
        let matrix = self.matrix;
        let window = self
            .probe
            .as_ref()
            .filter(|_| visible > 0.0_f64)
            .map(|probe| probe.window(matrix));
        let scene = Scene {
            faces: self.faces,
            images: self.images,
        };
        let blend = match art {
            Art::Mosaic(mosaic) => mosaic.blend,
            Art::Raster(dither) => dither.blend,
        };
        if blend != 0 {
            let key = 2_000_u16.saturating_add(u16::from(blend));
            if let Entry::Vacant(entry) = self.opacities.entry(key) {
                let mode = BLENDS.get(usize::from(blend)).copied().unwrap_or("Normal");
                let object = self.pdf.add(format!("<< /Type /ExtGState /BM /{mode} >>"));
                let _: &mut u32 = entry.insert(object);
            }
            let _state: FmtResult = writeln!(out, "/GS{key} gs");
        }
        let lower = height - area.y - area.height;
        let _clip: FmtResult = writeln!(
            out,
            "{:.4} {lower:.4} {:.4} {:.4} re W n",
            area.x, area.width, area.height
        );
        let dither = match art {
            Art::Mosaic(mosaic) => {
                let mut sheet = Sheet {
                    forms: &mut self.dithers,
                    names: &mut self.artwork,
                    pdf: &mut self.pdf,
                };
                let mut survey = window.map(Survey::new);
                mosaic.place(out, &mut sheet, scene, height, area, survey.as_mut())?;
                if let (Some(probe), Some(marks)) = (&mut self.probe, survey) {
                    probe.absorb(matrix, &marks, visible)?;
                }
                return Ok(());
            }
            Art::Raster(dither) => dither,
        };
        let key = dither.key(area.width, area.height);
        let spot = window.map(|bounds| {
            let mut at = key.clone();
            for value in bounds.into_iter().flatten().chain([area.x, area.y]) {
                let _written: FmtResult = write!(at, "|{value:.2}");
            }
            at
        });
        let known = spot.as_ref().and_then(|at| {
            self.surveys
                .iter()
                .find_map(|(place, survey)| (place == at).then_some(*survey))
        });
        let mut fresh = match (window, known) {
            (Some(bounds), None) => Some(Survey::new(bounds)),
            (None, _) | (_, Some(_)) => None,
        };
        let (reference, [wide, tall]) = if let Some(cached) = self.dithers.get(&key) {
            if let Some(survey) = &mut fresh {
                dither
                    .raster(area.width, area.height, scene)?
                    .survey(dither, area, survey);
            }
            *cached
        } else {
            let raster = dither.raster(area.width, area.height, scene)?;
            if let Some(survey) = &mut fresh {
                raster.survey(dither, area, survey);
            }
            let reference = raster.write(&mut self.pdf, dither);
            let entry = (reference, raster.size(dither.cell));
            let _name: FmtResult = write!(self.artwork, "/D{reference} {reference} 0 R ");
            let _known: Option<(u32, [f64; 2])> = self.dithers.insert(key, entry);
            entry
        };
        if let (Some(at), Some(survey)) = (spot, fresh) {
            self.surveys.push((at, survey));
        }
        if let (Some(probe), Some(survey)) = (&mut self.probe, known.or(fresh)) {
            probe.absorb(matrix, &survey, visible)?;
        }
        let base = height - area.y - tall;
        if dither.stencil() {
            let color = dither.palette.first().copied().unwrap_or_default();
            let [_, red, green, blue] = color
                .to_be_bytes()
                .map(|value| f64::from(value) / 255.0_f64);
            let _fill: FmtResult = writeln!(out, "{red:.4} {green:.4} {blue:.4} rg");
        }
        let _image: FmtResult = writeln!(
            out,
            "{wide:.4} 0 0 {tall:.4} {:.4} {base:.4} cm /D{reference} Do",
            area.x
        );
        Ok(())
    }

    fn font(&mut self, index: usize, face: &Face<'_>, glyphs: &GlyphSet) -> Outcome<u32> {
        let major = char::from(b'A'.saturating_add(
            u8::try_from(index.checked_div(26).unwrap_or_default()).unwrap_or_default(),
        ));
        let minor = char::from(b'A'.saturating_add(
            u8::try_from(index.checked_rem(26).unwrap_or_default()).unwrap_or_default(),
        ));
        let base = if self.fitted_faces.contains(&index) {
            let tag = String::from_utf8_lossy(&glyphs.subset_tag(face)).into_owned();
            format!("{tag}+SignatureKit{index}")
        } else {
            format!("SKAA{major}{minor}+SignatureKit{index}")
        };
        let subset = glyphs
            .subset(face, &base)
            .ok_or_else(|| Failure::request("Font cannot be subset"))?;
        let filters = if subset.cff {
            String::from("/Filter /FlateDecode /Subtype /CIDFontType0C")
        } else {
            format!("/Filter /FlateDecode /Length1 {}", subset.program.len())
        };
        let program = self.pdf.stream(&filters, &zlib_compress(&subset.program));
        let cmap = self
            .pdf
            .stream("/Filter /FlateDecode", &zlib_compress(&subset.cmap));
        let (subtype, file, gid_map) = if subset.cff {
            ("CIDFontType0", "FontFile3", String::new())
        } else {
            let map = self
                .pdf
                .stream("/Filter /FlateDecode", &zlib_compress(&subset.glyph_map));
            (
                "CIDFontType2",
                "FontFile2",
                format!("/CIDToGIDMap {map} 0 R"),
            )
        };
        let [left, bottom, right, top] = face
            .bounds()
            .ok_or_else(|| Failure::request("Missing font bounds"))?;
        let descriptor = self.pdf.add(format!("<< /Type /FontDescriptor /FontName /{base} /Flags 32 /FontBBox [{left:.3} {bottom:.3} {right:.3} {top:.3}] /ItalicAngle 0 /Ascent {top:.3} /Descent {bottom:.3} /CapHeight 700 /StemV 80 /{file} {program} 0 R >>"));
        let mut widths = String::new();
        for width in subset.widths {
            let _written: FmtResult = write!(widths, "{width:.5} ");
        }
        let descendant = self.pdf.add(format!("<< /Type /Font /Subtype /{subtype} /BaseFont /{base} /CIDSystemInfo << /Registry (Adobe) /Ordering (Identity) /Supplement 0 >> /FontDescriptor {descriptor} 0 R /W [1 [{widths}]] {gid_map} >>"));
        Ok(self.pdf.add(format!("<< /Type /Font /Subtype /Type0 /BaseFont /{base} /Encoding /Identity-H /DescendantFonts [{descendant} 0 R] /ToUnicode {cmap} 0 R >>")))
    }

    fn inline_links(
        &mut self,
        page: PageContext,
        area: Area,
        line: &Line,
        annotations: &mut Vec<u32>,
    ) -> Outcome<()> {
        let current = page.number.to_string();
        let total = page.total.to_string();
        let mut reduction = 0.0_f64;
        for letter in &line.letters {
            if let Symbol::Counter(kind) = letter.symbol {
                let text = if kind == 3 { &current } else { &total };
                reduction += letter.advance - self.counter_width(letter.style, text)?;
            }
        }
        let mut x = line_origin(area.x, line, reduction);
        let mut spans: Vec<(u32, f64, f64)> = Vec::new();
        for letter in &line.letters {
            let at = x;
            x = pen_after(self, line, letter, x, &current, &total)?;
            let target = letter.style.link;
            if target == 0 {
                continue;
            }
            match spans.last_mut() {
                Some((previous, _, end)) if *previous == target && (*end - at).abs() < 0.5_f64 => {
                    *end = x;
                }
                Some(_) | None => spans.push((target, at, x)),
            }
        }
        for (target, from, to) in spans {
            let uri = usize::try_from(target)
                .ok()
                .and_then(|index| index.checked_sub(1))
                .and_then(|index| self.links.get(index))
                .copied()
                .ok_or_else(|| Failure::request("Unknown inline link"))?;
            let rect = Area {
                x: from,
                y: area.y,
                width: to - from,
                height: line.height,
            };
            annotations.push(self.link(page.height, rect, uri));
        }
        Ok(())
    }

    #[cfg(feature = "graphics")]
    fn inspect(&mut self, area: Area, visible: f64, paint: &Paint<'_>) -> Outcome<Option<Rect>> {
        let matrix = self.matrix;
        let Some(probe) = &mut self.probe else {
            return Ok(None);
        };
        if visible <= 0.0_f64 {
            return Ok(None);
        }
        match paint {
            Paint::Clip(segments, _, _) => {
                return Ok(Some(probe.narrow(matrix, guard::outline(area, segments))));
            }
            Paint::Drawing(drawing) => {
                let mut survey = Survey::new(probe.window(matrix));
                guard::drawing(&mut survey, area, drawing);
                probe.absorb(matrix, &survey, visible)?;
            }
            Paint::Image(index, cover) => {
                let pixels = self
                    .images
                    .get(usize::try_from(*index).unwrap_or(usize::MAX))
                    .map_or([0, 0], |image| image.size);
                let rect = if *cover {
                    guard::frame(area)
                } else {
                    guard::image(area, pixels)
                };
                probe.paint(matrix, rect, guard::surface(rect) * visible)?;
            }
            Paint::Photo(_) => {
                let rect = guard::frame(area);
                probe.paint(matrix, rect, guard::surface(rect) * visible)?;
            }
            Paint::Shape(fill, path) => {
                if let Some((rect, ink)) = guard::shape(area, *fill, path) {
                    probe.paint(matrix, rect, ink * visible)?;
                }
            }
            Paint::Text(line) => {
                if !line.letters.is_empty() {
                    probe.paint(
                        matrix,
                        [area.x, area.y, area.x + line.width, area.y + line.height],
                        0.0_f64,
                    )?;
                }
            }
            Paint::Anchor(..) | Paint::Dither(_) | Paint::Group(..) | Paint::Link(_) => {}
        }
        Ok(None)
    }

    fn item(
        &mut self,
        out: &mut String,
        page: PageContext,
        item: &Item<'_>,
        origin_x: f64,
        origin_y: f64,
        annotations: &mut Vec<u32>,
    ) -> Outcome<()> {
        let mut area = item.area;
        area.x += origin_x;
        area.y += origin_y;
        out.push_str("q\n");
        let visible = item.opacity * self.inherited;
        let nested = matches!(
            item.paint,
            Paint::Clip(..) | Paint::Drawing(_) | Paint::Group(..)
        );
        if visible < 1.0_f64 && !nested {
            let opacity = format!("{:.0}", visible * 1_000.0_f64)
                .parse::<u16>()
                .unwrap_or_default();
            if let Entry::Vacant(entry) = self.opacities.entry(opacity) {
                let alpha = f64::from(opacity) / 1_000.0_f64;
                let object = self.pdf.add(format!(
                    "<< /Type /ExtGState /ca {alpha:.3} /CA {alpha:.3} >>"
                ));
                let _: &mut u32 = entry.insert(object);
            }
            let _written: FmtResult = writeln!(out, "/GS{opacity} gs");
        }
        #[cfg(feature = "graphics")]
        let outer = self.inspect(area, visible, &item.paint)?;
        match &item.paint {
            Paint::Group(degrees, children) => {
                let (matrix, inherited) = (self.matrix, self.inherited);
                if let Some(turn) = spin(out, page.height, area, *degrees) {
                    self.matrix = concat(turn, matrix);
                }
                self.inherited = visible;
                for child in children {
                    self.item(out, page, child, area.x, area.y, annotations)?;
                }
                self.matrix = matrix;
                self.inherited = inherited;
            }
            Paint::Clip(segments, radius, children) => {
                if segments.is_empty() {
                    let lower = page.height - area.y - area.height;
                    let round = radius.min(area.width * 0.5_f64).min(area.height * 0.5_f64);
                    if round > 0.0_f64 {
                        rounded(out, area.x, lower, area.width, area.height, round);
                    } else {
                        let _written: FmtResult = writeln!(
                            out,
                            "{:.4} {lower:.4} {:.4} {:.4} re",
                            area.x, area.width, area.height
                        );
                    }
                    out.push_str("W n\n");
                } else {
                    clip(out, page.height, area, segments);
                }
                let inherited = self.inherited;
                self.inherited = visible;
                for child in children {
                    self.item(out, page, child, area.x, area.y, annotations)?;
                }
                self.inherited = inherited;
            }
            Paint::Dither(dither) => self.dither(out, page.height, area, visible, dither)?,
            Paint::Drawing(drawing) => {
                Canvas {
                    matrix: self.matrix,
                    opacity: visible,
                    out,
                    pdf: &mut self.pdf,
                    resources: &mut self.resources,
                    state: State::default(),
                }
                .drawing(page.height, area, drawing);
            }
            Paint::Shape(fill, commands) => {
                paint_shape(out, page.height, area, *fill, commands);
            }
            Paint::Image(index, cover) => {
                let image = self
                    .images
                    .get(usize::try_from(*index).unwrap_or(usize::MAX))
                    .ok_or_else(|| Failure::request("Unknown image"))?;
                let fit = if *cover {
                    ImageFit::Cover
                } else {
                    ImageFit::Contain
                };
                paint_image(out, page.height, area, *index, fit, image.size);
            }
            Paint::Photo(index) => self.photo(out, page.height, area, index)?,
            Paint::Link(uri) => {
                if !link_allowed(uri) {
                    return Err(Failure::request("Unsupported link URI"));
                }
                annotations.push(self.link(page.height, area, uri));
            }
            Paint::Anchor(name, field) => {
                let kind = if *field {
                    AnchorKind::SignatureField
                } else {
                    AnchorKind::Text
                };
                if let Some(annotation) = self.anchor(out, page, area, name, kind)? {
                    annotations.push(annotation);
                }
            }
            Paint::Text(line) => {
                self.text(out, page, area, line)?;
                if line.letters.iter().any(|letter| letter.style.link != 0) {
                    self.inline_links(page, area, line, annotations)?;
                }
            }
        }
        #[cfg(feature = "graphics")]
        if let (Some(probe), Some(clipped)) = (&mut self.probe, outer) {
            probe.restore(clipped);
        }
        out.push_str("Q\n");
        Ok(())
    }

    fn link(&mut self, height: f64, area: Area, uri: &str) -> u32 {
        let rect = pdf_rect(height, area);
        let encoded = literal_bytes(uri);
        self.pdf.add(format!("<< /Type /Annot /Subtype /Link /Rect {rect} /Border [0 0 0] /A << /S /URI /URI {encoded} >> >>"))
    }

    fn paint_rules(
        &self,
        out: &mut String,
        baseline: f64,
        origin: f64,
        line: &Line,
        current: &str,
        total: &str,
    ) -> Outcome<()> {
        let mut reduction = 0.0_f64;
        for letter in &line.letters {
            if let Symbol::Counter(kind) = letter.symbol {
                let text = if kind == 3 { current } else { total };
                reduction += letter.advance - self.counter_width(letter.style, text)?;
            }
        }
        let mut x = line_origin(origin, line, reduction);
        let mut span: Option<(f64, TextStyle)> = None;
        for letter in &line.letters {
            let at = x;
            x = pen_after(self, line, letter, x, current, total)?;
            if letter.style.decoration() == 0 {
                if let Some((from, style)) = span.take() {
                    rule(out, self, baseline, from, at, style)?;
                }
                continue;
            }
            if let Some((from, style)) = span
                && !same_rule(style, letter.style)
            {
                rule(out, self, baseline, from, at, style)?;
                span = None;
            }
            if span.is_none() {
                span = Some((at, letter.style));
            }
        }
        if let Some((from, style)) = span {
            rule(out, self, baseline, from, x, style)?;
        }
        Ok(())
    }

    #[cfg(feature = "graphics")]
    fn settle(&mut self) -> Outcome<()> {
        self.probe.take().map_or(Ok(()), |probe| probe.verdict())
    }

    fn photo(
        &mut self,
        out: &mut String,
        height: f64,
        area: Area,
        index: &PhotoIndex,
    ) -> Outcome<()> {
        let (reference, shown) =
            self.photos
                .paint(&mut self.pdf, index, [area.width, area.height])?;
        paint_photo(out, height, area, reference, shown);
        Ok(())
    }

    fn text(
        &mut self,
        out: &mut String,
        page: PageContext,
        area: Area,
        line: &Line,
    ) -> Outcome<()> {
        if line.fitted {
            for letter in &line.letters {
                if self.fitted_faces.insert(letter.style.face) {
                    let face = self
                        .faces
                        .get(letter.style.face)
                        .ok_or_else(|| Failure::request("Unknown font face"))?;
                    for character in (' '..='~').chain(
                        "\u{00c0}\u{00c1}\u{00c2}\u{00c3}\u{00c7}\u{00c9}\u{00ca}\u{00cd}\u{00d3}\u{00d4}\u{00d5}\u{00da}\u{00dc}\u{00e0}\u{00e1}\u{00e2}\u{00e3}\u{00e7}\u{00e9}\u{00ea}\u{00ed}\u{00f3}\u{00f4}\u{00f5}\u{00fa}\u{00fc}\u{00b7}\u{2026}".chars()
                    ) {
                        if let Some(gid) = face.glyph(character) {
                            let _cid = self.cid(letter.style.face, character, gid)?;
                        }
                    }
                }
            }
        }
        let y = page.height - area.y - line.baseline();
        let mut previous: Option<TextStyle> = None;
        let mut hex = false;
        let current = page.number.to_string();
        let total = page.total.to_string();
        let counter = |kind| {
            if kind == 3 {
                current.as_str()
            } else {
                total.as_str()
            }
        };
        let mut reduction = 0.0_f64;
        for letter in &line.letters {
            if let Symbol::Counter(kind) = letter.symbol {
                reduction += letter.advance - self.counter_width(letter.style, counter(kind))?;
            }
        }
        let mut x = line_origin(area.x, line, reduction);
        for letter in &line.letters {
            let style = letter.style;
            if previous != Some(style) {
                if previous.is_some() {
                    close_glyphs(out, &mut hex);
                    out.push_str("] TJ ET\n");
                }
                let [red, green, blue] = rgb(style.color);
                let _written: FmtResult = writeln!(
                    out,
                    "BT /F{} {:.4} Tf {red:.5} {green:.5} {blue:.5} rg 1 0 0 1 {x:.4} {y:.4} Tm [",
                    style.face, style.size
                );
                previous = Some(style);
            }
            let em = 1_000.0_f64 / style.size;
            if letter.kern.abs() > 0.000_1_f64 {
                close_glyphs(out, &mut hex);
                self.adjustment(out, -letter.kern * em);
            }
            let mut space = 0.0_f64;
            let mut advance = letter.advance;
            match letter.symbol {
                Symbol::Character(character) => {
                    push_glyph(
                        out,
                        &mut hex,
                        self.cid(style.face, character, letter.glyph)?,
                    );
                    if character == ' ' {
                        space = line.stretch;
                    }
                }
                Symbol::Counter(kind) => {
                    advance = style.tracking;
                    for character in counter(kind).chars() {
                        let face = self
                            .faces
                            .get(style.face)
                            .ok_or_else(|| Failure::request("Unknown page counter font"))?;
                        let gid = glyph(face, character)?;
                        advance += face
                            .width(gid)
                            .ok_or_else(|| Failure::request("Missing page counter width"))?
                            / em;
                        push_glyph(out, &mut hex, self.cid(style.face, character, gid)?);
                    }
                }
            }
            x += advance + letter.kern + space;
            if (style.tracking + space).abs() > 0.000_1_f64 {
                close_glyphs(out, &mut hex);
                self.adjustment(out, -(style.tracking + space) * em);
            }
        }
        if previous.is_some() {
            close_glyphs(out, &mut hex);
            out.push_str("] TJ ET\n");
        }
        if line.decorated {
            self.paint_rules(out, y, area.x, line, &current, &total)?;
        }
        Ok(())
    }

    #[cfg(feature = "graphics")]
    fn watch(&mut self, page: &Page<'_>) {
        self.probe = page.guard.map(|guard| Probe::new(guard, page.size));
    }
}

fn line_origin(origin: f64, line: &Line, reduction: f64) -> f64 {
    origin
        + match line.alignment {
            1 => reduction * 0.5_f64,
            2 => reduction,
            _ => 0.0_f64,
        }
}

fn note_images(item: &Item<'_>, used: &mut BTreeSet<u32>) {
    match &item.paint {
        Paint::Image(index, _) => {
            let _used: bool = used.insert(*index);
        }
        Paint::Group(_, children) | Paint::Clip(_, _, children) => {
            for child in children {
                note_images(child, used);
            }
        }
        Paint::Anchor(..)
        | Paint::Dither(_)
        | Paint::Drawing(_)
        | Paint::Link(_)
        | Paint::Photo(_)
        | Paint::Shape(..)
        | Paint::Text(_) => {}
    }
}

fn pen_after(
    writer: &Writer<'_>,
    line: &Line,
    letter: &Letter,
    x: f64,
    current: &str,
    total: &str,
) -> Outcome<f64> {
    let mut space = 0.0_f64;
    let advance = match letter.symbol {
        Symbol::Character(' ') => {
            space = line.stretch;
            letter.advance
        }
        Symbol::Counter(kind) => {
            let text = if kind == 3 { current } else { total };
            writer.counter_width(letter.style, text)?
        }
        Symbol::Character(_) => letter.advance,
    };
    Ok(x + advance + letter.kern + space)
}

fn push_glyph(out: &mut String, hex: &mut bool, cid: u16) {
    if !*hex {
        out.push('<');
        *hex = true;
    }
    for shift in [12_u32, 8, 4, 0] {
        let digit = u32::from(cid.wrapping_shr(shift) & 0xF);
        out.push(char::from_digit(digit, 16).unwrap_or('0'));
    }
}

fn close_glyphs(out: &mut String, hex: &mut bool) {
    if *hex {
        out.push('>');
        *hex = false;
    }
}

fn rule(
    out: &mut String,
    writer: &Writer<'_>,
    baseline: f64,
    from: f64,
    to: f64,
    style: TextStyle,
) -> Outcome<()> {
    let width = to - from;
    if width <= 0.01_f64 {
        return Ok(());
    }
    let face = writer
        .faces
        .get(style.face)
        .ok_or_else(|| Failure::request("Unknown font face"))?;
    let metrics = if style.decoration() == 1 {
        face.underline()
    } else {
        face.strikeout()
    };
    let scale = style.size / 1_000.0_f64;
    let thickness = metrics.thickness * scale;
    let top = baseline + metrics.position * scale;
    let [red, green, blue] = rgb(style.color);
    let _written: FmtResult = writeln!(
        out,
        "{red:.5} {green:.5} {blue:.5} rg\n{from:.4} {:.4} {width:.4} {thickness:.4} re\nf",
        top - thickness
    );
    Ok(())
}

fn same_rule(left: TextStyle, right: TextStyle) -> bool {
    left.decoration() == right.decoration()
        && left.color == right.color
        && left.face == right.face
        && (left.size - right.size).abs() < 0.001_f64
}

fn spin(out: &mut String, page_height: f64, area: Area, degrees: f64) -> Option<Matrix> {
    let angle = degrees.rem_euclid(360.0_f64);
    if !(0.001_f64..=359.999_f64).contains(&angle) {
        return None;
    }
    let (sin, cos) = angle.to_radians().sin_cos();
    let (a, b, c, d) = (cos, -sin, sin, cos);
    let px = area.x + area.width * 0.5_f64;
    let py = page_height - (area.y + area.height * 0.5_f64);
    let e = px - a * px - c * py;
    let f = py - b * px - d * py;
    let _written: FmtResult = writeln!(out, "{a:.4} {b:.4} {c:.4} {d:.4} {e:.4} {f:.4} cm");
    Some([a, b, c, d, e, f])
}

fn rgb(color: u32) -> [f64; 3] {
    let [_, red, green, blue] = color.to_be_bytes();
    [red, green, blue].map(|value| f64::from(value) / 255.0_f64)
}

fn unicode_string(text: &str) -> String {
    let mut output = String::from("<FEFF");
    for unit in text.encode_utf16() {
        let _written: FmtResult = write!(output, "{unit:04X}");
    }
    output.push('>');
    output
}

fn literal_bytes(text: &str) -> String {
    let mut output = String::from("<");
    for byte in text.bytes() {
        let _written: FmtResult = write!(output, "{byte:02X}");
    }
    output.push('>');
    output
}

fn references(values: &[u32]) -> String {
    let mut result = String::new();
    for value in values {
        let _written: FmtResult = write!(result, "{value} 0 R ");
    }
    result
}

fn paint_shape(out: &mut String, height: f64, area: Area, fill: Decoration, path: &[PathCommand]) {
    let Area {
        x,
        y,
        width,
        height: box_height,
    } = area;
    let upper = height - y;
    let lower = upper - box_height;
    if fill.fill != NO_COLOR {
        let [red, green, blue] = rgb(fill.fill);
        let _written: FmtResult = writeln!(out, "{red:.5} {green:.5} {blue:.5} rg");
    }
    let stroke = fill.stroke != NO_COLOR && fill.thickness > 0.0_f64;
    if stroke {
        let [red, green, blue] = rgb(fill.stroke);
        let _written: FmtResult = writeln!(
            out,
            "{red:.5} {green:.5} {blue:.5} RG {:.4} w",
            fill.thickness
        );
    }
    if path.is_empty() {
        let radius = fill.radius.min(width * 0.5).min(box_height * 0.5).max(0.0);
        if radius <= 0.0_f64 {
            let _written: FmtResult =
                writeln!(out, "{x:.4} {lower:.4} {width:.4} {box_height:.4} re");
        } else {
            rounded(out, x, lower, width, box_height, radius);
        }
    } else {
        for command in path {
            match *command {
                PathCommand::Move([px, py]) => {
                    let _written: FmtResult = writeln!(out, "{:.4} {:.4} m", x + px, upper - py);
                }
                PathCommand::Line([px, py]) => {
                    let _written: FmtResult = writeln!(out, "{:.4} {:.4} l", x + px, upper - py);
                }
                PathCommand::Curve([ax, ay, bx, by, cx, cy]) => {
                    let _written: FmtResult = writeln!(
                        out,
                        "{:.4} {:.4} {:.4} {:.4} {:.4} {:.4} c",
                        x + ax,
                        upper - ay,
                        x + bx,
                        upper - by,
                        x + cx,
                        upper - cy
                    );
                }
                PathCommand::Close => out.push_str("h\n"),
            }
        }
    }
    out.push_str(match (fill.fill != NO_COLOR, stroke) {
        (true, true) => "B\n",
        (true, false) => "f\n",
        (false, true) => "S\n",
        (false, false) => "n\n",
    });
}

fn rounded(out: &mut String, x: f64, y: f64, width: f64, height: f64, radius: f64) {
    let mx = x + width;
    let my = y + height;
    let slope = radius * 0.552_284_75_f64;
    let left = x + radius;
    let right = mx - radius;
    let lower = y + radius;
    let upper = my - radius;
    let _move: FmtResult = writeln!(out, "{left:.4} {y:.4} m {right:.4} {y:.4} l");
    let _lower_right: FmtResult = writeln!(
        out,
        "{:.4} {y:.4} {mx:.4} {:.4} {mx:.4} {lower:.4} c",
        right + slope,
        lower - slope
    );
    let _upper_right: FmtResult = writeln!(
        out,
        "{mx:.4} {upper:.4} l {mx:.4} {:.4} {:.4} {my:.4} {right:.4} {my:.4} c",
        upper + slope,
        right + slope
    );
    let _upper_left: FmtResult = writeln!(
        out,
        "{left:.4} {my:.4} l {:.4} {my:.4} {x:.4} {:.4} {x:.4} {upper:.4} c",
        left - slope,
        upper + slope
    );
    let _lower_left: FmtResult = writeln!(
        out,
        "{x:.4} {lower:.4} l {x:.4} {:.4} {:.4} {y:.4} {left:.4} {y:.4} c h",
        lower - slope,
        left - slope
    );
}

fn paint_image(
    out: &mut String,
    height: f64,
    area: Area,
    index: u32,
    fit: ImageFit,
    pixels: [u32; 2],
) {
    let Area {
        x,
        y,
        width,
        height: box_height,
    } = area;
    let lower = height - y - box_height;
    let [pw, ph] = pixels.map(f64::from);
    let factor = match fit {
        ImageFit::Contain => (width / pw).min(box_height / ph),
        ImageFit::Cover => (width / pw).max(box_height / ph),
    };
    let sw = pw * factor;
    let sh = ph * factor;
    let tx = x + (width - sw) * 0.5_f64;
    let ty = lower + (box_height - sh) * 0.5_f64;
    let _written: FmtResult = writeln!(
        out,
        "{x:.4} {lower:.4} {width:.4} {box_height:.4} re W n {sw:.4} 0 0 {sh:.4} {tx:.4} {ty:.4} cm /Im{index} Do"
    );
}

fn paint_photo(out: &mut String, height: f64, area: Area, reference: u32, shown: [f64; 2]) {
    let Area {
        x,
        y,
        width,
        height: box_height,
    } = area;
    let lower = height - y - box_height;
    let [shown_width, shown_height] = shown;
    let tx = x + (width - shown_width) * 0.5_f64;
    let ty = lower + (box_height - shown_height) * 0.5_f64;
    let _written: FmtResult = writeln!(
        out,
        "{x:.4} {lower:.4} {width:.4} {box_height:.4} re W n {shown_width:.4} 0 0 {shown_height:.4} {tx:.4} {ty:.4} cm /Ph{reference} Do"
    );
}

fn pdf_rect(height: f64, area: Area) -> String {
    format!(
        "[{:.4} {:.4} {:.4} {:.4}]",
        area.x,
        height - area.y - area.height,
        area.x + area.width,
        height - area.y
    )
}

pub(crate) fn write(
    pages: &[Page<'_>],
    faces: &[Face<'_>],
    images: &[Image<'_>],
    photos: Painter<'_>,
    links: &[&str],
    metadata: [&str; 3],
) -> Outcome<Vec<u8>> {
    let mut writer = Writer {
        adjustments: HashMap::new(),
        artwork: String::new(),
        dithers: HashMap::new(),
        faces,
        fitted_faces: BTreeSet::new(),
        fields: BTreeMap::new(),
        glyphs: faces.iter().map(|_| GlyphSet::default()).collect(),
        images,
        inherited: 1.0,
        links,
        matrix: IDENTITY,
        opacities: BTreeMap::new(),
        pdf: Composition::default(),
        #[cfg(feature = "graphics")]
        probe: None,
        photos,
        resources: Resources::default(),
        #[cfg(feature = "graphics")]
        surveys: Vec::new(),
    };
    let root = writer.pdf.reserve();
    let parent = writer.pdf.reserve();
    let resources = writer.pdf.reserve();
    let mut kids = Vec::new();
    let mut used_images = BTreeSet::new();
    for (index, page) in pages.iter().enumerate() {
        let [width, height] = page.size;
        let reference = writer.pdf.reserve();
        kids.push(reference);
        let ctx = PageContext {
            height,
            number: index.saturating_add(1),
            reference,
            total: pages.len(),
        };
        let mut contents = String::new();
        let mut annotations = Vec::new();
        #[cfg(feature = "graphics")]
        writer.watch(page);
        for item in &page.items {
            #[cfg(feature = "graphics")]
            if writer.probe.as_mut().is_some_and(Probe::spent) {
                writer.settle()?;
            }
            note_images(item, &mut used_images);
            writer.item(&mut contents, ctx, item, 0.0, 0.0, &mut annotations)?;
        }
        #[cfg(feature = "graphics")]
        writer.settle()?;
        let content = writer
            .pdf
            .stream("/Filter /FlateDecode", &zlib_compress(contents.as_bytes()));
        let annots = references(&annotations);
        writer.pdf.set(reference, format!("<< /Type /Page /Parent {parent} 0 R /MediaBox [0 0 {width:.4} {height:.4}] /Resources {resources} 0 R /Contents {content} 0 R /Annots [{annots}] >>"));
    }
    let used = mem::take(&mut writer.glyphs);
    let mut fonts = String::new();
    for (index, (face, glyphs)) in faces.iter().zip(&used).enumerate() {
        if !glyphs.is_empty() {
            let font = writer.font(index, face, glyphs)?;
            let _written: FmtResult = write!(fonts, "/F{index} {font} 0 R ");
        }
    }
    let mut xobjects = String::new();
    for image in used_images {
        if let Some(asset) = images.get(usize::try_from(image).unwrap_or(usize::MAX)) {
            let reference = asset.write(&mut writer.pdf);
            let _written: FmtResult = write!(xobjects, "/Im{image} {reference} 0 R ");
        }
    }
    for reference in writer.photos.objects() {
        let _written: FmtResult = write!(xobjects, "/Ph{reference} {reference} 0 R ");
    }
    let mut opacities = String::new();
    for (opacity, reference) in &writer.opacities {
        let _written: FmtResult = write!(opacities, "/GS{opacity} {reference} 0 R ");
    }
    let [states, patterns] = writer.resources.entries();
    let artwork = mem::take(&mut writer.artwork);
    writer.pdf.set(
        resources,
        format!("<< /Font << {fonts} >> /XObject << {xobjects}{artwork} >> /ExtGState << {opacities}{states} >>{patterns} >>"),
    );
    let count = kids.len();
    let page_refs = references(&kids);
    writer.pdf.set(
        parent,
        format!("<< /Type /Pages /Count {count} /Kids [{page_refs}] >>"),
    );
    let fields = references(&writer.fields.values().copied().collect::<Vec<_>>());
    writer.pdf.set(root, format!("<< /Type /Catalog /Pages {parent} 0 R /AcroForm << /SigFlags 3 /Fields [{fields}] >> >>"));
    let [title, author, created] = metadata;
    let date = if created.is_empty() {
        String::new()
    } else {
        format!("/CreationDate {}", literal_bytes(created))
    };
    let info = writer.pdf.add(format!(
        "<< /Title {} /Author {} {date} /Producer (SignatureKit) >>",
        unicode_string(title),
        unicode_string(author)
    ));
    Ok(writer.pdf.finish(root, info))
}

#[cfg(test)]
mod tests {
    #![allow(
        clippy::default_numeric_fallback,
        reason = "paint fixture coordinates stay next to the assertion they describe"
    )]

    #[cfg(feature = "graphics")]
    mod print_safe {
        use core::cell::RefCell;

        use signature_kit_pdf_core::failure::{FailureCode, Outcome};

        use super::style;
        use crate::dither::{Art, Dither, Source};
        use crate::layout::Layout;
        use crate::pdf::write;
        use crate::photo::Painter;
        use crate::spec::{Kind, Node, Section, Style};

        fn block(margin: [f64; 2], size: [f64; 2], rotate: f64) -> Node<'static> {
            let [left, top] = margin;
            let [width, height] = size;
            Node {
                kind: Kind::View(Vec::new()),
                style: Style {
                    background: 0x0011_2233,
                    height,
                    margin: [top, 0.0, 0.0, left],
                    rotate,
                    width,
                    ..style()
                },
            }
        }

        fn compose(art: Node<'static>, guard: Option<[f64; 2]>) -> Outcome<Vec<u8>> {
            let empty = || Node {
                kind: Kind::View(Vec::new()),
                style: Style {
                    width: 0.0,
                    ..style()
                },
            };
            let document = Section {
                background: Some(Node {
                    kind: Kind::Layer(vec![art]),
                    style: Style {
                        width: 0.0,
                        ..style()
                    },
                }),
                body: empty(),
                first: None,
                footer: empty(),
                guard,
                header: empty(),
                margins: [50.0; 4],
                size: [600.0, 800.0],
            };
            let layout = Layout {
                fonts: &[],
                images: &[],
                lines: RefCell::default(),
                photos: &[],
            };
            let pages = layout.section(&document)?;
            write(&pages, &[], &[], Painter::default(), &[], [""; 3])
        }

        fn ramp(palette: Vec<u32>) -> Dither {
            Dither {
                angle: 45.0,
                blend: 0,
                cell: 2.0,
                fade: None,
                knockout: false,
                method: 3,
                palette,
                period: 6.0,
                source: Source::Linear(0.0),
                tone: [0.0, 0.0, 1.0],
            }
        }

        fn raster(dither: Dither) -> Node<'static> {
            Node {
                kind: Kind::Dither(Box::new(Art::Raster(dither))),
                style: Style {
                    height: 700.0,
                    margin: [50.0, 0.0, 0.0, 50.0],
                    width: 500.0,
                    ..style()
                },
            }
        }

        #[test]
        fn art_inside_the_safe_edge_composes_and_art_past_it_fails() {
            let inside = block([16.0, 16.0], [568.0, 40.0], 0.0);
            let _pdf: Vec<u8> = compose(inside, Some([16.0, -1.0])).unwrap();
            for margin in [[10.0, 16.0], [16.0, 10.0]] {
                let failure =
                    compose(block(margin, [100.0, 40.0], 0.0), Some([16.0, -1.0])).unwrap_err();
                assert_eq!(failure.code, FailureCode::PrintEdgeExceeded);
                assert!(failure.reason.contains("6.00 pt"), "{}", failure.reason);
            }
            let wide = compose(block([16.0, 16.0], [570.0, 40.0], 0.0), Some([16.0, -1.0]));
            assert_eq!(wide.unwrap_err().code, FailureCode::PrintEdgeExceeded);
            let tall = compose(block([16.0, 16.0], [40.0, 770.0], 0.0), Some([16.0, -1.0]));
            assert_eq!(tall.unwrap_err().code, FailureCode::PrintEdgeExceeded);
        }

        #[test]
        fn rotated_groups_are_checked_after_the_turn() {
            let upright = || block([290.0, 50.0], [20.0, 700.0], 0.0);
            let _straight: Vec<u8> = compose(upright(), Some([16.0, -1.0])).unwrap();
            let turned = compose(
                block([290.0, 50.0], [20.0, 700.0], 90.0),
                Some([16.0, -1.0]),
            );
            assert_eq!(turned.unwrap_err().code, FailureCode::PrintEdgeExceeded);
            let flat = compose(block([5.0, 390.0], [590.0, 20.0], 0.0), Some([16.0, -1.0]));
            assert_eq!(flat.unwrap_err().code, FailureCode::PrintEdgeExceeded);
            let _stood: Vec<u8> =
                compose(block([5.0, 390.0], [590.0, 20.0], 90.0), Some([16.0, -1.0])).unwrap();
            let _slanted: Vec<u8> = compose(
                block([200.0, 300.0], [200.0, 200.0], 45.0),
                Some([16.0, -1.0]),
            )
            .unwrap();
            let slanted = compose(
                block([150.0, 20.0], [300.0, 300.0], 45.0),
                Some([16.0, -1.0]),
            );
            assert_eq!(slanted.unwrap_err().code, FailureCode::PrintEdgeExceeded);
        }

        #[test]
        fn dither_ink_behind_the_body_is_limited_by_the_coverage() {
            let half = || raster(ramp(vec![0, 0x00ff_ffff]));
            let failure = compose(half(), Some([16.0, 0.08])).unwrap_err();
            assert_eq!(failure.code, FailureCode::PrintCoverageExceeded);
            assert!(failure.reason.contains("8.0%"), "{}", failure.reason);
            let _roomy: Vec<u8> = compose(half(), Some([16.0, 0.6])).unwrap();
            let _unlimited: Vec<u8> = compose(half(), Some([16.0, -1.0])).unwrap();
            let solid = compose(
                raster(ramp(vec![0x0011_1111, 0x0022_2222])),
                Some([16.0, 0.6]),
            );
            assert_eq!(solid.unwrap_err().code, FailureCode::PrintCoverageExceeded);
            let _knocked: Vec<u8> = compose(
                raster(Dither {
                    knockout: true,
                    ..ramp(vec![0x0011_1111, 0x0022_2222])
                }),
                Some([16.0, 0.6]),
            )
            .unwrap();
            let _paper: Vec<u8> = compose(
                raster(ramp(vec![0x00ff_ffff, 0x00fa_fafa])),
                Some([16.0, 0.0]),
            )
            .unwrap();
        }

        #[test]
        fn shapes_count_their_overlap_with_the_body_and_their_opacity() {
            let band = |height: f64, opacity: f64| {
                let mut node = block([50.0, 16.0], [500.0, height], 0.0);
                node.style.opacity = opacity;
                node
            };
            let _above: Vec<u8> = compose(band(34.0, 1.0), Some([16.0, 0.0])).unwrap();
            let _thin: Vec<u8> = compose(band(34.0 + 56.0, 1.0), Some([16.0, 0.08])).unwrap();
            let thick = compose(band(34.0 + 58.0, 1.0), Some([16.0, 0.08]));
            assert_eq!(thick.unwrap_err().code, FailureCode::PrintCoverageExceeded);
            let _faint: Vec<u8> = compose(band(734.0, 0.08), Some([16.0, 0.08])).unwrap();
            let strong = compose(band(734.0, 0.1), Some([16.0, 0.08]));
            assert_eq!(strong.unwrap_err().code, FailureCode::PrintCoverageExceeded);
        }

        #[test]
        fn a_section_without_a_guard_is_not_checked() {
            let _bleed: Vec<u8> = compose(block([0.0, 0.0], [600.0, 800.0], 0.0), None).unwrap();
            let _dense: Vec<u8> = compose(raster(ramp(vec![0, 0])), None).unwrap();
        }
    }

    use alloc::collections::{BTreeMap, BTreeSet};
    use core::cell::RefCell;

    use crate::photo::Painter;
    use core::slice;
    use std::collections::HashMap;

    use signature_kit_font::sfnt::Face;
    use signature_kit_font::subset::GlyphSet;
    use signature_kit_pdf_core::write::Composition;

    use super::{PageContext, Writer};
    use crate::draw::{IDENTITY, Resources};
    use crate::images::Image;
    use crate::layout::{Layout, NO_COLOR, Page};
    use crate::spec::{Kind, Node, Run, Section, Style, TextStyle};
    use crate::text::FontMetrics;

    fn face() -> Face<'static> {
        Face::parse(include_bytes!(
            "../../../packages/engine/assets/fonts/IBMPlexSans-Regular.ttf"
        ))
        .expect("Plex Sans")
    }

    fn style() -> Style {
        Style {
            align: 0,
            background: NO_COLOR,
            basis: 0.0,
            border: NO_COLOR,
            border_width: 0.0,
            fit: 0.8,
            flags: 3,
            gap: 0.0,
            grow: 0.0,
            height: 0.0,
            indent: 0.0,
            justify: 0,
            line_height: 1.2,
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
            width: 120.0,
        }
    }

    fn contents(face: &Face<'_>, page: &Page<'_>) -> String {
        let images: &[Image<'_>] = &[];
        let mut writer = Writer {
            adjustments: HashMap::new(),
            artwork: String::new(),
            dithers: HashMap::new(),
            faces: slice::from_ref(face),
            fitted_faces: BTreeSet::new(),
            fields: BTreeMap::new(),
            glyphs: vec![GlyphSet::default()],
            images,
            inherited: 1.0,
            links: &[],
            matrix: IDENTITY,
            opacities: BTreeMap::new(),
            pdf: Composition::default(),
            #[cfg(feature = "graphics")]
            probe: None,
            photos: Painter::default(),
            resources: Resources::default(),
            #[cfg(feature = "graphics")]
            surveys: Vec::new(),
        };
        let mut contents = String::new();
        let mut annotations = Vec::new();
        let context = PageContext {
            height: page.size[1],
            number: 1,
            reference: 1,
            total: 1,
        };
        for item in &page.items {
            writer
                .item(&mut contents, context, item, 0.0, 0.0, &mut annotations)
                .expect("paint");
        }
        contents
    }

    fn paint(face: &Face<'_>, body: Node<'_>) -> String {
        let metrics = [FontMetrics::new(face)];
        let document = Section {
            background: None,
            body,
            first: None,
            footer: Node {
                kind: Kind::View(Vec::new()),
                style: style(),
            },
            #[cfg(feature = "graphics")]
            guard: None,
            header: Node {
                kind: Kind::View(Vec::new()),
                style: style(),
            },
            margins: [8.0; 4],
            size: [200.0, 240.0],
        };
        let pages = Layout {
            fonts: &metrics,
            images: &[],
            lines: RefCell::default(),
            photos: &[],
        }
        .section(&document)
        .expect("layout");
        contents(face, &pages[0])
    }

    fn text(value: &'static str, color: u32) -> Node<'static> {
        Node {
            kind: Kind::Text(vec![Run {
                kind: 0,
                style: TextStyle {
                    color,
                    face: 0,
                    link: 0,
                    size: 11.0,
                    tracking: 0.0,
                },
                text: value,
            }]),
            style: style(),
        }
    }

    #[test]
    fn underline_is_one_rectangle_per_line_in_the_span_color() {
        let face = face();
        let contents = paint(
            &face,
            text(
                "underline across the wrap of this letterhead line",
                0x0114_2127,
            ),
        );
        let rules = contents.matches("0.6600 re").count();
        assert!(rules >= 2, "{contents}");
        assert!(rules < 20, "{contents}");
        assert!(contents.contains("0.07843 0.12941 0.15294 rg"));
        assert!(
            contents
                .find("BT")
                .is_some_and(|text| { contents.find("0.6600 re").is_some_and(|rule| rule > text) })
        );
    }

    #[test]
    fn mixed_decoration_merges_each_span_once() {
        let face = face();
        let node = Node {
            kind: Kind::Text(vec![
                Run {
                    kind: 0,
                    style: TextStyle {
                        color: 0x0114_2127,
                        face: 0,
                        link: 0,
                        size: 11.0,
                        tracking: 0.0,
                    },
                    text: "Protocolo ",
                },
                Run {
                    kind: 0,
                    style: TextStyle {
                        color: 0x0254_666a,
                        face: 0,
                        link: 0,
                        size: 11.0,
                        tracking: 0.0,
                    },
                    text: "AT-16",
                },
            ]),
            style: Style {
                width: 180.0,
                ..style()
            },
        };
        let contents = paint(&face, node);
        assert_eq!(contents.matches("0.6600 re").count(), 2, "{contents}");
        assert!(contents.contains("0.32941 0.40000 0.41569 rg"));
    }

    #[test]
    fn cached_lines_keep_decoration_and_resolved_color() {
        let face = face();
        let metrics = [FontMetrics::new(&face)];
        let body = Node {
            kind: Kind::View(vec![
                text("Protocolo", 0x0014_2127),
                text("Protocolo", 0x0114_2127),
                text("Protocolo", 0x000e_4d42),
            ]),
            style: style(),
        };
        let document = Section {
            background: None,
            body,
            first: None,
            footer: Node {
                kind: Kind::View(Vec::new()),
                style: style(),
            },
            #[cfg(feature = "graphics")]
            guard: None,
            header: Node {
                kind: Kind::View(Vec::new()),
                style: style(),
            },
            margins: [8.0; 4],
            size: [200.0, 240.0],
        };
        let layout = Layout {
            fonts: &metrics,
            images: &[],
            lines: RefCell::default(),
            photos: &[],
        };
        let pages = layout.section(&document).expect("layout");
        assert_eq!(layout.lines.borrow().len(), 3);
        let painted = contents(&face, &pages[0]);
        let rule = painted.find("0.6600 re").expect("underline");
        let ink = painted.find("0.07843 0.12941 0.15294 rg").expect("ink");
        let accent = painted.find("0.05490 0.30196 0.25882 rg").expect("accent");
        assert_eq!(painted.matches("0.6600 re").count(), 1, "{painted}");
        assert!(ink < rule, "{painted}");
        assert!(rule < accent, "{painted}");
    }

    #[test]
    fn rotation_emits_one_matrix_and_a_background_is_painted_before_text() {
        let face = face();
        let mut watermark = style();
        watermark.rotate = 90.0;
        watermark.width = 80.0;
        watermark.height = 18.0;
        watermark.background = 0x009b_b0ac;
        let body = Node {
            kind: Kind::View(vec![
                Node {
                    kind: Kind::View(Vec::new()),
                    style: Style {
                        background: 0x000e_4d42,
                        height: 24.0,
                        width: 0.0,
                        ..style()
                    },
                },
                Node {
                    kind: Kind::View(Vec::new()),
                    style: watermark,
                },
                text("Continua\u{e7}\u{e3}o", 0x0014_2127),
            ]),
            style: style(),
        };
        let contents = paint(&face, body);
        let band = contents.find("0.05490 0.30196 0.25882 rg").expect("band");
        let text = contents.find("BT").expect("text");
        assert!(band < text);
        assert_eq!(contents.matches(" cm\n").count(), 1, "{contents}");
        assert!(contents.contains("0.0000 -1.0000 1.0000 0.0000"));
    }
}
