---
packages:
  "@signature-kit/engine":
    type: patch
---

## Signature stamps show only what the certificate proves

- Breaking: `PdfSignatureBadgeContentSchema` keeps only `verificationLabel` and `verificationUrl`. The badge's signer name, CPF/CNPJ, organization and issuer always come from the signing certificate, and the time from the preparation clock. `signerName`, `documentId`, `organization`, `issuerName`, `signingTime` and `legalBasis` were removed, and `prepare` fails with `stampIdentityMismatch` when `content` carries any of them. `BadgeSigningTimeSchema` was removed.
- The ICP-Brasil level (`StampFacts.level: "icpBrasil"`, the qualified legal copy on the badge and the ICP-Brasil line on stamps) now requires the certificate chain to reach a bundled ICP-Brasil root offline at the signing time, in addition to the e-CPF/e-CNPJ holder profile. Other certificates get the `electronic` level and the neutral "Assinatura eletrônica" wording. No network request is made.
- `prepare` also rejects composed stamps that name another issuer after "emitido por" or claim a "qualificada" signature without the `icpBrasil` level.
