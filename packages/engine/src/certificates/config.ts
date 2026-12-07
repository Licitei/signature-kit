import { Schema } from "effect";
import { Asn1ErrorCodeSchema } from "../asn1/asn1.js";

const cnpjDigits = Schema.String.check(Schema.isPattern(/^\d{14}$/));
const cpfDigits = Schema.String.check(Schema.isPattern(/^\d{11}$/));
export const CertificateSubjectSchema = Schema.Struct({
  commonName: Schema.NullOr(Schema.String),
  organization: Schema.NullOr(Schema.String),
  organizationalUnit: Schema.NullOr(Schema.String),
  country: Schema.NullOr(Schema.String),
  state: Schema.NullOr(Schema.String),
  locality: Schema.NullOr(Schema.String),
  raw: Schema.String,
});
export type CertificateSubject = (typeof CertificateSubjectSchema)["Type"];

export const CertificateIssuerSchema = Schema.Struct({
  commonName: Schema.NullOr(Schema.String),
  organization: Schema.NullOr(Schema.String),
  country: Schema.NullOr(Schema.String),
  raw: Schema.String,
});
export type CertificateIssuer = (typeof CertificateIssuerSchema)["Type"];

export const CertificateValiditySchema = Schema.Struct({
  notBefore: Schema.Date,
  notAfter: Schema.Date,
});
export type CertificateValidity = (typeof CertificateValiditySchema)["Type"];

export const BrazilianFieldsSchema = Schema.Struct({
  cnpj: Schema.NullOr(cnpjDigits),
  cpf: Schema.NullOr(cpfDigits),
});
export type BrazilianFields = (typeof BrazilianFieldsSchema)["Type"];

export const CertificateErrorCodeSchema = Schema.Literals(["certificates.X509_PARSE_FAILED"]);
export type CertificateErrorCode = typeof CertificateErrorCodeSchema.Type;
export const CertificateErrorCodeValue = {
  x509ParseFailed: "certificates.X509_PARSE_FAILED",
} satisfies Record<string, CertificateErrorCode>;

export const CertificateOperationSchema = Schema.Literals(["x509.parse", "schema.decode"]);
export type CertificateOperation = typeof CertificateOperationSchema.Type;
export const CertificateOperationValue = {
  x509Parse: "x509.parse",
  schemaDecode: "schema.decode",
} satisfies Record<string, CertificateOperation>;

export const certificateErrorMessages = {
  "en-US": {
    "certificates.X509_PARSE_FAILED": "X.509 parsing failed.",
  },
  "pt-BR": {
    "certificates.X509_PARSE_FAILED": "Não foi possível ler o certificado X.509.",
  },
} satisfies Record<"en-US" | "pt-BR", Record<CertificateErrorCode, string>>;

export class CertificateError extends Schema.TaggedError<
  CertificateError,
  { readonly brand: unique symbol }
>()("CertificateError", {
  code: CertificateErrorCodeSchema,
  reason: Schema.optional(Schema.String),
  operation: Schema.optional(CertificateOperationSchema),
  schemaName: Schema.optional(Schema.String),
  issueMessage: Schema.optional(Schema.String),
  asn1Code: Schema.optional(Asn1ErrorCodeSchema),
}) {
  get message(): string {
    return this.reason ?? certificateErrorMessages["en-US"][this.code];
  }
}
