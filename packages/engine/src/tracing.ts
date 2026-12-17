import { Cause, Effect, Exit, Predicate, Result, Schema, Tracer } from "effect";
import { CertificateErrorCodeSchema } from "./certificates/config.js";
import { CmsErrorCodeSchema } from "./cms/config.js";
import { ComposeErrorCode } from "./composition/config.js";
import { CryptoErrorCodeSchema } from "./crypto/config.js";
import { LocalErrorCode } from "./contracts/signing.js";
import { NetworkPolicyErrorCode } from "./network-policy-error.js";
import { EvidenceFetchCode, RevocationReason } from "./validation/config.js";
import { ValidationErrorCode } from "./validation/report.js";
import { VisionErrorCodeSchema } from "./vision-errors.js";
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
  EvidenceFetchCode,
  NetworkPolicyErrorCode,
  RevocationReason,
  VisionErrorCodeSchema,
  Schema.Literal("unexpected"),
]);
export type EventErrorCode = typeof EventErrorCode.Type;

export const readCauseProperty = (cause: unknown, key: string): string | undefined => {
  const value = Result.getOrUndefined(
    Result.try(() => (Predicate.hasProperty(cause, key) ? cause[key] : undefined)),
  );
  return typeof value === "string" ? value : undefined;
};

export const toEventErrorCode = (cause: unknown): EventErrorCode => {
  const code = readCauseProperty(cause, "code");
  return Schema.is(EventErrorCode)(code) ? code : "unexpected";
};

const Tagged = Schema.Union([
  Schema.Struct({ _tag: Schema.Literal("LocalError"), code: LocalErrorCode }),
  Schema.Struct({ _tag: Schema.Literal("PdfCoreError"), code: PdfCoreErrorCodeSchema }),
  Schema.Struct({ _tag: Schema.Literal("ComposeError"), code: ComposeErrorCode }),
  Schema.Struct({ _tag: Schema.Literal("ParsersError"), code: ParsersErrorCode }),
  Schema.Struct({ _tag: Schema.Literal("ValidationError"), code: ValidationErrorCode }),
  Schema.Struct({ _tag: Schema.Literal("CmsError"), code: CmsErrorCodeSchema }),
  Schema.Struct({ _tag: Schema.Literal("CryptoError"), code: CryptoErrorCodeSchema }),
  Schema.Struct({ _tag: Schema.Literal("CertificateError"), code: CertificateErrorCodeSchema }),
  Schema.Struct({ _tag: Schema.Literal("EvidenceFetchError"), code: EvidenceFetchCode }),
  Schema.Struct({ _tag: Schema.Literal("NetworkPolicyError"), code: NetworkPolicyErrorCode }),
  Schema.Struct({ _tag: Schema.Literal("RevocationError"), code: RevocationReason }),
  Schema.Struct({ _tag: Schema.Literal("VisionError"), code: VisionErrorCodeSchema }),
]);

export const sanitizeExit = <A, E>(exit: Exit.Exit<A, E>): Exit.Exit<A, unknown> => {
  if (Exit.isSuccess(exit) || Cause.hasInterruptsOnly(exit.cause)) return exit;
  const cause = Cause.squash(exit.cause);
  const code = toEventErrorCode(cause);
  const tagged = { _tag: readCauseProperty(cause, "_tag"), code };
  return Exit.fail({
    name: Schema.is(Tagged)(tagged) ? tagged._tag : "UnexpectedError",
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
const TracerTarget = Symbol.for("@signature-kit/engine/TracerTarget");

type DelegatingTracer = Tracer.Tracer & { readonly [TracerTarget]: () => Tracer.Tracer };

const isDelegating = (tracer: Tracer.Tracer): tracer is DelegatingTracer =>
  TracerTarget in tracer && typeof tracer[TracerTarget] === "function";

export const delegatingTracer = (target: () => Tracer.Tracer): Tracer.Tracer =>
  Object.assign(Tracer.make({ span: (options) => target().span(options) }), {
    [TracerTarget]: target,
  });

export const exportingTracer = (tracer: Tracer.Tracer): Tracer.Tracer =>
  isDelegating(tracer) ? exportingTracer(tracer[TracerTarget]()) : tracer;

export const sanitizingTracer = (tracer: Tracer.Tracer): Tracer.Tracer =>
  SanitizedTracer in tracer
    ? tracer
    : Object.assign(
        Tracer.make({
          span: (options) => sanitizedSpan(tracer.span(options)),
          context: tracer.context,
        }),
        { [SanitizedTracer]: true, [TracerTarget]: () => tracer },
      );

export const withSanitizedSpans = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  Effect.flatMap(Effect.tracer, (tracer) =>
    SanitizedTracer in tracer ? effect : Effect.withTracer(effect, sanitizingTracer(tracer)),
  );

export const withSpan =
  (name: string, options?: Tracer.SpanOptionsNoTrace, traceOptions?: Tracer.TraceOptions) =>
  <A, E, R>(self: Effect.Effect<A, E, R>): Effect.Effect<A, E, Exclude<R, Tracer.ParentSpan>> =>
    withSanitizedSpans(
      Effect.withSpan(name, options, { captureStackTrace: false, ...traceOptions })(self),
    );
