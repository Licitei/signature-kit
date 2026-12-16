import { Schema } from "effect";
import { WasmLoadPhase } from "./composition/config.js";
import type { Locale } from "./locale.js";

export const VisionErrorCodeSchema = Schema.Literals([
  "vision.MODEL_NOT_LOADED",
  "vision.MODEL_CORRUPT",
  "vision.BACKEND_UNAVAILABLE",
  "vision.INVALID_INPUT",
  "vision.INFERENCE_FAILED",
  "vision.UNSUPPORTED_FORMAT",
]);
export type VisionErrorCode = (typeof VisionErrorCodeSchema)["Type"];

export const VisionOperationSchema = Schema.Literals([
  "ocr.recognizePage",
  "vision.detectPage",
  "vision.loadModel",
]);
export type VisionOperation = (typeof VisionOperationSchema)["Type"];

export const VisionSchemaNameSchema = Schema.Literals([
  "OcrPageInput",
  "VisionDetectorOptions",
  "VisionPageResult",
  "WasmVisionBindings",
]);
export type VisionSchemaName = (typeof VisionSchemaNameSchema)["Type"];

const visionErrorMessagesEnUs = {
  "vision.MODEL_NOT_LOADED": "The vision model has not been loaded.",
  "vision.MODEL_CORRUPT": "The vision model weights failed integrity verification.",
  "vision.BACKEND_UNAVAILABLE": "The requested vision inference backend is unavailable.",
  "vision.INVALID_INPUT": "The page image input for vision inference is invalid.",
  "vision.INFERENCE_FAILED": "Vision inference failed on the rendered page.",
  "vision.UNSUPPORTED_FORMAT": "The vision model binary format or version is unsupported.",
} satisfies Record<VisionErrorCode, string>;

export const visionErrorMessages = {
  "en-US": visionErrorMessagesEnUs,
  "pt-BR": {
    "vision.MODEL_NOT_LOADED": "O modelo de visão ainda não foi carregado.",
    "vision.MODEL_CORRUPT": "Os pesos do modelo de visão falharam na verificação de integridade.",
    "vision.BACKEND_UNAVAILABLE":
      "O backend de inferência de visão solicitado não está disponível.",
    "vision.INVALID_INPUT": "A imagem de página informada para inferência de visão é inválida.",
    "vision.INFERENCE_FAILED": "A inferência de visão falhou na página renderizada.",
    "vision.UNSUPPORTED_FORMAT":
      "O formato binário ou a versão do modelo de visão não é suportado.",
  },
} satisfies Record<Locale, Record<VisionErrorCode, string>>;

export class VisionError extends Schema.TaggedError<
  VisionError,
  { readonly brand: unique symbol }
>()("VisionError", {
  code: VisionErrorCodeSchema,
  operation: Schema.optional(VisionOperationSchema),
  reason: Schema.optional(Schema.String),
  phase: Schema.optional(WasmLoadPhase),
  schemaName: Schema.optional(VisionSchemaNameSchema),
  issueMessage: Schema.optional(Schema.String),
}) {
  get message(): string {
    return this.reason ?? visionErrorMessagesEnUs[this.code];
  }
}
