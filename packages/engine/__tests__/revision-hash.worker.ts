import { Effect, Layer, Schema } from "effect";
import { pdfCoreBrowserLayer } from "@signature-kit/engine/wasm/browser";
import { composeBrowserLayer } from "@signature-kit/engine/wasm/compose";
import { codecsBrowserLayer } from "@signature-kit/engine/wasm/signing-browser";
import { measureRevisionHash } from "../bench/revision-hash.js";
import { webCryptoLayer } from "../src/engine.js";

const RequestSchema = Schema.Struct({
  pfx: Schema.Uint8Array,
  root: Schema.Uint8Array,
});

self.onmessage = (event: MessageEvent) => {
  void Effect.runPromise(
    Effect.gen(function* () {
      const { pfx, root } = yield* Schema.decodeUnknownEffect(RequestSchema)(event.data);
      const measurements = yield* measureRevisionHash(pfx, root);
      return {
        ok: true,
        trials: measurements["checkpointed.byteRangeDigest"]?.trials ?? 0,
        json: JSON.stringify(measurements, null, 2),
      };
    }).pipe(
      Effect.provide(
        Layer.mergeAll(pdfCoreBrowserLayer, codecsBrowserLayer, composeBrowserLayer).pipe(
          Layer.provideMerge(webCryptoLayer),
        ),
      ),
    ),
  ).then(
    (payload) => self.postMessage(payload),
    (error) => self.postMessage({ ok: false, error: String(error) }),
  );
};
