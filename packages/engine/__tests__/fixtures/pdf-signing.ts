import * as NodeServices from "@effect/platform-node/NodeServices";
import { pdfCoreFileLayer } from "@signature-kit/engine/wasm/file";
import { localRuntimeLayer, pdfEngineLayer, webCryptoLayer } from "@signature-kit/engine/engine";
import {
  evidenceFetcherHttpLayer,
  networkPolicyLayer,
} from "@signature-kit/engine/evidence-fetcher";
import { pdfSignaturesLayer } from "@signature-kit/engine/pdf-signatures";
import { pdfVerificationLayer } from "@signature-kit/engine/pdf-verification";
import { Effect, Layer } from "effect";
import { FetchHttpClient } from "effect/http";
import { readFile } from "node:fs/promises";
import { codecsTestLayer } from "./codecs.js";

export const signingLayer = Layer.merge(pdfSignaturesLayer, pdfVerificationLayer).pipe(
  Layer.provideMerge(
    evidenceFetcherHttpLayer.pipe(
      Layer.provide([FetchHttpClient.layer, networkPolicyLayer({ allowPrivateHosts: true })]),
    ),
  ),
  Layer.provideMerge(pdfEngineLayer),
  Layer.provideMerge(
    localRuntimeLayer().pipe(Layer.provideMerge(Layer.merge(webCryptoLayer, codecsTestLayer))),
  ),
  Layer.provideMerge(pdfCoreFileLayer.pipe(Layer.provide(NodeServices.layer))),
);
export const sourcePdf = Effect.promise(
  async () =>
    new Uint8Array(
      await readFile(
        new URL("../../../../tooling/testing/fixtures/cosign/sent.pdf", import.meta.url),
      ),
    ),
);
