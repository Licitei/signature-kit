---
packages:
  "@signature-kit/engine":
    replay:
      - exit-prerelease(npm:@signature-kit/engine)
  "@signature-kit/browser":
    replay:
      - exit-prerelease(npm:@signature-kit/browser)
---

## Signature policies, revocation and timestamps

Preparation takes an explicit signature policy (for example `icpBrasilAdRbV11`). Verification checks the signer chain against OCSP and CRL evidence and validates RFC 3161 signature timestamps, reporting a typed status per signature.
