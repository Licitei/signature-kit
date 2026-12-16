import { Effect, MutableRef, Option, Schema, Semaphore } from "effect";
import { OcrPageInputSchema, VisionDetector, VisionError } from "@signature-kit/engine/vision";
import type { OcrPageInput, VisionPageResult } from "@signature-kit/engine/vision";
import {
  decodeGridCandidates,
  decodeSkvmOrientation,
  defaultScoreThreshold,
  invalidVisionSchema,
  resizeRgbaToChw,
  VisionCodeValue,
  VisionOperationValue,
} from "@signature-kit/engine/vision-cpu";
import type { ParsedSkvmModel, VisionDetectorOptions } from "@signature-kit/engine/vision-cpu";
import { GPU_MAP_MODE_READ, packHeadDecodeUniforms } from "./vision-wgsl.js";
import type { WebGpuProvider } from "./vision-wgsl.js";
import { acquireWebGpuBundle } from "./vision-webgpu-pipeline.js";
import type { WebGpuPipelineBundle } from "./vision-webgpu-pipeline.js";

const runWebGpuInference = (
  bundle: WebGpuPipelineBundle,
  model: ParsedSkvmModel,
  rawInput: OcrPageInput,
  options: VisionDetectorOptions,
): Effect.Effect<VisionPageResult, VisionError> =>
  Effect.gen(function* () {
    const input = yield* Schema.decodeUnknownEffect(OcrPageInputSchema)(rawInput).pipe(
      Effect.mapError(
        invalidVisionSchema(
          VisionCodeValue.invalidInput,
          VisionOperationValue.detectPage,
          "OcrPageInput",
        ),
      ),
    );
    const chw = yield* resizeRgbaToChw(
      input.rgba,
      input.width,
      input.height,
      model.header.inputWidth,
      model.header.inputHeight,
    );

    const scoreThreshold = options.scoreThreshold ?? defaultScoreThreshold;
    const { device } = bundle;

    device.queue.writeBuffer(bundle.inputBuffer, 0, chw);
    if (scoreThreshold !== bundle.lastScoreThreshold) {
      device.queue.writeBuffer(
        bundle.headDecodeUniformBuf,
        0,
        packHeadDecodeUniforms(
          bundle.decodedGridH,
          bundle.decodedGridW,
          model.header.numClasses,
          scoreThreshold,
        ),
      );
      bundle.lastScoreThreshold = scoreThreshold;
    }

    const encoder = device.createCommandEncoder();
    for (const step of bundle.dispatches) {
      const pass = encoder.beginComputePass();
      pass.setPipeline(step.pipeline);
      pass.setBindGroup(0, step.bindGroup);
      pass.dispatchWorkgroups(step.gx, step.gy, step.gz);
      pass.end();
    }
    encoder.copyBufferToBuffer(
      bundle.decodedGpuBuf,
      0,
      bundle.decodedStaging,
      0,
      bundle.decodedGpuBuf.size,
    );
    encoder.copyBufferToBuffer(
      bundle.orientGpuBuf,
      0,
      bundle.orientStaging,
      0,
      bundle.orientGpuBuf.size,
    );
    device.queue.submit([encoder.finish()]);

    const [decodedCopy, orientCopy] = yield* Effect.tryPromise({
      try: async () => {
        await device.queue.onSubmittedWorkDone();
        await bundle.decodedStaging.mapAsync(GPU_MAP_MODE_READ);
        await bundle.orientStaging.mapAsync(GPU_MAP_MODE_READ);
        return [
          new Float32Array(bundle.decodedStaging.getMappedRange().slice(0)),
          new Float32Array(bundle.orientStaging.getMappedRange().slice(0)),
        ] satisfies [Float32Array, Float32Array];
      },
      catch: () =>
        new VisionError({
          code: VisionCodeValue.inferenceFailed,
          operation: VisionOperationValue.detectPage,
          reason: "WebGPU compute readback failed.",
        }),
    }).pipe(
      Effect.ensuring(Effect.sync(() => bundle.decodedStaging.unmap())),
      Effect.ensuring(Effect.sync(() => bundle.orientStaging.unmap())),
      Effect.uninterruptible,
    );

    const detections = decodeGridCandidates(
      decodedCopy,
      model.header.numClasses,
      bundle.decodedGridH,
      bundle.decodedGridW,
      input.pageIndex,
      options,
    );
    const { orientation, orientationConfidence } = yield* decodeSkvmOrientation(orientCopy);

    return {
      pageIndex: input.pageIndex,
      detections,
      orientation,
      orientationConfidence,
      backend: "webgpu",
    };
  });

export const gpuDetector = (
  provider: WebGpuProvider,
  model: ParsedSkvmModel,
  options: VisionDetectorOptions,
  fallback: Option.Option<VisionDetector["Service"]>,
) =>
  Effect.gen(function* () {
    const bundle = yield* acquireWebGpuBundle(provider, model, options);
    const lost = MutableRef.make(false);
    const deviceLost = bundle.device.lost;
    if (deviceLost !== undefined) {
      yield* Effect.forkScoped(
        Effect.promise(() => deviceLost).pipe(
          Effect.andThen(Effect.sync(() => MutableRef.set(lost, true))),
        ),
      );
    }
    const staging = yield* Semaphore.make(1);
    const whenLost = (input: OcrPageInput): Effect.Effect<VisionPageResult, VisionError> => {
      MutableRef.set(lost, true);
      return Option.match(fallback, {
        onNone: () =>
          Effect.fail(
            new VisionError({
              code: VisionCodeValue.backendUnavailable,
              operation: VisionOperationValue.detectPage,
              reason: "The WebGPU device was lost.",
            }),
          ),
        onSome: (cpu) => cpu.detectPage(input),
      });
    };
    const lostAlready =
      deviceLost === undefined
        ? Effect.succeed(false)
        : Effect.promise(() => {
            const pending = {};
            return Promise.race([deviceLost, Promise.resolve(pending)]).then(
              (settled) => settled !== pending,
              () => false,
            );
          });
    const detectPage = (input: OcrPageInput): Effect.Effect<VisionPageResult, VisionError> =>
      staging.withPermit(
        Effect.suspend(() =>
          MutableRef.get(lost)
            ? whenLost(input)
            : runWebGpuInference(bundle, model, input, options).pipe(
                Effect.catch((error) =>
                  Effect.flatMap(lostAlready, (isLost) =>
                    isLost ? whenLost(input) : Effect.fail(error),
                  ),
                ),
              ),
        ),
      );
    return VisionDetector.of({ detectPage });
  });
