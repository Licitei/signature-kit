import { Cause, Effect, Exit, Schema, Tracer } from "effect";
import { CertificateErrorCodeSchema } from "./certificates/config.js";
import { CmsErrorCodeSchema } from "./cms/config.js";
import { ComposeErrorCode } from "./composition/config.js";
import { CryptoErrorCodeSchema } from "./crypto/config.js";
import { LocalErrorCode } from "./contracts/signing.js";
import { ValidationErrorCode } from "./validation/report.js";
import { ParsersErrorCode, PdfCoreErrorCodeSchema } from "./wasm/config.js";

export const EventErrorCode = Schema.Union([
  LocalErrorCode,
  PdfCoreErrorCodeSchema,
  ComposeErrorCode,
  ParsersErrorCode,
  ValidationErrorCode,
  CmsErrorCodeSchema,
  CryptoErrorCodeSchema,
  CertificateErrorCodeSchema,
  Schema.Literal("unexpected"),
]);
export type EventErrorCode = typeof EventErrorCode.Type;

const CodedCause = Schema.Struct({ code: EventErrorCode });

export const toEventErrorCode = (cause: unknown): EventErrorCode =>
  Schema.is(CodedCause)(cause) ? cause.code : "unexpected";

const Tagged = Schema.Struct({ _tag: Schema.String });

export const sanitizeExit = <A, E>(exit: Exit.Exit<A, E>): Exit.Exit<A, unknown> => {
  if (Exit.isSuccess(exit) || Cause.hasInterruptsOnly(exit.cause)) return exit;
  const cause = Cause.squash(exit.cause);
  const code = toEventErrorCode(cause);
  return Exit.fail({
    name: code !== "unexpected" && Schema.is(Tagged)(cause) ? cause._tag : "UnexpectedError",
    message: code,
  });
};

const sanitizedSpan = (span: Tracer.Span): Tracer.Span => ({
  _tag: "Span",
  name: span.name,
  spanId: span.spanId,
  traceId: span.traceId,
  parent: span.parent,
  annotations: span.annotations,
  get status() {
    return span.status;
  },
  get attributes() {
    return span.attributes;
  },
  get links() {
    return span.links;
  },
  sampled: span.sampled,
  kind: span.kind,
  end: (endTime, exit) => span.end(endTime, sanitizeExit(exit)),
  attribute: (key, value) => span.attribute(key, value),
  event: (name, startTime, attributes) => span.event(name, startTime, attributes),
  addLinks: (links) => span.addLinks(links),
});

const SanitizedTracer = Symbol.for("@signature-kit/engine/SanitizedTracer");

export const sanitizingTracer = (tracer: Tracer.Tracer): Tracer.Tracer =>
  SanitizedTracer in tracer
    ? tracer
    : Object.assign(
        Tracer.make({
          span: (options) => sanitizedSpan(tracer.span(options)),
          context: tracer.context,
        }),
        { [SanitizedTracer]: true },
      );

export const withSanitizedSpans = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  Effect.flatMap(Effect.tracer, (tracer) => Effect.withTracer(effect, sanitizingTracer(tracer)));

export const withSpan =
  (name: string, options?: Tracer.SpanOptionsNoTrace, traceOptions?: Tracer.TraceOptions) =>
  <A, E, R>(self: Effect.Effect<A, E, R>): Effect.Effect<A, E, Exclude<R, Tracer.ParentSpan>> =>
    withSanitizedSpans(Effect.withSpan(name, options, traceOptions)(self));
