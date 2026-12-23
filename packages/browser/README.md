# @signature-kit/browser

Local document revisions and A1 signing sessions for SignatureKit 2.0. The browser client takes a factory for a dedicated module worker. The same engine runs on Node 24+ and in the worker.

## Vite and the browser factory

Register the plugin in your Vite configuration.

```ts
import { defineConfig } from "vite";
import signatureKit from "@signature-kit/browser/vite";

export default defineConfig({ plugins: [signatureKit()] });
```

`SignatureKit` is an Effect service. `SignatureKit.layer(options)` provides it together with `LocalClient` and `SignatureKitEvents`. The SDK holds no runtime: build one at your application edge, or provide the layer to your Effect UI app. Building the layer is lazy: the first operation starts a tools worker, and the signing worker starts on the first signing, A1 or prewarm request. Closing the layer stops the workers and clears subscriptions.

```ts
import { Effect, Exit, ManagedRuntime, Scope } from "effect";
import { createViewerController, SignatureKit } from "@signature-kit/browser";

declare const file: File;
declare const element: HTMLElement;

const runtime = ManagedRuntime.make(SignatureKit.layer());
const viewerScope = Scope.makeUnsafe();
const unmount = () => runtime.runPromise(Scope.close(viewerScope, Exit.void));

// Vite HMR: release the viewer, then the workers, when this module is replaced.
import.meta.hot?.dispose(async () => {
  await unmount();
  await runtime.dispose();
});

const show = Effect.gen(function* () {
  const viewer = yield* createViewerController({ source: file });
  yield* viewer.attach(element);
  return viewer;
});

const viewer = await runtime.runPromise(
  show.pipe(
    Scope.provide(viewerScope),
    Effect.onError((cause) => Scope.close(viewerScope, Exit.failCause(cause))),
  ),
);
```

`attach` opens and paints the document; no separate `open` call is needed. The viewer lives until its scope closes, so give each screen or component its own `Scope` and close it on unmount. If `attach` fails, `Effect.onError` closes the scope and releases the document it already opened. Register the HMR disposal before the first `await` so an initialization in progress is also torn down. `runtime.dispose()` stops the application's workers.

Controllers are scoped resources. `createViewerController`, `createThumbnailCache` and `createPlacementController` return an `Effect` that needs a `Scope`; closing that scope releases their documents, DOM nodes and fibers. Later operations fail with `LocalError` code `runtimeClosed`.

A viewer exposes `state` (an `Effect` of the current `ViewerState`) and `changes` (a `Stream` that ends when the viewer closes). Its operations are Effects: `open`, `unlock(password)`, `attach(element)`, `detach`, `goToPage`, `nextPage`, `prevPage`, `setZoom`, `setRotation`, `search`, `clearSearch`, `nextMatch`, `prevMatch`, `validate` and `exportValidationReport`. A newer paint, search or validation interrupts the older one: a superseded paint completes, a superseded `search` returns no matches, and a superseded `validate` is interrupted. Interrupting a call also interrupts the work it started. When status is `passwordRequired`, run `viewer.unlock(password)`. A wrong password leaves the viewer available for another attempt. `detach` removes the page and keeps the document open for another attachment. `mountPage(container, revision, options)`, exported from `@signature-kit/browser/viewer` with `PageMounts` and `paintPage`, mounts a single page for the lifetime of its scope and needs the `PageMounts` service, which `SignatureKit.layer` provides. When several mounts target the same element, the latest call wins and older pending calls are interrupted.

Access the service with `yield* SignatureKit`. Every method returns an `Effect`, and byte outputs are `Uint8Array<ArrayBuffer>`:

```ts
import { Effect, ManagedRuntime } from "effect";
import { SignatureKit } from "@signature-kit/browser";

declare const bytes: Uint8Array;

const runtime = ManagedRuntime.make(SignatureKit.layer());

const pageCount = (bytes: Uint8Array) =>
  Effect.gen(function* () {
    const { documents } = yield* SignatureKit;
    const revision = yield* documents.open(bytes);
    const { pageCount } = yield* documents.inspect(revision.handle);
    yield* documents.release(revision.handle);
    return pageCount;
  });

const count = await runtime.runPromise(pageCount(bytes));
```

- `signer` has `prewarm`, `readA1` and `signPdf(input, document)`.
- `documents` has `registerFonts`, `compose`, `open`, `inspect`, `fit` and `release`. `documents.registerFonts([{ family: "Brand", weight: 400, style: "normal", bytes }])` transfers the font buffer once. Later `documents.compose({ document, options: { theme: { fontFamily: "Brand" } } })` calls use it. Inline faces override matching registrations for that request. Register faces again after a tools worker restart.
- `parsers` has `parseCsv`, `writeCsv`, `parseXlsx`, `writeXlsx`, `parseDocx`, `parseRtf`, `scanXml`, `zipList`, `zipReadEntry`, `zipCreate`, `zipExtract` and `extractText`. They run in the tools worker, which loads `parsers.wasm` on the first parser call.
- `yield* LocalClient` gives the full client for revisions, validation and batches.
- `lifecycle.changes` streams local worker events regardless of sampling, and `telemetry.events` streams sampled product events. Use the scoped `subscribe` Effect on either one when the subscription must be in place before work starts; it returns a `Stream` that stays subscribed until the scope closes. A new lifecycle subscriber first receives the 16 most recent lifecycle events, so it can observe a worker that started while the layer was being built. When the runtime closes, buffered events are delivered and the streams then complete. Nothing leaves the page; see [Observability](#observability) for exporting spans and metrics.

- `createThumbnailCache({ source: file, maxBytes })` opens the document once. `cache.acquire(pageIndex, { scale })` returns an image URL and dimensions that stay valid until the caller's scope closes, even if the cache closes first. Leased images can temporarily exceed the encoded byte budget. For several documents, use `cache.acquireFor(key, source, pageIndex, { scale })` and `cache.releaseSource(key)` when a document leaves the page.
- `createPlacementController({ viewport, page, initial })` accepts the rendered viewport, the page geometry (`{ pageIndex, ...page }` from `client.readPage`, or a page of `pdfPlacementContext`) and a placement such as `{ name: "Owner", pageIndex: 0, rect: PdfRect([20, 30, 140, 75]) }`. `placement.attach(element)` adds the overlay to an element covering the visible page for the lifetime of its scope; a later `attach` or `placement.detach` removes the previous overlay, and `attach` fails with `runtimeClosed` after the controller's scope closes. Pass `yield* placement.state` to `toSignatureField` to get the engine field, or use the `placement.toVisibleRect` Effect (or `toVisibleRect(snapshot, page)`) to get a `visibleRect` field for `signer.signPdf`.
  - The placement element is focusable (`role="button"`, `tabIndex` 0). Its `aria-label` is `label` (default `"Signature placement"`). Arrow keys move the focused placement 1 PDF point; `Shift` + arrow moves it 10 points. Moves stay inside the exact CropBox of `page`, so the result always passes the engine's page check even when the rendered bitmap was rounded up. Movement follows the rendered orientation (`viewport.rotation`, the page's `/Rotate` plus the viewer rotation), and `placement.toVisibleRect` exports against the unrotated `page`. The initial rectangle is fitted inside the page; with `resizable: false`, a rectangle wider or taller than the CropBox fails at construction. Keyboard and click moves publish to `changes` like a drag.
  - `resizable: false` renders no resize handle, so the stamp keeps its size (for example a fixed ICP-Brasil stamp). The default is `true`.
  - `clickToPlace: true` centers the placement on the point where the user clicks or taps the page, clamped to the page bounds. The move happens on release, only for a primary pointer that never moved more than 8 CSS pixels from where it went down. Cancelled touches (for example a scroll), drags across the page and gestures on the placement or its resize handle do not move it.

## Observability

SignatureKit is instrumentation only. Each public operation (A1 open and read, prepare, sign, render, validate, compose, parse, batch progress) runs in a `signatureKit.<operation>` span, for example `signatureKit.pdf.sign`. It records the `signatureKit.operations` counter and the `signatureKit.operation.duration` timer, with only `operation`, `status` (`success`, `error`, `interrupted`) and `code` (an error-code literal) as attributes. Worker start runs in `signatureKit.worker.start`. RPC calls create `signatureKit.rpc.<Method>` client spans and `signatureKit.worker.<Method>` spans in the worker, and the worker span is a child of the page span. Operations log `SignatureKit operation` at Debug. Spans, metrics and logs never carry file names, certificate subjects, CPF/CNPJ, document bytes or URLs. Failed SignatureKit spans end with a sanitized cause: the error tag and code, never the error message or stack. Your code still receives the original typed error.

The library installs no tracer, metrics exporter or logger in your runtime, and it never logs above Debug, so nothing is exported or printed by default. Provide exporters and a logger at your application edge:

```ts
import { Layer, Logger, References } from "effect";
import { FetchHttpClient } from "effect/http";
import { OtlpMetrics, OtlpSerialization, OtlpTracer } from "effect/observability";
import { SignatureKit } from "@signature-kit/browser";

const telemetry = Layer.mergeAll(
  OtlpTracer.layer({ url: "/relay/v1/traces", resource: { serviceName: "contracts-web" } }),
  OtlpMetrics.layer({ url: "/relay/v1/metrics", resource: { serviceName: "contracts-web" } }),
).pipe(
  Layer.provide(
    Layer.mergeAll(OtlpSerialization.layerJson, FetchHttpClient.layer, Logger.layer([])),
  ),
);

const app = SignatureKit.layer({
  observability: { traces: "/relay/v1/traces", metrics: "/relay/v1/metrics" },
}).pipe(
  Layer.provideMerge(telemetry),
  Layer.provideMerge(Logger.layer([Logger.consolePrettyBrowser()])),
  Layer.provideMerge(Layer.succeed(References.MinimumLogLevel, "Debug")),
);
```

`Logger.layer([])` under the exporters keeps their own failures off the console. In Node, provide the same layers with `Logger.consolePretty()` or `Logger.consoleJson` and any `HttpClient`. Point the URLs at your own relay, which adds credentials and forwards to the OpenTelemetry Collector, or to PostHog or any other vendor endpoint that accepts OTLP/HTTP JSON. `OtlpMetrics` exports every metric in the runtime's registry, including your own.

Workers run in their own runtime. The `observability` option configures it and nothing else:

```ts
import { SignatureKit } from "@signature-kit/browser";

const app = SignatureKit.layer({
  observability: {
    traces: "https://telemetry.example.com/v1/traces",
    metrics: "https://telemetry.example.com/v1/metrics",
    logs: "https://telemetry.example.com/v1/logs",
    headers: { "x-app": "contracts" },
    resource: { serviceName: "contracts-worker", serviceVersion: "1.4.0" },
    exportIntervalMs: 5000,
    console: { level: "Debug", format: "pretty" },
  },
});
```

Every field is optional. The client sends this `ObservabilityConfig` to each worker inside `WorkerInit` on the `Hello` handshake, so a client and a worker with different protocol versions fail with a typed `protocolMismatch` instead of waiting. Without `traces`, `metrics` or `logs`, the worker exports nothing. Without `console`, it prints nothing. `console.level` is `Debug`, `Info`, `Warning` or `Error` and filters only the console; `logs` receives every operation log, including Debug. `format` is `pretty` (`Logger.consolePrettyBrowser()`) or `json` (`Logger.consoleJson`). Resource attributes gain `signatureKit.runtime: "worker"`. Exporter requests use `fetch` with `credentials: "omit"`, `referrerPolicy: "no-referrer"` and `redirect: "error"`, never `sendBeacon`. Exporter internals log to an empty logger, so they never print, even when console logging is on. The configuration crosses `postMessage` as plain data, so do not put secrets in `headers`.

The worker loads its OTLP exporters (`effect/observability` exporters and the `effect/http` fetch client) as a separate chunk, `assets/observability-otlp-*.js`, only when `traces`, `metrics` or `logs` is set. Console-only and silent configurations never download it. The split needs ES module workers: use the `@signature-kit/browser/vite` plugin (or set `worker.format: "es"`) and serve the generated chunk next to the worker. With an `iife` worker format, Vite inlines the exporters into the worker entry again.

Telemetry never blocks signing. The console logger installs at once, and the worker waits at most one second for the exporters before answering `Hello`; a chunk that arrives later switches the exporters on then. If the chunk cannot load or the exporters fail to start, the worker keeps signing without them and logs a Debug line with only a code (`exporterUnavailable`, `exporterBuildFailed` or `exporterTimeout`), never endpoint URLs or headers. After `exporterTimeout` the install stays pending, and any other configuration is ignored until that attempt finishes. Only a failed attempt lets a later configuration retry; an attempt that times out and then fails logs two lines, `exporterTimeout` and the failure code.

## Managed runtime

```ts
import LocalWorker from "@signature-kit/browser/worker?worker";
import { LocalClient, localClientLayer } from "@signature-kit/browser/client";
import { Effect, ManagedRuntime, Redacted } from "effect";

async function sign(pdf: Uint8Array, pfx: File, password: string) {
  const layer = localClientLayer(() => new LocalWorker());
  await using runtime = ManagedRuntime.make(layer);
  const input = {
    pfx: Redacted.make(new Uint8Array(await pfx.arrayBuffer())),
    password: Redacted.make(password),
    validateValidity: true,
  };
  const client = await runtime.runPromise(Effect.service(LocalClient));
  return await runtime.runPromise(
    client.withA1(input, (signer) =>
      signer.signPdf({ pdf, signatoryId: "owner", stamp: "classic" }),
    ),
  );
}
```

The callback can sign multiple documents with one session. It returns PDF bytes and a receipt. Temporary revisions and the session are released automatically.

Events are disabled unless you provide `eventsLayer(config)` from `@signature-kit/engine/events`. The client reads it once, when its layer is built, so provide it to the client with `localClientLayer(worker).pipe(Layer.provideMerge(eventsLayer({ sampleRate: 1 })))`. Provide `lifecycleLayer` in the same way to receive worker lifecycle events. Without these layers, the client uses disabled services. The events layer validates events, samples them and limits their rate. Read them with `yield* SignatureKitEvents` and its `events` Stream, or with the scoped `subscribe` Effect. Keep certificate details and document contents out of logs. Use the default worker for configurable stamps, composition, the viewer, validation and file parsers. It loads `parsers.wasm` on the first parser call.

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

Each worker starts on first use and checks the protocol version with a `Hello`; the check runs again for every new worker generation, after a crash or an idle eviction. The client and the worker speak RPC protocol 25: install `@signature-kit/browser` and `@signature-kit/engine` at matching versions and ship the worker bundle built from them, because a client and worker on different protocol versions fail with a typed `protocolMismatch`. Keep the layer open as long as its handles and A1 sessions are needed. Scope closure drains admitted calls within their request deadlines, then terminates the worker. Each call has a deadline by operation class: `control` 5 s (including `Hello`), `interactive` 10 s, `thumbnail` 30 s, `sign` 60 s, `heavy` 120 s and `stream` 120 s between responses. Override a class with `timeouts` (Effect durations). The optional `requestTimeout` sets the deadline for every class without an override in `timeouts`. A deadline fails with `workerTimeout`. `idleTimeoutMs` stops the tools worker after that long with no calls in flight, no open documents and no live batches; the next call starts a new worker. With a single worker factory that worker also holds the A1 session, so an idle eviction closes the session too: open the certificate again before signing, or use two factories.

To keep signing available during rendering, give the client two factories.

```ts
import SignerWorker from "@signature-kit/browser/signing-worker?worker";
import ToolsWorker from "@signature-kit/browser/worker?worker";
import { localClientLayer } from "@signature-kit/browser/client";

const runtime = localClientLayer({
  createSignerWorker: () => new SignerWorker(),
  createToolsWorker: () => new ToolsWorker(),
});
```

Workers start on first use, not when the layer is built: the tools worker on the first document or tool call, the signer worker only for A1, signing or `prewarm()`. After a crash, the next call starts a new worker. Calls that were running or queued on the crashed worker fail with `workerUnavailable` instead of moving to the new worker. Every new worker receives the registered fonts in `WorkerInit` on its `Hello` handshake. Each factory must create a fresh worker. After a crash, reopen the affected worker's documents or A1 session. The client never replays signing requests. Setting `idleTimeoutMs` reclaims an idle tools worker once no call is running and every revision the client returned from it has been released: documents opened, composed, decrypted or merged; tool outputs such as optimized, split or transformed revisions; signing previews and signed revisions from `confirmPdf`; and revisions appended by `addPdfSignatureFields`, `addPdfValidationData` or `addPdfDocumentTimestamp`. A call that returns its input revision unchanged, such as `addPdfValidationData` with no new evidence, does not add a second hold. Repeating `confirmPdf` for the same preparation returns the same signed revision, which needs one release. A batch from `prepareBatch` holds its worker until `releaseBatch` succeeds, or answers `batchUnknown`; the hold belongs to the worker that prepared the batch and ends if that worker crashes. Releasing a handle from a replaced or reclaimed worker is a no-op. In single-worker mode that also closes the A1 session.

`prewarm()` explicitly warms the PDF core and the signing path before the first document or batch. Applications that want this work to happen in browser idle time can opt in with `localClientLayer(createWorker, { prewarmOnIdle: true })`; the client then schedules one `requestIdleCallback` and cancels it if the runtime closes first. Browsers without the idle callback pair use a one-millisecond timer. Idle prewarm is never enabled by default.

`openDocument`, A1 operations and parser calls transfer dedicated byte buffers to the worker. Use `openDocument(bytes, { transfer: false })` or pass a fresh slice to retain the original. Subarray views that share a larger allocation are copied. Pass a `File` or `Blob` directly to `openDocument` or `openViewer` for range reads. Export, signing and recovery may require reading the entire file. The `findText` stream emits the original matched strings for each page.

Pass PFX bytes and passwords to `openA1` as `Redacted` values. A successful open returns public certificate metadata. Use `closeA1(generation)` to close only the matching session. An unconditional close invalidates the current generation. Private signing keys stay inside the engine as non-extractable WebCrypto keys. The holder classification reads ICP-Brasil OIDs from X.509 Subject Alternative Name otherNames.

## Offline PDF viewer

Use `createViewerController` with a revision or source for a single visible page and document-wide search. Page indexes start at zero. Search ignores accents and case by default. The controller remounts the page when the zoom or rotation changes and keeps the active match highlighted.

```ts
import { Effect } from "effect";
import type { RevisionRef } from "@signature-kit/engine/rpc";
import { createViewerController } from "@signature-kit/browser/viewer";

const review = (container: HTMLElement, revision: RevisionRef) =>
  Effect.scoped(
    Effect.gen(function* () {
      const viewer = yield* createViewerController({ container, revision });
      yield* viewer.open;
      const matches = yield* viewer.search("licitacao");
      if (matches.length > 1) yield* viewer.nextMatch;
      yield* viewer.validate({ mode: "offline" });
      return yield* viewer.exportValidationReport({ locale: "pt-BR" });
    }),
  );
```

The caller owns a `revision` it passes in. With `source`, the viewer opens the document and releases it when its scope closes; `openViewer(settings)` also runs `open` and closes the viewer if opening fails.

The default worker accepts `rubricConfig` on `signer.signPdf`. For example, `{ pdf, signatoryId: "owner", stamp: "classic", rubricConfig: "compact" }` uses the existing `signature-owner` and `rubric-owner` fields. The worker creates vector marks for each distinct widget size. A configured rubric requires a matching field.

Host the Vite-built worker and its emitted WASM assets with your application. The
`Hello` protocol handshake returns immediately while the worker fetches and
compiles the bundled tools engine `signature-kit.wasm` in the background. Await
`prewarm()` before going offline so the WASM modules are compiled and ready; once `prewarm()` resolves, opening, inspecting, rendering, signing and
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
`webCryptoLayer` (Effect's WebCrypto `Digest`, `SecureRandom` and `Signature` services),
your platform's `Codecs` layer and a PDF backend: `pdfCoreBackendLayer` from
`@signature-kit/engine/wasm/pdf-signing-core` over your `PdfCore` layer. Releasing a handle
through `Documents` also closes its parsed WASM document. Services that cache per-document
state register with `Documents.onRelease`. The display list returned by the engine can be painted at the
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

## PDF signatures

Use `addPdfSignatureFields(source, fields)` to place named empty signature widgets before
sending a PDF for signature. It returns a new revision with all supplied fields. Each placement
takes a name, zero-based page index, and rectangle in PDF points.

Call `preparePdf(source, options)` with an A1 session id and generation. Choose an existing
unsigned signature field by name, or supply a new name, zero-based page index, and
`[left, bottom, right, top]` rectangle in PDF points. A visible appearance uses the certificate
holder name, holder kind, and preparation date; these lines cannot be replaced. Choose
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

Callers that confirm the same preparation share one signed revision. If every caller that asked for
it is interrupted before receiving it, the client discards the signed revision and the preparation.
`confirmPdf` can therefore fail with `preparationUnknown` because another caller's interrupted
confirmation was discarded. Call `preparePdf` again to get a new preparation. The outcome of a retry
depends on when it starts:

- Before the discard starts, while the interrupted confirmation is still running, the retry joins it
  and receives the receipt.
- During the discard, the retry waits for it to finish and then fails with `preparationUnknown`. The
  wait counts toward the `sign` deadline (60 seconds by default), after which the call fails with
  `workerTimeout`.

Use `releasePdf(preparationId)` to discard the preparation or its retained receipt. Release the
source, preview, and signed document handles independently with `releaseDocument`. An open PDF
can be inspected with `pdfSignatureFields` and verified with `verifyPdf`. Trust evaluation
requires explicit DER roots and accepts an optional evaluation date. `validatePdf` returns a
`ValidationReport` checked against the ICP-Brasil trust store; the bundled worker runs validation offline.

### Who releases a document

A client method hands its result over in one step. If the call is interrupted before that step,
the client releases whatever the worker created. After it, your code owns the handle, and the
client cannot tell whether you kept it. Some combinators drop a result that was already delivered:

- `Effect.all` with `concurrency` fails as soon as one branch fails, and discards the documents the
  other branches opened.
- `Effect.race` keeps one result. If both branches finish, the other one is discarded.
- `Effect.timeout` can expire after the document was delivered but before the timed effect ends.

Call `Effect.acquireRelease` inside each branch, so every delivered handle is registered in the
scope before a combinator can drop it. Wrapping the combined effect instead is too late. All
documents, including the ones you keep, are released when the scope closes. `interruptible: true`
lets a timeout or a lost race stop an open that is still running:

```ts
import { LocalClient } from "@signature-kit/browser/client";
import { Effect } from "effect";

const openOwned = (pdf: Uint8Array) =>
  Effect.gen(function* () {
    const client = yield* LocalClient;
    return yield* Effect.acquireRelease(
      client.openDocument(pdf),
      ({ handle }) => client.releaseDocument(handle).pipe(Effect.ignore),
      { interruptible: true },
    );
  });

export const openAll = (contract: Uint8Array, annex: Uint8Array, receipt: Uint8Array) =>
  Effect.all([openOwned(contract), openOwned(annex), openOwned(receipt)], { concurrency: 2 });

export const openFirst = (primary: Uint8Array, mirror: Uint8Array) =>
  Effect.race(openOwned(primary), openOwned(mirror));

export const openInTime = (pdf: Uint8Array) => openOwned(pdf).pipe(Effect.timeout("10 seconds"));
```

Run them inside `Effect.scoped` or a `Scope` you close yourself. The same rule applies to every
method that returns a new revision, preparation, session or batch.

### Online validation and a custom trust store

The bundled `@signature-kit/browser/worker` validates offline against the ICP-Brasil trust
store: `onlineValidation` is `false` and `mode: "online"` fails with `networkUnavailable`. To
fetch OCSP and CRL evidence from the worker, or to validate against your own roots, build your
own worker module with `localWorker` from `@signature-kit/browser/worker-server`. It takes the
same `validation` options as `nodeValidationLayer` in Node: `trustStore` replaces the
ICP-Brasil store and `network` turns online validation on with the `NetworkPolicy` options.
Both runtimes use one schema, `ValidationRuntimeOptionsSchema` from
`@signature-kit/engine/document-validation`.

`localWorker` also takes `wasmLoad: { timeoutMillis }`, the deadline for each WebAssembly
module and font download in that worker (30000 by default). A download past it aborts and fails
in the worker with `pdfCore.WASM_LOAD_TIMEOUT`, `wasmLoadTimeout` (parsers) or
`assetLoadTimeout` (compose); the next call retries. The client receives them as `LocalError`
with `pdfCode: "pdfCore.WASM_LOAD_TIMEOUT"` (for example `pdfInspectFailed`), `LocalError`
`pdfComposeFailed` with `composeCode: "assetLoadTimeout"`, or `ParsersError`
`wasmLoadTimeout`. A call that arrives during the worker's background prefetch shares that
download and its deadline. The client's request deadline (`timeouts`) still applies: if it is
shorter than `timeoutMillis`, the call fails first with `workerTimeout`.

`localWorker` takes decoded options (`certificate` is a `Uint8Array`, `notAfter` a `Date`).
Decode JSON with `LocalWorkerOptionsSchema` and `{ onExcessProperty: "error" }`: without it a
JSON decode drops unknown keys, such as a misspelled network option, before `localWorker` can
see them. A malformed trust store fails in two stages. The schema and each anchor's SHA-256 pin
are checked when the worker starts, and it dies with a defect before it answers `Hello`. The
certificate itself is parsed on the first validation, which fails with `ValidationError`
code `invalidTrustAnchor` if an anchor is not a readable X.509 certificate.

```ts
import * as BrowserRuntime from "@effect/platform-browser/BrowserRuntime";
import { LocalWorkerOptionsSchema, localWorker } from "@signature-kit/browser/worker-server";
import { Effect, Schema } from "effect";

declare const optionsJson: string;

BrowserRuntime.runMain(
  Schema.decodeUnknownEffect(Schema.fromJsonString(LocalWorkerOptionsSchema), {
    onExcessProperty: "error",
  })(optionsJson).pipe(Effect.orDie, Effect.flatMap(localWorker)),
);
```

Each `validatePdf(revision, { mode: "online", network: { hosts } })` call still lists the hosts
it may reach. Evidence requests use `fetch` with only `credentials: "omit"`,
`referrerPolicy: "no-referrer"`, `cache: "no-store"` and `redirect: "manual"`: a
`FetchHttpClient.RequestInit` in the worker's context, with its headers, is never applied to
them. Loopback, private and link-local address literals are refused unless
`network: { allowPrivateHosts: true }`; the browser cannot resolve DNS, so a host name that
resolves to a private address is not refused as it is in Node. A refused host, like any failed
lookup, shows in the report as the `revocationFetchFailed` issue on that signature when no other
source answers, and revocation stays unchecked. OCSP and CRL responders must send CORS headers;
most ICP-Brasil responders do not, so run online validation for them on a server. The signing
worker never validates and stays offline.

Open both the sent and returned PDFs and call `comparePdf(sent, returned, { trust, at })`.
The report identifies the preserved revision, new signatures, their coverage and trust, and
changes across the returned revisions. Embedded CMS revocation evidence carries OCSP and CRL
counts. Its status is `embeddedEvidence`. Use `exportComparisonReport` from
`@signature-kit/engine/rpc` to archive the report as JSON in stable key order. The report can
contain signer CPF and CNPJ values.

On Node 24+, `nodePdfSigningLayer` provides `PdfSignatures`, `Documents`, `A1Sessions` and the
`StampResolver` used by `withA1`. It loads `signature-kit.wasm`, `codecs.wasm` and the compose
module from the engine package. Pass `nodePdfSigningLayer({ fonts })` to register custom font
faces before the stamp resolver is built, so `StampConfig.fontFamily` can use them.
The browser worker supplies its own layers.

```ts
import type { A1OpenInput, PdfPrepareOptions } from "@signature-kit/engine/contracts/signing";
import { withA1 } from "@signature-kit/engine/pdf-signatures";
import { nodePdfSigningLayer } from "@signature-kit/engine/node";
import { Effect } from "effect";

declare const credentials: A1OpenInput;
declare const pdf: Uint8Array<ArrayBuffer>;
declare const field: PdfPrepareOptions["field"];

const signed = withA1(credentials, (signer) => signer.signPdf({ pdf, field })).pipe(
  Effect.provide(nodePdfSigningLayer()),
);
```

See [warm A1 signing benchmarks](../engine/docs/signing-performance.md) for the Node and
Chromium worker measurements and WASM copy breakdown.

## Signing-only worker

`@signature-kit/browser/signing-worker` is a separate worker entry for pages that only
sign. It compiles `signature-kit-signing.wasm` in the background. The module
composes vector signature badges and subsets their fonts. The `SigningRpcs`
protocol covers documents, inspection, A1 sessions, signature fields, preparation,
confirmation and batches.
The `Hello` handshake exposes optional RPC names through the `client.capabilities`
effect, for example `(yield* client.capabilities).includes("PdfReadPage")`;
`instanceId`, `offscreenCanvas` and `onlineValidation` are effects as well. The signing-only worker
advertises an empty list. The client rejects unsupported tools with `operationUnavailable` before sending a request. The full
worker also exposes `mergePdfs`, `redactPdf`, `sanitizePdf`, `decryptPdf` and
`optimizePdfToTarget`. Each writes a new revision. Pass a Redacted password to
`decryptPdf` and release output handles after use.

`redactPdf` writes no revision when it fails. The error is `pdfTransformFailed`, and
`pdfCode` tells why:

- The engine could not inspect the content: `pdfCore.UNSUPPORTED_FEATURE`,
  `pdfCore.LIMIT_EXCEEDED` or `pdfCore.INVALID_PDF`. Trying again gives the same result.
  Treat the document as not redacted and keep the original private.
- The document needs a decision first: `pdfCore.SIGNED_PDF` (pass
  `invalidateSignatures: true`) or `pdfCore.ENCRYPTED_PDF` (use `decryptPdf`).
- The request is wrong: `pdfCore.INVALID_OPTIONS` for a bad rectangle or
  color, `pdfCore.PAGE_OUT_OF_RANGE` for a page the document does not have.

A target covers one place. Content that is drawn again elsewhere stays there when it is
visible. Four cases can look hidden but count as visible: a use covered by a later opaque
object, text in its background color, content hidden by the blend mode of a later object,
and image samples that are transparent under the image's own mask. Give each of those uses
its own target. The engine README lists
[what redaction removes and what it leaves](../engine/README.md#redacting-pdfs).

```ts
import SigningWorker from "@signature-kit/browser/signing-worker?worker";
import { localClientLayer } from "@signature-kit/browser/client";

const runtime = localClientLayer(() => new SigningWorker());
```

## Local batches

Use `prepareBatch` with a session binding, document revisions and a shared signing
template. The template can select an existing field by name, create a field at a
fixed placement, or resolve a named anchor from each document's `anchors` map.
The template accepts the same `appearance` and `rubric` options as `preparePdf`, or `stampConfig` and `rubricConfig` presets. Use `rubric: "required"` to reject a missing matching rubric with `fieldNotFound`. Use `field: { kind: "lastPage", size: { width: 208, height: 74 } }` or `prefer: "never"` with automatic placement to create a new field.
The review snapshot includes the prepared preview revision for each ready item
and a typed reason for each item that needs attention.
With `stampConfig` or `rubricConfig`, the client renders each item's stamp on the
tools worker and sends the outcome to the signer as a `Result` per item: a stamp
that fails to render marks only that item as needing attention, with the
`LocalError` code as its reason, and the other items still prepare.

Pass the reviewed `itemId` and `preparationId` pairs to `confirmBatch`. Read the
initial snapshot and ordered deltas with `batchEvents`. If a sequence number is
missing, fetch `batchSnapshot` and discard deltas at or below its sequence number.
The events stream ends at the current terminal state (`completed`, `cancelled` or `failed`). Use a new stream for retries. `cancelBatch` during review cancels the ready items. During confirmation the batch moves to `draining`: no new item starts, an item waiting for byte permits stops waiting, and signatures already in flight may still finish as `signed`; items that never started become `cancelled` and the batch ends `cancelled`. `retryBatch` accepts only a `completed` batch and `failed` items that still retain their source. Before the terminal state, or on a `failed` or `cancelled` batch, it fails with `batchTransition`; for a signed item or one without a source, with `batchSelection`. A defect while the batch runs ends it `failed` with `batchExecutionFailed`, and a pure interruption (for example runtime shutdown) with `runtimeClosed`, so `batchEvents` completes and `releaseBatch` is accepted. Release, explicit or at runtime shutdown, runs once and releases every item's source, preview and preparation even when one release fails; a consumer still reading `batchEvents` receives the terminal state. After release the batch fails with `batchUnknown`.
Export previews and signed revisions through `exportDocument`. `releaseBatch`
invalidates the batch-owned handles and returns its final byte counters.

The worker reserves bytes per batch for source documents, retained signing
buffers, previews and signed outputs. The reservation also covers the signed
copy used in self-verification. The peak counter measures these reservations.
Chromium's heap and internal PDF and cryptographic scratch allocations have their
own lifetimes.

Batches live in the runtime worker's memory and sign with the session's
non-extractable `CryptoKey`, so the PFX is parsed once. A live batch keeps its
worker from idle eviction until `releaseBatch`. Reloading the page, closing the
layer or a worker crash discards the batch; prepare it again from the source documents.

## Vision

`@signature-kit/browser/vision` holds the WebGPU backend and the browser layers for `VisionDetector`. The CPU and `vision.wasm` backends, `VisionDetectorOptionsSchema` and the SKVM helpers come from `@signature-kit/engine/vision-cpu`; Node uses `nodeVisionLayer` from `@signature-kit/engine/node-vision`.

WebGPU is the `WebGpu` service. `WebGpu.layerNavigator` reads `navigator.gpu` and reports no adapter when WebGPU is missing; `WebGpu.layer(provider)` takes your own provider. `visionDetectorWebGpuLayer(model, options)` requires `WebGpu`. `visionDetectorBrowserLayer(model, options, wasmModule?)` uses WebGPU when the service is provided and runs on the CPU otherwise, or on `vision.wasm` when you pass the compiled module. `visionDetectorCpuLayer(model, options, wasmModule?)` never uses the GPU.

```ts
import { Digest } from "effect/crypto";
import { Effect, Layer } from "effect";
import { VisionDetector } from "@signature-kit/engine/vision";
import { visionDetectorBrowserLayer, WebGpu } from "@signature-kit/browser/vision";

declare const model: Uint8Array;
declare const rgba: Uint8Array;

const detector = visionDetectorBrowserLayer(model, { backend: "auto" }).pipe(
  Layer.provide([WebGpu.layerNavigator, Digest.layerWebCrypto]),
);

const detections = Effect.gen(function* () {
  const vision = yield* VisionDetector;
  return yield* vision.detectPage({ pageIndex: 0, width: 1240, height: 1754, rgba });
}).pipe(Effect.provide(detector));
```

The layer watches the GPU device: after `device.lost`, auto mode runs on the CPU and forced `backend: "webgpu"` fails with `vision.BACKEND_UNAVAILABLE`, as it does when no `WebGpu` service is provided. Schema failures on options, page input and results carry `schemaName` and `issueMessage` on `VisionError`.
