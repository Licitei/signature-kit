---
packages:
  "@signature-kit/engine":
    replay:
      - exit-prerelease(npm:@signature-kit/engine)
---

## Standalone document parsers and raw A1 signatures

- Use `@signature-kit/engine/wasm/parsers` with `parsers.wasm` to read CSV, XLSX, DOCX and RTF and to create or extract ZIP archives without loading the PDF engine.
- Use `@signature-kit/engine/a1-raw` to sign and verify bytes with an A1 certificate or an extracted PKCS#8 bundle. RSA supports legacy SHA-1 for XML-DSig integrations. PAdES retains its SHA-2 policy.
