import { Effect, Layer, Match, Option, Schema, Semaphore } from "effect";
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

const SKVM_MAGIC_0 = 0x53;
const SKVM_MAGIC_1 = 0x4b;
const SKVM_MAGIC_2 = 0x56;
const SKVM_MAGIC_3 = 0x4d;
const SKVM_VERSION = 1;
const SKVM_VERSION_V2 = 2;
const SKVM_MODEL_KIND_SIGN_SPOTTER_V1 = 1;
const SKVM_MODEL_KIND_OCR_REC_V1 = 2;
const SKVM_MODEL_KIND_OCR_DET_V1 = 3;
const HEADER_SIZE = 48;
const LAYER_DESC_SIZE = 48;
const LAYER_DESC_SIZE_V2 = 64;
const ALIGN_BYTES = 16;
const SHA256_SIZE = 32;
const LAYER_FLAG_RESIDUAL_ADD = 1;
const LAYER_FLAG_PREPACKED_NR8_K4 = 2;
const LAYER_FLAG_RESIDUAL_FROM_AUX = 4;
const LAYER_FLAG_EXPLICIT_PAD = 8;
const LAYER_FLAG_INT8_ACT = 16;
const NUM_SLOTS_V1 = 5;
const NUM_SLOTS_V2 = 16;
const SLOT_MAIN = 0;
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
const NonNegativeInt = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0));

export const VisionBackendSelectionSchema = Schema.Literals(["auto", "webgpu", "wasm-cpu"]);
export type VisionBackendSelection = (typeof VisionBackendSelectionSchema)["Type"];

export const VisionDetectorOptionsSchema = Schema.Struct({
  backend: Schema.optional(VisionBackendSelectionSchema),
  scoreThreshold: Schema.optional(UnitThreshold),
  iouThreshold: Schema.optional(UnitThreshold),
  maxDetections: Schema.optional(PositiveInt),
});
export type VisionDetectorOptions = (typeof VisionDetectorOptionsSchema)["Type"];

const SkvmHeaderSchema = Schema.Struct({
  version: PositiveInt,
  modelKind: PositiveInt,
  inputWidth: PositiveInt,
  inputHeight: PositiveInt,
  inputChannels: PositiveInt,
  numClasses: PositiveInt,
  numOrientations: NonNegativeInt,
  detStride: PositiveInt,
  numLayers: PositiveInt,
  flags: NonNegativeInt,
});
type SkvmHeader = (typeof SkvmHeaderSchema)["Type"];

const SkvmLayerOpSchema = Schema.Literals([
  "dwconv3x3",
  "pwconv1x1",
  "gapLinear",
  "headDecode",
  "conv3x3",
  "upsampleNearest2x",
  "upsampleBilinear2xAdd",
  "concat",
  "gap",
  "channelMul",
  "ctcGreedy",
]);
type SkvmLayerOp = (typeof SkvmLayerOpSchema)["Type"];

const SkvmActivationSchema = Schema.Literals([
  "none",
  "relu6",
  "sigmoid",
  "hardswish",
  "hardsigmoid",
  "silu",
]);
type SkvmActivation = (typeof SkvmActivationSchema)["Type"];

type ParsedSkvmLayer = {
  readonly op: SkvmLayerOp;
  readonly activation: SkvmActivation;
  readonly activationCode: number;
  readonly stride: number;
  readonly strideW: number;
  readonly padH: number;
  readonly padW: number;
  readonly groups: number;
  readonly residual: boolean;
  readonly residualFromAux: boolean;
  readonly prepackedNr8K4: boolean;
  readonly useInt8Act: boolean;
  readonly actScale: number;
  readonly actShift: number;
  readonly inChannels: number;
  readonly outChannels: number;
  readonly kernelH: number;
  readonly kernelW: number;
  readonly inputSlot: number;
  readonly outputSlot: number;
  readonly auxSlot: number;
  readonly weights: Int8Array;
  readonly scales: Float32Array;
  readonly bias: Float32Array;
};

type ParsedSkvmModel = {
  readonly header: SkvmHeader;
  readonly layers: ReadonlyArray<ParsedSkvmLayer>;
  readonly sha256: Uint8Array;
};

type SkvmForwardTensors = {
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

type CompiledGpuDispatch = {
  readonly pipeline: WebGpuComputePipeline;
  readonly bindGroup: WebGpuBindGroup;
  readonly gx: number;
  readonly gy: number;
  readonly gz: number;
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
    case 5:
      return "conv3x3";
    case 6:
      return "upsampleNearest2x";
    case 7:
      return "concat";
    case 8:
      return "gap";
    case 9:
      return "channelMul";
    case 10:
      return "upsampleBilinear2xAdd";
    case 12:
      return "ctcGreedy";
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
    case 3:
      return "hardswish";
    case 4:
      return "hardsigmoid";
    case 5:
      return "silu";
    default:
      return undefined;
  }
};

const sigmoid = (x: number): number => 1 / (1 + Math.exp(-x));

const applyActivationScalar = (val: number, activation: SkvmActivation): number =>
  Match.value(activation).pipe(
    Match.when("none", () => val),
    Match.when("relu6", () => (val < 0 ? 0 : val > 6 ? 6 : val)),
    Match.when("sigmoid", () => sigmoid(val)),
    Match.when("hardswish", () => {
      const shifted = val + 3;
      const clamped = shifted < 0 ? 0 : shifted > 6 ? 6 : shifted;
      return val * (clamped / 6);
    }),
    Match.when("hardsigmoid", () => {
      const shifted = val + 3;
      const clamped = shifted < 0 ? 0 : shifted > 6 ? 6 : shifted;
      return clamped / 6;
    }),
    Match.when("silu", () => val * sigmoid(val)),
    Match.exhaustive,
  );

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

const padUp = (value: number, align: number): number => {
  const rem = value % align;
  return rem === 0 ? value : value + (align - rem);
};

const unpackNr8K4ToRowMajor = (packed: Int8Array, outChannels: number, kDim: number): Int8Array => {
  const kBlocks = Math.ceil(kDim / 4);
  const out = new Int8Array(outChannels * kDim);
  for (let oc = 0; oc < outChannels; oc += 1) {
    const nb = Math.floor(oc / 8);
    const nr = oc % 8;
    const dstRow = oc * kDim;
    for (let k = 0; k < kDim; k += 1) {
      const kb = Math.floor(k / 4);
      const kr = k % 4;
      const srcIdx = (nb * kBlocks + kb) * 32 + nr * 4 + kr;
      out[dstRow + k] = packed[srcIdx] ?? 0;
    }
  }
  return out;
};

const isParameterlessOp = (op: SkvmLayerOp): boolean =>
  op === "headDecode" ||
  op === "upsampleNearest2x" ||
  op === "upsampleBilinear2xAdd" ||
  op === "concat" ||
  op === "gap" ||
  op === "channelMul" ||
  op === "ctcGreedy";

const expectedWeightsCount = (
  op: SkvmLayerOp,
  version: number,
  inChannels: number,
  outChannels: number,
  kernelH: number,
  kernelW: number,
  strideH: number,
  strideW: number,
  groups: number,
  prepackedNr8K4: boolean,
): number | undefined =>
  Match.value(op).pipe(
    Match.when("headDecode", () => 0),
    Match.when("upsampleNearest2x", () => 0),
    Match.when("upsampleBilinear2xAdd", () => 0),
    Match.when("concat", () => 0),
    Match.when("gap", () => 0),
    Match.when("channelMul", () => 0),
    Match.when("ctcGreedy", () => 0),
    Match.when("dwconv3x3", () => {
      const validKernel =
        version === SKVM_VERSION ? kernelH === 3 && kernelW === 3 : kernelH > 0 && kernelW > 0;
      return inChannels > 0 &&
        inChannels === outChannels &&
        validKernel &&
        strideH > 0 &&
        strideW > 0
        ? outChannels * kernelH * kernelW
        : undefined;
    }),
    Match.when("pwconv1x1", () => {
      if (
        inChannels <= 0 ||
        outChannels <= 0 ||
        kernelH !== 1 ||
        kernelW !== 1 ||
        strideH <= 0 ||
        strideW <= 0
      ) {
        return undefined;
      }
      return prepackedNr8K4
        ? padUp(outChannels, 8) * padUp(inChannels, 4)
        : outChannels * inChannels;
    }),
    Match.when("gapLinear", () => {
      if (inChannels <= 0 || outChannels <= 0) return undefined;
      return prepackedNr8K4
        ? padUp(outChannels, 8) * padUp(inChannels, 4)
        : outChannels * inChannels;
    }),
    Match.when("conv3x3", () => {
      const grp = Math.max(1, groups);
      if (
        inChannels <= 0 ||
        outChannels <= 0 ||
        kernelH <= 0 ||
        kernelW <= 0 ||
        strideH <= 0 ||
        strideW <= 0 ||
        inChannels % grp !== 0 ||
        outChannels % grp !== 0
      ) {
        return undefined;
      }
      const kDim = (inChannels / grp) * kernelH * kernelW;
      return prepackedNr8K4 ? padUp(outChannels, 8) * padUp(kDim, 4) : outChannels * kDim;
    }),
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
    if (version !== SKVM_VERSION && version !== SKVM_VERSION_V2) {
      return yield* new VisionError({
        code: VisionCodeValue.unsupportedFormat,
        operation: VisionOperationValue.loadModel,
        reason: `Unsupported SKVM format version ${version}.`,
      });
    }
    const modelKind = view.getUint32(8, true);
    const kindSupported =
      version === SKVM_VERSION
        ? modelKind === SKVM_MODEL_KIND_SIGN_SPOTTER_V1
        : modelKind === SKVM_MODEL_KIND_SIGN_SPOTTER_V1 ||
          modelKind === SKVM_MODEL_KIND_OCR_REC_V1 ||
          modelKind === SKVM_MODEL_KIND_OCR_DET_V1;
    if (!kindSupported) {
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

    const channelsOk =
      version === SKVM_VERSION ? inputChannels === 3 : inputChannels === 1 || inputChannels === 3;
    const orientOk =
      modelKind === SKVM_MODEL_KIND_SIGN_SPOTTER_V1
        ? numOrientations === 4
        : numOrientations === 0 || numOrientations === 4;

    if (
      reserved !== 0 ||
      inputWidth === 0 ||
      inputHeight === 0 ||
      !channelsOk ||
      numClasses === 0 ||
      !orientOk ||
      detStride === 0 ||
      numLayers === 0
    ) {
      return yield* new VisionError({
        code: VisionCodeValue.modelCorrupt,
        operation: VisionOperationValue.loadModel,
        reason: "Invalid SKVM header dimensions, counts, or reserved field.",
      });
    }

    const descSize = version === SKVM_VERSION_V2 ? LAYER_DESC_SIZE_V2 : LAYER_DESC_SIZE;
    const numSlots = version === SKVM_VERSION_V2 ? NUM_SLOTS_V2 : NUM_SLOTS_V1;
    const tableEnd = HEADER_SIZE + numLayers * descSize;
    if (tableEnd > bodyLen) {
      return yield* new VisionError({
        code: VisionCodeValue.modelCorrupt,
        operation: VisionOperationValue.loadModel,
        reason: "SKVM binary truncated inside the layer descriptor table.",
      });
    }

    const layers: Array<ParsedSkvmLayer> = [];
    for (let index = 0; index < numLayers; index += 1) {
      const off = HEADER_SIZE + index * descSize;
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
      const field44 = view.getUint32(off + 44, true);

      let auxSlot = 0;
      let strideW = stride;
      let padH = Math.floor(kernelH / 2);
      let padW = Math.floor(kernelW / 2);
      let groups = 1;
      let actScale = 1;
      let actShift = 0;

      if (version === SKVM_VERSION_V2) {
        auxSlot = field44;
        const swRaw = view.getUint8(off + 48);
        const phRaw = view.getUint8(off + 49);
        const pwRaw = view.getUint8(off + 50);
        const grpRaw = view.getUint8(off + 51);
        const scaleRaw = view.getFloat32(off + 52, true);
        const shiftRaw = view.getFloat32(off + 56, true);
        const reservedV2 = view.getUint32(off + 60, true);
        if (reservedV2 !== 0 || !Number.isFinite(scaleRaw) || !Number.isFinite(shiftRaw)) {
          return yield* new VisionError({
            code: VisionCodeValue.modelCorrupt,
            operation: VisionOperationValue.loadModel,
            reason: `Invalid SKVM v2 extension descriptor at layer ${index}.`,
          });
        }
        if (swRaw > 0) strideW = swRaw;
        if ((layerFlags & LAYER_FLAG_EXPLICIT_PAD) !== 0) {
          padH = phRaw;
          padW = pwRaw;
        }
        if (grpRaw > 0) groups = grpRaw;
        actScale = scaleRaw === 0 ? 1 : scaleRaw;
        actShift = shiftRaw;
      } else if (field44 !== 0) {
        return yield* new VisionError({
          code: VisionCodeValue.modelCorrupt,
          operation: VisionOperationValue.loadModel,
          reason: `Invalid descriptor metadata at layer ${index}.`,
        });
      }

      const op = decodeOp(opRaw);
      const activation = decodeActivation(actRaw);
      if (op === undefined || activation === undefined) {
        return yield* new VisionError({
          code: VisionCodeValue.unsupportedFormat,
          operation: VisionOperationValue.loadModel,
          reason: `Unsupported op or activation at layer ${index}.`,
        });
      }
      if (inputSlot >= numSlots || outputSlot >= numSlots || auxSlot >= numSlots) {
        return yield* new VisionError({
          code: VisionCodeValue.modelCorrupt,
          operation: VisionOperationValue.loadModel,
          reason: `Buffer slot out of bounds at layer ${index}.`,
        });
      }

      const prepackedNr8K4 =
        version === SKVM_VERSION_V2 && (layerFlags & LAYER_FLAG_PREPACKED_NR8_K4) !== 0;
      const expectedW = expectedWeightsCount(
        op,
        version,
        inChannels,
        outChannels,
        kernelH,
        kernelW,
        stride,
        strideW,
        groups,
        prepackedNr8K4,
      );
      if (
        expectedW === undefined ||
        (op === "upsampleBilinear2xAdd" &&
          (version !== SKVM_VERSION_V2 ||
            inChannels === 0 ||
            inChannels !== outChannels ||
            inputSlot === auxSlot ||
            activation !== "none" ||
            layerFlags !== 0 ||
            kernelH !== 0 ||
            kernelW !== 0 ||
            stride !== 0 ||
            strideW !== 0 ||
            groups !== 1 ||
            actScale !== 1 ||
            actShift !== 0))
      ) {
        return yield* new VisionError({
          code: VisionCodeValue.modelCorrupt,
          operation: VisionOperationValue.loadModel,
          reason: `Invalid layer geometry at layer ${index}.`,
        });
      }

      let weights: Int8Array;
      let scales: Float32Array;
      let bias: Float32Array;

      if (isParameterlessOp(op)) {
        if (wLen !== 0 || sLen !== 0 || bLen !== 0) {
          return yield* new VisionError({
            code: VisionCodeValue.modelCorrupt,
            operation: VisionOperationValue.loadModel,
            reason: `Unexpected weights on parameterless layer ${index}.`,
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
        if (prepackedNr8K4 && (op === "pwconv1x1" || op === "gapLinear" || op === "conv3x3")) {
          const kDim =
            op === "conv3x3" ? (inChannels / Math.max(1, groups)) * kernelH * kernelW : inChannels;
          weights = unpackNr8K4ToRowMajor(parsedWeights, outChannels, kDim);
        } else {
          weights = parsedWeights;
        }
        scales = parsedScales;
        bias = parsedBias;
      }

      layers.push({
        op,
        activation,
        activationCode: actRaw,
        stride,
        strideW,
        padH,
        padW,
        groups,
        residual: (layerFlags & LAYER_FLAG_RESIDUAL_ADD) !== 0,
        residualFromAux:
          version === SKVM_VERSION_V2 && (layerFlags & LAYER_FLAG_RESIDUAL_FROM_AUX) !== 0,
        prepackedNr8K4,
        useInt8Act: version === SKVM_VERSION_V2 && (layerFlags & LAYER_FLAG_INT8_ACT) !== 0,
        actScale,
        actShift,
        inChannels,
        outChannels,
        kernelH,
        kernelW,
        inputSlot,
        outputSlot,
        auxSlot,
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

const resizeRgbaToChw = (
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

const convOutDim = (inDim: number, kernel: number, stride: number, pad: number): number =>
  Math.floor((inDim + pad * 2 - kernel) / stride) + 1;

const runDwConvCpu = (input: CpuTensor, layer: ParsedSkvmLayer): CpuTensor => {
  const { channels, height: inH, width: inW, data: inData } = input;
  const kh = layer.kernelH;
  const kw = layer.kernelW;
  const sh = layer.stride;
  const sw = layer.strideW;
  const ph = layer.padH;
  const pw = layer.padW;
  const outH = kh === 3 && ph === 1 ? Math.ceil(inH / sh) : convOutDim(inH, kh, sh, ph);
  const outW = kw === 3 && pw === 1 ? Math.ceil(inW / sw) : convOutDim(inW, kw, sw, pw);
  const inPlane = inH * inW;
  const outPlane = outH * outW;
  const outData = new Float32Array(channels * outPlane);
  const kArea = kh * kw;
  const kernel = new Float32Array(kArea);

  for (let c = 0; c < channels; c += 1) {
    const scaleC = layer.scales[c] ?? 0;
    const biasC = layer.bias[c] ?? 0;
    const wBase = c * kArea;
    for (let k = 0; k < kArea; k += 1) {
      kernel[k] = (layer.weights[wBase + k] ?? 0) * scaleC;
    }
    const inOff = c * inPlane;
    const outOff = c * outPlane;

    for (let oy = 0; oy < outH; oy += 1) {
      const baseY = oy * sh;
      const outRow = outOff + oy * outW;
      for (let ox = 0; ox < outW; ox += 1) {
        const baseX = ox * sw;
        let acc = biasC;
        for (let ky = 0; ky < kh; ky += 1) {
          const iy = baseY + ky - ph;
          if (iy < 0 || iy >= inH) continue;
          const inRow = inOff + iy * inW;
          const kRow = ky * kw;
          for (let kx = 0; kx < kw; kx += 1) {
            const ix = baseX + kx - pw;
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
  const sh = layer.stride;
  const sw = layer.strideW;
  const outH = Math.ceil(inH / sh);
  const outW = Math.ceil(inW / sw);
  const inPlane = inH * inW;
  const outPlane = outH * outW;

  let srcData = inData;
  if (sh > 1 || sw > 1) {
    const sub = new Float32Array(inC * outPlane);
    for (let ic = 0; ic < inC; ic += 1) {
      const inOff = ic * inPlane;
      const subOff = ic * outPlane;
      for (let oy = 0; oy < outH; oy += 1) {
        const inRow = inOff + oy * sh * inW;
        const subRow = subOff + oy * outW;
        for (let ox = 0; ox < outW; ox += 1) {
          sub[subRow + ox] = inData[inRow + ox * sw] ?? 0;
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

const runConvCpu = (input: CpuTensor, layer: ParsedSkvmLayer): CpuTensor => {
  const { channels: inC, height: inH, width: inW, data: inData } = input;
  const outC = layer.outChannels;
  const kh = layer.kernelH;
  const kw = layer.kernelW;
  const sh = layer.stride;
  const sw = layer.strideW;
  const ph = layer.padH;
  const pw = layer.padW;
  const groups = Math.max(1, layer.groups);
  const inPerG = inC / groups;
  const outPerG = outC / groups;
  const outH = convOutDim(inH, kh, sh, ph);
  const outW = convOutDim(inW, kw, sw, pw);
  const inPlane = inH * inW;
  const outPlane = outH * outW;
  const kArea = kh * kw;
  const outData = new Float32Array(outC * outPlane);

  for (let g = 0; g < groups; g += 1) {
    for (let loc = 0; loc < outPerG; loc += 1) {
      const oc = g * outPerG + loc;
      const scaleOc = layer.scales[oc] ?? 0;
      const biasOc = layer.bias[oc] ?? 0;
      const outOff = oc * outPlane;
      const wOcBase = oc * inPerG * kArea;
      for (let oy = 0; oy < outH; oy += 1) {
        const outRow = outOff + oy * outW;
        for (let ox = 0; ox < outW; ox += 1) {
          let acc = biasOc;
          for (let lic = 0; lic < inPerG; lic += 1) {
            const ic = g * inPerG + lic;
            const inOff = ic * inPlane;
            const wIcBase = wOcBase + lic * kArea;
            for (let ky = 0; ky < kh; ky += 1) {
              const iy = oy * sh + ky - ph;
              if (iy < 0 || iy >= inH) continue;
              const inRow = inOff + iy * inW;
              const wRow = wIcBase + ky * kw;
              for (let kx = 0; kx < kw; kx += 1) {
                const ix = ox * sw + kx - pw;
                if (ix < 0 || ix >= inW) continue;
                acc += (inData[inRow + ix] ?? 0) * ((layer.weights[wRow + kx] ?? 0) * scaleOc);
              }
            }
          }
          outData[outRow + ox] = acc;
        }
      }
    }
  }

  return { channels: outC, height: outH, width: outW, data: outData };
};

const runGapCpu = (input: CpuTensor): CpuTensor => {
  const { channels: inC, height: inH, width: inW, data: inData } = input;
  const area = inH * inW;
  const invArea = 1 / area;
  const outData = new Float32Array(inC);
  for (let ic = 0; ic < inC; ic += 1) {
    const start = ic * area;
    let sum = 0;
    for (let idx = 0; idx < area; idx += 1) {
      sum += inData[start + idx] ?? 0;
    }
    outData[ic] = sum * invArea;
  }
  return { channels: inC, height: 1, width: 1, data: outData };
};

const runGapLinearCpu = (input: CpuTensor, layer: ParsedSkvmLayer): CpuTensor => {
  const pooled = runGapCpu(input);
  const inC = input.channels;
  const outC = layer.outChannels;
  const outData = new Float32Array(outC);
  for (let oc = 0; oc < outC; oc += 1) {
    const scaleOc = layer.scales[oc] ?? 0;
    const biasOc = layer.bias[oc] ?? 0;
    const wOff = oc * inC;
    let acc = 0;
    for (let ic = 0; ic < inC; ic += 1) {
      acc += (pooled.data[ic] ?? 0) * ((layer.weights[wOff + ic] ?? 0) * scaleOc);
    }
    outData[oc] = acc + biasOc;
  }
  return { channels: outC, height: 1, width: 1, data: outData };
};

const runUpsampleNearest2xCpu = (input: CpuTensor): CpuTensor => {
  const { channels, height: inH, width: inW, data: inData } = input;
  const outH = inH * 2;
  const outW = inW * 2;
  const inPlane = inH * inW;
  const outPlane = outH * outW;
  const outData = new Float32Array(channels * outPlane);
  for (let c = 0; c < channels; c += 1) {
    const inOff = c * inPlane;
    const outOff = c * outPlane;
    for (let iy = 0; iy < inH; iy += 1) {
      const inRow = inOff + iy * inW;
      const outRow0 = outOff + iy * 2 * outW;
      const outRow1 = outRow0 + outW;
      for (let ix = 0; ix < inW; ix += 1) {
        const val = inData[inRow + ix] ?? 0;
        const ox = ix * 2;
        outData[outRow0 + ox] = val;
        outData[outRow0 + ox + 1] = val;
        outData[outRow1 + ox] = val;
        outData[outRow1 + ox + 1] = val;
      }
    }
  }
  return { channels, height: outH, width: outW, data: outData };
};

const upsampleBilinear2xAdd = (input: CpuTensor, lateral: CpuTensor): CpuTensor => {
  const { width, height, channels } = lateral;
  const data = new Float32Array(lateral.data.length);
  const neighbor = (pos: number, length: number) =>
    Math.min(length - 1, Math.max(0, (pos >> 1) + (pos % 2 === 0 ? -1 : 1)));
  for (let c = 0; c < channels; c += 1) {
    for (let y = 0; y < height; y += 1) {
      const row = (c * input.height + (y >> 1)) * input.width;
      const other = (c * input.height + neighbor(y, input.height)) * input.width;
      for (let x = 0; x < width; x += 1) {
        const left = x >> 1;
        const right = neighbor(x, input.width);
        const index = (c * height + y) * width + x;
        data[index] =
          (lateral.data[index] ?? 0) +
          ((input.data[row + left] ?? 0) * 0.75 + (input.data[row + right] ?? 0) * 0.25) * 0.75 +
          ((input.data[other + left] ?? 0) * 0.75 + (input.data[other + right] ?? 0) * 0.25) * 0.25;
      }
    }
  }
  return { width, height, channels, data };
};

const runConcatCpu = (left: CpuTensor, right: CpuTensor): CpuTensor => {
  const outData = new Float32Array(left.data.length + right.data.length);
  outData.set(left.data, 0);
  outData.set(right.data, left.data.length);
  return {
    channels: left.channels + right.channels,
    height: left.height,
    width: left.width,
    data: outData,
  };
};

const runChannelMulCpu = (input: CpuTensor, scaleTensor: CpuTensor): CpuTensor => {
  const { channels, height, width, data: inData } = input;
  const plane = height * width;
  const outData = new Float32Array(inData.length);
  const broadcast = scaleTensor.height === 1 && scaleTensor.width === 1;
  if (broadcast) {
    for (let c = 0; c < channels; c += 1) {
      const s = scaleTensor.data[c] ?? 0;
      const base = c * plane;
      for (let idx = 0; idx < plane; idx += 1) {
        outData[base + idx] = (inData[base + idx] ?? 0) * s;
      }
    }
  } else {
    for (let idx = 0; idx < inData.length; idx += 1) {
      outData[idx] = (inData[idx] ?? 0) * (scaleTensor.data[idx] ?? 0);
    }
  }
  return { channels, height, width, data: outData };
};

const runCtcGreedyCpu = (input: CpuTensor): CpuTensor => {
  const numClasses = input.channels;
  const timesteps = input.width;
  const outData = new Float32Array(2 * timesteps);
  for (let step = 0; step < timesteps; step += 1) {
    let bestCls = 0;
    let bestVal = Number.NEGATIVE_INFINITY;
    for (let cls = 0; cls < numClasses; cls += 1) {
      const v = input.data[cls * timesteps + step] ?? Number.NEGATIVE_INFINITY;
      if (v > bestVal) {
        bestVal = v;
        bestCls = cls;
      }
    }
    let expSum = 0;
    for (let cls = 0; cls < numClasses; cls += 1) {
      expSum += Math.exp((input.data[cls * timesteps + step] ?? 0) - bestVal);
    }
    outData[step] = bestCls;
    outData[timesteps + step] = expSum > 0 && Number.isFinite(expSum) ? 1 / expSum : 0;
  }
  return { channels: 2, height: 1, width: timesteps, data: outData };
};

const applyResidualAndActivationCpu = (
  output: CpuTensor,
  resInput: CpuTensor | undefined,
  layer: ParsedSkvmLayer,
): boolean => {
  if (layer.residual) {
    if (resInput === undefined || output.data.length !== resInput.data.length) return false;
    for (let idx = 0; idx < output.data.length; idx += 1) {
      output.data[idx] = (output.data[idx] ?? 0) + (resInput.data[idx] ?? 0);
    }
  }

  const hasAffine = Math.abs(layer.actScale - 1) > 1e-7 || Math.abs(layer.actShift) > 1e-7;
  if (hasAffine) {
    for (let idx = 0; idx < output.data.length; idx += 1) {
      output.data[idx] = (output.data[idx] ?? 0) * layer.actScale + layer.actShift;
    }
  }

  if (layer.activation !== "none") {
    for (let idx = 0; idx < output.data.length; idx += 1) {
      output.data[idx] = applyActivationScalar(output.data[idx] ?? 0, layer.activation);
    }
  }

  for (let idx = 0; idx < output.data.length; idx += 1) {
    if (!Number.isFinite(output.data[idx] ?? Number.NaN)) return false;
  }
  return true;
};

const executeSkvmCpuSlots = (
  model: ParsedSkvmModel,
  height: number,
  width: number,
  inputChw: Float32Array,
): Effect.Effect<ReadonlyArray<CpuTensor | undefined>, VisionError> => {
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

  const numSlots = model.header.version === SKVM_VERSION_V2 ? NUM_SLOTS_V2 : NUM_SLOTS_V1;
  const slots: Array<CpuTensor | undefined> = Array.from({ length: numSlots }, () => undefined);
  slots[SLOT_MAIN] = { channels: inChannels, height, width, data: new Float32Array(inputChw) };

  for (const layer of model.layers) {
    if (layer.op === "headDecode") continue;
    const input = slots[layer.inputSlot];
    if (input === undefined || (layer.op !== "concat" && input.channels !== layer.inChannels)) {
      return Effect.fail(
        new VisionError({
          code: VisionCodeValue.inferenceFailed,
          operation: VisionOperationValue.detectPage,
          reason: "Layer input slot is uninitialized or has mismatched channel count.",
        }),
      );
    }

    let out: CpuTensor;
    if (layer.op === "concat") {
      const right = slots[layer.auxSlot];
      if (right === undefined || right.height !== input.height || right.width !== input.width) {
        return Effect.fail(
          new VisionError({
            code: VisionCodeValue.inferenceFailed,
            operation: VisionOperationValue.detectPage,
            reason: "Concat auxiliary slot missing or spatial mismatch.",
          }),
        );
      }
      out = runConcatCpu(input, right);
    } else if (layer.op === "upsampleBilinear2xAdd") {
      const lateral = slots[layer.auxSlot];
      if (
        lateral === undefined ||
        lateral.height !== input.height * 2 ||
        lateral.width !== input.width * 2 ||
        lateral.channels !== input.channels
      ) {
        return Effect.fail(
          new VisionError({
            code: VisionCodeValue.inferenceFailed,
            operation: VisionOperationValue.detectPage,
            reason: "Bilinear add requires a lateral tensor with double the spatial dimensions.",
          }),
        );
      }
      out = upsampleBilinear2xAdd(input, lateral);
    } else if (layer.op === "channelMul") {
      const scaleT = slots[layer.auxSlot];
      if (scaleT === undefined || scaleT.channels !== input.channels) {
        return Effect.fail(
          new VisionError({
            code: VisionCodeValue.inferenceFailed,
            operation: VisionOperationValue.detectPage,
            reason: "ChannelMul auxiliary slot missing or channel mismatch.",
          }),
        );
      }
      out = runChannelMulCpu(input, scaleT);
    } else {
      out = Match.value(layer.op).pipe(
        Match.when("dwconv3x3", () => runDwConvCpu(input, layer)),
        Match.when("pwconv1x1", () => runPwConvCpu(input, layer)),
        Match.when("conv3x3", () => runConvCpu(input, layer)),
        Match.when("gapLinear", () => runGapLinearCpu(input, layer)),
        Match.when("gap", () => runGapCpu(input)),
        Match.when("upsampleNearest2x", () => runUpsampleNearest2xCpu(input)),
        Match.when("ctcGreedy", () => runCtcGreedyCpu(input)),
        Match.exhaustive,
      );
    }

    const resSource = layer.residualFromAux ? slots[layer.auxSlot] : input;
    if (!applyResidualAndActivationCpu(out, resSource, layer)) {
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

  return Effect.succeed(slots);
};

export const inferSkvmSlotChwCpu = (
  model: ParsedSkvmModel,
  height: number,
  width: number,
  inputChw: Float32Array,
  outputSlot: number,
): Effect.Effect<
  { readonly shape: readonly [number, number, number]; readonly data: Float32Array },
  VisionError
> =>
  Effect.gen(function* () {
    const slots = yield* executeSkvmCpuSlots(model, height, width, inputChw);
    const target = slots[outputSlot];
    if (target === undefined) {
      return yield* new VisionError({
        code: VisionCodeValue.inferenceFailed,
        operation: VisionOperationValue.detectPage,
        reason: "Requested output slot was not populated.",
      });
    }
    return {
      shape: [target.channels, target.height, target.width],
      data: target.data,
    };
  });

export const inferSkvmChwCpu = (
  model: ParsedSkvmModel,
  height: number,
  width: number,
  inputChw: Float32Array,
): Effect.Effect<SkvmForwardTensors, VisionError> =>
  Effect.gen(function* () {
    const slots = yield* executeSkvmCpuSlots(model, height, width, inputChw);
    const backbone = slots[SLOT_BACKBONE];
    const detTensor = slots[SLOT_DET_HEAD];
    const orientTensor = slots[SLOT_ORIENT_OUT];
    if (backbone === undefined || detTensor === undefined || orientTensor === undefined) {
      return yield* new VisionError({
        code: VisionCodeValue.inferenceFailed,
        operation: VisionOperationValue.detectPage,
        reason: "Required model output slots were not populated.",
      });
    }

    return {
      backboneShape: [backbone.channels, backbone.height, backbone.width],
      detShape: [detTensor.channels, detTensor.height, detTensor.width],
      detMap: detTensor.data,
      orientLogits: orientTensor.data,
    };
  });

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

const inferSkvmCpu = (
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
      backend: "js-cpu",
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

const uploadStorageBuffer = (device: WebGpuDevice, data: BufferSource): WebGpuBuffer => {
  const byteLen = ArrayBuffer.isView(data) ? data.byteLength : data.byteLength;
  const buffer = device.createBuffer({
    size: alignedBufferSize(byteLen),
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
      const initialScoreThreshold = options.scoreThreshold ?? DEFAULT_SCORE_THRESHOLD;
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

          const numSlots = model.header.version === SKVM_VERSION_V2 ? NUM_SLOTS_V2 : NUM_SLOTS_V1;
          const slotMaxFloats = Array.from({ length: numSlots }, () => 0);
          const simShapes: Array<
            | { readonly channels: number; readonly height: number; readonly width: number }
            | undefined
          > = Array.from({ length: numSlots }, () => undefined);
          simShapes[SLOT_MAIN] = {
            channels: model.header.inputChannels,
            height: model.header.inputHeight,
            width: model.header.inputWidth,
          };
          slotMaxFloats[SLOT_MAIN] =
            model.header.inputChannels * model.header.inputHeight * model.header.inputWidth;

          let pongMaxFloats = slotMaxFloats[SLOT_MAIN] ?? 0;

          for (const layer of model.layers) {
            if (layer.op === "headDecode") continue;
            const inShape = simShapes[layer.inputSlot];
            if (inShape === undefined) continue;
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
            if (layer.outputSlot === layer.inputSlot) {
              pongMaxFloats = Math.max(
                pongMaxFloats,
                outFloats,
                inShape.channels * inShape.height * inShape.width,
              );
            }
            simShapes[layer.outputSlot] = {
              channels: layer.outChannels,
              height: outH,
              width: outW,
            };
          }

          const slotBuffers: Array<WebGpuBuffer | undefined> = slotMaxFloats.map((floats) =>
            floats > 0 ? makeStorage(floats) : undefined,
          );
          const inputBuffer = slotBuffers[SLOT_MAIN];
          if (inputBuffer === undefined) {
            return undefined;
          }
          let pongBuffer = makeStorage(Math.max(1, pongMaxFloats));

          const activeSlots: Array<PlannedGpuSlot | undefined> = Array.from(
            { length: numSlots },
            () => undefined,
          );
          activeSlots[SLOT_MAIN] = {
            channels: model.header.inputChannels,
            height: model.header.inputHeight,
            width: model.header.inputWidth,
            buffer: inputBuffer,
          };

          const dispatches: Array<CompiledGpuDispatch> = [];
          let decodedGpuBuf: WebGpuBuffer | undefined;
          let headDecodeUniformBuf: WebGpuBuffer | undefined;
          let decodedGridH = 0;
          let decodedGridW = 0;

          for (const layer of model.layers) {
            const slotIn = activeSlots[layer.inputSlot];
            if (slotIn === undefined || slotIn.channels !== layer.inChannels) {
              return undefined;
            }

            if (layer.op === "headDecode") {
              decodedGridH = slotIn.height;
              decodedGridW = slotIn.width;
              const decodedFloats = model.header.numClasses * decodedGridH * decodedGridW * 5;
              decodedGpuBuf = makeStorage(decodedFloats);
              headDecodeUniformBuf = makeUniform(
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
              continue;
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
            const outBuf = aliases ? pongBuffer : targetSlotBuf;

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
              pongBuffer = slotIn.buffer;
              slotBuffers[layer.outputSlot] = outBuf;
            }
            activeSlots[layer.outputSlot] = {
              channels: layer.outChannels,
              height: outH,
              width: outW,
              buffer: outBuf,
            };
          }

          const orientSlot = activeSlots[SLOT_ORIENT_OUT];
          if (
            decodedGpuBuf === undefined ||
            headDecodeUniformBuf === undefined ||
            orientSlot === undefined
          ) {
            return undefined;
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

    const detections = decodeGpuCandidates(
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

const detectorLayer =
  (forced?: VisionBackendSelection) =>
  (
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
        const requested = forced ?? options.backend ?? "auto";
        if (requested !== "webgpu" && runtime?.wasmModule !== undefined) {
          return yield* acquireWasmCpuDetector(skvmBytes, runtime.wasmModule, options);
        }
        const model = yield* parseSkvmModel(skvmBytes);
        const provider =
          requested === "wasm-cpu"
            ? Option.none()
            : runtime?.gpu !== undefined
              ? Option.some(runtime.gpu)
              : detectGlobalWebGpu();

        if (Option.isSome(provider)) {
          const acquire = acquireWebGpuBundle(provider.value, model, options);
          const bundle = yield* requested === "webgpu"
            ? Effect.asSome(acquire)
            : Effect.option(acquire);
          if (Option.isSome(bundle)) {
            const staging = yield* Semaphore.make(1);
            return VisionDetector.of({
              detectPage: (input) =>
                staging.withPermit(runWebGpuInference(bundle.value, model, input, options)),
            });
          }
        } else if (requested === "webgpu") {
          return yield* new VisionError({
            code: VisionCodeValue.backendUnavailable,
            operation: VisionOperationValue.loadModel,
            reason:
              forced === "webgpu"
                ? "WebGPU is not available in this runtime."
                : "WebGPU backend was requested but navigator.gpu is unavailable.",
          });
        }

        return VisionDetector.of({ detectPage: (input) => inferSkvmCpu(model, input, options) });
      }),
    );

export const visionDetectorCpuLayer = detectorLayer("wasm-cpu");
export const visionDetectorWebGpuLayer = detectorLayer("webgpu");
export const visionDetectorBrowserLayer = detectorLayer();
