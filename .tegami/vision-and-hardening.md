---
packages:
  "@signature-kit/engine":
    replay:
      - exit-prerelease(npm:@signature-kit/engine)
  "@signature-kit/browser":
    replay:
      - exit-prerelease(npm:@signature-kit/browser)
---

## Vision runtime, conformance hardening, and zero-redundancy cutover

- Added zero-dependency Rust/WASM vision inference (`crates/vision`) with canonical `.skvm` v2 execution, DBNet++ post-processing, skew-aware reading order, anisotropic routing, and long-line splitting compatible with [`Licitei/sk-vision`](https://huggingface.co/Licitei/sk-vision).
- Added ECDSA P-256/P-384 signing, CAdES-B-T signature timestamps, `/DSS /VRI` support, strict AES decryption, fail-closed signed-PDF rewrite guards, online validation host allowlists with redirect rejection, and full-chain `ltv.selfContained` provenance.
- Verified conformance against `x509-limbo`, `Wycheproof` (3,964 vectors), `opendataloader-bench`, and 703 torture PDFs, while consolidating duplicates and cutting WASM sizes across all six bundles.
