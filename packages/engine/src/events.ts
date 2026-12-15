import type { Scope } from "effect";
import {
  Cause,
  Clock,
  Context,
  Duration,
  Effect,
  Exit,
  Layer,
  Option,
  Random,
  Schema,
} from "effect";
import { CertificateErrorCodeSchema } from "./certificates/config.js";
import { CmsErrorCodeSchema } from "./cms/config.js";
import { ComposeErrorCode } from "./composition/config.js";
import { Conformance } from "./composition/schemas.js";
import { CryptoErrorCodeSchema } from "./crypto/config.js";
import { CustomImageLetterhead, LetterheadDesign } from "./letterheads.js";
import { BatchState, LocalErrorCode, PdfPreparationPolicy } from "./rpc-signing.js";
import { StampPreset } from "./stamp.js";
import { PdfLtvLevel } from "./validation/config.js";
import {
  ValidationCode,
  ValidationErrorCode,
  ValidationMode,
  ValidationStatus,
} from "./validation/report.js";
import { ENGINE_VERSION } from "./version.js";
import { ParsersErrorCode, PdfCoreErrorCodeSchema } from "./wasm/config.js";

export { ENGINE_VERSION };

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

export type EventListener = (event: SignatureKitEvent) => void;

export const EventListenerSchema = Schema.declare(
  (value): value is EventListener => typeof value === "function",
);

const UnitRate = Schema.Finite.check(Schema.isBetween({ minimum: 0, maximum: 1 }));

export const TelemetryConfigSchema = Schema.Struct({
  onEvent: EventListenerSchema,
  sampleRate: Schema.optional(UnitRate),
  errorSampleRate: Schema.optional(UnitRate),
  maxEventsPerMinute: Schema.optional(Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))),
  dedupeWindowMs: Schema.optional(Milliseconds),
  appVersion: Schema.optional(VersionTag),
});
export type TelemetryConfig = typeof TelemetryConfigSchema.Type;

export type EventEmitter = {
  readonly emit: (event: SignatureKitEventInput) => boolean;
};

const decodeEvent = Schema.decodeUnknownOption(SignatureKitEventSchema, {
  onExcessProperty: "error",
});

const unitRate = (rate: number | undefined, fallback: number) =>
  rate === undefined || !Number.isFinite(rate) ? fallback : Math.min(1, Math.max(0, rate));

const sampleUnit = (operationId: string) => {
  let hash = 0x811c9dc5;
  for (let index = 0; index < operationId.length; index += 1) {
    hash = Math.imul(hash ^ operationId.charCodeAt(index), 0x01000193) >>> 0;
  }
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

const MINUTE = 60_000;
const MAX_DEDUPE_KEYS = 256;

export const createEventEmitter = (config: TelemetryConfig): EventEmitter => {
  const sampleRate = unitRate(config.sampleRate, 0.05);
  const errorSampleRate = unitRate(config.errorSampleRate, 1);
  const maxEvents = Math.max(0, Math.floor(config.maxEventsPerMinute ?? 120));
  const errorReserve = Math.floor(maxEvents / 5);
  const dedupeWindow = Math.max(0, config.dedupeWindowMs ?? 5000);
  const appVersion = Schema.is(VersionTag)(config.appVersion) ? config.appVersion : undefined;
  const seen = new Map<string, number>();
  let windowStart = Number.NEGATIVE_INFINITY;
  let windowCount = 0;
  const deliver = (event: SignatureKitEvent) => {
    Promise.resolve(event)
      .then(config.onEvent)
      .catch(() => undefined);
    return true;
  };
  return {
    emit: (input) => {
      const decoded = decodeEvent({
        ...input,
        schemaVersion: EVENT_SCHEMA_VERSION,
        engineVersion: ENGINE_VERSION,
        ...(appVersion === undefined ? {} : { appVersion }),
      });
      if (Option.isNone(decoded)) return false;
      const event = decoded.value;
      const error = errorEventTypes.has(event.type);
      if (sampleUnit(event.operationId) >= (error ? errorSampleRate : sampleRate)) return false;
      const key = dedupeKey(event);
      const last = seen.get(key);
      if (last !== undefined && event.timestamp - last < dedupeWindow) return false;
      if (event.timestamp - windowStart >= MINUTE || event.timestamp < windowStart) {
        windowStart = event.timestamp;
        windowCount = 0;
      }
      if (windowCount >= (error ? maxEvents : maxEvents - errorReserve)) return false;
      windowCount += 1;
      seen.delete(key);
      seen.set(key, event.timestamp);
      for (const [entry, at] of seen) {
        if (seen.size <= MAX_DEDUPE_KEYS && event.timestamp - at < dedupeWindow) break;
        seen.delete(entry);
      }
      return deliver(event);
    },
  };
};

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
  if (!Schema.is(CauseCodes)(cause)) return {};
  return {
    ...(cause.pdfCode === undefined ? {} : { pdfCode: cause.pdfCode }),
    ...(cause.cmsCode === undefined ? {} : { cmsCode: cause.cmsCode }),
  };
};

const Diagnostics = Schema.Struct({
  diagnostics: Schema.Array(Schema.Struct({ code: DiagnosticCode })),
});

const diagnosticCodes = (value: unknown) =>
  Schema.is(Diagnostics)(value) ? [...new Set(value.diagnostics.map(({ code }) => code))] : [];

export class SignatureKitEvents extends Context.Service<
  SignatureKitEvents,
  {
    readonly emit: (input: SignatureKitEventInput) => Effect.Effect<boolean>;
    readonly subscribe: (listener: EventListener) => Effect.Effect<void, never, Scope.Scope>;
  }
>()("@signature-kit/engine/SignatureKitEvents") {}

export const eventsLayer = (config: TelemetryConfig) =>
  Layer.sync(SignatureKitEvents, () => {
    const listeners = new Set<EventListener>();
    const emitter = createEventEmitter({
      ...config,
      onEvent: (event) => {
        for (const listener of listeners)
          Promise.resolve(event)
            .then(listener)
            .catch(() => undefined);
        return config.onEvent(event);
      },
    });
    return SignatureKitEvents.of({
      emit: (input) => Effect.sync(() => emitter.emit(input)),
      subscribe: (listener) =>
        Effect.acquireRelease(
          Effect.sync(() => {
            const subscription: EventListener = (event) => listener(event);
            listeners.add(subscription);
            return subscription;
          }),
          (subscription) =>
            Effect.sync(() => {
              listeners.delete(subscription);
            }),
        ).pipe(Effect.asVoid),
    });
  });

export const observe = <A, E, R>(
  effect: Effect.Effect<A, E, R>,
  success: ((value: A) => EventDetails) | undefined,
  failure: (cause: unknown) => EventDetails = (cause) => ({
    type: "worker.error",
    code: toEventErrorCode(cause),
  }),
  browserVersion?: string,
): Effect.Effect<A, E, R> =>
  Effect.flatMap(Effect.serviceOption(SignatureKitEvents), (events) =>
    Option.isNone(events)
      ? effect
      : Effect.gen(function* () {
          const [duration, exit] = yield* Effect.timed(Effect.exit(effect));
          const details = Exit.isSuccess(exit)
            ? success?.(exit.value)
            : Cause.hasInterruptsOnly(exit.cause)
              ? undefined
              : failure(Cause.squash(exit.cause));
          if (details !== undefined) {
            const timestamp = yield* Clock.currentTimeMillis;
            const nonce = yield* Random.nextIntBetween(0, 2 ** 31);
            yield* events.value.emit({
              ...details,
              timestamp,
              operationId: timestamp.toString(36) + "-" + nonce.toString(36),
              durationMs: Duration.toMillis(duration),
              ...(browserVersion === undefined ? {} : { browserVersion }),
            });
          }
          return yield* exit;
        }),
  );

export const observeParser = <A, E, R>(
  effect: Effect.Effect<A, E, R>,
  format: ParserFormat | undefined,
  bytes?: Uint8Array,
  browserVersion?: string,
  describe?: (value: A) => {
    readonly format: ParserFormat;
    readonly sections: ReadonlyArray<{ readonly kind: string }>;
  },
) => {
  const initialByteLength = bytes?.byteLength;
  return observe(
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
    browserVersion,
  );
};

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

export const observeCompose = <E, R>(
  effect: Effect.Effect<Uint8Array, E, R>,
  format: typeof ComposeFormat.Type,
  conformance?: typeof Conformance.Type,
) =>
  observe(
    effect,
    (bytes) => ({
      type: "pdf.composed",
      format,
      conformance,
      byteBucket: toByteBucket(bytes.byteLength),
    }),
    (cause) => ({ type: "pdf.composeFailed", format, composeCode: composeFailed(cause) }),
  );
