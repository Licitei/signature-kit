import { Schema } from "effect";
import type { Locale } from "../locale.js";
import { Asn1ErrorCodeSchema } from "../asn1.js";

const cnpjDigits = Schema.String.check(Schema.isPattern(/^\d{14}$/));
const cpfDigits = Schema.String.check(Schema.isPattern(/^\d{11}$/));

export const BrazilianFieldsSchema = Schema.Struct({
  cnpj: Schema.NullOr(cnpjDigits),
  cpf: Schema.NullOr(cpfDigits),
});

export const CertificateErrorCodeSchema = Schema.Literals(["certificates.X509_PARSE_FAILED"]);
export type CertificateErrorCode = typeof CertificateErrorCodeSchema.Type;

export const CertificateOperationSchema = Schema.Literals(["x509.parse", "schema.decode"]);
export type CertificateOperation = typeof CertificateOperationSchema.Type;
export const CertificateOperationValue = {
  x509Parse: "x509.parse",
  schemaDecode: "schema.decode",
} satisfies Record<string, CertificateOperation>;

export const certificateErrorMessages = {
  "en-US": {
    "certificates.X509_PARSE_FAILED": "The X.509 certificate could not be read.",
  },
  "pt-BR": {
    "certificates.X509_PARSE_FAILED": "Não foi possível ler o certificado X.509.",
  },
} satisfies Record<Locale, Record<CertificateErrorCode, string>>;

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
