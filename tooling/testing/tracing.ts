import { Cause, Effect, Exit, Formatter, Option, Tracer } from "effect";

export type RecordedSpan = {
  readonly name: string;
  readonly kind: Tracer.SpanKind;
  readonly spanId: string;
  readonly parentSpanId: string | undefined;
  readonly durationMs: number;
  readonly attributes: Readonly<Record<string, unknown>>;
  readonly events: ReadonlyArray<{
    readonly name: string;
    readonly attributes: Readonly<Record<string, unknown>>;
  }>;
  readonly status: { readonly code: "ok" | "error"; readonly message?: string };
};

export type RecordedSpans<A, E> = {
  readonly exit: Exit.Exit<A, E>;
  readonly spans: ReadonlyArray<RecordedSpan>;
};

const attributeValue = (value: unknown) =>
  typeof value === "string" || typeof value === "number" || typeof value === "boolean"
    ? value
    : Formatter.format(value);

const attributeRecord = (entries: Iterable<readonly [string, unknown]>) =>
  Object.fromEntries(Array.from(entries, ([key, value]) => [key, attributeValue(value)]));

class RecordingSpan extends Tracer.NativeSpan {
  constructor(
    options: Parameters<Tracer.Tracer["span"]>[0],
    private readonly record: (span: RecordedSpan) => void,
  ) {
    super(options);
  }

  override end(endTime: bigint, exit: Exit.Exit<unknown, unknown>) {
    super.end(endTime, exit);
    const failure =
      Exit.isFailure(exit) && !Cause.hasInterruptsOnly(exit.cause)
        ? Cause.prettyErrors(exit.cause)[0]
        : undefined;
    this.record({
      name: this.name,
      kind: this.kind,
      spanId: this.spanId,
      parentSpanId: Option.getOrUndefined(this.parent)?.spanId,
      durationMs: Number(endTime - this.startTime) / 1_000_000,
      attributes: attributeRecord(this.attributes),
      events: [
        ...this.events.map(([name, , attributes]) => ({
          name,
          attributes: attributeRecord(Object.entries(attributes)),
        })),
        ...(failure === undefined
          ? []
          : [
              {
                name: "exception",
                attributes: {
                  "exception.type": failure.name,
                  "exception.message": failure.message,
                },
              },
            ]),
      ],
      status: failure === undefined ? { code: "ok" } : { code: "error", message: failure.message },
    });
  }
}

export const recordSpans = <A, E, R>(
  effect: Effect.Effect<A, E, R>,
): Effect.Effect<RecordedSpans<A, E>, never, R> =>
  Effect.suspend(() => {
    const spans: Array<RecordedSpan> = [];
    const tracer = Tracer.make({
      span: (options) => new RecordingSpan(options, (span) => spans.push(span)),
    });
    return effect.pipe(
      Effect.exit,
      Effect.map((exit) => ({ exit, spans })),
      Effect.withTracer(tracer),
      Effect.withTracerEnabled(true),
    );
  });

export const spanNamed = (
  spans: ReadonlyArray<RecordedSpan>,
  name: string,
): RecordedSpan | undefined => spans.find((span) => span.name === name);

export const childSpans = (
  spans: ReadonlyArray<RecordedSpan>,
  parent: RecordedSpan | undefined,
): ReadonlyArray<RecordedSpan> =>
  parent === undefined ? [] : spans.filter((span) => span.parentSpanId === parent.spanId);
