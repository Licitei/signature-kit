# Auto-placement evaluation corpus

A fully synthetic, labeled set of PDFs for evaluating automatic signature placement on third-party PDFs: Brazilian contracts, procurement minutes, declarations and similar documents. Every name, company, CPF/CNPJ (checksum-valid but random), agency and clause is invented. No real personal or procurement document is used.

Output: `packages/engine/__tests__/fixtures/auto-placement/` (`<category>/<name>.pdf` + `manifest.json`).

## Regenerate

```sh
tooling/auto-placement-corpus/generate.sh            # full rebuild + validation
tooling/auto-placement-corpus/generate.sh --only rotated/   # rebuild a subset, then validate everything
```

On the shared machine, wrap it: `resource-run --cpu 4 --mem 4G tooling/auto-placement-corpus/generate.sh`.

The script creates a venv at `~/.cache/ci-tmp/auto-placement-corpus/venv` (override the base with `AUTO_PLACEMENT_BASE`) from `requirements.txt` if it does not exist, writes intermediate files to `~/.cache/ci-tmp/auto-placement-corpus/work`, runs `generate.py` and then `validate.py`. A full rebuild takes about a minute and deletes the old category directories first.

Tool versions used for the committed corpus:

| Tool                                                                      | Version                                                                   |
| ------------------------------------------------------------------------- | ------------------------------------------------------------------------- |
| Python                                                                    | 3.14.10                                                                   |
| LibreOffice (`/usr/bin/soffice --headless`)                               | 26.8.3.1                                                                  |
| Google Chrome (`/usr/bin/google-chrome-stable --headless --print-to-pdf`) | 158.0.8127.88                                                             |
| reportlab / python-docx / pypdf / pdfplumber / Pillow / numpy             | 5.1.3 / 1.2.0 / 7.3.1 / 0.11.11 / 13.0.0 / 2.5.5 (see `requirements.txt`) |
| poppler (`pdftotext`, `pdftoppm`)                                         | 26.11.0                                                                   |
| qpdf                                                                      | 12.4.3                                                                    |
| Fonts                                                                     | Liberation Sans/Serif/Mono (system), PDF standard 14                      |

The document content and labels are deterministic: every document has its own seeded RNG. The PDF bytes are not: Chrome and LibreOffice embed creation dates, and a different renderer version can move text. That is why labels are always measured from the produced PDFs and never copied from generator constants.

## Files

- `content.py`: fake data (names, CPF/CNPJ with check digits, cities, clauses).
- `model.py`: page sizes and the text printed under each signature line.
- `render_reportlab.py`, `render_html.py` (Chrome), `render_docx.py` (python-docx → LibreOffice): one renderer per source.
- `post.py`: `/Rotate` via qpdf, sideways pages (portrait MediaBox + `/Rotate` with content drawn upright on display), empty `/Sig` widgets (pypdf), hand-written PDF objects, simulated scans (pdftoppm → noise/skew with Pillow → image-only PDF).
- `measure.py`: the labeler. It finds each signer's anchor text (the first line printed under the signature line) with `pdftotext -bbox-layout`, finds the nearest horizontal stroke above it with pdfplumber (lines, thin rects and flat curves) or an underscore run from pdftotext, and grows the stamp rect up to 70 pt, clipped below the lowest word above it. Tables use the ruled cell edges, partial scans use the image placement boxes, and `no-anchor` documents use the text extent of the last page.
- `generate.py`: all document specs (one function block per category), the pipeline and `manifest.json`.
- `validate.py`: independent checks (does not import `measure.py`).

## Manifest

```jsonc
{
  "file": "<category>/<name>.pdf",
  "category": "...",
  "source": "libreoffice|chrome|reportlab|handwritten|scan",
  "signers": [{ "name"?: "...", "document"?: "...", "role"?: "..." }],
  "expected": [{ "signer": 0, "page": 0, "line"?: [x0, y0, x1, y1], "rect": [x0, y0, x1, y1], "field"?: "..." }],
  "rubrics": false,
  "expectWarning"?: true,
  "notes"?: "..."
}
```

- Coordinates are PDF default user space of the page: unrotated, origin bottom-left, the MediaBox space. All MediaBoxes start at `0 0`. For `/Rotate` pages the labels are still unrotated user-space coordinates. On the sideways `rotated` pages the signature line is therefore a thin vertical box.
- `signers` is the input a caller would provide. Its order is often shuffled relative to document order. Each entry reveals one of: full data, name only, a partial name (first + last word, e.g. "Maria Souza" for "MARIA APARECIDA DE SOUZA"), document only (masked as printed or raw digits), role only (only when roles are unique and printed), name + role, or nothing. `name` is omitted when the signer is identified some other way. An entry `{}` means the caller knows nothing about the signer, and the expectation is document order (top-to-bottom, left-to-right).
- `expected[].line` is the signature stroke the signer must sign on. For tables it is the bottom rule of the signer's `Assinatura` cell. `rect` is the ideal stamp region:
  - line documents: the line span, from the line top up to 70 pt, clipped below any text above;
  - tables: the cell interior;
  - `/Sig` fields: the field `/Rect` (with `field` naming it);
  - `no-anchor` and partial scans: the whole acceptable blank region after the last content on the last page.
- `expectWarning: true` means no confident placement is possible: full-page raster scans, and one `no-anchor` document whose last page is filled down to the margin. Those entries have `expected: []`.
- `rubrics: true` marks documents that ask for initials on every page (rubric clause and/or a `Rubricas: ____ ____` footer, which is also a decoy line).

## Categories

| Category           | What varies                                                                                                                                                                     |
| ------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `docx-libreoffice` | Underscore paragraphs, paragraph bottom borders, table-cell top borders; 1–2 columns; one 8-page contract                                                                       |
| `chrome-print`     | `border-top` rules (thin filled rects), `<hr>`, inline SVG lines, underscores; CSS grid/flex columns; A4/Letter/Legal                                                           |
| `reportlab`        | `canvas.line`, filled thin rects, dashed lines, underscores; standard-14 and embedded TTF fonts; rubric footers                                                                 |
| `path-lines`       | Vector strokes only (no underscore anywhere), name + CPF/CNPJ + role under each line                                                                                            |
| `text-lines`       | Underscore runs only                                                                                                                                                            |
| `two-column`       | CSS columns, Word section columns, ReportLab two-frame pages                                                                                                                    |
| `mid-page`         | Signature block mid-page, followed by an annex running onto later pages                                                                                                         |
| `signature-table`  | Ruled `Nome / (Cargo/Função) / CPF / Assinatura` tables, header repeated across pages                                                                                           |
| `side-by-side`     | 2–3 columns: CONTRATANTE / CONTRATADA / interveniente, then witnesses                                                                                                           |
| `br-roles`         | Pregoeiro(a), Equipe de apoio, Representante legal, Testemunha; `Local e data` / `____ de ________ de 2026` decoy lines                                                         |
| `rotated`          | `/Rotate` 90/180/270 on content upright in user space, landscape MediaBoxes, sideways pages upright on display                                                                  |
| `sig-fields`       | Empty `/Sig` widgets over lines, in table cells, in a reserved box away from any line, hand-written PDFs; decoy lines                                                           |
| `scanned`          | Full-page raster scans (`expectWarning`), and image-only pages whose last page carries the content as 1–4 image strips on a white page (expected = blank area below the images) |
| `mixed`            | Digital contract pages followed by a scanned annex page                                                                                                                         |
| `no-anchor`        | Declarations with no signature line (expected = blank area at the end of the last page)                                                                                         |

## Validation (`validate.py`)

For every manifest entry:

- the file exists, category, source and directory agree, and each signer has exactly one expectation (except `expectWarning`);
- `line` and `rect` lie on the page, `line` is thin, and `rect` is at least 30×12 pt;
- `rect` intersects no `pdftotext -bbox` word box (the underscore run forming the line itself is excepted). Words come from a copy with `/Rotate` reset to 0, so the check happens in user space;
- text sits directly below the line (in reading direction; sideways pages are checked in display space after mapping through `/Rotate`) or, for tables, in the same row. Every revealed name token, document digit string and role token is printed there;
- `field` exists on that page as an empty `/Sig` widget with exactly that `/Rect`;
- rendering the page with `pdftoppm` (144 dpi) shows the `rect` interior blank (≤0.2% dark pixels) and ink along at least 50% of the `line`. This also checks the user-space → display mapping for rotated pages;
- full-page scans have no text layer, every category has at least 5 documents (`mixed` at least 3), the PDF set matches the manifest, and the total size stays under 6 MB.
