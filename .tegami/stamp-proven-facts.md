---
packages:
  "@signature-kit/engine":
    replay:
      - exit-prerelease(npm:@signature-kit/engine)
  "@signature-kit/browser":
    replay:
      - exit-prerelease(npm:@signature-kit/browser)
---

## Signature stamps show only what the certificate proves

- Breaking: `PdfSignatureBadgeContentSchema` keeps only `verificationUrl`; the badge derives the "Verifique em" label from it and rejects an address that claims an identity, time or level. The badge's signer name, CPF/CNPJ, organization and issuer always come from the signing certificate, and the time from the preparation clock. `signerName`, `documentId`, `organization`, `issuerName`, `signingTime` and `legalBasis` were removed, and `prepare` fails with `stampIdentityMismatch` when `content` carries any of them. `BadgeSigningTimeSchema` and `verificationLabel` were removed.
- Breaking: the `visible` appearance no longer accepts `lines`; it always shows the certificate holder, holder kind and preparation time. Composed stamps and rubrics take only `role`, `reason` and `location` from `fields`.
- The browser client rejects removed badge keys and `visible.lines` with `stampIdentityMismatch` before sending `preparePdf` or `prepareBatch` to the worker, matching the engine.
- The ICP-Brasil level (`StampFacts.level: "icpBrasil"`, the qualified legal copy on the badge and the ICP-Brasil line on stamps) now requires the certificate chain to reach a bundled ICP-Brasil root offline at the signing time, in addition to the e-CPF/e-CNPJ holder profile. Other certificates get the `electronic` level and the neutral "Assinatura eletrônica" wording. No network request is made.
- `prepare` also rejects composed stamps that name another issuer after "emitido por" or claim a "qualificada" signature without the `icpBrasil` level.
