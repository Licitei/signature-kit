import { Context, Effect, Layer, Match, MutableRef, Option, Schema, Semaphore } from "effect";
import type { Digest } from "effect/crypto";

import { OcrPageInputSchema, VisionDetector, VisionError } from "@signature-kit/engine/vision";
import type { OcrPageInput, VisionPageResult } from "@signature-kit/engine/vision";
import {
  convOutDim,
  cpuVisionDetector,
  decodeGridCandidates,
  decodeSkvmOrientation,
  defaultScoreThreshold,
  invalidVisionSchema,
  parseSkvmModel,
  resizeRgbaToChw,
  skvmSlotCount,
  SkvmSlot,
  VisionCodeValue,
  VisionDetectorOptionsSchema,
  VisionOperationValue,
  wasmVisionDetector,
} from "@signature-kit/engine/vision-cpu";
import type {
  ParsedSkvmLayer,
  ParsedSkvmModel,
  VisionBackendSelection,
  VisionDetectorOptions,
} from "@signature-kit/engine/vision-cpu";

import {
  ceilDivWorkgroup,
  dwconv3x3Wgsl,
  gapLinearWgsl,
  GPU_BUFFER_USAGE_COPY_DST,
  GPU_BUFFER_USAGE_COPY_SRC,
  GPU_BUFFER_USAGE_MAP_READ,
  GPU_BUFFER_USAGE_STORAGE,
  GPU_BUFFER_USAGE_UNIFORM,
  GPU_MAP_MODE_READ,
  headDecodeWgsl,
  packDwConvUniforms,
  packGapLinearUniforms,
  packHeadDecodeUniforms,
  packInt8WeightsToU32,
  packPwConvUniforms,
  pwconv1x1Dot4I8Wgsl,
  pwconv1x1Wgsl,
  WGSL_FEATURE_PACKED_4X8_INTEGER_DOT_PRODUCT,
} from "./vision-wgsl.js";
import type {
  WebGpuAdapter,
  WebGpuBindGroup,
  WebGpuBuffer,
  WebGpuComputePipeline,
  WebGpuDevice,
  WebGpuProvider,
} from "./vision-wgsl.js";
type CompiledGpuDispatch = {
  readonly pipeline: WebGpuComputePipeline;
  readonly bindGroup: WebGpuBindGroup;
  readonly gx: number;
  readonly gy: number;
  readonly gz: number;
};

type GpuHeadDecodePlan = {
  readonly decodedGpuBuf: WebGpuBuffer;
  readonly headDecodeUniformBuf: WebGpuBuffer;
  readonly decodedGridH: number;
  readonly decodedGridW: number;
};

type GpuPlannerState = {
  readonly pongBuffer: WebGpuBuffer;
  readonly head: GpuHeadDecodePlan | undefined;
};

type WebGpuPipelineBundle = {
  readonly device: WebGpuDevice;
  readonly usesDot4I8: boolean;
  readonly inputBuffer: WebGpuBuffer;
  readonly decodedGpuBuf: WebGpuBuffer;
  readonly orientGpuBuf: WebGpuBuffer;
  readonly decodedStaging: WebGpuBuffer;
  readonly orientStaging: WebGpuBuffer;
  readonly headDecodeUniformBuf: WebGpuBuffer;
  readonly decodedGridH: number;
  readonly decodedGridW: number;
  readonly dispatches: ReadonlyArray<CompiledGpuDispatch>;
  readonly ownedBuffers: ReadonlyArray<WebGpuBuffer>;
  lastScoreThreshold: number;
};

const isWebGpuProvider = (value: unknown): value is WebGpuProvider =>
  typeof value === "object" &&
  value !== null &&
  "requestAdapter" in value &&
  typeof value.requestAdapter === "function";

const noAdapter: WebGpuProvider = { requestAdapter: () => Promise.resolve(null) };

const navigatorGpu = (): WebGpuProvider => {
  const nav: unknown = typeof navigator === "object" ? navigator : undefined;
  const candidate: unknown =
    typeof nav === "object" && nav !== null && "gpu" in nav ? nav.gpu : undefined;
  return isWebGpuProvider(candidate) ? candidate : noAdapter;
};

export class WebGpu extends Context.Service<WebGpu, WebGpuProvider>()(
  "@signature-kit/browser/WebGpu",
) {
  static readonly layer = (provider: WebGpuProvider): Layer.Layer<WebGpu> =>
    Layer.succeed(WebGpu, provider);
  static readonly layerNavigator: Layer.Layer<WebGpu> = Layer.sync(WebGpu, navigatorGpu);
}

const alignedBufferSize = (byteLen: number): number => Math.max(4, Math.ceil(byteLen / 4) * 4);

const uploadStorageBuffer = (device: WebGpuDevice, data: BufferSource): WebGpuBuffer => {
  const byteLen = ArrayBuffer.isView(data) ? data.byteLength : data.byteLength;
  const buffer = device.createBuffer({
    size: alignedBufferSize(byteLen),
    usage: GPU_BUFFER_USAGE_STORAGE | GPU_BUFFER_USAGE_COPY_DST,
  });
  device.queue.writeBuffer(buffer, 0, data);
  return buffer;
};

const unpackInt8ToFloat32 = (weights: Int8Array): Float32Array<ArrayBuffer> =>
  new Float32Array(weights);

const copyFloat32ArrayBuffer = (src: Float32Array): Float32Array<ArrayBuffer> => {
  const out = new Float32Array(new ArrayBuffer(src.length * 4));
  out.set(src);
  return out;
};

const supportsPackedDot4I8 = (provider: WebGpuProvider, adapter: WebGpuAdapter): boolean =>
  (provider.wgslLanguageFeatures?.has(WGSL_FEATURE_PACKED_4X8_INTEGER_DOT_PRODUCT) ?? false) ||
  (adapter.features?.has(WGSL_FEATURE_PACKED_4X8_INTEGER_DOT_PRODUCT) ?? false);

type PlannedGpuSlot = {
  readonly channels: number;
  readonly height: number;
  readonly width: number;
  readonly buffer: WebGpuBuffer;
};

const acquireWebGpuBundle = (
  provider: WebGpuProvider,
  model: ParsedSkvmModel,
  options: VisionDetectorOptions,
) =>
  Effect.acquireRelease(
    Effect.gen(function* () {
      const adapter: WebGpuAdapter | null = yield* Effect.tryPromise({
        try: () => provider.requestAdapter(),
        catch: () =>
          new VisionError({
            code: VisionCodeValue.backendUnavailable,
            operation: VisionOperationValue.loadModel,
            reason: "WebGPU adapter request failed.",
          }),
      });
      if (adapter === null) {
        return yield* new VisionError({
          code: VisionCodeValue.backendUnavailable,
          operation: VisionOperationValue.loadModel,
          reason: "No WebGPU adapter is available on this device.",
        });
      }
      const device = yield* Effect.tryPromise({
        try: () => adapter.requestDevice(),
        catch: () =>
          new VisionError({
            code: VisionCodeValue.backendUnavailable,
            operation: VisionOperationValue.loadModel,
            reason: "WebGPU device creation failed.",
          }),
      });
      if (device === null) {
        return yield* new VisionError({
          code: VisionCodeValue.backendUnavailable,
          operation: VisionOperationValue.loadModel,
          reason: "WebGPU adapter did not return a device.",
        });
      }

      const usesDot4I8 = supportsPackedDot4I8(provider, adapter);
      const initialScoreThreshold = options.scoreThreshold ?? defaultScoreThreshold;
      const ownedBuffers: Array<WebGpuBuffer> = [];

      const setup = yield* Effect.try({
        try: () => {
          const track = (buffer: WebGpuBuffer): WebGpuBuffer => {
            ownedBuffers.push(buffer);
            return buffer;
          };

          const makeStorage = (floatCount: number): WebGpuBuffer =>
            track(
              device.createBuffer({
                size: alignedBufferSize(floatCount * 4),
                usage:
                  GPU_BUFFER_USAGE_STORAGE | GPU_BUFFER_USAGE_COPY_SRC | GPU_BUFFER_USAGE_COPY_DST,
              }),
            );

          const makeUniform = (values: Uint32Array<ArrayBuffer>): WebGpuBuffer => {
            const buf = track(
              device.createBuffer({
                size: alignedBufferSize(values.byteLength),
                usage: GPU_BUFFER_USAGE_UNIFORM | GPU_BUFFER_USAGE_COPY_DST,
              }),
            );
            device.queue.writeBuffer(buf, 0, values);
            return buf;
          };

          const dwconv = device.createComputePipeline({
            layout: "auto",
            compute: {
              module: device.createShaderModule({ code: dwconv3x3Wgsl }),
              entryPoint: "main",
            },
          });
          const pwconv = device.createComputePipeline({
            layout: "auto",
            compute: {
              module: device.createShaderModule({
                code: usesDot4I8 ? pwconv1x1Dot4I8Wgsl : pwconv1x1Wgsl,
              }),
              entryPoint: "main",
            },
          });
          const gapLinear = device.createComputePipeline({
            layout: "auto",
            compute: {
              module: device.createShaderModule({ code: gapLinearWgsl }),
              entryPoint: "main",
            },
          });
          const headDecode = device.createComputePipeline({
            layout: "auto",
            compute: {
              module: device.createShaderModule({ code: headDecodeWgsl }),
              entryPoint: "main",
            },
          });

          const numSlots = skvmSlotCount(model.header.version);
          const slotMaxFloats = Array.from({ length: numSlots }, () => 0);
          const simShapes: Array<
            | { readonly channels: number; readonly height: number; readonly width: number }
            | undefined
          > = Array.from({ length: numSlots }, () => undefined);
          simShapes[SkvmSlot.main] = {
            channels: model.header.inputChannels,
            height: model.header.inputHeight,
            width: model.header.inputWidth,
          };
          slotMaxFloats[SkvmSlot.main] =
            model.header.inputChannels * model.header.inputHeight * model.header.inputWidth;

          const pongMaxFloats = model.layers.reduce((pongMax, layer) => {
            if (layer.op === "headDecode") return pongMax;
            const inShape = simShapes[layer.inputSlot];
            if (inShape === undefined) return pongMax;
            const outH =
              layer.op === "gapLinear" || layer.op === "gap"
                ? 1
                : layer.op === "dwconv3x3" && !(layer.kernelH === 3 && layer.padH === 1)
                  ? convOutDim(inShape.height, layer.kernelH, layer.stride, layer.padH)
                  : Math.ceil(inShape.height / layer.stride);
            const outW =
              layer.op === "gapLinear" || layer.op === "gap"
                ? 1
                : layer.op === "dwconv3x3" && !(layer.kernelW === 3 && layer.padW === 1)
                  ? convOutDim(inShape.width, layer.kernelW, layer.strideW, layer.padW)
                  : Math.ceil(inShape.width / layer.strideW);
            const outFloats = layer.outChannels * outH * outW;
            slotMaxFloats[layer.outputSlot] = Math.max(
              slotMaxFloats[layer.outputSlot] ?? 0,
              outFloats,
            );
            simShapes[layer.outputSlot] = {
              channels: layer.outChannels,
              height: outH,
              width: outW,
            };
            return layer.outputSlot === layer.inputSlot
              ? Math.max(pongMax, outFloats, inShape.channels * inShape.height * inShape.width)
              : pongMax;
          }, slotMaxFloats[SkvmSlot.main] ?? 0);

          const slotBuffers: Array<WebGpuBuffer | undefined> = slotMaxFloats.map((floats) =>
            floats > 0 ? makeStorage(floats) : undefined,
          );
          const inputBuffer = slotBuffers[SkvmSlot.main];
          if (inputBuffer === undefined) {
            return undefined;
          }
          const initialPongBuffer = makeStorage(Math.max(1, pongMaxFloats));

          const activeSlots: Array<PlannedGpuSlot | undefined> = Array.from(
            { length: numSlots },
            () => undefined,
          );
          activeSlots[SkvmSlot.main] = {
            channels: model.header.inputChannels,
            height: model.header.inputHeight,
            width: model.header.inputWidth,
            buffer: inputBuffer,
          };

          const dispatches: Array<CompiledGpuDispatch> = [];

          const planLayer = (
            state: GpuPlannerState,
            layer: ParsedSkvmLayer,
          ): GpuPlannerState | undefined => {
            const slotIn = activeSlots[layer.inputSlot];
            if (slotIn === undefined || slotIn.channels !== layer.inChannels) {
              return undefined;
            }

            if (layer.op === "headDecode") {
              const decodedGridH = slotIn.height;
              const decodedGridW = slotIn.width;
              const decodedFloats = model.header.numClasses * decodedGridH * decodedGridW * 5;
              const decodedGpuBuf = makeStorage(decodedFloats);
              const headDecodeUniformBuf = makeUniform(
                packHeadDecodeUniforms(
                  decodedGridH,
                  decodedGridW,
                  model.header.numClasses,
                  initialScoreThreshold,
                ),
              );
              const bindGroup = device.createBindGroup({
                layout: headDecode.getBindGroupLayout(0),
                entries: [
                  { binding: 0, resource: { buffer: headDecodeUniformBuf } },
                  { binding: 1, resource: { buffer: slotIn.buffer } },
                  { binding: 2, resource: { buffer: decodedGpuBuf } },
                ],
              });
              dispatches.push({
                pipeline: headDecode,
                bindGroup,
                gx: ceilDivWorkgroup(decodedGridW, 8),
                gy: ceilDivWorkgroup(decodedGridH, 8),
                gz: model.header.numClasses,
              });
              return {
                ...state,
                head: { decodedGpuBuf, headDecodeUniformBuf, decodedGridH, decodedGridW },
              };
            }

            if (layer.op !== "dwconv3x3" && layer.op !== "pwconv1x1" && layer.op !== "gapLinear") {
              return undefined;
            }

            const weightsBuf = track(
              layer.op === "pwconv1x1" && usesDot4I8
                ? uploadStorageBuffer(
                    device,
                    packInt8WeightsToU32(layer.weights, layer.outChannels, layer.inChannels),
                  )
                : uploadStorageBuffer(device, unpackInt8ToFloat32(layer.weights)),
            );
            const scalesBuf = track(
              uploadStorageBuffer(device, copyFloat32ArrayBuffer(layer.scales)),
            );
            const biasBuf = track(uploadStorageBuffer(device, copyFloat32ArrayBuffer(layer.bias)));

            const outH =
              layer.op === "gapLinear"
                ? 1
                : layer.op === "dwconv3x3" && !(layer.kernelH === 3 && layer.padH === 1)
                  ? convOutDim(slotIn.height, layer.kernelH, layer.stride, layer.padH)
                  : Math.ceil(slotIn.height / layer.stride);
            const outW =
              layer.op === "gapLinear"
                ? 1
                : layer.op === "dwconv3x3" && !(layer.kernelW === 3 && layer.padW === 1)
                  ? convOutDim(slotIn.width, layer.kernelW, layer.strideW, layer.padW)
                  : Math.ceil(slotIn.width / layer.strideW);

            const targetSlotBuf = slotBuffers[layer.outputSlot];
            if (targetSlotBuf === undefined) {
              return undefined;
            }
            const aliases = slotIn.buffer === targetSlotBuf;
            const outBuf = aliases ? state.pongBuffer : targetSlotBuf;

            const { pipeline, uniformValues, gx, gy, gz } = Match.value(layer.op).pipe(
              Match.when("dwconv3x3", () => ({
                pipeline: dwconv,
                uniformValues: packDwConvUniforms(
                  slotIn.height,
                  slotIn.width,
                  outH,
                  outW,
                  layer.outChannels,
                  layer.stride,
                  layer.activationCode,
                  layer.residual,
                  layer.kernelH,
                  layer.kernelW,
                  layer.strideW,
                  layer.padH,
                  layer.padW,
                ),
                gx: ceilDivWorkgroup(outW, 8),
                gy: ceilDivWorkgroup(outH, 8),
                gz: layer.outChannels,
              })),
              Match.when("pwconv1x1", () => ({
                pipeline: pwconv,
                uniformValues: packPwConvUniforms(
                  slotIn.height,
                  slotIn.width,
                  outH,
                  outW,
                  layer.inChannels,
                  layer.outChannels,
                  layer.stride,
                  layer.activationCode,
                  layer.residual,
                ),
                gx: ceilDivWorkgroup(outH * outW, 16),
                gy: ceilDivWorkgroup(layer.outChannels, 16),
                gz: 1,
              })),
              Match.when("gapLinear", () => ({
                pipeline: gapLinear,
                uniformValues: packGapLinearUniforms(
                  slotIn.height,
                  slotIn.width,
                  layer.inChannels,
                  layer.outChannels,
                  layer.activationCode,
                ),
                gx: ceilDivWorkgroup(layer.outChannels, 64),
                gy: 1,
                gz: 1,
              })),
              Match.exhaustive,
            );

            const uniformBuf = makeUniform(uniformValues);
            const bindGroup = device.createBindGroup({
              layout: pipeline.getBindGroupLayout(0),
              entries: [
                { binding: 0, resource: { buffer: uniformBuf } },
                { binding: 1, resource: { buffer: slotIn.buffer } },
                { binding: 2, resource: { buffer: weightsBuf } },
                { binding: 3, resource: { buffer: scalesBuf } },
                { binding: 4, resource: { buffer: biasBuf } },
                { binding: 5, resource: { buffer: outBuf } },
              ],
            });
            dispatches.push({ pipeline, bindGroup, gx, gy, gz });

            if (aliases) {
              slotBuffers[layer.outputSlot] = outBuf;
            }
            activeSlots[layer.outputSlot] = {
              channels: layer.outChannels,
              height: outH,
              width: outW,
              buffer: outBuf,
            };
            return aliases ? { ...state, pongBuffer: slotIn.buffer } : state;
          };

          const planned = model.layers.reduce<GpuPlannerState | undefined>(
            (state, layer) => (state === undefined ? undefined : planLayer(state, layer)),
            { pongBuffer: initialPongBuffer, head: undefined },
          );
          const head = planned?.head;
          const orientSlot = activeSlots[SkvmSlot.orientOut];
          if (head === undefined || orientSlot === undefined) {
            return undefined;
          }
          const { decodedGpuBuf, headDecodeUniformBuf, decodedGridH, decodedGridW } = head;

          const decodedStaging = track(
            device.createBuffer({
              size: decodedGpuBuf.size,
              usage: GPU_BUFFER_USAGE_COPY_DST | GPU_BUFFER_USAGE_MAP_READ,
            }),
          );
          const orientStaging = track(
            device.createBuffer({
              size: orientSlot.buffer.size,
              usage: GPU_BUFFER_USAGE_COPY_DST | GPU_BUFFER_USAGE_MAP_READ,
            }),
          );

          return {
            device,
            usesDot4I8,
            inputBuffer,
            decodedGpuBuf,
            orientGpuBuf: orientSlot.buffer,
            decodedStaging,
            orientStaging,
            headDecodeUniformBuf,
            decodedGridH,
            decodedGridW,
            dispatches,
            ownedBuffers,
            lastScoreThreshold: initialScoreThreshold,
          } satisfies WebGpuPipelineBundle;
        },
        catch: () => {
          for (const buf of ownedBuffers) buf.destroy();
          device.destroy();
          return new VisionError({
            code: VisionCodeValue.backendUnavailable,
            operation: VisionOperationValue.loadModel,
            reason: "Failed to compile WebGPU WGSL pipelines or allocate persistent GPU buffers.",
          });
        },
      });

      if (setup === undefined) {
        for (const buf of ownedBuffers) buf.destroy();
        device.destroy();
        return yield* new VisionError({
          code: VisionCodeValue.backendUnavailable,
          operation: VisionOperationValue.loadModel,
          reason: "Model graph is unsupported by the WebGPU persistent execution planner.",
        });
      }

      return setup;
    }),
    (bundle) =>
      Effect.sync(() => {
        for (const buf of bundle.ownedBuffers) buf.destroy();
        bundle.device.destroy();
      }),
  );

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

const gpuDetector = (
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
