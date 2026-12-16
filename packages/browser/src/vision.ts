import { Effect, Layer, Option, Schema } from "effect";
import type { Digest } from "effect/crypto";
import { VisionDetector, VisionError } from "@signature-kit/engine/vision";
import {
  cpuVisionDetector,
  invalidVisionSchema,
  parseSkvmModel,
  VisionCodeValue,
  VisionDetectorOptionsSchema,
  VisionOperationValue,
  wasmVisionDetector,
} from "@signature-kit/engine/vision-cpu";
import type {
  VisionBackendSelection,
  VisionDetectorOptions,
} from "@signature-kit/engine/vision-cpu";
import { WebGpu } from "./vision-webgpu.js";
import { gpuDetector } from "./vision-webgpu-detector.js";

const cpuBackend = (
  skvmBytes: Uint8Array,
  options: VisionDetectorOptions,
  wasmModule: WebAssembly.Module | undefined,
) =>
  wasmModule === undefined
    ? Effect.map(parseSkvmModel(skvmBytes), (model) => cpuVisionDetector(model, options))
    : wasmVisionDetector(wasmModule, skvmBytes, options);

const gpuUnavailable = () =>
  new VisionError({
    code: VisionCodeValue.backendUnavailable,
    operation: VisionOperationValue.loadModel,
    reason: "WebGPU backend was requested but no WebGpu service is provided.",
  });

export const visionDetectorCpuLayer = (
  skvmBytes: Uint8Array,
  options: VisionDetectorOptions = {},
  wasmModule?: WebAssembly.Module,
): Layer.Layer<VisionDetector, VisionError, Digest.Digest> =>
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
      return yield* cpuBackend(skvmBytes, decoded, wasmModule);
    }),
  );

export const visionDetectorWebGpuLayer = (
  skvmBytes: Uint8Array,
  options: VisionDetectorOptions = {},
): Layer.Layer<VisionDetector, VisionError, Digest.Digest | WebGpu> =>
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
      const provider = yield* WebGpu;
      const model = yield* parseSkvmModel(skvmBytes);
      return yield* gpuDetector(provider, model, decoded, Option.none());
    }),
  );

export const visionDetectorBrowserLayer = (
  skvmBytes: Uint8Array,
  options: VisionDetectorOptions = {},
  wasmModule?: WebAssembly.Module,
): Layer.Layer<VisionDetector, VisionError, Digest.Digest> =>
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
      const backend: VisionBackendSelection = decoded.backend ?? "auto";
      const provider = yield* Effect.serviceOption(WebGpu);
      if (backend === "webgpu") {
        if (Option.isNone(provider)) return yield* gpuUnavailable();
        const model = yield* parseSkvmModel(skvmBytes);
        return yield* gpuDetector(provider.value, model, decoded, Option.none());
      }
      if (backend === "wasm-cpu" || wasmModule !== undefined || Option.isNone(provider)) {
        return yield* cpuBackend(skvmBytes, decoded, wasmModule);
      }
      const model = yield* parseSkvmModel(skvmBytes);
      const cpu = cpuVisionDetector(model, decoded);
      const gpu = yield* Effect.option(
        gpuDetector(provider.value, model, decoded, Option.some(cpu)),
      );
      return Option.getOrElse(gpu, () => cpu);
    }),
  );

export { WebGpu } from "./vision-webgpu.js";
