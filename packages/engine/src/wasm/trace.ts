import type { Clock, Fiber } from "effect";
import {
  Context,
  Effect,
  Exit,
  LogLevel,
  Metric,
  Option,
  References,
  Schema,
  Tracer,
} from "effect";
import { exportingTracer, sanitizingTracer } from "../tracing.js";
import { WasmTraceMetricNameValue } from "./config.js";

export const WasmSpanSchema = Schema.Literals([
  "pdf.open",
  "pdf.xref",
  "pdf.repair",
  "pdf.inspect",
  "pdf.text",
  "pdf.render",
  "pdf.page",
  "pdf.lazy_feed",
  "pdf.lazy_run",
  "pdf.signature_prepare",
  "pdf.optimize",
  "pdf.merge",
  "flate.inflate",
  "flate.deflate",
  "crypto.digest",
  "compose.layout",
  "compose.paint",
  "font.subset",
  "zip.read",
  "zip.write",
]);
export type WasmSpan = typeof WasmSpanSchema.Type;

export const WasmCounterSchema = Schema.Literals([
  "bytes",
  "bytes_out",
  "pages",
  "objects",
  "entries",
  "glyphs",
]);
export type WasmCounter = typeof WasmCounterSchema.Type;

export type WasmTraceExports = {
  readonly memory: WebAssembly.Memory;
  readonly sk_trace_enable?: ((level: number) => void) | undefined;
  readonly sk_trace_drain?: (() => number) | undefined;
};

export type WasmTraced<A> = {
  readonly value: A;
  readonly records: ReadonlyArray<WasmRecord | undefined>;
  readonly dropped: number;
};

export type WasmTrace = {
  readonly level: (fiber: Fiber.Fiber<unknown, unknown>) => number;
  readonly section: <A>(level: number, call: () => A) => WasmTraced<A>;
  readonly emit: <A>(traced: WasmTraced<A>) => Effect.Effect<A>;
  readonly run: <A, E = never>(
    call: () => A,
    trapped?: (cause: unknown) => E,
  ) => Effect.Effect<A, E>;
};

const NO_PARENT = 0xffff;
const RECORD_BYTES = 32;
const LEVEL_OFF = 0;
const LEVEL_PHASE = 1;
const LEVEL_DETAIL = 2;

export const wasmSpanDuration = Metric.histogram(WasmTraceMetricNameValue.spanDuration, {
  description:
    "Duration of instrumented phases inside SignatureKit WebAssembly engines, in milliseconds",
  boundaries: Metric.exponentialBoundaries({ start: 0.05, factor: 2, count: 20 }),
});

export const wasmSpanWork = Metric.counter(WasmTraceMetricNameValue.spanWork, {
  description:
    "Work counted inside SignatureKit WebAssembly engines (bytes, pages, objects, entries, glyphs)",
  incremental: true,
});

export const wasmTraceImports = (clock: Clock.Clock): WebAssembly.Imports => {
  let last = 0n;
  return {
    env: {
      sk_trace_now: () => {
        const now = clock.currentTimeNanosUnsafe();
        if (now > last) last = now;
        return last;
      },
    },
  };
};

const traceLevel = (fiber: Fiber.Fiber<unknown, unknown>) => {
  if (!fiber.getRef(References.TracerEnabled)) return LEVEL_OFF;
  if (exportingTracer(fiber.getRef(Tracer.Tracer)) === Tracer.nativeTracer) return LEVEL_OFF;
  const parent = Context.getOption(fiber.context, Tracer.ParentSpan);
  if (Option.isSome(parent) && !parent.value.sampled) return LEVEL_OFF;
  const minimum = fiber.getRef(Tracer.MinimumTraceLevel);
  if (!LogLevel.isGreaterThan(minimum, "Debug")) return LEVEL_DETAIL;
  return LogLevel.isGreaterThan(minimum, "Info") ? LEVEL_OFF : LEVEL_PHASE;
};

export type WasmRecord = {
  readonly span: WasmSpan;
  readonly parent: number;
  readonly startTime: bigint;
  readonly endTime: bigint;
  readonly counters: ReadonlyArray<readonly [WasmCounter, number]>;
};

const readRecords = (memory: WebAssembly.Memory, pointer: number) => {
  const view = new DataView(memory.buffer);
  const records: Array<WasmRecord | undefined> = [];
  if (pointer === 0 || pointer + RECORD_BYTES > view.byteLength) return { records, dropped: 0 };
  const count = view.getUint32(pointer, true);
  const dropped = view.getUint32(pointer + 4, true);
  const end = pointer + RECORD_BYTES * (count + 1);
  if (view.getUint32(pointer + 8, true) !== RECORD_BYTES || end > view.byteLength) {
    return { records, dropped };
  }
  for (let at = pointer + RECORD_BYTES; at < end; at += RECORD_BYTES) {
    const span = WasmSpanSchema.literals[view.getUint16(at, true) - 1];
    const endTime = view.getBigUint64(at + 24, true);
    if (span === undefined || endTime === 0n) {
      records.push(undefined);
      continue;
    }
    const counters: Array<readonly [WasmCounter, number]> = [];
    for (const slot of [0, 1]) {
      const counter = WasmCounterSchema.literals[view.getUint8(at + 4 + slot) - 1];
      if (counter !== undefined) counters.push([counter, view.getUint32(at + 8 + slot * 4, true)]);
    }
    records.push({
      span,
      parent: view.getUint16(at + 2, true),
      startTime: view.getBigUint64(at + 16, true),
      endTime,
      counters,
    });
  }
  return { records, dropped };
};

const emit = Effect.fnUntraced(function* (
  records: ReadonlyArray<WasmRecord | undefined>,
  dropped: number,
) {
  const tracer = sanitizingTracer(yield* Effect.tracer);
  const parent = yield* Effect.option(Effect.currentParentSpan);
  const opened: Array<Tracer.Span | undefined> = [];
  for (const record of records) {
    if (record === undefined) {
      opened.push(undefined);
      continue;
    }
    const enclosing = record.parent === NO_PARENT ? undefined : opened[record.parent];
    const span = tracer.span({
      name: `wasm.${record.span}`,
      parent: enclosing === undefined ? parent : Option.some(enclosing),
      annotations: Context.empty(),
      links: [],
      startTime: record.startTime,
      kind: "internal",
      root: false,
      sampled: true,
    });
    for (const [counter, value] of record.counters) {
      span.attribute(`signature_kit.wasm.${counter}`, value);
    }
    span.end(record.endTime, Exit.void);
    opened.push(span);
  }
  if (dropped > 0) {
    yield* Effect.annotateCurrentSpan("signature_kit.wasm.trace_dropped", dropped);
    yield* Effect.logDebug("WebAssembly trace buffer overflowed; inner spans were dropped").pipe(
      Effect.annotateLogs("signature_kit.wasm.trace_dropped", dropped),
    );
  }
  yield* Effect.forEach(
    records,
    (record) =>
      record === undefined
        ? Effect.void
        : Effect.andThen(
            Metric.update(
              Metric.withAttributes(wasmSpanDuration, { "wasm.span": record.span }),
              Number(record.endTime - record.startTime) / 1_000_000,
            ),
            Effect.forEach(
              record.counters,
              ([counter, value]) =>
                Metric.update(
                  Metric.withAttributes(wasmSpanWork, {
                    "wasm.span": record.span,
                    "wasm.counter": counter,
                  }),
                  value,
                ),
              { discard: true },
            ),
          ),
    { discard: true },
  );
});

const untraced = <A>(value: A): WasmTraced<A> => ({ value, records: [], dropped: 0 });

const emitTraced = <A>(traced: WasmTraced<A>): Effect.Effect<A> =>
  traced.records.length === 0 && traced.dropped === 0
    ? Effect.succeed(traced.value)
    : Effect.as(emit(traced.records, traced.dropped), traced.value);

export const makeWasmTrace = (exports: WasmTraceExports): WasmTrace => {
  const enable = exports.sk_trace_enable;
  const drain = exports.sk_trace_drain;
  let active = LEVEL_OFF;
  const section = <A>(level: number, call: () => A): WasmTraced<A> => {
    if (enable === undefined || drain === undefined) return untraced(call());
    if (level !== active) {
      enable(level);
      active = level;
    }
    if (active === LEVEL_OFF) return untraced(call());
    drain();
    const value = call();
    const { records, dropped } = readRecords(exports.memory, drain() >>> 0);
    return { value, records, dropped };
  };
  return {
    level: traceLevel,
    section,
    emit: emitTraced,
    run: (call, trapped) =>
      Effect.withFiber((fiber) => {
        const level = traceLevel(fiber);
        if (level === LEVEL_OFF && active === LEVEL_OFF) {
          return trapped === undefined
            ? Effect.sync(call)
            : Effect.try({ try: call, catch: trapped });
        }
        const traced =
          trapped === undefined
            ? Effect.sync(() => section(level, call))
            : Effect.try({ try: () => section(level, call), catch: trapped });
        return Effect.flatMap(traced, emitTraced);
      }),
  };
};
