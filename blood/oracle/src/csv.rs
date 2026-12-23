use crate::alloc_abi::Writer;
use crate::{Codes, Cursor, put_text, put_u32};
use signature_kit_csv::{
    CsvDelimiter, CsvDiagnosticCode, CsvOptions, CsvWriteFormat, parse_csv_bytes_with_options,
    write_csv_bytes,
};

fn invalid() -> Codes {
    vec!["Malformed parser request"]
}

fn limit(input: &mut Cursor<'_>, default: usize) -> Result<usize, Codes> {
    Ok(match input.u32()? {
        u32::MAX => default,
        value => value as usize,
    })
}

fn strings(out: &mut Writer, items: &[String]) {
    put_u32(out, items.len() as u32);
    for item in items {
        put_text(out, item.as_bytes());
    }
}

pub(crate) fn run(operation: u32, input: Cursor<'_>, out: &mut Writer) -> Result<(), Codes> {
    match operation {
        1 => parse(input, out),
        7 => write(input, out),
        _ => Err(invalid()),
    }
    .map_err(|codes| if codes == crate::malformed() { invalid() } else { codes })
}

fn parse(mut input: Cursor<'_>, out: &mut Writer) -> Result<(), Codes> {
    let defaults = CsvOptions::default();
    let options = CsvOptions {
        delimiter: match input.u32()? {
            0 => CsvDelimiter::Auto,
            44 => CsvDelimiter::Comma,
            59 => CsvDelimiter::Semicolon,
            9 => CsvDelimiter::Tab,
            _ => return Err(invalid()),
        },
        has_header: input.u32()? != 0,
        max_bytes: limit(&mut input, defaults.max_bytes)?,
        max_rows: limit(&mut input, defaults.max_rows)?,
        max_columns: limit(&mut input, defaults.max_columns)?,
        ..defaults
    };
    let doc = parse_csv_bytes_with_options(input.rest()?, options)
        .map_err(|error| vec![error.code().as_str()])?;
    put_u32(out, u32::from(doc.delimiter));
    put_u32(out, u32::from(doc.had_bom));
    put_u32(out, u32::from(doc.headers.is_some()));
    if let Some(headers) = doc.headers {
        strings(out, &headers);
    }
    put_u32(out, doc.rows.len() as u32);
    for row in doc.rows {
        strings(out, &row.fields);
    }
    put_u32(out, doc.diagnostics.len() as u32);
    for item in doc.diagnostics {
        put_text(
            out,
            match item.code {
                CsvDiagnosticCode::MalformedQuote => b"malformedQuote",
                CsvDiagnosticCode::UnterminatedQuote => b"unterminatedQuote",
                _ => return Err(invalid()),
            },
        );
        put_u32(out, item.row as u32);
        put_u32(out, item.column as u32);
    }
    Ok(())
}

fn write(mut input: Cursor<'_>, out: &mut Writer) -> Result<(), Codes> {
    let format = match input.u32()? {
        0 => CsvWriteFormat::Rfc4180,
        1 => CsvWriteFormat::ExcelBr,
        _ => return Err(invalid()),
    };
    let mut rows = Vec::new();
    for _ in 0..input.u32()? {
        let mut fields = Vec::new();
        for _ in 0..input.u32()? {
            fields.push(core::str::from_utf8(input.bytes()?).map_err(|_utf8| invalid())?);
        }
        rows.push(fields);
    }
    input.finish()?;
    out.bytes(&write_csv_bytes(&rows, format));
    Ok(())
}
