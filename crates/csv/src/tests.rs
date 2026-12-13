use crate::{
    CsvCellLookup, CsvDelimiter, CsvDiagnosticCode, CsvErrorCode, CsvOptions, CsvWriteFormat,
    parse_csv, parse_csv_bytes, parse_csv_with_options, sniff_delimiter, write_csv,
    write_csv_bytes,
};

#[test]
fn strips_utf8_bom_and_sniffs_semicolon_with_brazilian_decimals() {
    let raw =
        "\u{FEFF}sku;descricao;valor;obs\r\n001;Caneta Azul;10,50;\r\n002;Papel A4;25,90;urgente";
    let doc = parse_csv(raw).unwrap();
    assert!(doc.had_bom);
    assert_eq!(doc.delimiter, b';');
    assert_eq!(
        doc.headers.as_deref(),
        Some(
            &[
                String::from("sku"),
                String::from("descricao"),
                String::from("valor"),
                String::from("obs"),
            ][..]
        )
    );
    assert_eq!(doc.rows.len(), 2);
    assert_eq!(
        doc.cell_by_header(0, "valor"),
        CsvCellLookup::Value("10,50")
    );
    assert_eq!(doc.cell_by_header(0, "obs"), CsvCellLookup::Blank);
    assert_eq!(doc.cell_by_header(0, "cnpj"), CsvCellLookup::MissingHeader);

    let from_bytes = parse_csv_bytes(raw.as_bytes()).unwrap();
    assert!(from_bytes.had_bom);
    assert_eq!(from_bytes.delimiter, b';');
    assert_eq!(from_bytes.headers, doc.headers);
}

#[test]
fn unwraps_whole_line_double_quoted_rows() {
    let single_wrapped = "\"sku,\"\"caneta\"\"\"";
    let doc = parse_csv_with_options(
        single_wrapped,
        CsvOptions {
            unwrap_whole_line_quotes: true,
            has_header: false,
            ..CsvOptions::default()
        },
    )
    .unwrap();
    assert_eq!(doc.delimiter, b',');
    assert_eq!(doc.rows.len(), 1);
    assert_eq!(doc.rows[0].fields, ["sku", "caneta"]);

    let br_wrapped = "\"item;descricao;preco\"\r\n\"001;\"\"Caneta; Azul\"\";12,50\"";
    let doc_br = parse_csv_with_options(
        br_wrapped,
        CsvOptions {
            unwrap_whole_line_quotes: true,
            ..CsvOptions::default()
        },
    )
    .unwrap();
    assert_eq!(doc_br.delimiter, b';');
    assert_eq!(
        doc_br.headers.as_deref(),
        Some(
            &[
                String::from("item"),
                String::from("descricao"),
                String::from("preco"),
            ][..]
        )
    );
    assert_eq!(doc_br.rows[0].fields, ["001", "Caneta; Azul", "12,50"]);
}

#[test]
fn preserves_single_column_quoted_value_without_false_unwrap() {
    let single_col = "notes\n\"hello, world\"";
    let doc = parse_csv(single_col).unwrap();
    assert_eq!(doc.rows.len(), 1);
    assert_eq!(doc.rows[0].fields, ["hello, world"]);
}

#[test]
fn handles_quoted_multiline_fields_and_ragged_missing_cells() {
    let input =
        "id,descricao,obs\r\n1,\"Linha 1\r\nLinha \"\"2\"\"\",\r\n2,\"Apenas duas colunas\"";
    let doc = parse_csv(input).unwrap();
    assert_eq!(doc.delimiter, b',');
    assert_eq!(doc.diagnostics.len(), 0);
    assert_eq!(doc.rows.len(), 2);
    assert_eq!(
        doc.cell_by_header(0, "descricao"),
        CsvCellLookup::Value("Linha 1\r\nLinha \"2\"")
    );
    assert_eq!(doc.cell_by_header(0, "obs"), CsvCellLookup::Blank);
    assert_eq!(doc.cell_by_header(1, "obs"), CsvCellLookup::MissingCell);
    assert_eq!(
        doc.cell_by_header(1, "inexistente"),
        CsvCellLookup::MissingHeader
    );
}

#[test]
fn tracks_broken_and_unterminated_quotes_without_panicking() {
    let broken = "a,b\nfoo\"bar,\"baz\"qux\n1,\"unterminated";
    let doc = parse_csv(broken).unwrap();
    assert_eq!(doc.rows.len(), 2);
    assert_eq!(doc.rows[0].fields, ["foo\"bar", "bazqux"]);
    assert_eq!(doc.rows[1].fields, ["1", "unterminated"]);
    assert!(
        doc.diagnostics
            .iter()
            .any(|diag| diag.code == CsvDiagnosticCode::MalformedQuote)
    );
    assert!(
        doc.diagnostics
            .iter()
            .any(|diag| diag.code == CsvDiagnosticCode::UnterminatedQuote)
    );
}

#[test]
fn writes_rfc4180_and_excel_br_and_roundtrips() {
    let rows = [
        ["sku", "descricao", "preco"],
        ["001", "Caneta, \"Azul\"", "10,50"],
        ["002", "Linha 1\nLinha 2; ok", "20,00"],
    ];

    let rfc = write_csv(&rows, CsvWriteFormat::Rfc4180);
    assert!(!rfc.starts_with('\u{FEFF}'));
    assert_eq!(sniff_delimiter(&rfc), b',');
    let parsed_rfc = parse_csv(&rfc).unwrap();
    assert_eq!(
        parsed_rfc.rows[0].fields,
        ["001", "Caneta, \"Azul\"", "10,50"]
    );
    assert_eq!(
        parsed_rfc.rows[1].fields,
        ["002", "Linha 1\nLinha 2; ok", "20,00"]
    );

    let br_bytes = write_csv_bytes(&rows, CsvWriteFormat::ExcelBr);
    assert!(br_bytes.starts_with(&[0xEF, 0xBB, 0xBF]));
    let parsed_br = parse_csv_bytes(&br_bytes).unwrap();
    assert!(parsed_br.had_bom);
    assert_eq!(parsed_br.delimiter, b';');
    assert_eq!(
        parsed_br.rows[0].fields,
        ["001", "Caneta, \"Azul\"", "10,50"]
    );
    assert_eq!(
        parsed_br.rows[1].fields,
        ["002", "Linha 1\nLinha 2; ok", "20,00"]
    );
}

#[test]
fn enforces_csv_limits_invalid_utf8_and_custom_delimiters() {
    let err_utf8 = parse_csv_bytes(&[0xFF, 0xFE]).unwrap_err();
    assert_eq!(err_utf8.code(), CsvErrorCode::InvalidUtf8);

    let err_size = parse_csv_with_options(
        "a,b,c,d,e",
        CsvOptions {
            max_bytes: 4,
            ..CsvOptions::default()
        },
    )
    .unwrap_err();
    assert_eq!(err_size.code(), CsvErrorCode::DocumentTooLarge);

    let err_cols = parse_csv_with_options(
        "a,b,c",
        CsvOptions {
            max_columns: 2,
            ..CsvOptions::default()
        },
    )
    .unwrap_err();
    assert_eq!(err_cols.code(), CsvErrorCode::TooManyColumns);

    let err_rows = parse_csv_with_options(
        "a\n1\n2",
        CsvOptions {
            max_rows: 2,
            ..CsvOptions::default()
        },
    )
    .unwrap_err();
    assert_eq!(err_rows.code(), CsvErrorCode::TooManyRows);

    let pipe_doc = parse_csv_with_options(
        "col1|col2\nv1|v2",
        CsvOptions {
            delimiter: CsvDelimiter::Custom(b'|'),
            ..CsvOptions::default()
        },
    )
    .unwrap();
    assert_eq!(pipe_doc.delimiter, b'|');
    assert_eq!(
        pipe_doc.cell_by_header(0, "col2"),
        CsvCellLookup::Value("v2")
    );

    let roundtrip = pipe_doc.to_csv(CsvWriteFormat::ExcelBr);
    assert!(roundtrip.starts_with('\u{FEFF}'));
    assert!(roundtrip.contains("col1;col2\r\nv1;v2"));

    let empty = parse_csv("").unwrap();
    assert_eq!(empty.headers, None);
    assert_eq!(empty.rows.len(), 0);
}

#[test]
#[ignore = "timing report: cargo test --release -p signature-kit-csv reports_timings -- --ignored --nocapture"]
#[expect(
    clippy::print_stderr,
    reason = "the timing report is the output of this ignored test"
)]
fn reports_timings() {
    use std::time::Instant;

    const RUNS: u32 = 50;
    let mut csv = String::from("\u{FEFF}sku;descricao;unidade;preco;obs\r\n");
    for idx in 1_u32..=2_000 {
        csv.push_str("000");
        csv.push_str(&idx.to_string());
        csv.push_str(";\"Caneta \"\"Esferogr\u{e1}fica\"\" Azul\";UN;12,50;entrega imediata\r\n");
    }

    drop(parse_csv(&csv).unwrap());
    let started = Instant::now();
    for _ in 0..RUNS {
        drop(parse_csv(&csv).unwrap());
    }
    let avg_us = started
        .elapsed()
        .as_micros()
        .checked_div(u128::from(RUNS))
        .unwrap();
    eprintln!(
        "csv parse_csv ({} bytes, 2000 rows x 5 cols): {avg_us} us (mean of {RUNS})",
        csv.len()
    );
}

#[test]
fn brazilian_rows_mix_record_endings_and_preserve_quoted_line_breaks() {
    let raw = "\u{feff}Nome;Valor\rJo\u{e3}o;12,30\n\"S\u{e3}o; \"\"Paulo\"\"\";4,20\r\n\"a\r\nb\";1,00\r\"aberto";
    let doc = parse_csv(raw).unwrap();
    assert_eq!(doc.delimiter, b';');
    assert_eq!(doc.rows[0].fields, ["Jo\u{e3}o", "12,30"]);
    assert_eq!(doc.rows[1].fields, ["S\u{e3}o; \"Paulo\"", "4,20"]);
    assert_eq!(doc.rows[2].fields, ["a\r\nb", "1,00"]);
    assert_eq!(
        doc.diagnostics.last().unwrap().code,
        CsvDiagnosticCode::UnterminatedQuote
    );
}

#[test]
fn quoted_delimiters_and_empty_fields_round_trip() {
    let options = CsvOptions {
        has_header: false,
        ..CsvOptions::default()
    };
    for fmt in [CsvWriteFormat::Rfc4180, CsvWriteFormat::ExcelBr] {
        for rows in [
            vec![vec!["S\u{e3}o Paulo, SP"]],
            vec![vec!["S\u{e3}o Paulo; SP"]],
            vec![vec!["a"], vec![""]],
            vec![vec!["a", ""]],
            vec![vec![""]],
            vec![vec!["\"a,b\";\r\nc"], vec![";\"d\""]],
            vec![vec!["", "a;b", "c,d", ""], vec!["", "", "", ""]],
        ] {
            let doc = parse_csv_with_options(&write_csv(&rows, fmt), options).unwrap();
            assert_eq!(doc.diagnostics.len(), 0);
            assert_eq!(
                doc.rows
                    .into_iter()
                    .map(|row| row.fields)
                    .collect::<Vec<_>>(),
                rows
            );
        }
    }
    assert_eq!(sniff_delimiter("\"a;b;c\""), b',');
    assert_eq!(
        parse_csv_with_options("a,", options).unwrap().rows[0].fields,
        ["a", ""]
    );
}
