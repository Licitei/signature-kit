import * as NodeServices from "@effect/platform-node/NodeServices";
import { codecsFileLayer } from "@signature-kit/engine/wasm/codecs";
import { Layer } from "effect";

export const codecsTestLayer = codecsFileLayer.pipe(Layer.provide(NodeServices.layer));
