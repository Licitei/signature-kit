---
packages:
  "@signature-kit/engine":
    replay:
      - exit-prerelease(npm:@signature-kit/engine)
  "@signature-kit/browser":
    replay:
      - exit-prerelease(npm:@signature-kit/browser)
---

## Smaller signing worker, memory-exhaustion codes and document-fault catalog

The signing worker now creates ZIP archives through `ParsersZip` from the new `@signature-kit/engine/wasm/parsers-zip` subpath, a zip-only service over the same `parsers.wasm` that fetches the module on first use and retries a failed load. The signing worker no longer bundles the full `Parsers` service, its schemas or the file-system loader, which, with pure-annotated `Effect.fn` definitions in the timestamp, PDF contents and raw A1 modules, cuts about 13.6 KB from its entry. `ParsersLoader` and `parsersLoaderBrowserLayer` move from `@signature-kit/engine/wasm/signing-browser` to `@signature-kit/engine/parsers`; the full browser worker provides them to the tools handlers.

When the codecs module cannot allocate a request or a result, or runs out of memory while writing a result, it now fails with `pdfCore.MEMORY_EXHAUSTED` instead of `pdfCore.LIMIT_EXCEEDED`, so the failure is not cached as a property of the input and the next call retries. Running out of memory while writing a parsed signature used to surface as a CMS encoding error and could make verification report a valid signature as broken; it now fails validation with a technical error. Signature verification and document validation no longer treat `pdfCore.LIMIT_EXCEEDED` as a broken document: a resource limit reports a technical read failure (`pdfReadFailed` with its `pdfCode`) instead of an unreadable-document verdict.
