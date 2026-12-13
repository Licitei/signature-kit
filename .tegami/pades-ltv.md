---
packages:
  "@signature-kit/engine":
    replay:
      - exit-prerelease(npm:@signature-kit/engine)
  "@signature-kit/browser":
    replay:
      - exit-prerelease(npm:@signature-kit/browser)
---

## PAdES LTV and B-LTA

Signed revisions can be extended with a Document Security Store (certificates, OCSP responses and CRLs) and a document timestamp, producing PAdES B-LT and B-LTA documents that stay verifiable after the signer certificate expires.
