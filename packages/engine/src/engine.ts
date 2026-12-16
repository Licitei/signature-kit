import { Context, Effect, Layer, Schema } from "effect";
import { Digest, SecureRandom, Signature } from "effect/crypto";
import { A1Hash } from "./a1-certificate.js";
import { a1SessionsLayer } from "./a1-sessions.js";
import { documentsLayer } from "./documents.js";
import type { InstanceId } from "./rpc.js";

export { A1Sessions } from "./a1-sessions.js";
export { Documents } from "./documents.js";
export { PdfEngine, pdfEngineLayer } from "./pdf-engine.js";
export type { PdfLayout } from "./engine-internals.js";

const RuntimeOptionsSchema = Schema.Struct({
  a1Hash: Schema.optional(A1Hash),
});
export type RuntimeOptions = (typeof RuntimeOptionsSchema)["Type"];

export class LocalRuntime extends Context.Service<
  LocalRuntime,
  { readonly instanceId: InstanceId }
>()("@signature-kit/engine/LocalRuntime") {}

export const localRuntimeLayer = (options: RuntimeOptions = {}) =>
  Layer.unwrap(
    Effect.gen(function* () {
      const { a1Hash } = yield* Schema.decodeUnknownEffect(RuntimeOptionsSchema)(options).pipe(
        Effect.orDie,
      );
      const instanceId = yield* SecureRandom.SecureRandom.use((random) => random.uuidV4());
      return Layer.mergeAll(
        Layer.succeed(LocalRuntime, { instanceId }),
        documentsLayer(instanceId),
        a1SessionsLayer(a1Hash ?? "sha256"),
      );
    }),
  );

export const webCryptoLayer = Layer.mergeAll(
  Digest.layerWebCrypto,
  SecureRandom.layerWebCrypto,
  Signature.layerWebCrypto.pipe(Layer.provide(SecureRandom.layerWebCrypto)),
);
