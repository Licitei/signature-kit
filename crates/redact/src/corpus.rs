#[cfg(test)]
mod tests {
    use std::fs;
    use std::path::PathBuf;

    use crate::redact::{PageRedaction, RedactionRequest, redact};
    use signature_kit_pdf_core::document::{Document, decode_text_string, inspect};
    use signature_kit_pdf_core::failure::FailureCode;
    use signature_kit_pdf_core::inspection::{InspectOptions, Limits};
    use signature_kit_pdf_core::object::{ObjRef, Object, Resolver as _};
    use signature_kit_pdf_core::syntax::{ContentLexer, Operand};

    fn fixtures() -> PathBuf {
        PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("tests/fixtures/redaction")
    }

    fn collect_strings(object: &Object, found: &mut Vec<Vec<u8>>) {
        match object {
            Object::String(bytes) => {
                found.push(bytes.clone());
                found.push(decode_text_string(bytes).into_bytes());
            }
            Object::Name(bytes) => found.push(bytes.clone()),
            Object::Array(items) => {
                for item in items {
                    collect_strings(item, found);
                }
            }
            Object::Dict(_) | Object::Stream(_) => {
                for (key, value) in &object.as_dict().unwrap().entries {
                    found.push(key.clone());
                    collect_strings(value, found);
                }
            }
            Object::Bool(_)
            | Object::Integer(_)
            | Object::Null
            | Object::Real(_)
            | Object::Ref(_) => {}
        }
    }

    fn append_shown(operand: &Operand<'_>, shown: &mut Vec<u8>) {
        let mut scratch = Vec::new();
        if let Some(bytes) = operand.string(&mut scratch) {
            shown.extend_from_slice(bytes);
        } else if let Operand::Array(items) = operand {
            for item in items {
                append_shown(item, shown);
            }
        }
    }

    fn shown_strings(data: &[u8]) -> Vec<u8> {
        let mut shown = Vec::new();
        let mut operands = Vec::new();
        let mut lexer = ContentLexer::new(data);
        while let Some(Ok(_)) = lexer.operator(&mut operands, 4_096) {
            for operand in &operands {
                append_shown(operand, &mut shown);
            }
            drop(lexer.take_inline_image());
        }
        shown
    }

    fn recoverable(bytes: &[u8]) -> Vec<Vec<u8>> {
        let document = Document::open(bytes, &Limits::default()).unwrap();
        let mut found = vec![bytes.to_vec()];
        for number in 0..u32::try_from(document.object_count()).unwrap() {
            let object = document
                .load(ObjRef {
                    generation: 0,
                    number,
                })
                .unwrap();
            collect_strings(&object, &mut found);
            if let Some(stream) = object.as_stream()
                && let Ok(data) = document.stream_data(stream)
            {
                found.push(shown_strings(&data));
                found.push(data);
            }
        }
        found
    }

    fn contains(haystacks: &[Vec<u8>], needle: &str) -> bool {
        haystacks.iter().any(|bytes| {
            bytes
                .windows(needle.len())
                .any(|window| window == needle.as_bytes())
        })
    }

    fn targets(field: &str) -> Vec<PageRedaction> {
        field
            .split(';')
            .map(|part| {
                let (page, rect) = part.split_once(':').unwrap_or(("0", part));
                let values: Vec<f64> = rect.split(' ').map(|side| side.parse().unwrap()).collect();
                PageRedaction {
                    page_index: page.parse().unwrap(),
                    rects: vec![values.try_into().unwrap()],
                }
            })
            .collect()
    }

    fn case_problems(fields: &[&str]) -> Vec<String> {
        let &[name, finding, rect_field, expect, secrets, keeps, _] = fields else {
            return vec![format!("malformed case: {fields:?}")];
        };
        let label = format!("{finding} {name}");
        let pdf = fs::read(fixtures().join(name)).unwrap();
        let source = recoverable(&pdf);
        let request = RedactionRequest {
            targets: targets(rect_field),
            ..RedactionRequest::default()
        };
        let mut problems = Vec::new();
        for part in secrets.split('|') {
            if !expect.contains("unsupported") && !contains(&source, part) {
                problems.push(format!("{label}: source does not contain {part}"));
            }
        }
        let expected = match expect {
            "ok" => None,
            "invalidPdf" => Some(FailureCode::InvalidPdf),
            "limitExceeded" => Some(FailureCode::LimitExceeded),
            "unsupportedFeature" => Some(FailureCode::UnsupportedFeature),
            _ => return vec![format!("{label}: unknown expectation {expect}")],
        };
        let report = match (redact(&pdf, &request, &Limits::default()), expected) {
            (Err(failure), Some(code)) if failure.code == code => return problems,
            (Err(failure), _) => {
                problems.push(format!("{label}: failed with {failure:?}"));
                return problems;
            }
            (Ok(report), Some(_)) => {
                problems.push(format!("{label}: returned Ok instead of {expect}"));
                report
            }
            (Ok(report), None) => report,
        };
        let output = recoverable(&report.bytes);
        for part in secrets.split('|') {
            if contains(&output, part) {
                problems.push(format!("{label}: leaked {part}"));
            }
        }
        for part in keeps.split('|').filter(|part| !part.is_empty()) {
            if !contains(&output, part) {
                problems.push(format!("{label}: lost {part}"));
            }
        }
        let options = InspectOptions {
            text: true,
            ..InspectOptions::default()
        };
        if let Err(failure) = inspect(&report.bytes, &options, &Limits::default()) {
            problems.push(format!("{label}: output is unreadable: {failure:?}"));
        }
        problems
    }

    #[test]
    fn redaction_corpus_leaves_no_secret_in_the_output() {
        let manifest = fs::read_to_string(fixtures().join("cases.tsv")).unwrap();
        let cases: Vec<Vec<&str>> = manifest
            .lines()
            .skip(1)
            .map(|line| line.split('\t').collect())
            .collect();
        assert_ne!(cases.len(), 0);
        let problems: Vec<String> = cases
            .iter()
            .flat_map(|fields| case_problems(fields))
            .collect();
        assert!(problems.is_empty(), "\n{}", problems.join("\n"));
    }
}
