import { Context, Effect } from "effect";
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

export class PdfCoreLoader extends Context.Service<
  PdfCoreLoader,
  Effect.Effect<PdfCoreService, PdfCoreError>
>()("@signature-kit/engine/PdfCoreLoader") {}

export const makeSigningPdfCore = (
  module: WebAssembly.Module,
  zipCreate: SigningPdfCoreService["zipCreate"],
): Effect.Effect<SigningPdfCoreService, PdfCoreError> =>
  makeSigningBindings(module, PdfSigningExportsSchema).pipe(
    Effect.map(({ service }) => ({ ...service, zipCreate })),
  );
