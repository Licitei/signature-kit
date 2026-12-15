import {
  Context,
  Deferred,
  Effect,
  Layer,
  Order,
  Ref,
  ScopedCache,
  Stream,
  TxPriorityQueue,
} from "effect";
import type * as RpcGroup from "effect/rpc/RpcGroup";
import * as RpcServer from "effect/rpc/RpcServer";
import { fontLibraryBrowserLayer } from "@signature-kit/engine/wasm/fonts";
import { PdfCore, PdfCoreLoader } from "@signature-kit/engine/wasm/pdf-signing-core";
import { Parsers, parsersBrowserLayer } from "@signature-kit/engine/wasm/parsers";
import { extractTextWithPdf } from "@signature-kit/engine/extract-text";
import { validationReportPdf } from "@signature-kit/engine/pdf-validation-report";
import {
  resolveStampOptions,
  stampSource,
  rubricSource,
  SignaturePanel,
  RubricStrip,
} from "@signature-kit/engine/pdf-stamps";
import { Letterhead } from "@signature-kit/engine/pdf-letterheads";
import { brandTheme } from "@signature-kit/engine/letterheads";
import { renderView } from "@signature-kit/engine/pdf-ui";
import { stampConfig } from "@signature-kit/engine/stamp";
import { markdownNodes } from "@signature-kit/engine/markdown";
import type { Handle, PdfComposeDocumentInput } from "@signature-kit/engine/rpc";
import { RegisterFonts, type RegisteredFont } from "./font-rpc.js";
import { fitsBitmap, workerBitmapLimits } from "./bitmap-limits.js";
import { composeDocument, ComposeRuntime } from "@signature-kit/engine/compose";
import { Documents, PdfEngine } from "@signature-kit/engine/engine";
import { PdfVerification, pdfVerificationLayer } from "@signature-kit/engine/pdf-verification";
import {
  DocumentValidation,
  documentValidationLayer,
  offlineDocumentValidationLayer,
  icpBrasilTrustStoreLayer,
} from "@signature-kit/engine/document-validation";
import {
  defaultNetworkPolicyLayer,
  evidenceFetcherHttpLayer,
} from "@signature-kit/engine/evidence-fetcher";
import { FetchHttpClient } from "effect/http";
import {
  isDedicatedBuffer,
  LocalRpcs,
  LocalError,
  ToolMethod,
  ToolsRpcs,
} from "@signature-kit/engine/rpc";

import { makeDisplayListImageCache, paintDisplayList, prepareDisplayListImages } from "./canvas.js";
import type { DisplayListImageCache } from "./canvas.js";
import { workerModuleLoaderLayer } from "@signature-kit/engine/wasm/browser";
import { composeBrowserLayer } from "@signature-kit/engine/wasm/compose";
import { StampResolver } from "@signature-kit/engine/batches";
import { extendFontLibrary, FontLibrary } from "@signature-kit/engine/fonts";
import { PdfSignatures } from "@signature-kit/engine/pdf-signatures";
import { localWorkerRuntime } from "./local-worker-runtime.js";
import type { LocalWorkerOptions } from "./local-worker-runtime.js";

const fontKey = ({ family, weight, style }: RegisteredFont) =>
  JSON.stringify([family, weight, style]);
const composeInput = Effect.fn(function* (
  input: PdfComposeDocumentInput,
  registered: ReadonlyMap<string, RegisteredFont>,
) {
  const inline = "pages" in input ? undefined : input.options;
  let options = inline;
  if (registered.size > 0) {
    const faces = new Map(registered);
    for (const font of inline?.fonts ?? []) faces.set(fontKey(font), font);
    options = { ...inline, fonts: Array.from(faces.values()) };
  }
  if ("pages" in input) return yield* composeDocument(input, options);
  if ("document" in input) return yield* composeDocument(input.document, options);
  const { markdown, letterhead, signatories = [], stampPreview } = input;
  const nodes = yield* markdownNodes(markdown);
  const preview =
    stampPreview === undefined
      ? undefined
      : {
          ...stampPreview,
          stamp: stampSource(stampConfig(stampPreview.stamp)),
          rubric: rubricSource(stampConfig(stampPreview.stamp)),
        };
  const document = yield* renderView((h) => {
    const body = h.fragment.nodes(nodes);
    const panel =
      signatories.length === 0 ? undefined : SignaturePanel(h, { signatories, preview });
    if (letterhead !== undefined)
      return Letterhead(h, { ...letterhead, signatories, preview }).children(body, panel);
    return h.page
      .margins(52)
      .children(
        signatories.length === 0
          ? undefined
          : h.footer.children(RubricStrip(h, signatories, {}, preview)),
        body,
        panel,
      );
  });
  const settings =
    letterhead?.brand === undefined ? options : { theme: brandTheme(letterhead.brand), ...options };
  return yield* composeDocument(document, settings);
});

class RegisteredFonts extends Context.Service<
  RegisteredFonts,
  Ref.Ref<ReadonlyMap<string, RegisteredFont>>
>()("@signature-kit/browser/RegisteredFonts") {}

const registeredFontsLayer = Layer.effect(
  RegisteredFonts,
  Ref.make<ReadonlyMap<string, RegisteredFont>>(new Map()),
);

const stampResolverLayer = Layer.effect(
  StampResolver,
  Effect.gen(function* () {
    const load = yield* PdfCoreLoader;
    const signatures = yield* PdfSignatures;
    const runtime = yield* ComposeRuntime;
    const fonts = yield* FontLibrary;
    const registered = yield* RegisteredFonts;
    return StampResolver.of(
      Effect.fn(function* (revision, options, facts) {
        const core = yield* load.pipe(
          Effect.mapError(({ code }) => new LocalError({ code: "pdfReadFailed", pdfCode: code })),
        );
        const custom = Array.from((yield* Ref.get(registered)).values());
        return yield* resolveStampOptions(signatures, revision, options, facts).pipe(
          Effect.provideService(PdfCore, core),
          Effect.provideService(ComposeRuntime, runtime),
          Effect.provideService(FontLibrary, extendFontLibrary(fonts, custom)),
        );
      }),
    );
  }),
).pipe(Layer.provide(fontLibraryBrowserLayer));

const MAX_CACHED_IMAGE_DOCUMENTS = 8;

class DocumentImageCaches extends Context.Service<
  DocumentImageCaches,
  {
    readonly forDocument: (handle: Handle) => Effect.Effect<DisplayListImageCache>;
    readonly release: (handle: Handle) => Effect.Effect<void>;
  }
>()("@signature-kit/browser/DocumentImageCaches") {}

const documentImageCachesLayer = Layer.effectContext(
  Effect.gen(function* () {
    const documents = yield* Documents;
    const caches = yield* ScopedCache.makeWith({
      capacity: MAX_CACHED_IMAGE_DOCUMENTS,
      lookup: (_handle: Handle) => makeDisplayListImageCache().pipe(Effect.orDie),
    });
    const service = DocumentImageCaches.of({
      forDocument: (handle) => ScopedCache.get(caches, handle),
      release: (handle) => ScopedCache.invalidate(caches, handle),
    });
    return Context.make(DocumentImageCaches, service).pipe(
      Context.add(
        Documents,
        Documents.of({
          ...documents,
          release: (handle) =>
            documents
              .release(handle)
              .pipe(Effect.andThen(service.release(handle)), Effect.uninterruptible),
        }),
      ),
    );
  }),
);

const browserTools = ToolsRpcs.add(RegisterFonts);
type ViewerHandlers = RpcGroup.HandlersFrom<RpcGroup.Rpcs<typeof browserTools>>;

const viewerHandlers = Effect.gen(function* () {
  const documents = yield* Documents;
  const pdf = yield* PdfEngine;
  const verification = yield* PdfVerification;
  const validation = yield* DocumentValidation;
  const imageCaches = yield* DocumentImageCaches;
  const resolveStamp = yield* StampResolver;
  const load = yield* PdfCoreLoader;
  const scope = yield* Effect.scope;
  const parsers = yield* Effect.cached(
    Layer.buildWithScope(parsersBrowserLayer, scope).pipe(
      Effect.map((context) => Context.get(context, Parsers)),
    ),
  );
  const registered = yield* RegisteredFonts;
  const openComposed = (input: PdfComposeDocumentInput) =>
    Ref.get(registered).pipe(
      Effect.flatMap((faces) => composeInput(input, faces)),
      Effect.mapError(
        ({ code, reason }) =>
          new LocalError({ code: "pdfComposeFailed", composeCode: code, detail: reason }),
      ),
      Effect.flatMap((bytes) => documents.open(bytes, { transfer: true })),
    );
  type Ticket = { priority: number; ready: Deferred.Deferred<void>; done: Deferred.Deferred<void> };
  const queue = yield* TxPriorityQueue.empty(
    Order.mapInput(Order.Number, (ticket: Ticket) => ticket.priority),
  );
  yield* Effect.gen(function* () {
    const ticket = yield* TxPriorityQueue.take(queue);
    if (yield* Deferred.isDone(ticket.done)) return;
    yield* Deferred.succeed(ticket.ready, undefined);
    yield* Deferred.await(ticket.done);
  }).pipe(Effect.forever, Effect.forkScoped);
  const raster = <A, E>(priority: "visible" | "search" | "thumbnail", work: Effect.Effect<A, E>) =>
    Effect.gen(function* () {
      const ticket: Ticket = {
        priority: priority === "visible" ? 0 : priority === "search" ? 1 : 2,
        ready: yield* Deferred.make<void>(),
        done: yield* Deferred.make<void>(),
      };
      return yield* Effect.acquireUseRelease(
        TxPriorityQueue.offer(queue, ticket),
        () => Deferred.await(ticket.ready).pipe(Effect.andThen(work)),
        () =>
          Deferred.succeed(ticket.done, undefined).pipe(
            Effect.andThen(TxPriorityQueue.removeIf(queue, (queued) => queued === ticket)),
          ),
      );
    });
  return {
    PdfResolveStamp: ({ revision, options, facts }) => resolveStamp(revision, options, facts),
    PdfReadPage: (input) => raster("visible", pdf.readPage(input)),
    PdfFindText: (input) =>
      Stream.unwrap(
        Effect.gen(function* () {
          const { pageCount } = yield* raster("search", pdf.inspect(input.handle));
          return Stream.range(0, pageCount - 1, 8).pipe(
            Stream.mapEffect((pageIndex) =>
              raster("search", pdf.findText(input, pageIndex)).pipe(
                Effect.map((matches) => ({ pageCount, pageIndex, matches })),
              ),
            ),
          );
        }),
      ),
    PdfMerge: pdf.merge,
    PdfRedact: pdf.redact,
    PdfSanitize: pdf.sanitize,
    PdfDecrypt: pdf.decrypt,
    PdfOptimizeToTarget: pdf.optimizeToTarget,
    RegisterFonts: Effect.fn(function* ({ fonts }) {
      const next = new Map(yield* Ref.get(registered));
      for (const font of fonts) next.set(fontKey(font), font);
      if (next.size > 60)
        return yield* new LocalError({ code: "pdfComposeFailed", composeCode: "invalidFont" });
      yield* Ref.set(registered, next);
    }),
    PdfComposeDocument: openComposed,
    PdfValidationReport: ({ report, options }) =>
      validationReportPdf(report, options).pipe(
        Effect.map((bytes) => (isDedicatedBuffer(bytes) ? bytes : new Uint8Array(bytes))),
      ),
    PdfAddRubricFields: ({ revision, fields }) =>
      pdf.withRevision(revision, (source) =>
        Effect.gen(function* () {
          const signing = yield* source.signing;
          const appendix = yield* signing.addRubricFields(fields).pipe(
            Effect.mapError(
              ({ code }) =>
                new LocalError({
                  code:
                    code === "pdfCore.DOCUMENT_LOCKED"
                      ? "documentLocked"
                      : code === "pdfCore.FIELD_AMBIGUOUS"
                        ? "fieldAmbiguous"
                        : code === "pdfCore.PAGE_OUT_OF_RANGE"
                          ? "invalidPageIndex"
                          : code === "pdfCore.INVALID_OPTIONS"
                            ? "placementRectOutsidePage"
                            : "pdfPrepareFailed",
                  pdfCode: code,
                }),
            ),
          );
          return yield* source.append(appendix);
        }),
      ),
    ParserParseCsv: ({ bytes, options }) =>
      Effect.flatMap(parsers, (service) => service.parseCsv(bytes, options)),
    ParserWriteCsv: ({ rows, options }) =>
      Effect.flatMap(parsers, (service) => service.writeCsv(rows, options)),
    ParserParseXlsx: ({ bytes, options }) =>
      Effect.flatMap(parsers, (service) => service.parseXlsx(bytes, options)),
    ParserWriteXlsx: ({ workbook }) =>
      Effect.flatMap(parsers, (service) => service.writeXlsx(workbook)),
    ParserParseDocx: ({ bytes, options }) =>
      Effect.flatMap(parsers, (service) => service.parseDocx(bytes, options)),
    ParserParseRtf: ({ bytes, options }) =>
      Effect.flatMap(parsers, (service) => service.parseRtf(bytes, options)),
    ParserScanXml: ({ bytes, options }) =>
      Effect.flatMap(parsers, (service) => service.scanXml(bytes, options)),
    ParserZipList: ({ bytes, options }) =>
      Effect.flatMap(parsers, (service) => service.zipList(bytes, options)),
    ParserZipReadEntry: ({ bytes, name, options }) =>
      Effect.flatMap(parsers, (service) => service.zipReadEntry(bytes, name, options)),
    ParserZipCreate: ({ entries, options }) =>
      Effect.flatMap(parsers, (service) => service.zipCreate(entries, options)),
    ParserExtractText: Effect.fn(function* ({ bytes, options }) {
      const service = yield* parsers;
      const core = yield* load.pipe(
        Effect.mapError(({ code }) => new LocalError({ code: "pdfReadFailed", pdfCode: code })),
      );
      return yield* extractTextWithPdf(bytes, options).pipe(
        Effect.provideService(Parsers, service),
        Effect.provideService(PdfCore, core),
        Effect.catchTag("PdfCoreError", ({ code }) =>
          Effect.fail(new LocalError({ code: "pdfReadFailed", pdfCode: code })),
        ),
      );
    }),
    PdfRenderPage: (input) =>
      raster(
        input.priority ?? "visible",
        Effect.gen(function* () {
          const { list, viewport } = yield* pdf.renderPage(input);
          const { width, height } = viewport;
          if (!fitsBitmap(viewport, workerBitmapLimits)) {
            return yield* new LocalError({ code: "renderTooLarge" });
          }
          const canvas = yield* Effect.try({
            try: () => new OffscreenCanvas(width, height),
            catch: () => new LocalError({ code: "canvasUnavailable" }),
          });
          yield* Effect.addFinalizer(() =>
            Effect.sync(() => {
              canvas.width = 0;
              canvas.height = 0;
            }),
          );
          const context = canvas.getContext("2d", { alpha: false });
          if (context === null) return yield* new LocalError({ code: "canvasUnavailable" });
          context.fillStyle = "#ffffff";
          context.fillRect(0, 0, width, height);
          const imageCache = yield* imageCaches.forDocument(input.handle);
          const diagnostics = yield* prepareDisplayListImages(list, imageCache).pipe(
            Effect.flatMap((images) => paintDisplayList(context, list, images)),
            Effect.mapError(
              ({ code }) => new LocalError({ code: "pdfRenderFailed", pdfCode: code }),
            ),
          );
          return yield* Effect.try({
            try: () => ({
              ...viewport,
              diagnostics,
              bitmap: canvas.transferToImageBitmap(),
            }),
            catch: () => new LocalError({ code: "canvasUnavailable" }),
          });
        }).pipe(Effect.scoped),
      ),
    PdfVerify: ({ revision, options }) => verification.verify(revision, options),
    PdfCompare: ({ sent, returned, options }) => verification.compare(sent, returned, options),
    PdfValidate: ({ revision, options }) => validation.validate(revision, options),
    PdfOptimize: ({ revision, options }) => pdf.optimize(revision, options),
    PdfTransform: ({ revision, steps, options }) => pdf.transform(revision, steps, options),
    PdfSplit: ({ revision, plan, options }) => pdf.split(revision, plan, options),
    ZipExtract: ({ bytes, limits }) => pdf.extractZip(bytes, limits),
  } satisfies ViewerHandlers;
});

const viewerHandlersLayer = (options: LocalWorkerOptions) =>
  browserTools
    .toLayer(viewerHandlers)
    .pipe(
      Layer.provide(pdfVerificationLayer),
      Layer.provide(fontLibraryBrowserLayer),
      Layer.provide(
        (options.validationNetwork === true
          ? documentValidationLayer.pipe(
              Layer.provide(
                evidenceFetcherHttpLayer.pipe(
                  Layer.provide([FetchHttpClient.layer, defaultNetworkPolicyLayer]),
                ),
              ),
            )
          : offlineDocumentValidationLayer
        ).pipe(Layer.provide(icpBrasilTrustStoreLayer)),
      ),
    );

export const localWorker = (options: LocalWorkerOptions = {}) =>
  localWorkerRuntime(
    RpcServer.layer(LocalRpcs.add(RegisterFonts), { disableTracing: true }).pipe(
      Layer.provide(viewerHandlersLayer(options)),
    ),
    options,
    workerModuleLoaderLayer,
    Layer.merge(
      documentImageCachesLayer,
      Layer.provideMerge(stampResolverLayer, registeredFontsLayer),
    ),
    ToolMethod.literals,
    composeBrowserLayer,
  );
