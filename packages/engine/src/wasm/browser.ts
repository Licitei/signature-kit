import { Context, Effect, Layer } from "effect";

import { PdfCoreLoader, SigningPdfCore } from "./pdf-signing-core.js";
import type { PdfCoreError } from "./config.js";
import {
  PdfCore,
  PdfCoreModule,
  PdfCoreModuleLoader,
  SigningModuleLoader,
  makeLazyPdfCore,
  makePdfCore,
} from "./pdf-core.js";
import {
  backgroundLoader,
  compileBrowserModule,
  signingPdfCoreBrowserModule,
} from "./signing-browser.js";

const toolsWasm = new URL("./signature-kit.wasm", import.meta.url);

export const pdfCoreBrowserModule = compileBrowserModule(toolsWasm);

export { signingPdfCoreBrowserModule } from "./signing-browser.js";

export const pdfCoreModuleBrowserLayer: Layer.Layer<PdfCoreModule, PdfCoreError> = Layer.effect(
  PdfCoreModule,
  pdfCoreBrowserModule,
);

export const pdfCoreModuleLoaderBrowserLayer: Layer.Layer<PdfCoreModuleLoader> = Layer.effect(
  PdfCoreModuleLoader,
  backgroundLoader(pdfCoreBrowserModule),
);

export const toolsWorkerModuleLoaderLayer: Layer.Layer<PdfCoreModuleLoader | SigningModuleLoader> =
  Layer.effectContext(
    Effect.gen(function* () {
      const tools = yield* backgroundLoader(pdfCoreBrowserModule);
      const signing = yield* backgroundLoader(signingPdfCoreBrowserModule);
      return Context.make(PdfCoreModuleLoader, tools).pipe(
        Context.add(SigningModuleLoader, signing),
      );
    }),
  );

export const workerModuleLoaderLayer = (
  signingHelpers: boolean,
): Layer.Layer<PdfCoreLoader | SigningPdfCore | SigningModuleLoader> =>
  Layer.effectContext(
    Effect.gen(function* () {
      const tools = yield* backgroundLoader(pdfCoreBrowserModule);
      const signing = signingHelpers ? yield* Effect.cached(signingPdfCoreBrowserModule) : tools;
      const core = yield* makeLazyPdfCore(tools);
      yield* core.pipe(Effect.ignore, Effect.forkScoped);
      return Context.make(PdfCoreLoader, core).pipe(
        Context.add(SigningPdfCore, core),
        Context.add(SigningModuleLoader, signing),
      );
    }),
  );

export const pdfCoreBrowserLayer: Layer.Layer<PdfCore, PdfCoreError> = Layer.effect(
  PdfCore,
  Effect.flatMap(pdfCoreBrowserModule, makePdfCore),
);
