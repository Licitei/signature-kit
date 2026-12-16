---
packages:
  "@signature-kit/engine":
    replay:
      - exit-prerelease(npm:@signature-kit/engine)
---

## Validation surfaces codec faults and unusable fetched evidence

`validateDocument` and `DocumentValidation` no longer turn a codecs engine fault during revocation checks into `notChecked` evidence or an LTV downgrade: the validation fails with `LocalError` `operationUnavailable` and the upstream `pdfCode`. Invalid revocation evidence still yields `notChecked`. When an online validation fetches issuer certificates and the second verification pass cannot use them, the report keeps the first-pass result and carries the new `fetchedEvidenceUnusable` warning; a technical failure in that pass is returned instead of being hidden.

OCSP, CRL and issuer caches are keyed by URL (and OCSP request), so validations with different `network.timeout` values share fetched evidence. Each caller's timeout bounds its own lookup, and concurrent validations of a stale cached response share a single refetch.

`signIcpBrasilPdf` registers every generated revision as it is committed and releases them all when signing fails or is interrupted, including while preparation, the OCSP lookup or the document timestamp request is in flight. Malformed options fail with `validationDataFailed` and `detail: "IcpBrasilPdfOptions"` before any revision is prepared; a codecs fault while collecting AD-RV/AD-RA validation data keeps its `pdfCode`.

`RevocationError` and `EvidenceFetchError` now have `message` getters backed by `revocationErrorMessages` and `evidenceFetchErrorMessages` (en-US and pt-BR).
