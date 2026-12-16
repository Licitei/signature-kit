## @signature-kit/engine@2.0.0-rc.10 (rc)

### Online validation and a runtime trust store in your own browser worker

`@signature-kit/browser/worker-server` is public again and exports `localWorker` and `LocalWorkerOptionsSchema`. Build your own worker module with `localWorker({ validation: { trustStore, network } })` to get the same validation options as `nodeValidationLayer` in Node: `trustStore` replaces the ICP-Brasil store, and `network` (the `NetworkPolicy` options) turns on online OCSP and CRL fetches, so `onlineValidation` is `true` in `Hello`. The options are checked against the schema before the worker boots (decode JSON with `LocalWorkerOptionsSchema` and `{ onExcessProperty: "error" }` so unknown keys are not dropped first); an unknown option such as the removed `validationNetwork`, or `network: false`, fails the worker with a defect. The published `@signature-kit/browser/worker` and the signing worker stay offline and unchanged in size.

Evidence requests from the worker now send no cookies and no `Referer`: each request gets its own `RequestInit` with only `credentials: "omit"`, `referrerPolicy: "no-referrer"`, `cache: "no-store"` and `redirect: "manual"`, and never inherits a `FetchHttpClient.RequestInit` (or its headers) from the worker's context. Before, the internal online worker sent the default `Referer`.

`@signature-kit/engine/document-validation` now owns the one validation options schema, `ValidationRuntimeOptionsSchema` (`{ trustStore?, network? }`), used by both `localWorker`'s `validation` and `nodeValidationLayer`; `NodeValidationOptionsSchema` and `NodeValidationOptions` stay as aliases of it. The module also exports the `TrustStoreSource` schema and `decodedTrustStoreLayer`, so browser apps can decode trust stores without the Node subpath.

### Batch admission, cleanup and terminal states

`Batches` from `@signature-kit/engine/batches` now counts the working set of every item still being prepared when it admits the next one. Before, two items prepared at the same time could both be admitted, and the larger one could then wait forever for byte permits. A signing item that waits for byte permits now also stops waiting when the batch is cancelled. Each prepared item owns its retained source, preview and preparation in its own scope. Explicit `release` and runtime shutdown run the same cleanup once. That cleanup releases every resource even when one release fails, and it removes the batch even when cleanup reports a defect. Release defects are no longer hidden in a debug log. Typed release failures are still treated as settled. A defect or interruption in a running batch now always ends the batch in a terminal state, so `events` completes and `release` is accepted. The batch reports `batchExecutionFailed` on the wire. The runner fiber exit keeps the original cause, while its span stays sanitized. Interrupting `prepare` while a stamp or font asset is loading, or while the signature is being prepared, now exits at once and releases what the item retained. If discarding an unselected item fails during `confirm`, the batch fails before any document is signed. A consumer still reading `events` when the batch is released now receives the terminal state. `prepare` decodes its input before reading the template, so a malformed direct call fails with `batchSelection` without touching any document.

`finalizeRelease`, which `makeFitPdf` and `makeWithA1` use, now lets defects through to the scope finalizer. `makeFitPdf` releases every split revision even when one release fails.

### Document handles recover from transient failures and A1 profiles are isolated

A document handle no longer remembers a transient failure forever. A failed Blob read, signing-module load, inspection, field read, text search, document digest or hash checkpoint is retried on the next request through the same handle, while a structurally broken PDF (`invalidPdf`, `encryptedPdf`, `unsupportedFeature`, `damagedXref`, `incompleteRevision`) stays cached and is not reparsed. `limitExceeded` is retried, because the PDF core also reports exhausted WebAssembly memory or document slots with that code. Concurrent `PdfEngine.inspect` calls on one handle share a single inspection attempt instead of running one after another under the engine lock. A failed signing-session attempt releases what it acquired before the next attempt.

PDF verification and comparison now read the revision bytes from the lease they hold, so releasing a document while a verification is running no longer fails it with `unknownHandle`. The revision lease is an `RcMap` entry: releasing a document defers closing its parsed state until the last borrower finishes.

`A1Sessions.open` returns an explicit `A1Profile` (no `serialNumber`) with its own `Date` copies, so adjusting a returned date no longer changes later details. A signer activation failure keeps the upstream `cmsCode` or `pdfCode` on the `signFailed` error. ZIP creation and extraction convert each failure once, keeping `zipCreateFailed`/`zipExtractFailed` with `pdfCode` and `zipCode`.

### Smaller signing worker, memory-exhaustion codes and document-fault catalog

The signing worker now creates ZIP archives through `ParsersZip` from the new `@signature-kit/engine/wasm/parsers-zip` subpath, a zip-only service over the same `parsers.wasm` that fetches the module on first use and retries a failed load. The signing worker no longer bundles the full `Parsers` service, its schemas or the file-system loader, which, with pure-annotated `Effect.fn` definitions in the timestamp, PDF contents and raw A1 modules, cuts about 13.6 KB from its entry. `ParsersLoader` and `parsersLoaderBrowserLayer` move from `@signature-kit/engine/wasm/signing-browser` to `@signature-kit/engine/parsers`; the full browser worker provides them to the tools handlers.

When the codecs module cannot allocate a request or a result, or runs out of memory while writing a result, it now fails with `pdfCore.MEMORY_EXHAUSTED` instead of `pdfCore.LIMIT_EXCEEDED`, so the failure is not cached as a property of the input and the next call retries. Running out of memory while writing a parsed signature used to surface as a CMS encoding error and could make verification report a valid signature as broken; it now fails validation with a technical error. Signature verification and document validation no longer treat `pdfCore.LIMIT_EXCEEDED` as a broken document: a resource limit reports a technical read failure (`pdfReadFailed` with its `pdfCode`) instead of an unreadable-document verdict.

### PDF core result blocks: bounded decoding, `pdfCore.INVALID_RESULT`, `pdfCore.MEMORY_EXHAUSTED` and borrow release

The PDF core bindings no longer keep a view of WebAssembly memory across an Effect suspension. Result blocks carry only their pointer and length, and every decoder reads them in one synchronous step through a block-bounded reader, so another operation on the same instance that grows memory can no longer detach a view mid-decode. Resident signing digests build their WebCrypto input inside the call, and SHA-2 checkpoints are read from memory after the guest call returns.

Malformed results (truncated or out-of-block records, offsets that do not fit the block, unknown statuses, unsupported result formats, invalid split bundles, lazy plans and retries, statistics above 2^53 and zero-dimension PNG sizes) now fail with `pdfCore.INVALID_RESULT` instead of `pdfCore.WASM_LOAD_FAILED`, a `RangeError` or a defect. `pdfCore.WASM_LOAD_FAILED` keeps meaning that the module did not load or lacks a required export. `optimize` decodes its statistics with `PdfCoreOptimizeResultSchema`.

A failed scoped open (`openLazy`, `openSigningDocument`) now releases its instance borrow at once instead of pinning it to the caller's scope, so the idle instance can be reclaimed, and a signing handle of `0` is never closed.

Running out of WebAssembly memory, result buffers, signing buffers, document slots or lazy document handles now fails with the new `pdfCore.MEMORY_EXHAUSTED` code (PDF core status 16) instead of `pdfCore.LIMIT_EXCEEDED`, and the parsers report the same condition as `memoryExhausted`. `pdfCore.LIMIT_EXCEEDED` now means only that the document exceeds a processing limit, so `PdfEngine` caches it with the other document faults again, while `pdfCore.MEMORY_EXHAUSTED` is retried on the next call. The PDF core instances share the `WasmHost` trap guard with the codecs module.

A lazy document that closes while a read is in flight no longer lets that read enter the PDF core: the closed check and the guest call (range feed, trim, plan, run and full-file fallback) now happen in one synchronous step. Result decoders also reject unknown signature failure codes and flags, text blocks without their offset table, inspect sections outside the block, overlapping render blobs and table page ranges above the page limit with `pdfCore.INVALID_RESULT`.

### Timestamped signing declares its fetcher, and signing errors keep their cause

An RFC 3161 timestamp request now requires an `EvidenceFetcher` in the Effect environment instead of failing at run time when none was provided. `pdfSignaturesLayer` stays offline and needs no fetcher: preparing an AD-RT, AD-RV or AD-RA signature with it fails at once with `operationUnavailable`. The new `pdfTimestampSignaturesLayer()` builds a layer that requires an `EvidenceFetcher` and provides the same `PdfSignatures` service together with a new `PdfTimestamps` service. `signIcpBrasilPdf` requires `PdfTimestamps` for AD-RT, AD-RV and AD-RA, so running a timestamped policy on the offline layer is now a type error. `nodePdfSigningLayer()` always builds a timestamp-capable layer with its own pinned Node HTTP fetcher. Its network policy blocks loopback and private hosts unless `network` allows them. Each call builds its own signing services, so two signing layers with different network policies in one graph no longer share one. `signDetachedCms` without a timestamp still needs no fetcher; with a timestamp, its type requires one. It validates its options once when the Effect runs and signs from that validated copy: changing the options object after building the Effect can no longer turn an offline signature into an AD-RT one, and missing options fail with a `CmsError` instead of throwing.

`CmsError` gains optional `evidenceCode` and `status` for a failed TSA exchange, and `schemaName` and `issueMessage` for rejected input. The TSA URL and the formatted schema issue are no longer written into `reason`, and the default message is derived from the codes. A trusted TSA root that does not parse is recognized by its structured code instead of its English text. `LocalError` gains optional `evidenceCode` and `status`, so a PDF signature whose TSA request failed reports the same fetch code and HTTP status as the CMS layer. Signing failures now keep the PDF core, CMS, ASN.1 or compose code of their cause on `LocalError` when loading the PDF tools for validation data, checking a document timestamp token, rendering a badge or prewarming fonts. ECDSA CMS finishing and self-verification no longer turn a malformed CMS or a missing module into a generic result: the `CmsError` or `PdfCoreError` is returned.

Batch preparations reserve their budget from the payload size the PDF core measured, before the prepared signature is copied out of WebAssembly. A prepared signature keeps its own copy of the session binding and of a stamp's signing time, so later changes to the objects passed to `prepare` do not alter the confirmation. Badge renders cache per active session generation: a render for an older generation, even of another session, no longer clears the cache of the current one.

### WebAssembly and font loaders on `effect/http`

Browser WebAssembly modules (PDF core, signing core, codecs, parsers and compose) and bundled fonts are now fetched through the `effect/http` fetch client. The request, the response body and the compilation share one scope: an interrupted load aborts the request at once, and a failed response has its body cancelled before the error is returned. A non-OK response keeps its HTTP status on `PdfCoreError.status` and `ComposeError.status`, including bundled font loads from `fontLibraryBrowserLayer`, which used to drop it. These requests carry no trace propagation headers, so modules and fonts served from another origin do not need a CORS preflight. `PdfCoreError` and `ComposeError` load failures now carry a typed `phase` (`fetch`, `read` or `compile`), so a dropped connection, a missing file and an invalid module can be told apart. `codecsPrefetchBrowserLayer` now warms the codecs module directly instead of caching it twice.

The per-layer module caches are removed. Each loader is cached once by the service that owns it: successful loads are kept and failed loads are retried on the next call. `withWasmInstance` now discards the instance after any defect, not only a WebAssembly trap, so a `RangeError` from a bad result header no longer leaves a broken instance in use.

### Parsers and compose engines survive traps and bad output

The parsers and compose WebAssembly engines now track a trap with the shared host flag. After a trap, or a result header outside WebAssembly memory, no further call (including `sk_free` and `pdf_compose_unregister_asset` in finalizers) reaches the broken instance; the call fails with `ParsersError` `invalidResult` or `ComposeError` `wasmFailed`, and the next call uses a fresh instance. Ordinary failures, such as a parser error code, an unknown wire tag or a compose layout error, keep the healthy instance and the compose asset registry.

`ParsersError` for rejected input now carries `schemaName` (`ParserBytes`, `CsvOptions`, `ZipLimits`, ...) and `issueMessage`, with the localized message unchanged, and a new optional `status` keeps the HTTP status of a failed parsers module fetch. Bundled compose fonts from `fetchComposeFont` are fetched through `effect/http`: a failed response body is cancelled and its status is kept on `ComposeError.status`. Export arity is checked for the compose engine.

### README updates for the rc.10 runtime changes

The `@signature-kit/engine` README now documents the offline `pdfSignaturesLayer` and the timestamp-capable `pdfTimestampSignaturesLayer()` with `PdfTimestamps`, the `nodePdfSigningLayer({ fonts, network })` network policy, decoded `nodeValidationLayer` options and per-call isolation, `NetworkPolicy.resolveHost` as an `Option`, the `httpResourceLoaderLayer` deadline, URL-keyed evidence caches and the `fetchedEvidenceUnusable` warning. It adds the `rpc-signing-handlers`, `rpc-tools-handlers`, `vision-cpu` and `node-vision` subpaths with a Node RPC server and a Node vision example, the runtime contract coverage, the typed `phase`/`status` of WebAssembly and font load failures, `schemaName`/`issueMessage` on rejected input, and the nine error families.

The `@signature-kit/browser` README documents the on-demand OTLP exporter chunk (ES module workers, `assets/observability-otlp-*.js`, one-second install deadline, Debug-only exporter codes), batch terminal states and release, and a Vision section for the `WebGpu` service and the browser detector layers.

### README snippet fixes

The `@signature-kit/browser` README now shows a viewer owned by an application `Scope` that is closed on unmount and on Vite HMR dispose, instead of the runtime's internal scope. The `@signature-kit/engine` README guards the first display list before painting it, adds a usage check to the Node `inspect.mjs` example, and lists all seven art letterheads (including `ascii`) and ten classic letterheads (including `photo`).

### Interruptible A1 signing and structured decode failures

`withA1` (engine and `LocalClient`) no longer masks interruption while it opens the A1 session, opens the document, or resolves the stamp and hashes the preparation. Each of these steps registers its rollback in the same atomic step that creates the resource, so an interruption at any point leaves no revision, preparation, or installed A1 session behind. `A1Sessions.open`, `PdfSignatures.prepare` and `Documents.open` accept an optional rollback scope for this. Without one, each owns its rollback until it returns its value from an uninterruptible region, so a standalone call that is interrupted, even at its trace span's end, closes the session, releases the document, or releases the preparation and preview. `Documents.openBlob` and `Documents.retain` follow the same rule. `LocalClient.openDocument`, `openA1` and `preparePdf` roll back the same way. If an interrupted call already recorded its result, the client undoes that bookkeeping too, so an idle worker can still shut down. Equivalent preparations share one preparation id. Each acquisition holds its own claim on the shared preparation. Cancelling any of them, including the one that stored it, no longer releases a preparation that was already returned to another caller. `LocalError` gains two optional fields, `schemaName` and `issueMessage`. They are set when the ICP-Brasil options, verification options, batch input, external signer, or document-open options fail to decode. `issueMessage` names declared fields only. Record keys and unexpected keys supplied by the caller appear as `<key>`, judged by the union member that reported the issue. The message never includes the rejected input, even when the decode ran with `reportInput`. The localized message is unchanged. ICP-Brasil validation data and document validation now read the revision bytes and hash from the leased revision. Releasing the document during the operation no longer fails it.

### Lighter PDF core signing calls

The PDF core signing operations (`openSigningDocument`, `signatureFields`, `prepareSignature`, `signatures`, `revisionChanges`, `inspect`, `findText`, field and validation-data writes) no longer capture a call-site stack on every call. Their `pdfCore.*` spans, the `pdfCore.wasm.copyIn`, `pdfCore.wasm.run`, `pdfCore.wasm.decode` and `pdfCore.wasm.copyOut` phases, and their attributes stay the same.

A resident signing document keeps one parsed revision index per handle, and releasing the handle, interrupting its opening or interrupting an appendix check frees the WebAssembly handle. New tests pin these lifetimes.

### PDF core bindings split into cohesive modules

The PDF core WebAssembly bindings are now assembled from explicit factories: the WASM memory runtime, the result envelope and its errors, the signing wire decoders, the signing operations, the resident signing document, the shared page readers and lazy range documents. The tools wire decoders moved next to their encoders. The ZIP request runner now lives only in the tools core, so the signing worker no longer carries it. Public exports, layer identities and behavior are unchanged.

### Faster batch signing on a single worker

Each item in a batch costs less CPU in the signing worker. In Chromium, a batch of 200 two- and three-page documents went from about 1150 ms to about 980 ms, and a batch of 50 from about 283 ms to about 250 ms (median of 10 runs each).

- Signature stamps reuse their `Intl.DateTimeFormat` instances per time zone. Before, every prepared signature built two new formatters.
- Engine spans no longer capture a call-site stack trace. The `code.stacktrace` attribute is gone from exported engine spans, and span names, attributes and sanitized exits stay the same.
- Hot leaf helpers (batch item state changes, self-verification and the revision lookup) are `Effect.fnUntraced`, so they no longer capture a stack on every call.
- Batch ledger updates skip the byte-budget semaphore resize when retained bytes do not change, and a confirmed item skips its second locked in-flight release when nothing is left in flight.

Batch admission permits, release on failure or interruption, terminal states and the retry contract stay the same.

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

## @signature-kit/engine@2.0.0-rc.9 (rc)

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

### Node layers share one runtime and match the browser workers

`nodePdfEngineLayer`, every `nodePdfSigningLayer({ fonts })` and `nodeValidationLayer` from `@signature-kit/engine/node` are now built on one shared runtime layer. Before this change, merging the signing layer with the validation layer built two `Documents` stores, two `A1Sessions` registries and two `LocalRuntime` instances, so a handle opened in one failed in the other. A merged layer now has one of each, so a document can be composed, signed, validated and released in the same runtime. Each `nodePdfSigningLayer({ fonts })` still builds its own stamp resolver, so two signing layers with different fonts in one layer graph each sign with their own fonts.

The Node layers now provide what the browser workers provide. `nodePdfEngineLayer` includes `PdfVerification` (`verify` and `compare`). `nodePdfSigningLayer()` includes `Batches` with the default `BatchConfig`. `nodeComposeLayer` now provides `FontLibrary` as well as `ComposeRuntime`, so `composeDocument` runs on it alone. `nodeValidationLayer()` is offline by default, like a browser worker without `validationNetwork`: pass `network` options to fetch evidence. The `network: false` option is removed. `nodeValidationLayer` decodes its options with `NodeValidationOptionsSchema`: `network: false`, an unknown option or any other invalid value fails the layer build with a defect instead of choosing a validation mode.

`extractTextWithPdf` now fails with `LocalError` code `pdfReadFailed`, with the core code in `pdfCode`, when the PDF core cannot read a PDF. The browser worker already returned that error.

`nodeFileSystemLayer` is now `NodeFileSystem.layer` and `NodePath.layer` from `@effect/platform-node`. The old layer implemented only `readFile`, so `pdfCoreFileSource(path)` could not open files. `@effect/platform-node` is an optional peer dependency that `@signature-kit/engine/node` requires. `nodePdfCoreLayer` now also provides `FileSystem` and `Path`.

`@signature-kit/engine/node` re-exports `PdfCore`, `PdfCoreError`, `PdfCoreErrorCodeValue`, `pdfCoreFileSource` and `isSignatureKitError`, and `@signature-kit/engine/errors` now exports `PdfCoreError` and `PdfCoreErrorCodeValue`, so Node applications do not import `@signature-kit/engine/wasm/*`. `pdfCoreNodeSource(file, size)` is removed: use `pdfCoreFileSource(path)` in a scope.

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

### Platform-scoped WebAssembly module cache

The file and browser engine layers (PDF core, codecs, parsers and compose) now compile WebAssembly modules through an Effect `Cache` that each layer build creates and owns. A runtime reuses its compiled modules; the cache is released with the layer. Cache keys combine the URL with the platform that loads it: the `FileSystem` and `Path` services for files, the `fetch` implementation for network loads. Two environments that resolve the same URL through different platforms no longer share a module. Failed or interrupted loads are not cached, so the next call loads again.

Compose engine fetches now run fetch, body consumption and compilation under one abort signal and cancel unused response bodies on failure. `compileWasmResponse` streams only for a literal `application/wasm` content type; other content types compile from bytes. Bundled font read failures are no longer cached.

### Product events and lifecycle as Streams; OpenTelemetry instrumentation replaces the PostHog sink

**Breaking:** listener callbacks are replaced by Effect Streams, and the PostHog sink is removed. SignatureKit is now instrumentation only: spans, metrics and logs go to whatever tracer, metrics exporter and logger the application provides. The zero-PII event schema is unchanged.

- `@signature-kit/engine/events`: `SignatureKitEvents` stays optional: services read it with `currentEvents`, which falls back to a disabled service. `eventsLayer(config)` owns a sliding `PubSub` and exposes `events: Stream<SignatureKitEvent>` and a scoped `subscribe` Effect. Sampling, dedupe and per-minute limits keep their state in a `Ref` and use `Clock`. `TelemetryConfig` no longer has `onEvent`. Invalid configuration fails the layer build instead of being clamped or dropped. The optional `bufferSize` sets how many events a slow subscriber keeps. `createEventEmitter` and `EventListener` are removed.
- Services capture the events service when their layer is built: the browser `localClientLayer`, `Parsers` and A1 sessions. `observe` takes an `Operation` literal first and no browser version. The RPC subpath exports `makeObserver` and `currentEvents` in place of `observe` and `observeParser`.
- Each public operation runs in a `signatureKit.<operation>` span and records the `signatureKit.operations` counter and the `signatureKit.operation.duration` timer. Metric attributes are `operation`, `status` and `code` only. Operations log at Debug, and the library never logs above Debug. Failed SignatureKit spans, including RPC client spans and all worker spans, end with a sanitized cause (error tag and code, no message or stack). Callers still receive the original typed error. The library installs no tracer, metrics exporter or logger in the application runtime, so nothing is exported or printed unless the application provides them.
- `@signature-kit/browser`: `onLifecycle` is replaced by the optional `Lifecycle` service and `lifecycleLayer`, with a `changes` Stream and a scoped `subscribe` Effect. A new subscriber first receives the 16 most recent lifecycle events. On `SignatureKit`, `lifecycle` exposes `changes` and `telemetry` exposes `events` (product events only), and `lifecycle.subscribe` / `telemetry.subscribe` now return a scoped `Stream` instead of registering a listener. `SignatureKitSettings` no longer accepts `onLifecycle` or `telemetry.onEvent`.
- `createAnonymousPostHogSink` is removed with no replacement in the library. Export through OTLP instead: provide `OtlpTracer.layer` / `OtlpMetrics.layer` with `OtlpSerialization.layerJson`, an `HttpClient` and `Logger.layer([])` under the exporters at your edge, and point them at your own relay or any OTLP-compatible collector.
- RPC tracing is enabled: page calls create `signatureKit.rpc.<Method>` spans, and the worker continues the trace in `signatureKit.worker.<Method>` spans.
- **Protocol 22.** `Hello` takes an optional `init: WorkerInit` (`@signature-kit/engine/rpc`) that carries the registered `fonts` and the worker's `observability` (`ObservabilityConfig`: `traces`, `metrics`, `logs` URLs, plain `headers`, `resource`, `exportIntervalMs`, `console: { level, format }`). The client sends it on the `Hello` that opens each worker session, and the worker installs it before answering. Registered fonts no longer travel as the RPC worker protocol's initial message. Clients and workers on different protocol versions fail with a typed `protocolMismatch`. The worker builds OTLP exporters over `fetch` with `credentials: "omit"`, `referrerPolicy: "no-referrer"` and `redirect: "error"`, plus a console logger, in its own isolated runtime. Without the option, the worker exports and prints nothing. Upgrade the browser client and worker together.

### Discard PDF core instances that trap inside open documents

A WebAssembly trap now poisons the PDF core instance that raised it, in the browser worker and in Node layers alike. Every call into the instance checks it first, so documents still open on it, including lazy reads that resume after a pending range read, fail with `pdfCore.DOCUMENT_CLOSED` and report the attempted operation instead of running WebAssembly again. The next pooled operation replaces only the trapped instance, and closing those documents no longer calls into it.

The incremental signing digest now uses the WebCrypto implementation from the Effect `WebCrypto` reference, captured when the PDF core is built, instead of the global `crypto` object.

### Print failure reasons name only the view structure

- When `renderDocument`, `renderView` or `composeView` refuse an incomplete view, the `ComposeError` reason no longer includes query arguments or child keys. A failed query is reported by its query name and entry index, and component paths keep component and slot names with each key left empty, as in `/Signatories/Secret[]`. Arguments and keys can carry personal data such as a CPF.

### Smaller browser imports, safer Node validation and more flexible PDF layouts

Compose builders can be bundled independently of the encoder. Error formatting no longer imports the vision pipeline. Compose and RPC exports now include `ComposeFontSchema`.

Node validation checks every DNS answer again when opening a connection and refuses empty answers, private addresses and reserved networks. Parser events retain the input size bucket across buffer transfers. Compose keeps its font registry for five idle minutes.

Letterheads support larger logos. Signature blocks accept custom dimensions and extra lines. Proposals can display and calculate unit prices with `unitPriceDigits` while keeping totals at currency precision.

### Shared WASM allocation and simpler engine imports

All six engines now use `sk_alloc` and `sk_free` for 8-byte aligned buffers. Raw WASM callers must initialize input bytes before use. The browser worker imports parsers from `@signature-kit/engine/parsers`. Use that path and `@signature-kit/engine/node` in place of the former `/wasm/parsers` and `/wasm/node` aliases.

The engine removes the entire `@signature-kit/engine/pdf-models` subpath, including its schemas and types. It also removes `CatalogEntry`, `CatalogGrid` and `CatalogGridProps` from `@signature-kit/engine/pdf-blocks`. Compose signable documents with `Letterhead`, `DocumentHeader`, `ProposalItems`, `Facts` and `SignaturePanel`. The six error families still classify and localize engine failures. The unused `PdfError`, `SigningError`, `ParserError` and `RuntimeError` constructors have been removed.

### Signature stamps show only what the certificate proves

- Breaking: `PdfSignatureBadgeContentSchema` keeps only `verificationUrl`; the badge derives the "Verifique em" label from it and rejects an address that claims an identity, time or level. The badge's signer name, CPF/CNPJ, organization and issuer always come from the signing certificate, and the time from the preparation clock. `signerName`, `documentId`, `organization`, `issuerName`, `signingTime` and `legalBasis` were removed, and `prepare` fails with `stampIdentityMismatch` when `content` carries any of them. `BadgeSigningTimeSchema` and `verificationLabel` were removed.
- Breaking: the `visible` appearance no longer accepts `lines`; it always shows the certificate holder, holder kind and preparation time. Composed stamps and rubrics take only `role`, `reason` and `location` from `fields`.
- The browser client rejects removed badge keys and `visible.lines` with `stampIdentityMismatch` before sending `preparePdf` or `prepareBatch` to the worker, matching the engine.
- The ICP-Brasil level (`StampFacts.level: "icpBrasil"`, the qualified legal copy on the badge and the ICP-Brasil line on stamps) now requires the certificate chain to reach a bundled ICP-Brasil root offline at the signing time, in addition to the e-CPF/e-CNPJ holder profile. Other certificates get the `electronic` level and the neutral "Assinatura eletrônica" wording. No network request is made.
- `prepare` also rejects composed stamps that name another issuer after "emitido por" or claim a "qualificada" signature without the `icpBrasil` level.

### OpenTelemetry spans and metrics from inside the WASM engines

The PDF, compose and parsers engines now record their internal phases (PDF open, cross-reference parsing, repair, inspection, text, render and pages, lazy feed and runs, signature preparation, optimize, merge, inflate and deflate, document digests, compose layout and paint, font subsetting and ZIP) in a fixed-size buffer inside WebAssembly. After each call the engine reads the buffer and emits child spans of the current Effect span with their real start and end times, plus the `signature_kit.wasm.span.duration` histogram and the `signature_kit.wasm.span.work` counter. Recording turns on only while a tracer other than Effect's native tracer is active and enabled for the calling fiber, so the default runtime allocates no buffer and reads no clock. Span records carry only static span ids and numeric counters, never document text, file names or certificate data. `codecs.wasm` is unchanged. `@signature-kit/engine/wasm/trace` exports the span and counter catalogs. WebAssembly modules from this release import `env.sk_trace_now`; raw callers that instantiate them must provide it.

## @signature-kit/engine@2.0.0-rc.8 (rc)

### Custom registered fonts in signature stamps

`extendFontLibrary` and `withRegisteredFonts` are exported from `@signature-kit/engine`, `@signature-kit/engine/fonts` and `@signature-kit/engine/node`, so Node signing layers can register custom font faces once and use them in `StampConfig.fontFamily`.

In `@signature-kit/browser`, fonts registered through `registerFonts` are now shared with stamp resolution (`PdfResolveStamp` and single-worker signing) and are automatically re-registered if the tools worker is reclaimed or respawned.

## @signature-kit/engine@2.0.0-rc.7 (rc)

### Root entrypoint, pure contracts, unified error families and compose scales

`@signature-kit/engine` now has a root entrypoint. It exports the error families, the RPC contracts, `compose` and the `effect/ui` PDF host, letterheads, stamps, document validation and product events.

The RPC schemas live in `contracts/` and import no compose, font, resource or WebAssembly implementation. `ToolsRpcs` is now `ViewerRpcs`, `ComposeRpcs`, `ParsersRpcs` and `PdfToolsRpcs` merged together, and `LocalRpcs` is `SigningRpcs` plus `ToolsRpcs`. The RPC tags are unchanged.

`SignatureKitErrorSchema` is a union of six families: `CertificateError`, `PdfError`, `SigningError`, `ComposeError`, `ParserError` and `RuntimeError`. `PdfError`, `SigningError`, `ParserError` and `RuntimeError` are new tagged errors. Each family also accepts the existing `LocalError`, `PdfCoreError`, `ParsersError` and `ValidationError` codes that belong to it. `isSignatureKitError` and `formatSignatureKitError(error, locale)` use this union, and `signatureKitErrorMessages` has the pt-BR and en-US text for every family code.

`@signature-kit/engine/node` adds `nodePdfEngineLayer`, which loads only the PDF core and codecs and runs `fitPdf`. It also adds `nodeValidationLayer({ trustStore, network })` for offline and online `validateDocument`. Pass `network: false` to turn off evidence fetching. `nodeParsersLayer` still loads only `parsers.wasm`.

`fitPdf` accepts `reserveSignature`, the number of bytes to keep free for a later PAdES signature. When the source already fits `maxBytes - reserveSignature`, `fitPdf` returns the source revision and does not optimize it.

Compose themes accept `type` (font sizes for the `caption` to `display` tokens) and `space` (sizes for the `xs` to `xxl` spacing tokens). `Page.style.hyphens` and container `hyphens` are inherited by text nodes. `Image` accepts WebP bytes and embeds them through the photo pipeline. `Brand.typography` and `StampConfig.fontFamily` accept any font family name you register, such as `"Sora"`. The built-in Plex and Geist defaults have not changed. `renderStamp` and `composeStamp` accept the `fonts` for a custom family. Letterheads accept `theme` and a page `style`, and `letterheadTheme(layout)` returns the brand theme merged with your theme.

### Smaller WebAssembly engines

`compose-full.wasm` is gone. Documents with charts, SVG, codes, typography features, photos or art now render on `compose-art.wasm`. Plain documents still render on `compose.wasm`. The package now ships six WebAssembly files instead of seven.

`signature-kit-signing.wasm` no longer links the ZIP engine, which makes it about 15 KB smaller. A signing-only worker still supports `exportZip`: it loads `parsers.wasm` the first time you create an archive. `zipExtract` is still available only in the tools engine.

`pdf_core_add_rubric_fields` and `pdf_core_zip_create` are now part of the tools export schema only. This matches what the signing engine builds.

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

### Disposable PKCS#12 instances, reclaimed WebAssembly memory, opt-in asset loading and sparse spreadsheets

PKCS#12 files open in a fresh codecs WebAssembly instance that is zero-filled and dropped after each call, so a trap never leaves a PFX or password in a shared instance. Codecs, parsers, compose and PDF core instances are reference counted: an instance that traps is replaced on the next call, and an idle instance is released after 30 seconds. Node layers compile each WebAssembly file once per process, and browser loaders stream-compile with a fallback when the server sends `application/wasm` with parameters or a generic content type.

Compose assets (`loadImage`, `createFontFamily`, `loadFontFamily`) no longer fetch URLs by default. `data:` URLs, bytes, `Blob` values and async loaders keep working. Provide `httpResourceLoaderLayer({ maxBytes })` with an `HttpClient` to load http(s) URLs, or `nodeResourceLoaderLayer` from `@signature-kit/engine/node` to load `file:` URLs. Redirects are not followed and responses above `maxBytes` fail.

`evidenceFetcherHttpLayer` and the ICP-Brasil host filter reject loopback, private, link-local and `localhost` hosts with the `blockedHost` code. Provide `networkPolicyLayer({ allowPrivateHosts: true })` to allow them, for example for a local test server.

`xlsxRows` returns an `Effect` and fails with `limitExceeded` when the dense view would exceed `maxCells` (default 1,000,000). `xlsxSparseRows` iterates the populated cells only. `@signature-kit/engine/cades` resolves only under the `node` export condition. RSA A1 keys use their real modulus length, and `stampConfig(preset)` keeps the preset name for `pdf.signed` events.

## @signature-kit/engine@2.0.0-rc.6 (rc)

### Compose blocks, image loading, rich-text images, font families and spreadsheet matrices

- `@signature-kit/engine/compose` exports `mergeStyles` (`cx` stays as an alias) and `ComposeNode` builders for `SignatureBlock`, `PageCount`, `PageFooter` and `Facts` (`columns`, `layout: "stacked" | "inline"`, per-fact `hint`, `itemStyle`, `labelStyle`, `valueStyle`, `hintStyle`). The `pdf-blocks`, `pdf-models` and letterhead view helpers now render through these builders. `DataTable` can expand each row into several table rows with `fragments`, columns choose `repeat: "all" | "first" | "last"` or `renderFragment`, `rowStyle` receives fragment metadata, and `headerRowStyle` and `footer` rows are available. Tables without `fragments` render as before.
- `renderLetterhead` (`pdf-letterheads`) and `renderLetterheadPromise` (`promise`) build a letterhead document from `body`, `beforeFooter` and `footer` nodes. `Letterhead` accepts `footer`, which is placed in the footer band of every design, including `customImage` without a brand. `BrandLogo` may omit `width` and `height`: they are read from the PNG, JPEG or WebP header. `maxWidth` and `maxHeight` cap the logo box.
- `pdf-images` exports `readImageDimensions`, `readImage` and `loadImage`. `loadImage` accepts bytes, a `Blob`, an http(s), data or blob URL, or an async loader, through `HttpClient`. The Promise entry points are `readImagePromise` and `loadImagePromise(source, { signal })`.
- Rich text keeps inline images in paragraphs and headings instead of dropping them, accepts a document, a single node or an array of nodes, and adds `plainTextBullets` to turn typed `•`, `-`, `*` or `–` lines into lists. `richText` and `markdownNodes` take an optional batch image resolver. `richTextNodesPromise` and `markdownNodesPromise` accept `resolveImages(sources)`, which is called once with every unique image source in the tree.
- `fonts` exports `loadFontFamily` and `createFontFamily({ family, faces })`. Faces load from URLs, bytes or async loaders. Concurrent `load` calls share one request per face, and a failed load is retried on the next call. `promise` exports a `createFontFamily` that returns `{ load(): Promise<ComposeFont[]> }`.
- `writeXlsx` also accepts matrix sheets (`rows: (string | number | boolean | null | undefined | XlsxCellValue)[][]`), and `mergedRanges` accepts plain references. `xlsxRows(sheet, { values: "text" | "raw", empty })` returns a sheet as a 2D array with sparse cells kept at their row and column positions. `zipCreate` accepts `{ name, data }` entries with bytes or UTF-8 text, and the Promise client also accepts `Blob` data. The Promise `parseCsv` accepts a string, and `writeCsv` returns text with `output: "text"`.

### Scoped A1 signing, stamp placement and browser resource management

Read A1 details and sign multiple PDFs in one scoped session on Node and in the browser. Choose existing fields or visible page coordinates, control rubric placement and preview customized stamps. Share browser clients and release owned viewer, thumbnail, composition and byte-budget revisions automatically.

Upgrade the browser client and worker together for RPC protocol 17. The new certificate read operation preserves an active signing session.

### Placement, stamps, validation and composition UX fixes

- Signature placement rejects `create` rectangles outside the page crop box with `placementRectOutsidePage` (zero-area invisible fields are still accepted). Text-anchored stamps try the opposite side of the anchor before covering it, unless the position is `over`. `autoPlace` never gives two signers overlapping boxes and never places a box over a signed field.
- Visible signatures print the signing date in the stamp time zone (Brasília by default), for example `31/12/2026, 21:41 (UTC-03:00)`.
- Stamps and badges compose at the field size, print the organization on its own line apart from the CPF or CNPJ, wrap long text and keep a 4 pt minimum font (`MIN_STAMP_FONT_SIZE`). Text that would leave the stamp now fails a `strict` fit with a `ComposeError` and makes a `shrink` fit retry at a larger size.
- A main `stampConfig` without the `name` field, or with the `rubric` layout, fails before signing with `stampNameMissing` ("Inclua o nome do titular no selo da assinatura.").
- Previews are honest: `previewFacts` defaults to the `electronic` level, `SignaturePreview` accepts `level` to simulate ICP-Brasil, and `pages` leaves rubric previews empty on single-page documents. `SignaturePanel` wraps its cells into one column on narrow pages.
- Encrypted PDFs report `encryptedDocument` in validation instead of an unreadable document, and errors carrying the encrypted PDF code format as `pdfPasswordRequired`. `PdfEngine.decrypt` with a wrong password fails with `pdfWrongPassword` ("A senha do PDF está incorreta.").
- Validation summaries name algorithms for people (`SHA-256 · RSA PKCS#1 v1.5`, `ECDSA P-256`), say "Não foi possível identificar os algoritmos" for malformed or missing evidence, and hide generated `signature-*` field names. Reports carry the ECDSA `curve`.
- Rich-text tables keep cells under their columns when earlier rows use `rowspan`.
- `ProposalItems` splits very long descriptions (`descriptionFragments`) into rows that can break across pages, with the quantity, prices and totals on the last fragment.
- Classic letterhead safe zones grow when long legal names, addresses or contacts wrap (`footerGrowth`). `BrandLogo.scale` shrinks the logo box. `Letterhead` and `renderLetterhead` accept `footer` as one node, an array of nodes that replaces the design footer, or `false` to remove it; the rubric strip and art footers stay.

## @signature-kit/engine@2.0.0-rc.5 (rc)

### Composition, signing and viewer improvements

- Compose PDFs with typed styles, conditional style merging, inherited typography and column-based data tables.
- Use custom A4 artwork for letterheads, browse bilingual letterhead and stamp catalogs, and check WCAG AA contrast.
- Generate rubric marks from a preset or configuration in Node and the browser worker.
- Navigate, rotate, zoom, search and validate PDFs with a disposable DOM viewer controller.

### Node PDF signing, certificate serial numbers and target-size optimization in Promise APIs

- `@signature-kit/engine/node` (`@signature-kit/engine/wasm/node`) now exports `signPdfNode` and `nodePdfSigningLayer` (`createPdfSignerClient` in `@signature-kit/engine/promise`) for complete PAdES PDF signing with configurable stamps and zero-PII events in plain Node/Bun apps without `effect`.
- `A1SigningProfile` now includes `serialNumber` directly on `parseA1Node().profile` and `readA1Certificate().profile`.
- `@signature-kit/browser/promise` `PdfDocument` now exposes `optimizeToTarget(targetMaxBytes, options)` backed by the worker's `optimizePdfToTarget` RPC.

## @signature-kit/engine@2.0.0-rc.4 (rc)

### Browser Promise client, worker tools, viewer and zero-PII events

Add disposable Promise clients (`@signature-kit/browser/promise`), privacy-preserving zero-PII events on the default worker, worker-side document composition (`withFonts`), configurable stamps, validation reports, rubric fields, lazy parsers and text extraction, and an accent-insensitive, rotation-aware page viewer (`mountPage`). Improve worker startup and cleanup in Safari and browsers with restricted storage.

### Privacy-safe events, rich-text diagrams and engine hardening

- `@signature-kit/engine/events` defines `SignatureKitEventSchema`, a closed union of 14 event types (`worker.ready`, `worker.error`, `wasm.compiled`, `a1.opened`, `a1.failed`, `pdf.composed`, `pdf.composeFailed`, `pdf.signed`, `pdf.signFailed`, `pdf.rendered`, `pdf.validated`, `parser.parsed`, `parser.failed`, `batch.progress`). Events carry only closed codes, durations, size and page buckets (`toByteBucket`, `toPageBucket`) and closed enum metadata. They never carry names, CPF/CNPJ, passwords, hashes, fingerprints, issuer text, URLs, file names, free-form reasons or stacks. `classifyUnsupportedFeature(raw)` maps a raw PDF feature string to an `UnsupportedFeatureCode`, and `toEventErrorCode(cause)` maps a failure to a closed code.
- `createEventEmitter(config)` adds `schemaVersion`, `engineVersion` and `appVersion` to each event and rejects any event that does not decode with no extra keys. It samples successes (`sampleRate`, default `0.05`) and failures (`errorSampleRate`, default `1`) per operation, drops repeated failures inside `dedupeWindowMs` (default 5 s), caps delivery at `maxEventsPerMinute` (default 120) with a fifth of the budget kept for failures, and ignores errors thrown by the listener.
- The Promise clients (`createComposeClient`, `createParsersClient`, `createCmsClient`, `parseA1CertificatePromise`) take `{ telemetry }` or `{ onEvent }`. The `@signature-kit/engine/wasm/node` helpers take the same object as their last argument.
- `@signature-kit/engine/rich-text`: a `codeBlock` with `language: "mermaid"` renders a `Diagram` (`onInvalidDiagram: "codeBlock"` keeps an unsupported diagram as code), `"math"` or `"latex"` renders a `MathFormula`, an inline `mention` prints `@label` (or `@id`) in the accent colour, and `hyphens: "auto" | "manual"` applies to paragraphs. `isSupportedDiagram(source)` is exported from `@signature-kit/engine/compose`.
- `PdfCoreClient.decryptPdf(pdf, password)` takes a plain string. `isSignatureKitError(cause)` is exported from `@signature-kit/engine/errors` and `@signature-kit/engine/promise`.
- Certidões: a validity range that starts after the reference date is `notYetValid`, with `validFrom` in the analysis; inverted ranges and impossible dates give `unknown`. A CNPJ labelled as the holder wins over an issuer CNPJ, labels split across lines still classify (`Certidão Negativa de Débitos\nTrabalhistas`), and `parseCertidao` aliases `analyzeCertidaoText`.
- `scanTextForPii` finds unmasked CNPJs and RGs right after their label (`CNPJ 34785515000166`, `RG 1234567890`).
- `ProposalItems` prints quantities at the precision used for the line total, and computes totals in the currency's minor unit (three decimals for `KWD`, none for `JPY`). `proposalTotals` accepts `locale` and `currency`.
- `signatoryAppearance` resolves one time zone (default `America/Sao_Paulo`) and uses it for the stamp, the rubric and the identity check, so `timeZone: "UTC"` no longer fails with `stampIdentityMismatch`. Vertical stamps draw the verification QR Code when `qr: true`.
- `DocumentValidation.validate` returns lifecycle `LocalError`s such as `preparationStale` instead of an unreadable-document report.
- Verification links validate URLs the same way when generated and parsed: `https://:`, fragments in the base URL, ITI hosts in SignatureKit links and invalid signature indexes such as `s=-1` are rejected. ITI links keep their fragment.
- Online validation and ICP-Brasil LTV collection pass the caller's timeout to the OCSP, CRL and issuer fetches, and a cached CRL that no longer proves status is fetched again in the same call.
- The validation report PDF says that no OCSP/CRL lookup happened when online mode fetched nothing. `timeZone` in `ValidationReportPdfOptionsSchema` and `PresentationOptionsSchema` must be an IANA zone; an invalid one fails with `invalidOptions`.
- Verifying a detached CMS with more than one SignerInfo fails with `cms.UNSUPPORTED_SIGNER_COUNT` and the `signerCount`.
- New subpaths `@signature-kit/engine/events`, `@signature-kit/engine/node` (same module as `./wasm/node`) and `@signature-kit/engine/parsers` (same module as `./wasm/parsers`).

### Glyph fallback, batch resume and loader hardening

- Text set in a custom font falls back to the first loaded face that has the glyph, so `compose(Document(Page([MathFormula("\\sum_{i=1}^{n} x_i")])), { theme: { fontFamily: "Sora" }, fonts })` no longer fails with `Font has no glyph for U+2211` when the brand font lacks math or Greek symbols. Documents in a custom family, and math formulas, register Plex Sans (and Plex Serif when it is in the font list) as fallbacks; a fallback face is embedded only when a glyph uses it. Composition still fails when no loaded face has the glyph.
- The stored batch plan (version 2) records the signer certificate fingerprint. Resuming a batch with another certificate fails with `batchResumeMismatch`. Plans stored with version 1 no longer decode and report `batchStorageCorrupt`.
- Resuming a batch whose stamp has expired accepts a stamp with a new signing time and appearance in the same time zone. The plan is rewritten and pending items are prepared again for a new review.
- `Batches.prepare` can be interrupted while documents are being prepared. The batch is rolled back and its storage lock released, so the same `resumeId` can be prepared again. Only registering the prepared batch is uninterruptible.
- Batches reserve memory for a helper copy of a document only when a signing pool has live helpers, and `signingWorkers` in snapshots reports the pool's current helper count.
- `PdfSignatures.prepare` releases the helper copy of a preparation that is not registered, including after a late failure, a closed runtime or a duplicate preparation.
- A failed fetch or compile of the PDF core, signing, codecs or compose WebAssembly module is no longer cached. The next call loads it again, concurrent callers share one load, and a successful load stays cached.

### PDF signing boundaries and multi-page decorated containers

Fix PDF co-signing after portal footers (`%%EOF` trailing bytes), report displaced cross-references (`DAMAGED_XREF`), and preserve stamp dimensions near page edges. Paginate decorated tables and stacks (`border*`, `background`, `borderRadius`), include block measurements in overflow errors, and keep signature field names out of page text with an optional `placeholder`.

### Markdown and text extraction fixes, Promise and Node entry points

- Markdown no longer opens inline math at a `$` that follows an ASCII letter (`R$`, `US$`, `CA$`) or that precedes a signed or unsigned number (`$-100`, `$+50`, `$5`). `parseMarkdown("Desconto de R$-100,00 até R$-200,00.")` is plain text.
- Inline `$…$` math is set as Unicode: `\sum`, `\int`, `\prod`, Greek letters, `\le`, `\ge`, `\neq`, `\approx`, `\times`, `\cdot`, `\pm`, `\infty`, `\to`, `\frac{a}{b}`, `\sqrt{…}`, and `^`/`_` scripts. Digit scripts use superscript and subscript digits; other scripts are smaller spans on a shifted baseline. `inlineMathText(latex)` returns the plain-text form.
- `markdownNodes` options: `resolveImage(src)` supplies image bytes on demand; `onMissingImage: "error" | "alt" | "skip"` (default `"error"`) replaces a missing image with its italic alt text or drops it; `onInvalidDiagram: "error" | "codeBlock"` (default `"error"`) renders an unsupported Mermaid diagram type as a monospaced code block.
- `extractText` detects CSV only when most lines share a multi-column structure and do not read as prose, so comma-separated Portuguese sentences are `txt`. The sniff sample never cuts a UTF-8 code point. Spreadsheet rows collapse runs of more than 64 empty columns to one tab, so a stray cell in column `XFD` no longer adds 16,383 tabs.
- `extractTextWithPdf` declares `Parsers | PdfCore` in its requirements. `signIcpBrasilPdf` requires `EvidenceFetcher` at compile time for `AD-RV` and `AD-RA` only; `collectValidationData` requires it too.
- `staticPdf(render)` and `renderView(render)` in `@signature-kit/engine/pdf-ui` build a view from `(h) => h.document(…)` without `component(…).make(…)`.
- `parsersErrorMessages` (`pt-BR`, `en-US`) sits next to `ParsersError`. `@signature-kit/engine/errors` exports `formatSignatureKitError(error, locale = "pt-BR")` for `LocalError`, `PdfCoreError`, `ComposeError`, `ParsersError` and `ValidationError`; other values get a generic message, never their raw text.
- `Brand.cnpj` accepts unmasked 14-character CNPJs and decodes them to `XX.XXX.XXX/XXXX-XX`, still checking the check digits. `formatCnpj` and `tryCnpj` are exported from `@signature-kit/engine/letterheads`.
- `StampField` adds `"organization"`, which prints the organization on its own line; without it the document line keeps the organization as before. `assertStampContrast(config)` fails with `ComposeError` when stamp colors are below WCAG AA (4.5:1).
- `@signature-kit/engine/wasm/node` adds Node and Bun layers that need no `@effect/platform-node`: `nodeFileSystemLayer`, `nodeParsersLayer`, `nodeComposeLayer`, `nodeFontLibraryLayer`, `nodeCodecsLayer`, `nodePdfCoreLayer` and `nodeEngineLayer`, and Promise functions: `composePdfNode`, `renderPdfViewNode`, `markdownToPdfNode`, `createParsersNode`, `extractTextNode`, `parseA1Node`, `signDetachedCmsNode` and `verifyDetachedCmsNode`.
- `@signature-kit/engine/promise` is the portable Promise entry point: `renderViewPromise`, `markdownNodesPromise`, `createComposeClient(layer)`, `createParsersClient(layer)`, `createCmsClient(codecsLayer)`, `parseA1CertificatePromise` and `formatSignatureKitError`. Apps call these with `async`/`await` and never import `effect`.

## @signature-kit/engine@2.0.0-rc.3 (rc)

### External signers, detached CMS and ICP-Brasil PDF profiles

- Sign arbitrary bytes with an A1 or external RSA or ECDSA signer through `@signature-kit/engine/cades`. Verify detached signatures, chains and RFC 3161 timestamps.
- Use the same signer for PDF preparation and confirmation. Build timestamped, long-term and archival revisions through `@signature-kit/engine/icp-brasil`.
- Validation reports distinguish observed structure from verified evidence. Inconclusive OCSP responses allow CRL fallback. Incomplete TSA evidence and indeterminate reports no longer receive a legal classification.

### PDF previews, local tools and book layout

Page rendering reports image substitutions, truncation and unsupported features. Page transforms retain attached files. Merging and rewriting signed PDFs require explicit permission to invalidate signatures.

The browser client advertises available tools and supports page reading, merging, redaction, sanitization, decryption and size targets. The viewer adds selectable text, search highlights and links. Vision supports SKVM v2 bilinear addition and identifies JavaScript inference separately.

Load precompiled codec, parser and composition modules on edge runtimes. Book pages support mirrored margins, alternating headers and running chapter titles.

### Markdown, PDF/A-3b and the ASCII letterhead

- `@signature-kit/engine/markdown` supports a subset of CommonMark and GitHub Flavored Markdown with no third-party runtime dependencies beyond `effect`. `parseMarkdown` returns a Schema-backed `MarkdownDocument` with ATX and setext headings, paragraphs, soft and hard breaks, emphasis, strong, strikethrough, code spans, links, reference links, images, autolinks, escapes, decimal and hexadecimal character references, 20 named entities (including `&amp;`, `&nbsp;` and `&copy;`), nested ordered, unordered and task lists, nested blockquotes, fenced and indented code, pipe tables with column alignment, thematic breaks, inline `$TeX$`, display `$$TeX$$` and ` ```mermaid ` diagrams.
- `markdownNodes(source, { images })` compiles Markdown into text, heading bookmarks, lists, tables, rules, images, `MathFormula` and `Diagram`. Images come from `data:` URIs or from `options.images`. A missing or unsupported image fails with `ComposeError` `unsupportedImage`. Only `https:`, `http:`, `mailto:`, `tel:` and `#anchor` targets become PDF links.
- `ComposeOptions.conformance: "pdfa-3b"` writes PDF/A-3b output on the full engine with an sRGB ICC v2 output intent, an uncompressed XMP packet whose `pdfaid`, Dublin Core, `pdf` and `xmp` fields match the document information dictionary, a trailer `/ID`, link annotations with the print flag, appearance streams on empty signature fields, and a catalog `/AF` array that lists every embedded file.
- `ComposeAttachment.relationship` sets `/AFRelationship` (`Source`, `Data`, `Alternative`, `Supplement` or `Unspecified`). The default is `Supplement`. Use `Data` or `Alternative` to embed the NF-e, NFS-e or DANFE XML next to its printed copy. Under PDF/A-3b, attachments without `modifiedAt` use the document creation date or the Unix epoch when both dates are absent.
- `ascii` letterhead draws the brand name with monospaced characters between registration marks, with character fields that grow denser toward the top and bottom edges. It uses the `Glyphs` and `RegistrationMarks` primitives, so no WASM is added.

### Local document extraction and spreadsheet export

Write CSV and XLSX files, read Excel serial dates, scan XML and list or read individual ZIP entries with the standalone parser module. Extract text from PDF, DOCX, XLSX, CSV, RTF, XML, plain text and Markdown. Scan the resulting text for Brazilian personal data with masked previews and character offsets.

### Vector patterns, letterheads and signature stamps

Compose drawings with `RegistrationMarks`, `LineGrid`, `RadialTicks` and `Rosette`. Continuous `PixelGrid` runs now place the last dot or square at the correct cell center.

The classic, corner, formal and top-band letterheads gain new headers and footers. Signature stamps distinguish names, roles and metadata, and small rubrics retain the artwork of their preset. The new vector patterns use the existing composition engine.

## @signature-kit/engine@2.0.0-rc.2 (rc)

### PDF components use built-in Effect UI

`pdf-ui`, `pdf-stamps`, `pdf-letterheads`, `pdf-models` and `pdf-validation-report` now use `effect/ui` from Effect 4.2.1. The engine needs no separate UI peer dependency.

### Standalone document parsers and raw A1 signatures

- Use `@signature-kit/engine/wasm/parsers` with `parsers.wasm` to read CSV, XLSX, DOCX and RTF and to create or extract ZIP archives without loading the PDF engine.
- Use `@signature-kit/engine/a1-raw` to sign and verify bytes with an A1 certificate or an extracted PKCS#8 bundle. RSA supports legacy SHA-1 for XML-DSig integrations. PAdES retains its SHA-2 policy.

### PDF editorial layout, formulas and diagrams

- Compose selectable TeX formulas and Mermaid diagrams with `MathFormula`, `Diagram`, `h.math.source(...)` and `h.diagram.source(...)`. These blocks load the art engine on demand.
- Set `breakBefore` to `odd` or `even` on flow blocks, control `widows`, `orphans` and `hangingPunctuation`, and insert `h.softBreak` in text. Duplicate page bands now fail with a composition error.
- Letterheads accept a `displayName` for the heading and retain the full legal name in the footer. Art letterheads keep their coverage limit when only a print edge is specified.
- Stamps support alphanumeric CNPJ identifiers, improve contrast and adapt handwriting to short fields. The ICP-Brasil badge now uses São Paulo time. QR codes include four white modules on each side.
- Proposals round unit prices to cents before multiplying quantities and round each line before summing. Signature rows and validation findings can continue on another page.

## @signature-kit/engine@2.0.0-rc.1 (rc)

### Dither, glyph art, pixel grids and six art letterheads

`Dither` draws an image, gradient, noise field, or fitted text as a 2 to 16 colour dithered image (Bayer, blue noise, Floyd–Steinberg, Atkinson, halftone dots and lines) with a chosen cell size, transparent paper colour, and multiply overprint. `fade` dissolves the art into the paper along an angle or, with `center` and `radius`, outward along an ellipse, which draws half-moons, arcs, and rising suns that blend into the page.

`Glyphs` draws the same sources as one mark per grid cell: a character ramp, a repeated phrase used as a fill, or dots and squares sized by tone. Marks are vector outlines reused as Form XObjects, so readers do not extract the art as text.

`PixelGrid` generates vector dot and square grids for `Drawing`, and `noiseProfile` gives it a seeded height profile. `fitMinScale` sets how far `fitSingleLine` may shrink a line.

`pdf-letterheads` gains six designs built only from these primitives, one module each: `chapada`, `scanline`, `horizon`, `stipple`, `bitmap`, and `riso`. Each has a hero at the top of the first page and footer art on every page. The art bleeds past the page edge and ends in curves that fade into the paper. The legal name, CNPJ, address, contacts, and page number appear once above the footer art. `Letterhead` accepts an optional `artwork` photo for `chapada` and `bitmap`, and a `highlights` mask for `chapada`.

`Page` accepts `printSafe: { edge, coverage }`, both optional. The engine then rejects a background that inks past the unprinted edge (`printEdgeExceeded`) or covers more of the body area than allowed (`printCoverageExceeded`). The art letterheads apply `{ coverage: 0.08 }` by default; pass `printSafe` with an `edge` to pull the art inside the area an office printer reaches.

Dither, glyph art and the print-safe guard compile behind the compose crate's `art` feature and run in `compose-art.wasm`, the top engine that also holds photos (it replaces `compose-photo.wasm`). The runtime loads it only for documents that contain one of these nodes or a `printSafe` option; `compose.wasm` and `compose-full.wasm` do not include this code and reject such documents with a `ComposeError`.

### Charts, SVG and bar codes in composed PDFs

- `@signature-kit/engine/graphics` adds `Chart` for bar, line, area, pie, donut and scatter charts. It also adds `Sparkline`, `KpiTile`, `Svg`, `QrCode` and `Barcode`. Chart specs are Schemas (`ChartSpecSchema`, `SparklineSchema`, `KpiSchema`), and the output is vector PDF with selectable text.
- `@signature-kit/engine/pdf-graphics` adds the same components as Effect UI view functions. `pdf-ui` gains the `svg` and `code` elements.
- The compose IR gains `svg`, `code` and `plot` leaf nodes. They run in a new on-demand compose engine (`compose-full.wasm`), loaded only when a document contains them; `compose.wasm` stays the same size for documents without graphics. Charts, SVG and codes are drawn with the same vector primitives as `drawing` nodes (paths, groups, clips, gradients and opacity), so there is one vector renderer. SVG gradient stops now honour `stop-opacity`.
- QR Codes cover levels L, M, Q and H and the byte, alphanumeric and numeric modes. Bar codes cover Code 128, EAN-13 and ITF.

### Opt-in bookmarks for pdf-ui headings

`heading` without options is now only a styled title and stays on the base `compose.wasm`. `.outline(true)` (or `.outline("Title")`) adds a bookmark, `.id("target")` adds a named destination, and a `toc` in the document still turns every heading into a bookmark. Run `lang` and document `subject`, `keywords` and `language` metadata (Info dictionary and Catalog `/Lang`) no longer require `compose-full.wasm`.

### Photos in compose

`Photo` places any user photo (JPEG, PNG or WebP, detected by signature) with `cover`/`contain` fit around a focal point, applies optional adjustments (exposure, levels, contrast, gamma, curve, saturation or grayscale, duotone/tritone from brand colors, blur, sharpen, edge enhancement, vignette, posterize) and resamples the photo to the printed size before embedding it as JPEG or as an indexed image when it has few colors. EXIF orientation is applied, embedded ICC profiles are converted to sRGB, and CMYK/YCCK JPEGs are converted to RGB. `Brand.photo` feeds the new `photo` letterhead design and the `BrandPhotoBand` helper.

### Typography and document structure in composed PDFs

Composed PDFs now hyphenate Portuguese and English with embedded Liang patterns (never inside URLs, e-mails, CPF, CNPJ or numbers, which also never break at their own hyphens; long URLs break only after a path slash) and justify paragraphs with Knuth–Plass optimal line breaking when `textWrap: "pretty"` is set. Fonts apply GSUB ligatures (opt-in with `fontVariantLigatures: "common-ligatures"`), tabular, proportional, oldstyle and lining figures and small caps when the face has them, with ToUnicode mappings that keep extracted text correct. New nodes and inlines add balanced multi-column flow, footnotes on the page of their reference, automatic tables of contents with real page numbers, bookmarks, internal links, page references, AcroForm text and checkbox fields, embedded file attachments and subject, keywords and language metadata. The `pdf-ui` vocabulary gains `heading`, `toc`, `footnote`, `pageRef`, `leader`, `columns`, `mark`, `textField`, `checkbox` and `hyphen`.

Every typography feature is opt-in in the document. Documents that use none of them keep running on the base `compose.wasm`, which does not grow. Documents that use one of them load `compose-full.wasm` on demand. The same module also carries charts, SVG and codes. The base and signing engines reject typography features with a typed `ComposeError`.

### Vector graphics in compose

`Drawing` paints paths (lines, cubic and quadratic curves, elliptical arcs), rounded rectangles, and ellipses with fill, stroke, dashes, caps, and joins. Linear and radial gradients are native PDF shadings. Fill, stroke, and group opacity, blend modes, shape clipping, and transforms are supported. `Layer` stacks absolutely positioned children, and `Clip` clips layout children to a rounded box or a path.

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

### PDF documents in Effect UI

- `@signature-kit/engine/pdf-ui` is an Effect UI vocabulary for PDF documents. Its elements are `document`, `page`, `header`, `footer`, `view`, `row`, `text`, `span`, `link`, `list`, `table`, `image`, `pageNumber`, `signature` and the other primitives. `composeView` renders a component tree into the compose IR and writes the PDF in the Rust/WASM engine. `@effect/ui` is a peer dependency.
- `@signature-kit/engine/pdf-blocks` adds `DocumentHeader`, `SignatureBlock`, `ProposalItems` (repeated header and totals) and `CatalogGrid`.
- `@signature-kit/engine/pdf-letterheads` has nine letterhead designs as Effect UI view functions: `classic`, `topBand`, `sideStripe`, `minimal`, `formal`, `editorial`, `ledger`, `corner` and `institutional`.
- `Brand` now requires only `name`. `typography` selects `Plex Sans`, `Plex Serif`, `Plex Mono` or `Geist`. Contacts are written as `tel:`, `mailto:` and `https:` links.
- `@signature-kit/engine/rich-text` converts Tiptap/ProseMirror JSON into compose nodes.
- `@signature-kit/engine/fonts` and `wasm/fonts` load the bundled faces lazily through the `FontLibrary` service.
- The compose IR gains:
  - lists
  - per-side borders
  - `textIndent`
  - `keepWithNext`
  - honest `keepTogether` breaks
  - inline links
  - vertical margins on splitting columns
- The compose IR rejects non-PNG/JPEG images with `unsupportedImage`.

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

### Faster signing sessions on large PDFs

Resident signing documents reuse one revision scan across field reads, preparation, verification and revision comparison, and skip the historical DocMDP/FieldMDP scan when the file is structurally a single unsigned, uncertified revision. One-shot `prepareSignature` no longer keeps a third copy of the PDF in WebAssembly memory.

### Signing worker pool

The shipped worker signs batch items on up to four helper workers. Helpers receive the non-extractable `CryptoKey`, the certificate chain and the compiled signing module from the runtime worker, so the PFX is parsed once and the WASM is fetched and compiled once. Custom entries set the count with the `signingWorkers` option (0–64).

### Vector signature badge

`appearance: { kind: "badge" }` composes a vector ICP-Brasil badge into the signature widget before the ByteRange is hashed. The badge picks a full or compact variant by widget size, masks the CPF, accepts a PNG or JPEG logo up to 256 KiB, and adds a verification link when the widget and document permissions allow it.

### Vision runtime, conformance hardening, and zero-redundancy cutover

- Added zero-dependency Rust/WASM vision inference (`crates/vision`) with canonical `.skvm` v2 execution, DBNet++ post-processing, skew-aware reading order, anisotropic routing, and long-line splitting compatible with [`Licitei/sk-vision`](https://huggingface.co/Licitei/sk-vision).
- Added ECDSA P-256/P-384 signing, CAdES-B-T signature timestamps, `/DSS /VRI` support, strict AES decryption, fail-closed signed-PDF rewrite guards, online validation host allowlists with redirect rejection, and full-chain `ltv.selfContained` provenance.
- Verified conformance against `x509-limbo`, `Wycheproof` (3,964 vectors), `opendataloader-bench`, and 703 torture PDFs, while consolidating duplicates and cutting WASM sizes across all six bundles.

## @signature-kit/engine@2.0.0-alpha.1 (alpha)

### Engine and browser packages

The engine provides the RPC contract, local services and WebAssembly bindings.
The browser package provides the worker, client and viewer.
