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
