---
packages:
  "@signature-kit/engine":
    replay:
      - exit-prerelease(npm:@signature-kit/engine)
---

## Typography and document structure in composed PDFs

Composed PDFs now hyphenate Portuguese and English with embedded Liang patterns (never inside URLs, e-mails, CPF, CNPJ or numbers, which also never break at their own hyphens; long URLs break only after a path slash) and justify paragraphs with Knuth–Plass optimal line breaking when `textWrap: "pretty"` is set. Fonts apply GSUB ligatures (opt-in with `fontVariantLigatures: "common-ligatures"`), tabular, proportional, oldstyle and lining figures and small caps when the face has them, with ToUnicode mappings that keep extracted text correct. New nodes and inlines add balanced multi-column flow, footnotes on the page of their reference, automatic tables of contents with real page numbers, bookmarks, internal links, page references, AcroForm text and checkbox fields, embedded file attachments and subject, keywords and language metadata. The `pdf-ui` vocabulary gains `heading`, `toc`, `footnote`, `pageRef`, `leader`, `columns`, `mark`, `textField`, `checkbox` and `hyphen`.

Every typography feature is opt-in in the document. Documents that use none of them keep running on the base `compose.wasm`, which does not grow. Documents that use one of them load `compose-full.wasm` on demand. The same module also carries charts, SVG and codes. The base and signing engines reject typography features with a typed `ComposeError`.
