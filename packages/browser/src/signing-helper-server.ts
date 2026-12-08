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
import { codecsLayer } from "@signature-kit/engine/wasm/codecs";

const HelperBootstrapSchema = Schema.Struct({
  signing: Schema.instanceOf(WebAssembly.Module),
  codecs: Schema.instanceOf(WebAssembly.Module),
});

export const signingHelperWorker = (bootstrap: unknown) =>
  Schema.decodeUnknownEffect(HelperBootstrapSchema)(bootstrap).pipe(
    Effect.orDie,
    Effect.flatMap(
      Effect.fn(function* ({ signing: module, codecs }) {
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
                Layer.provide(codecsLayer(Effect.succeed(codecs))),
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
