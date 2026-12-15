import { Metric, Schema } from "effect";

export const Operation = Schema.Literals([
  "a1.open",
  "a1.read",
  "pdf.prepare",
  "pdf.sign",
  "pdf.render",
  "pdf.validate",
  "pdf.compose",
  "parser.parse",
  "cms.sign",
  "cms.verify",
  "batch.progress",
]);
export type Operation = typeof Operation.Type;

export const operationCount = Metric.counter("signatureKit.operations", {
  description: "SignatureKit operations by operation, status and error code",
  incremental: true,
});

export const operationDuration = Metric.timer("signatureKit.operation.duration", {
  description: "SignatureKit operation duration by operation, status and error code",
});
