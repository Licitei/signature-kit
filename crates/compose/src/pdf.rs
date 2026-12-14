use alloc::collections::btree_map::Entry;
use alloc::collections::{BTreeMap, BTreeSet};
use core::fmt::{Result as FmtResult, Write as _};
use core::mem;
use std::collections::HashMap;

use signature_kit_font::{sfnt::Face, subset::GlyphSet};
use signature_kit_pdf_core::{
    deflate::{ZlibCompressor, zlib_compress},
    failure::{Failure, Outcome},
    num::fixed,
    write::Composition,
};

#[cfg(feature = "typography")]
use crate::archive;
use crate::catalog::{self, Destination, Hit};
use crate::dither::Art;
#[cfg(feature = "art")]
use crate::dither::Scene;
#[cfg(feature = "art")]
use crate::draw::BLENDS;
use crate::draw::{Canvas, IDENTITY, Matrix, Resources, State, clip, concat};
#[cfg(feature = "art")]
use crate::guard::{self, Probe, Rect, Survey};
use crate::images::Image;
use crate::layout::{Area, Decoration, Item, NO_COLOR, Page, Paint};
#[cfg(feature = "art")]
use crate::mosaic::Sheet;
use crate::photo::{Index as PhotoIndex, Painter};
#[cfg(feature = "typography")]
use crate::spec::Conformance;
use crate::spec::{
    Anchor, Document, Field, FieldKind, LANGUAGE_ENGLISH, LANGUAGE_PORTUGUESE, PathCommand,
    TextStyle, link_allowed,
};
use crate::text::{Letter, Line, Symbol, glyph};

const HYPHEN_TEXT: &str = "\u{00AD}";
pub(crate) const MAX_PAGES: usize = 50_000;

#[derive(Clone, Copy)]
enum ImageFit {
    Contain,
    Cover,
}

#[derive(Debug)]
pub(crate) struct Emitter<'data> {
    contents: String,
    deferred: Vec<(usize, u32, Page<'data>)>,
    hits: Vec<Hit<'data>>,
    parent: u32,
    resources: u32,
    root: u32,
    used_images: BTreeSet<u32>,
    writer: Writer<'data>,
}

#[derive(Debug)]
struct Writer<'data> {
    adjustments: HashMap<u64, String>,
    #[cfg(feature = "typography")]
    archival: bool,
    #[cfg(feature = "art")]
    artwork: String,
    compressor: ZlibCompressor,
    destinations: BTreeMap<&'data str, Destination>,
    #[cfg(feature = "art")]
    dithers: HashMap<String, (u32, [f64; 2])>,
    faces: &'data [Face<'data>],
    fields: BTreeMap<String, u32>,
    fitted_faces: BTreeSet<usize>,
    form_font: Option<u32>,
    glyphs: Vec<GlyphSet>,
    images: &'data [Image<'data>],
    inherited: f64,
    language: u8,
    links: &'data [&'data str],
    matrix: Matrix,
    opacities: BTreeMap<u16, u32>,
    pages: Vec<u32>,
    pdf: Composition,
    #[cfg(feature = "typography")]
    pending_links: Vec<(u32, String, String)>,
    photos: Painter<'data>,
    #[cfg(feature = "art")]
    probe: Option<Probe>,
    references: &'data [&'data str],
    resources: Resources,
    rubrics: Vec<(u32, u32)>,
    signing: bool,
    slot: Option<([u64; 2], u32)>,
    #[cfg(feature = "art")]
    surveys: Vec<(String, Survey)>,
}

#[derive(Debug, Default)]
struct Group {
    rise: f64,
    style: Option<TextStyle>,
    wrapped: bool,
}

#[derive(Clone, Copy, Debug)]
struct Pen {
    bonus: f64,
    origin: f64,
}

#[derive(Clone, Copy, Debug)]
struct PageContext {
    height: f64,
    number: usize,
    reference: u32,
    total: usize,
}

impl<'data> Emitter<'data> {
    #[inline(never)]
    pub(crate) fn finish(mut self, document: &Document<'_>) -> Outcome<Vec<u8>> {
        document.validate_metadata()?;
        let total = self.writer.pages.len();
        for (index, reference, page) in mem::take(&mut self.deferred) {
            write_page(
                &mut self.writer,
                &mut self.contents,
                index,
                reference,
                total,
                &page,
                self.parent,
                self.resources,
                &mut self.used_images,
            )?;
        }
        #[cfg(feature = "typography")]
        for (annotation, rect, id) in mem::take(&mut self.writer.pending_links) {
            let target = self
                .writer
                .destinations
                .get(id.as_str())
                .ok_or_else(|| Failure::request("Unknown link target"))?;
            let destination = catalog::explicit(&self.writer.pages, *target);
            self.writer.pdf.set(
                annotation,
                format!(
                    "<< /Type /Annot /Subtype /Link /F 4 /Rect {rect} /Border [0 0 0] /Dest {destination} >>"
                ),
            );
        }
        if cfg!(feature = "typography") {
            for (name, &field) in &self.writer.fields {
                let mut kids = String::new();
                for &(_, widget) in self
                    .writer
                    .rubrics
                    .iter()
                    .filter(|&&(owner, _)| owner == field)
                {
                    let _written: FmtResult = write!(kids, "{widget} 0 R ");
                }
                if !kids.is_empty() {
                    self.writer.pdf.set(
                        field,
                        format!(
                            "<< /FT /Btn /Ff 65537 /T {} /Kids [{kids}] >>",
                            unicode_string(name)
                        ),
                    );
                }
            }
        }
        let faces = self.writer.faces;
        let images = self.writer.images;
        write_resources(
            &mut self.writer,
            faces,
            images,
            self.used_images,
            self.resources,
        )?;
        let page_refs = references(&self.writer.pages);
        self.writer.pdf.set(
            self.parent,
            format!(
                "<< /Type /Pages /Count {} /Kids [{page_refs}] >>",
                self.writer.pages.len()
            ),
        );
        let outline = catalog::outline(&mut self.writer.pdf, &self.writer.pages, &self.hits);
        let (names, associated) = catalog::names(
            &mut self.writer.pdf,
            &self.writer.pages,
            &self.writer.destinations,
            &document.extension.attachments,
            #[cfg(feature = "typography")]
            self.writer.archival.then_some(document.metadata[2]),
        )?;
        #[cfg(feature = "typography")]
        let archive = if self.writer.archival {
            archive::catalog_entries(&mut self.writer.pdf, document)
        } else {
            String::new()
        };
        let catalog_body = catalog_dictionary(
            &self.writer,
            self.parent,
            outline,
            &names,
            &associated,
            #[cfg(feature = "typography")]
            &archive,
            document,
        );
        self.writer.pdf.set(self.root, catalog_body);
        let info = self.writer.pdf.add(information(document));
        #[cfg(feature = "typography")]
        if self.writer.archival {
            return Ok(self.writer.pdf.finish_identified(self.root, info));
        }
        Ok(self.writer.pdf.finish(self.root, info))
    }

    pub(crate) fn new(
        faces: &'data [Face<'data>],
        images: &'data [Image<'data>],
        photos: Painter<'data>,
        document: &'data Document<'data>,
    ) -> Self {
        let language = if document.extension.language.starts_with("pt") {
            LANGUAGE_PORTUGUESE
        } else if document.extension.language.starts_with("en") {
            LANGUAGE_ENGLISH
        } else {
            0
        };
        let mut pdf = Composition::default();
        let root = pdf.reserve();
        let parent = pdf.reserve();
        let resources = pdf.reserve();
        let writer = Writer {
            adjustments: HashMap::new(),
            #[cfg(feature = "art")]
            artwork: String::new(),
            compressor: ZlibCompressor::new(),
            destinations: BTreeMap::new(),
            #[cfg(feature = "art")]
            dithers: HashMap::new(),
            faces,
            fields: BTreeMap::new(),
            fitted_faces: BTreeSet::new(),
            form_font: None,
            glyphs: faces.iter().map(|_| GlyphSet::default()).collect(),
            images,
            inherited: 1.0,
            language,
            links: &document.links,
            matrix: IDENTITY,
            opacities: BTreeMap::new(),
            pages: Vec::new(),
            pdf,
            #[cfg(feature = "typography")]
            archival: document.extension.conformance == Conformance::PdfA3b,
            #[cfg(feature = "typography")]
            pending_links: Vec::new(),
            photos,
            #[cfg(feature = "art")]
            probe: None,
            references: &document.references,
            resources: Resources::default(),
            rubrics: Vec::new(),
            signing: false,
            slot: None,
            #[cfg(feature = "art")]
            surveys: Vec::new(),
        };
        Self {
            contents: String::new(),
            deferred: Vec::new(),
            hits: Vec::new(),
            parent,
            resources,
            root,
            used_images: BTreeSet::new(),
            writer,
        }
    }

    #[inline(never)]
    pub(crate) fn push(&mut self, page: Page<'data>) -> Outcome<()> {
        if self.writer.pages.len() >= MAX_PAGES {
            return Err(Failure::limit("Too many composed pages"));
        }
        let index = self.writer.pages.len();
        let reference = self.writer.pdf.reserve();
        self.writer.pages.push(reference);
        let mark_start = self.hits.len();
        catalog::page_marks(&page, index, &mut self.hits);
        for hit in self
            .hits
            .get(mark_start..)
            .unwrap_or_default()
            .iter()
            .filter(|_| cfg!(feature = "typography"))
        {
            let _first: &mut Destination = self
                .writer
                .destinations
                .entry(hit.id)
                .or_insert(hit.destination);
        }
        if needs_defer(
            &page.items,
            #[cfg(feature = "typography")]
            self.writer.references,
            #[cfg(feature = "typography")]
            &self.writer.destinations,
        ) {
            self.deferred.push((index, reference, page));
            return Ok(());
        }
        write_page(
            &mut self.writer,
            &mut self.contents,
            index,
            reference,
            0,
            &page,
            self.parent,
            self.resources,
            &mut self.used_images,
        )
    }
}

impl Writer<'_> {
    fn adjustment(&mut self, out: &mut String, value: f64) {
        let key = value.to_bits();
        if let Some(rendered) = self.adjustments.get(&key) {
            out.push_str(rendered);
        } else if self.adjustments.len() < 1_024 {
            let rendered = format!("{} ", fixed(value, 4));
            out.push_str(&rendered);
            let _previous = self.adjustments.insert(key, rendered);
        } else {
            let _written: FmtResult = write!(out, "{} ", fixed(value, 4));
        }
    }

    fn anchor(
        &mut self,
        out: &mut String,
        page: PageContext,
        area: Area,
        name: &str,
        kind: Anchor<'_>,
    ) -> Outcome<Option<u32>> {
        let placeholder = match kind {
            Anchor::Rubric => return self.rubric(page, area, name),
            Anchor::Text => {
                let y = page.height - area.y - area.height + 4.0_f64;
                let encoded = self.field_text(name)?;
                let _written: FmtResult = writeln!(
                    out,
                    "BT /F0 8 Tf 3 Tr 1 0 0 1 {} {} Tm <{encoded}> Tj ET",
                    fixed(area.x, 4),
                    fixed(y, 4),
                );
                return Ok(None);
            }
            Anchor::SignatureField(placeholder) => placeholder,
        };
        let encoded = unicode_string(name);
        let rect = pdf_rect(page.height, area);
        let mut form = format!(
            "/Type /XObject /Subtype /Form /BBox [0 0 {} {}]",
            fixed(area.width, 4),
            fixed(area.height, 4)
        );
        let mut content = String::new();
        if !placeholder.is_empty() {
            let font = *self.form_font.get_or_insert_with(|| self.pdf.reserve());
            let text = self.field_text(placeholder)?;
            let _resources: FmtResult =
                write!(form, " /Resources << /Font << /F0 {font} 0 R >> >>");
            let baseline = fixed((area.height - 8.0_f64).max(0.0_f64) / 2.0_f64, 4);
            let _written: FmtResult = write!(
                content,
                "BT /F0 10 Tf 0.45 g 4 {baseline} Td <{text}> Tj ET"
            );
        }
        let appearance = self.pdf.stream(&form, content.as_bytes());
        let annotation = self.pdf.add(format!(
            "<< /Type /Annot /Subtype /Widget /FT /Sig /F 4 /T {encoded} /P {} 0 R /Rect {rect} /AP << /N {appearance} 0 R >> >>",
            page.reference
        ));
        if self.fields.insert(String::from(name), annotation).is_some() {
            return Err(Failure::request("Signature field names must be unique"));
        }
        Ok(Some(annotation))
    }

    fn cid(&mut self, font: usize, text: &str, glyph: u16) -> Outcome<u16> {
        let set = self
            .glyphs
            .get_mut(font)
            .ok_or_else(|| Failure::request("Unknown glyph set"))?;
        set.cid(text, glyph)
            .ok_or_else(|| Failure::limit("Too many unique glyphs"))
    }

    fn close_group(out: &mut String, hex: &mut bool, state: &mut Group) {
        if state.style.take().is_some() {
            close_glyphs(out, hex);
            out.push_str("] TJ ET\n");
            if state.wrapped {
                out.push_str("EMC\n");
                state.wrapped = false;
            }
        }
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

    #[cfg(not(feature = "art"))]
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

    #[cfg(feature = "art")]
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
            "{} {} {} {} re W n",
            fixed(area.x, 4),
            fixed(lower, 4),
            fixed(area.width, 4),
            fixed(area.height, 4),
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
                let _written: FmtResult = write!(at, "|{}", fixed(value, 2));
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
            let _fill: FmtResult = writeln!(
                out,
                "{} {} {} rg",
                fixed(red, 4),
                fixed(green, 4),
                fixed(blue, 4),
            );
        }
        let _image: FmtResult = writeln!(
            out,
            "{} 0 0 {} {} {} cm /D{reference} Do",
            fixed(wide, 4),
            fixed(tall, 4),
            fixed(area.x, 4),
            fixed(base, 4),
        );
        Ok(())
    }

    fn emit(
        &mut self,
        out: &mut String,
        hex: &mut bool,
        page: PageContext,
        line: &Line,
        letter: &Letter,
        cursor: Pen,
    ) -> Outcome<f64> {
        let Pen { bonus, origin: x } = cursor;
        let style = letter.style;
        let em = 1_000.0_f64 / style.size;
        let natural_glyph = letter.advance - style.tracking;
        let (natural, intended) = match letter.symbol {
            Symbol::Character(_) | Symbol::Cluster(..) | Symbol::Hyphen(_) => {
                let mut buffer = [0_u8; 16];
                let text = symbol_text(letter.symbol, &mut buffer);
                push_glyph(out, hex, self.cid(style.face, text, letter.glyph)?);
                let space = if letter.symbol == Symbol::Character(' ') {
                    line.stretch
                } else {
                    0.0_f64
                };
                (natural_glyph, letter.advance + space)
            }
            Symbol::Counter(_) | Symbol::Reference(..) => {
                let number = self.number(page, letter.symbol)?.unwrap_or_default();
                let face = self
                    .faces
                    .get(style.face)
                    .ok_or_else(|| Failure::request("Unknown page counter font"))?;
                let mut width = 0.0_f64;
                for character in number.chars() {
                    let gid = glyph(face, character)?;
                    width += face
                        .width(gid)
                        .ok_or_else(|| Failure::request("Missing page counter width"))?
                        / em;
                    let cid = self.cid(style.face, character.encode_utf8(&mut [0_u8; 4]), gid)?;
                    push_glyph(out, hex, cid);
                }
                (width, width + style.tracking)
            }
            Symbol::Leader(character, _) => {
                let total = letter.advance + bonus;
                let natural = self.leader(out, hex, letter, character, x, total)?;
                (natural, total)
            }
        };
        let difference = intended - natural;
        if difference.abs() > 0.000_1_f64 {
            close_glyphs(out, hex);
            self.adjustment(out, -difference * em);
        }
        Ok(x + intended + letter.kern)
    }

    fn field(&mut self, page: PageContext, area: Area, field: &Field<'_>) -> Outcome<u32> {
        if cfg!(not(feature = "typography")) {
            return Err(Failure::request(
                "Form fields are not part of this engine build",
            ));
        }
        let annotation = match field.kind {
            FieldKind::Checkbox => {
                catalog::checkbox(&mut self.pdf, (page.reference, page.height), area, field)
            }
            FieldKind::Text => {
                let font = *self.form_font.get_or_insert_with(|| self.pdf.reserve());
                self.prefill(0)?;
                let lines = field
                    .value
                    .split('\n')
                    .map(|text| self.field_text(text))
                    .collect::<Outcome<Vec<_>>>()?;
                catalog::text_field(
                    &mut self.pdf,
                    (page.reference, page.height),
                    area,
                    field,
                    font,
                    &lines,
                )
            }
        };
        if self
            .fields
            .insert(String::from(field.name), annotation)
            .is_some()
        {
            return Err(Failure::request("Field names must be unique"));
        }
        Ok(annotation)
    }

    fn field_text(&mut self, text: &str) -> Outcome<String> {
        let face = self
            .faces
            .first()
            .ok_or_else(|| Failure::request("Missing field font"))?;
        let mut encoded = String::new();
        for character in text.chars().filter(|character| !character.is_control()) {
            let cid = self.cid(
                0,
                character.encode_utf8(&mut [0_u8; 4]),
                glyph(face, character)?,
            )?;
            let _written: FmtResult = write!(encoded, "{cid:04X}");
        }
        Ok(encoded)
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
        let descriptor = self.pdf.add(format!(
            "<< /Type /FontDescriptor /FontName /{base} /Flags 32 /FontBBox [{} {} {} {}] /ItalicAngle 0 /Ascent {} /Descent {} /CapHeight 700 /StemV 80 /{file} {program} 0 R >>",
            fixed(left, 3),
            fixed(bottom, 3),
            fixed(right, 3),
            fixed(top, 3),
            fixed(top, 3),
            fixed(bottom, 3),
        ));
        let mut widths = String::new();
        for width in subset.widths {
            let _written: FmtResult = write!(widths, "{} ", fixed(width, 5));
        }
        let descendant = self.pdf.add(format!("<< /Type /Font /Subtype /{subtype} /BaseFont /{base} /CIDSystemInfo << /Registry (Adobe) /Ordering (Identity) /Supplement 0 >> /FontDescriptor {descriptor} 0 R /W [1 [{widths}]] {gid_map} >>"));
        let body = format!(
            "<< /Type /Font /Subtype /Type0 /BaseFont /{base} /Encoding /Identity-H /DescendantFonts [{descendant} 0 R] /ToUnicode {cmap} 0 R >>"
        );
        if index == 0
            && let Some(number) = self.form_font
        {
            self.pdf.set(number, body);
            return Ok(number);
        }
        Ok(self.pdf.add(body))
    }

    fn inline_links(
        &mut self,
        page: PageContext,
        area: Area,
        line: &Line,
        annotations: &mut Vec<u32>,
    ) -> Outcome<()> {
        let pen = self.pen(page, area.x, line)?;
        let mut x = pen.origin;
        let mut spans: Vec<(u32, f64, f64)> = Vec::new();
        for letter in &line.letters {
            let at = x;
            x = pen_after(self, page, line, letter, x, pen.bonus)?;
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
            annotations.push(self.link(page.height, rect, uri)?);
        }
        Ok(())
    }

    #[cfg(feature = "art")]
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
            Paint::Anchor(..)
            | Paint::Dither(_)
            | Paint::Field(_)
            | Paint::Group(..)
            | Paint::Link(_)
            | Paint::Mark(_) => {}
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
            let opacity = format!("{}", fixed(visible * 1_000.0_f64, 0))
                .parse::<u16>()
                .unwrap_or_default();
            if let Entry::Vacant(entry) = self.opacities.entry(opacity) {
                let alpha = fixed(f64::from(opacity) / 1_000.0_f64, 3);
                let object = self
                    .pdf
                    .add(format!("<< /Type /ExtGState /ca {alpha} /CA {alpha} >>"));
                let _: &mut u32 = entry.insert(object);
            }
            let _written: FmtResult = writeln!(out, "/GS{opacity} gs");
        }
        #[cfg(feature = "art")]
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
                            "{} {} {} {} re",
                            fixed(area.x, 4),
                            fixed(lower, 4),
                            fixed(area.width, 4),
                            fixed(area.height, 4),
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
                annotations.push(self.link(page.height, area, uri)?);
            }
            Paint::Field(field) => annotations.push(self.field(page, area, field)?),
            Paint::Mark(_) => {}
            Paint::Anchor(name, kind) => {
                if let Some(annotation) = self.anchor(out, page, area, name, *kind)? {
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
        #[cfg(feature = "art")]
        if let (Some(probe), Some(clipped)) = (&mut self.probe, outer) {
            probe.restore(clipped);
        }
        out.push_str("Q\n");
        Ok(())
    }

    fn leader(
        &mut self,
        out: &mut String,
        hex: &mut bool,
        letter: &Letter,
        character: char,
        x: f64,
        total: f64,
    ) -> Outcome<f64> {
        if cfg!(not(feature = "typography")) {
            return Err(Failure::request(
                "Leaders are not part of this engine build",
            ));
        }
        let style = letter.style;
        let em = 1_000.0_f64 / style.size;
        let face = self
            .faces
            .get(style.face)
            .ok_or_else(|| Failure::request("Unknown font face"))?;
        let width = face
            .width(letter.glyph)
            .ok_or_else(|| Failure::request("Missing glyph width"))?
            / em;
        let pitch = (width + style.size * 0.25_f64).max(style.size * 0.4_f64);
        let margin = style.size * 0.3_f64;
        let mut dot = ((x + margin) / pitch).ceil() * pitch;
        let end = x + total - margin - width;
        let mut current = x;
        let mut count = 0_u32;
        let cid = self.cid(
            style.face,
            character.encode_utf8(&mut [0_u8; 4]),
            letter.glyph,
        )?;
        while dot <= end && count < 4_000 {
            let gap = dot - current;
            if gap.abs() > 0.000_1_f64 {
                close_glyphs(out, hex);
                self.adjustment(out, -gap * em);
            }
            push_glyph(out, hex, cid);
            current = dot + width;
            dot += pitch;
            count = count.saturating_add(1);
        }
        Ok(current - x)
    }

    #[cfg_attr(
        feature = "typography",
        expect(
            clippy::unnecessary_wraps,
            reason = "non-typography builds fail on internal destination links"
        )
    )]
    fn link(&mut self, height: f64, area: Area, uri: &str) -> Outcome<u32> {
        let rect = pdf_rect(height, area);
        #[cfg(not(feature = "typography"))]
        if uri.starts_with('#') {
            return Err(Failure::request("Unknown link target"));
        }
        #[cfg(feature = "typography")]
        if let Some(id) = uri.strip_prefix('#') {
            if let Some(&target) = self.destinations.get(id) {
                let destination = catalog::explicit(&self.pages, target);
                return Ok(self.pdf.add(format!(
                    "<< /Type /Annot /Subtype /Link /F 4 /Rect {rect} /Border [0 0 0] /Dest {destination} >>"
                )));
            }
            let annotation = self.pdf.reserve();
            self.pending_links
                .push((annotation, rect, String::from(id)));
            return Ok(annotation);
        }
        let encoded = literal_bytes(uri);
        #[cfg(not(feature = "typography"))]
        let annotation = format!(
            "<< /Type /Annot /Subtype /Link /Rect {rect} /Border [0 0 0] /A << /S /URI /URI {encoded} >> >>"
        );
        #[cfg(feature = "typography")]
        let annotation = format!(
            "<< /Type /Annot /Subtype /Link /F 4 /Rect {rect} /Border [0 0 0] /A << /S /URI /URI {encoded} >> >>"
        );
        Ok(self.pdf.add(annotation))
    }

    fn number(&self, page: PageContext, symbol: Symbol) -> Outcome<Option<String>> {
        match symbol {
            Symbol::Counter(3) => Ok(Some(page.number.to_string())),
            Symbol::Counter(_) => Ok(Some(page.total.to_string())),
            Symbol::Reference(reference, _) => {
                let id = usize::try_from(reference)
                    .ok()
                    .and_then(|position| position.checked_sub(1))
                    .and_then(|position| self.references.get(position))
                    .ok_or_else(|| Failure::request("Unknown page reference"))?;
                let target = self
                    .destinations
                    .get(id)
                    .ok_or_else(|| Failure::request("Unknown page reference"))?;
                Ok(Some(target.page.saturating_add(1).to_string()))
            }
            Symbol::Character(_) | Symbol::Cluster(..) | Symbol::Hyphen(_) | Symbol::Leader(..) => {
                Ok(None)
            }
        }
    }

    fn open_group(&self, out: &mut String, style: TextStyle, x: f64, y: f64, state: &mut Group) {
        if style.language != 0
            && style.language != self.language
            && let Some(tag) = language_tag(style.language)
        {
            let _written: FmtResult = writeln!(out, "/Span << /Lang ({tag}) >> BDC");
            state.wrapped = true;
        }
        let [red, green, blue] = rgb(style.color);
        let _written: FmtResult = write!(
            out,
            "BT /F{} {} Tf {} {} {} rg ",
            style.face,
            fixed(style.size, 4),
            fixed(red, 5),
            fixed(green, 5),
            fixed(blue, 5),
        );
        if cfg!(feature = "typography") && (style.rise - state.rise).abs() > 0.000_1_f64 {
            let _rise: FmtResult = write!(out, "{} Ts ", fixed(style.rise, 4));
            state.rise = style.rise;
        }
        let _matrix: FmtResult = writeln!(out, "1 0 0 1 {} {} Tm [", fixed(x, 4), fixed(y, 4));
        state.style = Some(style);
    }

    fn paint_rules(
        &self,
        out: &mut String,
        page: PageContext,
        baseline: f64,
        origin: f64,
        line: &Line,
    ) -> Outcome<()> {
        let pen = self.pen(page, origin, line)?;
        let mut x = pen.origin;
        let mut span: Option<(f64, TextStyle)> = None;
        for letter in &line.letters {
            let at = x;
            x = pen_after(self, page, line, letter, x, pen.bonus)?;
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

    fn pen(&self, page: PageContext, origin: f64, line: &Line) -> Outcome<Pen> {
        let mut reduction = 0.0_f64;
        let mut leader = false;
        for letter in &line.letters {
            if cfg!(feature = "typography") && matches!(letter.symbol, Symbol::Leader(..)) {
                leader = true;
            }
            if let Some(text) = self.number(page, letter.symbol)? {
                reduction += letter.advance - self.counter_width(letter.style, &text)?;
            }
        }
        Ok(if leader {
            Pen {
                bonus: reduction,
                origin,
            }
        } else {
            Pen {
                bonus: 0.0_f64,
                origin: line_origin(origin, line, reduction),
            }
        })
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

    fn prefill(&mut self, index: usize) -> Outcome<()> {
        if !self.fitted_faces.insert(index) {
            return Ok(());
        }
        let face = self
            .faces
            .get(index)
            .ok_or_else(|| Failure::request("Unknown font face"))?;
        for character in (' '..='~').chain(
            "\u{00c0}\u{00c1}\u{00c2}\u{00c3}\u{00c7}\u{00c9}\u{00ca}\u{00cd}\u{00d3}\u{00d4}\u{00d5}\u{00da}\u{00dc}\u{00e0}\u{00e1}\u{00e2}\u{00e3}\u{00e7}\u{00e9}\u{00ea}\u{00ed}\u{00f3}\u{00f4}\u{00f5}\u{00fa}\u{00fc}\u{00b7}\u{2026}".chars(),
        ) {
            if let Some(gid) = face.glyph(character) {
                let _cid = self.cid(index, character.encode_utf8(&mut [0_u8; 4]), gid)?;
            }
        }
        Ok(())
    }

    fn rubric(&mut self, page: PageContext, area: Area, name: &str) -> Outcome<Option<u32>> {
        if cfg!(not(feature = "typography")) {
            return Err(Failure::request(
                "Form fields are not part of this engine build",
            ));
        }
        if self.signing {
            return Ok(None);
        }
        let size = [area.width.to_bits(), area.height.to_bits()];
        let slot = match self.slot {
            Some((known, slot)) if known == size => slot,
            _ => {
                let mut content = String::from("0.74 G 0.5 w [1.6 1.6] 0 d\n");
                rounded(
                    &mut content,
                    0.25,
                    0.25,
                    area.width - 0.5,
                    area.height - 0.5,
                    3.0,
                );
                content.push_str("S\n");
                let slot = self.pdf.stream(
                    &format!(
                        "/Type /XObject /Subtype /Form /BBox [0 0 {} {}]",
                        fixed(area.width, 4),
                        fixed(area.height, 4),
                    ),
                    content.as_bytes(),
                );
                self.slot = Some((size, slot));
                slot
            }
        };
        let field = match self.fields.get(name) {
            Some(&field) if self.rubrics.iter().any(|&(owner, _)| owner == field) => field,
            Some(_) => return Err(Failure::request("Field names must be unique")),
            None => {
                let field = self.pdf.reserve();
                let _new: Option<u32> = self.fields.insert(String::from(name), field);
                field
            }
        };
        let ordinal = self
            .rubrics
            .iter()
            .filter(|&&(owner, _)| owner == field)
            .count()
            .saturating_add(1);
        let widget = self.pdf.add(format!(
            "<< /Type /Annot /Subtype /Widget /T ({ordinal}) /F 4 /Parent {field} 0 R /P {} 0 R /Rect {} /AP << /N {slot} 0 R >> >>",
            page.reference,
            pdf_rect(page.height, area).replace(".0000", "")
        ));
        self.rubrics.push((field, widget));
        Ok(Some(widget))
    }

    #[cfg(feature = "art")]
    fn settle(&mut self) -> Outcome<()> {
        self.probe.take().map_or(Ok(()), |probe| probe.verdict())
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
                self.prefill(letter.style.face)?;
            }
        }
        let y = page.height - area.y - line.baseline();
        let pen = self.pen(page, area.x, line)?;
        let mut x = pen.origin;
        let mut hex = false;
        let mut state = Group::default();
        for letter in &line.letters {
            if state.style != Some(letter.style) {
                Self::close_group(out, &mut hex, &mut state);
                self.open_group(out, letter.style, x, y, &mut state);
            }
            if letter.kern.abs() > 0.000_1_f64 {
                close_glyphs(out, &mut hex);
                self.adjustment(out, -letter.kern * 1_000.0_f64 / letter.style.size);
            }
            x = self.emit(
                out,
                &mut hex,
                page,
                line,
                letter,
                Pen {
                    bonus: pen.bonus,
                    origin: x,
                },
            )?;
        }
        Self::close_group(out, &mut hex, &mut state);
        if line.decorated {
            self.paint_rules(out, page, y, area.x, line)?;
        }
        Ok(())
    }

    #[cfg(feature = "art")]
    fn watch(&mut self, page: &Page<'_>) {
        self.probe = page.guard.map(|guard| Probe::new(guard, page.size));
    }
}

const fn language_tag(language: u8) -> Option<&'static str> {
    match language {
        LANGUAGE_PORTUGUESE => Some("pt-BR"),
        LANGUAGE_ENGLISH => Some("en-US"),
        _ => None,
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
        | Paint::Field(_)
        | Paint::Link(_)
        | Paint::Mark(_)
        | Paint::Photo(_)
        | Paint::Shape(..)
        | Paint::Text(_) => {}
    }
}

fn pen_after(
    writer: &Writer<'_>,
    page: PageContext,
    line: &Line,
    letter: &Letter,
    x: f64,
    bonus: f64,
) -> Outcome<f64> {
    let advance = match letter.symbol {
        Symbol::Character(' ') => letter.advance + line.stretch,
        Symbol::Counter(_) | Symbol::Reference(..) => {
            let text = writer.number(page, letter.symbol)?.unwrap_or_default();
            writer.counter_width(letter.style, &text)?
        }
        Symbol::Leader(..) => letter.advance + bonus,
        Symbol::Character(_) | Symbol::Cluster(..) | Symbol::Hyphen(_) => letter.advance,
    };
    Ok(x + advance + letter.kern)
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

fn symbol_text(symbol: Symbol, buffer: &mut [u8; 16]) -> &str {
    let mut used = 0_usize;
    let mut put = |character: char| {
        if let Some(slot) = buffer.get_mut(used..) {
            used = used.saturating_add(character.encode_utf8(slot).len());
        }
    };
    match symbol {
        Symbol::Character(character) | Symbol::Leader(character, _) => put(character),
        Symbol::Cluster(characters, length, _) => {
            characters
                .iter()
                .take(usize::from(length))
                .for_each(|&character| put(character));
        }
        Symbol::Hyphen(_) => return HYPHEN_TEXT,
        Symbol::Counter(_) | Symbol::Reference(..) => {}
    }
    buffer
        .get(..used)
        .and_then(|bytes| str::from_utf8(bytes).ok())
        .unwrap_or_default()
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
        "{} {} {} rg\n{} {} {} {} re\nf",
        fixed(red, 5),
        fixed(green, 5),
        fixed(blue, 5),
        fixed(from, 4),
        fixed(top - thickness, 4),
        fixed(width, 4),
        fixed(thickness, 4),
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
    let _written: FmtResult = writeln!(
        out,
        "{} {} {} {} {} {} cm",
        fixed(a, 4),
        fixed(b, 4),
        fixed(c, 4),
        fixed(d, 4),
        fixed(e, 4),
        fixed(f, 4),
    );
    Some([a, b, c, d, e, f])
}

fn rgb(color: u32) -> [f64; 3] {
    let [_, red, green, blue] = color.to_be_bytes();
    [red, green, blue].map(|value| f64::from(value) / 255.0_f64)
}

pub(crate) fn unicode_string(text: &str) -> String {
    let mut output = String::from("<FEFF");
    for unit in text.encode_utf16() {
        let _written: FmtResult = write!(output, "{unit:04X}");
    }
    output.push('>');
    output
}

pub(crate) fn literal_bytes(text: &str) -> String {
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
        let _written: FmtResult = writeln!(
            out,
            "{} {} {} rg",
            fixed(red, 5),
            fixed(green, 5),
            fixed(blue, 5),
        );
    }
    let stroke = fill.stroke != NO_COLOR && fill.thickness > 0.0_f64;
    if stroke {
        let [red, green, blue] = rgb(fill.stroke);
        let _written: FmtResult = writeln!(
            out,
            "{} {} {} RG {} w",
            fixed(red, 5),
            fixed(green, 5),
            fixed(blue, 5),
            fixed(fill.thickness, 4),
        );
    }
    if path.is_empty() {
        let radius = fill.radius.min(width * 0.5).min(box_height * 0.5).max(0.0);
        if radius <= 0.0_f64 {
            let _written: FmtResult = writeln!(
                out,
                "{} {} {} {} re",
                fixed(x, 4),
                fixed(lower, 4),
                fixed(width, 4),
                fixed(box_height, 4),
            );
        } else {
            rounded(out, x, lower, width, box_height, radius);
        }
    } else {
        for command in path {
            match *command {
                PathCommand::Move([px, py]) => {
                    let _written: FmtResult =
                        writeln!(out, "{} {} m", fixed(x + px, 4), fixed(upper - py, 4));
                }
                PathCommand::Line([px, py]) => {
                    let _written: FmtResult =
                        writeln!(out, "{} {} l", fixed(x + px, 4), fixed(upper - py, 4));
                }
                PathCommand::Curve([ax, ay, bx, by, cx, cy]) => {
                    let _written: FmtResult = writeln!(
                        out,
                        "{} {} {} {} {} {} c",
                        fixed(x + ax, 4),
                        fixed(upper - ay, 4),
                        fixed(x + bx, 4),
                        fixed(upper - by, 4),
                        fixed(x + cx, 4),
                        fixed(upper - cy, 4),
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
    let _move: FmtResult = writeln!(
        out,
        "{} {} m {} {} l",
        fixed(left, 4),
        fixed(y, 4),
        fixed(right, 4),
        fixed(y, 4),
    );
    let _lower_right: FmtResult = writeln!(
        out,
        "{} {} {} {} {} {} c",
        fixed(right + slope, 4),
        fixed(y, 4),
        fixed(mx, 4),
        fixed(lower - slope, 4),
        fixed(mx, 4),
        fixed(lower, 4),
    );
    let _upper_right: FmtResult = writeln!(
        out,
        "{} {} l {} {} {} {} {} {} c",
        fixed(mx, 4),
        fixed(upper, 4),
        fixed(mx, 4),
        fixed(upper + slope, 4),
        fixed(right + slope, 4),
        fixed(my, 4),
        fixed(right, 4),
        fixed(my, 4),
    );
    let _upper_left: FmtResult = writeln!(
        out,
        "{} {} l {} {} {} {} {} {} c",
        fixed(left, 4),
        fixed(my, 4),
        fixed(left - slope, 4),
        fixed(my, 4),
        fixed(x, 4),
        fixed(upper + slope, 4),
        fixed(x, 4),
        fixed(upper, 4),
    );
    let _lower_left: FmtResult = writeln!(
        out,
        "{} {} l {} {} {} {} {} {} c h",
        fixed(x, 4),
        fixed(lower, 4),
        fixed(x, 4),
        fixed(lower - slope, 4),
        fixed(left - slope, 4),
        fixed(y, 4),
        fixed(left, 4),
        fixed(y, 4),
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
        "{} {} {} {} re W n {} 0 0 {} {} {} cm /Im{index} Do",
        fixed(x, 4),
        fixed(lower, 4),
        fixed(width, 4),
        fixed(box_height, 4),
        fixed(sw, 4),
        fixed(sh, 4),
        fixed(tx, 4),
        fixed(ty, 4),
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
        "{} {} {} {} re W n {} 0 0 {} {} {} cm /Ph{reference} Do",
        fixed(x, 4),
        fixed(lower, 4),
        fixed(width, 4),
        fixed(box_height, 4),
        fixed(shown_width, 4),
        fixed(shown_height, 4),
        fixed(tx, 4),
        fixed(ty, 4),
    );
}

pub(crate) fn pdf_rect(height: f64, area: Area) -> String {
    format!(
        "[{} {} {} {}]",
        fixed(area.x, 4),
        fixed(height - area.y - area.height, 4),
        fixed(area.x + area.width, 4),
        fixed(height - area.y, 4),
    )
}

#[cfg(all(test, any(feature = "art", feature = "typography")))]
pub(crate) fn write<'data>(
    pages: Vec<Page<'data>>,
    faces: &'data [Face<'data>],
    images: &'data [Image<'data>],
    photos: Painter<'data>,
    document: &'data Document<'data>,
) -> Outcome<Vec<u8>> {
    let mut emitter = Emitter::new(faces, images, photos, document);
    for page in pages {
        emitter.push(page)?;
    }
    emitter.finish(document)
}

fn catalog_dictionary(
    writer: &Writer<'_>,
    parent: u32,
    outline: Option<u32>,
    names: &str,
    associated: &[u32],
    #[cfg(feature = "typography")] archive: &str,
    document: &Document<'_>,
) -> String {
    let mut body =
        format!("<< /Type /Catalog /Pages {parent} 0 R /AcroForm << /SigFlags 3 /Fields [");
    body.push_str(&references(
        &writer.fields.values().copied().collect::<Vec<_>>(),
    ));
    body.push(']');
    if cfg!(feature = "typography")
        && let Some(font) = writer.form_font
    {
        let _written: FmtResult = write!(
            body,
            " /DR << /Font << /F0 {font} 0 R >> >> /DA (/F0 0 Tf 0 g)"
        );
    }
    body.push_str(" >>");
    let language = document.extension.language;
    if !language.is_empty() {
        let _written: FmtResult = write!(body, " /Lang ({language})");
    }
    let [title, _, _] = document.metadata;
    if !title.is_empty() {
        body.push_str(" /ViewerPreferences << /DisplayDocTitle true >>");
    }
    if !cfg!(feature = "typography") {
        body.push_str(" >>");
        return body;
    }
    if let Some(tree) = outline {
        let _written: FmtResult = write!(body, " /Outlines {tree} 0 R /PageMode /UseOutlines");
    }
    if !names.is_empty() {
        let _written: FmtResult = write!(body, " /Names << {names}>>");
    }
    if !associated.is_empty() {
        let _written: FmtResult = write!(body, " /AF [{}]", references(associated));
    }
    #[cfg(feature = "typography")]
    body.push_str(archive);
    body.push_str(" >>");
    body
}

fn information(document: &Document<'_>) -> String {
    let [title, author, created] = document.metadata;
    let mut info = format!(
        "<< /Title {} /Author {}",
        unicode_string(title),
        unicode_string(author)
    );
    for (key, value) in [
        ("Subject", document.extension.subject),
        ("Keywords", document.extension.keywords),
    ] {
        if !value.is_empty() {
            let _written: FmtResult = write!(info, " /{key} {}", unicode_string(value));
        }
    }
    if !created.is_empty() {
        let _written: FmtResult = write!(info, " /CreationDate {}", literal_bytes(created));
    }
    info.push_str(" /Creator (SignatureKit) /Producer (SignatureKit) >>");
    info
}

fn needs_defer(
    items: &[Item<'_>],
    #[cfg(feature = "typography")] references: &[&str],
    #[cfg(feature = "typography")] destinations: &BTreeMap<&str, Destination>,
) -> bool {
    items.iter().any(|item| match &item.paint {
        Paint::Text(line) => line.letters.iter().any(|letter| match letter.symbol {
            Symbol::Counter(kind) => kind != 3,
            #[cfg(feature = "typography")]
            Symbol::Reference(reference, _) => usize::try_from(reference)
                .ok()
                .and_then(|position| position.checked_sub(1))
                .and_then(|position| references.get(position))
                .is_none_or(|id| !destinations.contains_key(id)),
            #[cfg(not(feature = "typography"))]
            Symbol::Reference(_, gate) => match gate.0 {},
            Symbol::Character(_) | Symbol::Cluster(..) | Symbol::Hyphen(_) | Symbol::Leader(..) => {
                false
            }
        }),
        Paint::Group(_, children) | Paint::Clip(_, _, children) => needs_defer(
            children,
            #[cfg(feature = "typography")]
            references,
            #[cfg(feature = "typography")]
            destinations,
        ),
        Paint::Anchor(..)
        | Paint::Dither(_)
        | Paint::Drawing(_)
        | Paint::Field(_)
        | Paint::Image(..)
        | Paint::Link(_)
        | Paint::Mark(_)
        | Paint::Photo(_)
        | Paint::Shape(..) => false,
    })
}

#[inline(never)]
#[expect(
    clippy::too_many_arguments,
    reason = "streaming page emission borrows writer state and scratch buffers explicitly"
)]
fn write_page(
    writer: &mut Writer<'_>,
    contents: &mut String,
    index: usize,
    reference: u32,
    total: usize,
    page: &Page<'_>,
    parent: u32,
    resources: u32,
    used_images: &mut BTreeSet<u32>,
) -> Outcome<()> {
    let [width, height] = page.size;
    let ctx = PageContext {
        height,
        number: index.saturating_add(1),
        reference,
        total,
    };
    contents.clear();
    let mut annotations = Vec::new();
    writer.signing = cfg!(feature = "typography") && page.items.iter().any(signs);
    #[cfg(feature = "art")]
    writer.watch(page);
    for item in &page.items {
        #[cfg(feature = "art")]
        if writer.probe.as_mut().is_some_and(Probe::spent) {
            writer.settle()?;
        }
        note_images(item, used_images);
        writer.item(contents, ctx, item, 0.0, 0.0, &mut annotations)?;
    }
    #[cfg(feature = "art")]
    writer.settle()?;
    let compressed = writer.compressor.compress(contents.as_bytes());
    let content = writer.pdf.stream("/Filter /FlateDecode", compressed);
    let annots = references(&annotations);
    writer.pdf.set(
        reference,
        format!(
            "<< /Type /Page /Parent {parent} 0 R /MediaBox [0 0 {} {}] /Resources {resources} 0 R /Contents {content} 0 R /Annots [{annots}] >>",
            fixed(width, 4),
            fixed(height, 4),
        ),
    );
    Ok(())
}

fn signs(item: &Item<'_>) -> bool {
    match &item.paint {
        Paint::Anchor(_, kind) => matches!(kind, Anchor::SignatureField(_)),
        Paint::Group(_, children) | Paint::Clip(_, _, children) => children.iter().any(signs),
        Paint::Dither(_)
        | Paint::Drawing(_)
        | Paint::Field(_)
        | Paint::Image(..)
        | Paint::Link(_)
        | Paint::Mark(_)
        | Paint::Photo(_)
        | Paint::Shape(..)
        | Paint::Text(_) => false,
    }
}

fn write_resources(
    writer: &mut Writer<'_>,
    faces: &[Face<'_>],
    images: &[Image<'_>],
    used_images: BTreeSet<u32>,
    resources: u32,
) -> Outcome<()> {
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
    #[cfg(feature = "art")]
    let artwork = mem::take(&mut writer.artwork);
    #[cfg(not(feature = "art"))]
    let artwork = "";
    writer.pdf.set(
        resources,
        format!("<< /Font << {fonts} >> /XObject << {xobjects}{artwork} >> /ExtGState << {opacities}{states} >>{patterns} >>"),
    );
    Ok(())
}

#[cfg(test)]
mod tests {
    #![allow(
        clippy::default_numeric_fallback,
        reason = "paint fixture coordinates stay next to the assertion they describe"
    )]

    #[cfg(feature = "art")]
    mod print_safe {
        #[cfg(feature = "typography")]
        use core::cell::Cell;
        use core::cell::RefCell;

        use signature_kit_pdf_core::failure::{FailureCode, Outcome};

        use super::style;
        use crate::dither::{Art, Dither, Source};
        use crate::hyphen::Hyphenator;
        use crate::layout::Layout;
        use crate::pdf::write;
        use crate::photo::Painter;
        use crate::spec::{Document, Extension, Kind, Node, Section, Style};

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
            let section = Section {
                background: Some(Node {
                    kind: Kind::Layer(vec![art]),
                    style: Style {
                        width: 0.0,
                        ..style()
                    },
                }),
                body: empty(),
                #[cfg(feature = "typography")]
                book: None,
                first: None,
                footer: empty(),
                guard,
                header: empty(),
                margins: [50.0; 4],
                size: [600.0, 800.0],
            };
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
            let pages = layout.section(&section)?;
            let blank = Document {
                extension: Extension::default(),
                fonts: Vec::new(),
                images: Vec::new(),
                links: Vec::new(),
                metadata: [""; 3],
                #[cfg(feature = "photo")]
                photo_nodes: Vec::new(),
                #[cfg(feature = "photo")]
                photos: Vec::new(),
                references: Vec::new(),
                sections: Vec::new(),
            };
            write(pages, &[], &[], Painter::default(), &blank)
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
    #[cfg(feature = "typography")]
    use core::cell::Cell;
    use core::cell::RefCell;

    use crate::photo::Painter;
    use core::slice;
    use std::collections::HashMap;

    use signature_kit_font::sfnt::Face;
    use signature_kit_font::subset::GlyphSet;
    use signature_kit_pdf_core::write::Composition;

    use super::{PageContext, Writer};
    #[cfg(feature = "typography")]
    use crate::catalog::Destination;
    use crate::draw::{IDENTITY, Resources};
    use crate::hyphen::Hyphenator;
    use crate::layout::{Area, Layout, NO_COLOR, Page};
    use crate::spec::{Anchor, Hyphens, Kind, Node, Run, Section, Style, TextStyle, Wrap};
    #[cfg(feature = "typography")]
    use crate::spec::{
        Attachment, Available, Conformance, Document, DropCap, Extension, FEATURE_LIGATURES, Field,
        FieldKind, Lines, Mark, PageBreak, Relationship,
    };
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
            #[cfg(feature = "typography")]
            drop_cap: DropCap::default(),
            fit: 0.8,
            flags: 3,
            gap: 0.0,
            grow: 0.0,
            #[cfg(feature = "typography")]
            hanging_punctuation: false,
            height: 0.0,
            hyphens: Hyphens::Manual,
            indent: 0.0,
            justify: 0,
            line_height: 1.2,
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
            width: 120.0,
            wrap: Wrap::Greedy,
        }
    }

    fn writer<'data>(faces: &'data [Face<'data>]) -> Writer<'data> {
        Writer {
            adjustments: HashMap::new(),
            #[cfg(feature = "art")]
            artwork: String::new(),
            compressor: super::ZlibCompressor::new(),
            destinations: BTreeMap::new(),
            #[cfg(feature = "art")]
            dithers: HashMap::new(),
            faces,
            fields: BTreeMap::new(),
            fitted_faces: BTreeSet::new(),
            form_font: None,
            glyphs: vec![GlyphSet::default()],
            images: &[],
            inherited: 1.0,
            language: 0,
            links: &[],
            matrix: IDENTITY,
            opacities: BTreeMap::new(),
            pages: vec![1, 2],
            pdf: Composition::default(),
            #[cfg(feature = "typography")]
            archival: false,
            #[cfg(feature = "typography")]
            pending_links: Vec::new(),
            photos: Painter::default(),
            #[cfg(feature = "art")]
            probe: None,
            references: &[],
            resources: Resources::default(),
            rubrics: Vec::new(),
            signing: false,
            slot: None,
            #[cfg(feature = "art")]
            surveys: Vec::new(),
        }
    }

    fn contents(face: &Face<'_>, page: &Page<'_>) -> String {
        let faces = slice::from_ref(face);
        paint_page(&mut writer(faces), page)
    }

    #[test]
    fn signature_fields_only_paint_the_placeholder_in_the_widget() {
        let faces = [face()];
        let mut writer = writer(&faces);
        let context = PageContext {
            height: 800.0,
            number: 1,
            reference: 1,
            total: 1,
        };
        let area = Area {
            width: 200.0,
            height: 48.0,
            ..Area::default()
        };
        let mut contents = String::new();
        for (name, placeholder) in [("signature-proposta", ""), ("approval", "Assine aqui")] {
            assert!(
                writer
                    .anchor(
                        &mut contents,
                        context,
                        area,
                        name,
                        Anchor::SignatureField(placeholder)
                    )
                    .unwrap()
                    .is_some()
            );
            assert_eq!(contents, "");
            assert_eq!(writer.glyphs[0].is_empty(), placeholder.is_empty());
        }
        assert!(
            writer
                .anchor(&mut contents, context, area, "findable", Anchor::Text)
                .unwrap()
                .is_none()
        );
        assert!(contents.contains("3 Tr"));
    }

    #[test]
    fn rubric_widgets_share_one_field_and_skip_signature_pages() {
        let mut writer = writer(&[]);
        let context = PageContext {
            height: 800.0,
            number: 1,
            reference: 1,
            total: 2,
        };
        let area = Area {
            height: 22.0,
            width: 46.0,
            x: 400.0,
            y: 700.0,
        };
        let first = writer.rubric(context, area, "rubric-a");
        if cfg!(not(feature = "typography")) {
            assert!(first.is_err());
            return;
        }
        assert!(first.expect("first widget").is_some());
        assert!(
            writer
                .rubric(context, area, "rubric-a")
                .expect("second widget")
                .is_some()
        );
        assert!(
            writer
                .rubric(context, area, "rubric-b")
                .expect("other field")
                .is_some()
        );
        let [(one, _), (two, _), (three, _)] = writer.rubrics[..] else {
            panic!("three rubric widgets");
        };
        assert_eq!(one, two);
        assert_ne!(one, three);
        writer.signing = true;
        assert!(
            writer
                .rubric(context, area, "rubric-a")
                .expect("signature page")
                .is_none()
        );
        assert_eq!(writer.rubrics.len(), 3);
    }

    fn paint_page(writer: &mut Writer<'_>, page: &Page<'_>) -> String {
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

    fn page_section(body: Node<'_>) -> Section<'_> {
        Section {
            background: None,
            body,
            #[cfg(feature = "typography")]
            book: None,
            first: None,
            footer: Node {
                kind: Kind::View(Vec::new()),
                style: style(),
            },
            #[cfg(feature = "art")]
            guard: None,
            header: Node {
                kind: Kind::View(Vec::new()),
                style: style(),
            },
            margins: [8.0; 4],
            size: [200.0, 240.0],
        }
    }

    fn with_pages<F, R>(face: &Face<'_>, section: &Section<'_>, then: F) -> R
    where
        F: FnOnce(&[Page<'_>]) -> R,
    {
        let metrics = [FontMetrics::new(face)];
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
        then(&layout.section(section).expect("layout"))
    }

    #[cfg(feature = "typography")]
    fn run(text: &'static str, kind: u8, reference: u32) -> Run<'static> {
        Run {
            kind,
            reference,
            style: TextStyle {
                size: 11.0,
                ..TextStyle::default()
            },
            text,
        }
    }

    #[cfg(feature = "typography")]
    fn node(kind: Kind<'static>) -> Node<'static> {
        Node {
            kind,
            style: style(),
        }
    }

    fn paint(face: &Face<'_>, body: Node<'_>) -> String {
        let section = page_section(body);
        with_pages(face, &section, |pages| contents(face, &pages[0]))
    }

    fn text(value: &'static str, color: u32) -> Node<'static> {
        Node {
            kind: Kind::Text(vec![Run {
                kind: 0,
                reference: 0,
                style: TextStyle {
                    color,
                    face: 0,
                    link: 0,
                    size: 11.0,
                    tracking: 0.0,
                    ..TextStyle::default()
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
                    reference: 0,
                    style: TextStyle {
                        color: 0x0114_2127,
                        face: 0,
                        link: 0,
                        size: 11.0,
                        tracking: 0.0,
                        ..TextStyle::default()
                    },
                    text: "Protocolo ",
                },
                Run {
                    kind: 0,
                    reference: 0,
                    style: TextStyle {
                        color: 0x0254_666a,
                        face: 0,
                        link: 0,
                        size: 11.0,
                        tracking: 0.0,
                        ..TextStyle::default()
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
            #[cfg(feature = "typography")]
            book: None,
            first: None,
            footer: Node {
                kind: Kind::View(Vec::new()),
                style: style(),
            },
            #[cfg(feature = "art")]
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
            hyphenator: Hyphenator::new(),
            images: &[],
            lines: RefCell::default(),
            #[cfg(feature = "typography")]
            marks: Cell::new([""; 7]),
            notes: &[],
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

    #[cfg(feature = "typography")]
    #[test]
    fn leader_fills_toward_a_forward_page_reference_and_ligatures_keep_their_text() {
        let face = face();
        let faces = slice::from_ref(&face);
        let mut definition = run("Defini\u{e7}\u{e3}o", 0, 0);
        definition.style.features = FEATURE_LIGATURES;
        let section = page_section(node(Kind::View(vec![
            node(Kind::Text(vec![
                definition,
                run(".", 6, 0),
                run("intro", 5, 1),
            ])),
            node(Kind::Text(vec![run("fim", 0, 0)])),
        ])));
        let mut painter = writer(faces);
        let _previous: Option<Destination> = painter.destinations.insert(
            "intro",
            Destination {
                page: 1,
                x: 0.0,
                y: 100.0,
            },
        );
        painter.references = &["intro"];
        let output = with_pages(&face, &section, |pages| paint_page(&mut painter, &pages[0]));
        let dot = painter.cid(0, ".", face.glyph('.').unwrap()).unwrap();
        assert!(
            output.matches(&format!("{dot:04x}")).count() > 5,
            "{output}"
        );
        let two = painter.cid(0, "2", face.glyph('2').unwrap()).unwrap();
        assert!(output.contains(&format!("{two:04x}")), "{output}");
        let cmap = painter.glyphs[0].subset(&face, "SKAAAA+Test").unwrap().cmap;
        assert!(
            String::from_utf8(cmap).unwrap().contains("<00660069>"),
            "fi ligature keeps its text"
        );
    }

    #[cfg(feature = "typography")]
    #[test]
    fn foreign_language_runs_are_marked_and_raised_runs_use_text_rise() {
        let face = face();
        let faces = slice::from_ref(&face);
        let mut english = run("hello", 0, 0);
        english.style.language = 2;
        let mut raised = run("1", 0, 0);
        raised.style.rise = 4.0;
        raised.style.size = 7.0;
        let section = page_section(node(Kind::Text(vec![
            run("ol\u{e1} ", 0, 0),
            english,
            raised,
        ])));
        let mut painter = writer(faces);
        painter.language = 1;
        let output = with_pages(&face, &section, |pages| paint_page(&mut painter, &pages[0]));
        assert_eq!(
            output.matches("/Span << /Lang (en-US) >> BDC").count(),
            1,
            "{output}"
        );
        assert_eq!(output.matches("EMC").count(), 1, "{output}");
        assert!(output.contains("4.0000 Ts"), "{output}");
    }

    #[cfg(feature = "typography")]
    #[test]
    fn catalog_carries_outline_destinations_links_fields_attachments_and_language() {
        let face = face();
        let faces = slice::from_ref(&face);
        let mut field_style = style();
        field_style.height = 24.0;
        let document = Document {
            extension: Extension {
                attachments: vec![Attachment {
                    bytes: b"item;valor\n1;2\n",
                    description: "Planilha de pre\u{e7}os",
                    media_type: "text/csv",
                    modified: "D:20261207120000Z",
                    name: "planilha.csv",
                    relationship: Relationship::Supplement,
                }],
                keywords: "edital, contrato",
                language: "pt-BR",
                subject: "Contrato sint\u{e9}tico",
                ..Extension::default()
            },
            fonts: vec![0],
            images: Vec::new(),
            links: Vec::new(),
            metadata: ["Contrato", "Licitei", ""],
            #[cfg(feature = "photo")]
            photo_nodes: Vec::new(),
            #[cfg(feature = "photo")]
            photos: Vec::new(),
            references: vec!["dois"],
            sections: vec![page_section(Node {
                kind: Kind::View(vec![
                    node(Kind::Mark(Mark {
                        _available: Available(()),
                        id: "um",
                        level: 1,
                        title: "Cl\u{e1}usula 1",
                    })),
                    node(Kind::Mark(Mark {
                        _available: Available(()),
                        id: "um-a",
                        level: 2,
                        title: "Item 1.1",
                    })),
                    node(Kind::Link(
                        "#dois",
                        vec![node(Kind::Text(vec![run("ver", 0, 0)]))],
                    )),
                    Node {
                        kind: Kind::Field(Field {
                            _available: Available(()),
                            checked: false,
                            kind: FieldKind::Text,
                            lines: Lines::Single,
                            name: "cnpj",
                            size: 10.0,
                            value: "12.345.678/0001-90",
                        }),
                        style: field_style,
                    },
                    node(Kind::Field(Field {
                        _available: Available(()),
                        checked: true,
                        kind: FieldKind::Checkbox,
                        lines: Lines::Single,
                        name: "aceite",
                        size: 10.0,
                        value: "",
                    })),
                    node(Kind::Break(PageBreak::Any)),
                    node(Kind::Mark(Mark {
                        _available: Available(()),
                        id: "dois",
                        level: 1,
                        title: "Cl\u{e1}usula 2",
                    })),
                ]),
                style: Style {
                    flags: 1,
                    width: 0.0,
                    ..style()
                },
            })],
        };
        let metrics = [FontMetrics::new(&face)];
        let layout = Layout {
            fonts: &metrics,
            hyphenator: Hyphenator::new(),
            images: &[],
            lines: RefCell::default(),
            marks: Cell::new([""; 7]),
            notes: &[],
            photos: &[],
        };
        let pages: Vec<_> = document
            .sections
            .iter()
            .flat_map(|section| layout.section(section).expect("layout"))
            .collect();
        assert_eq!(pages.len(), 2);
        let bytes = super::write(pages, faces, &[], Painter::default(), &document).expect("write");
        let text = String::from_utf8_lossy(&bytes);
        for needle in [
            "/Type /Outlines",
            "/PageMode /UseOutlines",
            "/Dests << /Names [<646F6973>",
            "/Subtype /Link",
            "/Dest [",
            "/FT /Tx",
            "/FT /Btn",
            "/V /Yes /AS /Yes",
            "/DR << /Font << /F0",
            "/EmbeddedFiles << /Names [",
            "/Subtype /text#2Fcsv",
            "/Lang (pt-BR)",
            "/DisplayDocTitle true",
            "/Subject <FEFF",
            "/Keywords <FEFF",
            "/Count 3",
        ] {
            assert!(text.contains(needle), "missing {needle}");
        }
    }

    #[cfg(feature = "typography")]
    fn archival_document() -> Document<'static> {
        Document {
            extension: Extension {
                attachments: vec![Attachment {
                    bytes: b"<nfeProc/>",
                    description: "NF-e",
                    media_type: "application/xml",
                    modified: "",
                    name: "nfe.xml",
                    relationship: Relationship::Data,
                }],
                conformance: Conformance::PdfA3b,
                keywords: "danfe, nf-e",
                language: "pt-BR",
                notes: Vec::new(),
                subject: "Nota & fiscal",
            },
            fonts: vec![0],
            images: Vec::new(),
            links: Vec::new(),
            metadata: ["DANFE <1>", "Licitei", "D:20261213093015Z"],
            #[cfg(feature = "photo")]
            photo_nodes: Vec::new(),
            #[cfg(feature = "photo")]
            photos: Vec::new(),
            references: Vec::new(),
            sections: vec![page_section(node(Kind::View(vec![
                node(Kind::Text(vec![run("nota", 0, 0)])),
                Node {
                    kind: Kind::Anchor("assinatura", Anchor::SignatureField("")),
                    style: Style {
                        height: 40.0,
                        ..style()
                    },
                },
            ])))],
        }
    }

    #[cfg(feature = "typography")]
    #[test]
    fn rejects_invalid_archival_metadata() {
        let mut document = archival_document();
        for date in [
            "D:19000229000000Z",
            "D:20260230000000Z",
            "D:20260431000000Z",
            "D:20261301000000Z",
            "D:20260101240000Z",
            "D:20260101006000Z",
            "D:20260101000060Z",
        ] {
            document.extension.attachments[0].modified = date;
            assert!(document.validate_metadata().is_err());
        }
        document.extension.attachments[0].modified = "";
        for value in ["\0", "\u{b}", "\u{1f}", "\u{fffe}", "\u{ffff}"] {
            document.metadata[0] = value;
            assert!(document.validate_metadata().is_err());
        }
    }

    #[cfg(feature = "typography")]
    #[test]
    fn pdfa_3b_adds_output_intent_xmp_identifier_and_associated_files() {
        let face = face();
        let faces = slice::from_ref(&face);
        let document = archival_document();
        let metrics = [FontMetrics::new(&face)];
        let layout = Layout {
            fonts: &metrics,
            hyphenator: Hyphenator::new(),
            images: &[],
            lines: RefCell::default(),
            marks: Cell::new([""; 7]),
            notes: &[],
            photos: &[],
        };
        let pages: Vec<_> = document
            .sections
            .iter()
            .flat_map(|section| layout.section(section).expect("layout"))
            .collect();
        let bytes = super::write(pages, faces, &[], Painter::default(), &document).expect("write");
        let text = String::from_utf8_lossy(&bytes);
        assert!(text.starts_with("%PDF-1.7\n%"));
        for needle in [
            "/OutputIntents [",
            "/Type /OutputIntent /S /GTS_PDFA1 /OutputConditionIdentifier (sRGB IEC61966-2.1) /RegistryName (http://www.color.org) /Info (sRGB IEC61966-2.1) /DestOutputProfile ",
            "/Type /Metadata /Subtype /XML >>",
            "<pdfaid:part>3</pdfaid:part>",
            "<pdfaid:conformance>B</pdfaid:conformance>",
            "<rdf:li xml:lang=\"x-default\">DANFE &lt;1&gt;</rdf:li>",
            "<rdf:Seq><rdf:li>Licitei</rdf:li></rdf:Seq>",
            "<rdf:li xml:lang=\"x-default\">Nota &amp; fiscal</rdf:li>",
            "<pdf:Keywords>danfe, nf-e</pdf:Keywords>",
            "<pdf:Producer>SignatureKit</pdf:Producer>",
            "<xmp:CreatorTool>SignatureKit</xmp:CreatorTool>",
            "/ModDate <443A32303236313231333039333031355A>",
            "<xmp:CreateDate>2026-12-13T09:30:15Z</xmp:CreateDate>",
            "/AFRelationship /Data",
            "/AF [",
            "/FT /Sig /F 4",
            "/AP << /N ",
        ] {
            assert!(text.contains(needle), "missing {needle}");
        }
        let metadata = text
            .split("/Type /Metadata /Subtype /XML >>")
            .nth(1)
            .and_then(|tail| tail.split("endstream").next())
            .expect("metadata stream");
        assert!(metadata.contains("<?xpacket begin=\"\u{feff}\""));
        assert!(!text.contains("/Type /Metadata /Subtype /XML /Filter"));
        let trailer = text.rsplit("trailer").next().expect("trailer");
        let identifier = trailer
            .split("/ID [<")
            .nth(1)
            .and_then(|tail| tail.split('>').next())
            .expect("trailer identifier");
        assert_eq!(identifier.len(), 32);
        assert!(identifier.bytes().all(|byte| byte.is_ascii_hexdigit()));
        assert_eq!(trailer.matches(identifier).count(), 2, "{trailer}");
        assert_eq!(
            super::write(
                document
                    .sections
                    .iter()
                    .flat_map(|section| layout.section(section).expect("layout"))
                    .collect(),
                faces,
                &[],
                Painter::default(),
                &document
            )
            .expect("write"),
            bytes
        );
    }

    #[cfg(feature = "typography")]
    #[test]
    fn discretionary_hyphens_extract_as_soft_hyphens() {
        let face = face();
        let faces = slice::from_ref(&face);
        let mut body = run(
            "A administra\u{e7}\u{e3}o respons\u{e1}vel exige esclarecimentos sobre a excepcionalidade das obriga\u{e7}\u{f5}es contratuais.",
            0,
            0,
        );
        body.style.language = 1;
        let section = page_section(Node {
            kind: Kind::Text(vec![body]),
            style: Style {
                hyphens: Hyphens::Automatic,
                text_align: 3,
                ..style()
            },
        });
        let mut painter = writer(faces);
        let _output = with_pages(&face, &section, |pages| paint_page(&mut painter, &pages[0]));
        let cmap = painter.glyphs[0].subset(&face, "SKAAAA+Test").unwrap().cmap;
        assert!(String::from_utf8(cmap).unwrap().contains("<00AD>"));
    }
}
