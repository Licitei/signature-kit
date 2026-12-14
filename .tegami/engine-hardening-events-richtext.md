---
packages:
  "@signature-kit/engine":
    replay:
      - exit-prerelease(npm:@signature-kit/engine)
---

## Privacy-safe events, rich-text diagrams and engine hardening

- `@signature-kit/engine/events` defines `SignatureKitEventSchema`, a closed union of 14 event types (`worker.ready`, `worker.error`, `wasm.compiled`, `a1.opened`, `a1.failed`, `pdf.composed`, `pdf.composeFailed`, `pdf.signed`, `pdf.signFailed`, `pdf.rendered`, `pdf.validated`, `parser.parsed`, `parser.failed`, `batch.progress`). Events carry only closed codes, durations, size and page buckets (`toByteBucket`, `toPageBucket`) and closed enum metadata. They never carry names, CPF/CNPJ, passwords, hashes, fingerprints, issuer text, URLs, file names, free-form reasons or stacks. `classifyUnsupportedFeature(raw)` maps a raw PDF feature string to an `UnsupportedFeatureCode`, and `toEventErrorCode(cause)` maps a failure to a closed code.
- `createEventEmitter(config)` adds `schemaVersion`, `engineVersion` and `appVersion` to each event and rejects any event that does not decode with no extra keys. It samples successes (`sampleRate`, default `0.05`) and failures (`errorSampleRate`, default `1`) per operation, drops repeated failures inside `dedupeWindowMs` (default 5 s), caps delivery at `maxEventsPerMinute` (default 120) with a fifth of the budget kept for failures, and ignores errors thrown by the listener.
- The Promise clients (`createComposeClient`, `createParsersClient`, `createCmsClient`, `parseA1CertificatePromise`) take `{ telemetry }` or `{ onEvent }`. The `@signature-kit/engine/wasm/node` helpers take the same object as their last argument.
- `@signature-kit/engine/rich-text`: a `codeBlock` with `language: "mermaid"` renders a `Diagram` (`onInvalidDiagram: "codeBlock"` keeps an unsupported diagram as code), `"math"` or `"latex"` renders a `MathFormula`, an inline `mention` prints `@label` (or `@id`) in the accent colour, and `hyphens: "auto" | "manual"` applies to paragraphs. `isSupportedDiagram(source)` is exported from `@signature-kit/engine/compose`.
- `PdfCoreClient.decryptPdf(pdf, password)` takes a plain string. `isSignatureKitError(cause)` is exported from `@signature-kit/engine/errors` and `@signature-kit/engine/promise`.
- Certidões: a validity range that starts after the reference date is `notYetValid`, with `validFrom` in the analysis; inverted ranges and impossible dates give `unknown`. A CNPJ labelled as the holder wins over an issuer CNPJ, labels split across lines still classify (`Certidão Negativa de Débitos\nTrabalhistas`), and `parseCertidao` aliases `analyzeCertidaoText`.
- `scanTextForPii` finds unmasked CNPJs and RGs right after their label (`CNPJ 34785515000166`, `RG 1234567890`).
- `ProposalItems` prints quantities at the precision used for the line total, and computes totals in the currency's minor unit (three decimals for `KWD`, none for `JPY`). `proposalTotals` accepts `locale` and `currency`.
- `signatoryAppearance` resolves one time zone (default `America/Sao_Paulo`) and uses it for the stamp, the rubric and the identity check, so `timeZone: "UTC"` no longer fails with `stampIdentityMismatch`. Vertical stamps draw the verification QR Code when `qr: true`.
- `DocumentValidation.validate` returns lifecycle `LocalError`s such as `preparationStale` instead of an unreadable-document report.
- Verification links validate URLs the same way when generated and parsed: `https://:`, fragments in the base URL, ITI hosts in SignatureKit links and invalid signature indexes such as `s=-1` are rejected. ITI links keep their fragment.
- Online validation and ICP-Brasil LTV collection pass the caller's timeout to the OCSP, CRL and issuer fetches, and a cached CRL that no longer proves status is fetched again in the same call.
- The validation report PDF says that no OCSP/CRL lookup happened when online mode fetched nothing. `timeZone` in `ValidationReportPdfOptionsSchema` and `PresentationOptionsSchema` must be an IANA zone; an invalid one fails with `invalidOptions`.
- Verifying a detached CMS with more than one SignerInfo fails with `cms.UNSUPPORTED_SIGNER_COUNT` and the `signerCount`.
- New subpaths `@signature-kit/engine/events`, `@signature-kit/engine/node` (same module as `./wasm/node`) and `@signature-kit/engine/parsers` (same module as `./wasm/parsers`).
