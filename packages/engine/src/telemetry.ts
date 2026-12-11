import { Cause, Clock, Context, Effect, Exit, Layer, Option, Schema, Tracer } from "effect";
import type { Semaphore } from "effect";

import {
  Attribute,
  Count,
  LocalTelemetry,
  MAX_SPANS,
  RpcMethod,
  TelemetryBatch,
  TelemetrySpan,
} from "./rpc-signing.js";

const MAX_BYTES = 2 * 1024 * 1024;
export const TelemetryOptionsSchema = Schema.Struct({
  maxSpans: Schema.optional(Count.check(Schema.isLessThanOrEqualTo(MAX_SPANS))),
  maxBytes: Schema.optional(Count.check(Schema.isLessThanOrEqualTo(MAX_BYTES))),
});
export type TelemetryOptions = (typeof TelemetryOptionsSchema)["Type"];

type SpanAttribute = (typeof Attribute)["Type"];
class BufferedSpan extends Tracer.NativeSpan {
  private droppedAttributes = 0;

  constructor(
    options: Parameters<Tracer.Tracer["span"]>[0],
    private readonly isAttribute: (entry: readonly [string, unknown]) => entry is SpanAttribute,
    private readonly record: (span: unknown, droppedAttributes: number) => void,
  ) {
    super(options);
  }

  override attribute(key: string, value: unknown) {
    if (this.isAttribute([key, value])) super.attribute(key, value);
    else this.droppedAttributes += 1;
  }

  override event(_name: string, _start: bigint, attributes?: Record<string, unknown>) {
    if (attributes !== undefined) this.droppedAttributes += Object.keys(attributes).length;
  }

  override end(endTime: bigint, exit: Exit.Exit<unknown, unknown>) {
    if (this.status._tag === "Ended") return;
    super.end(endTime, Exit.void);
    if (!this.sampled || this.name === "local.worker.TelemetryDrain") return;
    const attributes = [...this.attributes].filter(this.isAttribute);
    const dropped = this.droppedAttributes + this.attributes.size - attributes.length;
    this.record(
      {
        name: this.name,
        traceId: this.traceId,
        spanId: this.spanId,
        parentSpanId: Option.getOrUndefined(this.parent)?.spanId,
        kind: this.kind,
        startTime: String(this.startTime),
        endTime: String(endTime),
        outcome: Exit.isSuccess(exit)
          ? "success"
          : Exit.hasInterrupts(exit)
            ? "interrupted"
            : "failure",
        attributes,
        droppedAttributes: dropped,
      },
      dropped,
    );
  }
}

type Entry = { readonly span: TelemetrySpan; readonly bytes: number };

export const localTelemetryLayer = (options: TelemetryOptions = {}) =>
  Layer.effectContext(
    Effect.gen(function* () {
      const { maxSpans = 512, maxBytes = 256 * 1024 } = yield* Schema.decodeUnknownEffect(
        TelemetryOptionsSchema,
      )(options).pipe(Effect.orDie);
      const attributeValidators = new Map<string, (entry: unknown) => boolean>();
      for (const member of Attribute.members) {
        const [key] = member.elements;
        const validate = Schema.is(member);
        for (const name of "literals" in key ? key.literals : [key.literal]) {
          attributeValidators.set(name, validate);
        }
      }

      const isAttribute = (entry: readonly [string, unknown]): entry is SpanAttribute =>
        attributeValidators.get(entry[0])?.(entry) ?? false;
      const isSpan = Schema.is(TelemetrySpan);
      const entries = Array.from<Entry | undefined>({ length: maxSpans });
      let head = 0;
      let size = 0;
      let bytes = 0;
      let droppedSpans = 0;
      let droppedAttributes = 0;

      const push = (span: TelemetrySpan) => {
        const cost = JSON.stringify(span).length;
        if (maxSpans === 0 || cost > maxBytes) {
          droppedSpans += 1;
          return;
        }
        while (size === maxSpans || bytes + cost > maxBytes) {
          bytes -= entries[head]?.bytes ?? 0;
          entries[head] = undefined;
          head = (head + 1) % maxSpans;
          size -= 1;
          droppedSpans += 1;
        }
        entries[(head + size) % maxSpans] = { span, bytes: cost };
        size += 1;
        bytes += cost;
      };
      const spans = () =>
        Array.from({ length: size }, (_, index) => entries[(head + index) % maxSpans]).flatMap(
          (entry) => (entry === undefined ? [] : [entry.span]),
        );
      const snapshot = (records: ReadonlyArray<TelemetrySpan>) => ({
        spans: records,
        bytes,
        droppedSpans,
        droppedAttributes,
      });
      const clear = () => {
        entries.fill(undefined);
        head = 0;
        size = 0;
        bytes = 0;
      };
      const decodeBatch = Schema.decodeUnknownOption(TelemetryBatch, { onExcessProperty: "error" });
      const receive = (value: TelemetryBatch) => {
        const result = decodeBatch(value);
        if (Option.isNone(result)) return;
        const batch = result.value;
        droppedSpans += batch.droppedSpans;
        droppedAttributes += batch.droppedAttributes;
        batch.spans.forEach(push);
      };

      return Context.make(
        LocalTelemetry,
        LocalTelemetry.of({
          snapshot: Effect.sync(() => snapshot(structuredClone(spans()))),
          drain: Effect.sync(() => {
            const batch = snapshot(spans());
            clear();
            droppedSpans = 0;
            droppedAttributes = 0;
            return batch;
          }),
          receive: (batch) => Effect.sync(() => receive(batch)),
          restore: (batch) =>
            Effect.sync(() => {
              const newer = spans();
              clear();
              receive(batch);
              newer.forEach(push);
            }),
        }),
      ).pipe(
        Context.add(
          Tracer.Tracer,
          Tracer.make({
            span: (options) =>
              new BufferedSpan(options, isAttribute, (span, dropped) => {
                droppedAttributes += dropped;
                if (isSpan(span)) push(span);
                else droppedSpans += 1;
              }),
          }),
        ),
      );
    }),
  );

export const withQueueTiming = (
  semaphore: Semaphore.Semaphore,
  enabled: boolean,
  name: "local.queue.pdf" | "local.queue.raster",
) => {
  const acquire = semaphore.withPermits(1);
  if (!enabled) return acquire;
  return <A, E, R>(effect: Effect.Effect<A, E, R>): Effect.Effect<A, E, R> =>
    Effect.useSpan(name, (span) =>
      acquire(
        Clock.currentTimeNanos.pipe(
          Effect.tap((time) => Effect.sync(() => span.end(time, Exit.void))),
          Effect.andThen(effect),
        ),
      ),
    );
};

const isRpcMethod = Schema.is(RpcMethod);

export const summarizeTelemetry = (spans: ReadonlyArray<TelemetrySpan>) => {
  const byId = new Map(spans.map((span) => [`${span.traceId}/${span.spanId}`, span]));
  const methods = new Map(
    RpcMethod.literals.map((method) => [
      method,
      {
        success: 0,
        failure: 0,
        interrupted: 0,
        rpcWaitMs: 0,
        workerMs: 0,
        matchedRoundTrips: 0,
        queueWaitMs: 0,
        wasmMs: 0,
        cryptoMs: 0,
        bytesToWasm: 0,
        bytesFromWasm: 0,
      },
    ]),
  );
  const parentOf = (span: TelemetrySpan) => byId.get(`${span.traceId}/${span.parentSpanId}`);
  const duration = (span: TelemetrySpan) =>
    Math.max(0, Number(BigInt(span.endTime) - BigInt(span.startTime)) / 1_000_000);
  const workerFor = (span: TelemetrySpan) => {
    let current: TelemetrySpan | undefined = span;
    for (let hops = 0; current !== undefined && hops < byId.size; hops += 1) {
      if (current.kind === "server" && current.name.startsWith("local.worker.")) return current;
      current = parentOf(current);
    }
    return undefined;
  };
  for (const span of spans) {
    const worker = workerFor(span);
    if (worker === undefined) continue;
    const method = worker.name.slice("local.worker.".length);
    if (!isRpcMethod(method)) continue;
    const metric = methods.get(method);
    if (metric === undefined) continue;

    const elapsed = duration(span);
    if (span === worker) {
      metric.workerMs += elapsed;
      metric[span.outcome] += 1;
      const client = parentOf(span);
      if (client?.name === `local.client.${method}`) {
        metric.matchedRoundTrips += 1;
        metric.rpcWaitMs += Math.max(0, duration(client) - elapsed);
      }
    }
    if (span.name.startsWith("local.queue.")) metric.queueWaitMs += elapsed;
    if (span.name === "pdfCore.wasm.run") metric.wasmMs += elapsed;
    if (span.name.startsWith("local.crypto.") || span.name === "local.a1.parsePkcs12") {
      metric.cryptoMs += elapsed;
    }

    for (const [key, value] of span.attributes) {
      if (key === "signature_kit.wasm.input_bytes") metric.bytesToWasm += value;
      if (key === "signature_kit.wasm.output_bytes") metric.bytesFromWasm += value;
    }
  }
  return new Map(
    Array.from(methods, ([method, metric]) => [
      method,
      { ...metric, executionMs: Math.max(0, metric.workerMs - metric.queueWaitMs) },
    ]),
  );
};

export const OperationNameSchema = Schema.Literals([
  "pdf.inspect",
  "pdf.render",
  "pdf.optimize",
  "pdf.transform",
  "pdf.split",
  "pdf.compose",
  "pdf.compare",
  "pdf.prepare",
  "pdf.sign",
  "pdf.verify",
  "pdf.placement",
  "vision.detect",
  "vision.ocr",
  "zip.create",
  "zip.extract",
  "batch.prepare",
  "batch.confirm",
  "a1.open",
  "worker.prewarm",
]);
export type OperationName = (typeof OperationNameSchema)["Type"];

export const OperationNameValue = {
  pdfInspect: "pdf.inspect",
  pdfRender: "pdf.render",
  pdfOptimize: "pdf.optimize",
  pdfTransform: "pdf.transform",
  pdfSplit: "pdf.split",
  pdfCompose: "pdf.compose",
  pdfCompare: "pdf.compare",
  pdfPrepare: "pdf.prepare",
  pdfSign: "pdf.sign",
  pdfVerify: "pdf.verify",
  pdfPlacement: "pdf.placement",
  visionDetect: "vision.detect",
  visionOcr: "vision.ocr",
  zipCreate: "zip.create",
  zipExtract: "zip.extract",
  batchPrepare: "batch.prepare",
  batchConfirm: "batch.confirm",
  a1Open: "a1.open",
  workerPrewarm: "worker.prewarm",
} satisfies Record<string, OperationName>;

export const ExecutionBackendSchema = Schema.Literals(["inline", "helper", "wasm-cpu", "webgpu"]);
export type ExecutionBackend = (typeof ExecutionBackendSchema)["Type"];

export const OperationOutcomeSchema = Schema.Literals([
  "success",
  "failure",
  "interrupted",
  "saturated",
]);
export type OperationOutcome = (typeof OperationOutcomeSchema)["Type"];

export const WorkerLaneSchema = Schema.Literals(["signing", "pdf", "vision", "zip"]);
export type WorkerLane = (typeof WorkerLaneSchema)["Type"];

export const PoolSaturationReasonSchema = Schema.Literals(["queueFull", "byteBudget"]);
export type PoolSaturationReason = (typeof PoolSaturationReasonSchema)["Type"];

export const OperationFinishedEventSchema = Schema.Struct({
  _tag: Schema.Literal("OperationFinished"),
  operation: OperationNameSchema,
  backend: ExecutionBackendSchema,
  outcome: OperationOutcomeSchema,
  durationMs: Count,
  inputBytes: Count,
  outputBytes: Count,
  pageCount: Schema.optional(Count),
  warm: Schema.optional(Schema.Boolean),
});
export type OperationFinishedEvent = (typeof OperationFinishedEventSchema)["Type"];

export const WorkerBootEventSchema = Schema.Struct({
  _tag: Schema.Literal("WorkerBoot"),
  lane: WorkerLaneSchema,
  backend: ExecutionBackendSchema,
  durationMs: Count,
  respawn: Schema.Boolean,
  activeSlots: Count,
});
export type WorkerBootEvent = (typeof WorkerBootEventSchema)["Type"];

export const PoolSaturatedEventSchema = Schema.Struct({
  _tag: Schema.Literal("PoolSaturated"),
  lane: WorkerLaneSchema,
  reason: PoolSaturationReasonSchema,
  activeSlots: Count,
  queuedJobs: Count,
  reservedBytes: Count,
  requestedBytes: Count,
});
export type PoolSaturatedEvent = (typeof PoolSaturatedEventSchema)["Type"];

export const ObservabilityEventSchema = Schema.Union([
  OperationFinishedEventSchema,
  WorkerBootEventSchema,
  PoolSaturatedEventSchema,
]);
export type ObservabilityEvent = (typeof ObservabilityEventSchema)["Type"];

export const ObservedOperationOptionsSchema = Schema.Struct({
  operation: OperationNameSchema,
  backend: ExecutionBackendSchema,
  inputBytes: Schema.optional(Count),
  pageCount: Schema.optional(Count),
  warm: Schema.optional(Schema.Boolean),
});
export type ObservedOperationOptions = (typeof ObservedOperationOptionsSchema)["Type"];

export class TelemetrySink extends Context.Service<
  TelemetrySink,
  {
    readonly enabled: boolean;
    readonly record: (event: ObservabilityEvent) => Effect.Effect<void>;
  }
>()("@signature-kit/engine/TelemetrySink") {}

export const telemetryDisabledLayer = Layer.succeed(
  TelemetrySink,
  TelemetrySink.of({
    enabled: false,
    record: () => Effect.void,
  }),
);

const isPoolSaturatedError = Schema.is(
  Schema.Struct({
    _tag: Schema.Literal("PoolSaturated"),
  }),
);

const isPoolSaturatedExit = (exit: Exit.Exit<unknown, unknown>): boolean => {
  if (Exit.isSuccess(exit)) return false;
  const failure = exit.cause.reasons.find(Cause.isFailReason);
  return failure !== undefined && isPoolSaturatedError(failure.error);
};

const toNonNegativeInt = (value: number): number =>
  Number.isFinite(value) ? Math.max(0, Math.trunc(value)) : 0;

export const withObservedOperation = <A, E, R>(
  options: ObservedOperationOptions,
  effect: Effect.Effect<A, E, R>,
  measureOutputBytes?: (value: A) => number,
): Effect.Effect<A, E, R> =>
  Effect.serviceOption(TelemetrySink).pipe(
    Effect.flatMap((maybeSink) => {
      if (Option.isNone(maybeSink) || !maybeSink.value.enabled) {
        return effect;
      }
      const sink = maybeSink.value;
      return Effect.uninterruptibleMask((restore) =>
        Effect.gen(function* () {
          const startedAt = yield* Clock.currentTimeMillis;
          const exit = yield* Effect.exit(restore(effect));
          const endedAt = yield* Clock.currentTimeMillis;
          const durationMs = toNonNegativeInt(Math.round(endedAt - startedAt));
          const outcome: OperationOutcome = Exit.isSuccess(exit)
            ? "success"
            : Exit.hasInterrupts(exit)
              ? "interrupted"
              : isPoolSaturatedExit(exit)
                ? "saturated"
                : "failure";
          const outputBytes =
            Exit.isSuccess(exit) && measureOutputBytes !== undefined
              ? toNonNegativeInt(measureOutputBytes(exit.value))
              : 0;
          const event: OperationFinishedEvent = {
            _tag: "OperationFinished",
            operation: options.operation,
            backend: options.backend,
            outcome,
            durationMs,
            inputBytes: toNonNegativeInt(options.inputBytes ?? 0),
            outputBytes,
            ...(options.pageCount !== undefined
              ? { pageCount: toNonNegativeInt(options.pageCount) }
              : {}),
            ...(options.warm !== undefined ? { warm: options.warm } : {}),
          };
          yield* sink.record(event).pipe(Effect.ignore);
          return yield* exit;
        }),
      );
    }),
  );
