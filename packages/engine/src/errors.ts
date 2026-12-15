import { Schema } from "effect";
import { ComposeErrorCode, composeErrorMessages } from "./composition/config.js";
import { LocalErrorCode, localErrorMessages } from "./rpc-signing.js";
import { ValidationErrorCode, validationErrorMessages } from "./validation/report.js";
import {
  ParsersErrorCode,
  parsersErrorMessages,
  PdfCoreErrorCodeSchema,
  PdfCoreErrorCodeValue,
  pdfCoreErrorMessages,
} from "./wasm/config.js";

export const SignatureKitErrorLocale = Schema.Literals(["pt-BR", "en-US"]);
export type SignatureKitErrorLocale = typeof SignatureKitErrorLocale.Type;

export const SignatureKitErrorSchema = Schema.Union([
  Schema.Struct({
    _tag: Schema.Literal("LocalError"),
    code: LocalErrorCode,
    pdfCode: Schema.optional(PdfCoreErrorCodeSchema),
  }),
  Schema.Struct({ _tag: Schema.Literal("PdfCoreError"), code: PdfCoreErrorCodeSchema }),
  Schema.Struct({ _tag: Schema.Literal("ComposeError"), code: ComposeErrorCode }),
  Schema.Struct({ _tag: Schema.Literal("ParsersError"), code: ParsersErrorCode }),
  Schema.Struct({ _tag: Schema.Literal("ValidationError"), code: ValidationErrorCode }),
]);
export type SignatureKitError = typeof SignatureKitErrorSchema.Type;

export const isSignatureKitError: (cause: unknown) => cause is SignatureKitError =
  Schema.is(SignatureKitErrorSchema);

const unexpected = {
  "pt-BR": "Ocorreu um erro inesperado.",
  "en-US": "An unexpected error occurred.",
} satisfies Record<SignatureKitErrorLocale, string>;

export const formatSignatureKitError = (
  error: unknown,
  locale: SignatureKitErrorLocale = "pt-BR",
): string => {
  if (!isSignatureKitError(error)) return unexpected[locale];
  switch (error._tag) {
    case "LocalError":
      return localErrorMessages[locale][
        error.pdfCode === PdfCoreErrorCodeValue.encryptedPdf && error.code !== "pdfWrongPassword"
          ? "pdfPasswordRequired"
          : error.code
      ];
    case "PdfCoreError":
      return pdfCoreErrorMessages[locale][error.code];
    case "ComposeError":
      return composeErrorMessages[locale][error.code];
    case "ParsersError":
      return parsersErrorMessages[locale][error.code];
    case "ValidationError":
      return validationErrorMessages[locale][error.code];
  }
};
