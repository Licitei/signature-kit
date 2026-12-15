---
packages:
  "@signature-kit/browser":
    replay:
      - exit-prerelease(npm:@signature-kit/browser)
---

## Layer-only, Effect-native browser API

- **Breaking:** `createSignatureKit()` is removed, together with the kit-owned `runtime`, `runPromise`, `layer` and `dispose`. Provide `SignatureKit.layer(settings)` to your app, or build a `ManagedRuntime` from it at your application edge. The layer also provides `LocalClient` and `SignatureKitEvents`; the `client` field on `SignatureKit` is removed in favor of `yield* LocalClient`.
- `SignatureKit` adds `documents.open`, `documents.inspect`, `documents.fit` and `documents.release`, and a `parsers` namespace with `parseCsv`, `writeCsv`, `parseXlsx`, `writeXlsx`, `parseDocx`, `parseRtf`, `scanXml`, `zipList`, `zipReadEntry`, `zipCreate`, `zipExtract` and `extractText`. Every method returns an `Effect`; **breaking:** `lifecycle.subscribe` and `telemetry.subscribe` return a scoped `Effect` instead of an unsubscribe function.
- **Breaking:** `createViewerController`, `openViewer`, `createThumbnailCache`, `createPlacementController` and `mountPage` return scoped Effects. Controllers expose `state` and `changes` instead of `getState`, `subscribe` and `close`, and their operations are Effects. Closing the scope releases documents, DOM nodes and fibers; later operations fail with `LocalError` code `runtimeClosed`. Thumbnail leases and placement attachments last for the caller's scope, and `AbortSignal` options are replaced by Effect interruption.
- **Breaking:** `mountPage` needs the `PageMounts` service (provided by `SignatureKit.layer`); the latest mount on an element wins. `paintPage` no longer arbitrates concurrent paints on one canvas; interrupt the previous paint instead. Thumbnail URLs on loan stay valid after the cache closes.
- Viewer, thumbnail and composition cleanup ignores `staleHandle` and `runtimeClosed` release failures and logs other release failures at debug level.
