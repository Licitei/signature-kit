import { Bytes, Duration, Effect, Match, Option, RcRef, Schema, Semaphore } from "effect";
import type { Scope } from "effect";
import { Digest } from "effect/crypto";

import { copiedBytes } from "./bytes.js";
import {
  OcrPageInputSchema,
  VisionDetector,
  VisionError,
  VisionPageResultSchema,
} from "./vision.js";
import type {
  NormalizedBox,
  OcrPageInput,
  PageOrientation,
  VisionDetection,
  VisionDetectionKind,
  VisionErrorCode,
  VisionOperation,
  VisionPageResult,
  VisionSchemaName,
} from "./vision.js";
import { wasmFn } from "./wasm/abi.js";
import { makeWasmHost, withinMemory } from "./wasm/host.js";
import type { WasmHost } from "./wasm/host.js";
import { maxUint32 } from "./wasm/integers.js";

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
const SLOT_BACKBONE = 1;
const SLOT_DET_HEAD = 2;
const MAX_IMAGE_DIM = 16_384;
const INV_255 = 1 / 255;
const WASM_RESULT_HEADER = 12;
const WASM_RESULT_RECORD = 24;

export const SkvmSlot = { main: 0, orientOut: 3 } as const;
export const defaultScoreThreshold = 0.35;
const DEFAULT_IOU_THRESHOLD = 0.45;

export const skvmSlotCount = (version: number): number =>
  version === SKVM_VERSION_V2 ? NUM_SLOTS_V2 : NUM_SLOTS_V1;
const DEFAULT_MAX_DETECTIONS = 64;

export const VisionCodeValue = {
  modelNotLoaded: "vision.MODEL_NOT_LOADED",
  modelCorrupt: "vision.MODEL_CORRUPT",
  backendUnavailable: "vision.BACKEND_UNAVAILABLE",
  invalidInput: "vision.INVALID_INPUT",
  inferenceFailed: "vision.INFERENCE_FAILED",
  unsupportedFormat: "vision.UNSUPPORTED_FORMAT",
} satisfies Record<string, VisionErrorCode>;

export const VisionOperationValue = {
  detectPage: "vision.detectPage",
  loadModel: "vision.loadModel",
} satisfies Record<string, VisionOperation>;

export const invalidVisionSchema =
  (code: VisionErrorCode, operation: VisionOperation, schemaName: VisionSchemaName) =>
  (cause: Schema.SchemaError): VisionError =>
    new VisionError({ code, operation, schemaName, issueMessage: String(cause) });

const UnitThreshold = Schema.Finite.check(
  Schema.isGreaterThanOrEqualTo(0),
  Schema.isLessThanOrEqualTo(1),
);
const PositiveInt = Schema.Int.check(Schema.isGreaterThan(0));
const NonNegativeInt = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0));
const MaxDetections = Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: maxUint32 }));

export const VisionBackendSelectionSchema = Schema.Literals(["auto", "webgpu", "wasm-cpu"]);
export type VisionBackendSelection = (typeof VisionBackendSelectionSchema)["Type"];

export const VisionDetectorOptionsSchema = Schema.Struct({
  backend: Schema.optional(VisionBackendSelectionSchema),
  scoreThreshold: Schema.optional(UnitThreshold),
  iouThreshold: Schema.optional(UnitThreshold),
  maxDetections: Schema.optional(MaxDetections),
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
export type SkvmLayerOp = (typeof SkvmLayerOpSchema)["Type"];

const SkvmActivationSchema = Schema.Literals([
  "none",
  "relu6",
  "sigmoid",
  "hardswish",
  "hardsigmoid",
  "silu",
]);
type SkvmActivation = (typeof SkvmActivationSchema)["Type"];

export type ParsedSkvmLayer = {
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
type WasmPointerFn = (len: number) => number;
type WasmReleaseFn = (ptr: number, len: number) => void;
type WasmLoadFn = (ptr: number, len: number) => number;
type WasmHandleFn = (handle: number) => number;
type WasmInferFn = (
  handle: number,
  width: number,
  height: number,
  rgbaPtr: number,
  rgbaLen: number,
  scoreThresholdMilli: number,
  iouThresholdMilli: number,
  maxDetections: number,
) => number;
type WasmGetterFn = () => number;

const WasmVisionBindingsSchema = Schema.Struct({
  memory: Schema.instanceOf(WebAssembly.Memory),
  vision_alloc: wasmFn<WasmPointerFn>(1, "vision_alloc"),
  vision_dealloc: wasmFn<WasmReleaseFn>(2, "vision_dealloc"),
  vision_load: wasmFn<WasmLoadFn>(2, "vision_load"),
  vision_free: wasmFn<WasmHandleFn>(1, "vision_free"),
  vision_infer_rgba: wasmFn<WasmInferFn>(8, "vision_infer_rgba"),
  vision_result_ptr: wasmFn<WasmGetterFn>(0, "vision_result_ptr"),
  vision_result_len: wasmFn<WasmGetterFn>(0, "vision_result_len"),
});
type WasmVisionBindings = (typeof WasmVisionBindingsSchema)["Type"];

const detectionKindByClassId: ReadonlyArray<VisionDetectionKind> = [
  "signatureSlot",
  "existingSignature",
  "rubricZone",
  "stampObstacle",
];

export const detectionKindOf = (classId: number): VisionDetectionKind | undefined =>
  detectionKindByClassId[classId];

const orientationByIndex: ReadonlyArray<PageOrientation> = [0, 90, 180, 270];

const orientationByDegrees: ReadonlyMap<number, PageOrientation> = new Map(
  orientationByIndex.map((degrees) => [degrees, degrees]),
);

const layerOpByCode: ReadonlyMap<number, SkvmLayerOp> = new Map([
  [1, "dwconv3x3"],
  [2, "pwconv1x1"],
  [3, "gapLinear"],
  [4, "headDecode"],
  [5, "conv3x3"],
  [6, "upsampleNearest2x"],
  [7, "concat"],
  [8, "gap"],
  [9, "channelMul"],
  [10, "upsampleBilinear2xAdd"],
  [12, "ctcGreedy"],
]);

const activationByCode: ReadonlyMap<number, SkvmActivation> = new Map([
  [0, "none"],
  [1, "relu6"],
  [2, "sigmoid"],
  [3, "hardswish"],
  [4, "hardsigmoid"],
  [5, "silu"],
]);
const sigmoid = (x: number): number => 1 / (1 + Math.exp(-x));

const activationScalar = (activation: SkvmActivation): ((val: number) => number) =>
  Match.value(activation).pipe(
    Match.when("none", () => (val: number) => val),
    Match.when("relu6", () => (val: number) => (val < 0 ? 0 : val > 6 ? 6 : val)),
    Match.when("sigmoid", () => sigmoid),
    Match.when("hardswish", () => (val: number) => {
      const shifted = val + 3;
      const clamped = shifted < 0 ? 0 : shifted > 6 ? 6 : shifted;
      return val * (clamped / 6);
    }),
    Match.when("hardsigmoid", () => (val: number) => {
      const shifted = val + 3;
      const clamped = shifted < 0 ? 0 : shifted > 6 ? 6 : shifted;
      return clamped / 6;
    }),
    Match.when("silu", () => (val: number) => val * sigmoid(val)),
    Match.exhaustive,
  );

const RGB_CHANNELS: ReadonlyArray<number> = [0, 1, 2];

const indexRange = (count: number, start = 0): ReadonlyArray<number> =>
  Array.from({ length: Math.max(0, count) }, (_, offset) => start + offset);

const readAlignedI8 = (
  body: Uint8Array,
  offset: number,
  count: number,
  tableEnd: number,
): Int8Array | undefined => {
  if (offset % ALIGN_BYTES !== 0 || offset < tableEnd || offset + count > body.byteLength) {
    return undefined;
  }
  return new Int8Array(body.subarray(offset, offset + count));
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
  const out = Float32Array.from({ length: count }, (_, index) =>
    view.getFloat32(offset + index * 4, true),
  );
  return out.every(Number.isFinite) ? out : undefined;
};

const padUp = (value: number, align: number): number => {
  const rem = value % align;
  return rem === 0 ? value : value + (align - rem);
};

const unpackNr8K4ToRowMajor = (packed: Int8Array, outChannels: number, kDim: number): Int8Array => {
  const kBlocks = Math.ceil(kDim / 4);
  return Int8Array.from({ length: outChannels * kDim }, (_, dstIdx) => {
    const oc = Math.floor(dstIdx / kDim);
    const k = dstIdx % kDim;
    const srcIdx = (Math.floor(oc / 8) * kBlocks + Math.floor(k / 4)) * 32 + (oc % 8) * 4 + (k % 4);
    return packed[srcIdx] ?? 0;
  });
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
    const computed = yield* digestService.digest(Digest.sha256, copiedBytes(body)).pipe(
      Effect.mapError(
        () =>
          new VisionError({
            code: VisionCodeValue.modelCorrupt,
            operation: VisionOperationValue.loadModel,
            reason: "SHA-256 integrity verification failed to execute.",
          }),
      ),
    );
    if (!Bytes.Equivalence(computed, footer)) {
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
    const numSlots = skvmSlotCount(version);
    const tableEnd = HEADER_SIZE + numLayers * descSize;
    if (tableEnd > bodyLen) {
      return yield* new VisionError({
        code: VisionCodeValue.modelCorrupt,
        operation: VisionOperationValue.loadModel,
        reason: "SKVM binary truncated inside the layer descriptor table.",
      });
    }

    const layers = yield* Effect.forEach(indexRange(numLayers), (index) =>
      Effect.gen(function* () {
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

        const { auxSlot, strideW, padH, padW, groups, actScale, actShift } =
          yield* decodeLayerExtension(view, off, {
            version,
            field44,
            layerFlags,
            stride,
            kernelH,
            kernelW,
            index,
          });

        const op = layerOpByCode.get(opRaw);
        const activation = activationByCode.get(actRaw);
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

        if (isParameterlessOp(op) && (wLen !== 0 || sLen !== 0 || bLen !== 0)) {
          return yield* new VisionError({
            code: VisionCodeValue.modelCorrupt,
            operation: VisionOperationValue.loadModel,
            reason: `Unexpected weights on parameterless layer ${index}.`,
          });
        }
        if (
          !isParameterlessOp(op) &&
          (wLen !== expectedW || sLen !== outChannels || bLen !== outChannels)
        ) {
          return yield* new VisionError({
            code: VisionCodeValue.modelCorrupt,
            operation: VisionOperationValue.loadModel,
            reason: `Tensor payload length mismatch at layer ${index}.`,
          });
        }
        const parsedWeights = isParameterlessOp(op)
          ? new Int8Array(0)
          : readAlignedI8(body, wOff, wLen, tableEnd);
        const scales = isParameterlessOp(op)
          ? new Float32Array(0)
          : readAlignedF32(view, bodyLen, sOff, sLen, tableEnd);
        const bias = isParameterlessOp(op)
          ? new Float32Array(0)
          : readAlignedF32(view, bodyLen, bOff, bLen, tableEnd);
        if (parsedWeights === undefined || scales === undefined || bias === undefined) {
          return yield* new VisionError({
            code: VisionCodeValue.modelCorrupt,
            operation: VisionOperationValue.loadModel,
            reason: `Unaligned, out-of-bounds, or non-finite tensor payload at layer ${index}.`,
          });
        }
        const weights =
          prepackedNr8K4 && (op === "pwconv1x1" || op === "gapLinear" || op === "conv3x3")
            ? unpackNr8K4ToRowMajor(
                parsedWeights,
                outChannels,
                op === "conv3x3"
                  ? (inChannels / Math.max(1, groups)) * kernelH * kernelW
                  : inChannels,
              )
            : parsedWeights;

        const layer: ParsedSkvmLayer = {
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
        };
        return layer;
      }),
    );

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

type LayerExtension = {
  readonly auxSlot: number;
  readonly strideW: number;
  readonly padH: number;
  readonly padW: number;
  readonly groups: number;
  readonly actScale: number;
  readonly actShift: number;
};

const decodeLayerExtension = (
  view: DataView,
  off: number,
  descriptor: {
    readonly version: number;
    readonly field44: number;
    readonly layerFlags: number;
    readonly stride: number;
    readonly kernelH: number;
    readonly kernelW: number;
    readonly index: number;
  },
): Effect.Effect<LayerExtension, VisionError> => {
  const { version, field44, layerFlags, stride, kernelH, kernelW, index } = descriptor;
  const padH = Math.floor(kernelH / 2);
  const padW = Math.floor(kernelW / 2);
  if (version !== SKVM_VERSION_V2) {
    return field44 === 0
      ? Effect.succeed({
          auxSlot: 0,
          strideW: stride,
          padH,
          padW,
          groups: 1,
          actScale: 1,
          actShift: 0,
        })
      : Effect.fail(
          new VisionError({
            code: VisionCodeValue.modelCorrupt,
            operation: VisionOperationValue.loadModel,
            reason: `Invalid descriptor metadata at layer ${index}.`,
          }),
        );
  }
  const swRaw = view.getUint8(off + 48);
  const phRaw = view.getUint8(off + 49);
  const pwRaw = view.getUint8(off + 50);
  const grpRaw = view.getUint8(off + 51);
  const scaleRaw = view.getFloat32(off + 52, true);
  const shiftRaw = view.getFloat32(off + 56, true);
  const reservedV2 = view.getUint32(off + 60, true);
  if (reservedV2 !== 0 || !Number.isFinite(scaleRaw) || !Number.isFinite(shiftRaw)) {
    return Effect.fail(
      new VisionError({
        code: VisionCodeValue.modelCorrupt,
        operation: VisionOperationValue.loadModel,
        reason: `Invalid SKVM v2 extension descriptor at layer ${index}.`,
      }),
    );
  }
  const explicitPad = (layerFlags & LAYER_FLAG_EXPLICIT_PAD) !== 0;
  return Effect.succeed({
    auxSlot: field44,
    strideW: swRaw > 0 ? swRaw : stride,
    padH: explicitPad ? phRaw : padH,
    padW: explicitPad ? pwRaw : padW,
    groups: grpRaw > 0 ? grpRaw : 1,
    actScale: scaleRaw === 0 ? 1 : scaleRaw,
    actShift: shiftRaw,
  });
};

const buildAxisTaps = (srcLen: number, dstLen: number): ReadonlyArray<SampleTap> | undefined => {
  if (srcLen <= 0 || dstLen <= 0 || srcLen > MAX_IMAGE_DIM || dstLen > MAX_IMAGE_DIM) {
    return undefined;
  }
  const denom = dstLen * 2;
  const maxIdx = srcLen - 1;
  return Array.from({ length: dstLen }, (_, dstIdx): SampleTap => {
    const num = (dstIdx * 2 + 1) * srcLen;
    if (num <= dstLen) return { first: 0, second: 0, weight: 0 };
    const shifted = num - dstLen;
    const baseIdx = Math.floor(shifted / denom);
    if (baseIdx >= maxIdx) return { first: maxIdx, second: maxIdx, weight: 0 };
    const rem = shifted % denom;
    return { first: baseIdx, second: baseIdx + 1, weight: Math.fround(rem / denom) };
  });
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

  for (const [dy, yTap] of yTaps.entries()) {
    const row0 = yTap.first * rowStride;
    const row1 = yTap.second * rowStride;
    const wy1 = yTap.weight;
    const wy0 = 1 - wy1;
    const dstRow = dy * dstW;

    for (const [dx, xTap] of xTaps.entries()) {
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

      for (const ch of RGB_CHANNELS) {
        out[ch * planeLen + dstIdx] =
          ((rgba[p00 + ch] ?? 0) * w00 +
            (rgba[p01 + ch] ?? 0) * w01 +
            (rgba[p10 + ch] ?? 0) * w10 +
            (rgba[p11 + ch] ?? 0) * w11) *
          INV_255;
      }
    }
  }

  return Effect.succeed(out);
};

export const convOutDim = (inDim: number, kernel: number, stride: number, pad: number): number =>
  Math.floor((inDim + pad * 2 - kernel) / stride) + 1;

type ConvGeometry = {
  readonly inH: number;
  readonly inW: number;
  readonly outW: number;
  readonly sh: number;
  readonly sw: number;
  readonly rows: ReadonlyArray<number>;
  readonly cols: ReadonlyArray<number>;
};

const accumulateConvTap = (
  acc: Float64Array,
  inData: Float32Array,
  inOff: number,
  geometry: ConvGeometry,
  dy: number,
  dx: number,
  weight: number,
): void => {
  const { inH, inW, outW, sh, sw, rows, cols } = geometry;
  for (const oy of rows) {
    const iy = oy * sh + dy;
    if (iy < 0 || iy >= inH) continue;
    const inRow = inOff + iy * inW;
    const accRow = oy * outW;
    for (const ox of cols) {
      const ix = ox * sw + dx;
      if (ix < 0 || ix >= inW) continue;
      acc[accRow + ox] = (acc[accRow + ox] ?? 0) + (inData[inRow + ix] ?? 0) * weight;
    }
  }
};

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
  const acc = new Float64Array(outPlane);
  const geometry: ConvGeometry = {
    inH,
    inW,
    outW,
    sh,
    sw,
    rows: indexRange(outH),
    cols: indexRange(outW),
  };
  const kernelRows = indexRange(kh);
  const kernelCols = indexRange(kw);

  for (const c of indexRange(channels)) {
    const scaleC = layer.scales[c] ?? 0;
    const wBase = c * kArea;
    const kernel = Float32Array.from(
      { length: kArea },
      (_, k) => (layer.weights[wBase + k] ?? 0) * scaleC,
    );
    acc.fill(layer.bias[c] ?? 0);
    for (const ky of kernelRows) {
      for (const kx of kernelCols) {
        accumulateConvTap(
          acc,
          inData,
          c * inPlane,
          geometry,
          ky - ph,
          kx - pw,
          kernel[ky * kw + kx] ?? 0,
        );
      }
    }
    outData.set(acc, c * outPlane);
  }

  return { channels, height: outH, width: outW, data: outData };
};

const subsampleChannels = (
  input: CpuTensor,
  outH: number,
  outW: number,
  sh: number,
  sw: number,
): Float32Array => {
  const { channels, height: inH, width: inW, data: inData } = input;
  const inPlane = inH * inW;
  const outPlane = outH * outW;
  const sub = new Float32Array(channels * outPlane);
  const cols = indexRange(outW);
  for (const ic of indexRange(channels)) {
    for (const oy of indexRange(outH)) {
      const inRow = ic * inPlane + oy * sh * inW;
      const subRow = ic * outPlane + oy * outW;
      for (const ox of cols) {
        sub[subRow + ox] = inData[inRow + ox * sw] ?? 0;
      }
    }
  }
  return sub;
};

const runPwConvCpu = (input: CpuTensor, layer: ParsedSkvmLayer): CpuTensor => {
  const { channels: inC, height: inH, width: inW, data: inData } = input;
  const outC = layer.outChannels;
  const sh = layer.stride;
  const sw = layer.strideW;
  const outH = Math.ceil(inH / sh);
  const outW = Math.ceil(inW / sw);
  const outPlane = outH * outW;
  const srcData = sh > 1 || sw > 1 ? subsampleChannels(input, outH, outW, sh, sw) : inData;
  const inChannels = indexRange(inC);

  const outData = new Float32Array(outC * outPlane);
  for (const oc of indexRange(outC)) {
    const scaleOc = layer.scales[oc] ?? 0;
    const biasOc = layer.bias[oc] ?? 0;
    const outPlaneData = outData.subarray(oc * outPlane, (oc + 1) * outPlane);
    const wOff = oc * inC;

    for (const ic of inChannels) {
      const wf = (layer.weights[wOff + ic] ?? 0) * scaleOc;
      if (wf === 0) continue;
      const srcOff = ic * outPlane;
      for (const idx of outPlaneData.keys()) {
        outPlaneData[idx] = (outPlaneData[idx] ?? 0) + (srcData[srcOff + idx] ?? 0) * wf;
      }
    }

    for (const idx of outPlaneData.keys()) {
      outPlaneData[idx] = (outPlaneData[idx] ?? 0) + biasOc;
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
  const acc = new Float64Array(outPlane);
  const geometry: ConvGeometry = {
    inH,
    inW,
    outW,
    sh,
    sw,
    rows: indexRange(outH),
    cols: indexRange(outW),
  };
  const groupInputs = indexRange(inPerG);
  const kernelRows = indexRange(kh);
  const kernelCols = indexRange(kw);

  for (const oc of indexRange(outC)) {
    const g = Math.floor(oc / outPerG);
    const scaleOc = layer.scales[oc] ?? 0;
    const wOcBase = oc * inPerG * kArea;
    acc.fill(layer.bias[oc] ?? 0);
    for (const lic of groupInputs) {
      const inOff = (g * inPerG + lic) * inPlane;
      const wIcBase = wOcBase + lic * kArea;
      for (const ky of kernelRows) {
        const wRow = wIcBase + ky * kw;
        for (const kx of kernelCols) {
          accumulateConvTap(
            acc,
            inData,
            inOff,
            geometry,
            ky - ph,
            kx - pw,
            (layer.weights[wRow + kx] ?? 0) * scaleOc,
          );
        }
      }
    }
    outData.set(acc, oc * outPlane);
  }

  return { channels: outC, height: outH, width: outW, data: outData };
};

const runGapCpu = (input: CpuTensor): CpuTensor => {
  const { channels: inC, height: inH, width: inW, data: inData } = input;
  const area = inH * inW;
  const invArea = 1 / area;
  const outData = Float32Array.from(
    { length: inC },
    (_, ic) =>
      inData.subarray(ic * area, (ic + 1) * area).reduce((sum, value) => sum + value, 0) * invArea,
  );
  return { channels: inC, height: 1, width: 1, data: outData };
};

const runGapLinearCpu = (input: CpuTensor, layer: ParsedSkvmLayer): CpuTensor => {
  const pooled = runGapCpu(input);
  const inC = input.channels;
  const outC = layer.outChannels;
  const outData = Float32Array.from({ length: outC }, (_, oc) => {
    const scaleOc = layer.scales[oc] ?? 0;
    const wOff = oc * inC;
    const acc = pooled.data.reduce(
      (sum, value, ic) => sum + value * ((layer.weights[wOff + ic] ?? 0) * scaleOc),
      0,
    );
    return acc + (layer.bias[oc] ?? 0);
  });
  return { channels: outC, height: 1, width: 1, data: outData };
};

const runUpsampleNearest2xCpu = (input: CpuTensor): CpuTensor => {
  const { channels, height: inH, width: inW, data: inData } = input;
  const outH = inH * 2;
  const outW = inW * 2;
  const inPlane = inH * inW;
  const outPlane = outH * outW;
  const outData = new Float32Array(channels * outPlane);
  const cols = indexRange(inW);
  for (const c of indexRange(channels)) {
    const inOff = c * inPlane;
    const outOff = c * outPlane;
    for (const iy of indexRange(inH)) {
      const inRow = inOff + iy * inW;
      const outRow0 = outOff + iy * 2 * outW;
      const outRow1 = outRow0 + outW;
      for (const ix of cols) {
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
  const cols = indexRange(width);
  for (const c of indexRange(channels)) {
    for (const y of indexRange(height)) {
      const row = (c * input.height + (y >> 1)) * input.width;
      const other = (c * input.height + neighbor(y, input.height)) * input.width;
      for (const x of cols) {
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
  const broadcast = scaleTensor.height === 1 && scaleTensor.width === 1;
  const outData = broadcast
    ? inData.map((value, idx) => value * (scaleTensor.data[Math.floor(idx / plane)] ?? 0))
    : inData.map((value, idx) => value * (scaleTensor.data[idx] ?? 0));
  return { channels, height, width, data: outData };
};

const runCtcGreedyCpu = (input: CpuTensor): CpuTensor => {
  const numClasses = input.channels;
  const timesteps = input.width;
  const classes = indexRange(numClasses);
  const outData = new Float32Array(2 * timesteps);
  for (const step of indexRange(timesteps)) {
    const best = classes.reduce(
      (current, cls) => {
        const v = input.data[cls * timesteps + step] ?? Number.NEGATIVE_INFINITY;
        return v > current.value ? { cls, value: v } : current;
      },
      { cls: 0, value: Number.NEGATIVE_INFINITY },
    );
    const expSum = classes.reduce(
      (sum, cls) => sum + Math.exp((input.data[cls * timesteps + step] ?? 0) - best.value),
      0,
    );
    outData[step] = best.cls;
    outData[timesteps + step] = expSum > 0 && Number.isFinite(expSum) ? 1 / expSum : 0;
  }
  return { channels: 2, height: 1, width: timesteps, data: outData };
};

const applyResidualAndActivationCpu = (
  output: CpuTensor,
  resInput: CpuTensor | undefined,
  layer: ParsedSkvmLayer,
): boolean => {
  const residual = layer.residual ? resInput?.data : undefined;
  if (layer.residual && (residual === undefined || output.data.length !== residual.length)) {
    return false;
  }
  const hasAffine = Math.abs(layer.actScale - 1) > 1e-7 || Math.abs(layer.actShift) > 1e-7;
  const hasActivation = layer.activation !== "none";
  const activate = activationScalar(layer.activation);
  const data = output.data;

  for (const idx of data.keys()) {
    const value = data[idx] ?? 0;
    const withResidual = residual === undefined ? value : Math.fround(value + (residual[idx] ?? 0));
    const withAffine = hasAffine
      ? Math.fround(withResidual * layer.actScale + layer.actShift)
      : withResidual;
    data[idx] = hasActivation ? activate(withAffine) : withAffine;
  }

  return data.every(Number.isFinite);
};

const runSlotLayerCpu = (
  op: Exclude<SkvmLayerOp, "headDecode">,
  layer: ParsedSkvmLayer,
  input: CpuTensor,
  slots: ReadonlyArray<CpuTensor | undefined>,
): Effect.Effect<CpuTensor, VisionError> => {
  if (op === "concat") {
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
    return Effect.succeed(runConcatCpu(input, right));
  }
  if (op === "upsampleBilinear2xAdd") {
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
    return Effect.succeed(upsampleBilinear2xAdd(input, lateral));
  }
  if (op === "channelMul") {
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
    return Effect.succeed(runChannelMulCpu(input, scaleT));
  }
  return Effect.succeed(
    Match.value(op).pipe(
      Match.when("dwconv3x3", () => runDwConvCpu(input, layer)),
      Match.when("pwconv1x1", () => runPwConvCpu(input, layer)),
      Match.when("conv3x3", () => runConvCpu(input, layer)),
      Match.when("gapLinear", () => runGapLinearCpu(input, layer)),
      Match.when("gap", () => runGapCpu(input)),
      Match.when("upsampleNearest2x", () => runUpsampleNearest2xCpu(input)),
      Match.when("ctcGreedy", () => runCtcGreedyCpu(input)),
      Match.exhaustive,
    ),
  );
};

const executeSkvmCpuSlots = (
  model: ParsedSkvmModel,
  height: number,
  width: number,
  inputChw: Float32Array,
): Effect.Effect<ReadonlyArray<CpuTensor | undefined>, VisionError> =>
  Effect.gen(function* () {
    const inChannels = model.header.inputChannels;
    if (height <= 0 || width <= 0 || inputChw.length !== inChannels * height * width) {
      return yield* new VisionError({
        code: VisionCodeValue.invalidInput,
        operation: VisionOperationValue.detectPage,
        reason: "CHW input tensor shape does not match model input channels.",
      });
    }

    const numSlots = skvmSlotCount(model.header.version);
    const slots: Array<CpuTensor | undefined> = Array.from({ length: numSlots }, () => undefined);
    slots[SkvmSlot.main] = {
      channels: inChannels,
      height,
      width,
      data: new Float32Array(inputChw),
    };

    for (const layer of model.layers) {
      if (layer.op === "headDecode") continue;
      const input = slots[layer.inputSlot];
      if (input === undefined || (layer.op !== "concat" && input.channels !== layer.inChannels)) {
        return yield* new VisionError({
          code: VisionCodeValue.inferenceFailed,
          operation: VisionOperationValue.detectPage,
          reason: "Layer input slot is uninitialized or has mismatched channel count.",
        });
      }

      const out = yield* runSlotLayerCpu(layer.op, layer, input, slots);

      const resSource = layer.residualFromAux ? slots[layer.auxSlot] : input;
      if (!applyResidualAndActivationCpu(out, resSource, layer)) {
        return yield* new VisionError({
          code: VisionCodeValue.inferenceFailed,
          operation: VisionOperationValue.detectPage,
          reason: "Non-finite activation or residual shape mismatch during CPU inference.",
        });
      }
      slots[layer.outputSlot] = out;
    }

    return slots;
  });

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
    const orientTensor = slots[SkvmSlot.orientOut];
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

const neighborExceeds = (
  detMap: Float32Array,
  rowOff: number,
  nx: number,
  xEnd: number,
  skipX: number,
  centerLogit: number,
): boolean =>
  nx <= xEnd && nx !== skipX && (detMap[rowOff + nx] ?? Number.NEGATIVE_INFINITY) > centerLogit;

const rowExceeds = (
  detMap: Float32Array,
  rowOff: number,
  xStart: number,
  xEnd: number,
  skipX: number,
  centerLogit: number,
): boolean =>
  neighborExceeds(detMap, rowOff, xStart, xEnd, skipX, centerLogit) ||
  neighborExceeds(detMap, rowOff, xStart + 1, xEnd, skipX, centerLogit) ||
  neighborExceeds(detMap, rowOff, xStart + 2, xEnd, skipX, centerLogit);

const isLocalPeak = (
  detMap: Float32Array,
  planeOff: number,
  gridH: number,
  gridW: number,
  gy: number,
  gx: number,
  centerLogit: number,
): boolean => {
  const xStart = Math.max(0, gx - 1);
  const xEnd = Math.min(gridW - 1, gx + 1);
  return !(
    (gy > 0 && rowExceeds(detMap, planeOff + (gy - 1) * gridW, xStart, xEnd, -1, centerLogit)) ||
    rowExceeds(detMap, planeOff + gy * gridW, xStart, xEnd, gx, centerLogit) ||
    (gy < gridH - 1 &&
      rowExceeds(detMap, planeOff + (gy + 1) * gridW, xStart, xEnd, -1, centerLogit))
  );
};

export const clampUnit = (val: number): number => (val < 0 ? 0 : val > 1 ? 1 : val);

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

  const scoreThreshold = options.scoreThreshold ?? defaultScoreThreshold;
  const iouThreshold = options.iouThreshold ?? DEFAULT_IOU_THRESHOLD;
  const maxDetections = options.maxDetections ?? DEFAULT_MAX_DETECTIONS;

  const dxPlane = numClasses * planeLen;
  const dyPlane = (numClasses + 1) * planeLen;
  const rwPlane = (numClasses + 2) * planeLen;
  const rhPlane = (numClasses + 3) * planeLen;

  const candidates: Array<DetectionCandidate> = [];
  const gridRows = indexRange(gridH);
  const gridCols = indexRange(gridW);
  for (const classId of indexRange(numClasses)) {
    const kind = detectionKindOf(classId);
    if (kind === undefined) continue;
    const planeOff = classId * planeLen;
    for (const gy of gridRows) {
      const rowLocal = gy * gridW;
      for (const gx of gridCols) {
        const cell = rowLocal + gx;
        const logit = detMap[planeOff + cell] ?? Number.NEGATIVE_INFINITY;
        if (
          rowExceeds(
            detMap,
            planeOff + rowLocal,
            Math.max(0, gx - 1),
            Math.min(gridW - 1, gx + 1),
            gx,
            logit,
          )
        ) {
          continue;
        }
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

export const decodeGridCandidates = (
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

  const gridRows = indexRange(gridH);
  const gridCols = indexRange(gridW);
  for (const classId of indexRange(numClasses)) {
    const kind = detectionKindOf(classId);
    if (kind === undefined) continue;
    for (const gy of gridRows) {
      for (const gx of gridCols) {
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
  if (!orientLogits.every(Number.isFinite)) {
    return Effect.fail(
      new VisionError({
        code: VisionCodeValue.inferenceFailed,
        operation: VisionOperationValue.detectPage,
        reason: "Orientation logit is not finite.",
      }),
    );
  }
  const bestIdx = orientLogits.reduce(
    (best, logit, idx) => (logit > (orientLogits[best] ?? Number.NEGATIVE_INFINITY) ? idx : best),
    0,
  );
  const bestVal = orientLogits[bestIdx] ?? 0;
  const exps = Array.from(orientLogits, (logit) => Math.exp(logit - bestVal));
  const expSum = exps.reduce((sum, val) => sum + val, 0);
  const bestExp = exps[bestIdx] ?? 0;
  const orientation = orientationByIndex[bestIdx];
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

export const cpuVisionDetector = (
  model: ParsedSkvmModel,
  options: VisionDetectorOptions,
): VisionDetector["Service"] =>
  VisionDetector.of({ detectPage: (input) => inferSkvmCpu(model, input, options) });

const inferSkvmCpu = (
  model: ParsedSkvmModel,
  rawInput: OcrPageInput,
  options: VisionDetectorOptions = {},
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

export const wasmU32 = (value: number): number => value >>> 0;

export const isWasmU32 = (value: number): boolean =>
  Number.isInteger(value) && value >= 0 && value <= maxUint32;

type VisionWasmInstance = {
  readonly bindings: WasmVisionBindings;
  readonly host: WasmHost;
  readonly handle: number;
};

type WasmThresholds = {
  readonly scoreMilli: number;
  readonly iouMilli: number;
  readonly maxDetections: number;
};

const visionFailure = (code: VisionErrorCode, operation: VisionOperation, reason: string) =>
  new VisionError({ code, operation, reason });

const trapped = (operation: VisionOperation) =>
  visionFailure(
    VisionCodeValue.inferenceFailed,
    operation,
    "vision.wasm trapped; its instance was discarded.",
  );

const guest = <A>(
  host: WasmHost,
  operation: VisionOperation,
  call: () => A,
): Effect.Effect<A, VisionError> =>
  Effect.try({ try: () => host.enter(call), catch: () => trapped(operation) }).pipe(
    Effect.flatMap(
      Option.match({ onNone: () => Effect.fail(trapped(operation)), onSome: Effect.succeed }),
    ),
  );

const quarantine = (host: WasmHost, operation: VisionOperation, reason: string) =>
  Effect.suspend(() => {
    host.poison();
    return Effect.fail(visionFailure(VisionCodeValue.inferenceFailed, operation, reason));
  });

const releaseQuietly = (host: WasmHost, call: () => void): Effect.Effect<void> =>
  Effect.ignore(Effect.try({ try: () => host.release(call), catch: () => undefined }));

const upload = (
  bindings: WasmVisionBindings,
  host: WasmHost,
  bytes: Uint8Array,
  operation: VisionOperation,
): Effect.Effect<number, VisionError, Scope.Scope> =>
  Effect.acquireRelease(
    guest(host, operation, () => wasmU32(bindings.vision_alloc(bytes.byteLength))).pipe(
      Effect.flatMap((pointer) => {
        if (pointer === 0) {
          return Effect.fail(
            visionFailure(
              VisionCodeValue.inferenceFailed,
              operation,
              "vision.wasm allocation failed.",
            ),
          );
        }
        if (!withinMemory(pointer, bytes.byteLength, bindings.memory.buffer.byteLength)) {
          return quarantine(host, operation, "vision.wasm allocation is outside its memory.");
        }
        new Uint8Array(bindings.memory.buffer, pointer, bytes.byteLength).set(bytes);
        return Effect.succeed(pointer);
      }),
    ),
    (pointer) =>
      releaseQuietly(host, () => {
        bindings.vision_dealloc(pointer, bytes.byteLength);
      }),
  );

const acquireVisionWasm = (
  module: WebAssembly.Module,
  skvmBytes: Uint8Array,
): Effect.Effect<VisionWasmInstance, VisionError, Scope.Scope> =>
  Effect.acquireRelease(
    Effect.gen(function* () {
      const instance = yield* Effect.tryPromise({
        try: () => WebAssembly.instantiate(module, {}),
        catch: () =>
          visionFailure(
            VisionCodeValue.backendUnavailable,
            VisionOperationValue.loadModel,
            "Could not instantiate vision.wasm module.",
          ),
      });
      const bindings = yield* Schema.decodeUnknownEffect(WasmVisionBindingsSchema)(
        instance.exports,
      ).pipe(
        Effect.mapError(
          invalidVisionSchema(
            VisionCodeValue.backendUnavailable,
            VisionOperationValue.loadModel,
            "WasmVisionBindings",
          ),
        ),
      );
      const host = makeWasmHost();
      if (!isWasmU32(skvmBytes.byteLength)) {
        return yield* visionFailure(
          VisionCodeValue.modelCorrupt,
          VisionOperationValue.loadModel,
          "SKVM binary is larger than the vision.wasm address space.",
        );
      }
      const handle = yield* Effect.scoped(
        Effect.flatMap(
          upload(bindings, host, skvmBytes, VisionOperationValue.loadModel),
          (pointer) =>
            guest(host, VisionOperationValue.loadModel, () =>
              bindings.vision_load(pointer, skvmBytes.byteLength),
            ),
        ),
      );
      if (host.poisoned()) {
        return yield* trapped(VisionOperationValue.loadModel);
      }
      if (handle < 1) {
        return yield* visionFailure(
          handle === -2 ? VisionCodeValue.unsupportedFormat : VisionCodeValue.modelCorrupt,
          VisionOperationValue.loadModel,
          `vision.wasm rejected model binary with code ${handle}.`,
        );
      }
      return { bindings, host, handle };
    }),
    ({ bindings, host, handle }) =>
      releaseQuietly(host, () => {
        bindings.vision_free(handle);
      }),
  );

const decodeWasmDetection = (
  view: DataView,
  index: number,
  pageIndex: number,
): Effect.Effect<VisionDetection, VisionError> => {
  const base = WASM_RESULT_HEADER + index * WASM_RESULT_RECORD;
  const classId = view.getUint32(base, true);
  const kind = detectionKindOf(classId);
  if (kind === undefined) {
    return Effect.fail(
      visionFailure(
        VisionCodeValue.inferenceFailed,
        VisionOperationValue.detectPage,
        `vision.wasm returned unknown detection class ${classId}.`,
      ),
    );
  }
  const confidence = view.getFloat32(base + 4, true);
  const box: NormalizedBox = [
    view.getFloat32(base + 8, true),
    view.getFloat32(base + 12, true),
    view.getFloat32(base + 16, true),
    view.getFloat32(base + 20, true),
  ];
  return Number.isFinite(confidence) && box.every(Number.isFinite)
    ? Effect.succeed({ kind, pageIndex, box, confidence })
    : Effect.fail(
        visionFailure(
          VisionCodeValue.inferenceFailed,
          VisionOperationValue.detectPage,
          "vision.wasm returned a non-finite detection value.",
        ),
      );
};

export const decodeWasmVisionResult = (
  buffer: ArrayBuffer,
  pointer: number,
  length: number,
  pageIndex: number,
  maxDetections: number,
): Effect.Effect<VisionPageResult, VisionError> =>
  Effect.gen(function* () {
    if (!withinMemory(pointer, length, buffer.byteLength)) {
      return yield* visionFailure(
        VisionCodeValue.inferenceFailed,
        VisionOperationValue.detectPage,
        "vision.wasm result is outside its memory.",
      );
    }
    if (length < WASM_RESULT_HEADER) {
      return yield* visionFailure(
        VisionCodeValue.inferenceFailed,
        VisionOperationValue.detectPage,
        "vision.wasm returned truncated result payload.",
      );
    }
    const view = new DataView(buffer, pointer, length);
    const degrees = view.getUint32(0, true);
    const orientation = orientationByDegrees.get(degrees);
    if (orientation === undefined) {
      return yield* visionFailure(
        VisionCodeValue.inferenceFailed,
        VisionOperationValue.detectPage,
        `vision.wasm returned invalid page orientation ${degrees}.`,
      );
    }
    const orientationConfidence = view.getFloat32(4, true);
    const count = view.getUint32(8, true);
    if (count > maxDetections) {
      return yield* visionFailure(
        VisionCodeValue.inferenceFailed,
        VisionOperationValue.detectPage,
        `vision.wasm returned ${count} detections above the limit of ${maxDetections}.`,
      );
    }
    if (length !== WASM_RESULT_HEADER + count * WASM_RESULT_RECORD) {
      return yield* visionFailure(
        VisionCodeValue.inferenceFailed,
        VisionOperationValue.detectPage,
        `vision.wasm result length ${length} does not hold ${count} detections.`,
      );
    }
    const detections = yield* Effect.forEach(indexRange(count), (index) =>
      decodeWasmDetection(view, index, pageIndex),
    );
    return yield* Schema.decodeUnknownEffect(VisionPageResultSchema)({
      pageIndex,
      detections,
      orientation,
      orientationConfidence,
      backend: "wasm-cpu",
    }).pipe(
      Effect.mapError(
        invalidVisionSchema(
          VisionCodeValue.inferenceFailed,
          VisionOperationValue.detectPage,
          "VisionPageResult",
        ),
      ),
    );
  });

const inferWasm = (
  { bindings, host, handle }: VisionWasmInstance,
  input: OcrPageInput,
  thresholds: WasmThresholds,
): Effect.Effect<VisionPageResult, VisionError> =>
  Effect.scoped(
    Effect.gen(function* () {
      const pointer = yield* upload(bindings, host, input.rgba, VisionOperationValue.detectPage);
      const status = yield* guest(host, VisionOperationValue.detectPage, () =>
        bindings.vision_infer_rgba(
          handle,
          input.width,
          input.height,
          pointer,
          input.rgba.byteLength,
          thresholds.scoreMilli,
          thresholds.iouMilli,
          thresholds.maxDetections,
        ),
      );
      if (status !== 0) {
        return yield* visionFailure(
          status === -3 ? VisionCodeValue.invalidInput : VisionCodeValue.inferenceFailed,
          VisionOperationValue.detectPage,
          `vision.wasm inference failed with code ${status}.`,
        );
      }
      const resultPointer = yield* guest(host, VisionOperationValue.detectPage, () =>
        wasmU32(bindings.vision_result_ptr()),
      );
      const resultLength = yield* guest(host, VisionOperationValue.detectPage, () =>
        wasmU32(bindings.vision_result_len()),
      );
      if (!withinMemory(resultPointer, resultLength, bindings.memory.buffer.byteLength)) {
        return yield* quarantine(
          host,
          VisionOperationValue.detectPage,
          "vision.wasm result is outside its memory.",
        );
      }
      return yield* decodeWasmVisionResult(
        bindings.memory.buffer,
        resultPointer,
        resultLength,
        input.pageIndex,
        thresholds.maxDetections,
      );
    }),
  );

export const wasmVisionDetector = Effect.fnUntraced(function* (
  module: WebAssembly.Module,
  skvmBytes: Uint8Array,
  options: VisionDetectorOptions,
) {
  const instance = yield* RcRef.make({
    acquire: acquireVisionWasm(module, skvmBytes),
    idleTimeToLive: Duration.infinity,
  });
  yield* Effect.scoped(RcRef.get(instance));
  const exclusive = yield* Semaphore.make(1);
  const thresholds: WasmThresholds = {
    scoreMilli: Math.round((options.scoreThreshold ?? defaultScoreThreshold) * 1000),
    iouMilli: Math.round((options.iouThreshold ?? DEFAULT_IOU_THRESHOLD) * 1000),
    maxDetections: options.maxDetections ?? DEFAULT_MAX_DETECTIONS,
  };
  const detectPage = (rawInput: OcrPageInput): Effect.Effect<VisionPageResult, VisionError> =>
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
      const expectedLength = input.width * input.height * 4;
      if (input.rgba.byteLength !== expectedLength || !isWasmU32(expectedLength)) {
        return yield* visionFailure(
          VisionCodeValue.invalidInput,
          VisionOperationValue.detectPage,
          "RGBA buffer byte length does not match width * height * 4.",
        );
      }
      return yield* exclusive.withPermit(
        Effect.scoped(
          Effect.flatMap(RcRef.get(instance), (current) =>
            inferWasm(current, input, thresholds).pipe(
              Effect.ensuring(
                Effect.suspend(() =>
                  current.host.poisoned() ? RcRef.invalidate(instance) : Effect.void,
                ),
              ),
            ),
          ),
        ),
      );
    });
  return VisionDetector.of({ detectPage });
});
