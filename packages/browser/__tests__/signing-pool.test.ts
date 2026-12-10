import { it } from "@effect/vitest";
import { Effect, Layer } from "effect";
import { expect } from "vitest";
import { localRuntimeLayer, webCryptoLayer } from "@signature-kit/engine/engine";
import { SignaturePool } from "@signature-kit/engine/signature-compute";
import { codecsLayer } from "@signature-kit/engine/wasm/codecs";
import {
  PdfCoreError,
  PdfCoreErrorCodeValue,
  PdfCoreOperationValue,
} from "@signature-kit/engine/wasm/config";
import { SigningModuleLoader, SigningPdfCore } from "@signature-kit/engine/wasm/pdf-signing-core";
import { signingPoolLayer } from "../src/signing-pool.js";

const moduleFailure = new PdfCoreError({
  code: PdfCoreErrorCodeValue.wasmLoadFailed,
  operation: PdfCoreOperationValue.load,
  reason: "Module unavailable",
});

it.effect("stays lazy on build and preserves typed PdfCoreError when module loading fails", () =>
  Effect.gen(function* () {
    let created = 0;
    let loads = 0;
    const loadModule = Effect.suspend(() => {
      loads += 1;
      return Effect.fail(moduleFailure);
    });
    const poolLayer = signingPoolLayer(2, () => {
      created += 1;
      return new Worker("data:text/javascript,");
    }).pipe(
      Layer.provide(localRuntimeLayer()),
      Layer.provide(Layer.succeed(SigningModuleLoader, loadModule)),
      Layer.provide(Layer.succeed(SigningPdfCore, Effect.fail(moduleFailure))),
      Layer.provide(codecsLayer(Effect.fail(moduleFailure))),
      Layer.provide(webCryptoLayer),
    );
    yield* Effect.gen(function* () {
      const pool = yield* SignaturePool;
      expect(created).toBe(0);
      expect(loads).toBe(0);
      expect(yield* Effect.flip(pool.available)).toMatchObject({
        code: "pdfReadFailed",
        pdfCode: PdfCoreErrorCodeValue.wasmLoadFailed,
      });
      expect(yield* Effect.flip(pool.prewarm)).toMatchObject({
        code: "pdfReadFailed",
        pdfCode: PdfCoreErrorCodeValue.wasmLoadFailed,
      });
      expect(created).toBe(0);
    }).pipe(Effect.provide(poolLayer));
  }),
);
