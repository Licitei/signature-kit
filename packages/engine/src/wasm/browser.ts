import { Context, Effect, Layer } from "effect";

import type { PdfCoreError } from "./config.js";
import {
  PdfCore,
  PdfCoreModule,
  PdfCoreModuleLoader,
  SigningModuleLoader,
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
): Layer.Layer<PdfCoreModuleLoader | SigningModuleLoader> =>
  Layer.effectContext(
    Effect.gen(function* () {
      const tools = yield* backgroundLoader(pdfCoreBrowserModule);
      const signing = signingHelpers ? yield* backgroundLoader(signingPdfCoreBrowserModule) : tools;
      return Context.make(PdfCoreModuleLoader, tools).pipe(
        Context.add(SigningModuleLoader, signing),
      );
    }),
  );

export const pdfCoreBrowserLayer: Layer.Layer<PdfCore, PdfCoreError> = Layer.effect(
  PdfCore,
  Effect.flatMap(pdfCoreBrowserModule, makePdfCore),
);
