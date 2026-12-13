---
packages:
  "@signature-kit/engine":
    replay:
      - exit-prerelease(npm:@signature-kit/engine)
  "@signature-kit/browser":
    replay:
      - exit-prerelease(npm:@signature-kit/browser)
---

## Signing worker pool

The shipped worker signs batch items on up to four helper workers. Helpers receive the non-extractable `CryptoKey`, the certificate chain and the compiled signing module from the runtime worker, so the PFX is parsed once and the WASM is fetched and compiled once. Custom entries set the count with the `signingWorkers` option (0–64).
