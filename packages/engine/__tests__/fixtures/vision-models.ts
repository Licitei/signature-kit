import { Effect } from "effect";
import { Digest } from "effect/crypto";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";

export const goldenSignSpotterSha256 =
  "7fe4488ba2a20019dee5ef77f8f89a0f73ffd171589374e9959b71c0516d8034";

export const goldenDetMapBits: ReadonlyArray<number> = [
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

export const goldenOrientBits: ReadonlyArray<number> = [
  0xbe51a5d4, 0x3e713824, 0x3d00049f, 0x3d0d3ef6,
];

export const signSpotterSpecs: ReadonlyArray<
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

export const parityPyScript = `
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

export const pythonHasNumpy = (): boolean =>
  spawnSync("python3", ["-B", "-c", "import numpy"], { stdio: "ignore" }).status === 0;

export const bitsToFloat32 = (bits: ReadonlyArray<number>): Float32Array =>
  new Float32Array(Uint32Array.from(bits).buffer);

export const nextLcg = (state: number): number => (Math.imul(state, 1664525) + 1013904223) >>> 0;

export const lcgStates = (seed: number, count: number): ReadonlyArray<number> =>
  Array.from({ length: count }).reduce<Array<number>>((states) => {
    states.push(nextLcg(states.at(-1) ?? seed));
    return states;
  }, []);

export const maxAbsDiff = (actual: Float32Array, expected: Float32Array): number =>
  expected.reduce((max, value, idx) => {
    const diff = Math.abs((actual[idx] ?? 0) - value);
    return diff > max ? diff : max;
  }, 0);

export const appendPayloadSection = (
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

export const appendLayerPayload = (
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

export const readFloat32File = (filePath: string): Float32Array => {
  const buf = readFileSync(filePath);
  const copy = new Uint8Array(new ArrayBuffer(buf.byteLength));
  copy.set(buf);
  return new Float32Array(copy.buffer);
};

export const padTo16 = (bytes: Array<number>): void => {
  bytes.push(...Array.from({ length: (16 - (bytes.length % 16)) % 16 }, () => 0));
};

export const pushU16 = (bytes: Array<number>, value: number): void => {
  bytes.push(value & 0xff, (value >>> 8) & 0xff);
};

export const pushU32 = (bytes: Array<number>, value: number): void => {
  bytes.push(value & 0xff, (value >>> 8) & 0xff, (value >>> 16) & 0xff, (value >>> 24) & 0xff);
};

export const pushF32 = (bytes: Array<number>, value: number): void => {
  const buf = new ArrayBuffer(4);
  const view = new DataView(buf);
  view.setFloat32(0, value, true);
  const raw = new Uint8Array(buf);
  bytes.push(raw[0] ?? 0, raw[1] ?? 0, raw[2] ?? 0, raw[3] ?? 0);
};

export type SyntheticLayer = {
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

export const buildSyntheticSkvm = (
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

export const buildDeterministicSignSpotterSkvm = (): Effect.Effect<
  Uint8Array,
  never,
  Digest.Digest
> => {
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

export const buildDeterministicInput64x64 = (): Float32Array =>
  Float32Array.from(lcgStates(0xcafebabe, 3 * 64 * 64), (state) => ((state >>> 24) & 0xff) / 256);

export const buildPlacementAwareMiniatureModel = (): Effect.Effect<
  Uint8Array,
  never,
  Digest.Digest
> =>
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

const uleb = (value: number): ReadonlyArray<number> =>
  value < 0x80 ? [value] : [(value & 0x7f) | 0x80, ...uleb(value >>> 7)];

const sleb = (value: number): ReadonlyArray<number> => {
  const byte = value & 0x7f;
  const rest = value >> 7;
  const done = (rest === 0 && (byte & 0x40) === 0) || (rest === -1 && (byte & 0x40) !== 0);
  return done ? [byte] : [byte | 0x80, ...sleb(rest)];
};

const vector = (items: ReadonlyArray<ReadonlyArray<number>>): ReadonlyArray<number> => [
  ...uleb(items.length),
  ...items.flat(),
];

const section = (id: number, bytes: ReadonlyArray<number>): ReadonlyArray<number> => [
  id,
  ...uleb(bytes.length),
  ...bytes,
];

const wasmName = (name: string): ReadonlyArray<number> => {
  const bytes = new TextEncoder().encode(name);
  return [...uleb(bytes.length), ...bytes];
};

const i32 = (value: number): ReadonlyArray<number> => [0x41, ...sleb(value)];

export type StubFunction = {
  readonly name: string;
  readonly params: number;
  readonly returns: boolean;
  readonly body: ReadonlyArray<number>;
};

export const visionStubFunctions = (
  overrides: Partial<Record<string, StubFunction>> = {},
): ReadonlyArray<StubFunction> =>
  [
    {
      name: "vision_alloc",
      params: 1,
      returns: true,
      body: [0x23, 0x00, 0x04, 0x7f, ...i32(0), 0x05, ...i32(1), 0x24, 0x00, ...i32(1024), 0x0b],
    },
    { name: "vision_dealloc", params: 2, returns: false, body: [...i32(0), 0x24, 0x00] },
    { name: "vision_load", params: 2, returns: true, body: i32(1) },
    { name: "vision_free", params: 1, returns: true, body: i32(0) },
    {
      name: "vision_infer_rgba",
      params: 8,
      returns: true,
      body: [
        0x20,
        0x01,
        ...i32(7),
        0x46,
        0x04,
        0x40,
        0x00,
        0x0b,
        0x20,
        0x01,
        ...i32(5),
        0x46,
        0x04,
        0x40,
        ...i32(-3),
        0x0f,
        0x0b,
        ...i32(0),
      ],
    },
    { name: "vision_result_ptr", params: 0, returns: true, body: i32(4096) },
    { name: "vision_result_len", params: 0, returns: true, body: i32(12) },
  ].map((fn) => overrides[fn.name] ?? fn);

export const buildVisionStubWasm = (functions: ReadonlyArray<StubFunction>): Uint8Array =>
  Uint8Array.from([
    0x00,
    0x61,
    0x73,
    0x6d,
    0x01,
    0x00,
    0x00,
    0x00,
    ...section(
      1,
      vector(
        functions.map((fn) => [
          0x60,
          ...vector(Array.from({ length: fn.params }, () => [0x7f])),
          ...vector(fn.returns ? [[0x7f]] : []),
        ]),
      ),
    ),
    ...section(3, vector(functions.map((_, index) => uleb(index)))),
    ...section(5, vector([[0x00, 0x01]])),
    ...section(6, vector([[0x7f, 0x01, ...i32(0), 0x0b]])),
    ...section(
      7,
      vector([
        [...wasmName("memory"), 0x02, 0x00],
        ...functions.map((fn, index) => [...wasmName(fn.name), 0x00, ...uleb(index)]),
      ]),
    ),
    ...section(
      10,
      vector(
        functions.map((fn) => {
          const body = [0x00, ...fn.body, 0x0b];
          return [...uleb(body.length), ...body];
        }),
      ),
    ),
  ]);
