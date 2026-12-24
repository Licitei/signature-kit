---
packages:
  "@signature-kit/engine":
    replay:
      - exit-prerelease(npm:@signature-kit/engine)
---

## Validation never claims more than the evidence shows

**Timestamps.** A timestamp proves a time only when revocation evidence shows its authority good. Online validation now fetches that evidence for every certificate of each timestamp authority, with the same hosts, cache and `maxFetches` budget as the signer. When the status is unknown or was never checked, the timestamp is ignored and the signature is judged without it: one that stands on its own is `validWithWarnings`, and one that needs the time is `indeterminate`. A timestamp is dropped when its authority was revoked before the timestamp, for key compromise or with no stated reason. It still counts if the authority was only retired later. An archive timestamp from another authority then counts for its own time.

All timestamps and all revocation evidence (CMS, timestamp tokens, DSS and fetched) are now collected first and judged together. An archive timestamp keeps a token of a later compromised authority only when both are earlier than the revocation and the archive is not older than the token. With several signature timestamps, the earliest one that can be proven counts. A timestamp whose certificate chain is incomplete is `untrusted`, not broken, and online validation looks up its issuers within the same budget. When the search for that chain stops at its limit, the timestamp is `indeterminate` with `timestampChainSearchLimitReached`, on the signature and on the document.

**Conflicting revocation evidence.** The same rules now judge signers and timestamp authorities, and the order of the evidence never changes the result.

- An answer counts only when it was issued by the validation time, with a one-minute tolerance that is a SignatureKit policy. This applies to favourable and adverse answers. An online validation of a past date ignores answers issued after that date.
- An answer that is out of date never shows a certificate good.
- A list issued after the certificate expired no longer shows it good by leaving it out, because a CA may drop expired certificates. An entry in such a list still counts.
- A permanent revocation outweighs every favourable answer for the same certificate, even when its list is out of date.
- A `certificateHold` gives `INDETERMINATE` with `TRY_LATER` and the code `certificateOnHold`, unless a timestamp proves that the signature is older than the hold. Only a strictly newer favourable answer clears it: a list of the same scope with a higher CRL number and a `thisUpdate` that is not older, or with a later date when one of the two lists has no number. When one of the two is an OCSP answer, the later date decides. Two different lists with one number leave the hold in place. Online validation asks for a newer answer.
- A newer answer also replaces an older favourable one of the same scope. When the newer one has expired, the older one no longer shows the certificate good.
- When two answers give different dates for one revocation and the dates lead to different results, the result is `INDETERMINATE` with `REVOKED_NO_POE`. The same applies when a hold was followed by a permanent revocation and the signature may fall within the hold.

**Content timestamps.** The content timestamp in the signed attributes is verified and bounds the signing time from below. A verified one later than the revocation of the signer gives `REVOKED`. In a PDF, the verified timestamps of an earlier signature bound every later signature in the same way, because the later one covers them. Verified timestamps in an impossible order give `INDETERMINATE` with `TIMESTAMP_ORDER_FAILURE`, beyond a one-minute tolerance that is a SignatureKit policy.

**Legal level.** `legalLevel` needs conclusive evidence for the signer and for every timestamp in or over the signature. Only the last document timestamp may lack revocation evidence, and it proves nothing until it has some.

**Revoked and expired signers.** A timestamp made after the revocation no longer proves that the signer was already revoked when signing. The result is `INDETERMINATE` with `REVOKED_NO_POE` instead of `TOTAL-FAILED`. `REVOKED` needs a valid timestamp, later than the revocation, that the signature itself covers. Expired certificates follow the same rule with `OUT_OF_BOUNDS_NO_POE` and `EXPIRED`.

**Verdicts.** A signature that fails its integrity check is now reported as `TOTAL-FAILED` even when the document also has trailing bytes.

**Levels.** `ltvLevel` and `ltv.level` stay at `B-B` without a trusted signer and a timestamp whose authority is proven good. `B-LT` and `B-LTA` need a DSS with revocation data, and embedded evidence, in the CMS, in a timestamp token or in the DSS, for the signer and each timestamp authority. `B-LTA` also needs a document timestamp that covers all of that evidence for the signer and the earlier timestamps. Evidence that only the token of that document timestamp carries supports the verdict, but not `B-LTA`. Only the last document timestamp may lack evidence for its own authority.

**New public values in reports.** All are optional fields or additional values, so reports keep version 1. Protocol 25 has not been released, so it already covers them. Code that matches these unions exhaustively needs the new cases.

- `timestampEvidence` with `kind: "unverified"` adds the reasons `tsaRevoked`, `tsaRevocationUnknown`, `tsaRevocationNotChecked` and `timestampOrder`, plus `genTime` and `revocation`. An authentic token from an untrusted authority now has the reason `tsaTrustMissing` instead of `invalidToken`, and `chainSearchLimitReached` also carries `genTime`.
- `contentTimestampEvidence` and `createdAfter` in the PDF verification and `verifyDetachedCms` reports, and `time.contentTimestamp` in the validation report.
- The validation codes `certificateOnHold` and `timestampOrderContradictory` (indeterminate) and `contentTimestampNotVerified` (warning), and the sub-indication `TIMESTAMP_ORDER_FAILURE`.
- `tsaRevocation: { ocsp, crls }` in `PdfVerifyOptions` and in the options of `verifyDetachedCms` supplies evidence for the timestamp authorities.
- `laterRevocation` in the `verifyDetachedCms` report describes the signer certificate, never an intermediate CA, when it was revoked after `evaluatedAt`.
- `time.signatureTimestamp` adds the status `indeterminate` and `tsaRevocation`.
- The validation code `timestampRevocationNotChecked` is a warning on signatures and on the document.
- The report entry of a document timestamp carries the real trust, chain and revocation of its authority instead of `notChecked`.
- `revokedLater` on the `unknown` member of `RevocationVerdictReportSchema` carries a revocation later than the requested time.

**New required fields in the low-level codec reports.** `@signature-kit/engine/wasm/codecs` returns them on every call. Code that builds or decodes these values itself must add them.

- `SignerReport`: `contentTimestampTokens`.
- `OcspReport`: `issuedAt` (`thisUpdate`) and `producedAt`.
- `CrlReport`: `issuedAt` (`thisUpdate`), and `crlNumber` and `issuingDistributionPoint`, which are `undefined` when the list has none.

**Signing.** A TSA response whose `genTime` is more than five minutes behind the local clock is rejected. The limit is a SignatureKit policy, not a rule from an RFC.

**Network.** Evidence requests and `httpResourceLoaderLayer` send no credentials, referrer or tracing headers and ignore an ambient `RequestInit`. Evidence requests also check the DNS answer again before each retry. The private-host filter also blocks IPv4-compatible, IPv4-translated, site-local (`fec0::/10`) and discard-only (`100::/64`) IPv6 addresses. Issuer lookup follows every fetched certificate that matches the issuer name, stops on a certificate it has already seen, and also runs when the embedded chain does not verify. A cached CRL that has expired is requested again. In AD-RV and AD-RA, `ocspUrl` and `crlUrl` apply to the signer, and to other certificates only when they have no URL on an allowed host. `validation.hosts` also accepts `*.example.org` and, like online validation, only HTTP and HTTPS URLs without credentials, so an `ldap://` distribution point no longer hides the HTTP one next to it.

**A1 sessions and batches.** `A1Sessions.open` fails with `keyImportFailed` when the private key does not match the certificate. A failed `open` keeps the active session and does not cancel another `open` in progress. Cancelling a retried batch frees the failed items that were not retried. `readA1Certificate` is unchanged: it reads the certificate and does not prove that the file holds the matching key.
