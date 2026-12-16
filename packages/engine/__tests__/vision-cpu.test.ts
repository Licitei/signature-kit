import { describe, expect, it } from "@effect/vitest";
import { Effect, Result } from "effect";
import { Digest } from "effect/crypto";
import { Hex } from "effect/encoding";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

import { VisionDetector, visionErrorMessages } from "../src/vision.js";
import {
  decodeWasmVisionResult,
  inferSkvmChwCpu,
  inferSkvmSlotChwCpu,
  isWasmU32,
  parseSkvmModel,
  wasmU32,
  wasmVisionDetector,
} from "../src/vision-cpu.js";
import type { VisionDetectorOptions } from "../src/vision-cpu.js";
import { nodeVisionLayer } from "../src/wasm/node-vision.js";
import {
  appendLayerPayload,
  bitsToFloat32,
  buildDeterministicInput64x64,
  buildDeterministicSignSpotterSkvm,
  buildPlacementAwareMiniatureModel,
  buildSyntheticSkvm,
  buildVisionStubWasm,
  goldenDetMapBits,
  goldenOrientBits,
  goldenSignSpotterSha256,
  maxAbsDiff,
  parityPyScript,
  pushF32,
  pushU16,
  pushU32,
  pythonHasNumpy,
  readFloat32File,
  visionStubFunctions,
} from "./fixtures/vision-models.js";

const digestLayer = Digest.layerWebCrypto;

describe("SKVM parsing and CPU inference", () => {
  it.effect(
    "parses full 35-layer SignSpotter .skvm and matches export_skvm.py golden forward pass within 1e-4",
    () =>
      Effect.gen(function* () {
        const skvmBytes = yield* buildDeterministicSignSpotterSkvm();
        expect(skvmBytes.byteLength).toBe(1_037_312);

        const model = yield* parseSkvmModel(skvmBytes);
        expect(Hex.encode(model.sha256)).toBe(goldenSignSpotterSha256);
        expect(model.header.inputWidth).toBe(512);
        expect(model.header.inputHeight).toBe(512);
        expect(model.header.numLayers).toBe(35);
        expect(model.layers).toHaveLength(35);

        const inputChw = buildDeterministicInput64x64();
        const forward = yield* inferSkvmChwCpu(model, 64, 64, inputChw);
        expect(forward.backboneShape).toEqual([256, 4, 4]);
        expect(forward.detShape).toEqual([8, 4, 4]);

        const detRef = bitsToFloat32(goldenDetMapBits);
        const orientRef = bitsToFloat32(goldenOrientBits);
        expect(forward.detMap.length).toBe(detRef.length);
        expect(forward.orientLogits.length).toBe(orientRef.length);

        expect(
          Math.max(maxAbsDiff(forward.detMap, detRef), maxAbsDiff(forward.orientLogits, orientRef)),
        ).toBeLessThan(1e-4);

        const tampered = new Uint8Array(skvmBytes);
        tampered[128] = (tampered[128] ?? 0) ^ 0x01;
        const tamperedResult = yield* Effect.result(parseSkvmModel(tampered));
        expect(Result.isFailure(tamperedResult)).toBe(true);
        if (Result.isFailure(tamperedResult)) {
          expect(tamperedResult.failure.code).toBe("vision.MODEL_CORRUPT");
        }
      }).pipe(Effect.provide(digestLayer)),
  );

  it.effect(
    "matches live export_skvm.py NumPy forward pass within 1e-4 when numpy is installed",
    () =>
      Effect.gen(function* () {
        if (!pythonHasNumpy()) return;

        const mlDir = resolve(import.meta.dirname, "../../../tooling/ml/sign-spotter");
        const tempDir = yield* Effect.acquireRelease(
          Effect.sync(() => mkdtempSync(join(tmpdir(), "skvm-browser-parity-"))),
          (dir) => Effect.sync(() => rmSync(dir, { recursive: true, force: true })),
        );
        const skvmPath = join(tempDir, "sign-spotter.skvm");
        const inputPath = join(tempDir, "input.f32");
        const detPath = join(tempDir, "det_map.f32");
        const orientPath = join(tempDir, "orient.f32");

        execFileSync(
          "python3",
          ["-B", "-c", parityPyScript, mlDir, skvmPath, inputPath, detPath, orientPath],
          { encoding: "utf8" },
        );

        const skvmBytes = new Uint8Array(readFileSync(skvmPath));
        const inputChw = readFloat32File(inputPath);
        const detRef = readFloat32File(detPath);
        const orientRef = readFloat32File(orientPath);

        const model = yield* parseSkvmModel(skvmBytes);
        const forward = yield* inferSkvmChwCpu(model, 64, 64, inputChw);

        expect(
          Math.max(maxAbsDiff(forward.detMap, detRef), maxAbsDiff(forward.orientLogits, orientRef)),
        ).toBeLessThan(1e-4);
      }).pipe(Effect.scoped, Effect.provide(digestLayer)),
  );

  it.effect("parses .skvm bytes viewed at a non-zero offset of a larger backing buffer", () =>
    Effect.gen(function* () {
      const skvmBytes = yield* buildDeterministicSignSpotterSkvm();
      const backing = new Uint8Array(skvmBytes.byteLength + 64).fill(0x5a);
      backing.set(skvmBytes, 24);
      const offsetViews = [
        Buffer.from(backing.buffer, 24, skvmBytes.byteLength),
        backing.subarray(24, 24 + skvmBytes.byteLength),
      ];
      const reference = yield* parseSkvmModel(skvmBytes);
      const inputChw = buildDeterministicInput64x64();
      const expected = yield* inferSkvmChwCpu(reference, 64, 64, inputChw);
      for (const view of offsetViews) {
        expect(view.byteOffset).toBe(24);
        const model = yield* parseSkvmModel(view);
        expect(model.layers.map((layer) => layer.weights.length)).toEqual(
          reference.layers.map((layer) => layer.weights.length),
        );
        expect(model.layers.map((layer) => Array.from(layer.weights))).toEqual(
          reference.layers.map((layer) => Array.from(layer.weights)),
        );
        const forward = yield* inferSkvmChwCpu(model, 64, 64, inputChw);
        expect(forward.detMap).toEqual(expected.detMap);
        expect(forward.orientLogits).toEqual(expected.orientLogits);
      }
    }).pipe(Effect.provide(digestLayer)),
  );

  it.effect("rejects 1-byte tampered, truncated, and unsupported version .skvm binaries", () =>
    Effect.gen(function* () {
      const valid = yield* buildPlacementAwareMiniatureModel();

      const truncated = yield* Effect.result(parseSkvmModel(valid.subarray(0, 64)));
      expect(Result.isFailure(truncated)).toBe(true);
      if (Result.isFailure(truncated)) {
        expect(truncated.failure.code).toBe("vision.MODEL_CORRUPT");
      }

      const footerTampered = new Uint8Array(valid);
      footerTampered[footerTampered.byteLength - 1] =
        (footerTampered[footerTampered.byteLength - 1] ?? 0) ^ 0xff;
      const footerResult = yield* Effect.result(parseSkvmModel(footerTampered));
      expect(Result.isFailure(footerResult)).toBe(true);
      if (Result.isFailure(footerResult)) {
        expect(footerResult.failure.code).toBe("vision.MODEL_CORRUPT");
      }

      const bodyCopy = new Uint8Array(new ArrayBuffer(valid.byteLength - 32));
      bodyCopy.set(valid.subarray(0, valid.byteLength - 32));
      new DataView(bodyCopy.buffer).setUint32(4, 99, true);
      const digestService = yield* Digest.Digest;
      const newSha = yield* digestService.digest(Digest.sha256, bodyCopy).pipe(Effect.orDie);
      const badVersion = new Uint8Array(bodyCopy.byteLength + 32);
      badVersion.set(bodyCopy, 0);
      badVersion.set(newSha, bodyCopy.byteLength);

      const badVersionResult = yield* Effect.result(parseSkvmModel(badVersion));
      expect(Result.isFailure(badVersionResult)).toBe(true);
      if (Result.isFailure(badVersionResult)) {
        expect(badVersionResult.failure.code).toBe("vision.UNSUPPORTED_FORMAT");
      }
    }).pipe(Effect.provide(digestLayer)),
  );

  it.effect(
    "parses and executes .skvm v2 with pre-packed NR=8 K=4 panels, epilogue, and ops 5-12",
    () =>
      Effect.gen(function* () {
        const packNr8K4 = (outC: number, kDim: number, rowMajor: ReadonlyArray<number>) => {
          const nPad = Math.ceil(outC / 8) * 8;
          const kPad = Math.ceil(kDim / 4) * 4;
          const kBlocks = kPad / 4;
          const nBlocks = nPad / 8;
          return Array.from({ length: nBlocks * kBlocks * 32 }, (_, packedIdx) => {
            const panel = Math.floor(packedIdx / 32);
            const nb = Math.floor(panel / kBlocks);
            const kb = panel % kBlocks;
            const nr = Math.floor((packedIdx % 32) / 4);
            const kr = packedIdx % 4;
            const oc = nb * 8 + nr;
            const kIdx = kb * 4 + kr;
            return oc < outC && kIdx < kDim ? (rowMajor[oc * kDim + kIdx] ?? 0) : 0;
          });
        };

        type V2Layer = {
          readonly op: number;
          readonly act: number;
          readonly sh: number;
          readonly sw: number;
          readonly ph: number;
          readonly pw: number;
          readonly flags: number;
          readonly groups: number;
          readonly inC: number;
          readonly outC: number;
          readonly kh: number;
          readonly kw: number;
          readonly inSlot: number;
          readonly outSlot: number;
          readonly auxSlot: number;
          readonly actScale: number;
          readonly actShift: number;
          readonly weights: ReadonlyArray<number>;
          readonly scales: ReadonlyArray<number>;
          readonly bias: ReadonlyArray<number>;
        };

        const pwPacked = packNr8K4(2, 4, [100, 0, 0, 0, 0, 100, 0, 0]);
        const v2Layers: ReadonlyArray<V2Layer> = [
          {
            op: 5,
            act: 3,
            sh: 2,
            sw: 2,
            ph: 1,
            pw: 1,
            flags: 0,
            groups: 1,
            inC: 1,
            outC: 2,
            kh: 3,
            kw: 3,
            inSlot: 0,
            outSlot: 1,
            auxSlot: 0,
            actScale: 1,
            actShift: 0,
            weights: [0, 0, 0, 0, 100, 0, 0, 0, 0, 0, 0, 0, 0, 50, 0, 0, 0, 0],
            scales: [0.01, 0.01],
            bias: [0, 0],
          },
          {
            op: 6,
            act: 0,
            sh: 0,
            sw: 0,
            ph: 0,
            pw: 0,
            flags: 0,
            groups: 1,
            inC: 2,
            outC: 2,
            kh: 0,
            kw: 0,
            inSlot: 1,
            outSlot: 2,
            auxSlot: 0,
            actScale: 1,
            actShift: 0,
            weights: [],
            scales: [],
            bias: [],
          },
          {
            op: 7,
            act: 0,
            sh: 0,
            sw: 0,
            ph: 0,
            pw: 0,
            flags: 0,
            groups: 1,
            inC: 2,
            outC: 4,
            kh: 0,
            kw: 0,
            inSlot: 2,
            outSlot: 3,
            auxSlot: 2,
            actScale: 1,
            actShift: 0,
            weights: [],
            scales: [],
            bias: [],
          },
          {
            op: 2,
            act: 5,
            sh: 1,
            sw: 1,
            ph: 0,
            pw: 0,
            flags: 2,
            groups: 1,
            inC: 4,
            outC: 2,
            kh: 1,
            kw: 1,
            inSlot: 3,
            outSlot: 4,
            auxSlot: 0,
            actScale: 2,
            actShift: 0.5,
            weights: pwPacked,
            scales: [0.01, 0.01],
            bias: [0, 0],
          },
          {
            op: 8,
            act: 4,
            sh: 0,
            sw: 0,
            ph: 0,
            pw: 0,
            flags: 0,
            groups: 1,
            inC: 2,
            outC: 2,
            kh: 0,
            kw: 0,
            inSlot: 4,
            outSlot: 5,
            auxSlot: 0,
            actScale: 1,
            actShift: 0,
            weights: [],
            scales: [],
            bias: [],
          },
          {
            op: 9,
            act: 0,
            sh: 0,
            sw: 0,
            ph: 0,
            pw: 0,
            flags: 0,
            groups: 1,
            inC: 2,
            outC: 2,
            kh: 0,
            kw: 0,
            inSlot: 4,
            outSlot: 6,
            auxSlot: 5,
            actScale: 1,
            actShift: 0,
            weights: [],
            scales: [],
            bias: [],
          },
        ];

        const tableEnd = 48 + v2Layers.length * 64;
        const payloadStart = Math.ceil(tableEnd / 16) * 16;
        const payload: Array<number> = [];
        const descriptors: Array<number> = [];

        for (const layer of v2Layers) {
          const [wOff, wLen, sOff, sLen, bOff, bLen] = appendLayerPayload(
            payload,
            payloadStart,
            layer,
          );
          descriptors.push(layer.op, layer.act, layer.sh, layer.flags);
          pushU16(descriptors, layer.inC);
          pushU16(descriptors, layer.outC);
          pushU16(descriptors, layer.kh);
          pushU16(descriptors, layer.kw);
          pushU32(descriptors, wOff);
          pushU32(descriptors, wLen);
          pushU32(descriptors, sOff);
          pushU32(descriptors, sLen);
          pushU32(descriptors, bOff);
          pushU32(descriptors, bLen);
          pushU32(descriptors, layer.inSlot);
          pushU32(descriptors, layer.outSlot);
          pushU32(descriptors, layer.auxSlot);
          descriptors.push(layer.sw, layer.ph, layer.pw, layer.groups);
          pushF32(descriptors, layer.actScale);
          pushF32(descriptors, layer.actShift);
          pushU32(descriptors, 0);
        }

        const headerBytes: Array<number> = [0x53, 0x4b, 0x56, 0x4d];
        pushU32(headerBytes, 2);
        pushU32(headerBytes, 3);
        pushU32(headerBytes, 4);
        pushU32(headerBytes, 4);
        pushU32(headerBytes, 1);
        pushU32(headerBytes, 1);
        pushU32(headerBytes, 0);
        pushU32(headerBytes, 4);
        pushU32(headerBytes, v2Layers.length);
        pushU32(headerBytes, 7);
        pushU32(headerBytes, 0);

        const bodyBytes = new Uint8Array(new ArrayBuffer(payloadStart + payload.length));
        bodyBytes.set(headerBytes, 0);
        bodyBytes.set(descriptors, headerBytes.length);
        bodyBytes.set(payload, payloadStart);

        const digestService = yield* Digest.Digest;
        const sha = yield* digestService.digest(Digest.sha256, bodyBytes).pipe(Effect.orDie);
        const full = new Uint8Array(bodyBytes.byteLength + 32);
        full.set(bodyBytes, 0);
        full.set(sha, bodyBytes.byteLength);

        const parsed = yield* parseSkvmModel(full);
        expect(parsed.header.version).toBe(2);
        expect(parsed.header.modelKind).toBe(3);

        const input = new Float32Array(16).fill(1);
        const result = yield* inferSkvmSlotChwCpu(parsed, 4, 4, input, 6);
        expect(result.shape).toEqual([2, 4, 4]);

        const hs = (v: number) => v * (Math.min(6, Math.max(0, v + 3)) / 6);
        const hsig = (v: number) => Math.min(6, Math.max(0, v + 3)) / 6;
        const silu = (v: number) => v / (1 + Math.exp(-v));
        const expected0 = silu(hs(1) * 2 + 0.5) * hsig(silu(hs(1) * 2 + 0.5));
        const expected1 = silu(hs(0.5) * 2 + 0.5) * hsig(silu(hs(0.5) * 2 + 0.5));
        expect(Math.abs((result.data[0] ?? 0) - expected0)).toBeLessThan(1e-4);
        expect(Math.abs((result.data[16] ?? 0) - expected1)).toBeLessThan(1e-4);
      }).pipe(Effect.provide(digestLayer)),
  );
});

it.effect("runs SKVM v2 bilinear upsampling with a lateral add and edge replication", () =>
  Effect.gen(function* () {
    const common = {
      activation: 0,
      stride: 0,
      flags: 0,
      inChannels: 3,
      outChannels: 3,
      kernelH: 0,
      kernelW: 0,
      weights: [],
      scales: [],
      bias: [],
    };
    const bytes = yield* buildSyntheticSkvm(
      2,
      1,
      1,
      [
        { ...common, op: 6, inputSlot: 0, outputSlot: 1 },
        { ...common, op: 10, inputSlot: 0, auxSlot: 1, outputSlot: 1 },
      ],
      2,
    );
    const model = yield* parseSkvmModel(bytes);
    const result = yield* inferSkvmSlotChwCpu(model, 1, 2, Float32Array.of(0, 4, 0, 4, 0, 4), 1);
    expect(result.shape).toEqual([3, 2, 4]);
    expect(Array.from(result.data.slice(0, 8))).toEqual([0, 1, 7, 8, 0, 1, 7, 8]);
  }).pipe(Effect.provide(digestLayer)),
);

const rgbaPage = (width: number, height: number) => ({
  pageIndex: 0,
  width,
  height,
  rgba: new Uint8Array(width * height * 4),
});

const compileStub = (functions = visionStubFunctions()) =>
  Effect.promise(() => WebAssembly.compile(buildVisionStubWasm(functions)));

const wasmDetector = (module: WebAssembly.Module, options: VisionDetectorOptions = {}) =>
  Effect.gen(function* () {
    const modelBytes = yield* buildPlacementAwareMiniatureModel();
    return yield* wasmVisionDetector(module, modelBytes, options);
  });

const resultBuffer = (
  orientation: number,
  records: ReadonlyArray<readonly [number, number, number, number, number, number]>,
  length = 12 + records.length * 24,
) => {
  const buffer = new ArrayBuffer(64 + Math.max(length, 12 + records.length * 24));
  const view = new DataView(buffer, 64);
  view.setUint32(0, orientation, true);
  view.setFloat32(4, 0.9, true);
  view.setUint32(8, records.length, true);
  records.forEach((record, index) => {
    const base = 12 + index * 24;
    view.setUint32(base, record[0], true);
    record.slice(1).forEach((value, offset) => view.setFloat32(base + 4 + offset * 4, value, true));
  });
  return { buffer, pointer: 64, length };
};

describe("vision.wasm binding", () => {
  it("converts i32 pointers and lengths to u32 at the 2^31 boundary", () => {
    expect(wasmU32(-2_147_483_648)).toBe(2 ** 31);
    expect(wasmU32(-1)).toBe(2 ** 32 - 1);
    expect(wasmU32(2 ** 31 - 1)).toBe(2 ** 31 - 1);
    expect(isWasmU32(2 ** 31)).toBe(true);
    expect(isWasmU32(2 ** 32 - 1)).toBe(true);
    expect(isWasmU32(2 ** 32)).toBe(false);
    expect(isWasmU32(-1)).toBe(false);
  });

  it.effect("rejects a stub module whose export arity is wrong", () =>
    Effect.gen(function* () {
      const module = yield* compileStub(
        visionStubFunctions({
          vision_alloc: { name: "vision_alloc", params: 2, returns: true, body: [0x41, 0x00] },
        }),
      );
      const failure = yield* Effect.flip(Effect.scoped(wasmDetector(module)));
      expect(failure.code).toBe("vision.BACKEND_UNAVAILABLE");
      expect(failure.schemaName).toBe("WasmVisionBindings");
      expect(failure.issueMessage).toContain("vision_alloc");
    }).pipe(Effect.provide(digestLayer)),
  );

  it.effect("discards a trapped instance and serves the next page from a rebuilt one", () =>
    Effect.gen(function* () {
      const detector = yield* wasmDetector(yield* compileStub());
      const trapped = yield* Effect.flip(detector.detectPage(rgbaPage(7, 1)));
      expect(trapped.code).toBe("vision.INFERENCE_FAILED");
      const next = yield* detector.detectPage(rgbaPage(8, 1));
      expect(next).toEqual({
        pageIndex: 0,
        detections: [],
        orientation: 0,
        orientationConfidence: 0,
        backend: "wasm-cpu",
      });
    }).pipe(Effect.scoped, Effect.provide(digestLayer)),
  );

  it.effect("fails acquisition when the model upload release traps", () =>
    Effect.gen(function* () {
      const module = yield* compileStub(
        visionStubFunctions({
          vision_dealloc: { name: "vision_dealloc", params: 2, returns: false, body: [0x00] },
        }),
      );
      const failure = yield* Effect.flip(Effect.scoped(wasmDetector(module)));
      expect(failure.code).toBe("vision.INFERENCE_FAILED");
      expect(failure.operation).toBe("vision.loadModel");
    }).pipe(Effect.provide(digestLayer)),
  );

  it.effect("releases the input allocation when inference reports a failure", () =>
    Effect.gen(function* () {
      const detector = yield* wasmDetector(yield* compileStub());
      const rejected = yield* Effect.flip(detector.detectPage(rgbaPage(5, 1)));
      expect(rejected.code).toBe("vision.INVALID_INPUT");
      const next = yield* detector.detectPage(rgbaPage(8, 1));
      expect(next.backend).toBe("wasm-cpu");
    }).pipe(Effect.scoped, Effect.provide(digestLayer)),
  );

  it.effect("accepts maxDetections 2^32-1 and rejects 2^32 on the CPU and WASM backends", () =>
    Effect.gen(function* () {
      const modelBytes = yield* buildPlacementAwareMiniatureModel();
      const stubPath = yield* Effect.acquireRelease(
        Effect.sync(() => {
          const dir = mkdtempSync(join(tmpdir(), "vision-stub-"));
          writeFileSync(join(dir, "vision.wasm"), buildVisionStubWasm(visionStubFunctions()));
          return dir;
        }),
        (dir) => Effect.sync(() => rmSync(dir, { recursive: true, force: true })),
      );
      const wasmUrl = pathToFileURL(join(stubPath, "vision.wasm"));
      const missing = yield* Effect.flip(
        Effect.provide(
          Effect.service(VisionDetector),
          nodeVisionLayer(modelBytes, {}, pathToFileURL(join(stubPath, "missing.wasm"))),
        ),
      );
      expect(missing.code).toBe("vision.BACKEND_UNAVAILABLE");
      expect(missing.phase).toBe("read");
      for (const wasm of [undefined, wasmUrl]) {
        const accepted = yield* VisionDetector.use((detector) =>
          detector.detectPage(rgbaPage(8, 8)),
        ).pipe(Effect.provide(nodeVisionLayer(modelBytes, { maxDetections: 2 ** 32 - 1 }, wasm)));
        expect(accepted.backend).toBe(wasm === undefined ? "js-cpu" : "wasm-cpu");
        const rejected = yield* Effect.flip(
          Effect.provide(
            Effect.service(VisionDetector),
            nodeVisionLayer(modelBytes, { maxDetections: 2 ** 32 }, wasm),
          ),
        );
        expect(rejected.code).toBe("vision.INVALID_INPUT");
        expect(rejected.schemaName).toBe("VisionDetectorOptions");
      }
    }).pipe(Effect.scoped, Effect.provide(digestLayer)),
  );

  it.effect("runs the miniature model on the Node CPU layer", () =>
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
      const result = yield* VisionDetector.use((detector) =>
        detector.detectPage({ pageIndex: 3, width: 8, height: 8, rgba }),
      ).pipe(Effect.provide(nodeVisionLayer(modelBytes)));
      expect(result.backend).toBe("js-cpu");
      expect(result.pageIndex).toBe(3);
      expect(result.detections.some((d) => d.kind === "existingSignature")).toBe(true);
      expect(result.detections.some((d) => d.kind === "signatureSlot")).toBe(true);
      const webgpu = yield* Effect.flip(
        Effect.provide(
          Effect.service(VisionDetector),
          nodeVisionLayer(modelBytes, { backend: "webgpu" }),
        ),
      );
      expect(webgpu.code).toBe("vision.BACKEND_UNAVAILABLE");
    }).pipe(Effect.provide(digestLayer)),
  );

  it.effect("reports malformed page input with its schema name and the localized message", () =>
    Effect.gen(function* () {
      const modelBytes = yield* buildPlacementAwareMiniatureModel();
      const failure = yield* VisionDetector.use((detector) =>
        detector.detectPage({ ...rgbaPage(8, 8), pageIndex: 2 ** 32 }),
      ).pipe(Effect.provide(nodeVisionLayer(modelBytes)), Effect.flip);
      expect(failure.code).toBe("vision.INVALID_INPUT");
      expect(failure.schemaName).toBe("OcrPageInput");
      expect(failure.issueMessage).toContain("pageIndex");
      expect(failure.message).toBe(visionErrorMessages["en-US"]["vision.INVALID_INPUT"]);
    }).pipe(Effect.provide(digestLayer)),
  );
});

describe("decodeWasmVisionResult", () => {
  it.effect("maps class 3 to stampObstacle and decodes every record", () =>
    Effect.gen(function* () {
      const { buffer, pointer, length } = resultBuffer(90, [
        [3, 0.8, 0.1, 0.1, 0.2, 0.2],
        [0, 0.5, 0.3, 0.3, 0.6, 0.4],
      ]);
      const result = yield* decodeWasmVisionResult(buffer, pointer, length, 1, 64);
      expect(result.orientation).toBe(90);
      expect(result.detections.map((d) => d.kind)).toEqual(["stampObstacle", "signatureSlot"]);
    }),
  );

  it.effect("fails typed on truncated, unknown-class, non-finite, and out-of-memory results", () =>
    Effect.gen(function* () {
      const cases = [
        resultBuffer(0, [], 8),
        resultBuffer(0, [[1, 0.8, 0.1, 0.1, 0.2, 0.2]], 30),
        resultBuffer(0, [[4, 0.8, 0.1, 0.1, 0.2, 0.2]]),
        resultBuffer(0, [[1, Number.NaN, 0.1, 0.1, 0.2, 0.2]]),
        resultBuffer(0, [[1, 0.8, 0.1, Number.POSITIVE_INFINITY, 0.2, 0.2]]),
        resultBuffer(45, []),
        resultBuffer(0, [[1, 1.5, 0.1, 0.1, 0.2, 0.2]]),
      ];
      for (const { buffer, pointer, length } of cases) {
        const failure = yield* Effect.flip(decodeWasmVisionResult(buffer, pointer, length, 0, 64));
        expect(failure.code).toBe("vision.INFERENCE_FAILED");
      }
      const twoRecords = resultBuffer(0, [
        [1, 0.8, 0.1, 0.1, 0.2, 0.2],
        [0, 0.7, 0.3, 0.3, 0.4, 0.4],
      ]);
      const overLimit = yield* Effect.flip(
        decodeWasmVisionResult(twoRecords.buffer, twoRecords.pointer, twoRecords.length, 0, 1),
      );
      expect(overLimit.code).toBe("vision.INFERENCE_FAILED");
      expect(overLimit.reason).toContain("limit of 1");
      const outside = resultBuffer(0, []);
      const failure = yield* Effect.flip(
        decodeWasmVisionResult(outside.buffer, outside.buffer.byteLength - 4, 12, 0, 64),
      );
      expect(failure.code).toBe("vision.INFERENCE_FAILED");
    }),
  );
});
