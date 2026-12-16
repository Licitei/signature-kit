import { describe, expect, it } from "@effect/vitest";
import { Effect, Layer, Result, Schedule } from "effect";
import { Digest } from "effect/crypto";

import { autoPlace, pageSize, toVisible } from "@signature-kit/engine/placement";
import type { PlacementContext, PlacementPage } from "@signature-kit/engine/placement";
import {
  mergeVisionIntoPlacementContext,
  normalizedBoxToPdfRect,
  VisionDetector,
} from "@signature-kit/engine/vision";
import { decodeSkvmDetections, decodeSkvmOrientation } from "@signature-kit/engine/vision-cpu";

import {
  visionDetectorBrowserLayer,
  visionDetectorCpuLayer,
  visionDetectorWebGpuLayer,
  WebGpu,
} from "../src/vision.js";
import {
  dwconv3x3Wgsl,
  gapLinearWgsl,
  headDecodeWgsl,
  packDwConvUniforms,
  packGapLinearUniforms,
  packHeadDecodeUniforms,
  packInt8WeightsToU32,
  packPwConvUniforms,
  pwconv1x1Dot4I8Wgsl,
  pwconv1x1Wgsl,
  WGSL_FEATURE_PACKED_4X8_INTEGER_DOT_PRODUCT,
} from "../src/vision-wgsl.js";
import type { WebGpuBuffer, WebGpuProvider } from "../src/vision-wgsl.js";

const digestLayer = Digest.layerWebCrypto;

const appendPayloadSection = (
  payload: Array<number>,
  payloadStart: number,
  values: ReadonlyArray<number>,
  push: (bytes: Array<number>, value: number) => void,
): readonly [number, number] => {
  padTo16(payload);
  const offset = payloadStart + payload.length;
  for (const value of values) push(payload, value);
  return [offset, values.length];
};

const appendLayerPayload = (
  payload: Array<number>,
  payloadStart: number,
  layer: {
    readonly weights: ReadonlyArray<number>;
    readonly scales: ReadonlyArray<number>;
    readonly bias: ReadonlyArray<number>;
  },
): readonly [number, number, number, number, number, number] => {
  if (layer.weights.length === 0) return [0, 0, 0, 0, 0, 0];
  const pushByte = (bytes: Array<number>, value: number) => bytes.push(value & 0xff);
  const weights = appendPayloadSection(payload, payloadStart, layer.weights, pushByte);
  const scales = appendPayloadSection(payload, payloadStart, layer.scales, pushF32);
  const bias = appendPayloadSection(payload, payloadStart, layer.bias, pushF32);
  return [...weights, ...scales, ...bias];
};

const padTo16 = (bytes: Array<number>): void => {
  bytes.push(...Array.from({ length: (16 - (bytes.length % 16)) % 16 }, () => 0));
};

const pushU16 = (bytes: Array<number>, value: number): void => {
  bytes.push(value & 0xff, (value >>> 8) & 0xff);
};

const pushU32 = (bytes: Array<number>, value: number): void => {
  bytes.push(value & 0xff, (value >>> 8) & 0xff, (value >>> 16) & 0xff, (value >>> 24) & 0xff);
};

const pushF32 = (bytes: Array<number>, value: number): void => {
  const buf = new ArrayBuffer(4);
  const view = new DataView(buf);
  view.setFloat32(0, value, true);
  const raw = new Uint8Array(buf);
  bytes.push(raw[0] ?? 0, raw[1] ?? 0, raw[2] ?? 0, raw[3] ?? 0);
};

type SyntheticLayer = {
  readonly op: number;
  readonly activation: number;
  readonly stride: number;
  readonly flags: number;
  readonly inChannels: number;
  readonly outChannels: number;
  readonly kernelH: number;
  readonly kernelW: number;
  readonly inputSlot: number;
  readonly auxSlot?: number;
  readonly outputSlot: number;
  readonly weights: ReadonlyArray<number>;
  readonly scales: ReadonlyArray<number>;
  readonly bias: ReadonlyArray<number>;
};

const buildSyntheticSkvm = (
  inputW: number,
  inputH: number,
  detStride: number,
  layers: ReadonlyArray<SyntheticLayer>,
  version = 1,
): Effect.Effect<Uint8Array, never, Digest.Digest> =>
  Effect.gen(function* () {
    const tableEnd = 48 + layers.length * (version === 2 ? 64 : 48);
    const payloadStart = Math.ceil(tableEnd / 16) * 16;
    const payload: Array<number> = [];
    const descriptors: Array<number> = [];

    for (const layer of layers) {
      const [wOff, wLen, sOff, sLen, bOff, bLen] = appendLayerPayload(payload, payloadStart, layer);

      descriptors.push(layer.op, layer.activation, layer.stride, layer.flags);
      pushU16(descriptors, layer.inChannels);
      pushU16(descriptors, layer.outChannels);
      pushU16(descriptors, layer.kernelH);
      pushU16(descriptors, layer.kernelW);
      pushU32(descriptors, wOff);
      pushU32(descriptors, wLen);
      pushU32(descriptors, sOff);
      pushU32(descriptors, sLen);
      pushU32(descriptors, bOff);
      pushU32(descriptors, bLen);
      pushU32(descriptors, layer.inputSlot);
      pushU32(descriptors, layer.outputSlot);
      pushU32(descriptors, layer.auxSlot ?? 0);
      if (version === 2) {
        descriptors.push(0, 0, 0, 1);
        pushF32(descriptors, 1);
        pushF32(descriptors, 0);
        pushU32(descriptors, 0);
      }
    }

    const body: Array<number> = [0x53, 0x4b, 0x56, 0x4d];
    pushU32(body, version);
    pushU32(body, 1);
    pushU32(body, inputW);
    pushU32(body, inputH);
    pushU32(body, 3);
    pushU32(body, 4);
    pushU32(body, 4);
    pushU32(body, detStride);
    pushU32(body, layers.length);
    pushU32(body, 3);
    pushU32(body, 0);
    const bodyBytes = new Uint8Array(new ArrayBuffer(payloadStart + payload.length));
    bodyBytes.set(body, 0);
    bodyBytes.set(descriptors, body.length);
    bodyBytes.set(payload, payloadStart);

    const digestService = yield* Digest.Digest;
    const sha = yield* digestService.digest(Digest.sha256, bodyBytes).pipe(Effect.orDie);
    const full = new Uint8Array(bodyBytes.byteLength + 32);
    full.set(bodyBytes, 0);
    full.set(sha, bodyBytes.byteLength);
    return full;
  });

const buildPlacementAwareMiniatureModel = (): Effect.Effect<Uint8Array, never, Digest.Digest> =>
  buildSyntheticSkvm(8, 8, 2, [
    {
      op: 1,
      activation: 1,
      stride: 1,
      flags: 0,
      inChannels: 3,
      outChannels: 3,
      kernelH: 3,
      kernelW: 3,
      inputSlot: 0,
      outputSlot: 0,
      weights: [
        0, 0, 0, 0, 100, 0, 0, 0, 0, 0, 0, 0, 0, 100, 0, 0, 0, 0, 0, 0, 0, 0, 100, 0, 0, 0, 0,
      ],
      scales: [0.01, 0.01, 0.01],
      bias: [0, 0, 0],
    },
    {
      op: 2,
      activation: 1,
      stride: 2,
      flags: 0,
      inChannels: 3,
      outChannels: 3,
      kernelH: 1,
      kernelW: 1,
      inputSlot: 0,
      outputSlot: 1,
      weights: [100, 0, 0, 0, 100, 0, 0, 0, 100],
      scales: [0.01, 0.01, 0.01],
      bias: [0, 0, 0],
    },
    {
      op: 2,
      activation: 0,
      stride: 1,
      flags: 0,
      inChannels: 3,
      outChannels: 8,
      kernelH: 1,
      kernelW: 1,
      inputSlot: 1,
      outputSlot: 2,
      weights: [100, -100, 0, -100, 100, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0],
      scales: [0.1, 0.1, 0.01, 0.01, 0.01, 0.01, 0.01, 0.01],
      bias: [-4.0, -4.0, -8.0, -8.0, 0.0, 0.0, -0.8, -1.8],
    },
    {
      op: 4,
      activation: 2,
      stride: 0,
      flags: 0,
      inChannels: 8,
      outChannels: 4,
      kernelH: 0,
      kernelW: 0,
      inputSlot: 2,
      outputSlot: 4,
      weights: [],
      scales: [],
      bias: [],
    },
    {
      op: 3,
      activation: 0,
      stride: 0,
      flags: 0,
      inChannels: 3,
      outChannels: 4,
      kernelH: 0,
      kernelW: 0,
      inputSlot: 1,
      outputSlot: 3,
      weights: [10, 0, 0, 0, 10, 0, 0, 0, 10, 0, 0, 0],
      scales: [0.01, 0.01, 0.01, 0.01],
      bias: [3.0, -1.0, -1.0, -1.0],
    },
  ]);

const overlapArea = (
  left: readonly [number, number, number, number],
  right: readonly [number, number, number, number],
): number =>
  Math.max(0, Math.min(left[2], right[2]) - Math.max(left[0], right[0])) *
  Math.max(0, Math.min(left[3], right[3]) - Math.max(left[1], right[1]));

const fakeGpu = (
  lost?: Promise<unknown>,
  mapAsync: () => Promise<void> = () => Promise.resolve(),
): WebGpuProvider => ({
  requestAdapter: () =>
    Promise.resolve({
      requestDevice: () =>
        Promise.resolve({
          queue: {
            writeBuffer: () => undefined,
            submit: () => undefined,
            onSubmittedWorkDone: () => Promise.resolve(),
          },
          createShaderModule: () => ({}),
          createComputePipeline: () => ({ getBindGroupLayout: () => ({}) }),
          createBuffer: (desc) => {
            const backing = new ArrayBuffer(desc.size);
            return {
              size: desc.size,
              destroy: () => undefined,
              mapAsync,
              getMappedRange: () => backing,
              unmap: () => undefined,
            };
          },
          createBindGroup: () => ({}),
          createCommandEncoder: () => ({
            beginComputePass: () => ({
              setPipeline: () => undefined,
              setBindGroup: () => undefined,
              dispatchWorkgroups: () => undefined,
              end: () => undefined,
            }),
            copyBufferToBuffer: () => undefined,
            finish: () => ({}),
          }),
          destroy: () => undefined,
          ...(lost === undefined ? {} : { lost }),
        }),
    }),
});

const blankPage = { pageIndex: 0, width: 8, height: 8, rgba: new Uint8Array(8 * 8 * 4) };

const detectBlank = VisionDetector.use((detector) => detector.detectPage(blankPage));

const nextTask = Effect.promise(() => new Promise((resolve) => setTimeout(resolve, 0)));

const detectAfterTask = Effect.andThen(nextTask, detectBlank);

describe("@signature-kit/browser/vision", () => {
  it.effect("checks the supplied WASM backend before parsing model bytes in JavaScript", () =>
    Effect.gen(function* () {
      const wasmModule = yield* Effect.promise(() =>
        WebAssembly.compile(Uint8Array.of(0, 97, 115, 109, 1, 0, 0, 0)),
      );
      const failure = yield* Effect.service(VisionDetector).pipe(
        Effect.provide(
          visionDetectorBrowserLayer(new Uint8Array(0), {}, wasmModule).pipe(
            Layer.provide(digestLayer),
          ),
        ),
        Effect.flip,
      );
      expect(failure.code).toBe("vision.BACKEND_UNAVAILABLE");
    }),
  );

  it.effect(
    "auto-selects js-cpu fallback when navigator.gpu is absent and feeds VisionPageResult into mergeVisionIntoPlacementContext + autoPlace",
    () =>
      Effect.gen(function* () {
        const modelBytes = yield* buildPlacementAwareMiniatureModel();

        const rgba = Uint8Array.from({ length: 8 * 8 * 4 }, (_, byte) => {
          const pixel = Math.floor(byte / 4);
          const channel = byte % 4;
          if (channel === 3) return 255;
          if (pixel === 4 * 8 + 2) return channel === 1 ? 255 : 0;
          if (pixel === 4 * 8 + 6) return channel === 0 ? 255 : 0;
          return 0;
        });

        const pageResult = yield* Effect.gen(function* () {
          const detector = yield* VisionDetector;
          return yield* detector.detectPage({
            pageIndex: 0,
            width: 8,
            height: 8,
            rgba,
          });
        }).pipe(
          Effect.provide(visionDetectorBrowserLayer(modelBytes).pipe(Layer.provide(digestLayer))),
        );

        expect(pageResult.backend).toBe("js-cpu");
        expect(pageResult.orientation).toBe(0);
        expect(pageResult.orientationConfidence ?? 0).toBeGreaterThan(0.8);
        expect(pageResult.detections.some((d) => d.kind === "existingSignature")).toBe(true);
        expect(pageResult.detections.some((d) => d.kind === "signatureSlot")).toBe(true);

        const a4: PlacementPage = {
          pageIndex: 0,
          mediaBox: [0, 0, 595, 842],
          cropBox: [0, 0, 595, 842],
          rotate: 0,
        };
        const scannedContext: PlacementContext = {
          pages: [a4],
          text: [],
          rules: [],
          images: [{ page: 0, rect: [0, 0, 595, 842] }],
          textPages: [0],
          textLimited: false,
          fields: [],
          zones: [],
        };

        const enriched = mergeVisionIntoPlacementContext(scannedContext, pageResult.detections);
        const plan = autoPlace(enriched, [{}]);
        expect(plan.placements).toHaveLength(1);
        const placed = plan.placements[0];
        expect(placed).toBeDefined();

        const placedVisible = toVisible(a4, placed?.placement.rect ?? [0, 0, 0, 0]);
        const existingSig = pageResult.detections.find((d) => d.kind === "existingSignature");
        expect(existingSig).toBeDefined();
        const existingVisible = toVisible(
          a4,
          normalizedBoxToPdfRect(a4, existingSig?.box ?? [0, 0, 0, 0]),
        );

        expect(overlapArea(placedVisible, existingVisible)).toBe(0);
        expect(placedVisible[0]).toBeGreaterThanOrEqual(pageSize(a4).width * 0.5);
      }).pipe(Effect.provide(digestLayer)),
  );

  it.effect(
    "fails with vision.BACKEND_UNAVAILABLE when webgpu is explicitly required without GPU",
    () =>
      Effect.gen(function* () {
        const modelBytes = yield* buildPlacementAwareMiniatureModel();
        const webGpuOnly = yield* Effect.result(
          Effect.gen(function* () {
            const detector = yield* VisionDetector;
            return yield* detector.detectPage({
              pageIndex: 0,
              width: 8,
              height: 8,
              rgba: new Uint8Array(8 * 8 * 4),
            });
          }).pipe(
            Effect.provide(
              visionDetectorWebGpuLayer(modelBytes).pipe(
                Layer.provide([digestLayer, WebGpu.layerNavigator]),
              ),
            ),
          ),
        );

        expect(Result.isFailure(webGpuOnly)).toBe(true);
        if (Result.isFailure(webGpuOnly)) {
          expect(webGpuOnly.failure.code).toBe("vision.BACKEND_UNAVAILABLE");
        }
      }).pipe(Effect.provide(digestLayer)),
  );

  it.effect("decodes CenterNet peaks, NMS, orientation, and packs WGSL uniforms", () =>
    Effect.gen(function* () {
      const gridH = 4;
      const gridW = 4;
      const plane = gridH * gridW;
      const detMap = new Float32Array(8 * plane).fill(-10);
      detMap[gridW + 1] = 3.0;
      detMap[gridW + 2] = 2.0;
      detMap[3 * gridW + 3] = 2.5;
      detMap.fill(0, 4 * plane, 6 * plane);
      detMap.fill(-1.5, 6 * plane, 7 * plane);
      detMap.fill(-2.0, 7 * plane, 8 * plane);

      const detections = yield* decodeSkvmDetections(detMap, 4, gridH, gridW, 0);
      expect(detections).toHaveLength(2);
      expect(detections[0]?.kind).toBe("signatureSlot");
      expect(detections[0]?.confidence ?? 0).toBeGreaterThan(detections[1]?.confidence ?? 1);

      const orient = yield* decodeSkvmOrientation(new Float32Array([-2, -1, 4, 0.5]));
      expect(orient.orientation).toBe(180);
      expect(orient.orientationConfidence).toBeGreaterThan(0.95);

      expect(dwconv3x3Wgsl).toContain("@workgroup_size(8, 8, 1)");
      expect(pwconv1x1Wgsl).toContain("@workgroup_size(16, 16, 1)");
      expect(pwconv1x1Wgsl).toContain("var<workgroup> tile_a");
      expect(pwconv1x1Wgsl).toContain("var<workgroup> tile_b");
      expect(pwconv1x1Dot4I8Wgsl).toContain("@workgroup_size(16, 16, 1)");
      expect(pwconv1x1Dot4I8Wgsl).toContain("dot4I8Packed");
      expect(gapLinearWgsl).toContain("@workgroup_size(64, 1, 1)");
      expect(gapLinearWgsl).toContain("var<workgroup> pooled_tile");
      expect(headDecodeWgsl).toContain("@workgroup_size(8, 8, 1)");
      expect(packDwConvUniforms(64, 64, 32, 32, 32, 2, 1, false).byteLength).toBe(32);
      expect(packPwConvUniforms(32, 32, 32, 32, 32, 64, 1, 1, true).byteLength).toBe(32);
      expect(packGapLinearUniforms(32, 32, 256, 4, 0).byteLength).toBe(32);
      expect(packHeadDecodeUniforms(32, 32, 4, 0.35).byteLength).toBe(32);

      const packedU32 = packInt8WeightsToU32(new Int8Array([1, -1, 2, -2, 3, 4, 5, 6]), 2, 4);
      expect(packedU32.length).toBe(2);
      expect(packedU32[0]).toBe(0xfe02ff01);
      expect(packedU32[1]).toBe(0x06050403);
    }),
  );

  it.effect(
    "allocates WebGPU buffers and bind groups once at load, probes dot4I8Packed, and destroys all resources on scope close",
    () =>
      Effect.gen(function* () {
        const modelBytes = yield* buildPlacementAwareMiniatureModel();

        const runWithFeature = (withDot4I8: boolean) =>
          Effect.gen(function* () {
            const createdBuffers: Array<WebGpuBuffer> = [];
            const destroyedBuffers: Array<WebGpuBuffer> = [];
            const bindGroups: Array<object> = [];
            const destroyedDevices: Array<object> = [];
            const shaderSources: Array<string> = [];

            const provider: WebGpuProvider = {
              ...(withDot4I8
                ? {
                    wgslLanguageFeatures: {
                      has: (feature: string) =>
                        feature === WGSL_FEATURE_PACKED_4X8_INTEGER_DOT_PRODUCT,
                    },
                  }
                : {}),
              requestAdapter: () =>
                Promise.resolve({
                  requestDevice: () =>
                    Promise.resolve({
                      queue: {
                        writeBuffer: () => undefined,
                        submit: () => undefined,
                        onSubmittedWorkDone: () => Promise.resolve(),
                      },
                      createShaderModule: (desc) => {
                        shaderSources.push(desc.code);
                        return {};
                      },
                      createComputePipeline: () => ({
                        getBindGroupLayout: () => ({}),
                      }),
                      createBuffer: (desc) => {
                        const backing = new ArrayBuffer(desc.size);
                        const buf: WebGpuBuffer = {
                          size: desc.size,
                          destroy: () => {
                            destroyedBuffers.push(buf);
                          },
                          mapAsync: () => Promise.resolve(),
                          getMappedRange: () => backing,
                          unmap: () => undefined,
                        };
                        createdBuffers.push(buf);
                        return buf;
                      },
                      createBindGroup: () => {
                        const bindGroup = {};
                        bindGroups.push(bindGroup);
                        return bindGroup;
                      },
                      createCommandEncoder: () => ({
                        beginComputePass: () => ({
                          setPipeline: () => undefined,
                          setBindGroup: () => undefined,
                          dispatchWorkgroups: () => undefined,
                          end: () => undefined,
                        }),
                        copyBufferToBuffer: () => undefined,
                        finish: () => ({}),
                      }),
                      destroy: () => {
                        destroyedDevices.push({});
                      },
                    }),
                }),
            };

            const rgba = new Uint8Array(8 * 8 * 4);
            const { createdAfterLoad, bindGroupsAfterLoad } = yield* Effect.gen(function* () {
              const detector = yield* VisionDetector;
              const afterLoad = {
                createdAfterLoad: createdBuffers.length,
                bindGroupsAfterLoad: bindGroups.length,
              };
              const r1 = yield* detector.detectPage({ pageIndex: 0, width: 8, height: 8, rgba });
              const r2 = yield* detector.detectPage({ pageIndex: 1, width: 8, height: 8, rgba });
              expect(r1.backend).toBe("webgpu");
              expect(r2.backend).toBe("webgpu");
              expect(createdBuffers.length).toBe(afterLoad.createdAfterLoad);
              expect(bindGroups.length).toBe(afterLoad.bindGroupsAfterLoad);
              return afterLoad;
            }).pipe(
              Effect.provide(
                visionDetectorWebGpuLayer(modelBytes).pipe(
                  Layer.provide([digestLayer, WebGpu.layer(provider)]),
                ),
              ),
            );

            expect(createdAfterLoad).toBeGreaterThan(0);
            expect(bindGroupsAfterLoad).toBe(5);
            expect(destroyedBuffers.length).toBe(createdAfterLoad);
            expect(destroyedDevices.length).toBe(1);
            expect(shaderSources.some((src) => src.includes("dot4I8Packed"))).toBe(withDot4I8);
            expect(shaderSources.some((src) => src.includes("var<workgroup> tile_a:"))).toBe(
              !withDot4I8,
            );
          });

        yield* runWithFeature(false);
        yield* runWithFeature(true);
      }).pipe(Effect.provide(digestLayer)),
  );

  it.effect(
    "selects WebGPU through the WebGpu service and falls back to CPU without an adapter",
    () =>
      Effect.gen(function* () {
        const modelBytes = yield* buildPlacementAwareMiniatureModel();
        const withGpu = yield* detectBlank.pipe(
          Effect.provide(
            visionDetectorBrowserLayer(modelBytes).pipe(
              Layer.provide([digestLayer, WebGpu.layer(fakeGpu())]),
            ),
          ),
        );
        expect(withGpu.backend).toBe("webgpu");
        const navigatorOnly = yield* detectBlank.pipe(
          Effect.provide(
            visionDetectorBrowserLayer(modelBytes).pipe(
              Layer.provide([digestLayer, WebGpu.layerNavigator]),
            ),
          ),
        );
        expect(navigatorOnly.backend).toBe("js-cpu");
        const withoutService = yield* detectBlank.pipe(
          Effect.provide(visionDetectorBrowserLayer(modelBytes).pipe(Layer.provide(digestLayer))),
        );
        expect(withoutService.backend).toBe("js-cpu");
        const forced = yield* Effect.flip(
          Effect.provide(
            Effect.service(VisionDetector),
            visionDetectorBrowserLayer(modelBytes, { backend: "webgpu" }).pipe(
              Layer.provide(digestLayer),
            ),
          ),
        );
        expect(forced.code).toBe("vision.BACKEND_UNAVAILABLE");
      }).pipe(Effect.provide(digestLayer)),
  );

  it.effect("falls back to CPU in auto mode and fails forced WebGPU after device loss", () =>
    Effect.gen(function* () {
      const modelBytes = yield* buildPlacementAwareMiniatureModel();
      const untilCpu = detectAfterTask.pipe(
        Effect.repeat({
          until: (result) => result.backend !== "webgpu",
          schedule: Schedule.recurs(100),
        }),
      );
      const auto = yield* untilCpu.pipe(
        Effect.provide(
          visionDetectorBrowserLayer(modelBytes).pipe(
            Layer.provide([
              digestLayer,
              WebGpu.layer(fakeGpu(Promise.resolve({ reason: "destroyed" }))),
            ]),
          ),
        ),
      );
      expect(auto.backend).toBe("js-cpu");
      const forced = yield* detectAfterTask.pipe(
        Effect.repeat({ until: () => false, schedule: Schedule.recurs(100) }),
        Effect.flip,
        Effect.provide(
          visionDetectorWebGpuLayer(modelBytes).pipe(
            Layer.provide([
              digestLayer,
              WebGpu.layer(fakeGpu(Promise.resolve({ reason: "destroyed" }))),
            ]),
          ),
        ),
      );
      expect(forced.code).toBe("vision.BACKEND_UNAVAILABLE");
    }).pipe(Effect.provide(digestLayer)),
  );

  it.effect(
    "accepts maxDetections 2^32-1 and rejects 2^32 on the WebGPU, browser and CPU layers",
    () =>
      Effect.gen(function* () {
        const modelBytes = yield* buildPlacementAwareMiniatureModel();
        const layers = (maxDetections: number) => [
          visionDetectorWebGpuLayer(modelBytes, { maxDetections }).pipe(
            Layer.provide([digestLayer, WebGpu.layer(fakeGpu())]),
          ),
          visionDetectorBrowserLayer(modelBytes, { maxDetections }).pipe(
            Layer.provide([digestLayer, WebGpu.layer(fakeGpu())]),
          ),
          visionDetectorCpuLayer(modelBytes, { maxDetections }).pipe(Layer.provide(digestLayer)),
        ];
        for (const layer of layers(2 ** 32 - 1)) {
          const result = yield* detectBlank.pipe(Effect.provide(layer));
          expect(result.pageIndex).toBe(0);
        }
        for (const layer of layers(2 ** 32)) {
          const failure = yield* Effect.flip(Effect.provide(Effect.service(VisionDetector), layer));
          expect(failure.code).toBe("vision.INVALID_INPUT");
          expect(failure.schemaName).toBe("VisionDetectorOptions");
        }
      }).pipe(Effect.provide(digestLayer)),
  );

  it.effect(
    "routes queued and in-flight pages to the loss path when the device is lost mid-readback",
    () =>
      Effect.gen(function* () {
        const modelBytes = yield* buildPlacementAwareMiniatureModel();
        const losingGpu = () => {
          const lost = Promise.withResolvers<unknown>();
          const mapAsync = () => {
            lost.resolve({ reason: "unknown" });
            return Promise.reject(new Error("Device is lost"));
          };
          return fakeGpu(lost.promise, mapAsync);
        };
        const twoPages = Effect.all([detectBlank, detectBlank], { concurrency: 2 });
        const auto = yield* twoPages.pipe(
          Effect.provide(
            visionDetectorBrowserLayer(modelBytes).pipe(
              Layer.provide([digestLayer, WebGpu.layer(losingGpu())]),
            ),
          ),
        );
        expect(auto.map((result) => result.backend)).toEqual(["js-cpu", "js-cpu"]);
        const forced = yield* Effect.all([Effect.flip(detectBlank), Effect.flip(detectBlank)], {
          concurrency: 2,
        }).pipe(
          Effect.provide(
            visionDetectorWebGpuLayer(modelBytes).pipe(
              Layer.provide([digestLayer, WebGpu.layer(losingGpu())]),
            ),
          ),
        );
        expect(forced.map((failure) => failure.code)).toEqual([
          "vision.BACKEND_UNAVAILABLE",
          "vision.BACKEND_UNAVAILABLE",
        ]);
      }).pipe(Effect.provide(digestLayer)),
  );
});
