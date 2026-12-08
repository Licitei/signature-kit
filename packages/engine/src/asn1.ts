import { Schema } from "effect";

export const Asn1ErrorCodeSchema = Schema.Literals([
  "asn1.DECODE_ERROR",
  "asn1.STRUCTURE_ERROR",
  "asn1.OID_ERROR",
]);
export type Asn1ErrorCode = (typeof Asn1ErrorCodeSchema)["Type"];
export const Asn1ErrorCodeValue = {
  decodeError: "asn1.DECODE_ERROR",
  structureError: "asn1.STRUCTURE_ERROR",
  oidError: "asn1.OID_ERROR",
} satisfies Record<string, Asn1ErrorCode>;

export const Asn1ErrorMessageLocaleSchema = Schema.Literals(["en-US", "pt-BR"]);
export type Asn1ErrorMessageLocale = (typeof Asn1ErrorMessageLocaleSchema)["Type"];
export const Asn1ErrorMessagesSchema = Schema.Record(
  Asn1ErrorMessageLocaleSchema,
  Schema.Record(Asn1ErrorCodeSchema, Schema.String),
);
export type Asn1ErrorMessages = (typeof Asn1ErrorMessagesSchema)["Type"];

export const asn1ErrorMessages = {
  "en-US": {
    "asn1.DECODE_ERROR": "Failed to decode DER.",
    "asn1.STRUCTURE_ERROR": "Unexpected ASN.1 structure.",
    "asn1.OID_ERROR": "Failed to decode OID.",
  },
  "pt-BR": {
    "asn1.DECODE_ERROR": "Não foi possível decodificar DER.",
    "asn1.STRUCTURE_ERROR": "Estrutura ASN.1 inesperada.",
    "asn1.OID_ERROR": "Não foi possível decodificar o OID.",
  },
} satisfies Record<Asn1ErrorMessageLocale, Record<Asn1ErrorCode, string>>;
