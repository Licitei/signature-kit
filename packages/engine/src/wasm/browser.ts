import { Context, Effect, Layer } from "effect";

import { PdfTools, SigningPdfCore } from "./pdf-signing-core.js";
import type { PdfCoreError } from "./config.js";
import { PdfCore, SigningModuleLoader, makeLazyPdfCore, pooledPdfCore } from "./pdf-core.js";
import { backgroundLoader, compileBrowserModule } from "./signing-browser.js";

const toolsWasm = new URL("./signature-kit.wasm", import.meta.url);

export const pdfCoreBrowserModule = compileBrowserModule(toolsWasm);

export { signingPdfCoreBrowserModule } from "./signing-browser.js";

export const workerModuleLoaderLayer: Layer.Layer<PdfTools | SigningPdfCore | SigningModuleLoader> =
  Layer.effectContext(
    Effect.gen(function* () {
      const tools = yield* backgroundLoader(pdfCoreBrowserModule);
      const core = yield* makeLazyPdfCore(tools);
      yield* core.pipe(Effect.ignore, Effect.forkScoped);
      return Context.make(PdfTools, { _tag: "Available", load: core }).pipe(
        Context.add(SigningPdfCore, core),
        Context.add(SigningModuleLoader, tools),
      );
    }),
  );

export const pdfCoreBrowserLayer: Layer.Layer<PdfCore, PdfCoreError> = Layer.effect(
  PdfCore,
  Effect.flatMap(pdfCoreBrowserModule, (module) => pooledPdfCore(Effect.succeed(module))),
);
