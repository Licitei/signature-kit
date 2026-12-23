import { Schema, Struct } from "effect";
import { Locale } from "./locale.js";
import {
  CertificateError,
  CertificateErrorCodeSchema,
  certificateErrorMessages,
} from "./certificates/config.js";
import { CmsErrorCodeSchema, cmsErrorMessages } from "./cms/config.js";
import { ComposeError, ComposeErrorCode, composeErrorMessages } from "./composition/config.js";
import { LocalErrorCode, localErrorMessages } from "./contracts/signing.js";
import { CryptoError, CryptoErrorCodeSchema, cryptoErrorMessages } from "./crypto/config.js";
import {
  NetworkPolicyError,
  NetworkPolicyErrorCode,
  networkPolicyErrorMessages,
} from "./network-policy-error.js";
import {
  EvidenceFetchCode,
  evidenceFetchErrorMessages,
  RevocationError,
  RevocationReason,
  revocationErrorMessages,
} from "./validation/config.js";
import { VisionErrorCodeSchema, visionErrorMessages } from "./vision-errors.js";
import { ValidationErrorCode, validationErrorMessages } from "./validation/report.js";
import {
  ParsersErrorCode,
  parsersErrorMessages,
  PdfCoreError,
  PdfCoreErrorCodeSchema,
  PdfCoreErrorCodeValue,
  pdfCoreErrorMessages,
} from "./wasm/config.js";

export {
  CertificateError,
  ComposeError,
  CryptoError,
  NetworkPolicyError,
  PdfCoreError,
  PdfCoreErrorCodeValue,
  RevocationError,
};

export const SignatureKitErrorLocale = Locale;
export type SignatureKitErrorLocale = typeof SignatureKitErrorLocale.Type;

const CertificateLocalCode = LocalErrorCode.pick([
  "invalidPkcs12",
  "pkcs12LimitExceeded",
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
  ...CmsErrorCodeSchema.literals,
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

type FamilyMessages = {
  readonly CertificateError: Record<CertificateErrorFamilyCode, string>;
  readonly PdfError: Record<PdfErrorCode, string>;
  readonly SigningError: Record<SigningErrorCode, string>;
  readonly ComposeError: Record<ComposeErrorCode, string>;
  readonly ParserError: Record<ParserErrorCode, string>;
  readonly RuntimeError: Record<RuntimeErrorCode, string>;
  readonly CryptoError: Record<typeof CryptoErrorCodeSchema.Type, string>;
  readonly RevocationError: Record<typeof RevocationReason.Type, string>;
  readonly NetworkPolicyError: Record<NetworkPolicyErrorCode, string>;
};

const familyMessages = (locale: SignatureKitErrorLocale): FamilyMessages => ({
  CertificateError: {
    ...certificateErrorMessages[locale],
    ...pickLocal(locale, CertificateLocalCode.literals),
  },
  PdfError: { ...pdfCoreErrorMessages[locale], ...pickLocal(locale, PdfLocalCode.literals) },
  SigningError: {
    ...pickLocal(locale, SigningLocalCode.literals),
    ...cmsErrorMessages[locale],
    ...validationErrorMessages[locale],
  },
  ComposeError: composeErrorMessages[locale],
  ParserError: parsersErrorMessages[locale],
  RuntimeError: {
    ...pickLocal(locale, RuntimeLocalCode.literals),
    ...visionErrorMessages[locale],
    ...evidenceFetchErrorMessages[locale],
  },
  CryptoError: cryptoErrorMessages[locale],
  RevocationError: revocationErrorMessages[locale],
  NetworkPolicyError: networkPolicyErrorMessages[locale],
});

export const signatureKitErrorMessages: Record<SignatureKitErrorLocale, FamilyMessages> = {
  "pt-BR": familyMessages("pt-BR"),
  "en-US": familyMessages("en-US"),
};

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
  Schema.Struct({ _tag: Schema.Literal("PdfCoreError"), code: PdfCoreErrorCodeSchema }),
  localMember(PdfLocalCode),
]);
export const SigningErrorFamily = Schema.Union([
  Schema.Struct({ _tag: Schema.Literal("CmsError"), code: CmsErrorCodeSchema }),
  Schema.Struct({ _tag: Schema.Literal("ValidationError"), code: ValidationErrorCode }),
  localMember(SigningLocalCode),
]);
export const ComposeErrorFamily = Schema.Union([
  Schema.Struct({ _tag: Schema.Literal("ComposeError"), code: ComposeErrorCode }),
]);
export const ParserErrorFamily = Schema.Union([
  Schema.Struct({ _tag: Schema.Literal("ParsersError"), code: ParsersErrorCode }),
]);
export const RuntimeErrorFamily = Schema.Union([
  Schema.Struct({ _tag: Schema.Literal("VisionError"), code: VisionErrorCodeSchema }),
  Schema.Struct({ _tag: Schema.Literal("EvidenceFetchError"), code: EvidenceFetchCode }),
  localMember(RuntimeLocalCode),
]);
export const CryptoErrorFamily = Schema.Struct({
  _tag: Schema.Literal("CryptoError"),
  code: CryptoErrorCodeSchema,
});
export const RevocationErrorFamily = Schema.Struct({
  _tag: Schema.Literal("RevocationError"),
  code: RevocationReason,
});
export const NetworkPolicyErrorFamily = Schema.Struct({
  _tag: Schema.Literal("NetworkPolicyError"),
  code: NetworkPolicyErrorCode,
});

export const SignatureKitErrorSchema = Schema.Union([
  CertificateErrorFamily,
  PdfErrorFamily,
  SigningErrorFamily,
  ComposeErrorFamily,
  ParserErrorFamily,
  RuntimeErrorFamily,
  CryptoErrorFamily,
  RevocationErrorFamily,
  NetworkPolicyErrorFamily,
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
const isCryptoError = Schema.is(CryptoErrorFamily);
const isRevocationError = Schema.is(RevocationErrorFamily);
const isNetworkPolicyError = Schema.is(NetworkPolicyErrorFamily);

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
  if (isCryptoError(error)) return messages.CryptoError[error.code];
  if (isRevocationError(error)) return messages.RevocationError[error.code];
  if (isNetworkPolicyError(error)) return messages.NetworkPolicyError[error.code];
  return unexpected[locale];
};
