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
import * as RpcWorker from "effect/rpc/RpcWorker";
import { fontLibraryBrowserLayer } from "@signature-kit/engine/wasm/fonts";
import { PdfCore, PdfTools } from "@signature-kit/engine/wasm/pdf-signing-core";
import { Parsers } from "@signature-kit/engine/parsers";
import type { ParsersError } from "@signature-kit/engine/wasm/config";
import { ParsersLoader } from "@signature-kit/engine/wasm/signing-browser";
import { extractTextWithPdf } from "@signature-kit/engine/extract-text";
import { validationReportPdf } from "@signature-kit/engine/pdf-validation-report";
import {
  stampResolverLayerWith,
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
import { RegisterFonts, RegisteredFontsSchema, type RegisteredFont } from "./font-rpc.js";
import { fitsBitmap, workerBitmapLimits } from "./bitmap-limits.js";
import { composeDocument } from "@signature-kit/engine/compose";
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
import { extendFontLibrary, FontLibrary } from "@signature-kit/engine/fonts";
import { PdfSignatures, StampResolver } from "@signature-kit/engine/pdf-signatures";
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
  Effect.Effect<Ref.Ref<ReadonlyMap<string, RegisteredFont>>>
>()("@signature-kit/browser/RegisteredFonts") {}

const registeredFontsLayer = Layer.effect(
  RegisteredFonts,
  Effect.flatMap(RpcServer.Protocol, (protocol) =>
    Effect.cached(
      RpcWorker.initialMessage(RegisteredFontsSchema).pipe(
        Effect.provideService(RpcServer.Protocol, protocol),
        Effect.orDie,
        Effect.flatMap((fonts) =>
          Ref.make<ReadonlyMap<string, RegisteredFont>>(
            new Map(fonts.map((font) => [fontKey(font), font])),
          ),
        ),
      ),
    ),
  ),
);

const stampResolverLayer = stampResolverLayerWith(
  Effect.all([FontLibrary, RegisteredFonts]).pipe(
    Effect.map(([fonts, registered]) =>
      Effect.flatMap(registered, Ref.get).pipe(
        Effect.map((faces) => extendFontLibrary(fonts, Array.from(faces.values()))),
      ),
    ),
  ),
).pipe(Layer.provide(fontLibraryBrowserLayer));

const MAX_CACHED_IMAGE_DOCUMENTS = 8;

class DocumentImageCaches extends Context.Service<
  DocumentImageCaches,
  {
    readonly forDocument: (handle: Handle) => Effect.Effect<DisplayListImageCache>;
  }
>()("@signature-kit/browser/DocumentImageCaches") {}

const documentImageCachesLayer = Layer.effect(
  DocumentImageCaches,
  Effect.gen(function* () {
    const documents = yield* Documents;
    const caches = yield* ScopedCache.makeWith({
      capacity: MAX_CACHED_IMAGE_DOCUMENTS,
      lookup: (_handle: Handle) => makeDisplayListImageCache().pipe(Effect.orDie),
    });
    yield* documents.onRelease((handle) => ScopedCache.invalidate(caches, handle));
    return DocumentImageCaches.of({
      forDocument: (handle) => ScopedCache.get(caches, handle),
    });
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
  const signatures = yield* PdfSignatures;
  const tools = yield* PdfTools;
  const parsers = yield* ParsersLoader;
  const parser =
    <I, A>(run: (service: Parsers["Service"], input: I) => Effect.Effect<A, ParsersError>) =>
    (input: I) =>
      Effect.flatMap(parsers, (service) => run(service, input));
  const registered = yield* RegisteredFonts;
  const openComposed = (input: PdfComposeDocumentInput) =>
    Effect.flatMap(registered, Ref.get).pipe(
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
      const faces = yield* registered;
      const next = new Map(yield* Ref.get(faces));
      for (const font of fonts) next.set(fontKey(font), font);
      if (next.size > 60)
        return yield* new LocalError({ code: "pdfComposeFailed", composeCode: "invalidFont" });
      yield* Ref.set(faces, next);
    }),
    PdfComposeDocument: openComposed,
    PdfValidationReport: ({ report, options }) =>
      validationReportPdf(report, options).pipe(
        Effect.map((bytes) => (isDedicatedBuffer(bytes) ? bytes : new Uint8Array(bytes))),
      ),
    PdfAddRubricFields: ({ revision, fields }) => signatures.addRubricFields(revision, fields),
    ParserParseCsv: parser((service, { bytes, options }) => service.parseCsv(bytes, options)),
    ParserWriteCsv: parser((service, { rows, options }) => service.writeCsv(rows, options)),
    ParserParseXlsx: parser((service, { bytes, options }) => service.parseXlsx(bytes, options)),
    ParserWriteXlsx: parser((service, { workbook }) => service.writeXlsx(workbook)),
    ParserParseDocx: parser((service, { bytes, options }) => service.parseDocx(bytes, options)),
    ParserParseRtf: parser((service, { bytes, options }) => service.parseRtf(bytes, options)),
    ParserScanXml: parser((service, { bytes, options }) => service.scanXml(bytes, options)),
    ParserZipList: parser((service, { bytes, options }) => service.zipList(bytes, options)),
    ParserZipReadEntry: parser((service, { bytes, name, options }) =>
      service.zipReadEntry(bytes, name, options),
    ),
    ParserZipCreate: parser((service, { entries, options }) => service.zipCreate(entries, options)),
    ParserExtractText: Effect.fn(function* ({ bytes, options }) {
      const service = yield* parsers;
      if (tools._tag === "Unavailable")
        return yield* new LocalError({ code: "operationUnavailable" });
      const core = yield* tools.load.pipe(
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
