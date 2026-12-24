import { Duration, Schema } from "effect";
import type { Locale } from "../locale.js";

export const PdfLtvLevel = Schema.Literals(["B-B", "B-T", "B-LT", "B-LTA"]);
export type PdfLtvLevel = (typeof PdfLtvLevel)["Type"];

export const RevocationReason = Schema.Literals([
  "untrustedIssuer",
  "malformedEvidence",
  "invalidSignature",
  "unverifiableSignature",
  "unauthorizedResponder",
  "outsideValidity",
  "certificateMismatch",
  "unsupportedScope",
]);
export type RevocationReason = (typeof RevocationReason)["Type"];

export const CERTIFICATE_HOLD = 6;

export const CLOCK_SKEW = Duration.minutes(1);

export const RevokedVerdict = Schema.Struct({
  status: Schema.Literal("revoked"),
  at: Schema.Date,
  reason: Schema.optional(Schema.Int),
});
export type RevokedVerdict = (typeof RevokedVerdict)["Type"];

export const RevocationVerdict = Schema.Union([
  Schema.Struct({ status: Schema.Literal("good") }),
  Schema.Struct({ status: Schema.Literal("unknown") }),
  RevokedVerdict,
]);
export const RevocationReport = Schema.Union([
  Schema.Struct({ kind: Schema.Literal("notChecked") }),
  Schema.Struct({
    kind: Schema.Literal("embeddedEvidence"),
    ocspCount: Schema.Int,
    crlCount: Schema.Int,
    reasons: Schema.Array(RevocationReason),
  }),
  Schema.Struct({
    kind: Schema.Literal("verified"),
    source: Schema.Literals(["ocsp", "crl"]),
    result: RevocationVerdict,
  }),
]);
export type RevocationReport = (typeof RevocationReport)["Type"];

export const RevocationDataSchema = Schema.Struct({
  ocsp: Schema.optional(Schema.Array(Schema.Uint8Array)),
  crls: Schema.optional(Schema.Array(Schema.Uint8Array)),
});

export const revocationErrorMessages = {
  "en-US": {
    untrustedIssuer: "The revocation evidence issuer is not trusted.",
    malformedEvidence: "The revocation evidence is malformed.",
    invalidSignature: "The revocation evidence signature is invalid.",
    unverifiableSignature: "The revocation evidence signature could not be verified.",
    unauthorizedResponder: "The OCSP responder is not authorized for this certificate.",
    outsideValidity: "The revocation evidence is outside its validity period.",
    certificateMismatch: "The revocation evidence does not cover this certificate.",
    unsupportedScope: "The revocation evidence scope is not supported.",
  },
  "pt-BR": {
    untrustedIssuer: "O emissor da evidência de revogação não é confiável.",
    malformedEvidence: "A evidência de revogação está malformada.",
    invalidSignature: "A assinatura da evidência de revogação é inválida.",
    unverifiableSignature: "Não foi possível verificar a assinatura da evidência de revogação.",
    unauthorizedResponder: "O respondedor OCSP não está autorizado para este certificado.",
    outsideValidity: "A evidência de revogação está fora do período de validade.",
    certificateMismatch: "A evidência de revogação não corresponde a este certificado.",
    unsupportedScope: "O escopo da evidência de revogação não é suportado.",
  },
} satisfies Record<Locale, Record<typeof RevocationReason.Type, string>>;

export class RevocationError extends Schema.TaggedError<
  RevocationError,
  { readonly brand: unique symbol }
>()("RevocationError", {
  code: RevocationReason,
}) {
  get message(): string {
    return revocationErrorMessages["en-US"][this.code];
  }
}

const EvidenceOperation = Schema.Literals(["ocsp", "crl", "timestamp", "certificate"]);
export type EvidenceOperation = (typeof EvidenceOperation)["Type"];
export const EvidenceFetchCode = Schema.Literals([
  "invalidUrl",
  "blockedHost",
  "invalidRequest",
  "transport",
  "status",
  "response",
  "timeout",
]);
export type EvidenceFetchCode = (typeof EvidenceFetchCode)["Type"];

export const evidenceFetchErrorMessages = {
  "en-US": {
    invalidUrl: "The revocation or timestamp evidence URL is invalid.",
    blockedHost: "The evidence host is private, loopback or not allowed by the network policy.",
    invalidRequest: "The evidence request is invalid.",
    transport: "The evidence server could not be reached.",
    status: "The evidence server answered with an error status.",
    response: "The evidence server response is empty, too large or unreadable.",
    timeout: "The evidence request timed out.",
  },
  "pt-BR": {
    invalidUrl: "O endereço da evidência de revogação ou carimbo do tempo é inválido.",
    blockedHost:
      "O servidor de evidências é privado, local ou não é permitido pela política de rede.",
    invalidRequest: "A requisição de evidência é inválida.",
    transport: "Não foi possível conectar ao servidor de evidências.",
    status: "O servidor de evidências respondeu com um status de erro.",
    response: "A resposta do servidor de evidências está vazia, grande demais ou ilegível.",
    timeout: "A requisição de evidência excedeu o tempo limite.",
  },
} satisfies Record<Locale, Record<EvidenceFetchCode, string>>;

export class EvidenceFetchError extends Schema.TaggedError<
  EvidenceFetchError,
  { readonly brand: unique symbol }
>()("EvidenceFetchError", {
  code: EvidenceFetchCode,
  operation: EvidenceOperation,
  status: Schema.optional(Schema.Int),
}) {
  get message(): string {
    return evidenceFetchErrorMessages["en-US"][this.code];
  }
}
