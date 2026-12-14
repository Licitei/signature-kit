import { Context, Effect, Layer, Option, ScopedCache, Semaphore } from "effect";
import type * as RpcGroup from "effect/rpc/RpcGroup";
import * as RpcServer from "effect/rpc/RpcServer";
import { withFonts, FontLibrary } from "@signature-kit/engine/fonts";
import { fontLibraryBrowserLayer } from "@signature-kit/engine/wasm/fonts";
import { PdfCore, PdfCoreLoader } from "@signature-kit/engine/wasm/pdf-signing-core";
import { Parsers, parsersBrowserLayer } from "@signature-kit/engine/wasm/parsers";
import { extractTextWithPdf } from "@signature-kit/engine/extract-text";
import { validationReportPdf } from "@signature-kit/engine/pdf-validation-report";
import { PdfSignatures } from "@signature-kit/engine/pdf-signatures";
import {
  composeStamp,
  signatoryAppearance,
  stampSource,
  rubricSource,
  SignaturePanel,
  RubricStrip,
} from "@signature-kit/engine/pdf-stamps";
import { Letterhead } from "@signature-kit/engine/pdf-letterheads";
import { brandTheme } from "@signature-kit/engine/letterheads";
import { renderView } from "@signature-kit/engine/pdf-ui";
import { stampPresets, stampSize } from "@signature-kit/engine/stamp";
import { markdownNodes } from "@signature-kit/engine/markdown";
import type { StampConfig, StampPreset } from "@signature-kit/engine/stamp";
import type {
  Handle,
  PdfComposeDocumentInput,
  PdfPrepareOptions,
  WorkerPrepareOptions,
  RevisionRef,
} from "@signature-kit/engine/rpc";
import { addRubricFields } from "./rubric-fields.js";
import { compose, ComposeRuntime } from "@signature-kit/engine/compose";
import { Documents, PdfEngine } from "@signature-kit/engine/engine";
import { PdfVerification, pdfVerificationLayer } from "@signature-kit/engine/pdf-verification";
import {
  DocumentValidation,
  documentValidationLayer,
  icpBrasilTrustStoreLayer,
} from "@signature-kit/engine/document-validation";
import { evidenceFetcherHttpLayer } from "@signature-kit/engine/evidence-fetcher";
import { FetchHttpClient } from "effect/http";
import {
  isDedicatedBuffer,
  LocalRpcs,
  LocalError,
  LocalTelemetry,
  ToolMethod,
  ToolsRpcs,
} from "@signature-kit/engine/rpc";

import { withQueueTiming } from "@signature-kit/engine/telemetry";
import { makeDisplayListImageCache, paintDisplayList, prepareDisplayListImages } from "./canvas.js";
import type { DisplayListImageCache } from "./canvas.js";
import { workerModuleLoaderLayer } from "@signature-kit/engine/wasm/browser";
import { composeBrowserLayer } from "@signature-kit/engine/wasm/compose";
import { localWorkerRuntime, StampResolver } from "./local-worker-runtime.js";
import type { LocalWorkerOptions } from "./local-worker-runtime.js";

const stampConfig = (stamp: StampConfig | StampPreset): StampConfig =>
  typeof stamp === "string" ? stampPresets[stamp] : stamp;

const composeDocument = Effect.fn(function* (input: PdfComposeDocumentInput) {
  if ("pages" in input) return yield* compose(input, yield* withFonts(input));
  if ("document" in input)
    return yield* compose(input.document, yield* withFonts(input.document, input.options));
  const { markdown, letterhead, signatories = [], stampPreview, options } = input;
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
    letterhead === undefined ? options : { theme: brandTheme(letterhead.brand), ...options };
  return yield* compose(document, yield* withFonts(document, settings));
});

const stampResolverLayer = Layer.effect(
  StampResolver,
  Effect.gen(function* () {
    const load = yield* PdfCoreLoader;
    const signatures = yield* PdfSignatures;
    const runtime = yield* ComposeRuntime;
    const fonts = yield* FontLibrary;
    return StampResolver.of(
      Effect.fn(function* (revision: RevisionRef, options: WorkerPrepareOptions) {
        const { appearance, field, session } = options;
        if (appearance.kind !== "stampConfig") return { ...options, appearance };
        const config = stampConfig(appearance.config);
        const identity = yield* signatures.stampFacts(session);
        const facts = { ...identity, signedAt: appearance.signedAt ?? identity.signedAt };
        const core = yield* load.pipe(
          Effect.mapError(({ code }) => new LocalError({ code: "pdfReadFailed", pdfCode: code })),
        );
        const resolved = yield* Effect.gen(function* () {
          if (field.kind === "existing" && field.name.startsWith("signature-")) {
            return yield* signatoryAppearance({
              report: yield* signatures.fields(revision),
              id: field.name.slice("signature-".length),
              facts,
              fields: appearance.fields,
              timeZone: config.timeZone,
              stamp: stampSource(config),
              rubric: rubricSource(config),
              fit: "shrink",
            });
          }
          const pdf = yield* composeStamp(
            stampSource(config),
            {
              data: { ...facts, ...appearance.fields, timeZone: config.timeZone },
              size: stampSize(config),
            },
            "shrink",
          );
          return {
            appearance: { kind: "stamp", pdf, signedAt: facts.signedAt, timeZone: config.timeZone },
          } satisfies Pick<PdfPrepareOptions, "appearance">;
        }).pipe(
          Effect.provideService(PdfCore, core),
          Effect.provideService(ComposeRuntime, runtime),
          Effect.provideService(FontLibrary, fonts),
          Effect.catchTag("ComposeError", ({ code, reason }) =>
            Effect.fail(
              new LocalError({ code: "pdfComposeFailed", composeCode: code, detail: reason }),
            ),
          ),
        );
        return { ...options, ...resolved };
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

type ViewerHandlers = RpcGroup.HandlersFrom<RpcGroup.Rpcs<typeof ToolsRpcs>>;

const viewerHandlers = Effect.gen(function* () {
  const documents = yield* Documents;
  const pdf = yield* PdfEngine;
  const verification = yield* PdfVerification;
  const validation = yield* DocumentValidation;
  const imageCaches = yield* DocumentImageCaches;
  const load = yield* PdfCoreLoader;
  const scope = yield* Effect.scope;
  const parsers = yield* Effect.cached(
    Layer.buildWithScope(parsersBrowserLayer, scope).pipe(
      Effect.map((context) => Context.get(context, Parsers)),
    ),
  );
  const openComposed = (input: PdfComposeDocumentInput) =>
    composeDocument(input).pipe(
      Effect.mapError(
        ({ code, reason }) =>
          new LocalError({ code: "pdfComposeFailed", composeCode: code, detail: reason }),
      ),
      Effect.flatMap((bytes) => documents.open(bytes, { transfer: true })),
    );
  const telemetry = Option.isSome(yield* Effect.serviceOption(LocalTelemetry));
  const raster = withQueueTiming(yield* Semaphore.make(1), telemetry, "local.queue.raster");
  return {
    PdfReadPage: pdf.readPage,
    PdfMerge: pdf.merge,
    PdfRedact: pdf.redact,
    PdfSanitize: pdf.sanitize,
    PdfDecrypt: pdf.decrypt,
    PdfOptimizeToTarget: pdf.optimizeToTarget,
    PdfCompose: openComposed,
    PdfComposeDocument: openComposed,
    PdfValidationReport: ({ report, options }) =>
      validationReportPdf(report, options).pipe(
        Effect.map((bytes) => (isDedicatedBuffer(bytes) ? bytes : new Uint8Array(bytes))),
      ),
    PdfAddRubricFields: ({ revision, fields }) => addRubricFields(revision, fields),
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
    ParserZipExtract: ({ bytes, options }) =>
      Effect.flatMap(parsers, (service) => service.zipExtract(bytes, options)),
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
        Effect.gen(function* () {
          const { list, viewport } = yield* pdf.renderPage(input);
          const { width, height } = viewport;
          if (width > 8192 || height > 8192 || width * height > 4096 * 4096) {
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
  ToolsRpcs.toLayer(viewerHandlers).pipe(
    Layer.provide(pdfVerificationLayer),
    Layer.provide(fontLibraryBrowserLayer),
    Layer.provide(
      documentValidationLayer.pipe(
        Layer.provide(icpBrasilTrustStoreLayer),
        Layer.provide(
          options.validationNetwork === true
            ? evidenceFetcherHttpLayer.pipe(Layer.provide(FetchHttpClient.layer))
            : Layer.empty,
        ),
      ),
    ),
  );

export const localWorker = (options: LocalWorkerOptions = {}) =>
  localWorkerRuntime(
    RpcServer.layer(LocalRpcs, {
      spanPrefix: "local.worker",
      disableTracing: options.tracing !== true,
    }).pipe(Layer.provide(viewerHandlersLayer(options))),
    options,
    workerModuleLoaderLayer(
      options.createSigningHelper !== undefined && (options.signingWorkers ?? 0) > 0,
    ),
    Layer.merge(documentImageCachesLayer, stampResolverLayer),
    ToolMethod.literals,
    composeBrowserLayer,
  );
