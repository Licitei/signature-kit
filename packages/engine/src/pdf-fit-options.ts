import { Schema } from "effect";
import { PdfCoreOptimizeOptionsSchema } from "./wasm/tool-schemas.js";

export const PdfFitOptionsSchema = Schema.Struct({
  maxBytes: Schema.Int.check(Schema.isGreaterThan(0)),
  reserveSignature: Schema.optional(Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))),
  split: Schema.optional(Schema.Boolean),
  options: Schema.optional(PdfCoreOptimizeOptionsSchema),
}).check(
  Schema.makeFilter(
    ({ maxBytes, reserveSignature = 0 }) =>
      reserveSignature < maxBytes || "reserveSignature must leave room below maxBytes",
  ),
);
export type PdfFitOptions = typeof PdfFitOptionsSchema.Type;
