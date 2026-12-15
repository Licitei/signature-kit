import { Schema } from "effect";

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
export const RevocationVerdict = Schema.Union([
  Schema.Struct({ status: Schema.Literal("good") }),
  Schema.Struct({ status: Schema.Literal("unknown") }),
  Schema.Struct({
    status: Schema.Literal("revoked"),
    at: Schema.Date,
    reason: Schema.optional(Schema.Int),
  }),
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

export class RevocationError extends Schema.TaggedError<
  RevocationError,
  { readonly brand: unique symbol }
>()("RevocationError", {
  code: RevocationReason,
}) {}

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
} satisfies Record<"en-US" | "pt-BR", Record<EvidenceFetchCode, string>>;

export class EvidenceFetchError extends Schema.TaggedError<
  EvidenceFetchError,
  { readonly brand: unique symbol }
>()("EvidenceFetchError", {
  code: EvidenceFetchCode,
  operation: EvidenceOperation,
  status: Schema.optional(Schema.Int),
}) {}
