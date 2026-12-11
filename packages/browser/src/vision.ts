import { Effect, Layer, Match, Option, Schema } from "effect";
import { Digest } from "effect/crypto";

import { OcrPageInputSchema, VisionDetector, VisionError } from "@signature-kit/engine/vision";
import type {
  NormalizedBox,
  OcrPageInput,
  PageOrientation,
  VisionDetection,
  VisionDetectionKind,
  VisionErrorCode,
  VisionOperation,
  VisionPageResult,
} from "@signature-kit/engine/vision";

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
  packPwConvUniforms,
  pwconv1x1Wgsl,
} from "./vision-wgsl.js";
import type {
  WebGpuAdapter,
  WebGpuBuffer,
  WebGpuComputePipeline,
  WebGpuDevice,
  WebGpuProvider,
} from "./vision-wgsl.js";

const SKVM_MAGIC_0 = 0x53;
const SKVM_MAGIC_1 = 0x4b;
const SKVM_MAGIC_2 = 0x56;
const SKVM_MAGIC_3 = 0x4d;
const SKVM_VERSION = 1;
const SKVM_MODEL_KIND_SIGN_SPOTTER_V1 = 1;
const HEADER_SIZE = 48;
const LAYER_DESC_SIZE = 48;
const ALIGN_BYTES = 16;
const SHA256_SIZE = 32;
const LAYER_FLAG_RESIDUAL_ADD = 1;
const NUM_SLOTS = 5;
const SLOT_BACKBONE = 1;
const SLOT_DET_HEAD = 2;
const SLOT_ORIENT_OUT = 3;
const DEFAULT_SCORE_THRESHOLD = 0.35;
const DEFAULT_IOU_THRESHOLD = 0.45;
const DEFAULT_MAX_DETECTIONS = 64;
const MAX_IMAGE_DIM = 16_384;
const INV_255 = 1 / 255;

const VisionCodeValue = {
  modelNotLoaded: "vision.MODEL_NOT_LOADED",
  modelCorrupt: "vision.MODEL_CORRUPT",
  backendUnavailable: "vision.BACKEND_UNAVAILABLE",
  invalidInput: "vision.INVALID_INPUT",
  inferenceFailed: "vision.INFERENCE_FAILED",
  unsupportedFormat: "vision.UNSUPPORTED_FORMAT",
} satisfies Record<string, VisionErrorCode>;

const VisionOperationValue = {
  detectPage: "vision.detectPage",
  loadModel: "vision.loadModel",
} satisfies Record<string, VisionOperation>;

const UnitThreshold = Schema.Finite.check(
  Schema.isGreaterThanOrEqualTo(0),
  Schema.isLessThanOrEqualTo(1),
);
const PositiveInt = Schema.Int.check(Schema.isGreaterThan(0));

export const VisionBackendSelectionSchema = Schema.Literals(["auto", "webgpu", "wasm-cpu"]);
export type VisionBackendSelection = (typeof VisionBackendSelectionSchema)["Type"];

export const VisionDetectorOptionsSchema = Schema.Struct({
  backend: Schema.optional(VisionBackendSelectionSchema),
  scoreThreshold: Schema.optional(UnitThreshold),
  iouThreshold: Schema.optional(UnitThreshold),
  maxDetections: Schema.optional(PositiveInt),
});
export type VisionDetectorOptions = (typeof VisionDetectorOptionsSchema)["Type"];

export const SkvmHeaderSchema = Schema.Struct({
  version: PositiveInt,
  modelKind: PositiveInt,
  inputWidth: PositiveInt,
  inputHeight: PositiveInt,
  inputChannels: PositiveInt,
  numClasses: PositiveInt,
  numOrientations: PositiveInt,
  detStride: PositiveInt,
  numLayers: PositiveInt,
  flags: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
});
export type SkvmHeader = (typeof SkvmHeaderSchema)["Type"];

export const SkvmLayerOpSchema = Schema.Literals([
  "dwconv3x3",
  "pwconv1x1",
  "gapLinear",
  "headDecode",
]);
export type SkvmLayerOp = (typeof SkvmLayerOpSchema)["Type"];

export const SkvmActivationSchema = Schema.Literals(["none", "relu6", "sigmoid"]);
export type SkvmActivation = (typeof SkvmActivationSchema)["Type"];

export type ParsedSkvmLayer = {
  readonly op: SkvmLayerOp;
  readonly activation: SkvmActivation;
  readonly activationCode: number;
  readonly stride: number;
  readonly residual: boolean;
  readonly inChannels: number;
  readonly outChannels: number;
  readonly kernelH: number;
  readonly kernelW: number;
  readonly inputSlot: number;
  readonly outputSlot: number;
  readonly weights: Int8Array;
  readonly scales: Float32Array;
  readonly bias: Float32Array;
};

export type ParsedSkvmModel = {
  readonly header: SkvmHeader;
  readonly layers: ReadonlyArray<ParsedSkvmLayer>;
  readonly sha256: Uint8Array;
};

export type SkvmForwardTensors = {
  readonly backboneShape: readonly [number, number, number];
  readonly detShape: readonly [number, number, number];
  readonly detMap: Float32Array;
  readonly orientLogits: Float32Array;
};

export type VisionBrowserRuntime = {
  readonly gpu?: WebGpuProvider;
  readonly wasmModule?: WebAssembly.Module;
};

type CpuTensor = {
  readonly channels: number;
  readonly height: number;
  readonly width: number;
  readonly data: Float32Array;
};

type SampleTap = {
  readonly first: number;
  readonly second: number;
  readonly weight: number;
};

type DetectionCandidate = {
  readonly classId: number;
  readonly gy: number;
  readonly gx: number;
  readonly detection: VisionDetection;
};

const WasmAlloc = Schema.declare(
  (value): value is (len: number) => number => typeof value === "function",
);
const WasmDealloc = Schema.declare(
  (value): value is (ptr: number, len: number) => void => typeof value === "function",
);
const WasmLoad = Schema.declare(
  (value): value is (ptr: number, len: number) => number => typeof value === "function",
);
const WasmFree = Schema.declare(
  (value): value is (handle: number) => number => typeof value === "function",
);
const WasmInferRgba = Schema.declare(
  (
    value,
  ): value is (
    handle: number,
    width: number,
    height: number,
    rgbaPtr: number,
    rgbaLen: number,
    scoreThresholdMilli: number,
    iouThresholdMilli: number,
    maxDetections: number,
  ) => number => typeof value === "function",
);
const WasmGetter = Schema.declare((value): value is () => number => typeof value === "function");

const WasmVisionBindingsSchema = Schema.Struct({
  memory: Schema.instanceOf(WebAssembly.Memory),
  vision_alloc: WasmAlloc,
  vision_dealloc: WasmDealloc,
  vision_load: WasmLoad,
  vision_free: WasmFree,
  vision_infer_rgba: WasmInferRgba,
  vision_result_ptr: WasmGetter,
  vision_result_len: WasmGetter,
});

type UploadedLayerGpu = {
  readonly layer: ParsedSkvmLayer;
  readonly weightsBuf: WebGpuBuffer | undefined;
  readonly scalesBuf: WebGpuBuffer | undefined;
  readonly biasBuf: WebGpuBuffer | undefined;
};

type WebGpuPipelineBundle = {
  readonly device: WebGpuDevice;
  readonly dwconv: WebGpuComputePipeline;
  readonly pwconv: WebGpuComputePipeline;
  readonly gapLinear: WebGpuComputePipeline;
  readonly headDecode: WebGpuComputePipeline;
  readonly layers: ReadonlyArray<UploadedLayerGpu>;
  readonly ownedBuffers: ReadonlyArray<WebGpuBuffer>;
};

const classIdToKind = (classId: number): VisionDetectionKind | undefined => {
  switch (classId) {
    case 0:
      return "signatureSlot";
    case 1:
      return "existingSignature";
    case 2:
      return "rubricZone";
    case 3:
      return "stampObstacle";
    default:
      return undefined;
  }
};

const orientationFromIndex = (index: number): PageOrientation | undefined => {
  switch (index) {
    case 0:
      return 0;
    case 1:
      return 90;
    case 2:
      return 180;
    case 3:
      return 270;
    default:
      return undefined;
  }
};

const orientationFromDegrees = (degrees: number): PageOrientation | undefined => {
  switch (degrees) {
    case 0:
      return 0;
    case 90:
      return 90;
    case 180:
      return 180;
    case 270:
      return 270;
    default:
      return undefined;
  }
};

const decodeOp = (raw: number): SkvmLayerOp | undefined => {
  switch (raw) {
    case 1:
      return "dwconv3x3";
    case 2:
      return "pwconv1x1";
    case 3:
      return "gapLinear";
    case 4:
      return "headDecode";
    default:
      return undefined;
  }
};

const decodeActivation = (raw: number): SkvmActivation | undefined => {
  switch (raw) {
    case 0:
      return "none";
    case 1:
      return "relu6";
    case 2:
      return "sigmoid";
    default:
      return undefined;
  }
};

const sigmoid = (x: number): number => 1 / (1 + Math.exp(-x));

const bytesEqual = (left: Uint8Array, right: Uint8Array): boolean => {
  if (left.byteLength !== right.byteLength) return false;
  let diff = 0;
  for (let index = 0; index < left.byteLength; index += 1) {
    diff |= (left[index] ?? 0) ^ (right[index] ?? 0);
  }
  return diff === 0;
};

const copyToArrayBuffer = (bytes: Uint8Array): Uint8Array<ArrayBuffer> => {
  const copy = new Uint8Array(new ArrayBuffer(bytes.byteLength));
  copy.set(bytes);
  return copy;
};

const readAlignedI8 = (
  body: Uint8Array,
  offset: number,
  count: number,
  tableEnd: number,
): Int8Array | undefined => {
  if (offset % ALIGN_BYTES !== 0 || offset < tableEnd || offset + count > body.byteLength) {
    return undefined;
  }
  const out = new Int8Array(count);
  for (let index = 0; index < count; index += 1) {
    const raw = body[offset + index] ?? 0;
    out[index] = raw >= 128 ? raw - 256 : raw;
  }
  return out;
};

const readAlignedF32 = (
  view: DataView,
  bodyLen: number,
  offset: number,
  count: number,
  tableEnd: number,
): Float32Array | undefined => {
  const byteLen = count * 4;
  if (offset % ALIGN_BYTES !== 0 || offset < tableEnd || offset + byteLen > bodyLen) {
    return undefined;
  }
  const out = new Float32Array(count);
  for (let index = 0; index < count; index += 1) {
    const val = view.getFloat32(offset + index * 4, true);
    if (!Number.isFinite(val)) return undefined;
    out[index] = val;
  }
  return out;
};

const expectedWeightsCount = (
  op: SkvmLayerOp,
  inChannels: number,
  outChannels: number,
  kernelH: number,
  kernelW: number,
  stride: number,
): number | undefined =>
  Match.value(op).pipe(
    Match.when("headDecode", () => 0),
    Match.when("dwconv3x3", () =>
      inChannels > 0 && inChannels === outChannels && kernelH === 3 && kernelW === 3 && stride > 0
        ? outChannels * 9
        : undefined,
    ),
    Match.when("pwconv1x1", () =>
      inChannels > 0 && outChannels > 0 && kernelH === 1 && kernelW === 1 && stride > 0
        ? outChannels * inChannels
        : undefined,
    ),
    Match.when("gapLinear", () =>
      inChannels > 0 && outChannels > 0 ? outChannels * inChannels : undefined,
    ),
    Match.exhaustive,
  );

export const parseSkvmModel = (
  bytes: Uint8Array,
): Effect.Effect<ParsedSkvmModel, VisionError, Digest.Digest> =>
  Effect.gen(function* () {
    if (bytes.byteLength < HEADER_SIZE + SHA256_SIZE) {
      return yield* new VisionError({
        code: VisionCodeValue.modelCorrupt,
        operation: VisionOperationValue.loadModel,
        reason: "SKVM binary is smaller than the minimum header and SHA-256 footer size.",
      });
    }

    const bodyLen = bytes.byteLength - SHA256_SIZE;
    const body = bytes.subarray(0, bodyLen);
    const footer = bytes.subarray(bodyLen);

    const digestService = yield* Digest.Digest;
    const computed = yield* digestService.digest(Digest.sha256, copyToArrayBuffer(body)).pipe(
      Effect.mapError(
        () =>
          new VisionError({
            code: VisionCodeValue.modelCorrupt,
            operation: VisionOperationValue.loadModel,
            reason: "SHA-256 integrity verification failed to execute.",
          }),
      ),
    );
    if (!bytesEqual(computed, footer)) {
      return yield* new VisionError({
        code: VisionCodeValue.modelCorrupt,
        operation: VisionOperationValue.loadModel,
        reason: "SKVM SHA-256 integrity footer mismatch.",
      });
    }

    if (
      body[0] !== SKVM_MAGIC_0 ||
      body[1] !== SKVM_MAGIC_1 ||
      body[2] !== SKVM_MAGIC_2 ||
      body[3] !== SKVM_MAGIC_3
    ) {
      return yield* new VisionError({
        code: VisionCodeValue.unsupportedFormat,
        operation: VisionOperationValue.loadModel,
        reason: "Invalid SKVM magic header.",
      });
    }

    const view = new DataView(body.buffer, body.byteOffset, body.byteLength);
    const version = view.getUint32(4, true);
    if (version !== SKVM_VERSION) {
      return yield* new VisionError({
        code: VisionCodeValue.unsupportedFormat,
        operation: VisionOperationValue.loadModel,
        reason: `Unsupported SKVM format version ${version}.`,
      });
    }
    const modelKind = view.getUint32(8, true);
    if (modelKind !== SKVM_MODEL_KIND_SIGN_SPOTTER_V1) {
      return yield* new VisionError({
        code: VisionCodeValue.unsupportedFormat,
        operation: VisionOperationValue.loadModel,
        reason: `Unsupported SKVM model kind ${modelKind}.`,
      });
    }

    const inputWidth = view.getUint32(12, true);
    const inputHeight = view.getUint32(16, true);
    const inputChannels = view.getUint32(20, true);
    const numClasses = view.getUint32(24, true);
    const numOrientations = view.getUint32(28, true);
    const detStride = view.getUint32(32, true);
    const numLayers = view.getUint32(36, true);
    const flags = view.getUint32(40, true);
    const reserved = view.getUint32(44, true);

    if (
      reserved !== 0 ||
      inputWidth === 0 ||
      inputHeight === 0 ||
      inputChannels !== 3 ||
      numClasses === 0 ||
      numOrientations !== 4 ||
      detStride === 0 ||
      numLayers === 0
    ) {
      return yield* new VisionError({
        code: VisionCodeValue.modelCorrupt,
        operation: VisionOperationValue.loadModel,
        reason: "Invalid SKVM header dimensions, counts, or reserved field.",
      });
    }

    const tableEnd = HEADER_SIZE + numLayers * LAYER_DESC_SIZE;
    if (tableEnd > bodyLen) {
      return yield* new VisionError({
        code: VisionCodeValue.modelCorrupt,
        operation: VisionOperationValue.loadModel,
        reason: "SKVM binary truncated inside the layer descriptor table.",
      });
    }

    const layers: Array<ParsedSkvmLayer> = [];
    for (let index = 0; index < numLayers; index += 1) {
      const off = HEADER_SIZE + index * LAYER_DESC_SIZE;
      const opRaw = view.getUint8(off);
      const actRaw = view.getUint8(off + 1);
      const stride = view.getUint8(off + 2);
      const layerFlags = view.getUint8(off + 3);
      const inChannels = view.getUint16(off + 4, true);
      const outChannels = view.getUint16(off + 6, true);
      const kernelH = view.getUint16(off + 8, true);
      const kernelW = view.getUint16(off + 10, true);
      const wOff = view.getUint32(off + 12, true);
      const wLen = view.getUint32(off + 16, true);
      const sOff = view.getUint32(off + 20, true);
      const sLen = view.getUint32(off + 24, true);
      const bOff = view.getUint32(off + 28, true);
      const bLen = view.getUint32(off + 32, true);
      const inputSlot = view.getUint32(off + 36, true);
      const outputSlot = view.getUint32(off + 40, true);
      const layerReserved = view.getUint32(off + 44, true);

      const op = decodeOp(opRaw);
      const activation = decodeActivation(actRaw);
      if (op === undefined || activation === undefined) {
        return yield* new VisionError({
          code: VisionCodeValue.unsupportedFormat,
          operation: VisionOperationValue.loadModel,
          reason: `Unsupported op or activation at layer ${index}.`,
        });
      }
      if (layerReserved !== 0 || inputSlot >= NUM_SLOTS || outputSlot >= NUM_SLOTS) {
        return yield* new VisionError({
          code: VisionCodeValue.modelCorrupt,
          operation: VisionOperationValue.loadModel,
          reason: `Invalid descriptor metadata at layer ${index}.`,
        });
      }

      const expectedW = expectedWeightsCount(op, inChannels, outChannels, kernelH, kernelW, stride);
      if (expectedW === undefined) {
        return yield* new VisionError({
          code: VisionCodeValue.modelCorrupt,
          operation: VisionOperationValue.loadModel,
          reason: `Invalid layer geometry at layer ${index}.`,
        });
      }

      let weights: Int8Array;
      let scales: Float32Array;
      let bias: Float32Array;

      if (op === "headDecode") {
        if (wLen !== 0 || sLen !== 0 || bLen !== 0) {
          return yield* new VisionError({
            code: VisionCodeValue.modelCorrupt,
            operation: VisionOperationValue.loadModel,
            reason: `Unexpected weights on head_decode layer ${index}.`,
          });
        }
        weights = new Int8Array(0);
        scales = new Float32Array(0);
        bias = new Float32Array(0);
      } else {
        if (wLen !== expectedW || sLen !== outChannels || bLen !== outChannels) {
          return yield* new VisionError({
            code: VisionCodeValue.modelCorrupt,
            operation: VisionOperationValue.loadModel,
            reason: `Tensor payload length mismatch at layer ${index}.`,
          });
        }
        const parsedWeights = readAlignedI8(body, wOff, wLen, tableEnd);
        const parsedScales = readAlignedF32(view, bodyLen, sOff, sLen, tableEnd);
        const parsedBias = readAlignedF32(view, bodyLen, bOff, bLen, tableEnd);
        if (parsedWeights === undefined || parsedScales === undefined || parsedBias === undefined) {
          return yield* new VisionError({
            code: VisionCodeValue.modelCorrupt,
            operation: VisionOperationValue.loadModel,
            reason: `Unaligned, out-of-bounds, or non-finite tensor payload at layer ${index}.`,
          });
        }
        weights = parsedWeights;
        scales = parsedScales;
        bias = parsedBias;
      }

      layers.push({
        op,
        activation,
        activationCode: actRaw,
        stride,
        residual: (layerFlags & LAYER_FLAG_RESIDUAL_ADD) !== 0,
        inChannels,
        outChannels,
        kernelH,
        kernelW,
        inputSlot,
        outputSlot,
        weights,
        scales,
        bias,
      });
    }

    return {
      header: {
        version,
        modelKind,
        inputWidth,
        inputHeight,
        inputChannels,
        numClasses,
        numOrientations,
        detStride,
        numLayers,
        flags,
      },
      layers,
      sha256: new Uint8Array(computed),
    };
  });

const buildAxisTaps = (srcLen: number, dstLen: number): ReadonlyArray<SampleTap> | undefined => {
  if (srcLen <= 0 || dstLen <= 0 || srcLen > MAX_IMAGE_DIM || dstLen > MAX_IMAGE_DIM) {
    return undefined;
  }
  const denom = dstLen * 2;
  const maxIdx = srcLen - 1;
  const taps: Array<SampleTap> = [];
  for (let dstIdx = 0; dstIdx < dstLen; dstIdx += 1) {
    const num = (dstIdx * 2 + 1) * srcLen;
    if (num <= dstLen) {
      taps.push({ first: 0, second: 0, weight: 0 });
      continue;
    }
    const shifted = num - dstLen;
    const baseIdx = Math.floor(shifted / denom);
    if (baseIdx >= maxIdx) {
      taps.push({ first: maxIdx, second: maxIdx, weight: 0 });
      continue;
    }
    const rem = shifted % denom;
    taps.push({ first: baseIdx, second: baseIdx + 1, weight: Math.fround(rem / denom) });
  }
  return taps;
};

export const resizeRgbaToChw = (
  rgba: Uint8Array,
  srcW: number,
  srcH: number,
  dstW: number,
  dstH: number,
): Effect.Effect<Float32Array<ArrayBuffer>, VisionError> => {
  if (rgba.byteLength !== srcW * srcH * 4) {
    return Effect.fail(
      new VisionError({
        code: VisionCodeValue.invalidInput,
        operation: VisionOperationValue.detectPage,
        reason: "RGBA buffer byte length does not match width * height * 4.",
      }),
    );
  }
  const yTaps = buildAxisTaps(srcH, dstH);
  const xTaps = buildAxisTaps(srcW, dstW);
  if (yTaps === undefined || xTaps === undefined) {
    return Effect.fail(
      new VisionError({
        code: VisionCodeValue.invalidInput,
        operation: VisionOperationValue.detectPage,
        reason: "Image dimensions are outside supported bounds.",
      }),
    );
  }

  const planeLen = dstW * dstH;
  const out = new Float32Array(new ArrayBuffer(planeLen * 3 * 4));
  const rowStride = srcW * 4;

  for (let dy = 0; dy < dstH; dy += 1) {
    const yTap = yTaps[dy];
    if (yTap === undefined) continue;
    const row0 = yTap.first * rowStride;
    const row1 = yTap.second * rowStride;
    const wy1 = yTap.weight;
    const wy0 = 1 - wy1;
    const dstRow = dy * dstW;

    for (let dx = 0; dx < dstW; dx += 1) {
      const xTap = xTaps[dx];
      if (xTap === undefined) continue;
      const col0 = xTap.first * 4;
      const col1 = xTap.second * 4;
      const wx1 = xTap.weight;
      const wx0 = 1 - wx1;
      const w00 = wy0 * wx0;
      const w01 = wy0 * wx1;
      const w10 = wy1 * wx0;
      const w11 = wy1 * wx1;

      const p00 = row0 + col0;
      const p01 = row0 + col1;
      const p10 = row1 + col0;
      const p11 = row1 + col1;
      const dstIdx = dstRow + dx;

      for (let ch = 0; ch < 3; ch += 1) {
        const val =
          ((rgba[p00 + ch] ?? 0) * w00 +
            (rgba[p01 + ch] ?? 0) * w01 +
            (rgba[p10 + ch] ?? 0) * w10 +
            (rgba[p11 + ch] ?? 0) * w11) *
          INV_255;
        out[ch * planeLen + dstIdx] = val;
      }
    }
  }

  return Effect.succeed(out);
};

const runDwConvCpu = (input: CpuTensor, layer: ParsedSkvmLayer): CpuTensor => {
  const { channels, height: inH, width: inW, data: inData } = input;
  const stride = layer.stride;
  const outH = Math.ceil(inH / stride);
  const outW = Math.ceil(inW / stride);
  const inPlane = inH * inW;
  const outPlane = outH * outW;
  const outData = new Float32Array(channels * outPlane);
  const kernel = new Float32Array(9);

  for (let c = 0; c < channels; c += 1) {
    const scaleC = layer.scales[c] ?? 0;
    const biasC = layer.bias[c] ?? 0;
    const wBase = c * 9;
    for (let k = 0; k < 9; k += 1) {
      kernel[k] = (layer.weights[wBase + k] ?? 0) * scaleC;
    }
    const inOff = c * inPlane;
    const outOff = c * outPlane;

    for (let oy = 0; oy < outH; oy += 1) {
      const baseY = oy * stride;
      const outRow = outOff + oy * outW;
      for (let ox = 0; ox < outW; ox += 1) {
        const baseX = ox * stride;
        let acc = biasC;
        for (let ky = 0; ky < 3; ky += 1) {
          const iy = baseY + ky - 1;
          if (iy < 0 || iy >= inH) continue;
          const inRow = inOff + iy * inW;
          const kRow = ky * 3;
          for (let kx = 0; kx < 3; kx += 1) {
            const ix = baseX + kx - 1;
            if (ix < 0 || ix >= inW) continue;
            acc += (inData[inRow + ix] ?? 0) * (kernel[kRow + kx] ?? 0);
          }
        }
        outData[outRow + ox] = acc;
      }
    }
  }

  return { channels, height: outH, width: outW, data: outData };
};

const runPwConvCpu = (input: CpuTensor, layer: ParsedSkvmLayer): CpuTensor => {
  const { channels: inC, height: inH, width: inW, data: inData } = input;
  const outC = layer.outChannels;
  const stride = layer.stride;
  const outH = Math.ceil(inH / stride);
  const outW = Math.ceil(inW / stride);
  const inPlane = inH * inW;
  const outPlane = outH * outW;

  let srcData = inData;
  if (stride > 1) {
    const sub = new Float32Array(inC * outPlane);
    for (let ic = 0; ic < inC; ic += 1) {
      const inOff = ic * inPlane;
      const subOff = ic * outPlane;
      for (let oy = 0; oy < outH; oy += 1) {
        const inRow = inOff + oy * stride * inW;
        const subRow = subOff + oy * outW;
        for (let ox = 0; ox < outW; ox += 1) {
          sub[subRow + ox] = inData[inRow + ox * stride] ?? 0;
        }
      }
    }
    srcData = sub;
  }

  const outData = new Float32Array(outC * outPlane);
  for (let oc = 0; oc < outC; oc += 1) {
    const scaleOc = layer.scales[oc] ?? 0;
    const biasOc = layer.bias[oc] ?? 0;
    const outOff = oc * outPlane;
    const wOff = oc * inC;

    for (let ic = 0; ic < inC; ic += 1) {
      const wf = (layer.weights[wOff + ic] ?? 0) * scaleOc;
      if (wf === 0) continue;
      const srcOff = ic * outPlane;
      for (let idx = 0; idx < outPlane; idx += 1) {
        outData[outOff + idx] = (outData[outOff + idx] ?? 0) + (srcData[srcOff + idx] ?? 0) * wf;
      }
    }

    for (let idx = 0; idx < outPlane; idx += 1) {
      outData[outOff + idx] = (outData[outOff + idx] ?? 0) + biasOc;
    }
  }

  return { channels: outC, height: outH, width: outW, data: outData };
};

const runGapLinearCpu = (input: CpuTensor, layer: ParsedSkvmLayer): CpuTensor => {
  const { channels: inC, height: inH, width: inW, data: inData } = input;
  const outC = layer.outChannels;
  const area = inH * inW;
  const invArea = 1 / area;
  const pooled = new Float32Array(inC);

  for (let ic = 0; ic < inC; ic += 1) {
    const start = ic * area;
    let sum = 0;
    for (let idx = 0; idx < area; idx += 1) {
      sum += inData[start + idx] ?? 0;
    }
    pooled[ic] = sum * invArea;
  }

  const outData = new Float32Array(outC);
  for (let oc = 0; oc < outC; oc += 1) {
    const scaleOc = layer.scales[oc] ?? 0;
    const biasOc = layer.bias[oc] ?? 0;
    const wOff = oc * inC;
    let acc = 0;
    for (let ic = 0; ic < inC; ic += 1) {
      acc += (pooled[ic] ?? 0) * ((layer.weights[wOff + ic] ?? 0) * scaleOc);
    }
    outData[oc] = acc + biasOc;
  }

  return { channels: outC, height: 1, width: 1, data: outData };
};

const applyResidualAndActivationCpu = (
  output: CpuTensor,
  input: CpuTensor,
  layer: ParsedSkvmLayer,
): boolean => {
  if (layer.residual) {
    if (output.data.length !== input.data.length) return false;
    for (let idx = 0; idx < output.data.length; idx += 1) {
      output.data[idx] = (output.data[idx] ?? 0) + (input.data[idx] ?? 0);
    }
  }

  if (layer.activation === "relu6") {
    for (let idx = 0; idx < output.data.length; idx += 1) {
      const val = output.data[idx] ?? 0;
      output.data[idx] = val < 0 ? 0 : val > 6 ? 6 : val;
    }
  } else if (layer.activation === "sigmoid") {
    for (let idx = 0; idx < output.data.length; idx += 1) {
      output.data[idx] = sigmoid(output.data[idx] ?? 0);
    }
  }

  for (let idx = 0; idx < output.data.length; idx += 1) {
    if (!Number.isFinite(output.data[idx] ?? Number.NaN)) return false;
  }
  return true;
};

export const inferSkvmChwCpu = (
  model: ParsedSkvmModel,
  height: number,
  width: number,
  inputChw: Float32Array,
): Effect.Effect<SkvmForwardTensors, VisionError> => {
  const inChannels = model.header.inputChannels;
  if (height <= 0 || width <= 0 || inputChw.length !== inChannels * height * width) {
    return Effect.fail(
      new VisionError({
        code: VisionCodeValue.invalidInput,
        operation: VisionOperationValue.detectPage,
        reason: "CHW input tensor shape does not match model input channels.",
      }),
    );
  }

  const slots: Array<CpuTensor | undefined> = [
    { channels: inChannels, height, width, data: new Float32Array(inputChw) },
    undefined,
    undefined,
    undefined,
    undefined,
  ];

  for (const layer of model.layers) {
    if (layer.op === "headDecode") continue;
    const input = slots[layer.inputSlot];
    if (input === undefined || input.channels !== layer.inChannels) {
      return Effect.fail(
        new VisionError({
          code: VisionCodeValue.inferenceFailed,
          operation: VisionOperationValue.detectPage,
          reason: "Layer input slot is uninitialized or has mismatched channel count.",
        }),
      );
    }

    const out = Match.value(layer.op).pipe(
      Match.when("dwconv3x3", () => runDwConvCpu(input, layer)),
      Match.when("pwconv1x1", () => runPwConvCpu(input, layer)),
      Match.when("gapLinear", () => runGapLinearCpu(input, layer)),
      Match.exhaustive,
    );

    if (!applyResidualAndActivationCpu(out, input, layer)) {
      return Effect.fail(
        new VisionError({
          code: VisionCodeValue.inferenceFailed,
          operation: VisionOperationValue.detectPage,
          reason: "Non-finite activation or residual shape mismatch during CPU inference.",
        }),
      );
    }
    slots[layer.outputSlot] = out;
  }

  const backbone = slots[SLOT_BACKBONE];
  const detTensor = slots[SLOT_DET_HEAD];
  const orientTensor = slots[SLOT_ORIENT_OUT];
  if (backbone === undefined || detTensor === undefined || orientTensor === undefined) {
    return Effect.fail(
      new VisionError({
        code: VisionCodeValue.inferenceFailed,
        operation: VisionOperationValue.detectPage,
        reason: "Required model output slots were not populated.",
      }),
    );
  }

  return Effect.succeed({
    backboneShape: [backbone.channels, backbone.height, backbone.width],
    detShape: [detTensor.channels, detTensor.height, detTensor.width],
    detMap: detTensor.data,
    orientLogits: orientTensor.data,
  });
};

const boxIou = (left: NormalizedBox, right: NormalizedBox): number => {
  const ix0 = Math.max(left[0], right[0]);
  const iy0 = Math.max(left[1], right[1]);
  const ix1 = Math.min(left[2], right[2]);
  const iy1 = Math.min(left[3], right[3]);
  const inter = Math.max(0, ix1 - ix0) * Math.max(0, iy1 - iy0);
  const areaL = Math.max(0, left[2] - left[0]) * Math.max(0, left[3] - left[1]);
  const areaR = Math.max(0, right[2] - right[0]) * Math.max(0, right[3] - right[1]);
  const union = areaL + areaR - inter;
  return union <= 0 ? 0 : inter / union;
};

const applyNms = (
  candidates: Array<DetectionCandidate>,
  iouThreshold: number,
  maxDetections: number,
): ReadonlyArray<VisionDetection> => {
  candidates.sort(
    (left, right) =>
      right.detection.confidence - left.detection.confidence ||
      left.classId - right.classId ||
      left.gy - right.gy ||
      left.gx - right.gx,
  );
  const kept: Array<VisionDetection> = [];
  for (const candidate of candidates) {
    if (kept.length >= maxDetections) break;
    const suppressed = kept.some(
      (existing) =>
        existing.kind === candidate.detection.kind &&
        boxIou(existing.box, candidate.detection.box) > iouThreshold,
    );
    if (!suppressed) kept.push(candidate.detection);
  }
  return kept;
};

const isLocalPeak = (
  detMap: Float32Array,
  planeOff: number,
  gridH: number,
  gridW: number,
  gy: number,
  gx: number,
  centerLogit: number,
): boolean => {
  const yStart = Math.max(0, gy - 1);
  const yEnd = Math.min(gridH - 1, gy + 1);
  const xStart = Math.max(0, gx - 1);
  const xEnd = Math.min(gridW - 1, gx + 1);

  for (let ny = yStart; ny <= yEnd; ny += 1) {
    const rowOff = planeOff + ny * gridW;
    for (let nx = xStart; nx <= xEnd; nx += 1) {
      if (ny === gy && nx === gx) continue;
      if ((detMap[rowOff + nx] ?? Number.NEGATIVE_INFINITY) > centerLogit) return false;
    }
  }
  return true;
};

const clampUnit = (val: number): number => (val < 0 ? 0 : val > 1 ? 1 : val);

export const decodeSkvmDetections = (
  detMap: Float32Array,
  numClasses: number,
  gridH: number,
  gridW: number,
  pageIndex: number,
  options: VisionDetectorOptions = {},
): Effect.Effect<ReadonlyArray<VisionDetection>, VisionError> => {
  const planeLen = gridH * gridW;
  const expectedLen = (numClasses + 4) * planeLen;
  if (gridH <= 0 || gridW <= 0 || detMap.length !== expectedLen) {
    return Effect.fail(
      new VisionError({
        code: VisionCodeValue.inferenceFailed,
        operation: VisionOperationValue.detectPage,
        reason: "Detection map buffer length does not match grid dimensions.",
      }),
    );
  }

  const scoreThreshold = options.scoreThreshold ?? DEFAULT_SCORE_THRESHOLD;
  const iouThreshold = options.iouThreshold ?? DEFAULT_IOU_THRESHOLD;
  const maxDetections = options.maxDetections ?? DEFAULT_MAX_DETECTIONS;

  const dxPlane = numClasses * planeLen;
  const dyPlane = (numClasses + 1) * planeLen;
  const rwPlane = (numClasses + 2) * planeLen;
  const rhPlane = (numClasses + 3) * planeLen;

  const candidates: Array<DetectionCandidate> = [];
  for (let classId = 0; classId < numClasses; classId += 1) {
    const kind = classIdToKind(classId);
    if (kind === undefined) continue;
    const planeOff = classId * planeLen;
    for (let gy = 0; gy < gridH; gy += 1) {
      const rowLocal = gy * gridW;
      for (let gx = 0; gx < gridW; gx += 1) {
        const cell = rowLocal + gx;
        const logit = detMap[planeOff + cell] ?? Number.NEGATIVE_INFINITY;
        const score = sigmoid(logit);
        if (!Number.isFinite(score) || score < scoreThreshold) continue;
        if (!isLocalPeak(detMap, planeOff, gridH, gridW, gy, gx, logit)) continue;

        const dx = sigmoid(detMap[dxPlane + cell] ?? 0);
        const dy = sigmoid(detMap[dyPlane + cell] ?? 0);
        const rw = sigmoid(detMap[rwPlane + cell] ?? 0);
        const rh = sigmoid(detMap[rhPlane + cell] ?? 0);

        const cx = (gx + dx) / gridW;
        const cy = (gy + dy) / gridH;
        const x0 = clampUnit(cx - rw * 0.5);
        const y0 = clampUnit(cy - rh * 0.5);
        const x1 = clampUnit(cx + rw * 0.5);
        const y1 = clampUnit(cy + rh * 0.5);
        if (x1 <= x0 || y1 <= y0) continue;

        candidates.push({
          classId,
          gy,
          gx,
          detection: {
            kind,
            pageIndex,
            box: [x0, y0, x1, y1],
            confidence: clampUnit(score),
          },
        });
      }
    }
  }

  return Effect.succeed(applyNms(candidates, iouThreshold, maxDetections));
};

const decodeGpuCandidates = (
  decodedBuf: Float32Array,
  numClasses: number,
  gridH: number,
  gridW: number,
  pageIndex: number,
  options: VisionDetectorOptions,
): ReadonlyArray<VisionDetection> => {
  const iouThreshold = options.iouThreshold ?? DEFAULT_IOU_THRESHOLD;
  const maxDetections = options.maxDetections ?? DEFAULT_MAX_DETECTIONS;
  const planeLen = gridH * gridW;
  const candidates: Array<DetectionCandidate> = [];

  for (let classId = 0; classId < numClasses; classId += 1) {
    const kind = classIdToKind(classId);
    if (kind === undefined) continue;
    for (let gy = 0; gy < gridH; gy += 1) {
      for (let gx = 0; gx < gridW; gx += 1) {
        const base = (classId * planeLen + gy * gridW + gx) * 5;
        const score = decodedBuf[base] ?? 0;
        if (score <= 0 || !Number.isFinite(score)) continue;
        const x0 = clampUnit(decodedBuf[base + 1] ?? 0);
        const y0 = clampUnit(decodedBuf[base + 2] ?? 0);
        const x1 = clampUnit(decodedBuf[base + 3] ?? 0);
        const y1 = clampUnit(decodedBuf[base + 4] ?? 0);
        if (x1 <= x0 || y1 <= y0) continue;
        candidates.push({
          classId,
          gy,
          gx,
          detection: {
            kind,
            pageIndex,
            box: [x0, y0, x1, y1],
            confidence: clampUnit(score),
          },
        });
      }
    }
  }

  return applyNms(candidates, iouThreshold, maxDetections);
};

export const decodeSkvmOrientation = (
  orientLogits: Float32Array,
): Effect.Effect<
  { readonly orientation: PageOrientation; readonly orientationConfidence: number },
  VisionError
> => {
  if (orientLogits.length !== 4) {
    return Effect.fail(
      new VisionError({
        code: VisionCodeValue.inferenceFailed,
        operation: VisionOperationValue.detectPage,
        reason: "Orientation logits must contain exactly 4 values.",
      }),
    );
  }
  let bestIdx = 0;
  let bestVal = Number.NEGATIVE_INFINITY;
  for (let idx = 0; idx < 4; idx += 1) {
    const logit = orientLogits[idx] ?? Number.NaN;
    if (!Number.isFinite(logit)) {
      return Effect.fail(
        new VisionError({
          code: VisionCodeValue.inferenceFailed,
          operation: VisionOperationValue.detectPage,
          reason: "Orientation logit is not finite.",
        }),
      );
    }
    if (logit > bestVal) {
      bestVal = logit;
      bestIdx = idx;
    }
  }
  let expSum = 0;
  let bestExp = 0;
  for (let idx = 0; idx < 4; idx += 1) {
    const val = Math.exp((orientLogits[idx] ?? 0) - bestVal);
    expSum += val;
    if (idx === bestIdx) bestExp = val;
  }
  const orientation = orientationFromIndex(bestIdx);
  if (orientation === undefined) {
    return Effect.fail(
      new VisionError({
        code: VisionCodeValue.inferenceFailed,
        operation: VisionOperationValue.detectPage,
        reason: "Orientation argmax out of range.",
      }),
    );
  }
  const orientationConfidence =
    expSum > 0 && Number.isFinite(expSum) ? clampUnit(bestExp / expSum) : 0;
  return Effect.succeed({ orientation, orientationConfidence });
};

export const inferSkvmCpu = (
  model: ParsedSkvmModel,
  rawInput: OcrPageInput,
  options: VisionDetectorOptions = {},
): Effect.Effect<VisionPageResult, VisionError> =>
  Effect.gen(function* () {
    const input = yield* Schema.decodeUnknownEffect(OcrPageInputSchema)(rawInput).pipe(
      Effect.mapError(
        () =>
          new VisionError({
            code: VisionCodeValue.invalidInput,
            operation: VisionOperationValue.detectPage,
            reason: "Page image input failed schema validation.",
          }),
      ),
    );
    const chw = yield* resizeRgbaToChw(
      input.rgba,
      input.width,
      input.height,
      model.header.inputWidth,
      model.header.inputHeight,
    );
    const forward = yield* inferSkvmChwCpu(
      model,
      model.header.inputHeight,
      model.header.inputWidth,
      chw,
    );
    const detections = yield* decodeSkvmDetections(
      forward.detMap,
      model.header.numClasses,
      forward.detShape[1],
      forward.detShape[2],
      input.pageIndex,
      options,
    );
    const { orientation, orientationConfidence } = yield* decodeSkvmOrientation(
      forward.orientLogits,
    );
    return {
      pageIndex: input.pageIndex,
      detections,
      orientation,
      orientationConfidence,
      backend: "wasm-cpu",
    };
  });

const acquireWasmCpuDetector = (
  skvmBytes: Uint8Array,
  wasmModule: WebAssembly.Module,
  options: VisionDetectorOptions,
) =>
  Effect.acquireRelease(
    Effect.gen(function* () {
      const instance = yield* Effect.tryPromise({
        try: () => WebAssembly.instantiate(wasmModule, {}),
        catch: () =>
          new VisionError({
            code: VisionCodeValue.backendUnavailable,
            operation: VisionOperationValue.loadModel,
            reason: "Could not instantiate vision.wasm module.",
          }),
      });
      const bindings = yield* Schema.decodeUnknownEffect(WasmVisionBindingsSchema)(
        instance.exports,
      ).pipe(
        Effect.mapError(
          () =>
            new VisionError({
              code: VisionCodeValue.backendUnavailable,
              operation: VisionOperationValue.loadModel,
              reason: "vision.wasm module is missing required C ABI exports.",
            }),
        ),
      );
      const len = skvmBytes.byteLength;
      const ptr = bindings.vision_alloc(len);
      if (ptr === 0) {
        return yield* new VisionError({
          code: VisionCodeValue.inferenceFailed,
          operation: VisionOperationValue.loadModel,
          reason: "vision.wasm allocation failed while loading model.",
        });
      }
      new Uint8Array(bindings.memory.buffer, ptr, len).set(skvmBytes);
      const handle = bindings.vision_load(ptr, len);
      bindings.vision_dealloc(ptr, len);
      if (handle < 1) {
        return yield* new VisionError({
          code: handle === -2 ? VisionCodeValue.unsupportedFormat : VisionCodeValue.modelCorrupt,
          operation: VisionOperationValue.loadModel,
          reason: `vision.wasm rejected model binary with code ${handle}.`,
        });
      }
      return { bindings, handle };
    }),
    ({ bindings, handle }) =>
      Effect.sync(() => {
        bindings.vision_free(handle);
      }),
  ).pipe(
    Effect.map(({ bindings, handle }) =>
      VisionDetector.of({
        detectPage: (rawInput) =>
          Effect.gen(function* () {
            const input = yield* Schema.decodeUnknownEffect(OcrPageInputSchema)(rawInput).pipe(
              Effect.mapError(
                () =>
                  new VisionError({
                    code: VisionCodeValue.invalidInput,
                    operation: VisionOperationValue.detectPage,
                    reason: "Page image input failed schema validation.",
                  }),
              ),
            );
            const expectedLen = input.width * input.height * 4;
            if (input.rgba.byteLength !== expectedLen) {
              return yield* new VisionError({
                code: VisionCodeValue.invalidInput,
                operation: VisionOperationValue.detectPage,
                reason: "RGBA buffer byte length does not match width * height * 4.",
              });
            }
            const ptr = bindings.vision_alloc(expectedLen);
            if (ptr === 0) {
              return yield* new VisionError({
                code: VisionCodeValue.inferenceFailed,
                operation: VisionOperationValue.detectPage,
                reason: "vision.wasm allocation failed for RGBA input.",
              });
            }
            const scoreMilli = Math.round(
              clampUnit(options.scoreThreshold ?? DEFAULT_SCORE_THRESHOLD) * 1000,
            );
            const iouMilli = Math.round(
              clampUnit(options.iouThreshold ?? DEFAULT_IOU_THRESHOLD) * 1000,
            );
            const maxDet = options.maxDetections ?? DEFAULT_MAX_DETECTIONS;
            new Uint8Array(bindings.memory.buffer, ptr, expectedLen).set(input.rgba);
            const status = bindings.vision_infer_rgba(
              handle,
              input.width,
              input.height,
              ptr,
              expectedLen,
              scoreMilli,
              iouMilli,
              maxDet,
            );
            bindings.vision_dealloc(ptr, expectedLen);
            if (status !== 0) {
              return yield* new VisionError({
                code:
                  status === -3 ? VisionCodeValue.invalidInput : VisionCodeValue.inferenceFailed,
                operation: VisionOperationValue.detectPage,
                reason: `vision.wasm inference failed with code ${status}.`,
              });
            }
            const resPtr = bindings.vision_result_ptr();
            const resLen = bindings.vision_result_len();
            if (resLen < 12) {
              return yield* new VisionError({
                code: VisionCodeValue.inferenceFailed,
                operation: VisionOperationValue.detectPage,
                reason: "vision.wasm returned truncated result payload.",
              });
            }
            const view = new DataView(bindings.memory.buffer, resPtr, resLen);
            const orientation = orientationFromDegrees(view.getUint32(0, true));
            if (orientation === undefined) {
              return yield* new VisionError({
                code: VisionCodeValue.inferenceFailed,
                operation: VisionOperationValue.detectPage,
                reason: "vision.wasm returned invalid page orientation.",
              });
            }
            const orientationConfidence = clampUnit(view.getFloat32(4, true));
            const detCount = view.getUint32(8, true);
            const detections: Array<VisionDetection> = [];
            for (let idx = 0; idx < detCount; idx += 1) {
              const base = 12 + idx * 24;
              if (base + 24 > resLen) break;
              const kind = classIdToKind(view.getUint32(base, true));
              if (kind === undefined) continue;
              const confidence = clampUnit(view.getFloat32(base + 4, true));
              const x0 = clampUnit(view.getFloat32(base + 8, true));
              const y0 = clampUnit(view.getFloat32(base + 12, true));
              const x1 = clampUnit(view.getFloat32(base + 16, true));
              const y1 = clampUnit(view.getFloat32(base + 20, true));
              detections.push({
                kind,
                pageIndex: input.pageIndex,
                box: [x0, y0, x1, y1],
                confidence,
              });
            }
            return {
              pageIndex: input.pageIndex,
              detections,
              orientation,
              orientationConfidence,
              backend: "wasm-cpu",
            };
          }),
      }),
    ),
  );

const isWebGpuProvider = (value: unknown): value is WebGpuProvider =>
  typeof value === "object" &&
  value !== null &&
  "requestAdapter" in value &&
  typeof value.requestAdapter === "function";

const detectGlobalWebGpu = (): Option.Option<WebGpuProvider> => {
  const nav: unknown = typeof navigator === "object" ? navigator : undefined;
  if (typeof nav !== "object" || nav === null || !("gpu" in nav)) {
    return Option.none();
  }
  const candidate: unknown = nav.gpu;
  return isWebGpuProvider(candidate) ? Option.some(candidate) : Option.none();
};

const alignedBufferSize = (byteLen: number): number => Math.max(4, Math.ceil(byteLen / 4) * 4);

const uploadFloat32StorageBuffer = (
  device: WebGpuDevice,
  data: Float32Array<ArrayBuffer>,
): WebGpuBuffer => {
  const buffer = device.createBuffer({
    size: alignedBufferSize(data.byteLength),
    usage: GPU_BUFFER_USAGE_STORAGE | GPU_BUFFER_USAGE_COPY_DST,
  });
  device.queue.writeBuffer(buffer, 0, data);
  return buffer;
};

const unpackInt8ToFloat32 = (weights: Int8Array): Float32Array<ArrayBuffer> => {
  const out = new Float32Array(new ArrayBuffer(weights.length * 4));
  for (let idx = 0; idx < weights.length; idx += 1) {
    out[idx] = weights[idx] ?? 0;
  }
  return out;
};

const copyFloat32ArrayBuffer = (src: Float32Array): Float32Array<ArrayBuffer> => {
  const out = new Float32Array(new ArrayBuffer(src.length * 4));
  out.set(src);
  return out;
};

const acquireWebGpuBundle = (provider: WebGpuProvider, model: ParsedSkvmModel) =>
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

      const ownedBuffers: Array<WebGpuBuffer> = [];
      const setup = yield* Effect.try({
        try: () => {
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
              module: device.createShaderModule({ code: pwconv1x1Wgsl }),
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

          const uploadedLayers: Array<UploadedLayerGpu> = [];
          for (const layer of model.layers) {
            if (layer.op === "headDecode") {
              uploadedLayers.push({
                layer,
                weightsBuf: undefined,
                scalesBuf: undefined,
                biasBuf: undefined,
              });
              continue;
            }
            const weightsBuf = uploadFloat32StorageBuffer(
              device,
              unpackInt8ToFloat32(layer.weights),
            );
            const scalesBuf = uploadFloat32StorageBuffer(
              device,
              copyFloat32ArrayBuffer(layer.scales),
            );
            const biasBuf = uploadFloat32StorageBuffer(device, copyFloat32ArrayBuffer(layer.bias));
            ownedBuffers.push(weightsBuf, scalesBuf, biasBuf);
            uploadedLayers.push({ layer, weightsBuf, scalesBuf, biasBuf });
          }

          return {
            device,
            dwconv,
            pwconv,
            gapLinear,
            headDecode,
            layers: uploadedLayers,
            ownedBuffers,
          } satisfies WebGpuPipelineBundle;
        },
        catch: () => {
          for (const buf of ownedBuffers) buf.destroy();
          device.destroy();
          return new VisionError({
            code: VisionCodeValue.backendUnavailable,
            operation: VisionOperationValue.loadModel,
            reason: "Failed to compile WebGPU WGSL pipelines or upload model weights.",
          });
        },
      });

      return setup;
    }),
    (bundle) =>
      Effect.sync(() => {
        for (const buf of bundle.ownedBuffers) buf.destroy();
        bundle.device.destroy();
      }),
  );

type GpuSlotTensor = {
  readonly channels: number;
  readonly height: number;
  readonly width: number;
  readonly buffer: WebGpuBuffer;
};

const runWebGpuInference = (
  bundle: WebGpuPipelineBundle,
  model: ParsedSkvmModel,
  rawInput: OcrPageInput,
  options: VisionDetectorOptions,
): Effect.Effect<VisionPageResult, VisionError> =>
  Effect.gen(function* () {
    const input = yield* Schema.decodeUnknownEffect(OcrPageInputSchema)(rawInput).pipe(
      Effect.mapError(
        () =>
          new VisionError({
            code: VisionCodeValue.invalidInput,
            operation: VisionOperationValue.detectPage,
            reason: "Page image input failed schema validation.",
          }),
      ),
    );
    const chw = yield* resizeRgbaToChw(
      input.rgba,
      input.width,
      input.height,
      model.header.inputWidth,
      model.header.inputHeight,
    );

    const scoreThreshold = options.scoreThreshold ?? DEFAULT_SCORE_THRESHOLD;
    const { device } = bundle;

    const readback = yield* Effect.acquireUseRelease(
      Effect.sync((): Array<WebGpuBuffer> => []),
      (transientBuffers) =>
        Effect.gen(function* () {
          const track = (buffer: WebGpuBuffer): WebGpuBuffer => {
            transientBuffers.push(buffer);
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

          const initialBuf = makeStorage(chw.length);
          device.queue.writeBuffer(initialBuf, 0, chw);

          const slots: Array<GpuSlotTensor | undefined> = [
            {
              channels: model.header.inputChannels,
              height: model.header.inputHeight,
              width: model.header.inputWidth,
              buffer: initialBuf,
            },
            undefined,
            undefined,
            undefined,
            undefined,
          ];

          const encoder = device.createCommandEncoder();
          let decodedGpuBuf: WebGpuBuffer | undefined;
          let decodedGridH = 0;
          let decodedGridW = 0;

          for (const uploaded of bundle.layers) {
            const { layer } = uploaded;
            const slotIn = slots[layer.inputSlot];
            if (slotIn === undefined || slotIn.channels !== layer.inChannels) {
              return yield* new VisionError({
                code: VisionCodeValue.inferenceFailed,
                operation: VisionOperationValue.detectPage,
                reason: "WebGPU layer input slot is uninitialized or has mismatched channels.",
              });
            }

            if (layer.op === "headDecode") {
              decodedGridH = slotIn.height;
              decodedGridW = slotIn.width;
              const decodedFloats = model.header.numClasses * decodedGridH * decodedGridW * 5;
              decodedGpuBuf = makeStorage(decodedFloats);
              const uniformBuf = makeUniform(
                packHeadDecodeUniforms(
                  decodedGridH,
                  decodedGridW,
                  model.header.numClasses,
                  scoreThreshold,
                ),
              );
              const bindGroup = device.createBindGroup({
                layout: bundle.headDecode.getBindGroupLayout(0),
                entries: [
                  { binding: 0, resource: { buffer: uniformBuf } },
                  { binding: 1, resource: { buffer: slotIn.buffer } },
                  { binding: 2, resource: { buffer: decodedGpuBuf } },
                ],
              });
              const pass = encoder.beginComputePass();
              pass.setPipeline(bundle.headDecode);
              pass.setBindGroup(0, bindGroup);
              pass.dispatchWorkgroups(
                ceilDivWorkgroup(decodedGridW, 8),
                ceilDivWorkgroup(decodedGridH, 8),
                model.header.numClasses,
              );
              pass.end();
              continue;
            }

            if (
              uploaded.weightsBuf === undefined ||
              uploaded.scalesBuf === undefined ||
              uploaded.biasBuf === undefined
            ) {
              return yield* new VisionError({
                code: VisionCodeValue.inferenceFailed,
                operation: VisionOperationValue.detectPage,
                reason: "Missing uploaded GPU weight buffers for parameterized layer.",
              });
            }

            const outH = layer.op === "gapLinear" ? 1 : Math.ceil(slotIn.height / layer.stride);
            const outW = layer.op === "gapLinear" ? 1 : Math.ceil(slotIn.width / layer.stride);
            const outBuf = makeStorage(layer.outChannels * outH * outW);

            const { pipeline, uniformValues, gx, gy, gz } = Match.value(layer.op).pipe(
              Match.when("dwconv3x3", () => ({
                pipeline: bundle.dwconv,
                uniformValues: packDwConvUniforms(
                  slotIn.height,
                  slotIn.width,
                  outH,
                  outW,
                  layer.outChannels,
                  layer.stride,
                  layer.activationCode,
                  layer.residual,
                ),
                gx: ceilDivWorkgroup(outW, 8),
                gy: ceilDivWorkgroup(outH, 8),
                gz: layer.outChannels,
              })),
              Match.when("pwconv1x1", () => ({
                pipeline: bundle.pwconv,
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
                gx: ceilDivWorkgroup(outW, 8),
                gy: ceilDivWorkgroup(outH, 8),
                gz: layer.outChannels,
              })),
              Match.when("gapLinear", () => ({
                pipeline: bundle.gapLinear,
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
                { binding: 2, resource: { buffer: uploaded.weightsBuf } },
                { binding: 3, resource: { buffer: uploaded.scalesBuf } },
                { binding: 4, resource: { buffer: uploaded.biasBuf } },
                { binding: 5, resource: { buffer: outBuf } },
              ],
            });
            const pass = encoder.beginComputePass();
            pass.setPipeline(pipeline);
            pass.setBindGroup(0, bindGroup);
            pass.dispatchWorkgroups(gx, gy, gz);
            pass.end();

            slots[layer.outputSlot] = {
              channels: layer.outChannels,
              height: outH,
              width: outW,
              buffer: outBuf,
            };
          }

          const orientSlot = slots[SLOT_ORIENT_OUT];
          if (decodedGpuBuf === undefined || orientSlot === undefined) {
            return yield* new VisionError({
              code: VisionCodeValue.inferenceFailed,
              operation: VisionOperationValue.detectPage,
              reason: "WebGPU graph did not produce decoded detections or orientation logits.",
            });
          }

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
          encoder.copyBufferToBuffer(decodedGpuBuf, 0, decodedStaging, 0, decodedGpuBuf.size);
          encoder.copyBufferToBuffer(
            orientSlot.buffer,
            0,
            orientStaging,
            0,
            orientSlot.buffer.size,
          );
          device.queue.submit([encoder.finish()]);

          yield* Effect.tryPromise({
            try: async () => {
              await device.queue.onSubmittedWorkDone();
              await decodedStaging.mapAsync(GPU_MAP_MODE_READ);
              await orientStaging.mapAsync(GPU_MAP_MODE_READ);
            },
            catch: () =>
              new VisionError({
                code: VisionCodeValue.inferenceFailed,
                operation: VisionOperationValue.detectPage,
                reason: "WebGPU compute readback failed.",
              }),
          });

          const decodedCopy = new Float32Array(decodedStaging.getMappedRange().slice(0));
          const orientCopy = new Float32Array(orientStaging.getMappedRange().slice(0));
          decodedStaging.unmap();
          orientStaging.unmap();

          return { decodedCopy, orientCopy, decodedGridH, decodedGridW };
        }),
      (transientBuffers) =>
        Effect.sync(() => {
          for (const buf of transientBuffers) buf.destroy();
        }),
    );

    const detections = decodeGpuCandidates(
      readback.decodedCopy,
      model.header.numClasses,
      readback.decodedGridH,
      readback.decodedGridW,
      input.pageIndex,
      options,
    );
    const { orientation, orientationConfidence } = yield* decodeSkvmOrientation(
      readback.orientCopy,
    );

    return {
      pageIndex: input.pageIndex,
      detections,
      orientation,
      orientationConfidence,
      backend: "webgpu",
    };
  });

const makeCpuFallbackDetector = (
  skvmBytes: Uint8Array,
  model: ParsedSkvmModel,
  options: VisionDetectorOptions,
  runtime?: VisionBrowserRuntime,
) =>
  runtime?.wasmModule !== undefined
    ? acquireWasmCpuDetector(skvmBytes, runtime.wasmModule, options)
    : Effect.succeed(
        VisionDetector.of({
          detectPage: (input) => inferSkvmCpu(model, input, options),
        }),
      );

export const visionDetectorCpuLayer = (
  skvmBytes: Uint8Array,
  rawOptions: VisionDetectorOptions = {},
  runtime?: VisionBrowserRuntime,
): Layer.Layer<VisionDetector, VisionError, Digest.Digest> =>
  Layer.effect(
    VisionDetector,
    Effect.gen(function* () {
      const options = yield* Schema.decodeUnknownEffect(VisionDetectorOptionsSchema)(
        rawOptions,
      ).pipe(
        Effect.mapError(
          () =>
            new VisionError({
              code: VisionCodeValue.invalidInput,
              operation: VisionOperationValue.loadModel,
              reason: "Vision detector options failed schema validation.",
            }),
        ),
      );
      const model = yield* parseSkvmModel(skvmBytes);
      return yield* makeCpuFallbackDetector(skvmBytes, model, options, runtime);
    }),
  );

export const visionDetectorWebGpuLayer = (
  skvmBytes: Uint8Array,
  rawOptions: VisionDetectorOptions = {},
  runtime?: VisionBrowserRuntime,
): Layer.Layer<VisionDetector, VisionError, Digest.Digest> =>
  Layer.effect(
    VisionDetector,
    Effect.gen(function* () {
      const options = yield* Schema.decodeUnknownEffect(VisionDetectorOptionsSchema)(
        rawOptions,
      ).pipe(
        Effect.mapError(
          () =>
            new VisionError({
              code: VisionCodeValue.invalidInput,
              operation: VisionOperationValue.loadModel,
              reason: "Vision detector options failed schema validation.",
            }),
        ),
      );
      const model = yield* parseSkvmModel(skvmBytes);
      const provider = runtime?.gpu !== undefined ? Option.some(runtime.gpu) : detectGlobalWebGpu();
      if (Option.isNone(provider)) {
        return yield* new VisionError({
          code: VisionCodeValue.backendUnavailable,
          operation: VisionOperationValue.loadModel,
          reason: "WebGPU is not available in this runtime.",
        });
      }
      const bundle = yield* acquireWebGpuBundle(provider.value, model);
      return VisionDetector.of({
        detectPage: (input) => runWebGpuInference(bundle, model, input, options),
      });
    }),
  );

export const visionDetectorBrowserLayer = (
  skvmBytes: Uint8Array,
  rawOptions: VisionDetectorOptions = {},
  runtime?: VisionBrowserRuntime,
): Layer.Layer<VisionDetector, VisionError, Digest.Digest> =>
  Layer.effect(
    VisionDetector,
    Effect.gen(function* () {
      const options = yield* Schema.decodeUnknownEffect(VisionDetectorOptionsSchema)(
        rawOptions,
      ).pipe(
        Effect.mapError(
          () =>
            new VisionError({
              code: VisionCodeValue.invalidInput,
              operation: VisionOperationValue.loadModel,
              reason: "Vision detector options failed schema validation.",
            }),
        ),
      );
      const model = yield* parseSkvmModel(skvmBytes);
      const requested = options.backend ?? "auto";

      if (requested === "wasm-cpu") {
        return yield* makeCpuFallbackDetector(skvmBytes, model, options, runtime);
      }

      const provider = runtime?.gpu !== undefined ? Option.some(runtime.gpu) : detectGlobalWebGpu();

      if (requested === "webgpu") {
        if (Option.isNone(provider)) {
          return yield* new VisionError({
            code: VisionCodeValue.backendUnavailable,
            operation: VisionOperationValue.loadModel,
            reason: "WebGPU backend was requested but navigator.gpu is unavailable.",
          });
        }
        const bundle = yield* acquireWebGpuBundle(provider.value, model);
        return VisionDetector.of({
          detectPage: (input) => runWebGpuInference(bundle, model, input, options),
        });
      }

      if (Option.isSome(provider)) {
        const gpuAttempt = yield* acquireWebGpuBundle(provider.value, model).pipe(Effect.option);
        if (Option.isSome(gpuAttempt)) {
          return VisionDetector.of({
            detectPage: (input) => runWebGpuInference(gpuAttempt.value, model, input, options),
          });
        }
      }

      return yield* makeCpuFallbackDetector(skvmBytes, model, options, runtime);
    }),
  );
