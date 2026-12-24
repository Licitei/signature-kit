import { Effect, Layer } from "effect";

import type { PdfCoreError } from "./config.js";
import { PdfCore, pooledPdfCore } from "./pdf-core.js";
import { pdfCoreBrowserModule } from "./tools-browser.js";

export { signingPdfCoreBrowserModule } from "./signing-browser.js";
export { pdfCoreBrowserModule, workerModuleLoaderLayer } from "./tools-browser.js";

export const pdfCoreBrowserLayer: Layer.Layer<PdfCore, PdfCoreError> = Layer.effect(
  PdfCore,
  Effect.flatMap(pdfCoreBrowserModule, (module) => pooledPdfCore(Effect.succeed(module))),
);
