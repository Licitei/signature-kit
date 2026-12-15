import { Context, Effect, Layer } from "effect";
import type { MutableRef } from "effect";
import { PdfSigningExportsSchema } from "./abi.js";
import type { PdfCoreError } from "./config.js";
import { makeSigningBindings } from "./pdf-bindings.js";
import type { SigningPdfCoreService } from "./pdf-bindings.js";
import type { PdfCoreService } from "./pdf-core.js";

export class PdfCore extends Context.Service<PdfCore, PdfCoreService>()(
  "@signature-kit/engine/PdfCore",
) {}

export class SigningModuleLoader extends Context.Service<
  SigningModuleLoader,
  Effect.Effect<WebAssembly.Module, PdfCoreError>
>()("@signature-kit/engine/SigningModuleLoader") {}

export class SigningPdfCore extends Context.Service<
  SigningPdfCore,
  Effect.Effect<SigningPdfCoreService, PdfCoreError>
>()("@signature-kit/engine/SigningPdfCore") {}

export type PdfToolsService =
  | { readonly _tag: "Available"; readonly load: Effect.Effect<PdfCoreService, PdfCoreError> }
  | { readonly _tag: "Unavailable" };

export class PdfTools extends Context.Service<PdfTools, PdfToolsService>()(
  "@signature-kit/engine/PdfTools",
) {}

export const pdfToolsUnavailableLayer: Layer.Layer<PdfTools> = Layer.succeed(PdfTools, {
  _tag: "Unavailable",
});

export const pdfCoreBackendLayer: Layer.Layer<SigningPdfCore | PdfTools, never, PdfCore> =
  Layer.effectContext(
    PdfCore.useSync((core) =>
      Context.make(SigningPdfCore, Effect.succeed(core)).pipe(
        Context.add(PdfTools, { _tag: "Available", load: Effect.succeed(core) }),
      ),
    ),
  );

export const makeSigningPdfCore = (
  module: WebAssembly.Module,
  zipCreate: SigningPdfCoreService["zipCreate"],
  trapped?: MutableRef.MutableRef<boolean>,
): Effect.Effect<SigningPdfCoreService, PdfCoreError> =>
  makeSigningBindings(module, PdfSigningExportsSchema, trapped).pipe(
    Effect.map(({ service }) => ({ ...service, zipCreate })),
  );
