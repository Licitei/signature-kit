use core::fmt::{self, Write as _};
use std::collections::HashMap;

use crate::document::{Document, Page};
use crate::failure::{Failure, FailureCode, Outcome};
use crate::font_tables::{Standard14Font, encode_win_ansi_char};
use crate::inspection::{Limits, visual_frame};
use crate::num::usize_to_f64;
use crate::object::{ObjRef, Object};
use crate::overlay::{FontWeight, SharedAssets};
use crate::revision::contains_signature;
use crate::syntax::{Grammar, Parser};
use crate::write::{
    Body, Changes, Packing, PageResources, StreamEncoding, existing_contents, insert_stream,
    push_bytes, push_matrix, push_number, rewrite, serialize,
};

const CMAP_BLOCK: usize = 100;
const DEFAULT_ASCENT: f64 = 0.945;
const DEFAULT_DESCENT: f64 = 0.224;
const MAX_FONT_NESTING: usize = 8;
const MAX_FONT_SIZE: f64 = 2_000.0;
const MAX_HORIZ_SCALE: f64 = 10_000.0;
const MIN_FONT_SIZE: f64 = 0.5;
const MIN_HORIZ_SCALE: f64 = 1.0;
const UNICODE_FONT: &str = "/Type /Font /Subtype /Type0 /BaseFont /SignatureKitOcr /Encoding /Identity-H \
    /DescendantFonts [<< /Type /Font /Subtype /CIDFontType2 /BaseFont /SignatureKitOcr \
    /CIDSystemInfo << /Registry (Adobe) /Ordering (Identity) /Supplement 0 >> /DW 1000 \
    /FontDescriptor << /Type /FontDescriptor /FontName /SignatureKitOcr /Flags 4 \
    /FontBBox [0 -224 1000 945] /ItalicAngle 0 /Ascent 945 /Descent -224 /CapHeight 945 \
    /StemV 80 >> >>]";

#[derive(Clone, Debug, PartialEq)]
#[expect(
    clippy::module_name_repetitions,
    reason = "OcrLayerWord distinguishes OCR layer inputs from other word types"
)]
pub struct OcrLayerWord {
    pub rect: [f64; 4],
    pub text: String,
}

#[derive(Clone, Debug, PartialEq)]
#[expect(
    clippy::module_name_repetitions,
    reason = "OcrLayerPage distinguishes OCR layer inputs from document pages"
)]
pub struct OcrLayerPage {
    pub page_index: u32,
    pub words: Vec<OcrLayerWord>,
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
#[expect(
    clippy::module_name_repetitions,
    reason = "OcrLayerOptions distinguishes OCR layer write options"
)]
pub struct OcrLayerOptions {
    pub invalidate_signatures: bool,
}

#[derive(Default)]
struct UnicodeFont {
    characters: Vec<char>,
    codes: HashMap<u32, u32>,
    reference: Option<ObjRef>,
}

struct EncodedWord {
    advance: f64,
    bytes: Vec<u8>,
    font: ObjRef,
}

impl UnicodeFont {
    fn encode(&mut self, text: &str) -> Outcome<Vec<u8>> {
        let mut encoded = Vec::with_capacity(text.len().saturating_mul(2));
        for character in text.chars() {
            let next = u32::try_from(self.characters.len().saturating_add(1)).unwrap_or(u32::MAX);
            let slot = *self.codes.entry(u32::from(character)).or_insert(next);
            if slot == next {
                self.characters.push(character);
            }
            let code = u16::try_from(slot)
                .map_err(|_err| Failure::limit("OCR text uses too many distinct characters"))?;
            encoded.extend_from_slice(&code.to_be_bytes());
        }
        Ok(encoded)
    }

    fn reference(&mut self, assets: &mut SharedAssets) -> Outcome<ObjRef> {
        if let Some(existing) = self.reference {
            return Ok(existing);
        }
        let reference = assets.reserve()?;
        self.reference = Some(reference);
        Ok(reference)
    }

    fn unicode_map(&self) -> String {
        let mut map = String::from(
            "/CIDInit /ProcSet findresource begin\n12 dict begin\nbegincmap\n/CIDSystemInfo << /Registry (Adobe) /Ordering (UCS) /Supplement 0 >> def\n/CMapName /Adobe-Identity-UCS def\n/CMapType 2 def\n1 begincodespacerange\n<0000> <FFFF>\nendcodespacerange\n",
        );
        let mut code = 0_u32;
        for block in self.characters.chunks(CMAP_BLOCK) {
            append(&mut map, format_args!("{} beginbfchar\n", block.len()));
            for character in block {
                code = code.saturating_add(1);
                append(&mut map, format_args!("<{code:04X}> <"));
                for unit in character.encode_utf16(&mut [0; 2]) {
                    append(&mut map, format_args!("{unit:04X}"));
                }
                map.push_str(">\n");
            }
            map.push_str("endbfchar\n");
        }
        map.push_str("endcmap\nCMapName currentdict /CMap defineresource pop\nend\nend\n");
        map
    }

    fn write(&self, assets: &mut SharedAssets, changes: &mut Changes) -> Outcome<()> {
        let Some(reference) = self.reference else {
            return Ok(());
        };
        let map = assets.reserve()?;
        insert_stream(
            changes,
            map,
            self.unicode_map().into_bytes(),
            StreamEncoding::Flate,
        );
        let syntax = format!("<< {UNICODE_FONT} /ToUnicode {} 0 R >>", map.number);
        let mut font = Parser::new(syntax.as_bytes(), 0, MAX_FONT_NESTING, Grammar::Object);
        changes.insert(
            reference.number,
            Body {
                data: None,
                generation: 0,
                object: font.parse_object()?,
            },
        );
        Ok(())
    }
}

fn append(out: &mut String, piece: fmt::Arguments<'_>) {
    let _written: fmt::Result = out.write_fmt(piece);
}

#[must_use = "the searchable PDF is the result of the operation"]
pub fn embed_ocr_text_layer(
    bytes: &[u8],
    pages: &[OcrLayerPage],
    options: &OcrLayerOptions,
    limits: &Limits,
) -> Outcome<Vec<u8>> {
    let document = Document::open(bytes, limits)?;
    if document.is_encrypted() {
        return Err(Failure::new(
            FailureCode::EncryptedPdf,
            "encrypted PDFs cannot be modified without a password",
        ));
    }
    if !options.invalidate_signatures && contains_signature(bytes)? {
        return Err(Failure::new(
            FailureCode::SignedPdf,
            "PDF contains signatures; pass invalidateSignatures to rewrite it",
        ));
    }
    let doc_pages = document.pages()?;
    if doc_pages.is_empty() {
        return Err(Failure::invalid("document has no pages"));
    }
    let mut words_by_page: HashMap<usize, Vec<&OcrLayerWord>> = HashMap::new();
    for entry in pages {
        let index = usize::try_from(entry.page_index).unwrap_or(usize::MAX);
        if index >= doc_pages.len() {
            return Err(Failure::request("OCR page index is out of range"));
        }
        for word in &entry.words {
            if !word.rect.iter().all(|coord| coord.is_finite()) {
                return Err(Failure::request(
                    "OCR word rectangle must contain finite coordinates",
                ));
            }
            if word.text.contains(is_unmappable) {
                return Err(Failure::request(
                    "OCR word contains a character PDF text cannot carry",
                ));
            }
            if !word.text.trim().is_empty() {
                words_by_page.entry(index).or_default().push(word);
            }
        }
    }
    if words_by_page.is_empty() {
        return Ok(bytes.to_vec());
    }
    let mut changes = Changes::default();
    let mut assets = SharedAssets::new(&document);
    let mut unicode = UnicodeFont::default();
    for (index, page) in doc_pages.iter().enumerate() {
        let Some(page_words) = words_by_page.get(&index) else {
            continue;
        };
        inject_page_layer(
            &document,
            page,
            page_words,
            &mut assets,
            &mut unicode,
            &mut changes,
        )?;
    }
    unicode.write(&mut assets, &mut changes)?;
    rewrite(&document, &changes, Packing::Classic)
}

fn inject_page_layer(
    document: &Document<'_>,
    page: &Page,
    words: &[&OcrLayerWord],
    assets: &mut SharedAssets,
    unicode: &mut UnicodeFont,
    changes: &mut Changes,
) -> Outcome<()> {
    let page_ref = page
        .obj_ref
        .ok_or_else(|| Failure::invalid("page is missing an object reference"))?;
    let mut resources = PageResources::load(document, page)?;
    let mut font_names: Vec<(ObjRef, Vec<u8>)> = Vec::new();
    let box_rect = page.info.visible_box();
    let rotate = page.info.rotate;
    let (_, _, frame_ctm) = visual_frame(box_rect, rotate);
    let mut ops = Vec::new();
    push_bytes(&mut ops, b"q\n");
    push_matrix(&mut ops, frame_ctm);
    for word in words {
        let encoded = encode_word(word.text.trim(), assets, unicode, changes)?;
        if !font_names.iter().any(|(font, _)| *font == encoded.font) {
            let added = resources.add_font(encoded.font, "SKOcrF");
            font_names.push((encoded.font, added));
        }
        let [vx0, vy0, vx1, vy1] = pdf_rect_to_visual(box_rect, rotate, word.rect);
        let box_w = vx1 - vx0;
        let box_h = vy1 - vy0;
        let font_size =
            (box_h / (DEFAULT_ASCENT + DEFAULT_DESCENT)).clamp(MIN_FONT_SIZE, MAX_FONT_SIZE);
        let baseline_y = vy0 + DEFAULT_DESCENT * font_size;
        let horiz_scale = (box_w * 100.0_f64 / (encoded.advance * font_size))
            .clamp(MIN_HORIZ_SCALE, MAX_HORIZ_SCALE);
        push_bytes(&mut ops, b"BT 3 Tr /");
        if let Some((_, name)) = font_names.iter().find(|(font, _)| *font == encoded.font) {
            push_bytes(&mut ops, name);
        }
        for (before, value) in [
            (b" ".as_slice(), font_size),
            (b" Tf ", horiz_scale),
            (b" Tz 1 0 0 1 ", vx0),
            (b" ", baseline_y),
        ] {
            push_bytes(&mut ops, before);
            push_number(&mut ops, value);
        }
        push_bytes(&mut ops, b" Tm ");
        serialize(&mut ops, &Object::String(encoded.bytes), &Object::Ref);
        push_bytes(&mut ops, b" Tj ET\n");
    }
    push_bytes(&mut ops, b"Q\n");
    let existing = existing_contents(document, &page.dict)?;
    let mut content_items = Vec::new();
    if !existing.is_empty() {
        let (open_ref, close_ref) = assets.q_wrapper(changes)?;
        content_items.push(Object::Ref(open_ref));
        content_items.extend(existing);
        content_items.push(Object::Ref(close_ref));
    }
    let layer_ref = assets.reserve()?;
    insert_stream(changes, layer_ref, ops, StreamEncoding::Flate);
    content_items.push(Object::Ref(layer_ref));
    let mut updated_page = page.dict.clone();
    updated_page.insert(b"Resources", Object::Dict(resources.finish()));
    updated_page.insert(b"Contents", Object::Array(content_items));
    changes.insert(
        page_ref.number,
        Body {
            data: None,
            generation: 0,
            object: Object::Dict(updated_page),
        },
    );
    Ok(())
}

fn is_unmappable(character: char) -> bool {
    character.is_control() || matches!(character, '\u{FEFF}' | '\u{FFFD}')
}

fn encode_word(
    text: &str,
    assets: &mut SharedAssets,
    unicode: &mut UnicodeFont,
    changes: &mut Changes,
) -> Outcome<EncodedWord> {
    let simple: Option<Vec<u8>> = text
        .chars()
        .map(|character| {
            encode_win_ansi_char(character)
                .filter(|_| !matches!(character, '\u{00A0}' | '\u{00AD}'))
        })
        .collect();
    if let Some(bytes) = simple {
        let widths = Standard14Font::Helvetica.widths();
        let advance = bytes
            .iter()
            .filter_map(|&code| widths.get(usize::from(code)))
            .map(|&width| f64::from(width) / 1_000.0_f64)
            .sum();
        return Ok(EncodedWord {
            advance,
            bytes,
            font: assets.font(changes, FontWeight::Regular)?,
        });
    }
    Ok(EncodedWord {
        advance: usize_to_f64(text.chars().count()),
        bytes: unicode.encode(text)?,
        font: unicode.reference(assets)?,
    })
}

fn pdf_rect_to_visual(box_rect: [f64; 4], rotate: i32, rect: [f64; 4]) -> [f64; 4] {
    let [cx0, cy0, cx1, cy1] = box_rect;
    let ux0 = rect[0].min(rect[2]);
    let uy0 = rect[1].min(rect[3]);
    let ux1 = rect[0].max(rect[2]);
    let uy1 = rect[1].max(rect[3]);
    match rotate.rem_euclid(360_i32) {
        90_i32 => [uy0 - cy0, cx1 - ux1, uy1 - cy0, cx1 - ux0],
        180_i32 => [cx1 - ux1, cy1 - uy1, cx1 - ux0, cy1 - uy0],
        270_i32 => [cy1 - uy1, ux0 - cx0, cy1 - uy0, ux1 - cx0],
        _ => [ux0 - cx0, uy0 - cy0, ux1 - cx0, uy1 - cy0],
    }
}

#[cfg(test)]
mod tests {
    use std::env::temp_dir;
    use std::fs;
    use std::process::{Command, id as process_id};

    use super::*;
    use crate::document::{PageRequest, inspect};
    use crate::inspection::{Graphics, InspectOptions};
    use crate::render::render_pages;
    use crate::test_pdf::{build, stream_object};

    const SIGNED: &[u8] = include_bytes!("../tests/fixtures/pdf/icp-signed.pdf");
    const WORDS: &str = include_str!("../tests/fixtures/ocr-layer/words.txt");

    fn layer(words: &[&str]) -> Vec<OcrLayerPage> {
        vec![OcrLayerPage {
            page_index: 0,
            words: words
                .iter()
                .zip(0_u32..)
                .map(|(&word, row)| {
                    let top = 780.0_f64 - 20.0_f64 * f64::from(row);
                    OcrLayerWord {
                        rect: [50.0_f64, top - 14.0_f64, 350.0_f64, top],
                        text: word.to_owned(),
                    }
                })
                .collect(),
        }]
    }

    fn extracted(pdf: &[u8]) -> Vec<String> {
        inspect(
            pdf,
            &InspectOptions {
                graphics: Graphics::Skip,
                links: false,
                page_indexes: None,
                runs: true,
                text: true,
            },
            &Limits::default(),
        )
        .expect("inspect the text layer")
        .text
        .remove(0)
        .items
        .into_iter()
        .map(|item| item.text)
        .collect()
    }

    #[test]
    fn every_fixture_word_is_extracted_back_unchanged() {
        let words: Vec<&str> = WORDS.lines().collect();
        let searchable = embed_ocr_text_layer(
            &image_only_pdf(0, None),
            &layer(&words),
            &OcrLayerOptions::default(),
            &Limits::default(),
        )
        .expect("embed the fixture words");
        qpdf_check_if_installed(&searchable, "fixture-words");
        assert_eq!(extracted(&searchable), words);
    }

    #[test]
    fn every_mappable_character_is_extracted_back_unchanged() {
        let mappable: Vec<char> = ('\u{21}'..=char::MAX)
            .step_by(7)
            .chain('\u{21}'..='\u{2FF}')
            .filter(|&character| !is_unmappable(character) && !character.is_whitespace())
            .collect();
        for block in mappable.chunks(50_000) {
            let words: Vec<String> = block
                .chunks(1_000)
                .map(|characters| characters.iter().collect())
                .collect();
            let borrowed: Vec<&str> = words.iter().map(String::as_str).collect();
            let searchable = embed_ocr_text_layer(
                &image_only_pdf(0, None),
                &layer(&borrowed),
                &OcrLayerOptions::default(),
                &Limits::default(),
            )
            .expect("embed every character");
            assert!(extracted(&searchable) == words, "a character changed");
        }
    }

    #[test]
    fn text_that_cannot_be_carried_fails_with_a_typed_error() {
        for word in [
            "a\u{0}b",
            "a\tb",
            "a\nb",
            "a\u{85}b",
            "a\u{FEFF}b",
            "a\u{FFFD}b",
        ] {
            let refused = embed_ocr_text_layer(
                &image_only_pdf(0, None),
                &layer(&[word]),
                &OcrLayerOptions::default(),
                &Limits::default(),
            )
            .expect_err("unmappable character");
            assert_eq!(refused.code, FailureCode::InvalidRequest, "{word:?}");
        }
    }

    #[test]
    fn words_in_degenerate_boxes_keep_their_text() {
        for rect in [
            [50.0_f64, 700.0_f64, 50.0_f64, 712.0_f64],
            [50.0_f64, 700.0_f64, 90.0_f64, 700.0_f64],
        ] {
            let pages = [OcrLayerPage {
                page_index: 0,
                words: vec![OcrLayerWord {
                    rect,
                    text: "Total".to_owned(),
                }],
            }];
            let searchable = embed_ocr_text_layer(
                &image_only_pdf(0, None),
                &pages,
                &OcrLayerOptions::default(),
                &Limits::default(),
            )
            .expect("embed a word without area");
            assert_eq!(extracted(&searchable), ["Total"]);
        }
    }

    #[test]
    fn a_layer_without_words_returns_the_document_unchanged() {
        let scan_pdf = image_only_pdf(0, None);
        for pages in [Vec::new(), layer(&[]), layer(&["  "])] {
            let unchanged = embed_ocr_text_layer(
                &scan_pdf,
                &pages,
                &OcrLayerOptions::default(),
                &Limits::default(),
            )
            .expect("empty layer");
            assert_eq!(unchanged, scan_pdf);
        }
    }

    fn image_only_pdf(rotate: i32, crop_box: Option<&str>) -> Vec<u8> {
        let crop = crop_box.map_or_else(String::new, |box_str| format!(" /CropBox {box_str}"));
        build(&[
            (1, "<< /Type /Catalog /Pages 2 0 R >>".to_owned()),
            (2, "<< /Type /Pages /Kids [3 0 R] /Count 1 >>".to_owned()),
            (
                3,
                format!(
                    "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 600 800]{crop} /Rotate {rotate} /Contents 5 0 R /Resources << /XObject << /Im0 4 0 R >> >> >>"
                ),
            ),
            (
                4,
                stream_object(
                    "/Type /XObject /Subtype /Image /Width 1 /Height 1 /ColorSpace /DeviceGray /BitsPerComponent 8",
                    "\u{00FF}",
                ),
            ),
            (5, stream_object("", "q 600 0 0 800 0 0 cm /Im0 Do Q\n")),
        ])
    }

    fn qpdf_check_if_installed(pdf: &[u8], label: &str) {
        if Command::new("qpdf").arg("--version").output().is_err() {
            return;
        }
        let path = temp_dir().join(format!(
            "signature-kit-ocr-layer-{label}-{}.pdf",
            process_id()
        ));
        fs::write(&path, pdf).expect("write temp pdf");
        let status = Command::new("qpdf")
            .args(["--check", path.to_str().expect("utf8 path")])
            .status()
            .expect("run qpdf");
        let _removed = fs::remove_file(&path);
        assert!(status.success(), "qpdf --check failed for {label}");
    }

    fn assert_rect_close(actual: [f64; 4], expected: [f64; 4], tolerance: f64) {
        for (index, (got, want)) in actual.iter().zip(expected.iter()).enumerate() {
            assert!(
                (got - want).abs() <= tolerance,
                "coord[{index}] mismatch: got={got} expected={want} (actual={actual:?}, expected={expected:?})"
            );
        }
    }

    #[test]
    fn embeds_invisible_portuguese_ocr_words_with_exact_bboxes_and_untouched_image() {
        let scan_pdf = image_only_pdf(0, None);
        let before = inspect(
            &scan_pdf,
            &InspectOptions {
                graphics: Graphics::Collect,
                links: false,
                page_indexes: None,
                runs: true,
                text: true,
            },
            &Limits::default(),
        )
        .expect("inspect original");
        assert_eq!(before.text[0].items.len(), 0);
        assert_eq!(before.graphics[0].images.len(), 1);

        let words = vec![
            OcrLayerWord {
                rect: [72.0_f64, 700.0_f64, 290.0_f64, 718.0_f64],
                text: "Preg\u{00E3}o Eletr\u{00F4}nico n\u{00BA} 42/2026".to_owned(),
            },
            OcrLayerWord {
                rect: [72.0_f64, 660.0_f64, 210.0_f64, 674.0_f64],
                text: "CPF: 123.456.789-00".to_owned(),
            },
            OcrLayerWord {
                rect: [72.0_f64, 620.0_f64, 175.0_f64, 636.0_f64],
                text: "R$ 150.000,00".to_owned(),
            },
        ];

        let searchable = embed_ocr_text_layer(
            &scan_pdf,
            &[OcrLayerPage {
                page_index: 0,
                words: words.clone(),
            }],
            &OcrLayerOptions::default(),
            &Limits::default(),
        )
        .expect("embed OCR layer");

        qpdf_check_if_installed(&searchable, "image-only-portuguese");

        let inspected = inspect(
            &searchable,
            &InspectOptions {
                graphics: Graphics::Collect,
                links: false,
                page_indexes: None,
                runs: true,
                text: true,
            },
            &Limits::default(),
        )
        .expect("inspect searchable");

        assert_eq!(inspected.graphics[0].images.len(), 1);
        let items = &inspected.text[0].items;
        assert_eq!(items.len(), words.len(), "items={items:?}");
        for (item, expected) in items.iter().zip(&words) {
            assert_eq!(item.text, expected.text);
            assert_rect_close(item.rect, expected.rect, 0.25_f64);
        }

        let rendered_before = render_pages(
            &scan_pdf,
            PageRequest::Indexes(None),
            1.0_f64,
            &Limits::default(),
        )
        .expect("render before");
        let rendered_after = render_pages(
            &searchable,
            PageRequest::Indexes(None),
            1.0_f64,
            &Limits::default(),
        )
        .expect("render after");
        assert_eq!(rendered_after[0].list.blobs, rendered_before[0].list.blobs);
        assert_eq!(
            rendered_after[0].list.ops.len(),
            rendered_before[0].list.ops.len().saturating_add(4),
            "only q/Q state wrappers should be added; 3 Tr text must emit zero visible paint ops"
        );
    }

    #[test]
    fn rotated_pages_and_crop_box_extract_at_exact_user_space_coordinates() {
        for rotate in [0_i32, 90_i32, 180_i32, 270_i32] {
            let scan_pdf = image_only_pdf(rotate, Some("[40 50 560 750]"));
            let rect = match rotate {
                90_i32 | 270_i32 => [200.0_f64, 140.0_f64, 216.0_f64, 320.0_f64],
                _ => [100.0_f64, 500.0_f64, 280.0_f64, 516.0_f64],
            };
            let word = OcrLayerWord {
                rect,
                text: "Certid\u{00E3}o \u{00A7}1\u{00BA} 25\u{00B0}".to_owned(),
            };
            let searchable = embed_ocr_text_layer(
                &scan_pdf,
                &[OcrLayerPage {
                    page_index: 0,
                    words: vec![word.clone()],
                }],
                &OcrLayerOptions::default(),
                &Limits::default(),
            )
            .expect("embed rotated OCR layer");

            qpdf_check_if_installed(&searchable, &format!("rotated-{rotate}"));

            let inspected = inspect(
                &searchable,
                &InspectOptions {
                    graphics: Graphics::Skip,
                    links: false,
                    page_indexes: None,
                    runs: true,
                    text: true,
                },
                &Limits::default(),
            )
            .expect("inspect rotated searchable");

            let items = &inspected.text[0].items;
            assert_eq!(items.len(), 1, "rotate={rotate} items={items:?}");
            assert_eq!(items[0].text, word.text, "rotate={rotate}");
            assert_rect_close(items[0].rect, word.rect, 0.25_f64);
        }
    }

    #[test]
    fn signed_pdfs_fail_closed_unless_invalidate_signatures_is_true() {
        let pages = [OcrLayerPage {
            page_index: 0,
            words: vec![OcrLayerWord {
                rect: [72.0_f64, 700.0_f64, 180.0_f64, 714.0_f64],
                text: "Assinado".to_owned(),
            }],
        }];
        let err = embed_ocr_text_layer(
            SIGNED,
            &pages,
            &OcrLayerOptions::default(),
            &Limits::default(),
        )
        .expect_err("signed PDF must fail closed");
        assert_eq!(err.code, FailureCode::SignedPdf);

        let rewritten = embed_ocr_text_layer(
            SIGNED,
            &pages,
            &OcrLayerOptions {
                invalidate_signatures: true,
            },
            &Limits::default(),
        )
        .expect("signed PDF with invalidate_signatures");
        qpdf_check_if_installed(&rewritten, "signed-invalidated");
    }

    #[test]
    fn keeps_portuguese_accents_nfd_and_non_winansi_exactly() {
        let scan_pdf = image_only_pdf(0, None);
        let portuguese = "\u{00E1}\u{00E0}\u{00E2}\u{00E3}\u{00E9}\u{00EA}\u{00ED}\u{00F3}\u{00F4}\u{00F5}\u{00FA}\u{00FC}\u{00E7}\u{00C1}\u{00C0}\u{00C2}\u{00C3}\u{00C9}\u{00CA}\u{00CD}\u{00D3}\u{00D4}\u{00D5}\u{00DA}\u{00DC}\u{00C7}\u{00BA}\u{00AA}\u{00A7}\u{00B0}";
        let nfd = "Prega\u{0303}o e Licita\u{0063}\u{0327}a\u{0303}o";
        let exotic = "\u{2116} 10 \u{2212} \u{FB01}m \u{2605}";
        let searchable = embed_ocr_text_layer(
            &scan_pdf,
            &[OcrLayerPage {
                page_index: 0,
                words: vec![
                    OcrLayerWord {
                        rect: [50.0_f64, 700.0_f64, 350.0_f64, 716.0_f64],
                        text: portuguese.to_owned(),
                    },
                    OcrLayerWord {
                        rect: [50.0_f64, 660.0_f64, 260.0_f64, 676.0_f64],
                        text: nfd.to_owned(),
                    },
                    OcrLayerWord {
                        rect: [50.0_f64, 620.0_f64, 220.0_f64, 636.0_f64],
                        text: exotic.to_owned(),
                    },
                ],
            }],
            &OcrLayerOptions::default(),
            &Limits::default(),
        )
        .expect("embed non-WinAnsi text");

        let inspected = inspect(
            &searchable,
            &InspectOptions {
                graphics: Graphics::Skip,
                links: false,
                page_indexes: None,
                runs: true,
                text: true,
            },
            &Limits::default(),
        )
        .expect("inspect accents");
        let items = &inspected.text[0].items;
        assert_eq!(items.len(), 3);
        assert_eq!(items[0].text, portuguese);
        assert_eq!(items[1].text, nfd);
        assert_eq!(items[2].text, exotic);
    }

    #[test]
    fn isolates_leaked_graphics_state_and_avoids_existing_font_name_collision() {
        let pdf = build(&[
            (1, "<< /Type /Catalog /Pages 2 0 R >>".to_owned()),
            (2, "<< /Type /Pages /Kids [3 0 R] /Count 1 >>".to_owned()),
            (
                3,
                "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 600 800] /Contents 5 0 R /Resources << /Font << /SKOcrF0 4 0 R >> >> >>"
                    .to_owned(),
            ),
            (
                4,
                "<< /Type /Font /Subtype /Type1 /BaseFont /Courier /Encoding /WinAnsiEncoding >>"
                    .to_owned(),
            ),
            (5, stream_object("", "0.1 0 0 0.1 0 0 cm\n")),
        ]);
        let word = OcrLayerWord {
            rect: [80.0_f64, 500.0_f64, 240.0_f64, 514.0_f64],
            text: "Isolado".to_owned(),
        };
        let searchable = embed_ocr_text_layer(
            &pdf,
            &[OcrLayerPage {
                page_index: 0,
                words: vec![word.clone()],
            }],
            &OcrLayerOptions::default(),
            &Limits::default(),
        )
        .expect("embed with leaked state and name collision");
        qpdf_check_if_installed(&searchable, "isolated-state");
        let inspected = inspect(
            &searchable,
            &InspectOptions {
                graphics: Graphics::Skip,
                links: false,
                page_indexes: None,
                runs: true,
                text: true,
            },
            &Limits::default(),
        )
        .expect("inspect isolated");
        assert_eq!(inspected.text[0].items.len(), 1);
        assert_eq!(inspected.text[0].items[0].text, "Isolado");
        assert_rect_close(inspected.text[0].items[0].rect, word.rect, 0.25_f64);
    }

    #[test]
    fn rejects_out_of_range_page_and_non_finite_rects() {
        let scan_pdf = image_only_pdf(0, None);
        let oob = embed_ocr_text_layer(
            &scan_pdf,
            &[OcrLayerPage {
                page_index: 5,
                words: vec![],
            }],
            &OcrLayerOptions::default(),
            &Limits::default(),
        )
        .expect_err("out of range page");
        assert_eq!(oob.code, FailureCode::InvalidRequest);

        let nan_rect = embed_ocr_text_layer(
            &scan_pdf,
            &[OcrLayerPage {
                page_index: 0,
                words: vec![OcrLayerWord {
                    rect: [0.0_f64, f64::NAN, 10.0_f64, 10.0_f64],
                    text: "NaN".to_owned(),
                }],
            }],
            &OcrLayerOptions::default(),
            &Limits::default(),
        )
        .expect_err("NaN rect");
        assert_eq!(nan_rect.code, FailureCode::InvalidRequest);
    }

    #[test]
    fn encrypted_pdfs_always_fail_closed() {
        let mut encrypted = image_only_pdf(0, None);
        let trailer_needle = b"/Root 1 0 R";
        let position = encrypted
            .windows(trailer_needle.len())
            .position(|window| window == trailer_needle)
            .expect("trailer root");
        drop(
            encrypted.splice(
                position..position.saturating_add(trailer_needle.len()),
                b"/Root 1 0 R /Encrypt << /Filter /Standard >>"
                    .iter()
                    .copied(),
            ),
        );
        let err = embed_ocr_text_layer(
            &encrypted,
            &[OcrLayerPage {
                page_index: 0,
                words: vec![OcrLayerWord {
                    rect: [72.0_f64, 700.0_f64, 180.0_f64, 714.0_f64],
                    text: "Sigiloso".to_owned(),
                }],
            }],
            &OcrLayerOptions {
                invalidate_signatures: true,
            },
            &Limits::default(),
        )
        .expect_err("encrypted PDF must fail closed");
        assert_eq!(err.code, FailureCode::EncryptedPdf);
    }
}
