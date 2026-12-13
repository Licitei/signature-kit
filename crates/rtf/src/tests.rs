use crate::{RtfErrorCode, RtfLimits, decode_cp1252, parse_rtf, parse_rtf_with_limits};

#[test]
fn decodes_cp1252_hex_escapes_accurately() {
    assert_eq!(decode_cp1252(0x80), '\u{20AC}');
    assert_eq!(decode_cp1252(0x85), '\u{2026}');
    assert_eq!(decode_cp1252(0x93), '\u{201C}');
    assert_eq!(decode_cp1252(0x94), '\u{201D}');
    assert_eq!(decode_cp1252(0x96), '\u{2013}');
    assert_eq!(decode_cp1252(0x97), '\u{2014}');
    assert_eq!(decode_cp1252(0x99), '\u{2122}');
    assert_eq!(decode_cp1252(0xC3), '\u{00C3}');
    assert_eq!(decode_cp1252(0xD4), '\u{00D4}');
    assert_eq!(decode_cp1252(0xC7), '\u{00C7}');

    let rtf = br"{\rtf1\ansi\ansicpg1252 Valor: \'80 100 \'c3\'d4\'c7 e \'c3 \'d4 \'c7}";
    let doc = parse_rtf(rtf).unwrap();
    assert_eq!(doc.codepage, 1252);
    assert_eq!(
        doc.text,
        "Valor: \u{20AC} 100 \u{00C3}\u{00D4}\u{00C7} e \u{00C3} \u{00D4} \u{00C7}"
    );
}

#[test]
fn handles_unicode_escapes_negative_codepoints_surrogates_and_uc_fallback() {
    let rtf = concat!(
        r"{\rtf1\ansi\uc1 ",
        r"Licita\u231?\u227?o ",
        r"{\uc2 \u231\'e7x\u227\'e3y} ",
        r"{\uc0 \u231ok} ",
        r"neg:\u-4086? ",
        r"emoji:\u-10179?\u-8696?",
        r"}"
    );
    let doc = parse_rtf(rtf.as_bytes()).unwrap();
    assert_eq!(
        doc.text,
        "Licita\u{00E7}\u{00E3}o \u{00E7}\u{00E3} \u{00E7}ok neg:\u{F00A} emoji:\u{1F608}"
    );
}

#[test]
fn handles_optional_hyphen_nbsp_and_nonbreaking_hyphen() {
    let rtf = br"{\rtf1\ansi DECLA\-RA\-C\~A\_O e DECLA\-RA\-\'c7\'c3O}";
    let doc = parse_rtf(rtf).unwrap();
    assert_eq!(doc.text, "DECLARAC\u{00A0}A-O e DECLARA\u{00C7}\u{00C3}O");
}

#[test]
fn ignores_all_metadata_and_star_destinations() {
    let rtf = concat!(
        r"{\rtf1\ansi\deff0",
        r"{\fonttbl{\f0 Arial;}{\f1 Times New Roman;}}",
        r"{\colortbl;\red0\green0\blue0;}",
        r"{\stylesheet{\s0 Normal;}}",
        r"{\info{\title Edital Secreto}{\author Portal}}",
        r"{\pict\pngblip 89504E47}",
        r"{\*\themedata deadbeef}",
        r"{\*\colorschememapping cafe}",
        r"{\*\latentstyles lsd}",
        r"{\*\datastore blob}",
        r"{\header Cabecalho Ignorado}",
        r"{\footer Rodape Ignorado}",
        r"{\object{\objdata 0102}}",
        r"{\*\unknowncustom destino ignorado}",
        r"Texto oficial do edital.\par Segunda linha.",
        r"}"
    );
    let doc = parse_rtf(rtf.as_bytes()).unwrap();
    assert_eq!(doc.text, "Texto oficial do edital.\nSegunda linha.");
    assert_eq!(
        doc.paragraphs,
        ["Texto oficial do edital.", "Segunda linha."]
    );
}

#[test]
fn returns_empty_document_on_font_table_only_rtf() {
    let rtf = br"{\rtf1\ansi{\fonttbl{\f0 Arial;}{\f1 Calibri;}}   \par   }";
    let err = parse_rtf(rtf).unwrap_err();
    assert_eq!(err.code(), RtfErrorCode::EmptyDocument);
}

#[test]
fn enforces_header_depth_and_size_limits() {
    let bad = parse_rtf(b"not an rtf file").unwrap_err();
    assert_eq!(bad.code(), RtfErrorCode::InvalidHeader);

    let deep = br"{\rtf1{{{{hello}}}}";
    let err_depth = parse_rtf_with_limits(
        deep,
        RtfLimits {
            max_depth: 3,
            ..RtfLimits::default()
        },
    )
    .unwrap_err();
    assert_eq!(err_depth.code(), RtfErrorCode::MaxDepthExceeded);

    let err_size = parse_rtf_with_limits(
        br"{\rtf1 hello world}",
        RtfLimits {
            max_bytes: 8,
            ..RtfLimits::default()
        },
    )
    .unwrap_err();
    assert_eq!(err_size.code(), RtfErrorCode::DocumentTooLarge);
}

#[test]
fn handles_bin_skip_escaped_braces_typography_and_group_uc_restore() {
    let rtf = concat!(
        r"{\rtf1\ansi\uc1 ",
        r"\{chave\} \\ barra\tab ",
        r"\lquote a\rquote \ldblquote b\rdblquote \endash \emdash \bullet ",
        r"{\uc3 \u231xxx}pos:\u227? ",
        r"\bin4ABCD",
        r"fim",
        "\\\n",
        r"nova linha}"
    );
    let doc = parse_rtf(rtf.as_bytes()).unwrap();
    assert_eq!(
        doc.text,
        "{chave} \\ barra\t\u{2018}a\u{2019}\u{201C}b\u{201D}\u{2013}\u{2014}\u{2022}\u{00E7}pos:\u{00E3} fim\nnova linha"
    );
}

#[test]
#[ignore = "timing report: cargo test --release -p signature-kit-rtf reports_timings -- --ignored --nocapture"]
#[expect(
    clippy::print_stderr,
    reason = "the timing report is the output of this ignored test"
)]
fn reports_timings() {
    use std::time::Instant;

    const RUNS: u32 = 50;
    let mut rtf = String::from(r"{\rtf1\ansi\ansicpg1252{\fonttbl{\f0 Arial;}}");
    for _ in 0..1_000_u32 {
        rtf.push_str(
            r"DECLA\-RA\-\'c7\'c3O de habilita\u231?\u227?o fiscal no valor de \'80 1.250,00 conforme edital.\par ",
        );
    }
    rtf.push('}');
    let bytes = rtf.as_bytes();

    drop(parse_rtf(bytes).unwrap());
    let started = Instant::now();
    for _ in 0..RUNS {
        drop(parse_rtf(bytes).unwrap());
    }
    let avg_us = started
        .elapsed()
        .as_micros()
        .checked_div(u128::from(RUNS))
        .unwrap();
    eprintln!(
        "rtf parse_rtf ({} bytes, 1000 paragraphs): {avg_us} us (mean of {RUNS})",
        bytes.len()
    );
}

#[test]
fn skipped_groups_obey_depth_and_restore_fallback_for_accented_text() {
    let mut raw = br"{\rtf1\ansi\ansicpg1252 A\'e7\u227?o{\*\custom ".to_vec();
    raw.extend([b'{'; 200]);
    raw.extend_from_slice(br"\uc0\u8364 private");
    raw.extend([b'}'; 200]);
    raw.extend_from_slice(br"}\par S\u227?o Paulo \'80}");
    assert_eq!(
        parse_rtf(&raw).unwrap().text,
        "A\u{e7}\u{e3}o\nS\u{e3}o Paulo \u{20ac}"
    );
    assert_eq!(
        parse_rtf_with_limits(
            &raw,
            RtfLimits {
                max_depth: 128,
                ..RtfLimits::default()
            }
        )
        .unwrap_err()
        .code(),
        RtfErrorCode::MaxDepthExceeded
    );
}
