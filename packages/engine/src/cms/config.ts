import { Match, Schema } from "effect";
import type { Locale } from "../locale.js";
import { Asn1ErrorCodeSchema } from "../asn1.js";
import { HashAlgorithmSchema } from "../crypto/config.js";
import type { HashAlgorithm } from "../crypto/config.js";
import { EvidenceFetchCode } from "../validation/config.js";

export const CmsErrorCodeSchema = Schema.Literals([
  "cms.ENCODE_ERROR",
  "cms.DECODE_ERROR",
  "cms.SIGN_ERROR",
  "cms.VERIFY_ERROR",
  "cms.DIGEST_MISMATCH",
  "cms.CHAIN_ERROR",
  "cms.UNSUPPORTED_ALGORITHM",
  "cms.TIMESTAMP_ERROR",
  "cms.POLICY_ERROR",
  "cms.UNSUPPORTED_SIGNER_COUNT",
  "cms.UNKNOWN",
]);
export type CmsErrorCode = (typeof CmsErrorCodeSchema)["Type"];
export const CmsErrorCodeValue = {
  encodeError: "cms.ENCODE_ERROR",
  decodeError: "cms.DECODE_ERROR",
  signError: "cms.SIGN_ERROR",
  verifyError: "cms.VERIFY_ERROR",
  digestMismatch: "cms.DIGEST_MISMATCH",
  chainError: "cms.CHAIN_ERROR",
  unsupportedAlgorithm: "cms.UNSUPPORTED_ALGORITHM",
  timestampError: "cms.TIMESTAMP_ERROR",
  policyError: "cms.POLICY_ERROR",
  unsupportedSignerCount: "cms.UNSUPPORTED_SIGNER_COUNT",
  unknown: "cms.UNKNOWN",
} satisfies Record<string, CmsErrorCode>;

export const cmsErrorMessages = {
  "en-US": {
    "cms.ENCODE_ERROR": "Failed to encode CMS SignedData.",
    "cms.DECODE_ERROR": "Failed to decode CMS/DER input.",
    "cms.SIGN_ERROR": "Failed to produce the CMS signature.",
    "cms.VERIFY_ERROR": "Failed to verify the CMS SignedData.",
    "cms.DIGEST_MISMATCH": "CMS message digest does not match the content.",
    "cms.CHAIN_ERROR": "Certificate chain validation failed.",
    "cms.UNSUPPORTED_ALGORITHM": "Unsupported CMS algorithm.",
    "cms.TIMESTAMP_ERROR": "RFC 3161 timestamp request failed.",
    "cms.POLICY_ERROR": "ICP-Brasil policy resolution failed.",
    "cms.UNSUPPORTED_SIGNER_COUNT": "CMS SignedData must contain exactly one SignerInfo.",
    "cms.UNKNOWN": "Unknown CMS failure.",
  },
  "pt-BR": {
    "cms.ENCODE_ERROR": "Não foi possível codificar a estrutura SignedData do CMS.",
    "cms.DECODE_ERROR": "Não foi possível decodificar os dados CMS/DER.",
    "cms.SIGN_ERROR": "Não foi possível gerar a assinatura CMS.",
    "cms.VERIFY_ERROR": "Não foi possível verificar a assinatura CMS.",
    "cms.DIGEST_MISMATCH": "O resumo criptográfico do CMS não corresponde ao conteúdo.",
    "cms.CHAIN_ERROR": "Não foi possível validar a cadeia de certificados.",
    "cms.UNSUPPORTED_ALGORITHM": "O algoritmo CMS não é compatível.",
    "cms.TIMESTAMP_ERROR": "Não foi possível obter o carimbo do tempo RFC 3161.",
    "cms.POLICY_ERROR": "Não foi possível determinar a política da ICP-Brasil.",
    "cms.UNSUPPORTED_SIGNER_COUNT":
      "A estrutura SignedData do CMS deve conter exatamente um SignerInfo.",
    "cms.UNKNOWN": "Falha desconhecida no CMS.",
  },
} satisfies Record<Locale, Record<CmsErrorCode, string>>;

const cmsErrorReasonOverridableByCode = {
  "cms.ENCODE_ERROR": true,
  "cms.DECODE_ERROR": true,
  "cms.SIGN_ERROR": true,
  "cms.VERIFY_ERROR": true,
  "cms.DIGEST_MISMATCH": false,
  "cms.CHAIN_ERROR": true,
  "cms.UNSUPPORTED_ALGORITHM": true,
  "cms.TIMESTAMP_ERROR": true,
  "cms.POLICY_ERROR": true,
  "cms.UNSUPPORTED_SIGNER_COUNT": false,
  "cms.UNKNOWN": true,
} satisfies Record<CmsErrorCode, boolean>;

export const CmsOperationSchema = Schema.Literals([
  "cms.parse",
  "cms.attributes",
  "cms.sign",
  "cms.verify",
  "cms.encode",
  "cms.timestamp",
  "cms.policy",
]);
export type CmsOperation = (typeof CmsOperationSchema)["Type"];
export const CmsOperationValue = {
  parse: "cms.parse",
  attributes: "cms.attributes",
  sign: "cms.sign",
  verify: "cms.verify",
  encode: "cms.encode",
  timestamp: "cms.timestamp",
  policy: "cms.policy",
} satisfies Record<string, CmsOperation>;

export const CmsSchemaNameSchema = Schema.Literals([
  "DetachedCmsOptions",
  "DetachedCmsVerificationOptions",
  "InspectDetachedSignedDataInput",
  "TimestampImprintRequest",
  "VerifyDetachedSignedDataEvidenceInput",
]);
export type CmsSchemaName = (typeof CmsSchemaNameSchema)["Type"];

export const hashAlgorithmOid = (algorithm: HashAlgorithm): string =>
  Match.value(algorithm).pipe(
    Match.when("sha256", () => "2.16.840.1.101.3.4.2.1"),
    Match.when("sha1", () => "1.3.14.3.2.26"),
    Match.when("sha384", () => "2.16.840.1.101.3.4.2.2"),
    Match.when("sha512", () => "2.16.840.1.101.3.4.2.3"),
    Match.exhaustive,
  );

export const CmsOid = {
  data: "1.2.840.113549.1.7.1",
  signedData: "1.2.840.113549.1.7.2",
  contentType: "1.2.840.113549.1.9.3",
  messageDigest: "1.2.840.113549.1.9.4",
  signingTime: "1.2.840.113549.1.9.5",
  signingCertificateV2: "1.2.840.113549.1.9.16.2.47",
  signaturePolicy: "1.2.840.113549.1.9.16.2.15",
  timeStampToken: "1.2.840.113549.1.9.16.2.14",
};

export const IcpBrasilPolicySchema = Schema.Struct({
  policyOid: Schema.NonEmptyString,
  policyHash: Schema.Uint8Array,
  policyHashAlgorithm: HashAlgorithmSchema,
  policyUri: Schema.NonEmptyString,
});
export type IcpBrasilPolicy = (typeof IcpBrasilPolicySchema)["Type"];

export const MAX_NATIVE_TIMEOUT_MILLIS = 2 ** 31 - 1;
export const TimeoutMillisSchema = Schema.Int.pipe(
  Schema.check(Schema.isBetween({ minimum: 0, maximum: MAX_NATIVE_TIMEOUT_MILLIS })),
);
export type TimeoutMillis = (typeof TimeoutMillisSchema)["Type"];

export const DetachedSignerOptionsSchema = Schema.Struct({
  certificateDer: Schema.Uint8Array,
  chainDer: Schema.Array(Schema.Uint8Array),
  hashAlgorithm: HashAlgorithmSchema.pick(["sha256", "sha384", "sha512"]),
});
export type DetachedSignerOptions = (typeof DetachedSignerOptionsSchema)["Type"];

export const DetachedSignatureOptionsSchema = Schema.Struct({
  messageDigest: Schema.Uint8Array,
  signingTime: Schema.optional(Schema.Date),
  icpBrasil: Schema.optional(IcpBrasilPolicySchema),
});
export type DetachedSignatureOptions = (typeof DetachedSignatureOptionsSchema)["Type"];

export const VerifyDetachedSignedDataInputSchema = Schema.Struct({
  cms: Schema.Uint8Array,
  content: Schema.Uint8Array,
  trustedRoots: Schema.optional(Schema.Array(Schema.Uint8Array)),
});
export type VerifyDetachedSignedDataInput = (typeof VerifyDetachedSignedDataInputSchema)["Type"];

export const VerifyDetachedSignedDataEvidenceInputSchema =
  VerifyDetachedSignedDataInputSchema.mapFields((fields) => ({
    ...fields,
    at: Schema.optional(Schema.Date),
    certificates: Schema.optional(Schema.Array(Schema.Uint8Array)),
  }));
export type VerifyDetachedSignedDataEvidenceInput =
  (typeof VerifyDetachedSignedDataEvidenceInputSchema)["Type"];

export const CmsRevocationStatusSchema = Schema.Literals([
  "checked",
  "partial",
  "revoked",
  "failed",
  "not_checked",
]);
export type CmsRevocationStatus = (typeof CmsRevocationStatusSchema)["Type"];

export const CmsVerifyResultSchema = Schema.Struct({
  valid: Schema.Boolean,
  chainValid: Schema.Boolean,
  revocationStatus: CmsRevocationStatusSchema,
  signerSerialNumber: Schema.NullOr(Schema.String),
});
export type CmsVerifyResult = (typeof CmsVerifyResultSchema)["Type"];

export class CmsError extends Schema.TaggedError<CmsError, { readonly brand: unique symbol }>()(
  "CmsError",
  {
    code: CmsErrorCodeSchema,
    reason: Schema.optional(Schema.String),
    operation: Schema.optional(CmsOperationSchema),
    asn1Code: Schema.optional(Asn1ErrorCodeSchema),
    signerCount: Schema.optional(Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))),
    evidenceCode: Schema.optional(EvidenceFetchCode),
    status: Schema.optional(Schema.Int),
    schemaName: Schema.optional(CmsSchemaNameSchema),
    issueMessage: Schema.optional(Schema.String),
  },
) {
  get message(): string {
    const base = cmsErrorMessages["en-US"][this.code];
    const defaultMessage =
      this.evidenceCode === undefined
        ? base
        : `${base} (${this.evidenceCode}${this.status === undefined ? "" : `, HTTP ${this.status}`})`;
    return cmsErrorReasonOverridableByCode[this.code]
      ? (this.reason ?? defaultMessage)
      : defaultMessage;
  }
}
