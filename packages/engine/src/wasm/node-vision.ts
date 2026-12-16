import * as NodeFileSystem from "@effect/platform-node/NodeFileSystem";
import * as NodePath from "@effect/platform-node/NodePath";
import { Effect, FileSystem, Layer, Path, Schema } from "effect";
import { Digest } from "effect/crypto";

import { VisionDetector, VisionError } from "../vision.js";
import {
  cpuVisionDetector,
  invalidVisionSchema,
  parseSkvmModel,
  VisionCodeValue,
  VisionDetectorOptionsSchema,
  VisionOperationValue,
  wasmVisionDetector,
} from "../vision-cpu.js";
import type { VisionDetectorOptions } from "../vision-cpu.js";
import { readWasmModule } from "./instance.js";

export const nodeVisionLayer = (
  skvmBytes: Uint8Array,
  options: VisionDetectorOptions = {},
  wasm?: URL,
): Layer.Layer<VisionDetector, VisionError> =>
  Layer.effect(
    VisionDetector,
    Effect.gen(function* () {
      const decoded = yield* Schema.decodeUnknownEffect(VisionDetectorOptionsSchema)(options).pipe(
        Effect.mapError(
          invalidVisionSchema(
            VisionCodeValue.invalidInput,
            VisionOperationValue.loadModel,
            "VisionDetectorOptions",
          ),
        ),
      );
      if (decoded.backend === "webgpu") {
        return yield* new VisionError({
          code: VisionCodeValue.backendUnavailable,
          operation: VisionOperationValue.loadModel,
          reason: "WebGPU is not available in Node.",
        });
      }
      if (wasm === undefined) {
        return cpuVisionDetector(yield* parseSkvmModel(skvmBytes), decoded);
      }
      const module = yield* readWasmModule(
        yield* FileSystem.FileSystem,
        yield* Path.Path,
        wasm,
        () =>
          new VisionError({
            code: VisionCodeValue.backendUnavailable,
            operation: VisionOperationValue.loadModel,
            reason: "vision.wasm could not be read or compiled.",
          }),
      );
      return yield* wasmVisionDetector(module, skvmBytes, decoded);
    }),
  ).pipe(Layer.provide([NodeFileSystem.layer, NodePath.layer, Digest.layerWebCrypto]));
