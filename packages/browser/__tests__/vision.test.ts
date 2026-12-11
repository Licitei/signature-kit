import { describe, expect, it } from "@effect/vitest";
import { Effect, Layer, Result } from "effect";
import { Digest } from "effect/crypto";
import { Hex } from "effect/encoding";
import { execFileSync, spawnSync } from "node:child_process";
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

const goldenSignSpotterSha256 = "7fe4488ba2a20019dee5ef77f8f89a0f73ffd171589374e9959b71c0516d8034";

const goldenDetMapBits: ReadonlyArray<number> = [
  0xbcc3cea4, 0xbc313ae4, 0xbd091b08, 0xbd15b8b8, 0xbe14e8ab, 0xbde1a9b3, 0xbb0a0980, 0xbd424ab3,
  0xbe15e62a, 0xbe0b9c6a, 0xba227f00, 0xbc75e30c, 0xbe17b2c2, 0xbe238815, 0xbd91ff84, 0xbd99a2a1,
  0x3cce3758, 0xbdc9cdc4, 0xbe036b10, 0xbdeb0cf8, 0x3ddda122, 0x3ca079e8, 0xbe16d55e, 0xbd87dcee,
  0x3dd57a4e, 0x3d605e35, 0xbd312c7c, 0xbd1211f0, 0x3e07eba5, 0x3e0d8f1e, 0x3e79300b, 0x3de583a1,
  0x3deb5336, 0x3eb5586a, 0x3eaded6f, 0x3e6d9b05, 0x3ea6a071, 0x3e5f417b, 0x3eecf4d6, 0x3ef9a576,
  0x3d729ebe, 0xbd004f70, 0x3eb016cc, 0x3ef674bf, 0x3dba4abf, 0x3d075e20, 0x3df7f32c, 0x3ec53abd,
  0xb987bf00, 0x3d50c48d, 0x3d635bc2, 0x3db3d49b, 0xbc9bface, 0xbc1328a4, 0xbd060c8f, 0x3d1caceb,
  0xbce1721c, 0xbcaaf6e2, 0xbcc6320c, 0x3cac051c, 0xbd91586d, 0xbe08fa91, 0xbe15f53a, 0xbd9d3d46,
  0x3e4f141b, 0x3e396467, 0x3dc60d72, 0x3e05d2aa, 0x3ebfdf4a, 0x3ea5e97c, 0x3e1cfc83, 0x3ea90ba1,
  0x3ed4dee3, 0x3ea25ceb, 0x3e83cceb, 0x3ef6724f, 0x3ece4215, 0x3e918ea9, 0x3ebb46ad, 0x3e6e9406,
  0xbd937ec0, 0xbd6f08b7, 0xbd59f63a, 0xbd55639c, 0xbd9621e5, 0xbd5c8f42, 0xbd36e29a, 0xbd1683b0,
  0xbd7a814e, 0xbd78d526, 0xbd227940, 0xbd15027d, 0xbd6e82da, 0xbd5346a5, 0xbd375a1a, 0xbd4bf8bc,
  0xbea307ea, 0xbed22b9b, 0xbebdeb94, 0xbec32b52, 0xbe05536c, 0xbc8fe35e, 0x3cd1a998, 0xbe96318c,
  0xbe07f66d, 0x3e0da4b8, 0x3e21f1c1, 0xbec47ed6, 0x3e143f33, 0x3e079281, 0x3e2bc928, 0xbeb07b98,
  0x3eb7e145, 0x3de0de4f, 0x3dcf34cf, 0xbd63a82c, 0x3e3d88ae, 0x3d791ac0, 0x3df00082, 0x3dc3f975,
  0x3e79c331, 0x3dbcbe57, 0xbda3b1fb, 0xbcd2c516, 0x3e8368c5, 0x3e958a57, 0x3e463ad6, 0x3e8e7c46,
];

const goldenOrientBits: ReadonlyArray<number> = [0xbe51a5d4, 0x3e713824, 0x3d00049f, 0x3d0d3ef6];

const signSpotterSpecs: ReadonlyArray<
  readonly [number, number, number, number, number, number, number, number, number]
> = [
  [1, 3, 3, 3, 1, 1, 0, 0, 0],
  [2, 3, 32, 1, 2, 1, 0, 0, 0],
  [1, 32, 32, 3, 2, 1, 0, 0, 0],
  [2, 32, 64, 1, 1, 1, 0, 0, 0],
  [1, 64, 64, 3, 1, 1, 0, 0, 0],
  [2, 64, 64, 1, 1, 1, 1, 0, 0],
  [1, 64, 64, 3, 2, 1, 0, 0, 0],
  [2, 64, 128, 1, 1, 1, 0, 0, 0],
  [1, 128, 128, 3, 1, 1, 0, 0, 0],
  [2, 128, 128, 1, 1, 1, 1, 0, 0],
  [1, 128, 128, 3, 1, 1, 0, 0, 0],
  [2, 128, 128, 1, 1, 1, 1, 0, 0],
  [1, 128, 128, 3, 2, 1, 0, 0, 0],
  [2, 128, 256, 1, 1, 1, 0, 0, 0],
  [1, 256, 256, 3, 1, 1, 0, 0, 0],
  [2, 256, 256, 1, 1, 1, 1, 0, 0],
  [1, 256, 256, 3, 1, 1, 0, 0, 0],
  [2, 256, 256, 1, 1, 1, 1, 0, 0],
  [1, 256, 256, 3, 1, 1, 0, 0, 0],
  [2, 256, 256, 1, 1, 1, 1, 0, 0],
  [1, 256, 256, 3, 1, 1, 0, 0, 0],
  [2, 256, 384, 1, 1, 1, 0, 0, 0],
  [1, 384, 384, 3, 1, 1, 0, 0, 0],
  [2, 384, 384, 1, 1, 1, 1, 0, 0],
  [1, 384, 384, 3, 1, 1, 0, 0, 0],
  [2, 384, 384, 1, 1, 1, 1, 0, 0],
  [1, 384, 384, 3, 1, 1, 0, 0, 0],
  [2, 384, 384, 1, 1, 1, 1, 0, 0],
  [1, 384, 384, 3, 1, 1, 0, 0, 0],
  [2, 384, 256, 1, 1, 1, 0, 0, 1],
  [1, 256, 256, 3, 1, 1, 0, 1, 2],
  [2, 256, 128, 1, 1, 1, 0, 2, 2],
  [2, 128, 8, 1, 1, 0, 0, 2, 2],
  [4, 8, 4, 0, 0, 2, 0, 2, 4],
  [3, 256, 4, 0, 0, 0, 0, 1, 3],
];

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

const pythonHasNumpy = (): boolean =>
  spawnSync("python3", ["-B", "-c", "import numpy"], { stdio: "ignore" }).status === 0;

const bitsToFloat32 = (bits: ReadonlyArray<number>): Float32Array => {
  const buf = new ArrayBuffer(bits.length * 4);
  const view = new DataView(buf);
  for (let idx = 0; idx < bits.length; idx += 1) {
    view.setUint32(idx * 4, bits[idx] ?? 0, true);
  }
  return new Float32Array(buf);
};

const nextLcg = (state: number): number => (Math.imul(state, 1664525) + 1013904223) >>> 0;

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

const buildDeterministicSignSpotterSkvm = (): Effect.Effect<Uint8Array, never, Digest.Digest> => {
  let state = 0x1337c0de;
  const layers: Array<SyntheticLayer> = [];

  for (const [
    op,
    inChannels,
    outChannels,
    kernel,
    stride,
    activation,
    flags,
    inputSlot,
    outputSlot,
  ] of signSpotterSpecs) {
    const wCount = op === 1 ? outChannels * 9 : op === 2 || op === 3 ? outChannels * inChannels : 0;
    const weights: Array<number> = [];
    for (let idx = 0; idx < wCount; idx += 1) {
      state = nextLcg(state);
      weights.push(((state >>> 24) % 255) - 127);
    }
    const scales: Array<number> = [];
    const bias: Array<number> = [];
    if (wCount > 0) {
      for (let idx = 0; idx < outChannels; idx += 1) {
        state = nextLcg(state);
        scales.push((((state >>> 24) % 16) + 1) / 4096);
      }
      for (let idx = 0; idx < outChannels; idx += 1) {
        state = nextLcg(state);
        bias.push((((state >>> 24) % 33) - 16) / 128);
      }
    }
    layers.push({
      op,
      activation,
      stride,
      flags,
      inChannels,
      outChannels,
      kernelH: kernel,
      kernelW: kernel,
      inputSlot,
      outputSlot,
      weights,
      scales,
      bias,
    });
  }

  return buildSyntheticSkvm(512, 512, 16, layers);
};

const buildDeterministicInput64x64 = (): Float32Array => {
  let state = 0xcafebabe;
  const out = new Float32Array(3 * 64 * 64);
  for (let idx = 0; idx < out.length; idx += 1) {
    state = nextLcg(state);
    out[idx] = ((state >>> 24) & 0xff) / 256;
  }
  return out;
};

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
