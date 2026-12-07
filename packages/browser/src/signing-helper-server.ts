import * as BrowserWorkerRunner from "@effect/platform-browser/BrowserWorkerRunner";
import { Effect, Layer, References, Schema } from "effect";
import * as RpcServer from "effect/rpc/RpcServer";
import { localRuntimeLayer, pdfEngineLayer, webCryptoLayer } from "@signature-kit/engine/engine";
import { pdfSignaturesLayer } from "@signature-kit/engine/pdf-signatures";
import {
  SigningHelperRpcs,
  signingHelperHandlersLayer,
} from "@signature-kit/engine/signing-helper";
import { composeFromModuleLayer } from "@signature-kit/engine/wasm/compose";
import { makeSigningPdfCore, SigningPdfCore } from "@signature-kit/engine/wasm/pdf-signing-core";

const WasmModuleSchema = Schema.instanceOf(WebAssembly.Module);

export const signingHelperWorker = (bootstrap: unknown) =>
  Schema.decodeUnknownEffect(WasmModuleSchema)(bootstrap).pipe(
    Effect.orDie,
    Effect.flatMap(
      Effect.fn(function* (module) {
        const core = Effect.succeed(yield* makeSigningPdfCore(module));
        return yield* Layer.launch(
          RpcServer.layer(SigningHelperRpcs, { disableTracing: true }).pipe(
            Layer.provide(
              signingHelperHandlersLayer.pipe(
                Layer.provide(pdfSignaturesLayer),
                Layer.provide(composeFromModuleLayer(Effect.succeed(module))),
                Layer.provide(pdfEngineLayer),
                Layer.provide(localRuntimeLayer()),
                Layer.provide(Layer.succeed(SigningPdfCore, core)),
                Layer.provide(webCryptoLayer),
              ),
            ),
            Layer.provide(
              RpcServer.layerProtocolWorkerRunner.pipe(Layer.provide(BrowserWorkerRunner.layer)),
            ),
            Layer.provide(Layer.succeed(References.TracerEnabled, false)),
          ),
        );
      }),
    ),
  );
