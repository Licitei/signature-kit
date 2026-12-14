---
packages:
  "@signature-kit/engine":
    replay:
      - exit-prerelease(npm:@signature-kit/engine)
---

## Glyph fallback, batch resume and loader hardening

- Text set in a custom font falls back to the first loaded face that has the glyph, so `compose(Document(Page([MathFormula("\\sum_{i=1}^{n} x_i")])), { theme: { fontFamily: "Sora" }, fonts })` no longer fails with `Font has no glyph for U+2211` when the brand font lacks math or Greek symbols. Documents in a custom family, and math formulas, register Plex Sans (and Plex Serif when it is in the font list) as fallbacks; a fallback face is embedded only when a glyph uses it. Composition still fails when no loaded face has the glyph.
- The stored batch plan (version 2) records the signer certificate fingerprint. Resuming a batch with another certificate fails with `batchResumeMismatch`. Plans stored with version 1 no longer decode and report `batchStorageCorrupt`.
- Resuming a batch whose stamp has expired accepts a stamp with a new signing time and appearance in the same time zone. The plan is rewritten and pending items are prepared again for a new review.
- `Batches.prepare` can be interrupted while documents are being prepared. The batch is rolled back and its storage lock released, so the same `resumeId` can be prepared again. Only registering the prepared batch is uninterruptible.
- Batches reserve memory for a helper copy of a document only when a signing pool has live helpers, and `signingWorkers` in snapshots reports the pool's current helper count.
- `PdfSignatures.prepare` releases the helper copy of a preparation that is not registered, including after a late failure, a closed runtime or a duplicate preparation.
- A failed fetch or compile of the PDF core, signing, codecs or compose WebAssembly module is no longer cached. The next call loads it again, concurrent callers share one load, and a successful load stays cached.
