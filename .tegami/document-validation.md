---
packages:
  "@signature-kit/engine":
    replay:
      - exit-prerelease(npm:@signature-kit/engine)
  "@signature-kit/browser":
    replay:
      - exit-prerelease(npm:@signature-kit/browser)
---

## Document validation primitives

`validateDocument(pdf, options)` validates every signature and document timestamp in a PDF and returns a versioned, serializable `ValidationReport` (`signature-kit/validation-report`, version 1). Each signature carries an ETSI EN 319 102-1 indication and subindication, a `status` (`valid`, `validWithWarnings`, `invalid`, `indeterminate`) that also accounts for changes after signing, the signer with masked CPF/CNPJ, the chain to the trust anchor, the ICP-Brasil signature policy, the Lei 14.063 level, claimed and timestamped times with their source, integrity and coverage, classified changes after signing, revocation with source and origin, the PAdES LTV level, algorithms and the field page and rectangle. Messages for every stable code are provided in pt-BR and en-US.

Validation is `offline` (evidence inside the PDF) or `online` (AIA, OCSP and CRL fetched through `EvidenceFetcher` with a deadline, a request budget and caches). Nothing touches the network in offline mode. The ICP-Brasil roots ship as pinned, versioned data (`icpBrasilTrustStoreLayer`) and can be replaced with `trustStoreLayer`; embedded roots are never trusted, and a root that copies a trusted name with another key is reported as forged.

`@signature-kit/engine/validation-presentation` turns the report into pt-BR or en-US summaries, a revision timeline and field highlights. `signedRevision` returns the bytes a signature covers. `@signature-kit/engine/pdf-validation-report` composes an A4 validation report with a QR code, and `@signature-kit/engine/verification-link` defines the QR link format (`#sk=1&d=<sha256>`). The browser client exposes `validatePdf`, and the worker option `validationNetwork` enables online validation.
