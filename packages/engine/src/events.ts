import type { Scope, Take } from "effect";
import {
  Cause,
  Clock,
  Context,
  Duration,
  Effect,
  Exit,
  Layer,
  Metric,
  Option,
  PubSub,
  Random,
  Ref,
  Schema,
  Stream,
} from "effect";
import { CmsErrorCodeSchema } from "./cms/config.js";
import { ComposeErrorCode } from "./composition/config.js";
import { Conformance } from "./composition/schemas.js";
import { CustomImageLetterhead, LetterheadDesign } from "./letterheads.js";
import { BatchState, PdfPreparationPolicy } from "./rpc-signing.js";
import { StampPreset } from "./stamp.js";
import { PdfLtvLevel } from "./validation/config.js";
import { ValidationCode, ValidationMode, ValidationStatus } from "./validation/report.js";
import { type Operation, operationCount, operationDuration } from "./observability.js";
import { ENGINE_VERSION } from "./version.js";
import { PdfCoreErrorCodeSchema } from "./wasm/config.js";
import * as Traced from "./tracing.js";

export { ENGINE_VERSION };
export { Operation, operationCount, operationDuration } from "./observability.js";

export const EVENT_SCHEMA_VERSION = 1;

export const ByteBucket = Schema.Literals(["<100KB", "100KB-1MB", "1-5MB", "5-20MB", ">20MB"]);
export type ByteBucket = typeof ByteBucket.Type;

export const PageBucket = Schema.Literals(["1", "2-5", "6-20", "21-100", ">100"]);
export type PageBucket = typeof PageBucket.Type;

const KIB = 1024;
const MIB = 1024 * KIB;

export const toByteBucket = (bytes: number): ByteBucket => {
  if (bytes < 100 * KIB) return "<100KB";
  if (bytes < MIB) return "100KB-1MB";
  if (bytes < 5 * MIB) return "1-5MB";
  if (bytes < 20 * MIB) return "5-20MB";
  return ">20MB";
};

export const toPageBucket = (pages: number): PageBucket => {
  if (pages <= 1) return "1";
  if (pages <= 5) return "2-5";
  if (pages <= 20) return "6-20";
  if (pages <= 100) return "21-100";
  return ">100";
};

export const UnsupportedFeatureCode = Schema.Literals([
  "encryption",
  "xfa",
  "javascript",
  "signature",
  "acroForm",
  "embeddedFile",
  "multimedia",
  "threeD",
  "jbig2",
  "jpx",
  "ccitt",
  "type3Font",
  "cidFont",
  "transparency",
  "optionalContent",
  "shading",
  "annotation",
  "other",
]);
export type UnsupportedFeatureCode = typeof UnsupportedFeatureCode.Type;

const featurePatterns: ReadonlyArray<readonly [UnsupportedFeatureCode, RegExp]> = [
  ["xfa", /xfa/],
  ["encryption", /encrypt|password|securityhandler|crypt/],
  ["javascript", /javascript|jsaction|\bjs\b/],
  ["signature", /signature|\bsig\b|docmdp|fieldmdp/],
  ["threeD", /\b3d\b|u3d|\bprc\b/],
  ["multimedia", /richmedia|movie|sound|video|audio|multimedia|\bscreen\b/],
  ["embeddedFile", /embeddedfile|attachment|filespec/],
  ["jbig2", /jbig2/],
  ["jpx", /jpx|jpeg2000|jpeg 2000/],
  ["ccitt", /ccitt|fax/],
  ["type3Font", /type ?3/],
  ["cidFont", /\bcid|type ?0|cmap/],
  ["transparency", /transparen|softmask|smask|blend/],
  ["optionalContent", /optional ?content|\bocg|\bocmd|layer/],
  ["shading", /shading|mesh/],
  ["acroForm", /acroform|form ?field|widget|\bform\b/],
  ["annotation", /annot/],
];

export const classifyUnsupportedFeature = (raw: string): UnsupportedFeatureCode => {
  const text = raw
    .normalize("NFKD")
    .toLowerCase()
    .replaceAll(/[^a-z0-9]+/g, " ");
  return featurePatterns.find(([, pattern]) => pattern.test(text))?.[0] ?? "other";
};

export const DiagnosticCode = Schema.Literals([
  "malformedQuote",
  "unterminatedQuote",
  "missingWorksheetPart",
  "sharedStringOutOfBounds",
  "truncatedPart",
  "unsupportedCodepage",
]);
export type DiagnosticCode = typeof DiagnosticCode.Type;

import { EventErrorCode, readCauseProperty, toEventErrorCode } from "./tracing.js";
export { EventErrorCode, toEventErrorCode };

export const ParserFormat = Schema.Literals([
  "csv",
  "xlsx",
  "docx",
  "rtf",
  "xml",
  "zip",
  "pdf",
  "txt",
  "md",
]);
export type ParserFormat = typeof ParserFormat.Type;

export const WasmModule = Schema.Literals([
  "signatureKit",
  "signing",
  "compose",
  "composeArt",
  "codecs",
  "parsers",
]);
export type WasmModule = typeof WasmModule.Type;

const Milliseconds = Schema.Finite.check(Schema.isGreaterThanOrEqualTo(0));
const VersionTag = Schema.String.check(Schema.isPattern(/^[0-9A-Za-z][0-9A-Za-z.+-]{0,31}$/));
const OperationId = Schema.String.check(Schema.isPattern(/^[0-9A-Za-z_-]{1,64}$/));
const HolderKind = Schema.Literals(["e-cpf", "e-cnpj", "other"]);
const KeyKind = Schema.Literals(["rsa", "ecdsa"]);
const SignatureFormat = Schema.Literals(["pades", "cades"]);
const ComposeFormat = Schema.Literals(["document", "view", "markdown", "richText"]);
const AppearanceKind = Schema.Literals(["none", "visible", "badge", "stamp"]);

const base = {
  schemaVersion: Schema.Literal(EVENT_SCHEMA_VERSION),
  engineVersion: VersionTag,
  browserVersion: Schema.optional(VersionTag),
  appVersion: Schema.optional(VersionTag),
  timestamp: Milliseconds,
  operationId: OperationId,
};

export const SignatureKitEventSchema = Schema.Union([
  Schema.Struct({
    ...base,
    type: Schema.Literal("worker.ready"),
    durationMs: Milliseconds,
    wasmMs: Schema.optional(Milliseconds),
  }),
  Schema.Struct({
    ...base,
    type: Schema.Literal("worker.error"),
    durationMs: Schema.optional(Milliseconds),
    code: EventErrorCode,
    pdfCode: Schema.optional(PdfCoreErrorCodeSchema),
  }),
  Schema.Struct({
    ...base,
    type: Schema.Literal("wasm.compiled"),
    module: WasmModule,
    durationMs: Milliseconds,
    byteBucket: Schema.optional(ByteBucket),
  }),
  Schema.Struct({
    ...base,
    type: Schema.Literal("a1.opened"),
    durationMs: Milliseconds,
    holderKind: HolderKind,
    keyKind: Schema.optional(KeyKind),
  }),
  Schema.Struct({
    ...base,
    type: Schema.Literal("a1.failed"),
    durationMs: Milliseconds,
    code: EventErrorCode,
  }),
  Schema.Struct({
    ...base,
    type: Schema.Literal("pdf.composed"),
    durationMs: Milliseconds,
    format: ComposeFormat,
    byteBucket: ByteBucket,
    pageBucket: Schema.optional(PageBucket),
    conformance: Schema.optional(Conformance),
    letterheadDesign: Schema.optional(
      Schema.Union([LetterheadDesign, CustomImageLetterhead.fields.design]),
    ),
  }),
  Schema.Struct({
    ...base,
    type: Schema.Literal("pdf.composeFailed"),
    durationMs: Milliseconds,
    format: ComposeFormat,
    composeCode: Schema.Union([ComposeErrorCode, Schema.Literal("unexpected")]),
  }),
  Schema.Struct({
    ...base,
    type: Schema.Literal("pdf.signed"),
    durationMs: Milliseconds,
    format: SignatureFormat,
    byteBucket: ByteBucket,
    wasmMs: Schema.optional(Milliseconds),
    cryptoMs: Schema.optional(Milliseconds),
    queueWaitMs: Schema.optional(Milliseconds),
    policy: Schema.optional(PdfPreparationPolicy),
    appearanceKind: Schema.optional(AppearanceKind),
    stampPreset: Schema.optional(StampPreset),
    holderKind: Schema.optional(HolderKind),
    keyKind: Schema.optional(KeyKind),
  }),
  Schema.Struct({
    ...base,
    type: Schema.Literal("pdf.signFailed"),
    durationMs: Milliseconds,
    format: SignatureFormat,
    code: EventErrorCode,
    pdfCode: Schema.optional(PdfCoreErrorCodeSchema),
    cmsCode: Schema.optional(CmsErrorCodeSchema),
  }),
  Schema.Struct({
    ...base,
    type: Schema.Literal("pdf.rendered"),
    unsupportedFeatures: Schema.optional(
      Schema.Array(UnsupportedFeatureCode).check(Schema.isMaxLength(32)),
    ),
    durationMs: Milliseconds,
    pageBucket: PageBucket,
    byteBucket: Schema.optional(ByteBucket),
  }),
  Schema.Struct({
    ...base,
    type: Schema.Literal("pdf.validated"),
    durationMs: Milliseconds,
    check: Schema.Literals(["pdf", "detachedCms"]),
    status: ValidationStatus,
    mode: Schema.optional(ValidationMode),
    issueCodes: Schema.Array(ValidationCode).check(Schema.isMaxLength(64)),
    ltvLevels: Schema.Array(PdfLtvLevel).check(Schema.isMaxLength(64)),
    byteBucket: Schema.optional(ByteBucket),
  }),
  Schema.Struct({
    ...base,
    type: Schema.Literal("parser.parsed"),
    durationMs: Milliseconds,
    format: ParserFormat,
    byteBucket: ByteBucket,
    pageBucket: Schema.optional(PageBucket),
    diagnosticCodes: Schema.Array(DiagnosticCode).check(Schema.isMaxLength(16)),
    unsupportedFeatures: Schema.optional(
      Schema.Array(UnsupportedFeatureCode).check(Schema.isMaxLength(32)),
    ),
  }),
  Schema.Struct({
    ...base,
    type: Schema.Literal("parser.failed"),
    durationMs: Milliseconds,
    format: Schema.optional(ParserFormat),
    code: EventErrorCode,
  }),
  Schema.Struct({
    ...base,
    type: Schema.Literal("batch.progress"),
    status: BatchState,
    totalBucket: PageBucket,
    completedBucket: Schema.optional(PageBucket),
    durationMs: Schema.optional(Milliseconds),
  }),
]);
export type SignatureKitEvent = typeof SignatureKitEventSchema.Type;
export type SignatureKitEventType = SignatureKitEvent["type"];

type InjectedKey = "schemaVersion" | "engineVersion" | "appVersion";
export type SignatureKitEventInput = SignatureKitEvent extends infer Event
  ? Event extends SignatureKitEvent
    ? Omit<Event, InjectedKey>
    : never
  : never;

export const errorEventTypes: ReadonlySet<SignatureKitEventType> = new Set([
  "worker.error",
  "a1.failed",
  "pdf.composeFailed",
  "pdf.signFailed",
  "parser.failed",
]);

const UnitRate = Schema.Finite.check(Schema.isBetween({ minimum: 0, maximum: 1 }));

export const TelemetryConfigSchema = Schema.Struct({
  sampleRate: Schema.optional(UnitRate),
  errorSampleRate: Schema.optional(UnitRate),
  maxEventsPerMinute: Schema.optional(Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))),
  dedupeWindowMs: Schema.optional(Milliseconds),
  appVersion: Schema.optional(VersionTag),
  bufferSize: Schema.optional(Schema.Int.check(Schema.isGreaterThan(0))),
});
export type TelemetryConfig = typeof TelemetryConfigSchema.Type;

const decodeEvent = Schema.decodeUnknownOption(SignatureKitEventSchema, {
  onExcessProperty: "error",
});

const sampleUnit = (operationId: string) => {
  const hash = operationId
    .split("")
    .reduce(
      (current, character) => Math.imul(current ^ character.charCodeAt(0), 0x01000193) >>> 0,
      0x811c9dc5,
    );
  return hash / 0x1_0000_0000;
};

const dedupeKey = (event: SignatureKitEvent) => {
  if (!errorEventTypes.has(event.type)) return `${event.type}:${event.operationId}`;
  return JSON.stringify(
    Object.entries(event)
      .filter(([key]) => key !== "timestamp" && key !== "operationId" && !key.endsWith("Ms"))
      .sort(([left], [right]) => left.localeCompare(right)),
  );
};

const MAX_DEDUPE_KEYS = 256;
const RATE_WINDOW_MS = Duration.toMillis(Duration.minutes(1));

type AdmissionState = {
  readonly windowStart: number;
  readonly windowCount: number;
  readonly seen: ReadonlyMap<string, number>;
};

const admit = (
  state: AdmissionState,
  key: string,
  limit: number,
  dedupeWindow: number,
  now: number,
): [boolean, AdmissionState] => {
  const last = state.seen.get(key);
  if (last !== undefined && now - last < dedupeWindow) return [false, state];
  const fresh = now - state.windowStart >= RATE_WINDOW_MS || now < state.windowStart;
  const windowStart = fresh ? now : state.windowStart;
  const windowCount = fresh ? 0 : state.windowCount;
  if (windowCount >= limit) return [false, { ...state, windowStart, windowCount }];
  const seen = new Map(state.seen);
  seen.delete(key);
  seen.set(key, now);
  for (const [entry, at] of seen) {
    if (seen.size <= MAX_DEDUPE_KEYS && now - at < dedupeWindow) break;
    seen.delete(entry);
  }
  return [true, { windowStart, windowCount: windowCount + 1, seen }];
};

export type SignatureKitEventsService = {
  readonly enabled: boolean;
  readonly emit: (input: SignatureKitEventInput) => Effect.Effect<boolean>;
  readonly events: Stream.Stream<SignatureKitEvent>;
  readonly subscribe: Effect.Effect<Stream.Stream<SignatureKitEvent>, never, Scope.Scope>;
};

export const disabledEvents: SignatureKitEventsService = {
  enabled: false,
  emit: () => Effect.succeed(false),
  events: Stream.empty,
  subscribe: Effect.succeed(Stream.empty),
};

export class SignatureKitEvents extends Context.Reference<SignatureKitEventsService>(
  "@signature-kit/engine/SignatureKitEvents",
  { defaultValue: () => disabledEvents },
) {}

export const currentEvents: Effect.Effect<SignatureKitEventsService> = SignatureKitEvents;

export const eventsLayer = (config: TelemetryConfig = {}) =>
  Layer.effect(
    SignatureKitEvents,
    Effect.gen(function* () {
      const settings = yield* Schema.decodeUnknownEffect(TelemetryConfigSchema)(config).pipe(
        Effect.orDie,
      );
      const sampleRate = settings.sampleRate ?? 0.05;
      const errorSampleRate = settings.errorSampleRate ?? 1;
      const maxEvents = settings.maxEventsPerMinute ?? 120;
      const errorReserve = Math.floor(maxEvents / 5);
      const dedupeWindow = settings.dedupeWindowMs ?? 5000;
      const pubsub = yield* PubSub.sliding<Take.Take<SignatureKitEvent>>(
        settings.bufferSize ?? 256,
      );
      yield* Effect.addFinalizer(() => PubSub.end(pubsub, Exit.void));
      const state = yield* Ref.make<AdmissionState>({
        windowStart: Number.NEGATIVE_INFINITY,
        windowCount: 0,
        seen: new Map(),
      });
      return SignatureKitEvents.of({
        enabled: true,
        emit: Effect.fn(function* (input: SignatureKitEventInput) {
          const decoded = decodeEvent({
            ...input,
            schemaVersion: EVENT_SCHEMA_VERSION,
            engineVersion: ENGINE_VERSION,
            ...(settings.appVersion === undefined ? {} : { appVersion: settings.appVersion }),
          });
          if (Option.isNone(decoded)) return false;
          const event = decoded.value;
          const error = errorEventTypes.has(event.type);
          if (sampleUnit(event.operationId) >= (error ? errorSampleRate : sampleRate)) return false;
          const now = yield* Clock.currentTimeMillis;
          const admitted = yield* Ref.modify(state, (current) =>
            admit(
              current,
              dedupeKey(event),
              error ? maxEvents : maxEvents - errorReserve,
              dedupeWindow,
              now,
            ),
          );
          return admitted && (yield* PubSub.publish(pubsub, [event]));
        }),
        events: Stream.fromPubSubTake(pubsub),
        subscribe: Effect.map(PubSub.subscribe(pubsub), (subscription) =>
          Stream.flattenTake(Stream.fromSubscription(subscription)),
        ),
      });
    }),
  );

export type EventDetails = SignatureKitEventInput extends infer Event
  ? Event extends SignatureKitEventInput
    ? Omit<Event, "timestamp" | "operationId" | "durationMs">
    : never
  : never;

const CauseCodes = Schema.Struct({
  pdfCode: Schema.optional(PdfCoreErrorCodeSchema),
  cmsCode: Schema.optional(CmsErrorCodeSchema),
});

const causeCodes = (cause: unknown) => {
  const codes = {
    pdfCode: readCauseProperty(cause, "pdfCode"),
    cmsCode: readCauseProperty(cause, "cmsCode"),
  };
  if (!Schema.is(CauseCodes)(codes)) return {};
  return {
    ...(codes.pdfCode === undefined ? {} : { pdfCode: codes.pdfCode }),
    ...(codes.cmsCode === undefined ? {} : { cmsCode: codes.cmsCode }),
  };
};

const Diagnostics = Schema.Struct({
  diagnostics: Schema.Array(Schema.Struct({ code: DiagnosticCode })),
});

const diagnosticCodes = (value: unknown) =>
  Schema.is(Diagnostics)(value) ? [...new Set(value.diagnostics.map(({ code }) => code))] : [];

export const signFailed =
  (format: "cades" | "pades") =>
  (cause: unknown): EventDetails => ({
    type: "pdf.signFailed",
    format,
    code: toEventErrorCode(cause),
    ...causeCodes(cause),
  });

export const a1Failed = (cause: unknown): EventDetails => ({
  type: "a1.failed",
  code: toEventErrorCode(cause),
});

const composeFailed = (cause: unknown): typeof ComposeErrorCode.Type | "unexpected" => {
  const code = toEventErrorCode(cause);
  return Schema.is(ComposeErrorCode)(code) ? code : "unexpected";
};

type ParsedText = {
  readonly format: ParserFormat;
  readonly sections: ReadonlyArray<{ readonly kind: string }>;
};

export type EventAnnotations = {
  readonly browserVersion?: string;
};

const defaultFailure = (cause: unknown): EventDetails => ({
  type: "worker.error",
  code: toEventErrorCode(cause),
});

export const makeObserver = (
  events: SignatureKitEventsService,
  annotations: EventAnnotations = {},
) => {
  const publish = (details: EventDetails, duration: Duration.Duration) =>
    Effect.gen(function* () {
      const timestamp = yield* Clock.currentTimeMillis;
      const nonce = yield* Random.nextIntBetween(0, 2 ** 31);
      yield* events.emit({
        ...details,
        timestamp,
        operationId: timestamp.toString(36) + "-" + nonce.toString(36),
        durationMs: Duration.toMillis(duration),
        ...(annotations.browserVersion === undefined
          ? {}
          : { browserVersion: annotations.browserVersion }),
      });
    });
  const account = <A, E>(
    operation: Operation,
    exit: Exit.Exit<A, E>,
    duration: Duration.Duration,
  ) => {
    const interrupted = Exit.isFailure(exit) && Cause.hasInterruptsOnly(exit.cause);
    const error =
      Exit.isFailure(exit) && !interrupted ? Option.some(Cause.squash(exit.cause)) : Option.none();
    const status = Exit.isSuccess(exit) ? "success" : interrupted ? "interrupted" : "error";
    const attributes = {
      operation,
      status,
      ...Option.match(error, {
        onNone: () => ({}),
        onSome: (cause) => ({ code: toEventErrorCode(cause) }),
      }),
    };
    return Effect.gen(function* () {
      yield* Metric.update(Metric.withAttributes(operationCount, attributes), 1);
      yield* Metric.update(Metric.withAttributes(operationDuration, attributes), duration);
      yield* Effect.annotateCurrentSpan({
        "signatureKit.status": attributes.status,
        ...("code" in attributes ? { "signatureKit.code": attributes.code } : {}),
      });
      yield* Effect.logDebug("SignatureKit operation").pipe(
        Effect.annotateLogs({ ...attributes, durationMs: Duration.toMillis(duration) }),
      );
      return error;
    });
  };
  const report = <A, E>(
    operation: Operation,
    exit: Exit.Exit<A, E>,
    error: Option.Option<unknown>,
    duration: Duration.Duration,
    success: ((value: A) => EventDetails) | undefined,
    failure: (cause: unknown) => EventDetails,
  ) =>
    Effect.suspend(() => {
      const details = Exit.isSuccess(exit)
        ? success?.(exit.value)
        : Option.match(error, { onNone: () => undefined, onSome: failure });
      return details === undefined ? Effect.void : publish(details, duration);
    }).pipe(
      Effect.catchCause((cause) =>
        Cause.hasInterruptsOnly(cause)
          ? Effect.void
          : Effect.logDebug("SignatureKit event dropped").pipe(Effect.annotateLogs({ operation })),
      ),
    );
  const observe = <A, E, R>(
    operation: Operation,
    effect: Effect.Effect<A, E, R>,
    success: ((value: A) => EventDetails) | undefined,
    failure: (cause: unknown) => EventDetails = defaultFailure,
  ): Effect.Effect<A, E, R> =>
    Effect.uninterruptibleMask((restore) =>
      Effect.clockWith((clock) => {
        const start = clock.monotonicTimeNanosUnsafe();
        return Effect.flatMap(Effect.exit(restore(effect)), (exit) => {
          const duration = Duration.nanos(clock.monotonicTimeNanosUnsafe() - start);
          return account(operation, exit, duration).pipe(
            Effect.flatMap((error) =>
              events.enabled
                ? restore(report(operation, exit, error, duration, success, failure))
                : Effect.void,
            ),
            Effect.andThen(exit),
          );
        });
      }),
    ).pipe(
      Traced.withSpan("signatureKit." + operation, {
        attributes: { "signatureKit.operation": operation },
      }),
    );
  const observeParser = <A, E, R>(
    effect: Effect.Effect<A, E, R>,
    format: ParserFormat | undefined,
    bytes?: Uint8Array,
    describe?: (value: A) => ParsedText,
  ) => {
    const initialByteLength = bytes?.byteLength;
    return observe(
      "parser.parse",
      effect,
      (value) => {
        const text = describe?.(value);
        const pages = text?.sections.filter(({ kind }) => kind === "page").length;
        return {
          type: "parser.parsed",
          format: text?.format ?? format ?? "txt",
          byteBucket: toByteBucket(
            initialByteLength ?? (Schema.is(Schema.Uint8Array)(value) ? value.byteLength : 0),
          ),
          diagnosticCodes: diagnosticCodes(value).slice(0, 16),
          ...(pages !== undefined && pages > 0 ? { pageBucket: toPageBucket(pages) } : {}),
        };
      },
      (error) => ({ type: "parser.failed", format, code: toEventErrorCode(error) }),
    );
  };
  const observeCompose = <E, R>(
    effect: Effect.Effect<Uint8Array, E, R>,
    format: typeof ComposeFormat.Type,
    conformance?: typeof Conformance.Type,
  ) =>
    observe(
      "pdf.compose",
      effect,
      (bytes) => ({
        type: "pdf.composed",
        format,
        conformance,
        byteBucket: toByteBucket(bytes.byteLength),
      }),
      (cause) => ({ type: "pdf.composeFailed", format, composeCode: composeFailed(cause) }),
    );
  return { observe, observeParser, observeCompose };
};
export type Observer = ReturnType<typeof makeObserver>;

export const observe = <A, E, R>(
  operation: Operation,
  effect: Effect.Effect<A, E, R>,
  success: ((value: A) => EventDetails) | undefined,
  failure?: (cause: unknown) => EventDetails,
): Effect.Effect<A, E, R> =>
  Effect.flatMap(currentEvents, (events) =>
    makeObserver(events).observe(operation, effect, success, failure),
  );

export const observeParser = <A, E, R>(
  effect: Effect.Effect<A, E, R>,
  format: ParserFormat | undefined,
  bytes?: Uint8Array,
  describe?: (value: A) => ParsedText,
): Effect.Effect<A, E, R> =>
  Effect.flatMap(currentEvents, (events) =>
    makeObserver(events).observeParser(effect, format, bytes, describe),
  );

export const observeCompose = <E, R>(
  effect: Effect.Effect<Uint8Array, E, R>,
  format: typeof ComposeFormat.Type,
  conformance?: typeof Conformance.Type,
): Effect.Effect<Uint8Array, E, R> =>
  Effect.flatMap(currentEvents, (events) =>
    makeObserver(events).observeCompose(effect, format, conformance),
  );
