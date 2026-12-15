---
packages:
  "@signature-kit/browser":
    type: patch
---

## Browser worker supervision and controller fixes

- Interrupting a call no longer terminates a busy tools worker. The health check after an interruption runs only when no other call is in flight and uses the `control` deadline, so open viewer and document handles survive rapid page changes, `viewer.close()` during validation and aborted thumbnails.
- Thumbnail renders use their own `thumbnail` timeout class (30 s by default, configurable through `timeouts.thumbnail`). A thumbnail timeout no longer replaces the tools worker, and the worker drops queued render tickets whose callers were interrupted before they started.
- The signing worker starts on the first signing, A1 or prewarm request instead of when the client layer is built. Parsing, composing and rendering start only the tools worker.
- Documents opened or composed through the client keep an idle tools worker alive until they are released, so `idleTimeoutMs` no longer invalidates live handles.
- `releaseDocument` is a no-op for handles from a replaced, evicted or closed worker and for handles that were already released. Viewer, thumbnail, `fitPdf` and `documents.compose` cleanups no longer die on stale handles.
- Viewers opened from `source` and thumbnail caches reopen their document after a `staleHandle` error, and a thumbnail cache retries a document whose first open failed.
- `createThumbnailCache` accepts several sources through `acquireFor(key, source, pageIndex, { scale, signal })` and `releaseSource(key)`. `source` is optional when only keyed sources are used.
- `toVisibleRect(placement, viewportOrPage)` and `placementController.toVisibleRect()` produce the `visibleRect` field accepted by `signPdf`.
- `SignatureKit` is an Effect service with `client`, `signer`, `documents`, `lifecycle` and `telemetry`. `createSignatureKit` exposes its `runtime` and `runPromise(effect, { signal })`, and controllers no longer create their own runtimes.
- Controllers created on a disposed kit start closed and reject their operations with `LocalError` code `runtimeClosed`. Attaching a closed placement controller does nothing.
- `createAnonymousPostHogSink` requires an HTTPS host. `allowInsecureLocalhost: true` permits `http:` only for `localhost`, `127.0.0.1` and `[::1]`.
- `RegisteredFont` is the engine `ComposeFont` type.
