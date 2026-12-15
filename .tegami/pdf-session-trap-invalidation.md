---
packages:
  "@signature-kit/engine":
    replay:
      - exit-prerelease(npm:@signature-kit/engine)
---

## Discard PDF core instances that trap inside open documents

A WebAssembly trap now poisons the PDF core instance that raised it, in the browser worker and in Node layers alike. Every call into the instance checks it first, so documents still open on it, including lazy reads that resume after a pending range read, fail with `pdfCore.DOCUMENT_CLOSED` and report the attempted operation instead of running WebAssembly again. The next pooled operation replaces only the trapped instance, and closing those documents no longer calls into it.

The incremental signing digest now uses the WebCrypto implementation from the Effect `WebCrypto` reference, captured when the PDF core is built, instead of the global `crypto` object.
