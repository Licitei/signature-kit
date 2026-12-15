import * as NodeServices from "@effect/platform-node/NodeServices";
import { composeFileLayer } from "@signature-kit/engine/wasm/compose";
import { pdfCoreFileLayer } from "@signature-kit/engine/wasm/file";
import { fontLibraryFileLayer } from "@signature-kit/engine/wasm/fonts";
import { pdfCoreBackendLayer } from "@signature-kit/engine/wasm/pdf-signing-core";
import { Layer } from "effect";
import { Digest } from "effect/crypto";

export const pdfBackendTestLayer = pdfCoreBackendLayer.pipe(
  Layer.provideMerge(pdfCoreFileLayer.pipe(Layer.provide(NodeServices.layer))),
);

export const composeTestLayer = composeFileLayer.pipe(
  Layer.provide([NodeServices.layer, Digest.layerWebCrypto]),
);

export const signingBackendTestLayer = Layer.merge(pdfBackendTestLayer, composeTestLayer);

export const fontLibraryTestLayer = fontLibraryFileLayer.pipe(Layer.provide(NodeServices.layer));

export const stampingBackendTestLayer = Layer.merge(signingBackendTestLayer, fontLibraryTestLayer);
