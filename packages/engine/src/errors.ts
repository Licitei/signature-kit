import { Schema, Struct } from "effect";
import { CertificateError, CertificateErrorCodeSchema } from "./certificates/config.js";
import { ComposeError, ComposeErrorCode, composeErrorMessages } from "./composition/config.js";
import { LocalErrorCode, localErrorMessages } from "./contracts/signing.js";
import { EvidenceFetchCode, evidenceFetchErrorMessages } from "./validation/config.js";
import { VisionErrorCodeSchema, visionErrorMessages } from "./vision-errors.js";
import {
  ValidationErrorCode,
  ValidationLocale,
  validationErrorMessages,
} from "./validation/report.js";
import {
  ParsersErrorCode,
  parsersErrorMessages,
  PdfCoreErrorCodeSchema,
  PdfCoreErrorCodeValue,
  pdfCoreErrorMessages,
} from "./wasm/config.js";

export { CertificateError, ComposeError };

export const SignatureKitErrorLocale = ValidationLocale;
export type SignatureKitErrorLocale = typeof SignatureKitErrorLocale.Type;

const CertificateLocalCode = LocalErrorCode.pick([
  "invalidPkcs12",
  "wrongPassword",
  "sessionClosed",
  "staleGeneration",
  "certificateExpired",
  "certificateNotYetValid",
  "keyImportFailed",
]);

const PdfLocalCode = LocalErrorCode.pick([
  "pdfInspectFailed",
  "pdfOptimizeFailed",
  "pdfTransformFailed",
  "pdfSplitFailed",
  "pdfComposeFailed",
  "pdfRenderFailed",
  "invalidPageIndex",
  "renderTooLarge",
  "canvasUnavailable",
  "pdfReadFailed",
  "pdfPasswordRequired",
  "pdfWrongPassword",
  "zipCreateFailed",
  "zipExtractFailed",
]);

const SigningLocalCode = LocalErrorCode.pick([
  "digestFailed",
  "signFailed",
  "pdfPrepareFailed",
  "validationDataFailed",
  "documentTimestampFailed",
  "placementNoMatch",
  "placementAmbiguous",
  "placementRectOutsidePage",
  "placementDuplicateName",
  "fieldNotFound",
  "fieldAmbiguous",
  "fieldSigned",
  "documentLocked",
  "signatoryMismatch",
  "stampIdentityMismatch",
  "stampNameMissing",
  "stampTimeOutOfRange",
  "stampNeedsVisibleField",
  "rubricForeignValue",
  "preparationExpired",
  "preparationUnknown",
  "preparationStale",
  "signatureTooLarge",
  "selfVerificationFailed",
]);

const RuntimeLocalCode = LocalErrorCode.pick([
  "staleHandle",
  "unknownHandle",
  "protocolMismatch",
  "workerUnavailable",
  "workerTimeout",
  "operationUnavailable",
  "runtimeClosed",
  "batchUnknown",
  "batchTransition",
  "batchSelection",
  "itemExceedsBudget",
  "batchBudgetFull",
  "batchExecutionFailed",
]);

export const CertificateErrorFamilyCode = Schema.Literals([
  ...CertificateErrorCodeSchema.literals,
  ...CertificateLocalCode.literals,
]);
export type CertificateErrorFamilyCode = typeof CertificateErrorFamilyCode.Type;

export const PdfErrorCode = Schema.Literals([
  ...PdfCoreErrorCodeSchema.literals,
  ...PdfLocalCode.literals,
]);
export type PdfErrorCode = typeof PdfErrorCode.Type;

export const SigningErrorCode = Schema.Literals([
  ...SigningLocalCode.literals,
  ...ValidationErrorCode.literals,
]);
export type SigningErrorCode = typeof SigningErrorCode.Type;

export const ParserErrorCode = ParsersErrorCode;
export type ParserErrorCode = typeof ParserErrorCode.Type;

export const RuntimeErrorCode = Schema.Literals([
  ...RuntimeLocalCode.literals,
  ...VisionErrorCodeSchema.literals,
  ...EvidenceFetchCode.literals,
]);
export type RuntimeErrorCode = typeof RuntimeErrorCode.Type;

const pickLocal = <const Codes extends ReadonlyArray<LocalErrorCode>>(
  locale: SignatureKitErrorLocale,
  codes: Codes,
) => Struct.pick(localErrorMessages[locale], codes);

const certificateMessages = (locale: SignatureKitErrorLocale) => ({
  "certificates.X509_PARSE_FAILED":
    locale === "pt-BR"
      ? "Não foi possível ler o certificado X.509."
      : "The X.509 certificate could not be read.",
  ...pickLocal(locale, CertificateLocalCode.literals),
});

type FamilyMessages = {
  readonly CertificateError: Record<CertificateErrorFamilyCode, string>;
  readonly PdfError: Record<PdfErrorCode, string>;
  readonly SigningError: Record<SigningErrorCode, string>;
  readonly ComposeError: Record<ComposeErrorCode, string>;
  readonly ParserError: Record<ParserErrorCode, string>;
  readonly RuntimeError: Record<RuntimeErrorCode, string>;
};

const familyMessages = (locale: SignatureKitErrorLocale): FamilyMessages => ({
  CertificateError: certificateMessages(locale),
  PdfError: { ...pdfCoreErrorMessages[locale], ...pickLocal(locale, PdfLocalCode.literals) },
  SigningError: {
    ...pickLocal(locale, SigningLocalCode.literals),
    ...validationErrorMessages[locale],
  },
  ComposeError: composeErrorMessages[locale],
  ParserError: parsersErrorMessages[locale],
  RuntimeError: {
    ...pickLocal(locale, RuntimeLocalCode.literals),
    ...visionErrorMessages[locale],
    ...evidenceFetchErrorMessages[locale],
  },
});

export const signatureKitErrorMessages: Record<SignatureKitErrorLocale, FamilyMessages> = {
  "pt-BR": familyMessages("pt-BR"),
  "en-US": familyMessages("en-US"),
};

export class PdfError extends Schema.TaggedError<PdfError, { readonly brand: unique symbol }>()(
  "PdfError",
  { code: PdfErrorCode, reason: Schema.optional(Schema.String) },
) {
  get message(): string {
    return this.reason ?? signatureKitErrorMessages["en-US"].PdfError[this.code];
  }
}

export class SigningError extends Schema.TaggedError<
  SigningError,
  { readonly brand: unique symbol }
>()("SigningError", { code: SigningErrorCode, reason: Schema.optional(Schema.String) }) {
  get message(): string {
    return this.reason ?? signatureKitErrorMessages["en-US"].SigningError[this.code];
  }
}

export class ParserError extends Schema.TaggedError<
  ParserError,
  { readonly brand: unique symbol }
>()("ParserError", { code: ParserErrorCode, reason: Schema.optional(Schema.String) }) {
  get message(): string {
    return this.reason ?? signatureKitErrorMessages["en-US"].ParserError[this.code];
  }
}

export class RuntimeError extends Schema.TaggedError<
  RuntimeError,
  { readonly brand: unique symbol }
>()("RuntimeError", { code: RuntimeErrorCode, reason: Schema.optional(Schema.String) }) {
  get message(): string {
    return this.reason ?? signatureKitErrorMessages["en-US"].RuntimeError[this.code];
  }
}

const localMember = <Code extends Schema.Literals<ReadonlyArray<LocalErrorCode>>>(code: Code) =>
  Schema.Struct({
    _tag: Schema.Literal("LocalError"),
    code,
    pdfCode: Schema.optional(PdfCoreErrorCodeSchema),
  });

export const CertificateErrorFamily = Schema.Union([
  Schema.Struct({ _tag: Schema.Literal("CertificateError"), code: CertificateErrorCodeSchema }),
  localMember(CertificateLocalCode),
]);
export const PdfErrorFamily = Schema.Union([
  Schema.Struct({ _tag: Schema.Literal("PdfError"), code: PdfErrorCode }),
  Schema.Struct({ _tag: Schema.Literal("PdfCoreError"), code: PdfCoreErrorCodeSchema }),
  localMember(PdfLocalCode),
]);
export const SigningErrorFamily = Schema.Union([
  Schema.Struct({ _tag: Schema.Literal("SigningError"), code: SigningErrorCode }),
  Schema.Struct({ _tag: Schema.Literal("ValidationError"), code: ValidationErrorCode }),
  localMember(SigningLocalCode),
]);
export const ComposeErrorFamily = Schema.Union([
  Schema.Struct({ _tag: Schema.Literal("ComposeError"), code: ComposeErrorCode }),
]);
export const ParserErrorFamily = Schema.Union([
  Schema.Struct({ _tag: Schema.Literal("ParserError"), code: ParserErrorCode }),
  Schema.Struct({ _tag: Schema.Literal("ParsersError"), code: ParsersErrorCode }),
]);
export const RuntimeErrorFamily = Schema.Union([
  Schema.Struct({ _tag: Schema.Literal("RuntimeError"), code: RuntimeErrorCode }),
  Schema.Struct({ _tag: Schema.Literal("VisionError"), code: VisionErrorCodeSchema }),
  Schema.Struct({ _tag: Schema.Literal("EvidenceFetchError"), code: EvidenceFetchCode }),
  localMember(RuntimeLocalCode),
]);

export const SignatureKitErrorSchema = Schema.Union([
  CertificateErrorFamily,
  PdfErrorFamily,
  SigningErrorFamily,
  ComposeErrorFamily,
  ParserErrorFamily,
  RuntimeErrorFamily,
]);
export type SignatureKitError = typeof SignatureKitErrorSchema.Type;

export const isSignatureKitError: (cause: unknown) => cause is SignatureKitError =
  Schema.is(SignatureKitErrorSchema);

const isCertificateError = Schema.is(CertificateErrorFamily);
const isPdfError = Schema.is(PdfErrorFamily);
const isSigningError = Schema.is(SigningErrorFamily);
const isComposeError = Schema.is(ComposeErrorFamily);
const isParserError = Schema.is(ParserErrorFamily);
const isRuntimeError = Schema.is(RuntimeErrorFamily);

const unexpected = {
  "pt-BR": "Ocorreu um erro inesperado.",
  "en-US": "An unexpected error occurred.",
} satisfies Record<SignatureKitErrorLocale, string>;

const passwordRequired = (error: SignatureKitError) =>
  error._tag === "LocalError" &&
  error.pdfCode === PdfCoreErrorCodeValue.encryptedPdf &&
  error.code !== "pdfWrongPassword";

export const formatSignatureKitError = (
  error: unknown,
  locale: SignatureKitErrorLocale = "pt-BR",
): string => {
  if (!isSignatureKitError(error)) return unexpected[locale];
  const messages = signatureKitErrorMessages[locale];
  if (passwordRequired(error)) return messages.PdfError.pdfPasswordRequired;
  if (isCertificateError(error)) return messages.CertificateError[error.code];
  if (isPdfError(error)) return messages.PdfError[error.code];
  if (isSigningError(error)) return messages.SigningError[error.code];
  if (isComposeError(error)) return messages.ComposeError[error.code];
  if (isParserError(error)) return messages.ParserError[error.code];
  if (isRuntimeError(error)) return messages.RuntimeError[error.code];
  return unexpected[locale];
};
