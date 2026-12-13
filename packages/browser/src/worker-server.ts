import { Context, Effect, Layer, Option, ScopedCache, Semaphore } from "effect";
import type * as RpcGroup from "effect/rpc/RpcGroup";
import * as RpcServer from "effect/rpc/RpcServer";
import { compose } from "@signature-kit/engine/compose";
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
  LocalRpcs,
  LocalError,
  LocalTelemetry,
  ToolMethod,
  ToolsRpcs,
} from "@signature-kit/engine/rpc";
import type { Handle } from "@signature-kit/engine/rpc";
import { withQueueTiming } from "@signature-kit/engine/telemetry";
import { makeDisplayListImageCache, paintDisplayList, prepareDisplayListImages } from "./canvas.js";
import type { DisplayListImageCache } from "./canvas.js";
import { workerModuleLoaderLayer } from "@signature-kit/engine/wasm/browser";
import { composeBrowserLayer } from "@signature-kit/engine/wasm/compose";
import { localWorkerRuntime } from "./local-worker-runtime.js";
import type { LocalWorkerOptions } from "./local-worker-runtime.js";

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
  const telemetry = Option.isSome(yield* Effect.serviceOption(LocalTelemetry));
  const raster = withQueueTiming(yield* Semaphore.make(1), telemetry, "local.queue.raster");
  return {
    PdfReadPage: pdf.readPage,
    PdfMerge: pdf.merge,
    PdfRedact: pdf.redact,
    PdfSanitize: pdf.sanitize,
    PdfDecrypt: pdf.decrypt,
    PdfOptimizeToTarget: pdf.optimizeToTarget,
    PdfCompose: ({ document, options }) =>
      compose(document, options).pipe(
        Effect.mapError(
          ({ code }) => new LocalError({ code: "pdfComposeFailed", composeCode: code }),
        ),
        Effect.flatMap(documents.open),
      ),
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
    documentImageCachesLayer,
    ToolMethod.literals,
    composeBrowserLayer,
  );
