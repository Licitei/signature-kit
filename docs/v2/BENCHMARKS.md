# SignatureKit v2 — Public Conformance & Benchmarks

All numbers in this report come from real executions of SignatureKit v2's zero-dependency Rust crates (`crates/x509`, `crates/der`, `crates/crypto`, `crates/pdf`, `crates/zip`) and WebCrypto verification path against public, permissively licensed industry conformance suites and corpora.

## Environment & Pinned Upstream Corpora

- **Host**: Linux x86_64 (14-core / 28-thread workstation, 62 GiB RAM), Rust `1.92` (`--release`, LTO + single codegen unit), Bun `1.4.3`, Python `3.13` (`evaluator.py` via `uv`).
- **Cache directory**: `~/.cache/signature-kit-bench/` (never committed to git).
- **Reproduce**:

```sh
bun tooling/bench/run-conformance.ts --fetch --suite all
```

| Suite | Upstream Repository | License | Pinned Commit |
| --- | --- | --- | --- |
| X.509 Path Conformance | `C2SP/x509-limbo` | Apache-2.0 | `068418658109075319b041766881190bc9e0c813` |
| Crypto / DER Vectors | `C2SP/wycheproof` | Apache-2.0 | `c0cfeee0654850a5f407628a00381e6e685227cd` |
| PDF Torture (SafeDocs) | `pdf-association/safedocs` | Apache-2.0 | `68f730ab8c39204844112c499c5707b79878533b` |
| PDF Cabinet of Horrors | `openpreserve/format-corpus` | CC0-1.0 | `366f068cec399d0cdfd61fa473de3ab6dc858098` |
| QPDF Torture Suite | `qpdf/qpdf` (`qpdf/qtest/qpdf`) | Apache-2.0 | `ef1d5e746fff340928cbc8ee4dffe82074abbbc7` |
| PDF → Markdown Benchmark | `opendataloader-project/opendataloader-bench` | Apache-2.0 | `7af1d8f4d0c09f51ea1a5c6ba5f66e993286d109` |

---

## 1. `C2SP/x509-limbo` — RFC 5280 Path Validation (9,807 cases)

Runner: `crates/x509/examples/limbo.rs` exercising `Certificate::parse`, `path::build_with_usage_millis`, `CertificateList::parse`, and the crate's supported algorithm/key & CRL scope checks.

### Results by Namespace (After Fixes)

| Namespace | Total | Expected Pass | Expected Fail | Pass OK | Reject OK | False-Accept | Conservative Reject |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| `cve` | 3 | 1 | 2 | 1 | 2 | **0** | 0 |
| `invalid` | 1 | 0 | 1 | 0 | 1 | **0** | 0 |
| `online` | 14 | 14 | 0 | 14 | 0 | **0** | 0 |
| `pathological` | 11 | 1 | 10 | 1 | 10 | **0** | 0 |
| `rfc9881` (ML-DSA) | 6 | 3 | 3 | 0 | 3 | **0** | 3 |
| `pathlen` | 13 | 9 | 4 | 9 | 2 | 2 | 0 |
| `rfc5280` | 130 | 36 | 94 | 19 | 78 | 16 | 17 |
| `webpki` | 57 | 7 | 50 | 5 | 9 | 41 | 2 |
| `bettertls` | 9,572 | 865 | 8,707 | 84 | 8,621 | 86 | 781 |
| **TOTAL** | **9,807** | **936** | **8,871** | **133** | **8,726** | **145** | **803** |

### Real RFC 5280 Bugs Caught & Fixed in `crates/x509`

Running `x509-limbo` uncovered **8 real RFC 5280 structural / constraint violations** (cutting `rfc5280` false-accepts from **25 → 16** and `webpki` from **46 → 41** with zero regressions on ICP-Brasil or OpenSSL fixtures). All are now fixed with regression tests in `crates/x509/src/tests.rs`:

1. **Critical `AuthorityKeyIdentifier` (RFC 5280 §4.2.1.1)** — `rfc5280::aki::critical-aki`: rejected in `crates/x509/src/extensions.rs`.
2. **Critical `SubjectKeyIdentifier` (RFC 5280 §4.2.1.2)** — rejected in `crates/x509/src/extensions.rs`.
3. **Critical `AuthorityInfoAccess` (RFC 5280 §4.2.2.1)** — `rfc5280::ee-critical-aia-invalid`: rejected in `crates/x509/src/extensions.rs`.
4. **Empty `ExtendedKeyUsage` sequence (RFC 5280 §4.2.1.12)** — `rfc5280::eku::ee-eku-empty`: rejected in `crates/x509/src/extensions.rs`.
5. **Non-critical `PolicyConstraints` (RFC 5280 §4.2.1.11)** — `rfc5280::pc::ica-noncritical-pc`: rejected in `crates/x509/src/extensions.rs` (critical `PolicyConstraints` continues to fail closed as `UnsupportedExtension`).
6. **`KeyUsage.keyCertSign` without `BasicConstraints.cA=TRUE` (RFC 5280 §4.2.1.9)** — `rfc5280::leaf-ku-keycertsign`: rejected in `crates/x509/src/certificate.rs`.
7. **`NameConstraints` on a non-CA / end-entity certificate (RFC 5280 §4.2.1.10)** — `rfc5280::nc::not-allowed-in-ee-noncritical`: previously only checked on issuers in `path.rs`, now rejected on non-CA certificates in `crates/x509/src/certificate.rs`.
8. **Empty `subject` without a critical `SubjectAltName` (RFC 5280 §4.2.1.6)** — `rfc5280::san::noncritical-with-empty-subject`: rejected in `crates/x509/src/certificate.rs`.
9. **Critical `CRLNumber` extension (RFC 5280 §5.2.3)** — `rfc5280::crl::crlnumber-critical`: rejected in `crates/x509/src/crl.rs`.

### Honest Accounting of Remaining Non-Zero Counts

- **Remaining 16 `rfc5280` false-accepts**:
  - 2 cryptographic signature checks (`crl-invalid-signature`, `crl-wrong-signing-key`) — `crates/x509` emits `SignatureCheck` descriptors verified by TypeScript WebCrypto (`effect/crypto`).
  - 4 TLS/WebPKI hostname & EKU checks (`ee-wrong-eku`, `underscore-dns`, `ip-in-dns`, `ca-as-leaf-wrong-san`) — outside document-signing path building scope.
  - 3 `pedantic-serial-number` (`too-long`, `zero`, `negative`) and 1 `root-non-critical-basic-constraints` — intentionally tolerated for legacy CA interoperability.
  - 5 optional AKI/SKI presence checks (`leaf-missing-aki`, `intermediate-missing-aki`, `cross-signed-root-missing-aki`, `root-missing-ski`, `intermediate-missing-ski`) and 1 `crlnumber-missing` — intentionally allowed for legacy / minimal certificates.
- **Remaining 2 `pathlen` false-accepts**: `max-chain-depth-0-exhausted`, `max-chain-depth-1-exhausted` (test-harness configurable depth override; `crates/x509` enforces fixed `MAX_LENGTH = 10`).
- **Remaining 86 `bettertls` false-accepts**: 74 TLS hostname/IP SAN mismatches without NameConstraints and 12 TLS EKU-chaining cases (`bettertls::pathbuilding::tc5..tc80`).
- **Conservative rejects (`803`)**: 781 `bettertls` + 16 `rfc5280::nc` + 2 `webpki::nc` from intentional fail-closed rejection of `NameConstraints`; 3 `rfc9881` ML-DSA cases (unsupported algorithm); 1 `rfc5280::validity::notafter-fractional` (intentional instantaneous millisecond check: 5 ms past `notAfter` is rejected).

---

## 2. `C2SP/Wycheproof` — DER, ECDSA, AES-CBC & RSA Verification

Runners: `crates/x509/examples/wycheproof.rs` (Rust `crates/der` + `crates/crypto` + `crates/x509`) and `tooling/bench/wycheproof-webcrypto.ts` (WebCrypto RSA PKCS#1 v1.5 & RSA-PSS).

### Rust DER / Crypto / X.509 Results (2,921 vectors — 0 bugs)

| Vector File | Total | SPKI OK / Err | Valid OK / Err | Invalid Rejected | Bugs |
| --- | ---: | ---: | ---: | ---: | ---: |
| `ecdsa_secp256r1_sha256_test.json` | 484 | 113 / 0 | 174 / 0 | 168 / 168 DER-invalid | **0** |
| `ecdsa_secp384r1_sha384_test.json` | 504 | 105 / 0 | 194 / 0 | 168 / 168 DER-invalid | **0** |
| `ecdsa_secp521r1_sha512_test.json` | 542 | 108 / 0 | 232 / 0 | 168 / 168 DER-invalid | **0** |
| `aes_cbc_pkcs5_test.json` | 216 | — | 72 / 0 | 144 / 144 | **0** |
| `rsa_signature_2048_sha256_test.json` | 259 | 3 / 0 | — | — | **0** |
| `rsa_signature_2048_sha384_test.json` | 258 | 1 / 0 | — | — | **0** |
| `rsa_signature_2048_sha512_test.json` | 259 | 2 / 0 | — | — | **0** |
| `rsa_pss_2048_sha256_mgf1_32_test.json` | 108 | 1 / 0 | — | — | **0** |
| `rsa_pss_2048_sha384_mgf1_48_test.json` | 141 | 1 / 0 | — | — | **0** |
| `rsa_pss_misc_test.json` | 150 | 150 / 0 | — | — | **0** |

### WebCrypto RSA PKCS#1 v1.5 & RSA-PSS Results (1,043 verified — 0 bugs)

| Vector File | Verified | Valid OK / Err | Invalid Rejected | False-Accept | Skipped (non-SHA2 / cross-MGF1) |
| --- | ---: | ---: | ---: | ---: | ---: |
| `rsa_signature_2048_sha256_test.json` | 259 | 9 / 0 | 249 | **0** | 0 |
| `rsa_signature_2048_sha384_test.json` | 258 | 7 / 0 | 250 | **0** | 0 |
| `rsa_signature_2048_sha512_test.json` | 259 | 8 / 0 | 250 | **0** | 0 |
| `rsa_pss_2048_sha256_mgf1_32_test.json` | 108 | 63 / 0 | 45 | **0** | 0 |
| `rsa_pss_2048_sha384_mgf1_48_test.json` | 141 | 95 / 0 | 46 | **0** | 0 |
| `rsa_pss_misc_test.json` | 18 | 18 / 0 | 0 | **0** | 132 |

### Real Bug Caught & Fixed by Wycheproof

- **P-521 ECDSA integer overflow (`ecdsa_secp521r1_sha512_test.json` tcId 157 & 165)**: `ecdsa_signature_to_raw` checked `magnitude.len() <= 66`, which allowed values in `[2^521, 2^528)` (top byte `> 0x01`) such as `r + 2^521` or `s + 2^521`. Fixed in `crates/x509/src/algorithm.rs` to reject any 66-byte P-521 coordinate whose leading byte exceeds `0x01`, with a regression test in `crates/x509/src/tests.rs`.

---

## 3. Hostile / Torture PDF Corpora (703 PDFs, 3,740 pages)

Runner: `crates/pdf/examples/torture.rs` executing `Document::open`, `document::inspect`, `book::write_markdown`, `render_pages` (first 2 pages @ 0.5× scale), `revision::analyze` + `signature_fields`, and `revision_changes` across every file.

| Corpus | Files | Pages | Open OK / Err | Inspect OK | Markdown OK | Render OK | Sigs OK | RevChanges OK | Panics / Hangs / OOMs | Wall Time |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| `pdf-association/safedocs` | 26 | 21 | 21 / 5 | 21 | 21 | 21 | 19 | 19 | **0 / 0 / 0** | 143.9 ms |
| `pdfCabinetOfHorrors` | 24 | 80 | 23 / 1 | 23 | 23 | 23 | 21 | 21 | **0 / 0 / 0** | 114.4 ms |
| `qpdf/qtest/qpdf` | 653 | 3,639 | 611 / 42 | 611 | 611 | 611 | 546 | 549 | **0 / 0 / 0** | 2,192.8 ms |
| **TOTAL** | **703** | **3,740** | **655 / 48** | **655** | **655** | **655** | **586** | **589** | **0 / 0 / 0** | **2,451.1 ms** |

### SafeDocs Unicode Password Conformance (`Document::open_with_password`)

- **Corrigendum #4** (`unicode-test-U2F874-{correct,wrong}.pdf`): observed pattern **`NYNY`** (spec Unicode 3.2 target: `YYNY`). Pre-normalized UTF-8 passwords (`Password弳!`, `Password当!`) decrypt cleanly with AES-256 R=6; unnormalized CJK compatibility codepoint `U+2F874` is not normalized because `crates/pdf/src/encryption.rs` hashes raw UTF-8 password bytes without bundling Unicode 3.2 SASLprep/NFKC tables (keeping the zero-dependency WASM binary compact).
- **Corrigendum #5** (`unicode-corrigendum5-{fixed,unicode32-once,unicode32-twice}.pdf`): observed pattern **`YNNYNY`**, matching the SafeDocs "no Unicode normalization applied" profile.

---

## 4. `opendataloader-bench` — Head-to-Head PDF → Markdown Benchmark (200 PDFs)

Every engine below was executed on the exact same 200 PDFs (`opendataloader-bench/pdfs`, 1 page each = 200 pages) on this workstation and scored with the upstream `opendataloader-bench/src/evaluator.py` (`NID`, `TEDS`, `MHS`, `Overall`). Warm OS page cache, single-threaded sequential loop.

| Engine | Version | Wall (200 PDFs) | ms / page | pages / sec | Crashes | Overall | NID (n=200) | TEDS (n=42) | MHS (n=107) |
| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| **SignatureKit `crates/pdf` (`document_text`, full MD)** | v2 (`--release`) | **347.1 ms** | **1.74 ms** | **576.1** | **0 / 200** | **0.8928** | **0.9165** | **0.8488** | **0.8414** |
| `@llamaindex/liteparse` | 2.18.0 (`ocrEnabled: false`) | 1,643.5 ms | 8.22 ms | 121.7 | 0 / 200 | 0.8845 | 0.9138 | 0.8181 | 0.8223 |
| `@firecrawl/pdf-inspector` | 1.25.2 | 2,196.3 ms | 10.98 ms | 91.1 | 0 / 200 | 0.8698 | 0.9110 | 0.8001 | 0.7775 |
| `pdf-oxide` | 0.3.77 | 1,805.7 ms | 9.03 ms | 110.8 | 0 / 200 | 0.6830 | 0.8580 | 0.2002 | 0.3588 |

### Headline Takeaways

- **Speed + Accuracy #1**: SignatureKit `crates/pdf` (`document_text`, full Markdown + tables) beats `@llamaindex/liteparse` on **every single accuracy metric** (**+0.83 pts Overall** `0.8928` vs `0.8845`, **+0.27 pts NID**, **+3.07 pts TEDS**, **+1.91 pts MHS**) while running **4.73× faster** (`1.74 ms/page` vs `8.22 ms/page`), **5.20× faster than `pdf-oxide`**, and **6.33× faster than `@firecrawl/pdf-inspector`** — with **0 crashes** and **0 external runtime dependencies**.

---

## 5. 30 Real Brazilian Procurement Editais (`5,435` pages, `251` evidences)

Real-world Brazilian public procurement tenders (`15` to `697` pages per PDF, `5,435` pages total) scored strictly against literal audited ground-truth evidences (`gabarito/*.json`, normalized without accents/punctuation/whitespace/case — exact same scoring rules as `bench-parsers/avaliar.ts`).

| Engine | 29-Edital Comparison Set (`avaliar.ts`) | All 30 Editais (incl. `0559p`) | Wall (30 PDFs, 5,435 pages) | ms / page | pages / sec | Failures |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| **SignatureKit `crates/pdf` (`document_text`, full MD)** | **250 / 251 (99.60%)** | **259 / 260 (99.62%)** | **8,203.3 ms** | **1.51 ms** | **662.5** | **0** |
| `pdftotext` (poppler reference) | 238 / 251 (94.82%) | — | — | — | — | 0 |
| `@llamaindex/liteparse` 2.18.0 | 92.4% | — | — | 6.2 ms | 161.3 | 0 |
| `@firecrawl/pdf-inspector` 1.25.2 | 84.1% | — | — | 17.3 ms | 57.8 | `0559p` |
| `pdf-oxide` 0.3.77 | 73.3% | — | — | 13.0 ms | 76.9 | 0 |

### Real General Extraction Bug Caught & Fixed

- **Bare `mailto:` email links duplicated in Markdown (`crates/pdf/src/markdown.rs`)**: `render_inline` previously suppressed redundant `[url](url)` formatting for `http*` and `www.*` links, but not for bare email addresses wrapped in auto-generated `mailto:` annotations (e.g. `dinfra@ifma.edu.br` -> `[dinfra@ifma.edu.br](mailto:dinfra@ifma.edu.br)`). Adding general bare-email detection (`is_bare_email` for `mailto:` URIs, while preserving labelled `[contact us](mailto:...)` links) raised `document_text` full Markdown fidelity from **`248/251 (98.80%)` → `250/251 (99.60%)`** (`257/260` → **`259/260 = 99.62%`** across all 30 editais) with zero impact on `opendataloader-bench` (`0.8928` exact).
- **Honest accounting of the 1 remaining miss (`250/251` / `259/260`)**: `0633p` `data_hora_abertura` (page 1) has gabarito string `"DATA DA SESSÃO PÚBLICA Dia 17/11/2026 às 09h (horário de Brasília 09h"` (LLM typo duplicating `" 09h"` and dropping `)`), which is marked `"data_hora_abertura": "nao_encontrada"` in the gabarito's own audit metadata. The PDF text on page 1 is literally `"Dia 17/11/2026 às 09h (horário de Brasília)"` (verified with `pdftotext -raw` and `crates/pdf`). All **250/250 (100.0%)** genuine evidences in the 29-edital set and **259/259 (100.0%)** genuine evidences across all 30 editais match verbatim.

---

## 6. Zero-Chromium Vector Mermaid & 8-Node Math TeX (`crates/compose`)

Pure-Rust (`#![forbid(unsafe_code)]`, zero external dependencies) parse + layout timings measured in `--release` (`crates/compose/tests/diagram_and_math.rs`, 200 iterations each, with loaded OpenType `IBMPlexSans-Regular.ttf` / `IBMPlexSerif-Regular.ttf` font metrics) and verified via `qpdf --check` plus round-trip selectable Unicode text extraction:

| Primitive | Workload | Parse + Layout (`--release`) | PDF Validity (`qpdf --check`) | Selectable Unicode Text |
| --- | --- | ---: | :---: | :---: |
| `diagram::flowchart` | 5-node TD workflow (rounded, rect, diamond, edges) | **26.3 µs** | Pass | Pass (PT-BR accents) |
| `diagram::sequence` | 3 participants, sync/async arrows, activations, note | **17.6 µs** | Pass | Pass |
| `diagram::gantt` | 2 sections, 5 tasks + milestone + `after` deps | **21.3 µs** | Pass | Pass |
| `math` (8-node TeX) | BDI formula (`\text`, `\left/\right`, `\frac`, `\times`) | **12.7 µs** | Pass | Pass (Greek + ops) |

---

## 7. Fifield Non-Recursive Overlapping-Local-Header ZIP Bomb (`zbsm`)

- **Check**: `crates/zip/src/read.rs` runs `verify_non_overlapping_spans` during `ZipArchive::open` over all `(local_header_offset, data_end)` spans before any entry can be inflated.
- **Regression test**: `reader_rejects_fifield_overlapping_local_header_zip_bomb_before_inflating` in `crates/zip/src/tests.rs` constructs an 8-file Fifield overlapping-local-header non-recursive DEFLATE bomb (each file's 5-byte stored DEFLATE block quotes the next file's local header, sharing one compressed kernel) and asserts `ZipArchive::open` rejects it immediately with `ZipErrorCode::OverlappingEntries` even when `max_compression_ratio = None` and size budgets are `u64::MAX`.
