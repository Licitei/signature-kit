# @signature-kit/browser

Local document revisions and A1 signing sessions for SignatureKit 2.0. The browser client takes a factory for a dedicated module worker. The same engine runs on Node 24+ and in the worker.

## Promise client

```ts
import LocalWorker from "@signature-kit/browser/worker?worker";
import { mountPage, openClient } from "@signature-kit/browser/promise";

async function sign(container: HTMLElement, pfx: File, password: string) {
  await using client = await openClient({
    createWorker: () => new LocalWorker(),
    onEvent: (event) => console.info(event.type),
  });
  await using certificate = await client.openA1(pfx, password, { validateValidity: true });
  const { subjectName } = await certificate.details();
  await using pdf = await client.composeDocument({
    markdown: "Licitação",
    signatories: [{ id: "owner", name: subjectName }],
  });
  await using page = await mountPage(container, pdf, { pageIndex: 0 });
  page.search("licitacao", { activeIndex: 0 });
  await using signed = await pdf.sign({
    session: certificate,
    signatoryId: "owner",
    stamp: "classic",
  });
  return await signed.export();
}
```

Keep each resource open for its full period of use. All four handles and the mounted page also expose an idempotent `close()`. Pass an `AbortSignal` to `openClient` or `mountPage` to tie their lifetimes to your UI. The signing-only worker supports the signing RPCs and returns an empty tools list. Use the default worker for configurable stamps, composition, the viewer, validation, and file parsers. It loads `parsers.wasm` on the first parser call. Bundle or cache the needed fonts and optional modules before going offline.

`onEvent` receives schema-validated events for operations through the Promise client. It works with the default worker and leaves RPC tracing disabled. Use `client.onEvent(listener)` for an unsubscribe function. The `telemetry` option accepts sampling rates, a per-minute limit, a deduplication window and an application version. Use a release version with no personal identifiers. Event payloads use size buckets and code catalogs. Keep certificate details, search text and error details out of application logs.

## Effect client

```ts
import LocalWorker from "@signature-kit/browser/worker?worker";
import { LocalClient, localClientLayer } from "@signature-kit/browser/client";
import { Effect } from "effect";

const readBack = (bytes: Uint8Array) =>
  Effect.gen(function* () {
    const client = yield* LocalClient;
    const { handle } = yield* client.openDocument(bytes);
    return yield* client
      .exportDocument(handle)
      .pipe(Effect.ensuring(client.releaseDocument(handle).pipe(Effect.ignore)));
  });

const runtime = localClientLayer(() => new LocalWorker());
const result = readBack(new Uint8Array([1, 2, 3])).pipe(Effect.provide(runtime));
```

The client checks the protocol version when the layer starts. Keep the layer open as long as its handles and A1 sessions are needed. Scope closure drains admitted calls within their request deadlines, then terminates the worker. Calls default to a 30-second deadline, configurable with an Effect `Duration`.

`prewarm()` explicitly warms the PDF core and signing helpers before the first document or batch. Applications that want this work to happen in browser idle time can opt in with `localClientLayer(createWorker, { prewarmOnIdle: true })`; the client then schedules one `requestIdleCallback` and cancels it if the runtime closes first. Browsers without the idle callback pair use a one-millisecond timer. Idle prewarm is never enabled by default.

The client preserves caller buffers. The worker transport transfers the client-owned snapshots and independent export buffers. Direct calls through `LocalRpcs` transfer ownership of their byte-array backing buffers.

Pass PFX bytes and passwords to `openA1` as `Redacted` values. A successful open returns public certificate metadata. Use `closeA1(generation)` to close only the matching session. An unconditional close invalidates the current generation. Private signing keys stay inside the engine as non-extractable WebCrypto keys. The holder classification reads ICP-Brasil OIDs from X.509 Subject Alternative Name otherNames.

## Offline PDF viewer

Use `createViewerController` with the Promise client for a single visible page and document-wide search. Page indexes start at zero. Search ignores accents and case by default. The controller remounts the page when the zoom or rotation changes and keeps the active match highlighted.

```ts
import type { BrowserClient, PdfDocument } from "@signature-kit/browser/promise";
import { createViewerController } from "@signature-kit/browser/viewer";

async function review(container: HTMLElement, document: PdfDocument, client: BrowserClient) {
  await using viewer = createViewerController({ container, document, client });
  await viewer.mount();
  const matches = await viewer.search("licitacao");
  if (matches.length > 1) await viewer.nextMatch();
  await viewer.validate({ mode: "offline" });
  return await viewer.exportValidationReport({ locale: "pt-BR" });
}
```

Use `getState()` for the initial snapshot and `subscribe(listener)` for changes. The returned function removes the listener. `unmount()` removes the page and allows another `mount()`. Closing the controller releases its DOM and subscriptions. The caller retains ownership of the document and client. Only report export requires the client.

The default worker accepts `rubricConfig` on `pdf.prepare` and `pdf.sign`. For example, `{ session, signatoryId: "owner", stamp: "classic", rubricConfig: "compact" }` uses the existing `signature-owner` and `rubric-owner` fields. The worker creates vector marks for each distinct widget size. A configured rubric requires a matching field.

Host the Vite-built worker and its emitted WASM assets with your application. The
`Hello` protocol handshake returns immediately while the worker fetches and
compiles the bundled tools engine `signature-kit.wasm` (and starts any signing
helpers with `signature-kit-signing.wasm`) in the background. Await `prewarm()`
before going offline so the WASM modules and signing helpers are compiled and
ready; once `prewarm()` resolves, opening, inspecting, rendering, signing and
releasing local documents need no network access.

```ts
import { Effect } from "effect";
import { LocalClient } from "@signature-kit/browser/client";
import { paintPage, pdfToCanvasRect } from "@signature-kit/browser/viewer";

const preview = (pdf: Uint8Array, canvas: HTMLCanvasElement) =>
  Effect.gen(function* () {
    const client = yield* LocalClient;
    const { handle } = yield* Effect.acquireRelease(client.openDocument(pdf), ({ handle }) =>
      client.releaseDocument(handle).pipe(Effect.ignore),
    );
    const { pageCount, pages } = yield* client.inspectPdf(handle);
    const viewport = yield* paintPage(canvas, {
      handle,
      pageIndex: 0,
      scale: 1.5,
      rotation: 90,
    });
    const widgetPixels = pdfToCanvasRect(viewport, [40, 30, 100, 65]);
    return { pageCount, pages, widgetPixels };
  }).pipe(Effect.scoped);
```

Page indexes are zero-based. Inspection reports the media and crop boxes in
PDF user space and each page's intrinsic rotation. Scale is in canvas pixels
per PDF unit, and rotation adds clockwise quarter-turns to the PDF's page
rotation. The viewport matrix maps PDF user space to the canvas backing store.
`canvasToPdfRect` applies the inverse. Both functions use rectangle edges
`[x0, y0, x1, y1]`. Apply any CSS scaling separately when positioning HTML
over the canvas.

`LocalClient.renderPage` transfers an `ImageBitmap` with an opaque white page
background. Call `bitmap.close()` after drawing it. `paintPage` handles cleanup
even if the canvas is unavailable. Both return `diagnostics`. Check `truncated`,
`substitutedImages` and `unsupportedFeatures` before relying on a preview.

Use `client.readPage({ handle, pageIndex })` to get positioned runs, links and text
quality diagnostics. Append `textLayer(page, { zoom })`, `highlightLayer(searchPage(page,
{ zoom }, query))` and `linkLayer(page, { zoom }, goToPage)` to a positioned container
over the canvas. Zoom is in CSS pixels per point. Pass the bitmap's effective `rotation` with `zoom` to align overlays. Search ignores case and accents by default, matches across runs and estimates character widths from the run bounds. Use `findPageMatches` to group rectangles by occurrence and `highlightLayer(matches, activeIndex)` to mark the active one. Internal navigation
uses zero-based page indexes. Only HTTP and HTTPS links open external tabs.
A raster may have up to 8,192 pixels on an edge and 16,777,216 pixels total.
`renderTooLarge` lets callers retry at a smaller scale.

For a non-browser engine, import `pdfEngineLayer` from `@signature-kit/engine/engine` and provide it with `localRuntimeLayer()`,
`webCryptoLayer` (Effect's WebCrypto `Digest`, `SecureRandom` and `Signature` services)
and your platform's `Codecs` and `PdfCore` layers. Use the `Documents` service returned by
`pdfEngineLayer`; its release also closes the corresponding parsed WASM
document. The display list returned by the engine can be painted at the
platform boundary: `@signature-kit/browser/canvas` exports the Canvas 2D painter
(`paintDisplayList`, `prepareDisplayListImages`, `renderDisplayListImage`,
`displayListImageBlobs`) for windows and workers.

The Chromium parity gate checks every page of six fixtures at 1× and 2×,
including an embedded font, images, transparency masks, intrinsic page
rotations and a signed widget with an appearance stream. The reference comes
from the test-only pdf.js dependency. A pixel counts as ink if either renderer
has an RGB channel below 245. Fewer than 5% of those pixels on each page may
differ by more than 64 in any RGB channel. The test also checks that the widget
bounds match the oracle and that the mapped interior lands on the same color.

To measure the Chromium-targeted worker, WASM and protocol/client bundles after
building the packages, run `bun run bench:bundle`.

## Local telemetry

The default worker leaves RPC tracing disabled and does not install a telemetry
tracer. To opt in, use the telemetry worker and provide the page buffer to the
client layer.

```ts
import TelemetryWorker from "@signature-kit/browser/worker-telemetry?worker";
import { localClientLayer } from "@signature-kit/browser/client";
import { localTelemetryLayer } from "@signature-kit/engine/telemetry";
import { Layer } from "effect";

const runtime = localClientLayer(() => new TelemetryWorker()).pipe(
  Layer.provideMerge(localTelemetryLayer()),
);
```

Call `LocalClient.collectTelemetry()` to pull finished worker spans into the
page buffer. `LocalTelemetry.snapshot` reads the current batch.
`LocalTelemetry.drain` removes it and resets its drop counts. Each buffer keeps
up to 512 spans and 256 KiB of serialized span records by default, evicting the
oldest records first. Failed exports can temporarily hold one additional
bounded batch while new spans continue to accumulate.

`summarizeTelemetry` groups completed worker RPCs by operation and reports
outcomes, server handling time, queue wait, execution time excluding the measured
queue wait, instrumented WASM and crypto time,
and bytes copied at the WASM input and render output boundaries. For matched
client and server spans, RPC wait is client round-trip time minus worker
handling time. Truncated traces can leave some measurements unmatched.

For optional OTLP HTTP export, install the optional OpenTelemetry peers and compose
`localTelemetryOtlpLayer(collectorUrl).pipe(Layer.provideMerge(runtime))` at
the page assembly boundary. Its scoped background worker pulls and exports
allowlisted span records periodically. Failed transient exports return their
batch to the bounded page buffer after a limited retry. The collector must
allow requests from the page's origin.

## PDF signatures

Use `addPdfSignatureFields(source, fields)` to place named empty signature widgets before
sending a PDF for signature. It returns a new revision with all supplied fields. Each placement
takes a name, zero-based page index, and rectangle in PDF points.

Call `preparePdf(source, options)` with an A1 session id and generation. Choose an existing
unsigned signature field by name, or supply a new name, zero-based page index, and
`[left, bottom, right, top]` rectangle in PDF points. A visible appearance uses the certificate
holder name, holder kind, and preparation date unless you supply `appearance.lines`. Choose
`cades` or `icpBrasilAdRbV11` for the signing policy.

Pass `previewRevision.handle` to `renderPage` or `paintPage`, then use `pdfToCanvasRect`
with the returned widget rectangle to place a highlight on the preview.
Call `confirmPdf(preparationId)` after approval. It checks the session and certificate at
confirmation time, embeds the detached CMS, and verifies the incremental revision before
returning a receipt. Repeated confirmation returns the retained receipt. Export the signed
revision with `exportDocument(receipt.signedRevision.handle)`. Revisions carry a handle and a
byte length; call `documentDigest(revision)` when you need the content SHA-256 (for example in an
audit record). The worker computes it on demand once per revision, so signing a large document
hashes its bytes only once, for the ByteRange digest.

Use `releasePdf(preparationId)` to discard the preparation or its retained receipt. Release the
source, preview, and signed document handles independently with `releaseDocument`. An open PDF
can be inspected with `pdfSignatureFields` and verified with `verifyPdf`. Trust evaluation
requires explicit DER roots and accepts an optional evaluation date. `validatePdf` returns a
`ValidationReport` checked against the ICP-Brasil trust store; online revocation checks need
`validationNetwork: true` in the `localWorker` options and a nonempty list of trusted hosts
in `validatePdf` (for example, `{ mode: "online", network: { hosts: ["ocsp.example.org"] } }`).

Open both the sent and returned PDFs and call `comparePdf(sent, returned, { trust, at })`.
The report identifies the preserved revision, new signatures, their coverage and trust, and
changes across the returned revisions. Embedded CMS revocation evidence carries OCSP and CRL
counts. Its status is `embeddedEvidence`. Use `exportComparisonReport` from
`@signature-kit/engine/rpc` to archive the report as JSON in stable key order. The report can
contain signer CPF and CNPJ values.

On Node 24+, install `@effect/platform-node` alongside the engine and Effect.
This layer provides `PdfSignatures`, `Documents` and `A1Sessions` using
`signature-kit.wasm` and `codecs.wasm` from the engine package.
The browser worker supplies its own layers.

```ts
import { NodeServices } from "@effect/platform-node";
import { localRuntimeLayer, pdfEngineLayer, webCryptoLayer } from "@signature-kit/engine/engine";
import { pdfSignaturesLayer } from "@signature-kit/engine/pdf-signatures";
import { codecsFileLayer, pdfCoreFileLayer } from "@signature-kit/engine/wasm/file";
import { Layer } from "effect";

const signingLayer = pdfSignaturesLayer.pipe(
  Layer.provideMerge(pdfEngineLayer),
  Layer.provideMerge(localRuntimeLayer()),
  Layer.provide([webCryptoLayer, pdfCoreFileLayer, codecsFileLayer]),
  Layer.provide(NodeServices.layer),
);
```

See [warm A1 signing benchmarks](../engine/docs/signing-performance.md) for the Node and
Chromium worker measurements and WASM copy breakdown.

## Signing-only worker

`@signature-kit/browser/signing-worker` is a separate worker entry for pages that only
sign. It compiles `signature-kit-signing.wasm` in the background and shares the
module with its signing helpers. The module composes vector signature badges and
subsets their fonts. The same `LocalRpcs` protocol covers documents, inspection,
A1 sessions, signature fields, preparation, confirmation, batches, and telemetry.
The `Hello` handshake exposes optional RPC names in `client.capabilities`, for
example `client.capabilities.includes("PdfReadPage")`. The signing-only worker
advertises an empty list and returns `operationUnavailable` for tools. The full
worker also exposes `mergePdfs`, `redactPdf`, `sanitizePdf`, `decryptPdf` and
`optimizePdfToTarget`. Each writes a new revision. Pass a Redacted password to
`decryptPdf` and release output handles after use.

```ts
import SigningWorker from "@signature-kit/browser/signing-worker?worker";
import { localClientLayer } from "@signature-kit/browser/client";

const runtime = localClientLayer(() => new SigningWorker());
```

Custom entries import `signingWorker` from `@signature-kit/browser/signing-worker-server`
and take the same options as `localWorker`.

## Local batches

Use `prepareBatch` with a session binding, document revisions and a shared signing
template. The template can select an existing field by name, create a field at a
fixed placement, or resolve a named anchor from each document's `anchors` map.
The review snapshot includes the prepared preview revision for each ready item
and a typed reason for each item that needs attention.

Pass the reviewed `itemId` and `preparationId` pairs to `confirmBatch`. Read the
initial snapshot and ordered deltas with `batchEvents`. If a sequence number is
missing, fetch `batchSnapshot` and discard deltas at or below its sequence number.
The events stream ends at the current terminal state. Use a new stream for retries.
Export previews and signed revisions through `exportDocument`. `releaseBatch`
invalidates the batch-owned handles and returns its final byte counters.

The worker reserves bytes per batch for source documents, retained signing
buffers, previews and signed outputs. The reservation also covers the signed
copy used in self-verification and an export copy when persistence is enabled.
The peak counter measures these reservations. Chromium's heap, internal PDF and
cryptographic scratch allocations, and browser storage overhead have their own
lifetimes.

The shipped worker signs batch items on `min(4, navigator.hardwareConcurrency - 1)`
helper workers; the Chromium benchmark stopped improving past four. Helpers receive
the session's non-extractable `CryptoKey` and certificate chain from the runtime
worker, so the PFX is parsed once, and the compiled signing
`WebAssembly.Module`, so `signature-kit-signing.wasm` is fetched and compiled once
and shared with every helper. The
runtime worker keeps handles, digests, receipts, admission, the byte budget and
events. A custom entry sets the count with the Schema-checked `signingWorkers`
option (0–64) and passes the helper factory as `createSigningHelper`, for example
`localWorker({ signingWorkers: 2, createSigningHelper: () => new Worker(new URL("./signing-helper.js", import.meta.url), { type: "module" }) })`;
omit either to sign batch items in the runtime worker.

Helpers start in the background when the worker boots, so a batch started after
the network drops still runs on them. Helpers that do not start (for example when
the network drops before their script loads) or that stop responding are left
out, and their items run in the runtime worker. A helper is left out as soon as
it raises an `error` event, which the runtime worker handles so it does not
reach the page, or when a request to it gets no answer within
`signingHelperTimeout` (a `Duration`, 30 seconds by default). The helper is then
terminated and the batch keeps signing its items in the runtime worker. Every batch snapshot reports the
effective helper count in `signingWorkers`; `0` means the batch signs in the runtime
worker. `LocalClient.prewarm()` waits for the configured helpers and warms the
signing path in each of them.

To opt in to recovery, import `localWorker` from
`@signature-kit/browser/worker-server`. In your worker entry, pass
`localWorker({ resumeBatches: true })` to `BrowserRuntime.runMain`.
Pass a stable UUID as
`resumeId` to `prepareBatch`. On reload, open a new A1 session and pass the same
template and source documents with that UUID. Committed signed results are
restored with new document handles. Prepare and confirm the remaining items
using the new review snapshot. The worker holds a same-origin Web Lock for the
batch until release or worker exit. After release, call `deleteBatch` to remove
the recovery record and signed outputs.
