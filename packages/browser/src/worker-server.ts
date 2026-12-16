import { Context, Effect, Layer, Schema, ScopedCache } from "effect";
import * as RpcServer from "effect/rpc/RpcServer";
import { fontLibraryBrowserLayer } from "@signature-kit/engine/wasm/fonts";
import { Documents, PdfEngine } from "@signature-kit/engine/engine";
import { pdfVerificationLayer } from "@signature-kit/engine/pdf-verification";
import {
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
  BatchConfigSchema,
  LocalError,
  LocalServerRpcs,
  ToolMethod,
} from "@signature-kit/engine/rpc";
import type { Handle, PdfRenderInput } from "@signature-kit/engine/rpc";
import {
  PageRenderer,
  registeredStampResolverLayer,
  toolsHandlersLayer,
} from "@signature-kit/engine/rpc-tools-handlers";
import { parsersLoaderBrowserLayer } from "@signature-kit/engine/parsers";
import { workerModuleLoaderLayer } from "@signature-kit/engine/wasm/browser";
import { composeBrowserLayer } from "@signature-kit/engine/wasm/compose";
import { fitsBitmap, workerBitmapLimits } from "./bitmap-limits.js";
import { makeDisplayListImageCache, paintDisplayList, prepareDisplayListImages } from "./canvas.js";
import type { DisplayListImageCache } from "./canvas.js";
import { localWorkerRuntime } from "./local-worker-runtime.js";
import { scopedOffscreenCanvas } from "./offscreen-canvas.js";

export const LocalWorkerOptionsSchema = Schema.Struct({
  batchConfig: Schema.optional(BatchConfigSchema),
  validationNetwork: Schema.optional(Schema.Boolean),
});
export type LocalWorkerOptions = (typeof LocalWorkerOptionsSchema)["Type"];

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

const canvasUnavailable = () => new LocalError({ code: "canvasUnavailable" });

const renderPage = Effect.gen(function* () {
  const pdf = yield* PdfEngine;
  const imageCaches = yield* DocumentImageCaches;
  return (input: PdfRenderInput) =>
    Effect.gen(function* () {
      const { list, viewport } = yield* pdf.renderPage(input);
      const { width, height } = viewport;
      if (!fitsBitmap(viewport, workerBitmapLimits)) {
        return yield* new LocalError({ code: "renderTooLarge" });
      }
      const { canvas, context } = yield* scopedOffscreenCanvas(width, height, canvasUnavailable, {
        alpha: false,
      });
      context.fillStyle = "#ffffff";
      context.fillRect(0, 0, width, height);
      const imageCache = yield* imageCaches.forDocument(input.handle);
      const diagnostics = yield* prepareDisplayListImages(list, imageCache).pipe(
        Effect.flatMap((images) => paintDisplayList(context, list, images)),
        Effect.mapError(LocalError.fromPdfCore("pdfRenderFailed")),
      );
      return yield* Effect.try({
        try: () => ({ ...viewport, diagnostics, bitmap: canvas.transferToImageBitmap() }),
        catch: canvasUnavailable,
      });
    }).pipe(Effect.scoped);
});

const pageRendererLayer = Layer.effect(PageRenderer, renderPage).pipe(
  Layer.provide(documentImageCachesLayer),
);

const documentValidation = (options: LocalWorkerOptions) =>
  (options.validationNetwork === true
    ? documentValidationLayer.pipe(
        Layer.provide(
          evidenceFetcherHttpLayer.pipe(
            Layer.provide([FetchHttpClient.layer, defaultNetworkPolicyLayer]),
          ),
        ),
      )
    : offlineDocumentValidationLayer
  ).pipe(Layer.provide(icpBrasilTrustStoreLayer));

export const localWorker = (options: LocalWorkerOptions = {}) =>
  localWorkerRuntime(
    RpcServer.layer(LocalServerRpcs, { spanPrefix: "signatureKit.worker" }).pipe(
      Layer.provide(
        toolsHandlersLayer.pipe(
          Layer.provide([
            pdfVerificationLayer,
            fontLibraryBrowserLayer,
            documentValidation(options),
            pageRendererLayer,
            parsersLoaderBrowserLayer,
          ]),
        ),
      ),
    ),
    options,
    workerModuleLoaderLayer,
    registeredStampResolverLayer.pipe(Layer.provide(fontLibraryBrowserLayer)),
    ToolMethod.literals,
    composeBrowserLayer,
  );
