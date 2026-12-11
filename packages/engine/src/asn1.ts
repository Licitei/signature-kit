import { Schema } from "effect";

export const Asn1ErrorCodeSchema = Schema.Literals([
  "asn1.DECODE_ERROR",
  "asn1.STRUCTURE_ERROR",
  "asn1.OID_ERROR",
]);
