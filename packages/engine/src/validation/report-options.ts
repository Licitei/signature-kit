import { Schema } from "effect";
import { StampTimeZone } from "../stamp-facts.js";
import { VerificationUrlSchema } from "../verification-link.js";
import { ValidationLocale } from "./report.js";
export const ValidationReportPdfOptionsSchema = Schema.Struct({
  locale: ValidationLocale,
  timeZone: Schema.optional(StampTimeZone),
  documentName: Schema.optional(Schema.String.check(Schema.isMaxLength(240))),
  verificationUrl: Schema.optional(VerificationUrlSchema),
  issuer: Schema.optional(Schema.String.check(Schema.isMaxLength(120))),
});
export type ValidationReportPdfOptions = (typeof ValidationReportPdfOptionsSchema)["Type"];
