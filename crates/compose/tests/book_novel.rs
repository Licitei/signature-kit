#![forbid(unsafe_code)]

use signature_kit_font as _;
use signature_kit_trace as _;
#[cfg(not(feature = "typography"))]
use {signature_kit_compose as _, signature_kit_pdf_core as _};

#[cfg(test)]
#[cfg(feature = "typography")]
mod tests {
    #![allow(
        clippy::default_numeric_fallback,
        clippy::expect_used,
        clippy::indexing_slicing,
        clippy::unwrap_used,
        reason = "integration tests assert concrete PDF layout coordinates"
    )]

    use signature_kit_compose::compose;
    use signature_kit_pdf_core::{
        document::{Document, inspect},
        inspection::{Graphics, InspectOptions, Limits, PageText},
    };

    const BODY_INDENT: f64 = 14.0;
    const BOOK_TITLE: &str = "The Long Voyage";
    const BOTTOM_MARGIN: f64 = 54.0;
    const INSIDE_MARGIN: f64 = 64.0;
    const OUTSIDE_MARGIN: f64 = 36.0;
    const PAGE_HEIGHT: f64 = 612.0;
    const PAGE_WIDTH: f64 = 396.0;
    const SERIF: &[u8] =
        include_bytes!("../../../packages/engine/assets/fonts/IBMPlexSerif-Regular.ttf");
    const TOP_MARGIN: f64 = 54.0;

    #[derive(Clone, Copy)]
    struct StyleSpec {
        drop_cap: Option<(u8, f64)>,
        gap: f64,
        hanging: bool,
        indent: f64,
        keep_with_next: bool,
        line_height: f64,
        margin: [f64; 4],
        orphans: u8,
        pretty: bool,
        text_align: u8,
        widows: u8,
    }

    #[derive(Default)]
    struct Wire(Vec<u8>);

    impl Default for StyleSpec {
        fn default() -> Self {
            Self {
                drop_cap: None,
                gap: 0.0,
                hanging: false,
                indent: 0.0,
                keep_with_next: false,
                line_height: 1.35,
                margin: [0.0; 4],
                orphans: 0,
                pretty: false,
                text_align: 0,
                widows: 0,
            }
        }
    }

    impl Wire {
        fn byte(&mut self, value: u8) {
            self.0.push(value);
        }

        fn edges(&mut self, values: [f64; 4]) {
            for value in values {
                self.number(value);
            }
        }

        fn empty_view(&mut self) {
            self.byte(0);
            self.style(&StyleSpec::default());
            self.word(0);
        }

        fn mark(&mut self, id: &str, level: u8, title: &str) {
            self.byte(49);
            self.style(&StyleSpec::default());
            self.string(id);
            self.byte(level);
            self.string(title);
        }

        fn number(&mut self, value: f64) {
            self.0.extend_from_slice(&value.to_le_bytes());
        }

        fn page_break(&mut self, kind: u8) {
            self.byte(51);
            self.style(&StyleSpec::default());
            self.byte(kind);
        }

        fn run(&mut self, kind: u8, size: f64, text: &str) {
            self.byte(kind);
            self.word(0);
            self.number(size);
            self.number(0.0);
            self.word(0x0014_2127);
            self.string(text);
        }

        fn scene_asterism(&mut self, text: &str, space_before: f64, space_after: f64) {
            self.byte(52);
            self.style(&StyleSpec::default());
            self.byte(0);
            self.word(0);
            self.number(10.5);
            self.number(0.0);
            self.word(0x0014_2127);
            self.string(text);
            self.number(space_before);
            self.number(space_after);
        }

        fn scene_rule(&mut self, width: f64, thickness: f64, space_before: f64, space_after: f64) {
            self.byte(52);
            self.style(&StyleSpec::default());
            self.byte(1);
            self.number(width);
            self.number(thickness);
            self.word(0x0054_666a);
            self.number(space_before);
            self.number(space_after);
        }

        fn string(&mut self, value: &str) {
            let len = u32::try_from(value.len()).expect("string len");
            self.word(len);
            self.0.extend_from_slice(value.as_bytes());
        }

        fn style(&mut self, spec: &StyleSpec) {
            let extended = spec.indent > 0.0
                || spec.pretty
                || spec.hanging
                || spec.widows > 0
                || spec.orphans > 0
                || spec.drop_cap.is_some();
            let mut flags = 1_u8;
            if extended {
                flags |= 64;
            }
            if spec.keep_with_next {
                flags |= 128;
            }
            self.byte(flags);
            self.byte(0);
            self.byte(0);
            self.byte(spec.text_align);
            self.word(u32::MAX);
            self.word(u32::MAX);
            self.number(0.0);
            self.number(0.0);
            self.number(0.0);
            self.number(0.0);
            self.number(0.0);
            self.number(0.0);
            self.edges(spec.margin);
            self.edges([0.0; 4]);
            self.number(spec.gap);
            self.number(0.0);
            self.number(0.0);
            self.number(1.0);
            self.number(0.0);
            self.number(1.0);
            self.number(0.0);
            self.number(spec.line_height);
            if extended {
                self.edges([0.0; 4]);
                self.number(spec.indent);
                let mut typography = 0_u8;
                if spec.pretty {
                    typography |= 2;
                }
                if spec.hanging {
                    typography |= 4;
                }
                if spec.widows > 0 || spec.orphans > 0 {
                    typography |= 8;
                }
                if spec.drop_cap.is_some() {
                    typography |= 16;
                }
                self.byte(typography);
                if spec.widows > 0 || spec.orphans > 0 {
                    self.byte(spec.widows);
                    self.byte(spec.orphans);
                }
                if let Some((lines, standoff)) = spec.drop_cap {
                    self.byte(lines);
                    self.number(standoff);
                }
            }
        }

        fn text_node(&mut self, spec: &StyleSpec, kind: u8, size: f64, text: &str) {
            self.byte(1);
            self.style(spec);
            self.word(1);
            self.run(kind, size, text);
        }

        fn word(&mut self, value: u32) {
            self.0.extend_from_slice(&value.to_le_bytes());
        }
    }

    fn assert_novel_layout(pages: &[PageText]) {
        assert!(pages.len() > 2);
        let opener = &pages[0];
        let opener_header_items: Vec<_> = opener
            .items
            .iter()
            .filter(|item| item.rect[1] > PAGE_HEIGHT - TOP_MARGIN - 20.0)
            .collect();
        assert!(
            !opener_header_items
                .iter()
                .any(|item| item.text.contains(BOOK_TITLE) || item.text.contains("Chapter 1")),
            "chapter opener should suppress running header"
        );
        let drop_cap = opener
            .items
            .iter()
            .find(|item| item.font_size > 28.0)
            .expect("chapter opener should contain a drop cap");
        assert!((drop_cap.rect[0] - INSIDE_MARGIN).abs() < 2.0);
        let narrowed_count = opener
            .items
            .iter()
            .filter(|item| {
                item.font_size < 12.0
                    && item.rect[0] > INSIDE_MARGIN + drop_cap.rect[2] - drop_cap.rect[0]
            })
            .count();
        assert!(
            narrowed_count >= 3,
            "first 3 lines beside drop cap should narrow"
        );

        let verso = &pages[1];
        let recto = &pages[2];
        assert!(verso.items.iter().any(|item| {
            item.rect[1] > PAGE_HEIGHT - TOP_MARGIN - 24.0 && item.text.contains(BOOK_TITLE)
        }));
        assert!(recto.items.iter().any(|item| {
            item.rect[1] > PAGE_HEIGHT - TOP_MARGIN - 24.0 && item.text.contains("Chapter 1")
        }));
        let verso_left = body_left(verso);
        let recto_left = body_left(recto);
        assert!((verso_left - OUTSIDE_MARGIN).abs() < 5.0);
        assert!((recto_left - INSIDE_MARGIN).abs() < 5.0);
        assert!(((recto_left - verso_left) - (INSIDE_MARGIN - OUTSIDE_MARGIN)).abs() < 5.0);
    }

    fn assert_scene_break(pages: &[PageText]) {
        let asterism_page = pages
            .iter()
            .find(|page| page.items.iter().any(|item| item.text.contains("*  *  *")))
            .expect("page with asterism scene break");
        let asterism = asterism_page
            .items
            .iter()
            .find(|item| item.text.contains("*  *  *"))
            .expect("asterism item");
        let body_items: Vec<_> = asterism_page
            .items
            .iter()
            .filter(|item| {
                item.font_size > 10.0
                    && item.rect[1] > BOTTOM_MARGIN + 20.0
                    && item.rect[1] < PAGE_HEIGHT - TOP_MARGIN - 24.0
            })
            .collect();
        assert!(
            body_items
                .iter()
                .any(|item| item.rect[1] > asterism.rect[3] + 2.0)
        );
        let below: Vec<_> = body_items
            .iter()
            .filter(|item| item.rect[3] < asterism.rect[1] - 2.0)
            .collect();
        let first_after = below
            .iter()
            .max_by(|left, right| left.rect[1].total_cmp(&right.rect[1]))
            .expect("scene break must have text below it");
        let expected_margin = if (asterism_page.page_index & 1) == 0 {
            INSIDE_MARGIN
        } else {
            OUTSIDE_MARGIN
        };
        assert!((first_after.rect[0] - expected_margin).abs() < 5.0);
    }

    fn body_left(page: &PageText) -> f64 {
        page.items
            .iter()
            .filter(|item| {
                item.font_size > 10.0
                    && item.rect[1] > BOTTOM_MARGIN + 20.0
                    && item.rect[1] < PAGE_HEIGHT - TOP_MARGIN - 24.0
            })
            .map(|item| item.rect[0])
            .fold(f64::INFINITY, f64::min)
    }

    fn inspect_pages(pdf: &[u8], indexes: Vec<u32>) -> Vec<PageText> {
        let options = InspectOptions {
            graphics: Graphics::Skip,
            links: false,
            page_indexes: Some(indexes),
            runs: false,
            text: true,
        };
        inspect(pdf, &options, &Limits::default())
            .expect("inspect composed pdf")
            .text
    }

    fn novel_paragraph(chapter: usize, index: usize) -> String {
        let openings = [
            "\"We weighed anchor before sunrise,\" the navigator remarked, watching the lanterns along the breakwater fade into the salt mist\u{2014}and every sailor on deck knew the current would carry them far past the shoals before noon.",
            "Through the long afternoon the wind shifted steadily toward the northwest, rattling the rigging, creaking in the oak ribs, and sending bright spray across the leeward rail as the coastline dissolved into pale grey cloud.",
            "By dusk the logbook recorded forty-two leagues of open water, an unbroken horizon, and a calm barometer that promised neither shelter nor delay for the watches standing beside the binnacle lamp.",
            "\"Hold the lantern steady,\" called the helmsman\u{2014}his voice carrying clearly over the wash of the bow wave\u{2014}while the apprentice copied the bearing, checked the sounding lead, and underlined the final entry in ink.",
        ];
        let base = openings[index & 3];
        format!(
            "{base} In chronicle section {chapter}, passage {index}, the crew trimmed the mainsail, verified the compass deviation, and kept watch across the dark swell until the bell struck eight."
        )
    }

    fn write_book_section(
        wire: &mut Wire,
        binding: u8,
        page_break: u8,
        body_fn: impl FnOnce(&mut Wire),
    ) {
        wire.number(PAGE_WIDTH);
        wire.number(PAGE_HEIGHT);
        wire.edges([TOP_MARGIN, OUTSIDE_MARGIN, BOTTOM_MARGIN, INSIDE_MARGIN]);
        wire.empty_view();
        let footer_style = StyleSpec {
            line_height: 1.2,
            margin: [8.0, 0.0, 0.0, 0.0],
            text_align: 1,
            ..StyleSpec::default()
        };
        wire.text_node(&footer_style, 3, 9.0, "");
        body_fn(wire);
        wire.byte(8);
        wire.byte(binding);
        wire.byte(page_break);
        wire.number(INSIDE_MARGIN);
        wire.number(OUTSIDE_MARGIN);
        wire.byte(1 | 2 | 4);
        let header_style = StyleSpec {
            line_height: 1.2,
            margin: [0.0, 0.0, 12.0, 0.0],
            text_align: 1,
            ..StyleSpec::default()
        };
        wire.text_node(&header_style, 7, 8.5, "0");
        wire.text_node(&header_style, 7, 8.5, "1");
    }

    fn write_header(wire: &mut Wire, title: &str, section_count: u32) {
        wire.0.extend_from_slice(b"SKC2");
        wire.word(1);
        wire.word(0);
        wire.word(0);
        wire.word(1);
        wire.string(title);
        wire.string("SignatureKit");
        wire.string("");
        wire.word(section_count);
    }

    #[test]
    fn book_master_blank_verso_right_binding_and_skip_empty() {
        let mut wire = Wire::default();
        write_header(&mut wire, BOOK_TITLE, 2);

        let body_style = StyleSpec {
            hanging: true,
            indent: BODY_INDENT,
            orphans: 2,
            pretty: true,
            text_align: 3,
            widows: 2,
            ..StyleSpec::default()
        };

        write_book_section(&mut wire, 1, 1, |section| {
            section.byte(0);
            section.style(&StyleSpec::default());
            section.word(3);
            section.page_break(1);
            section.mark("ch-1", 1, "Chapter One");
            section.text_node(&body_style, 0, 10.5, &novel_paragraph(1, 0));
        });
        write_book_section(&mut wire, 1, 1, |section| {
            section.byte(0);
            section.style(&StyleSpec::default());
            section.word(2);
            section.mark("ch-2", 1, "Chapter Two");
            section.text_node(&body_style, 0, 10.5, &novel_paragraph(2, 0));
        });

        let pdf =
            compose(&wire.0, |id| (id == 1).then_some(SERIF)).expect("compose right-bound book");
        let pages = inspect_pages(&pdf, vec![0, 1, 2]);
        assert_eq!(pages.len(), 3);
        assert_eq!(pages[1].items.len(), 0);
        let odd_left = pages[0]
            .items
            .iter()
            .filter(|item| item.font_size > 10.0)
            .map(|item| item.rect[0])
            .fold(f64::INFINITY, f64::min);
        assert!((odd_left - OUTSIDE_MARGIN).abs() < 5.0);
    }

    #[test]
    fn composes_a_1500_page_novel_streaming_with_book_primitives() {
        const CHAPTERS: usize = 30;
        const PARAGRAPHS_PER_CHAPTER: usize = 215;

        let mut wire = Wire::default();
        write_header(
            &mut wire,
            BOOK_TITLE,
            u32::try_from(CHAPTERS).expect("chapters"),
        );

        let heading_style = StyleSpec {
            keep_with_next: true,
            line_height: 1.3,
            margin: [0.0, 0.0, 16.0, 0.0],
            text_align: 1,
            ..StyleSpec::default()
        };
        let opener_style = StyleSpec {
            drop_cap: Some((3, 5.0)),
            hanging: true,
            orphans: 2,
            pretty: true,
            text_align: 3,
            widows: 2,
            ..StyleSpec::default()
        };
        let body_style = StyleSpec {
            hanging: true,
            indent: BODY_INDENT,
            orphans: 2,
            pretty: true,
            text_align: 3,
            widows: 2,
            ..StyleSpec::default()
        };

        for chapter in 1..=CHAPTERS {
            let id = format!("ch-{chapter}");
            let title = format!("Chapter {chapter}");
            write_book_section(&mut wire, 0, 1, |section| {
                let scene_breaks: usize = 6;
                let child_count = 2_usize
                    .saturating_add(PARAGRAPHS_PER_CHAPTER)
                    .saturating_add(scene_breaks);
                section.byte(0);
                section.style(&StyleSpec::default());
                section.word(u32::try_from(child_count).expect("children"));
                section.mark(&id, 1, &title);
                section.text_node(&heading_style, 0, 18.0, &title);
                let mut break_index = 0_usize;
                for paragraph_index in 0..PARAGRAPHS_PER_CHAPTER {
                    if paragraph_index > 0
                        && paragraph_index.trailing_zeros() >= 5
                        && break_index < scene_breaks
                    {
                        if (break_index & 1) == 0 {
                            section.scene_asterism("*  *  *", 10.0, 10.0);
                        } else {
                            section.scene_rule(72.0, 0.6, 10.0, 10.0);
                        }
                        break_index = break_index.saturating_add(1);
                    }
                    let text = novel_paragraph(chapter, paragraph_index);
                    let style = if paragraph_index == 0 {
                        &opener_style
                    } else {
                        &body_style
                    };
                    section.text_node(style, 0, 10.5, &text);
                }
            });
        }

        let pdf =
            compose(&wire.0, |id| (id == 1).then_some(SERIF)).expect("compose 1500-page novel");
        assert!(pdf.starts_with(b"%PDF-1.7\n"));
        let parsed = Document::open(&pdf, &Limits::default()).expect("open generated PDF");
        let total_pages = u32::try_from(parsed.pages().expect("pages").len()).expect("page count");
        assert!(
            total_pages >= 1_500,
            "expected >= 1500 pages, got {total_pages}"
        );
        let raw = String::from_utf8_lossy(&pdf);
        assert!(raw.contains("/Type /Outlines"));

        let sample_indexes = vec![
            0,
            1,
            2,
            3,
            4,
            5,
            6,
            7,
            8,
            9,
            total_pages.saturating_sub(2),
            total_pages.saturating_sub(1),
        ];
        let pages = inspect_pages(&pdf, sample_indexes);
        assert_novel_layout(&pages);
        assert_scene_break(&pages);
    }

    #[test]
    fn hanging_punctuation_protrudes_in_knuth_plass() {
        let build = |hanging: bool| -> Vec<u8> {
            let mut wire = Wire::default();
            write_header(&mut wire, "Hanging", 1);
            wire.number(360.0);
            wire.number(600.0);
            wire.edges([40.0, 40.0, 40.0, 40.0]);
            wire.empty_view();
            wire.empty_view();
            let style = StyleSpec {
                hanging,
                pretty: true,
                text_align: 3,
                ..StyleSpec::default()
            };
            let text = "\"Every word in this sentence is carefully balanced,\" she said, \"so hyphens, commas, periods, and em-dashes\u{2014}all of them\u{2014}sit cleanly at the optical margin.\" Repeated lines with \"quotes,\" hyphens-here, commas, and periods. More prose\u{2014}with dashes, commas, and quotes\u{2014}fills several full justified lines across the measure.";
            wire.text_node(&style, 0, 11.0, text);
            wire.byte(0);
            compose(&wire.0, |id| (id == 1).then_some(SERIF)).expect("compose hanging test")
        };

        let plain_page = &inspect_pages(&build(false), vec![0])[0];
        let hanging_page = &inspect_pages(&build(true), vec![0])[0];
        let min_x = |page: &PageText| {
            page.items
                .iter()
                .map(|item| item.rect[0])
                .fold(f64::INFINITY, f64::min)
        };
        let max_x = |page: &PageText| {
            page.items
                .iter()
                .map(|item| item.rect[2])
                .fold(0.0_f64, f64::max)
        };
        assert!(min_x(hanging_page) < min_x(plain_page) - 0.5);
        assert!(max_x(hanging_page) > max_x(plain_page) + 0.5);
    }

    #[test]
    fn widows_orphans_and_scene_break_never_orphan_at_boundaries() {
        let mut wire = Wire::default();
        write_header(&mut wire, "Boundaries", 1);
        wire.number(320.0);
        wire.number(200.0);
        wire.edges([24.0, 24.0, 24.0, 24.0]);
        wire.empty_view();
        wire.empty_view();

        let strict_style = StyleSpec {
            indent: BODY_INDENT,
            line_height: 1.4,
            orphans: 3,
            pretty: true,
            text_align: 3,
            widows: 3,
            ..StyleSpec::default()
        };

        wire.byte(0);
        wire.style(&StyleSpec::default());
        wire.word(6);
        wire.text_node(&strict_style, 0, 10.5, &novel_paragraph(1, 0));
        wire.text_node(&strict_style, 0, 10.5, &novel_paragraph(1, 1));
        wire.scene_asterism("*  *  *", 8.0, 8.0);
        wire.text_node(&strict_style, 0, 10.5, &novel_paragraph(1, 2));
        wire.text_node(&strict_style, 0, 10.5, &novel_paragraph(1, 3));
        wire.scene_asterism("*  *  *", 8.0, 8.0);
        wire.byte(0);

        let pdf = compose(&wire.0, |id| (id == 1).then_some(SERIF)).expect("compose boundaries");
        let parsed = Document::open(&pdf, &Limits::default()).expect("open boundaries");
        let count = u32::try_from(parsed.pages().expect("pages").len()).expect("len");
        assert!(count >= 2);
        let pages = inspect_pages(&pdf, (0..count).collect());

        for page in &pages {
            if let Some(asterism) = page.items.iter().find(|item| item.text.contains("*  *  *")) {
                assert!(
                    page.items
                        .iter()
                        .any(|item| item.rect[1] > asterism.rect[3] + 2.0)
                );
                assert!(
                    page.items
                        .iter()
                        .any(|item| item.rect[3] < asterism.rect[1] - 2.0)
                );
            }
            let mut distinct_ys: Vec<f64> = Vec::new();
            for item in &page.items {
                if !distinct_ys.iter().any(|y| (y - item.rect[1]).abs() < 2.0) {
                    distinct_ys.push(item.rect[1]);
                }
            }
            assert!(distinct_ys.len() >= 3);
        }
    }
}
