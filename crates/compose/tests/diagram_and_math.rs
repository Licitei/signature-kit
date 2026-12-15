#![forbid(unsafe_code)]
use signature_kit_trace as _;

#[cfg(test)]
mod tests {
    #![allow(
        clippy::non_ascii_literal,
        clippy::panic,
        clippy::unwrap_used,
        reason = "integration tests assert concrete Unicode output and fail fast"
    )]

    use core::fmt::Write as _;
    use core::time::Duration;
    use std::env;
    use std::fs;
    use std::process::Command;
    use std::time::Instant;

    use signature_kit_compose::diagram::{self, Diagram, Direction, NodeShape, Style, TaskStatus};
    use signature_kit_compose::math::{self, Node as MathNode, Style as MathStyle};
    use signature_kit_font::sfnt::Face;
    use signature_kit_pdf_core::document::PageRequest;
    use signature_kit_pdf_core::inspection::text_limits;
    use signature_kit_pdf_core::layout::{TextOptions, document_text};

    const SANS: &[u8] =
        include_bytes!("../../../packages/engine/assets/fonts/IBMPlexSans-Regular.ttf");
    const SERIF: &[u8] =
        include_bytes!("../../../packages/engine/assets/fonts/IBMPlexSerif-Regular.ttf");

    fn assert_qpdf_valid(name: &str, bytes: &[u8]) {
        let dir = env::temp_dir().join("signature-kit-compose-tests");
        assert!(
            fs::create_dir_all(&dir).is_ok(),
            "failed to create temp dir for qpdf check"
        );
        let path = dir.join(format!("{name}.pdf"));
        assert!(fs::write(&path, bytes).is_ok(), "failed to write temp pdf");
        let status = Command::new("qpdf").arg("--check").arg(&path).output();
        let _removed = fs::remove_file(&path);
        if let Ok(output) = status {
            assert!(
                output.status.success(),
                "qpdf --check failed for {name}: {}",
                String::from_utf8_lossy(&output.stderr)
            );
        }
    }

    fn extract_text(bytes: &[u8]) -> String {
        let opts = TextOptions {
            drop_running: false,
            markdown: false,
            merge_across_pages: false,
        };
        let pages = document_text(bytes, PageRequest::Indexes(None), &text_limits(), opts);
        assert!(pages.is_ok(), "PDF text extraction failed: {pages:?}");
        pages.unwrap_or_default().join("\n")
    }

    #[test]
    fn flowchart_td_and_lr_layout_and_selectable_pdf() {
        let source = "
            %% Procurement approval workflow
            flowchart TD
                A([Publicação do Edital]) --> B[Recebimento de Propostas]
                B --> C{Habilitação OK?}
                C -->|Sim| D[Homologação]
                C -.->|Não| E[Inabilitação]
                E ==> B
        ";
        let parsed = diagram::parse(source);
        assert!(parsed.is_ok(), "flowchart parse failed: {parsed:?}");
        let Ok(Diagram::Flowchart(flow)) = parsed else {
            panic!("expected flowchart");
        };
        assert_eq!(flow.direction, Direction::TopDown);
        assert_eq!(flow.nodes.len(), 5);
        assert_eq!(flow.edges.len(), 5);
        assert_eq!(
            flow.nodes.first().map(|node| node.shape),
            Some(NodeShape::Rounded)
        );
        assert_eq!(
            flow.nodes.get(2).map(|node| node.shape),
            Some(NodeShape::Diamond)
        );

        let face = Face::parse(SANS);
        assert!(face.is_some());
        let style = Style::default();
        let bytes = diagram::render_pdf(source, face.as_ref(), style).unwrap();
        assert!(bytes.starts_with(b"%PDF-1.7"));
        assert_qpdf_valid("flowchart_td", &bytes);

        let extracted = extract_text(&bytes);
        for needle in [
            "Publicação do Edital",
            "Recebimento de Propostas",
            "Habilitação OK?",
            "Homologação",
            "Sim",
            "Não",
        ] {
            assert!(
                extracted.contains(needle),
                "expected selectable text '{needle}' in:\n{extracted}"
            );
        }

        let lr_bytes = diagram::render_pdf(
            "graph LR\n  Start(Start) --> Mid[Validate] --> End[Sign]",
            None,
            style,
        )
        .unwrap();
        assert_qpdf_valid("flowchart_lr_type1", &lr_bytes);
        let lr_text = extract_text(&lr_bytes);
        assert!(lr_text.contains("Validate"));
        assert!(lr_text.contains("Sign"));
    }

    #[test]
    fn sequence_diagram_layout_and_selectable_pdf() {
        let source = "
            sequenceDiagram
                participant L as Licitante
                participant P as Portal PNCP
                participant C as Comissão
                L->>+P: Enviar Proposta
                P->>+C: Encaminhar Documentos
                C-->>-P: Ata de Julgamento
                P-->>-L: Resultado Final
                Note over L,C: Prazo Recursal 3 dias úteis
                L->L: Arquivar Comprovante
        ";
        let face = Face::parse(SANS);
        assert!(face.is_some());
        let style = Style::default();
        let bytes = diagram::render_pdf(source, face.as_ref(), style).unwrap();
        assert_qpdf_valid("sequence_diagram", &bytes);

        let extracted = extract_text(&bytes);
        for needle in [
            "Licitante",
            "Portal PNCP",
            "Comissão",
            "Enviar Proposta",
            "Ata de Julgamento",
            "Prazo Recursal",
        ] {
            assert!(
                extracted.contains(needle),
                "expected selectable text '{needle}' in:\n{extracted}"
            );
        }
    }

    #[test]
    fn gantt_diagram_procurement_schedule_and_selectable_pdf() {
        let source = "
            gantt
                title Cronograma da Licitação 2026
                dateFormat YYYY-MM-DD
                section Fase Interna
                Estudo Técnico       :done, etp, 2026-04-01, 10d
                Termo de Referência  :done, tr, after etp, 2w
                section Fase Externa
                Publicação do Edital :milestone, pub, after tr, 0d
                Recebimento Propostas:active, prop, after pub, 15d
                Sessão Pública       :crit, sess, after prop, 3d
        ";
        let parsed = diagram::parse(source);
        assert!(parsed.is_ok(), "gantt parse failed: {parsed:?}");
        let Ok(Diagram::Gantt(gantt)) = parsed else {
            panic!("expected gantt");
        };
        assert_eq!(gantt.sections.len(), 2);
        assert_eq!(gantt.tasks.len(), 5);
        assert_eq!(
            gantt.tasks.get(2).map(|task| task.status),
            Some(TaskStatus::Milestone)
        );
        assert_eq!(
            gantt.tasks.get(4).map(|task| task.status),
            Some(TaskStatus::Critical)
        );

        let face = Face::parse(SANS);
        assert!(face.is_some());
        let style = Style::default();
        let bytes = diagram::render_pdf(source, face.as_ref(), style).unwrap();
        assert_qpdf_valid("gantt_procurement", &bytes);

        let extracted = extract_text(&bytes);
        for needle in [
            "Cronograma da Licitação 2026",
            "Fase Interna",
            "Estudo Técnico",
            "Sessão Pública",
            "2026-04-01",
        ] {
            assert!(
                extracted.contains(needle),
                "expected selectable text '{needle}' in:\n{extracted}"
            );
        }
    }

    #[test]
    fn diagram_rejects_unsupported_types_and_node_limit() {
        let err = diagram::parse("pie title Budget\n  \"Civil\" : 60\n  \"IT\" : 40").unwrap_err();
        assert!(
            err.reason.contains("Unsupported Mermaid diagram type"),
            "unexpected error: {}",
            err.reason
        );

        let _empty = diagram::parse("").unwrap_err();

        let mut huge = String::from("flowchart TD\n");
        for idx in 0..=diagram::MAX_FLOW_NODES {
            let next = idx.saturating_add(1);
            let _line = writeln!(huge, "  N{idx}[Node {idx}] --> N{next}[Node {next}]");
        }
        let _limited = diagram::parse(&huge).unwrap_err();
    }

    #[test]
    fn math_8_node_ast_and_contract_formulas_selectable_pdf() {
        let reajuste = r"P = P_0 \cdot \frac{I}{I_0}";
        let Ok(MathNode::Row(items)) = math::parse(reajuste) else {
            panic!("expected row AST");
        };
        assert!(
            items
                .iter()
                .any(|node| matches!(node, MathNode::Fraction { .. })),
            "expected Fraction node"
        );
        assert!(
            items
                .iter()
                .any(|node| matches!(node, MathNode::Scripts { .. })),
            "expected Scripts node"
        );

        let face = Face::parse(SERIF);
        assert!(face.is_some());

        let bdi = r"\text{BDI} = \left(\frac{(1 + AC + S + R + G)(1 + DF)(1 + L)}{1 - I} - 1\right) \times 100\%";
        let bdi_bytes =
            math::render_pdf(bdi, MathStyle::Display, 14.0_f64, face.as_ref(), 12.0_f64).unwrap();
        assert_qpdf_valid("math_bdi", &bdi_bytes);
        let bdi_text = extract_text(&bdi_bytes);
        assert!(bdi_text.contains("BDI"), "missing BDI in: {bdi_text}");
        assert!(bdi_text.contains('×'), "missing × in: {bdi_text}");

        let rich = r"\sum_{i=1}^{n} \alpha_i \cdot \sqrt[3]{\beta_i^2 + \gamma} \le \int_{0}^{\infty} \Omega \, dt \approx \pm \Delta \neq \pi \div 2";
        let rich_node = math::parse(rich).unwrap();
        let display_layout =
            math::layout(&rich_node, MathStyle::Display, 14.0_f64, face.as_ref()).unwrap();
        let inline_layout =
            math::layout(&rich_node, MathStyle::Inline, 14.0_f64, face.as_ref()).unwrap();
        assert!(
            display_layout.height() > inline_layout.height(),
            "display style ({}) should be taller than inline ({})",
            display_layout.height(),
            inline_layout.height()
        );

        let rich_bytes = display_layout
            .to_pdf_document(face.as_ref(), 12.0_f64)
            .unwrap();
        assert_qpdf_valid("math_rich_unicode", &rich_bytes);
        let rich_text = extract_text(&rich_bytes);
        for sym in [
            '∑', 'α', 'β', 'γ', '≤', '∫', '∞', 'Ω', '≈', '±', 'Δ', '≠', 'π', '÷',
        ] {
            assert!(
                rich_text.contains(sym),
                "expected selectable Unicode symbol '{sym}' in: {rich_text}"
            );
        }

        let matrix_tex = r"M = \begin{pmatrix} \alpha & \beta \\ \gamma & \delta \end{pmatrix} + \begin{bmatrix} 1 & 0 \\ 0 & 1 \end{bmatrix}";
        let matrix_bytes = math::render_pdf(
            matrix_tex,
            MathStyle::Display,
            14.0_f64,
            face.as_ref(),
            12.0_f64,
        )
        .unwrap();
        assert_qpdf_valid("math_matrix", &matrix_bytes);
        let matrix_text = extract_text(&matrix_bytes);
        for sym in ['M', 'α', 'β', 'γ', 'δ'] {
            assert!(
                matrix_text.contains(sym),
                "missing '{sym}' in: {matrix_text}"
            );
        }

        let fallback_bytes =
            math::render_pdf(reajuste, MathStyle::Inline, 12.0_f64, None, 8.0_f64).unwrap();
        assert_qpdf_valid("math_fallback_type1", &fallback_bytes);
    }

    #[test]
    fn math_rejects_malformed_tex() {
        for bad in [
            "",
            r"\frac{1}",
            r"\left( a + b",
            r"\begin{unknown} 1 \end{unknown}",
            r"\begin{pmatrix} 1 & 2 \end{bmatrix}",
            "{a + b",
            "^2",
        ] {
            let _err = math::parse(bad).unwrap_err();
        }
    }

    #[test]
    fn layout_timings_are_fast() {
        let face_sans = Face::parse(SANS);
        let face_serif = Face::parse(SERIF);
        let style = Style::default();

        let flow_src = "flowchart TD\n A[Start] --> B{Check}\n B -->|Yes| C[Approve]\n B -->|No| D[Reject]\n C --> E([Done])";
        let seq_src =
            "sequenceDiagram\n A->>+B: Request\n B->>+C: Verify\n C-->>-B: OK\n B-->>-A: Signed";
        let gantt_src = "gantt\n title Schedule\n dateFormat YYYY-MM-DD\n section Phase 1\n Draft :done, d1, 2026-01-01, 10d\n Review :active, r1, after d1, 5d\n Publish :milestone, m1, after r1, 0d";
        let math_src = r"\text{BDI} = \left(\frac{(1 + AC + S + R + G)(1 + DF)(1 + L)}{1 - I} - 1\right) \times 100\%";

        let diag = diagram::parse(flow_src).unwrap();
        let ops = diagram::layout(&diag, face_sans.as_ref(), style)
            .unwrap()
            .to_pdf_ops(10.0_f64, 10.0_f64, "F1");
        assert!(ops.contains("BT /F1") && ops.contains("Tj ET"));

        let math_ast = math::parse(math_src).unwrap();
        let math_ops = math::layout(&math_ast, MathStyle::Display, 14.0_f64, face_serif.as_ref())
            .unwrap()
            .to_pdf_ops(10.0_f64, 20.0_f64, "F1");
        assert!(math_ops.contains("BT /F1") && math_ops.contains("Tj ET"));

        let iters = 200_u32;
        let start_flow = Instant::now();
        for _ in 0..iters {
            let parsed = diagram::parse(flow_src).unwrap();
            let _laid = diagram::layout(&parsed, face_sans.as_ref(), style).unwrap();
        }
        let flow_per = start_flow.elapsed() / iters;

        let start_seq = Instant::now();
        for _ in 0..iters {
            let parsed = diagram::parse(seq_src).unwrap();
            let _laid = diagram::layout(&parsed, face_sans.as_ref(), style).unwrap();
        }
        let seq_per = start_seq.elapsed() / iters;

        let start_gantt = Instant::now();
        for _ in 0..iters {
            let parsed = diagram::parse(gantt_src).unwrap();
            let _laid = diagram::layout(&parsed, face_sans.as_ref(), style).unwrap();
        }
        let gantt_per = start_gantt.elapsed() / iters;

        let start_math = Instant::now();
        for _ in 0..iters {
            let ast = math::parse(math_src).unwrap();
            let _laid =
                math::layout(&ast, MathStyle::Display, 14.0_f64, face_serif.as_ref()).unwrap();
        }
        let math_per = start_math.elapsed() / iters;

        let budget = if cfg!(debug_assertions) {
            Duration::from_millis(20)
        } else {
            Duration::from_millis(1)
        };
        assert!(flow_per < budget, "flowchart layout too slow: {flow_per:?}");
        assert!(seq_per < budget, "sequence layout too slow: {seq_per:?}");
        assert!(gantt_per < budget, "gantt layout too slow: {gantt_per:?}");
        assert!(math_per < budget, "math layout too slow: {math_per:?}");
    }
}
