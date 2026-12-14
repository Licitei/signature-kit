import { Context, Duration, Effect, Exit, Layer } from "effect";

import { PdfCoreLoader, SigningPdfCore } from "./pdf-signing-core.js";
import type { PdfCoreError } from "./config.js";
import { PdfCore, SigningModuleLoader, makeLazyPdfCore, makePdfCore } from "./pdf-core.js";
import {
  backgroundLoader,
  compileBrowserModule,
  signingPdfCoreBrowserModule,
} from "./signing-browser.js";

const toolsWasm = new URL("./signature-kit.wasm", import.meta.url);

export const pdfCoreBrowserModule = compileBrowserModule(toolsWasm);

export { signingPdfCoreBrowserModule } from "./signing-browser.js";

export const workerModuleLoaderLayer = (
  signingHelpers: boolean,
): Layer.Layer<PdfCoreLoader | SigningPdfCore | SigningModuleLoader> =>
  Layer.effectContext(
    Effect.gen(function* () {
      const tools = yield* backgroundLoader(pdfCoreBrowserModule);
      const signing = signingHelpers
        ? yield* Effect.cachedWithTTL(
            signingPdfCoreBrowserModule.pipe(Effect.catchTag("PdfCoreError", () => tools)),
            (exit) => (Exit.isSuccess(exit) ? Duration.infinity : Duration.zero),
          )
        : tools;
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
