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
  inferSkvmSlotChwCpu,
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
  packInt8WeightsToU32,
  packPwConvUniforms,
  pwconv1x1Dot4I8Wgsl,
  pwconv1x1Wgsl,
  WGSL_FEATURE_PACKED_4X8_INTEGER_DOT_PRODUCT,
} from "../src/vision-wgsl.js";
import type { WebGpuBuffer, WebGpuProvider } from "../src/vision-wgsl.js";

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

const bitsToFloat32 = (bits: ReadonlyArray<number>): Float32Array =>
  new Float32Array(Uint32Array.from(bits).buffer);

const nextLcg = (state: number): number => (Math.imul(state, 1664525) + 1013904223) >>> 0;

const lcgStates = (seed: number, count: number): ReadonlyArray<number> =>
  Array.from({ length: count }).reduce<Array<number>>((states) => {
    states.push(nextLcg(states.at(-1) ?? seed));
    return states;
  }, []);

const maxAbsDiff = (actual: Float32Array, expected: Float32Array): number =>
  expected.reduce((max, value, idx) => {
    const diff = Math.abs((actual[idx] ?? 0) - value);
    return diff > max ? diff : max;
  }, 0);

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

const readFloat32File = (filePath: string): Float32Array => {
  const buf = readFileSync(filePath);
  const copy = new Uint8Array(new ArrayBuffer(buf.byteLength));
  copy.set(buf);
  return new Float32Array(copy.buffer);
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

const buildDeterministicSignSpotterSkvm = (): Effect.Effect<Uint8Array, never, Digest.Digest> => {
  const layers: Array<SyntheticLayer> = [];

  signSpotterSpecs.reduce(
    (
      seed,
      [op, inChannels, outChannels, kernel, stride, activation, flags, inputSlot, outputSlot],
    ) => {
      const wCount =
        op === 1 ? outChannels * 9 : op === 2 || op === 3 ? outChannels * inChannels : 0;
      const states = lcgStates(seed, wCount > 0 ? wCount + outChannels * 2 : 0);
      const weights = states.slice(0, wCount).map((state) => ((state >>> 24) % 255) - 127);
      const scales = states
        .slice(wCount, wCount + outChannels)
        .map((state) => (((state >>> 24) % 16) + 1) / 4096);
      const bias = states
        .slice(wCount + outChannels)
        .map((state) => (((state >>> 24) % 33) - 16) / 128);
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
      return states.at(-1) ?? seed;
    },
    0x1337c0de,
  );

  return buildSyntheticSkvm(512, 512, 16, layers);
};

const buildDeterministicInput64x64 = (): Float32Array =>
  Float32Array.from(lcgStates(0xcafebabe, 3 * 64 * 64), (state) => ((state >>> 24) & 0xff) / 256);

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

  it.effect("checks the supplied WASM backend before parsing model bytes in JavaScript", () =>
    Effect.gen(function* () {
      const wasmModule = yield* Effect.promise(() =>
        WebAssembly.compile(Uint8Array.of(0, 97, 115, 109, 1, 0, 0, 0)),
      );
      const failure = yield* Effect.service(VisionDetector).pipe(
        Effect.provide(
          visionDetectorBrowserLayer(new Uint8Array(0), {}, { wasmModule }).pipe(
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
                visionDetectorWebGpuLayer(modelBytes, {}, { gpu: provider }).pipe(
                  Layer.provide(digestLayer),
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
