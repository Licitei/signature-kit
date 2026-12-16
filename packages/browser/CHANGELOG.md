## @signature-kit/browser@2.0.0-rc.9 (rc)

### Canvas cleanup on failure and retryable worker telemetry

`renderDisplayListImage` and masked image decoding from `@signature-kit/browser/canvas` now zero every page and mask canvas they allocate when the work fails or is interrupted, so a failed render or mask build no longer keeps its backing store until garbage collection. A successfully built masked image is still released by its paint scope or image cache. The display-list image cache keeps its options, stats, oversize bypass and eviction behavior, and also records `signature_kit.canvas.image_cache.lookups` (by `result`: `hit` or `miss`) and `signature_kit.canvas.image_cache.evictions` counters, which carry no document data. In the worker, an observability configuration whose exporters fail to build no longer disables telemetry for the life of the worker: the failed attempt releases what it acquired, a later configuration can install, and concurrent installs wait for the first and build once.

### Smaller signing worker: OTLP exporters load on demand

The worker now loads its OTLP exporter stack (`effect/observability` exporters and the `effect/http` fetch client) as a separate chunk, only when the `observability` configuration names a `traces`, `metrics` or `logs` endpoint. Workers without exporter endpoints, including console-only configurations, never download or parse it, which takes about 32 KB off the minified signing worker entry.

Telemetry never blocks the worker: the console logger installs immediately, and the worker waits at most one second for the exporter chunk before answering `Hello`. If the chunk cannot be loaded or the exporters fail to start, signing keeps working without exporters and the worker logs a Debug line with only a code (`exporterUnavailable`, `exporterBuildFailed` or `exporterTimeout`), never endpoint URLs or headers; a later configuration can retry. If the chunk is still downloading at the deadline, exporters start when it arrives.

The split needs ES module workers: use the `@signature-kit/browser/vite` plugin (or set `worker.format: "es"` yourself) and serve the generated `assets/observability-otlp-*.js` chunk next to the worker. With an `iife` worker format, Vite inlines the exporters back into the worker entry. The `ObservabilityConfig` contract, exporter behavior, console output and the silent default are unchanged.

### Online validation and a runtime trust store in your own browser worker

`@signature-kit/browser/worker-server` is public again and exports `localWorker` and `LocalWorkerOptionsSchema`. Build your own worker module with `localWorker({ validation: { trustStore, network } })` to get the same validation options as `nodeValidationLayer` in Node: `trustStore` replaces the ICP-Brasil store, and `network` (the `NetworkPolicy` options) turns on online OCSP and CRL fetches, so `onlineValidation` is `true` in `Hello`. The options are checked against the schema before the worker boots (decode JSON with `LocalWorkerOptionsSchema` and `{ onExcessProperty: "error" }` so unknown keys are not dropped first); an unknown option such as the removed `validationNetwork`, or `network: false`, fails the worker with a defect. The published `@signature-kit/browser/worker` and the signing worker stay offline and unchanged in size.

Evidence requests from the worker now send no cookies and no `Referer`: each request gets its own `RequestInit` with only `credentials: "omit"`, `referrerPolicy: "no-referrer"`, `cache: "no-store"` and `redirect: "manual"`, and never inherits a `FetchHttpClient.RequestInit` (or its headers) from the worker's context. Before, the internal online worker sent the default `Referer`.

`@signature-kit/engine/document-validation` now owns the one validation options schema, `ValidationRuntimeOptionsSchema` (`{ trustStore?, network? }`), used by both `localWorker`'s `validation` and `nodeValidationLayer`; `NodeValidationOptionsSchema` and `NodeValidationOptions` stay as aliases of it. The module also exports the `TrustStoreSource` schema and `decodedTrustStoreLayer`, so browser apps can decode trust stores without the Node subpath.

### Smaller signing worker, memory-exhaustion codes and document-fault catalog

The signing worker now creates ZIP archives through `ParsersZip` from the new `@signature-kit/engine/wasm/parsers-zip` subpath, a zip-only service over the same `parsers.wasm` that fetches the module on first use and retries a failed load. The signing worker no longer bundles the full `Parsers` service, its schemas or the file-system loader, which, with pure-annotated `Effect.fn` definitions in the timestamp, PDF contents and raw A1 modules, cuts about 13.6 KB from its entry. `ParsersLoader` and `parsersLoaderBrowserLayer` move from `@signature-kit/engine/wasm/signing-browser` to `@signature-kit/engine/parsers`; the full browser worker provides them to the tools handlers.

When the codecs module cannot allocate a request or a result, or runs out of memory while writing a result, it now fails with `pdfCore.MEMORY_EXHAUSTED` instead of `pdfCore.LIMIT_EXCEEDED`, so the failure is not cached as a property of the input and the next call retries. Running out of memory while writing a parsed signature used to surface as a CMS encoding error and could make verification report a valid signature as broken; it now fails validation with a technical error. Signature verification and document validation no longer treat `pdfCore.LIMIT_EXCEEDED` as a broken document: a resource limit reports a technical read failure (`pdfReadFailed` with its `pdfCode`) instead of an unreadable-document verdict.

### PDF core result blocks: bounded decoding, `pdfCore.INVALID_RESULT`, `pdfCore.MEMORY_EXHAUSTED` and borrow release

The PDF core bindings no longer keep a view of WebAssembly memory across an Effect suspension. Result blocks carry only their pointer and length, and every decoder reads them in one synchronous step through a block-bounded reader, so another operation on the same instance that grows memory can no longer detach a view mid-decode. Resident signing digests build their WebCrypto input inside the call, and SHA-2 checkpoints are read from memory after the guest call returns.

Malformed results (truncated or out-of-block records, offsets that do not fit the block, unknown statuses, unsupported result formats, invalid split bundles, lazy plans and retries, statistics above 2^53 and zero-dimension PNG sizes) now fail with `pdfCore.INVALID_RESULT` instead of `pdfCore.WASM_LOAD_FAILED`, a `RangeError` or a defect. `pdfCore.WASM_LOAD_FAILED` keeps meaning that the module did not load or lacks a required export. `optimize` decodes its statistics with `PdfCoreOptimizeResultSchema`.

A failed scoped open (`openLazy`, `openSigningDocument`) now releases its instance borrow at once instead of pinning it to the caller's scope, so the idle instance can be reclaimed, and a signing handle of `0` is never closed.

Running out of WebAssembly memory, result buffers, signing buffers, document slots or lazy document handles now fails with the new `pdfCore.MEMORY_EXHAUSTED` code (PDF core status 16) instead of `pdfCore.LIMIT_EXCEEDED`, and the parsers report the same condition as `memoryExhausted`. `pdfCore.LIMIT_EXCEEDED` now means only that the document exceeds a processing limit, so `PdfEngine` caches it with the other document faults again, while `pdfCore.MEMORY_EXHAUSTED` is retried on the next call. The PDF core instances share the `WasmHost` trap guard with the codecs module.

A lazy document that closes while a read is in flight no longer lets that read enter the PDF core: the closed check and the guest call (range feed, trim, plan, run and full-file fallback) now happen in one synchronous step. Result decoders also reject unknown signature failure codes and flags, text blocks without their offset table, inspect sections outside the block, overlapping render blobs and table page ranges above the page limit with `pdfCore.INVALID_RESULT`.

### README updates for the rc.10 runtime changes

The `@signature-kit/engine` README now documents the offline `pdfSignaturesLayer` and the timestamp-capable `pdfTimestampSignaturesLayer()` with `PdfTimestamps`, the `nodePdfSigningLayer({ fonts, network })` network policy, decoded `nodeValidationLayer` options and per-call isolation, `NetworkPolicy.resolveHost` as an `Option`, the `httpResourceLoaderLayer` deadline, URL-keyed evidence caches and the `fetchedEvidenceUnusable` warning. It adds the `rpc-signing-handlers`, `rpc-tools-handlers`, `vision-cpu` and `node-vision` subpaths with a Node RPC server and a Node vision example, the runtime contract coverage, the typed `phase`/`status` of WebAssembly and font load failures, `schemaName`/`issueMessage` on rejected input, and the nine error families.

The `@signature-kit/browser` README documents the on-demand OTLP exporter chunk (ES module workers, `assets/observability-otlp-*.js`, one-second install deadline, Debug-only exporter codes), batch terminal states and release, and a Vision section for the `WebGpu` service and the browser detector layers.

### README snippet fixes

The `@signature-kit/browser` README now shows a viewer owned by an application `Scope` that is closed on unmount and on Vite HMR dispose, instead of the runtime's internal scope. The `@signature-kit/engine` README guards the first display list before painting it, adds a usage check to the Node `inspect.mjs` example, and lists all seven art letterheads (including `ascii`) and ten classic letterheads (including `photo`).

### Interruptible A1 signing and structured decode failures

`withA1` (engine and `LocalClient`) no longer masks interruption while it opens the A1 session, opens the document, or resolves the stamp and hashes the preparation. Each of these steps registers its rollback in the same atomic step that creates the resource, so an interruption at any point leaves no revision, preparation, or installed A1 session behind. `A1Sessions.open`, `PdfSignatures.prepare` and `Documents.open` accept an optional rollback scope for this. Without one, each owns its rollback until it returns its value from an uninterruptible region, so a standalone call that is interrupted, even at its trace span's end, closes the session, releases the document, or releases the preparation and preview. `Documents.openBlob` and `Documents.retain` follow the same rule. `LocalClient.openDocument`, `openA1` and `preparePdf` roll back the same way. If an interrupted call already recorded its result, the client undoes that bookkeeping too, so an idle worker can still shut down. Equivalent preparations share one preparation id. Each acquisition holds its own claim on the shared preparation. Cancelling any of them, including the one that stored it, no longer releases a preparation that was already returned to another caller. `LocalError` gains two optional fields, `schemaName` and `issueMessage`. They are set when the ICP-Brasil options, verification options, batch input, external signer, or document-open options fail to decode. `issueMessage` names declared fields only. Record keys and unexpected keys supplied by the caller appear as `<key>`, judged by the union member that reported the issue. The message never includes the rejected input, even when the decode ran with `reportInput`. The localized message is unchanged. ICP-Brasil validation data and document validation now read the revision bytes and hash from the leased revision. Releasing the document during the operation no longer fails it.

### Protocol 23: batch stamp outcomes as `Result`, shared schema owners

**Protocol 23.** In `WorkerBatchPrepareInput`, each document's optional `rendered` field is now a `Schema.Result(RenderedStamp, LocalError)` instead of a union of the rendered stamp and a `LocalError`. The browser client records a failed stamp render as a `Result` failure, and the worker turns it into that item's `needsAttention` reason while its siblings still prepare. `RenderedStamp` and `RenderedStampOutcome` are exported from `@signature-kit/engine/rpc`. The stamp bytes still travel as an exact `ArrayBuffer` copy, so a slice or `SharedArrayBuffer` source is copied before it is sent. Upgrade the browser client and worker together for RPC protocol 23.

- `protocolMismatchError` is now an `Effect` that fails with `ProtocolMismatchError`, narrowed with the wire schema instead of `Object.assign`.
- `LocalError.fromPdfCore(code)` and `LocalError.fromCompose` build a `LocalError` from a PDF core or compose failure.
- Page indexes in `PdfInspection`, `PdfPlacementContext`, batch anchors, placements, text placement `pageIndexes`, `visibleRect.pageIndex` and `PdfWidget.page` are bounded to the WASM uint32 range. `PlacementBox`, `PlacementPage` and the `PdfInspection` pages reuse the PDF core box and page schemas.
- `A1Details.cpf` and `A1Details.cnpj` must be 11 and 14 digits, like the certificate's Brazilian fields.
- PDF core results that promise `Uint8Array<ArrayBuffer>` reject `SharedArrayBuffer`-backed arrays, including ZIP output, through one `ArrayBufferBytes` schema.
- One `Locale` schema (`"pt-BR" | "en-US"`) replaces the per-family locale literals: `LocalErrorMessageLocaleSchema`, `ComposeErrorMessageLocale`, `PdfCoreErrorMessageLocaleSchema`, `ParsersErrorMessageLocale`, `VisionErrorMessageLocaleSchema` and `ValidationLocale` are removed. `SignatureKitErrorLocale` stays. Each family keeps its own default locale.
- `PdfCoreDiffChangeKindSchema` moves from `@signature-kit/engine/wasm/tool-schemas` to `@signature-kit/engine/wasm/config`, where revision changes reuse it. `PdfCoreColorChannelSchema` is exported from `@signature-kit/engine/wasm/config` and `renderScaleSchema` from `@signature-kit/engine/wasm/tool-schemas`.
- `extractText` and `extractTextWithPdf` report malformed bytes or options as `ParsersError` with `code: "invalidOptions"`, a `schemaName` and an `issueMessage`. The localized message is unchanged.
- Internal: byte joins and comparisons use `Bytes.concat` and `Bytes.Equivalence` from `effect`.

### Vision CPU backends move to the engine; WebGPU is a service

SKVM parsing, CPU inference, detection decoding and the `vision.wasm` backend now live in `@signature-kit/engine/vision-cpu`. `@signature-kit/engine/node-vision` exports `nodeVisionLayer(skvmBytes, options?, wasmUrl?)`, which runs the JavaScript CPU path or reads `vision.wasm` from a file URL. `@signature-kit/browser/vision` keeps only the WebGPU backend and the browser layers.

Breaking changes in `@signature-kit/browser/vision`:

- WebGPU comes from the new `WebGpu` service. Provide `WebGpu.layerNavigator` (it reads `navigator.gpu` and reports no adapter when WebGPU is missing) or `WebGpu.layer(provider)`. `visionDetectorWebGpuLayer` requires `WebGpu`. `visionDetectorBrowserLayer` uses it when provided and runs on the CPU otherwise.
- The third argument of `visionDetectorBrowserLayer` and `visionDetectorCpuLayer` is the compiled `vision.wasm` module instead of a `{ gpu, wasmModule }` bag, and the `VisionBrowserRuntime` type is removed. `visionDetectorWebGpuLayer` no longer takes a third argument; its GPU comes from `WebGpu`.
- `parseSkvmModel`, `inferSkvmChwCpu`, `inferSkvmSlotChwCpu`, `decodeSkvmDetections`, `decodeSkvmOrientation`, `VisionDetectorOptionsSchema`, `VisionBackendSelectionSchema` and the `VisionDetectorOptions` and `VisionBackendSelection` types are imported from `@signature-kit/engine/vision-cpu`.

Fixes:

- A lost WebGPU device is observed. Auto mode falls back to the CPU and forced WebGPU fails with `vision.BACKEND_UNAVAILABLE`.
- `vision.wasm` pointers and lengths are read as unsigned 32-bit values, every upload is released on every exit, and a trapped instance is discarded and rebuilt on the next page.
- `vision.wasm` results are bounds-checked against memory and must hold exactly the declared records. Unknown class ids, non-finite values and out-of-range values fail with `vision.INFERENCE_FAILED` instead of being skipped or truncated. Class 3 maps to `stampObstacle`.
- The `vision.wasm` exports are checked for arity as well as presence.
- `maxDetections` is bounded to the unsigned 32-bit range on every backend, and vision page indices are bounded to the WASM page index range.
- Schema failures on vision options, page input, results and exports carry `schemaName` and `issueMessage` on `VisionError` and keep the localized message.

## @signature-kit/browser@2.0.0-rc.8 (rc)

### Lazy workers on the native Effect RPC worker protocol

`localClientLayer` no longer starts a worker while the layer is built. The tools worker starts on the first document or tool call, and the signer worker only for A1, signing or `prewarm()`. Worker creation failures now surface on that first call as `workerUnavailable`. Each worker runs in its own Effect RPC worker protocol session, with no second client-side supervisor. A session is cached only after its worker answers `Hello`, so a worker that never completes the handshake is replaced on the next call. Calls admitted to a session never reach that session's replacement: when a worker crashes, its in-flight and queued calls fail with `workerUnavailable`, and its handles become stale. An idle tools worker is reclaimed only when no call is running and no document is open, without heartbeat requests. Registered fonts reach every new tools worker as the protocol's initial message. `client.instanceId`, `client.capabilities`, `client.offscreenCanvas` and `client.onlineValidation` are now effects. Client options are validated when the layer is built.

### Complete printable views, bounded composition memory and tighter worker contracts

- `renderDocument`, `renderView` and `composeView` print only views that finished loading. They wait until every provided Layer and enabled query settles, for up to 2 s, and then fail with `ComposeError` (`invalidDocument`) if anything is still loading, failed (including a query or `queryMany` entry that ended in a typed failure), kept off the server (`{ server: false }`) or deferred because its state cannot be serialized (such as a `Schema.Redacted` Model). Disabled queries and empty `queryMany` lists do not block printing.
- Composition checks the 128 MiB request budget before it copies attachments. `ComposeOptionsSchema` rejects attachments over 128 MiB in total, the encoder accounts for fonts, images, photos, the request header and attachment metadata before it reserves attachment space, and a graphic whose payload exceeds the budget fails with `invalidDocument` instead of reaching the engine. The aggregate check reads lengths through the intrinsic typed-array getters, so an overridden `byteLength` cannot bypass it.
- `compose` and `composeDocument` always validate the document, and the worker composes through them. Validation no longer depends on object identity, and `composeDecoded` is no longer exported.
- The browser client validates `composeDocument` input before sending it. Invalid or over-budget input fails with `LocalError` (`pdfComposeFailed`, `composeCode: "invalidDocument"`) instead of a defect.
- Composition, stamp and appearance bytes (including the options `PdfResolveStamp` returns) cross the worker as binary through structured clone instead of Base64, as dedicated exact copies: subarrays send only their bytes and `SharedArrayBuffer` views are copied. Caller buffers are never transferred. The public JSON codecs of the domain schemas still use Base64.
- `Hello` declares only the `protocolMismatch` error and parser methods declare only `ParsersError`; `ParserExtractText` keeps `LocalError | ParsersError`.
- Upgrade the browser client and worker together for RPC protocol 22.

### Signature verification errors and secret cleanup

- `verifySignatureCheck` (`@signature-kit/engine/wasm/codecs`) now returns `Effect<boolean, CryptoError>`. `false` only means the signature does not match its data. A public key that cannot be imported or used fails with the `CryptoError` from `effect/crypto`, and an unsupported curve or hash fails with an `Unsupported` reason.
- CMS verification fails with `cms.VERIFY_ERROR` when a key cannot be used and with `cms.UNSUPPORTED_ALGORITHM` for an unsupported signature or message digest algorithm (such as SHA-224), instead of reporting `signatureMismatch` or `digestMismatch`.
- PDF verification reports `integrity: "unsupported"` for unsupported CMS algorithms and fails with `LocalError` `pdfReadFailed` carrying `cmsCode` or `pdfCode` when a signature or timestamp cannot be verified for technical reasons, instead of reporting it as invalid.
- RFC 3161 timestamp checks fail with `cms.VERIFY_ERROR` or `cms.UNSUPPORTED_ALGORITHM` when the TSA key cannot be used and no other token verifies, instead of `invalidToken`. OCSP and CRL evidence reports the new `unverifiableSignature` revocation reason.
- The ECDSA self-check of detached CMS signatures reports codec load failures as `PdfCoreError` instead of returning `false`.
- PDF decryption passwords, PKCS#12 requests and decoded private keys are wiped on failure and interruption paths. The browser worker wipes the PFX it receives for `A1Open` and `A1Read`. Opening a PKCS#12 file can be interrupted while the codecs module loads.

### Released documents stop serving reads, Node signing takes custom fonts, one parser event per extraction

- Releasing a document now drops its cached page views right away, even if a signature in progress still holds the revision. `readPage`, `renderPage`, `inspect` and `findText` on a released handle fail with `unknownHandle`, so a worker can no longer rebuild an image cache after it has been told about the release. The parsed signing session stays open until the running callback ends.
- **Breaking:** `nodePdfSigningLayer` is now a function. Call `nodePdfSigningLayer()` for the default assembly, or `nodePdfSigningLayer({ fonts })` to register custom font faces before the stamp resolver is built, so `StampConfig.fontFamily` can use them. Composing `withRegisteredFonts` around the layer is no longer needed, and it no longer type-checks.
- `extractText` and `extractTextWithPdf` emit exactly one `parser.parsed` or `parser.failed` event per call. Format detection and the nested CSV, ZIP and XLSX parsers no longer emit their own events.
- Browser WebAssembly loads close the connection when they are interrupted while the response body is being read.

### Explicit PDF backends, reliable release notifications and safer revision lifetimes

- The PDF engine and document store now require their backend explicitly. `localRuntimeLayer` and `pdfEngineLayer` need `SigningPdfCore` and `PdfTools` from `@signature-kit/engine/wasm/pdf-signing-core`; a missing backend is a type error instead of a runtime defect. In Node, wrap `PdfCore` with `pdfCoreBackendLayer`. The `node*Layer` assemblies already do this. A signing-only runtime provides `pdfToolsUnavailableLayer`, and its tool operations fail with `operationUnavailable`. `PdfCoreLoader` is removed.
- `Documents.onRelease` registers an invalidation callback for the lifetime of a scope. Every release runs the callback, including releases made by `PdfSignatures`, batches and fitting. The browser worker no longer re-provides `Documents`, so releasing a signed or preview revision also clears its rendered-image cache.
- A revision stays open while the code using it is still running. If the revision is released or the caller is interrupted during that time, its parsed signing session closes only after the callback ends.
- **Breaking:** `PdfEngine.withRevision`, `A1Sessions.sessionLock`, `A1Sessions.certificate`, `A1Sessions.sign` and the symbol-keyed `Documents` store methods are no longer public. `A1Sessions` exposes `open`, `close`, `validate` and `details`. Rubric fields are added with `PdfSignatures.addRubricFields`.
- **Breaking:** `StampResolver` moves to `@signature-kit/engine/pdf-signatures`, and the engine no longer looks for it at runtime. `stampResolverLayer` (from `@signature-kit/engine/pdf-stamps`) renders stamp and rubric configurations. `stampResolverUnavailableLayer` accepts only pre-rendered appearances. `batchRuntimeLayer(config)` and `withA1` require a `StampResolver`. `withA1` gives callbacks an `A1Signer` that has no extra requirements. `batchesLayer` and `makePrepareOptions` are removed.
- **Breaking:** `pdfSignaturesLayer` requires `ComposeRuntime`. `extractText` no longer reads `PdfCore` from the context. Use `extractTextWithPdf` for PDFs; it emits the same parser events.
- Scoped releases (`withA1`, `fitPdf`, batches) no longer turn a failed release into a defect. A handle or session that is already gone is ignored. Any other release failure is logged, and the operation keeps its original result.
- Worker WebAssembly downloads cancel the response body when a request fails or is interrupted. Failed parser module loads are retried on the next request instead of being cached.

### Explicit validation dependencies and technical-fault classification

### Breaking changes

- `documentValidationLayer` requires an `EvidenceFetcher` in its environment and no longer falls back to offline validation when it is missing. Use `offlineDocumentValidationLayer` for offline-only validation.
- `evidenceFetcherHttpLayer`, `httpResourceLoaderLayer` and `collectValidationData` require an explicit `NetworkPolicy`. Provide the new `defaultNetworkPolicyLayer` (checks hostnames and literal IPs, no DNS resolution), `networkPolicyLayer(options)` or, in Node, `nodeNetworkPolicyLayer(options)`, which also checks and pins every resolved address. `nodeValidationLayer` and the browser worker provide one.
- `ByteSource` (font faces and `loadImage`) accepts `Effect.Effect<Uint8Array, ComposeError>` instead of `() => Promise<Uint8Array>`.
- A custom trust anchor whose certificate cannot be decoded fails validation with `ValidationError` code `invalidTrustAnchor` instead of being skipped.

### Fixes

- Document validation reports `unreadableDocument` or `encryptedDocument` only for document faults (invalid, encrypted, damaged, incomplete or over-limit PDFs). A PDF core or codecs WebAssembly module that fails to load or does not export a required signing operation, a closed document and a closed runtime fail validation with `LocalError` and keep the `pdfCode`. A missing signing export now reports `pdfCore.WASM_LOAD_FAILED` instead of `pdfCore.UNSUPPORTED_FEATURE`.
- Signature contents, revision changes, DSS data, certificates, CMS bodies and RFC 3161 tokens that are malformed still count as missing or invalid evidence, but a backend failure while reading them fails validation instead of marking signatures as broken or timestamps as invalid.
- The trust-anchor index used to detect `forgedTrustAnchor` is cached only after it builds successfully. A codecs load failure fails validation with `LocalError` code `operationUnavailable`, and the next validation retries.
- The browser worker provides `defaultNetworkPolicyLayer` to online validation explicitly.

### Product events and lifecycle as Streams; OpenTelemetry instrumentation replaces the PostHog sink

**Breaking:** listener callbacks are replaced by Effect Streams, and the PostHog sink is removed. SignatureKit is now instrumentation only: spans, metrics and logs go to whatever tracer, metrics exporter and logger the application provides. The zero-PII event schema is unchanged.

- `@signature-kit/engine/events`: `SignatureKitEvents` stays optional: services read it with `currentEvents`, which falls back to a disabled service. `eventsLayer(config)` owns a sliding `PubSub` and exposes `events: Stream<SignatureKitEvent>` and a scoped `subscribe` Effect. Sampling, dedupe and per-minute limits keep their state in a `Ref` and use `Clock`. `TelemetryConfig` no longer has `onEvent`. Invalid configuration fails the layer build instead of being clamped or dropped. The optional `bufferSize` sets how many events a slow subscriber keeps. `createEventEmitter` and `EventListener` are removed.
- Services capture the events service when their layer is built: the browser `localClientLayer`, `Parsers` and A1 sessions. `observe` takes an `Operation` literal first and no browser version. The RPC subpath exports `makeObserver` and `currentEvents` in place of `observe` and `observeParser`.
- Each public operation runs in a `signatureKit.<operation>` span and records the `signatureKit.operations` counter and the `signatureKit.operation.duration` timer. Metric attributes are `operation`, `status` and `code` only. Operations log at Debug, and the library never logs above Debug. Failed SignatureKit spans, including RPC client spans and all worker spans, end with a sanitized cause (error tag and code, no message or stack). Callers still receive the original typed error. The library installs no tracer, metrics exporter or logger in the application runtime, so nothing is exported or printed unless the application provides them.
- `@signature-kit/browser`: `onLifecycle` is replaced by the optional `Lifecycle` service and `lifecycleLayer`, with a `changes` Stream and a scoped `subscribe` Effect. A new subscriber first receives the 16 most recent lifecycle events. On `SignatureKit`, `lifecycle` exposes `changes` and `telemetry` exposes `events` (product events only), and `lifecycle.subscribe` / `telemetry.subscribe` now return a scoped `Stream` instead of registering a listener. `SignatureKitSettings` no longer accepts `onLifecycle` or `telemetry.onEvent`.
- `createAnonymousPostHogSink` is removed with no replacement in the library. Export through OTLP instead: provide `OtlpTracer.layer` / `OtlpMetrics.layer` with `OtlpSerialization.layerJson`, an `HttpClient` and `Logger.layer([])` under the exporters at your edge, and point them at your own relay or any OTLP-compatible collector.
- RPC tracing is enabled: page calls create `signatureKit.rpc.<Method>` spans, and the worker continues the trace in `signatureKit.worker.<Method>` spans.
- **Protocol 22.** `Hello` takes an optional `init: WorkerInit` (`@signature-kit/engine/rpc`) that carries the registered `fonts` and the worker's `observability` (`ObservabilityConfig`: `traces`, `metrics`, `logs` URLs, plain `headers`, `resource`, `exportIntervalMs`, `console: { level, format }`). The client sends it on the `Hello` that opens each worker session, and the worker installs it before answering. Registered fonts no longer travel as the RPC worker protocol's initial message. Clients and workers on different protocol versions fail with a typed `protocolMismatch`. The worker builds OTLP exporters over `fetch` with `credentials: "omit"`, `referrerPolicy: "no-referrer"` and `redirect: "error"`, plus a console logger, in its own isolated runtime. Without the option, the worker exports and prints nothing. Upgrade the browser client and worker together.

### `toVisibleRect` exports against the page geometry

- `toVisibleRect(placement, page)` takes the `PlacementPage` geometry (`{ pageIndex, ...page }` from `client.readPage`, or a page of `pdfPlacementContext`) and no longer accepts a rendered viewport. A viewport carries only the combined page and viewer rotation, so with viewer rotation it produced a rectangle in the rotated frame, and `signPdf` signed at a different position. The result now matches the `placement.toVisibleRect` Effect and the rectangle drawn on screen for every combination of `/Rotate` and viewer rotation.

### Layer-only, Effect-native browser API

- **Breaking:** `createSignatureKit()` is removed, together with the kit-owned `runtime`, `runPromise`, `layer` and `dispose`. Provide `SignatureKit.layer(settings)` to your app, or build a `ManagedRuntime` from it at your application edge. The layer also provides `LocalClient` and `SignatureKitEvents`; the `client` field on `SignatureKit` is removed in favor of `yield* LocalClient`.
- `SignatureKit` adds `documents.open`, `documents.inspect`, `documents.fit` and `documents.release`, and a `parsers` namespace with `parseCsv`, `writeCsv`, `parseXlsx`, `writeXlsx`, `parseDocx`, `parseRtf`, `scanXml`, `zipList`, `zipReadEntry`, `zipCreate`, `zipExtract` and `extractText`. Every method returns an `Effect`; **breaking:** `lifecycle.subscribe` and `telemetry.subscribe` return a scoped `Effect` instead of an unsubscribe function.
- **Breaking:** `createViewerController`, `openViewer`, `createThumbnailCache`, `createPlacementController` and `mountPage` return scoped Effects. Controllers expose `state` and `changes` instead of `getState`, `subscribe` and `close`, and their operations are Effects. Closing the scope releases documents, DOM nodes and fibers; later operations fail with `LocalError` code `runtimeClosed`. Thumbnail leases and placement attachments last for the caller's scope, and `AbortSignal` options are replaced by Effect interruption.
- **Breaking:** `mountPage` needs the `PageMounts` service (provided by `SignatureKit.layer`); the latest mount on an element wins. `paintPage` no longer arbitrates concurrent paints on one canvas; interrupt the previous paint instead. Thumbnail URLs on loan stay valid after the cache closes.
- Viewer, thumbnail and composition cleanup ignores `staleHandle` and `runtimeClosed` release failures and logs other release failures at debug level.

### Browser worker supervision and controller fixes

- Interrupting a call no longer terminates a busy tools worker. The health check after an interruption runs only when no other call is in flight and uses the `control` deadline, so open viewer and document handles survive rapid page changes, closing a viewer during validation and aborted thumbnails.
- Thumbnail renders use their own `thumbnail` timeout class (30 s by default, configurable through `timeouts.thumbnail`). A thumbnail timeout no longer replaces the tools worker, and the worker drops queued render tickets whose callers were interrupted before they started.
- The signing worker starts on the first signing, A1 or prewarm request instead of when the client layer is built. Parsing, composing and rendering start only the tools worker.
- Documents opened or composed through the client keep an idle tools worker alive until they are released, so `idleTimeoutMs` no longer invalidates live handles.
- `releaseDocument` is a no-op for handles from a replaced, evicted or closed worker and for handles that were already released. Viewer, thumbnail, `fitPdf` and `documents.compose` cleanups no longer die on stale handles.
- Viewers opened from `source` and thumbnail caches reopen their document after a `staleHandle` error, and a thumbnail cache retries a document whose first open failed.
- `createThumbnailCache` accepts several sources through `acquireFor(key, source, pageIndex, { scale })` and `releaseSource(key)`. `source` is optional when only keyed sources are used.
- `toVisibleRect(placement, viewportOrPage)` and the `placementController.toVisibleRect` Effect produce the `visibleRect` field accepted by `signPdf`.
- `SignatureKit` is an Effect service with `signer`, `documents`, `lifecycle` and `telemetry`, and controllers no longer create their own runtimes.
- Controllers created on a disposed runtime start closed and reject their operations with `LocalError` code `runtimeClosed`. Attaching a closed placement controller also fails with `runtimeClosed`.
- `createAnonymousPostHogSink` requires an HTTPS host. `allowInsecureLocalhost: true` permits `http:` only for `localhost`, `127.0.0.1` and `[::1]`.
- `RegisteredFont` is the engine `ComposeFont` type.

### Placement controller click-to-place, keyboard nudge, fixed size and label

- `createPlacementController` requires `page` (the `PlacementPage` geometry of the rendered page). Drag, resize, click and keyboard moves clamp to its exact CropBox in PDF points, so placements on pages rendered at fractional scales no longer fail with `placementRectOutsidePage`. Movement uses the rendered orientation (`viewport.rotation`), and `toVisibleRect` exports against the original `page`, so viewer rotation no longer signs a different rectangle. The initial rectangle is fitted inside the page with `clampPlacement` and no safe margin; a `resizable: false` rectangle larger than the CropBox fails a schema assertion at construction.
- `createPlacementController` accepts `resizable` (default `true`). With `resizable: false` the controller renders no resize handle and the placement keeps its size.
- `clickToPlace: true` centers the placement on the clicked or tapped point of the page, clamped to the page bounds. It commits on release of a primary pointer that never moved more than 8 CSS pixels from where it went down; cancelled touches, page drags and gestures on the placement do not move it.
- The placement element is focusable with `role="button"` and an `aria-label` taken from `label` (default `"Signature placement"`). Arrow keys move the focused placement 1 PDF point, `Shift` + arrow 10 points, clamped to the page, and publish to `changes` like a drag.

### Shared WASM allocation and simpler engine imports

All six engines now use `sk_alloc` and `sk_free` for 8-byte aligned buffers. Raw WASM callers must initialize input bytes before use. The browser worker imports parsers from `@signature-kit/engine/parsers`. Use that path and `@signature-kit/engine/node` in place of the former `/wasm/parsers` and `/wasm/node` aliases.

The engine removes the entire `@signature-kit/engine/pdf-models` subpath, including its schemas and types. It also removes `CatalogEntry`, `CatalogGrid` and `CatalogGridProps` from `@signature-kit/engine/pdf-blocks`. Compose signable documents with `Letterhead`, `DocumentHeader`, `ProposalItems`, `Facts` and `SignaturePanel`. The six error families still classify and localize engine failures. The unused `PdfError`, `SigningError`, `ParserError` and `RuntimeError` constructors have been removed.

### Signature stamps show only what the certificate proves

- Breaking: `PdfSignatureBadgeContentSchema` keeps only `verificationUrl`; the badge derives the "Verifique em" label from it and rejects an address that claims an identity, time or level. The badge's signer name, CPF/CNPJ, organization and issuer always come from the signing certificate, and the time from the preparation clock. `signerName`, `documentId`, `organization`, `issuerName`, `signingTime` and `legalBasis` were removed, and `prepare` fails with `stampIdentityMismatch` when `content` carries any of them. `BadgeSigningTimeSchema` and `verificationLabel` were removed.
- Breaking: the `visible` appearance no longer accepts `lines`; it always shows the certificate holder, holder kind and preparation time. Composed stamps and rubrics take only `role`, `reason` and `location` from `fields`.
- The browser client rejects removed badge keys and `visible.lines` with `stampIdentityMismatch` before sending `preparePdf` or `prepareBatch` to the worker, matching the engine.
- The ICP-Brasil level (`StampFacts.level: "icpBrasil"`, the qualified legal copy on the badge and the ICP-Brasil line on stamps) now requires the certificate chain to reach a bundled ICP-Brasil root offline at the signing time, in addition to the e-CPF/e-CNPJ holder profile. Other certificates get the `electronic` level and the neutral "Assinatura eletrônica" wording. No network request is made.
- `prepare` also rejects composed stamps that name another issuer after "emitido por" or claim a "qualificada" signature without the `icpBrasil` level.

### Keep returned revisions open and reject stale handles locally

Revisions returned by `optimizePdf`, `optimizePdfToTarget`, `transformPdf`, `splitPdf`, `redactPdf` and `sanitizePdf` now keep an idle tools worker alive until they are released, like documents from `openDocument`. Calls that take a handle (inspect, read, render, find text, export, merge, compare, verify, validate and the PDF tools) now fail with `staleHandle` on the client, without sending the request, when the handle belongs to a worker that has since been replaced.

## @signature-kit/browser@2.0.0-rc.7 (rc)

### Custom registered fonts in signature stamps

`extendFontLibrary` and `withRegisteredFonts` are exported from `@signature-kit/engine`, `@signature-kit/engine/fonts` and `@signature-kit/engine/node`, so Node signing layers can register custom font faces once and use them in `StampConfig.fontFamily`.

In `@signature-kit/browser`, fonts registered through `registerFonts` are now shared with stamp resolution (`PdfResolveStamp` and single-worker signing) and are automatically re-registered if the tools worker is reclaimed or respawned.

## @signature-kit/browser@2.0.0-rc.6 (rc)

### Browser factory, workers and PDF controllers

Add the browser factory and Vite plugin, local worker lifecycle notifications, opt-in anonymous telemetry, framework-independent PDF viewing, thumbnails and signature placement, and resident worker fonts.

### Worker-only private keys, offline validation and DNS-aware host checks

- Private keys no longer open on a browser main thread, meaning any scope with `window` and `document`. There, `Codecs.pkcs12` fails with `CryptoError` `crypto.UNAVAILABLE_CONTEXT`. `openA1RawSigner`, `openA1RawSignerFromBundle`, `readA1Certificate` and `A1Sessions.open` fail with `LocalError` `operationUnavailable`. The signing core from `signingWorkerModuleLoaderLayer` fails with `PdfCoreError` `pdfCore.UNSUPPORTED_FEATURE`. Dedicated workers, Node, Bun and Deno are not affected. To sign from a page, use the `@signature-kit/browser` workers.
- `A1Sessions.share`, `A1Sessions.adopt` and `SharedA1SessionSchema` are removed. A closed A1 session cannot be reinstalled.
- `nodeValidationLayer({ network: false })` uses the new `offlineDocumentValidationLayer`. An `EvidenceFetcher` elsewhere in the environment no longer turns on online validation, and `mode: "online"` fails with `networkUnavailable`.
- `NetworkPolicy` gains `resolveHost`. `nodeNetworkPolicyLayer(options)` from `@signature-kit/engine/node` resolves each host through the system resolver. If any resolved address is loopback, private, link-local, unspecified or unique-local, the request fails with `blockedHost`. `nodeValidationLayer` uses this policy. `networkPolicyLayer` still checks only the hostname. `evidenceFetcherHttpLayer` and `httpResourceLoaderLayer` check the policy before every request. A host that cannot be resolved fails with `transport` or `assetLoadFailed`.
- `xlsxRows` counts every row as at least one cell, so empty rows no longer get past `maxCells`.
- The browser signing core is reference counted like the other engines. An idle instance is released after 30 seconds, and an instance that traps is replaced on the next call. The module is compiled only once.
- In Node, concurrent cold loads of the same `.wasm` file compile it once.
- `VisionError` and `EvidenceFetchError` are now part of the `RuntimeError` family. `formatSignatureKitError` returns pt-BR and en-US text for their codes.
- `@signature-kit/engine/contracts/rpc` and `@signature-kit/engine/contracts/signing` are exported.
- The package build deletes retired `.wasm` files from `dist/wasm`. The published package contains exactly six WebAssembly engines.
- `releaseBatch` now invalidates the tools-worker copies of every preview and signed revision in the batch. This includes previews whose items were later confirmed.
- `registerFonts` accepts faces that share one backing buffer. Each shared buffer is copied, not transferred, so your buffer is not detached.
- A viewer subscriber that throws no longer blocks the other subscribers. `close()` still releases the viewer store and ends `changes`.

### In-memory batches on one worker, no span telemetry, `effect` as a peer

- `effect` is a peer dependency of both packages (`>=4.2.1 <5.0.0`). Install it next to them: `npm install @signature-kit/browser @signature-kit/engine effect`.
- Batches run in the runtime worker and live in its memory. `prepareBatch`, `confirmBatch`, `retryBatch`, `cancelBatch`, `batchEvents` and `releaseBatch` work as before; reloading the page or closing the worker discards the batch. `resumeId`, `deleteBatch`, the `persistence` capability, the `resumeBatches` worker option and the `batchResumeUnavailable`, `batchLocked`, `batchStorageFailed`, `batchStorageQuota`, `batchStorageCorrupt` and `batchResumeMismatch` codes are removed, and batch snapshots no longer carry `signingWorkers`.
- The signing helper pool is removed: the `signingWorkers`, `createSigningHelper` and `signingHelperTimeout` worker options and the `@signature-kit/browser/signing-helper`, `@signature-kit/browser/signing-helper-server`, `@signature-kit/engine/signing-helper` and `@signature-kit/engine/signature-compute` entry points.
- Worker span telemetry and OTLP export are removed: `@signature-kit/engine/telemetry`, `@signature-kit/browser/telemetry-otlp`, `@signature-kit/browser/worker-telemetry`, the `tracing` and `telemetry` worker options, `LocalTelemetry`, `collectTelemetry()` and the optional OpenTelemetry peers. Product events from `@signature-kit/engine/events` (`onEvent`, `telemetry` sampling options) are unchanged.
- Upgrade the browser client and worker together for RPC protocol 20.

### Use Effect 4 services with a consumer-owned ManagedRuntime

Use `ManagedRuntime.make(layer)` and `runtime.runPromise(program)` in async entry points. The Promise clients, shared Node helpers and signing worker server subpath have been removed. Use `withA1` for scoped signing, `fitPdf` for byte budgets and the optional `eventsLayer` for product events.

Upgrade the browser client and worker together for RPC protocol 20. Use `composeDocument`, `zipExtract` and `paintPage` for composition, ZIP extraction and painting.

## @signature-kit/browser@2.0.0-rc.5 (rc)

### Scoped A1 signing, stamp placement and browser resource management

Read A1 details and sign multiple PDFs in one scoped session on Node and in the browser. Choose existing fields or visible page coordinates, control rubric placement and preview customized stamps. Share browser clients and release owned viewer, thumbnail, composition and byte-budget revisions automatically.

Upgrade the browser client and worker together for RPC protocol 17. The new certificate read operation preserves an active signing session.

### PDF viewer

Keep the current page visible during redraws and expose rendering status and diagnostics. Align and clip overlays on cropped, rotated and scaled pages, limit bitmap memory at high zoom, improve search across styles and line breaks, scroll to active results and support telephone and email links.

## @signature-kit/browser@2.0.0-rc.4 (rc)

### Composition, signing and viewer improvements

- Compose PDFs with typed styles, conditional style merging, inherited typography and column-based data tables.
- Use custom A4 artwork for letterheads, browse bilingual letterhead and stamp catalogs, and check WCAG AA contrast.
- Generate rubric marks from a preset or configuration in Node and the browser worker.
- Navigate, rotate, zoom, search and validate PDFs with a disposable DOM viewer controller.

### Node PDF signing, certificate serial numbers and target-size optimization in Promise APIs

- `@signature-kit/engine/node` (`@signature-kit/engine/wasm/node`) now exports `signPdfNode` and `nodePdfSigningLayer` (`createPdfSignerClient` in `@signature-kit/engine/promise`) for complete PAdES PDF signing with configurable stamps and zero-PII events in plain Node/Bun apps without `effect`.
- `A1SigningProfile` now includes `serialNumber` directly on `parseA1Node().profile` and `readA1Certificate().profile`.
- `@signature-kit/browser/promise` `PdfDocument` now exposes `optimizeToTarget(targetMaxBytes, options)` backed by the worker's `optimizePdfToTarget` RPC.

## @signature-kit/browser@2.0.0-rc.3 (rc)

### Browser Promise client, worker tools, viewer and zero-PII events

Add disposable Promise clients (`@signature-kit/browser/promise`), privacy-preserving zero-PII events on the default worker, worker-side document composition (`withFonts`), configurable stamps, validation reports, rubric fields, lazy parsers and text extraction, and an accent-insensitive, rotation-aware page viewer (`mountPage`). Improve worker startup and cleanup in Safari and browsers with restricted storage.

## @signature-kit/browser@2.0.0-rc.2 (rc)

### PDF previews, local tools and book layout

Page rendering reports image substitutions, truncation and unsupported features. Page transforms retain attached files. Merging and rewriting signed PDFs require explicit permission to invalidate signatures.

The browser client advertises available tools and supports page reading, merging, redaction, sanitization, decryption and size targets. The viewer adds selectable text, search highlights and links. Vision supports SKVM v2 bilinear addition and identifies JavaScript inference separately.

Load precompiled codec, parser and composition modules on edge runtimes. Book pages support mirrored margins, alternating headers and running chapter titles.

## @signature-kit/browser@2.0.0-rc.1 (rc)

### In-house PDF composition

`@signature-kit/engine/compose` describes documents with typed component functions (`Document`, `Page`, `Stack`, `Heading`, `Paragraph`, tables, images and shapes) and lays them out in `compose.wasm` with bundled IBM Plex fonts. Themes, page backgrounds, first-page overrides, rotation and text decoration are supported. The browser worker exposes the same operation as `LocalClient.composePdf`.

### Document validation primitives

`validateDocument(pdf, options)` validates every signature and document timestamp in a PDF and returns a versioned, serializable `ValidationReport` (`signature-kit/validation-report`, version 1). Each signature carries an ETSI EN 319 102-1 indication and subindication, a `status` (`valid`, `validWithWarnings`, `invalid`, `indeterminate`) that also accounts for changes after signing, the signer with masked CPF/CNPJ, the chain to the trust anchor, the ICP-Brasil signature policy, the Lei 14.063 level, claimed and timestamped times with their source, integrity and coverage, classified changes after signing, revocation with source and origin, the PAdES LTV level, algorithms and the field page and rectangle. Messages for every stable code are provided in pt-BR and en-US.

Validation is `offline` (evidence inside the PDF) or `online` (AIA, OCSP and CRL fetched through `EvidenceFetcher` with a deadline, a request budget and caches). Nothing touches the network in offline mode. The ICP-Brasil roots ship as pinned, versioned data (`icpBrasilTrustStoreLayer`) and can be replaced with `trustStoreLayer`; embedded roots are never trusted, and a root that copies a trusted name with another key is reported as forged.

`@signature-kit/engine/validation-presentation` turns the report into pt-BR or en-US summaries, a revision timeline and field highlights. `signedRevision` returns the bytes a signature covers. `@signature-kit/engine/pdf-validation-report` composes an A4 validation report with a QR code, and `@signature-kit/engine/verification-link` defines the QR link format (`#sk=1&d=<sha256>`). The browser client exposes `validatePdf`, and the worker option `validationNetwork` enables online validation.

### Effect crypto services and named worker options

Engine layers hash, sign and generate identifiers through Effect's `Digest`, `SecureRandom` and `Signature` services. `localRuntimeLayer`, `pdfEngineLayer`, `pdfSignaturesLayer`, `batchesLayer` and `pdfVerificationLayer` list them as requirements; provide `webCryptoLayer` from `@signature-kit/engine/engine` next to them. `requestTimestampForImprint` requires `Digest` and `SecureRandom`.

`localWorker` and `signingWorker` take one options object: `localWorker({ tracing: true, signingWorkers: 2, createSigningHelper })`. Their entry points are `@signature-kit/browser/worker-server` and `@signature-kit/browser/signing-worker-server`.

The Canvas 2D painter (`paintDisplayList`, `prepareDisplayListImages`, `renderDisplayListImage`, `displayListImageBlobs`) moved to `@signature-kit/browser/canvas`. `displayListViewport` is in `@signature-kit/engine/wasm/display-list`.

Errors that wrap an ASN.1 decode failure carry its code in `asn1Code` instead of copying its message. Hash algorithm names are lowercase (`"sha256"`, `"sha384"`, `"sha512"`) in `a1Hash` options and revision digests.

### Local batch signing

`prepareBatch` reviews a set of document revisions against one signing template (existing field, fixed placement or named anchor) and returns a snapshot with a typed reason for every item that needs attention. `confirmBatch` signs the reviewed items, `batchEvents` streams the snapshot and ordered deltas, and `releaseBatch` frees the batch-owned handles. Batches keep a per-batch byte reservation and resume after a page reload without re-signing committed items.

### PAdES LTV and B-LTA

Signed revisions can be extended with a Document Security Store (certificates, OCSP responses and CRLs) and a document timestamp, producing PAdES B-LT and B-LTA documents that stay verifiable after the signer certificate expires.

### PDF toolbox

`PdfCore` gains `optimize` (lossless rewrite, opt-in JPEG recompression with `jpegQuality` and `maxImageDpi` downsampling, and sanitize switches), page `transform` (select, delete, reorder, rotate, crop, insert blank pages, flatten), `split` with exact byte limits, book-to-Markdown extraction and `findText` anchors. The browser worker exposes `optimizePdf`, `transformPdf` and `splitPdf`.

### WASM split per engine

The tools engine (`signature-kit.wasm`), the signing engine (`signature-kit-signing.wasm`) and the composer (`compose.wasm`) ship as separate modules with their own size budgets. `@signature-kit/browser/signing-worker` loads only the signing engine and returns `operationUnavailable` for tools operations.

### Choose where to sign

- `@signature-kit/engine/placement` adds a pure placement model. `SignaturePlacement` is a page index plus a PDF-space rectangle. `pdfToViewer` and `viewerToPdf` convert exactly between viewer pixels and PDF space across shifted CropBoxes, `/Rotate` 0/90/180/270, `UserUnit`, zoom and device pixel ratio.
- `movePlacement`, `resizePlacement` (keeps the stamp aspect ratio) and `clampPlacement` keep the stamp inside the page safe area. `snapPlacement` snaps to empty signature fields, letterhead signature zones, `____` lines next to "Assinatura"/"Assinado por" labels, and the labels themselves.
- `placementWarnings` returns typed warnings for text, existing fields, other signers, letterhead art and the page edges. Nothing is blocked silently.
- `suggestPlacement` and `suggestSignerPlacements` pick positions from geometry alone: signature zone, then text anchor, then free space after the last text. `rubricPlacements` and `rubricPlacementsFor` return rubric plans for every page except the signature pages, without overlapping other signers, and report typed notices for pages left without a rubric or rubricated over content. The context records `textPages` and `textLimited`; pages without extracted text are never auto-placed, and `mergePlacementContext` adds pages on demand.
- `@signature-kit/engine/signature-placement` adds `signatureFieldsFor`, which validates named placements before `addPdfSignatureFields`.
- The `PdfPlacementContext` RPC and `LocalClient.pdfPlacementContext` return page geometry, pdf-core text boxes, signature widgets and zones. The worker protocol is now 10.

### Signable documents, rubrics and configurable stamps

- `@signature-kit/engine/signatories` declares who signs: `Signatory`, `Signatories` (one to six, unique ids), `signatureFieldName`, `rubricFieldName` and `signatoryProgress`.
- `Letterhead` accepts `signatories` and reserves one rubric slot per signatory on every page that does not carry a signature field. `letterheadZones` publishes each letterhead's safe area, art bands, rubric slots and preferred signature zone, and `letterheadStamp` derives a stamp and rubric from the letterhead. `letterheadPlacementZones` returns the same zones as `PlacementZone` values (`art`, `rubric`, `signature`) for the placement model.
- `@signature-kit/engine/pdf-models` adds the `Proposal`, `Declaration`, `Contract` and `Minutes` documents and the `Parties`, `Clauses`, `Facts`, `Roster`, `Outcomes`, `SectionTitle` and `Prose` blocks.
- `@signature-kit/engine/stamp` adds the `StampConfigSchema` schema, four plain presets and nine art presets, `stampSize` and `handwritingPath`. `@signature-kit/engine/pdf-stamps` renders stamps and rubrics as Effect UI components (`Stamp`, `RubricMark`, `stampViews`, `composeStamp`, `signatoryAppearance`), plus `SignaturePanel` (one `/Sig` field per signatory in one or two columns, never split across pages) and `RubricStrip`.
- Art stamps (`ArtStamp`, `ArtRubric`, `stampSource`, `rubricSource`) use dither, halftone, glyph art, vector drawings or a duotone photo behind the text. `StampConfig.art` selects the style, intensity, fade shape, second color and photo. The art is composed as the page background under a print-safe coverage guard, so art that covers the text fails with `printCoverageExceeded`.
- The compose IR gains the `rubric` node and `pdf-ui` the `rubric` element: a push-button form field with one widget per page.
- `PdfSignatures.prepare` accepts `appearance: { kind: "stamp", pdf, signedAt, timeZone }`, `rubric: { name, marks }` (one composed mark per widget size) and `signatory`. The rubric is stamped in the same incremental revision as the signature, as a form fill. `PdfSignatures.fields` reports `rubrics` with the revision that wrote each value.
- Stamp identity comes from the certificate. `PdfSignatures.stampFacts` (`LocalClient.pdfStampFacts`) returns the holder name, masked CPF or CNPJ, issuer, legal level and signing time. `prepare` reads the composed stamp and fails with `stampIdentityMismatch`, `signatoryMismatch`, `stampTimeOutOfRange`, `stampNeedsVisibleField` or `rubricForeignValue`.
- The signing time is fixed at `prepare` (or by the stamp facts) and used for the signature dictionary, the CMS `signingTime` and the receipt. `confirm` fails with `preparationExpired` after 15 minutes.
- Only a read-only push button named `rubric-<id>` without an action is a rubric. `signatoryProgress` reports `rubricForeign` for a value written outside the signatory's own signature revision.
- `PdfVerification.compare` accepts a signatory's own rubric and the stamp's plain URI link in the revision of their signature. Revision changes gain the `link` kind.
- The bundled fonts gain `Sacramento` and `Mr Dafoe` (OFL) for typed signatures.
- The RPC protocol version is 13.

### Signature policies, revocation and timestamps

Preparation takes an explicit signature policy (for example `icpBrasilAdRbV11`). Verification checks the signer chain against OCSP and CRL evidence and validates RFC 3161 signature timestamps, reporting a typed status per signature.

### Signing worker pool

The shipped worker signs batch items on up to four helper workers. Helpers receive the non-extractable `CryptoKey`, the certificate chain and the compiled signing module from the runtime worker, so the PFX is parsed once and the WASM is fetched and compiled once. Custom entries set the count with the `signingWorkers` option (0–64).

### Vector signature badge

`appearance: { kind: "badge" }` composes a vector ICP-Brasil badge into the signature widget before the ByteRange is hashed. The badge picks a full or compact variant by widget size, masks the CPF, accepts a PNG or JPEG logo up to 256 KiB, and adds a verification link when the widget and document permissions allow it.

### Vision runtime, conformance hardening, and zero-redundancy cutover

- Added zero-dependency Rust/WASM vision inference (`crates/vision`) with canonical `.skvm` v2 execution, DBNet++ post-processing, skew-aware reading order, anisotropic routing, and long-line splitting compatible with [`Licitei/sk-vision`](https://huggingface.co/Licitei/sk-vision).
- Added ECDSA P-256/P-384 signing, CAdES-B-T signature timestamps, `/DSS /VRI` support, strict AES decryption, fail-closed signed-PDF rewrite guards, online validation host allowlists with redirect rejection, and full-chain `ltv.selfContained` provenance.
- Verified conformance against `x509-limbo`, `Wycheproof` (3,964 vectors), `opendataloader-bench`, and 703 torture PDFs, while consolidating duplicates and cutting WASM sizes across all six bundles.

## @signature-kit/browser@2.0.0-alpha.1 (alpha)

### Engine and browser packages

The engine provides the RPC contract, local services and WebAssembly bindings.
The browser package provides the worker, client and viewer.

# Changelog

## 2.0.0-alpha.0

- Add a versioned browser worker runtime for immutable document revisions and scoped A1 signing sessions.
- Add offline PDF inspection, worker rendering and a framework-free canvas viewer.
