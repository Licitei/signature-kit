import { signingBackendTestLayer } from "./pdf-backend.js";
import { localRuntimeLayer, pdfEngineLayer, webCryptoLayer } from "@signature-kit/engine/engine";
import {
  evidenceFetcherHttpLayer,
  networkPolicyLayer,
} from "@signature-kit/engine/evidence-fetcher";
import {
  pdfSignaturesLayer,
  pdfTimestampSignaturesLayer,
} from "@signature-kit/engine/pdf-signatures";
import { pdfVerificationLayer } from "@signature-kit/engine/pdf-verification";
import { Effect, Layer } from "effect";
import { FetchHttpClient } from "effect/http";
import { readFile } from "node:fs/promises";
import { codecsTestLayer } from "./codecs.js";

const signingBaseLayer = pdfEngineLayer.pipe(
  Layer.provideMerge(
    localRuntimeLayer().pipe(Layer.provideMerge(Layer.merge(webCryptoLayer, codecsTestLayer))),
  ),
  Layer.provideMerge(signingBackendTestLayer),
);
export const signingLayer = Layer.merge(pdfTimestampSignaturesLayer(), pdfVerificationLayer).pipe(
  Layer.provideMerge(evidenceFetcherHttpLayer.pipe(Layer.provide(FetchHttpClient.layer))),
  Layer.provideMerge(networkPolicyLayer({ allowPrivateHosts: true })),
  Layer.provideMerge(signingBaseLayer),
);
export const offlineSigningLayer = Layer.merge(pdfSignaturesLayer, pdfVerificationLayer).pipe(
  Layer.provideMerge(signingBaseLayer),
);
export const sourcePdf = Effect.promise(
  async () =>
    new Uint8Array(
      await readFile(
        new URL("../../../../tooling/testing/fixtures/cosign/sent.pdf", import.meta.url),
      ),
    ),
);
