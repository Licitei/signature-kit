import { describe, expect, it } from "@effect/vitest";
import { Effect, Layer, Result } from "effect";
import { Digest } from "effect/crypto";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

import { autoPlace, pageSize, toVisible } from "@signature-kit/engine/placement";
import type { PlacementContext, PlacementPage } from "@signature-kit/engine/placement";
import {
  mergeVisionIntoPlacementContext,
  normalizedBoxToPdfRect,
  VisionDetector,
} from "@signature-kit/engine/vision";

import {
  decodeSkvmDetections,
  decodeSkvmOrientation,
  inferSkvmChwCpu,
  parseSkvmModel,
  visionDetectorBrowserLayer,
  visionDetectorWebGpuLayer,
} from "../src/vision.js";
import {
  dwconv3x3Wgsl,
  gapLinearWgsl,
  headDecodeWgsl,
  packDwConvUniforms,
  packGapLinearUniforms,
  packHeadDecodeUniforms,
  packPwConvUniforms,
  pwconv1x1Wgsl,
} from "../src/vision-wgsl.js";

const digestLayer = Digest.layerWebCrypto;

const parityPyScript = `
import sys
from pathlib import Path
import numpy as np

ml_dir = Path(sys.argv[1])
skvm_path = Path(sys.argv[2])
input_path = Path(sys.argv[3])
det_path = Path(sys.argv[4])
orient_path = Path(sys.argv[5])

sys.path.insert(0, str(ml_dir))
from model_spec import (
    ACT_RELU6, OP_DWCONV3X3, OP_GAP_LINEAR, OP_HEAD_DECODE, OP_PWCONV1X1,
    SLOT_DET_HEAD, SLOT_MAIN, SLOT_ORIENT_OUT, build_sign_spotter_specs,
)
from export_skvm import init_random_layers, serialize_skvm

specs = build_sign_spotter_specs()
layers = init_random_layers(specs, seed=1337)
raw_bytes, _ = serialize_skvm(layers)
skvm_path.write_bytes(raw_bytes)

rng = np.random.default_rng(42)
inp = rng.uniform(0.0, 1.0, size=(3, 64, 64)).astype(np.float32)
input_path.write_bytes(np.ascontiguousarray(inp, dtype="<f4").tobytes())

slots = {SLOT_MAIN: inp}
for item in layers:
    spec = item.spec
    if spec.op == OP_HEAD_DECODE:
        continue
    x = slots[spec.input_slot]
    q_w = item.weights
    scales = item.scales
    bias = item.bias
    if spec.op == OP_DWCONV3X3:
        c, h, w = x.shape
        w_f = q_w.reshape(c, 3, 3).astype(np.float32) * scales[:, None, None]
        padded = np.pad(x, ((0, 0), (1, 1), (1, 1)), mode="constant")
        oh = (h + spec.stride - 1) // spec.stride
        ow = (w + spec.stride - 1) // spec.stride
        out = np.zeros((c, oh, ow), dtype=np.float32)
        for ky in range(3):
            for kx in range(3):
                patch = padded[:, ky : ky + oh * spec.stride : spec.stride, kx : kx + ow * spec.stride : spec.stride]
                out += patch * w_f[:, ky, kx][:, None, None]
        out += bias[:, None, None]
    elif spec.op == OP_PWCONV1X1:
        sub = x[:, ::spec.stride, ::spec.stride] if spec.stride > 1 else x
        w_f = q_w.reshape(spec.out_channels, spec.in_channels).astype(np.float32) * scales[:, None]
        out = np.tensordot(w_f, sub, axes=([1], [0])) + bias[:, None, None]
    elif spec.op == OP_GAP_LINEAR:
        gap = x.mean(axis=(1, 2))
        w_f = q_w.reshape(spec.out_channels, spec.in_channels).astype(np.float32) * scales[:, None]
        out = w_f @ gap + bias
    else:
        raise ValueError(f"Unknown op {spec.op}")
    if spec.residual:
        out = out + x
    if spec.activation == ACT_RELU6:
        out = np.clip(out, 0.0, 6.0)
    slots[spec.output_slot] = out.astype(np.float32)

det_path.write_bytes(np.ascontiguousarray(slots[SLOT_DET_HEAD], dtype="<f4").tobytes())
orient_path.write_bytes(np.ascontiguousarray(slots[SLOT_ORIENT_OUT], dtype="<f4").tobytes())
`;

const readFloat32File = (filePath: string): Float32Array => {
  const buf = readFileSync(filePath);
  const copy = new Uint8Array(new ArrayBuffer(buf.byteLength));
  copy.set(buf);
  return new Float32Array(copy.buffer);
};

const padTo16 = (bytes: Array<number>): void => {
  const rem = bytes.length % 16;
  if (rem !== 0) {
    for (let idx = 0; idx < 16 - rem; idx += 1) bytes.push(0);
  }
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
): Effect.Effect<Uint8Array, never, Digest.Digest> =>
  Effect.gen(function* () {
    const tableEnd = 48 + layers.length * 48;
    const payloadStart = Math.ceil(tableEnd / 16) * 16;
    const payload: Array<number> = [];
    const descriptors: Array<number> = [];

    for (const layer of layers) {
      let wOff = 0;
      let wLen = 0;
      let sOff = 0;
      let sLen = 0;
      let bOff = 0;
      let bLen = 0;

      if (layer.weights.length > 0) {
        padTo16(payload);
        wOff = payloadStart + payload.length;
        wLen = layer.weights.length;
        for (const weight of layer.weights) payload.push(weight & 0xff);

        padTo16(payload);
        sOff = payloadStart + payload.length;
        sLen = layer.scales.length;
        for (const scale of layer.scales) pushF32(payload, scale);

        padTo16(payload);
        bOff = payloadStart + payload.length;
        bLen = layer.bias.length;
        for (const biasVal of layer.bias) pushF32(payload, biasVal);
      }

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
      pushU32(descriptors, 0);
    }

    const body: Array<number> = [0x53, 0x4b, 0x56, 0x4d];
    pushU32(body, 1);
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
    body.push(...descriptors);
    while (body.length < payloadStart) body.push(0);
    body.push(...payload);

    const bodyBytes = new Uint8Array(new ArrayBuffer(body.length));
    bodyBytes.set(body);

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

describe("@signature-kit/browser/vision", () => {
  it.effect(
    "parses full 35-layer SignSpotter .skvm from export_skvm.py and matches NumPy forward pass within 1e-4",
    () =>
      Effect.gen(function* () {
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
        expect(model.header.inputWidth).toBe(512);
        expect(model.header.inputHeight).toBe(512);
        expect(model.header.numLayers).toBe(35);
        expect(model.layers).toHaveLength(35);

        const forward = yield* inferSkvmChwCpu(model, 64, 64, inputChw);
        expect(forward.backboneShape).toEqual([256, 4, 4]);
        expect(forward.detShape).toEqual([8, 4, 4]);
        expect(forward.detMap.length).toBe(detRef.length);
        expect(forward.orientLogits.length).toBe(orientRef.length);

        let maxAbsDiff = 0;
        for (let idx = 0; idx < detRef.length; idx += 1) {
          const diff = Math.abs((forward.detMap[idx] ?? 0) - (detRef[idx] ?? 0));
          if (diff > maxAbsDiff) maxAbsDiff = diff;
        }
        for (let idx = 0; idx < orientRef.length; idx += 1) {
          const diff = Math.abs((forward.orientLogits[idx] ?? 0) - (orientRef[idx] ?? 0));
          if (diff > maxAbsDiff) maxAbsDiff = diff;
        }
        expect(maxAbsDiff).toBeLessThan(1e-4);

        const tampered = new Uint8Array(skvmBytes);
        tampered[128] = (tampered[128] ?? 0) ^ 0x01;
        const tamperedResult = yield* Effect.result(parseSkvmModel(tampered));
        expect(Result.isFailure(tamperedResult)).toBe(true);
        if (Result.isFailure(tamperedResult)) {
          expect(tamperedResult.failure.code).toBe("vision.MODEL_CORRUPT");
        }
      }).pipe(Effect.scoped, Effect.provide(digestLayer)),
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
      new DataView(bodyCopy.buffer).setUint32(4, 2, true);
      const digestService = yield* Digest.Digest;
      const newSha = yield* digestService.digest(Digest.sha256, bodyCopy).pipe(Effect.orDie);
      const v2 = new Uint8Array(bodyCopy.byteLength + 32);
      v2.set(bodyCopy, 0);
      v2.set(newSha, bodyCopy.byteLength);

      const v2Result = yield* Effect.result(parseSkvmModel(v2));
      expect(Result.isFailure(v2Result)).toBe(true);
      if (Result.isFailure(v2Result)) {
        expect(v2Result.failure.code).toBe("vision.UNSUPPORTED_FORMAT");
      }
    }).pipe(Effect.provide(digestLayer)),
  );

  it.effect(
    "auto-selects wasm-cpu fallback when navigator.gpu is absent and feeds VisionPageResult into mergeVisionIntoPlacementContext + autoPlace",
    () =>
      Effect.gen(function* () {
        const modelBytes = yield* buildPlacementAwareMiniatureModel();

        const rgba = new Uint8Array(8 * 8 * 4);
        for (let y = 0; y < 8; y += 1) {
          for (let x = 0; x < 8; x += 1) {
            const idx = (y * 8 + x) * 4;
            if (y === 4 && x === 2) {
              rgba[idx] = 0;
              rgba[idx + 1] = 255;
              rgba[idx + 2] = 0;
            } else if (y === 4 && x === 6) {
              rgba[idx] = 255;
              rgba[idx + 1] = 0;
              rgba[idx + 2] = 0;
            } else {
              rgba[idx] = 0;
              rgba[idx + 1] = 0;
              rgba[idx + 2] = 0;
            }
            rgba[idx + 3] = 255;
          }
        }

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

        expect(pageResult.backend).toBe("wasm-cpu");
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
            Effect.provide(visionDetectorWebGpuLayer(modelBytes).pipe(Layer.provide(digestLayer))),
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
      for (let idx = 0; idx < plane; idx += 1) {
        detMap[4 * plane + idx] = 0;
        detMap[5 * plane + idx] = 0;
        detMap[6 * plane + idx] = -1.5;
        detMap[7 * plane + idx] = -2.0;
      }

      const detections = yield* decodeSkvmDetections(detMap, 4, gridH, gridW, 0);
      expect(detections).toHaveLength(2);
      expect(detections[0]?.kind).toBe("signatureSlot");
      expect(detections[0]?.confidence ?? 0).toBeGreaterThan(detections[1]?.confidence ?? 1);

      const orient = yield* decodeSkvmOrientation(new Float32Array([-2, -1, 4, 0.5]));
      expect(orient.orientation).toBe(180);
      expect(orient.orientationConfidence).toBeGreaterThan(0.95);

      expect(dwconv3x3Wgsl).toContain("@workgroup_size(8, 8, 1)");
      expect(pwconv1x1Wgsl).toContain("@workgroup_size(8, 8, 1)");
      expect(gapLinearWgsl).toContain("@workgroup_size(64, 1, 1)");
      expect(headDecodeWgsl).toContain("@workgroup_size(8, 8, 1)");
      expect(packDwConvUniforms(64, 64, 32, 32, 32, 2, 1, false).byteLength).toBe(32);
      expect(packPwConvUniforms(32, 32, 32, 32, 32, 64, 1, 1, true).byteLength).toBe(32);
      expect(packGapLinearUniforms(32, 32, 256, 4, 0).byteLength).toBe(32);
      expect(packHeadDecodeUniforms(32, 32, 4, 0.35).byteLength).toBe(32);
    }),
  );
});
