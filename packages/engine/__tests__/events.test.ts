import { describe, expect, it } from "@effect/vitest";
import {
  Cause,
  Context,
  Deferred,
  Effect,
  Exit,
  Fiber,
  Layer,
  Logger,
  Metric,
  MutableRef,
  Option,
  References,
  Schema,
  Scope,
  Stream,
} from "effect";
import { TestClock } from "effect/testing";
import {
  classifyUnsupportedFeature,
  currentEvents,
  disabledEvents,
  ENGINE_VERSION,
  eventsLayer,
  makeObserver,
  observe,
  observeParser,
  operationCount,
  operationDuration,
  signFailed,
  SignatureKitEvents,
  SignatureKitEventSchema,
  toByteBucket,
  toEventErrorCode,
  toPageBucket,
} from "../src/events.js";
import type { EventDetails, SignatureKitEventInput, TelemetryConfig } from "../src/events.js";
import { CryptoError } from "../src/crypto/config.js";
import { NetworkPolicyError } from "../src/network-policy-error.js";
import { EvidenceFetchError, RevocationError } from "../src/validation/config.js";
import { VisionError } from "../src/vision-errors.js";
import { recordSpans } from "../../../tooling/testing/tracing.ts";

type Input<Type extends SignatureKitEventInput["type"]> = Extract<
  SignatureKitEventInput,
  { readonly type: Type }
>;

const parsed = (operationId: string, timestamp = 1_000): Input<"parser.parsed"> => ({
  type: "parser.parsed",
  operationId,
  timestamp,
  durationMs: 12,
  format: "pdf",
  byteBucket: "<100KB",
  diagnosticCodes: [],
});

const failed = (operationId: string, timestamp = 1_000): Input<"pdf.signFailed"> => ({
  type: "pdf.signFailed",
  operationId,
  timestamp,
  durationMs: 40,
  format: "pades",
  code: "wrongPassword",
});

const withEvents =
  (config: TelemetryConfig) =>
  <A, E, R>(effect: Effect.Effect<A, E, R>) =>
    Effect.scoped(Effect.provide(effect, eventsLayer(config)));

const emitter = Effect.gen(function* () {
  const events = yield* SignatureKitEvents;
  const stream = yield* events.subscribe;
  return {
    emit: events.emit,
    take: (count: number) => Stream.take(stream, count).pipe(Stream.runCollect),
  };
});

const at = (millis: number) => TestClock.setTime(millis);

describe("privacy-preserving events", () => {
  it.effect("is disabled unless an events layer is provided", () =>
    Effect.gen(function* () {
      const events = yield* currentEvents;
      expect(events.enabled).toBe(false);
      expect(yield* SignatureKitEvents).toBe(events);
      expect(yield* events.emit(parsed("op-1"))).toBe(false);
      expect(yield* observeParser(Effect.succeed(1), "pdf")).toBe(1);
      expect(yield* Stream.runCollect(events.events)).toEqual([]);
    }),
  );

  it.effect("buckets parser input before the worker transfer detaches it", () =>
    Effect.gen(function* () {
      const bytes = new Uint8Array(256 * 1024);
      const { take } = yield* emitter;
      yield* observeParser(
        Effect.sync(() => {
          structuredClone(bytes, { transfer: [bytes.buffer] });
        }),
        "pdf",
        bytes,
      );
      expect(bytes.byteLength).toBe(0);
      expect(yield* take(1)).toMatchObject([{ type: "parser.parsed", byteBucket: "100KB-1MB" }]);
    }).pipe(withEvents({ sampleRate: 1 })),
  );

  it.effect("services capture the events layer they were built with", () =>
    Effect.gen(function* () {
      class Probe extends Context.Service<Probe, { readonly run: Effect.Effect<number> }>()(
        "test/Probe",
      ) {}
      const probeLayer = Layer.effect(
        Probe,
        Effect.gen(function* () {
          const { observeParser } = makeObserver(yield* currentEvents, {
            browserVersion: "9.9.9",
          });
          return Probe.of({ run: observeParser(Effect.succeed(7), "csv") });
        }),
      );
      const events = eventsLayer({ sampleRate: 1 });
      const context = yield* Layer.build(probeLayer.pipe(Layer.provideMerge(events)));
      const service = Context.get(context, Probe);
      const stream = yield* Context.get(context, SignatureKitEvents).subscribe;
      expect(yield* service.run).toBe(7);
      expect(yield* Stream.take(stream, 1).pipe(Stream.runCollect)).toMatchObject([
        { type: "parser.parsed", format: "csv", browserVersion: "9.9.9" },
      ]);
    }).pipe(Effect.scoped),
  );

  it.effect("rejects invalid telemetry configuration at layer build", () =>
    Effect.gen(function* () {
      for (const config of [
        { appVersion: "joao@example.com" },
        { sampleRate: 2 },
        { maxEventsPerMinute: -1 },
      ]) {
        const exit = yield* Effect.exit(Effect.scoped(Layer.build(eventsLayer(config))));
        expect(Exit.hasDies(exit), JSON.stringify(config)).toBe(true);
      }
    }),
  );

  it("rejects events that carry anything outside the closed contract", () => {
    const decode = Schema.decodeUnknownOption(SignatureKitEventSchema, {
      onExcessProperty: "error",
    });
    const event = {
      ...parsed("op-1"),
      schemaVersion: 1,
      engineVersion: ENGINE_VERSION,
    };
    expect(decode(event)._tag).toBe("Some");
    for (const leak of [
      { fileName: "contrato-joao-silva.pdf" },
      { reason: "senha incorreta para 123.456.789-09" },
      { sha256: "a".repeat(64) },
      { issuer: "AC Certisign RFB G5" },
      { url: "https://ocsp.example/check" },
      { stack: "Error: at parse (file.ts:1)" },
      { query: "proposta preço" },
      { byteLength: 18_231 },
      { pageCount: 7 },
    ]) {
      expect(decode({ ...event, ...leak })._tag, JSON.stringify(leak)).toBe("None");
    }
    expect(decode({ ...event, format: "contrato.pdf" })._tag).toBe("None");
    expect(decode({ ...event, byteBucket: "18231" })._tag).toBe("None");
    expect(decode({ ...event, operationId: "João Silva" })._tag).toBe("None");
    expect(decode({ ...event, appVersion: "build for joao@example.com" })._tag).toBe("None");
    expect(
      decode({ ...failed("op-2"), schemaVersion: 1, engineVersion: ENGINE_VERSION, code: "boom" })
        ._tag,
    ).toBe("None");
  });

  it("buckets sizes and page counts instead of reporting exact values", () => {
    expect(
      [0, 102_399, 102_400, 1_048_575, 1_048_576, 5_242_880, 20_971_519, 20_971_520].map(
        toByteBucket,
      ),
    ).toEqual(["<100KB", "<100KB", "100KB-1MB", "100KB-1MB", "1-5MB", "5-20MB", "5-20MB", ">20MB"]);
    expect([0, 1, 2, 5, 6, 20, 21, 100, 101].map(toPageBucket)).toEqual([
      "1",
      "1",
      "2-5",
      "2-5",
      "6-20",
      "6-20",
      "21-100",
      "21-100",
      ">100",
    ]);
  });

  it("maps raw PDF feature strings to closed codes", () => {
    expect(classifyUnsupportedFeature("XFA form (dynamic)")).toBe("xfa");
    expect(classifyUnsupportedFeature("/JBIG2Decode filter")).toBe("jbig2");
    expect(classifyUnsupportedFeature("JPXDecode")).toBe("jpx");
    expect(classifyUnsupportedFeature("Type3 font 'Contrato João'")).toBe("type3Font");
    expect(classifyUnsupportedFeature("RichMedia annotation")).toBe("multimedia");
    expect(classifyUnsupportedFeature("Standard security handler (encrypted)")).toBe("encryption");
    expect(classifyUnsupportedFeature("Proposta de Maria, CPF 123.456.789-09")).toBe("other");
    expect(classifyUnsupportedFeature("")).toBe("other");
  });

  it("maps typed failures to closed error codes", () => {
    expect(toEventErrorCode({ _tag: "LocalError", code: "wrongPassword" })).toBe("wrongPassword");
    expect(toEventErrorCode({ _tag: "ComposeError", code: "invalidDocument" })).toBe(
      "invalidDocument",
    );
    expect(toEventErrorCode(new EvidenceFetchError({ code: "timeout", operation: "ocsp" }))).toBe(
      "timeout",
    );
    expect(toEventErrorCode(new NetworkPolicyError({ code: "resolveFailed" }))).toBe(
      "resolveFailed",
    );
    expect(toEventErrorCode(new RevocationError({ code: "unauthorizedResponder" }))).toBe(
      "unauthorizedResponder",
    );
    expect(toEventErrorCode(new VisionError({ code: "vision.MODEL_CORRUPT" }))).toBe(
      "vision.MODEL_CORRUPT",
    );
    expect(toEventErrorCode(new CryptoError({ code: "crypto.WRONG_PASSWORD" }))).toBe(
      "crypto.WRONG_PASSWORD",
    );
    expect(toEventErrorCode({ code: "a secret reason" })).toBe("unexpected");
    expect(toEventErrorCode(new Error("boom"))).toBe("unexpected");
  });

  it.effect("injects versions, drops invalid events and samples successes by operation", () =>
    Effect.gen(function* () {
      const all = yield* Effect.gen(function* () {
        const { emit, take } = yield* emitter;
        expect(yield* emit(parsed("op-a"))).toBe(true);
        const leaked = { ...parsed("op-b"), fileName: "contrato.pdf" };
        expect(yield* emit(leaked)).toBe(false);
        return yield* take(1);
      }).pipe(withEvents({ sampleRate: 1, appVersion: "4.2.0" }));
      expect(all[0]).toMatchObject({
        schemaVersion: 1,
        engineVersion: ENGINE_VERSION,
        appVersion: "4.2.0",
        type: "parser.parsed",
      });

      yield* Effect.gen(function* () {
        const { emit } = yield* emitter;
        expect(yield* emit(parsed("op-d"))).toBe(false);
        expect(yield* emit(failed("op-d"))).toBe(true);
      }).pipe(withEvents({ sampleRate: 0 }));

      const ids = Array.from({ length: 2000 }, (_, index) => `op-${index}`);
      const keep = (config: TelemetryConfig) =>
        Effect.gen(function* () {
          const { emit } = yield* emitter;
          return yield* Effect.filter(ids, (id) => emit(parsed(id)));
        }).pipe(withEvents(config));
      const kept = yield* keep({ sampleRate: 0.5, maxEventsPerMinute: 10_000 });
      expect(kept.length).toBeGreaterThan(850);
      expect(kept.length).toBeLessThan(1150);
      expect(yield* keep({ sampleRate: 0.5, maxEventsPerMinute: 10_000 })).toEqual(kept);
      const sampled = yield* keep({ maxEventsPerMinute: 10_000 });
      expect(sampled.length).toBeGreaterThan(50);
      expect(sampled.length).toBeLessThan(160);

      yield* Effect.gen(function* () {
        const { emit } = yield* emitter;
        const accepted = yield* Effect.forEach(ids.slice(0, 200), (id) =>
          TestClock.adjust("10 seconds").pipe(Effect.andThen(emit(failed(id)))),
        );
        expect(accepted.every(Boolean)).toBe(true);
      }).pipe(withEvents({ maxEventsPerMinute: 10_000 }));
    }),
  );

  it.effect("deduplicates repeated failures within the window on the service clock", () =>
    Effect.gen(function* () {
      const { emit, take } = yield* emitter;
      yield* at(1_000);
      expect(yield* emit(failed("op-1"))).toBe(true);
      yield* at(3_000);
      expect(yield* emit(failed("op-2"))).toBe(false);
      yield* at(3_500);
      expect(yield* emit({ ...failed("op-3"), code: "invalidPkcs12" })).toBe(true);
      yield* at(6_500);
      expect(yield* emit(failed("op-4"))).toBe(true);
      expect(yield* emit(parsed("op-5"))).toBe(true);
      yield* at(6_600);
      expect(yield* emit(parsed("op-5"))).toBe(false);
      expect(yield* emit(parsed("op-6"))).toBe(true);
      expect((yield* take(5)).map(({ operationId }) => operationId)).toEqual([
        "op-1",
        "op-3",
        "op-4",
        "op-5",
        "op-6",
      ]);
    }).pipe(withEvents({ sampleRate: 1, dedupeWindowMs: 5_000 })),
  );

  it.effect("limits events per minute and keeps headroom for failures", () =>
    Effect.gen(function* () {
      const { emit, take } = yield* emitter;
      yield* at(1_000);
      const successes = yield* Effect.forEach(
        Array.from({ length: 12 }, (_, index) => index),
        (index) => emit(parsed(`ok-${index}`)),
      );
      expect(successes.filter(Boolean)).toHaveLength(8);
      yield* at(2_000);
      const failures = yield* Effect.forEach(
        Array.from({ length: 4 }, (_, index) => index),
        (index) => emit({ ...failed(`ko-${index}`), code: "invalidPkcs12" }),
      );
      expect(failures).toEqual([true, false, false, false]);
      expect(yield* emit({ ...failed("ko-x"), code: "sessionClosed" })).toBe(true);
      expect(yield* emit({ ...failed("ko-y"), code: "signFailed" })).toBe(false);
      yield* at(60_999);
      expect(yield* emit(parsed("ok-late"))).toBe(false);
      yield* at(61_000);
      expect(yield* emit(parsed("ok-later"))).toBe(true);
      expect(yield* take(11)).toHaveLength(11);
    }).pipe(withEvents({ sampleRate: 1, maxEventsPerMinute: 10 })),
  );

  it.effect("isolates subscribers and keeps only the newest events for a slow consumer", () =>
    Effect.gen(function* () {
      const events = yield* SignatureKitEvents;
      const slow = yield* events.subscribe;
      const failing = yield* events.subscribe;
      const crashed = yield* failing.pipe(
        Stream.runForEach(() => Effect.die("subscriber defect")),
        Effect.exit,
        Effect.forkScoped,
      );
      const accepted = yield* Effect.forEach(
        Array.from({ length: 6 }, (_, index) => index),
        (index) => events.emit(parsed(`op-${index}`)),
      );
      expect(accepted.every(Boolean)).toBe(true);
      expect(Exit.hasDies(yield* Fiber.join(crashed))).toBe(true);
      expect(
        (yield* Stream.take(slow, 4).pipe(Stream.runCollect)).map(({ operationId }) => operationId),
      ).toEqual(["op-2", "op-3", "op-4", "op-5"]);
    }).pipe(withEvents({ sampleRate: 1, bufferSize: 4 })),
  );

  it.effect("drains buffered events and ends subscriber streams when the events layer closes", () =>
    Effect.gen(function* () {
      const outer = yield* Scope.make();
      const fiber = yield* Effect.scoped(
        Effect.gen(function* () {
          const events = yield* SignatureKitEvents;
          const stream = yield* Scope.provide(events.subscribe, outer);
          const fiber = yield* Effect.forkDetach(Stream.runCollect(stream));
          yield* events.emit(parsed("op-1"));
          yield* events.emit(parsed("op-2"));
          return fiber;
        }).pipe(Effect.provide(eventsLayer({ sampleRate: 1 }))),
      );
      const collected = yield* Fiber.join(fiber);
      expect(collected.map(({ operationId }) => operationId)).toEqual(["op-1", "op-2"]);
      yield* Scope.close(outer, Exit.void);
    }),
  );

  it.effect("emits without opening a span of its own", () =>
    Effect.gen(function* () {
      const { exit, spans } = yield* recordSpans(
        Effect.gen(function* () {
          const events = yield* SignatureKitEvents;
          return yield* events.emit({
            type: "worker.error",
            operationId: "op-span",
            timestamp: 1_000,
            code: "vision.MODEL_CORRUPT",
          });
        }).pipe(withEvents({ sampleRate: 1 })),
      );
      expect(exit).toStrictEqual(Exit.succeed(true));
      expect(spans).toEqual([]);
    }),
  );
});

const operationCounts = Effect.map(Metric.snapshot, (snapshots) => {
  const samples = new Map(
    snapshots.flatMap((snapshot) =>
      snapshot.id === operationDuration.id && snapshot.type === "Histogram"
        ? [
            [
              JSON.stringify({ ...snapshot.attributes, time_unit: undefined }),
              snapshot.state.count,
            ] as const,
          ]
        : [],
    ),
  );
  return snapshots.flatMap((snapshot) =>
    snapshot.id === operationCount.id && snapshot.type === "Counter"
      ? [
          {
            ...snapshot.attributes,
            count: Number(snapshot.state.count),
            durations: samples.get(
              JSON.stringify({ ...snapshot.attributes, time_unit: undefined }),
            ),
          },
        ]
      : [],
  );
});

const outcome = <A, E>(exit: Exit.Exit<A, E>) =>
  Exit.isSuccess(exit)
    ? [{ _tag: "Success", value: exit.value }]
    : exit.cause.reasons.map((reason) =>
        Cause.isFailReason(reason)
          ? { _tag: "Fail", error: reason.error }
          : Cause.isDieReason(reason)
            ? { _tag: "Die", defect: reason.defect }
            : { _tag: "Interrupt" },
      );

const parsedDetails: EventDetails = {
  type: "parser.parsed",
  format: "pdf",
  byteBucket: "<100KB",
  diagnosticCodes: [],
};

const isolatedMetrics = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  Effect.provideService(effect, Metric.MetricRegistry, new Map());

describe("operation accounting", () => {
  const typedFailure = { code: "wrongPassword" } as const;
  const defect = new Error("observer defect");
  const cases = [
    ["success", Effect.succeed(1), { status: "success" }],
    ["typed failure", Effect.fail(typedFailure), { status: "error", code: "wrongPassword" }],
    ["defect", Effect.die(defect), { status: "error", code: "unexpected" }],
    ["self-interrupt", Effect.interrupt, { status: "interrupted" }],
  ] as const;

  for (const [name, effect, expected] of cases)
    it.effect(`counts one ${name} and preserves its exit`, () =>
      Effect.gen(function* () {
        const plain = yield* Effect.exit(effect);
        const observed = yield* Effect.exit(observe("pdf.sign", effect, undefined));
        expect(outcome(observed)).toEqual(outcome(plain));
        expect(outcome(observed)).not.toEqual([]);
        expect(yield* operationCounts).toEqual([
          { operation: "pdf.sign", ...expected, count: 1, durations: 1 },
        ]);
      }).pipe(isolatedMetrics, withEvents({ sampleRate: 1 })),
    );

  it.effect("counts one external interrupt and keeps the operation interruptible", () =>
    Effect.gen(function* () {
      const started = yield* Deferred.make<void>();
      const fiber = yield* Effect.forkChild(
        observe(
          "pdf.sign",
          Deferred.succeed(started, undefined).pipe(Effect.andThen(Effect.never)),
          undefined,
        ),
      );
      yield* Deferred.await(started);
      yield* Fiber.interrupt(fiber);
      expect(outcome(yield* Fiber.await(fiber))).toEqual([{ _tag: "Interrupt" }]);
      expect(yield* operationCounts).toEqual([
        { operation: "pdf.sign", status: "interrupted", count: 1, durations: 1 },
      ]);
    }).pipe(isolatedMetrics, withEvents({ sampleRate: 1 })),
  );

  it.effect("keeps the business exit when an event callback throws", () =>
    Effect.gen(function* () {
      const exit = yield* Effect.exit(
        observe("pdf.sign", Effect.fail(typedFailure), undefined, () => {
          throw new Error("callback defect");
        }),
      );
      expect(outcome(exit)).toEqual([{ _tag: "Fail", error: typedFailure }]);
      expect(yield* operationCounts).toEqual([
        { operation: "pdf.sign", status: "error", code: "wrongPassword", count: 1, durations: 1 },
      ]);
    }).pipe(isolatedMetrics, withEvents({ sampleRate: 1 })),
  );

  it.effect("never logs the cause of a dropped event", () =>
    Effect.gen(function* () {
      const marker = "private-marker-0f3c9a";
      const lines: Array<string> = [];
      const collector = Logger.map(Logger.formatJson, (line) => {
        lines.push(line);
      });
      const exit = yield* Effect.exit(
        observe("pdf.sign", Effect.fail(typedFailure), undefined, () => {
          throw new Error(marker);
        }),
      ).pipe(
        Effect.provide(Logger.layer([collector])),
        Effect.provideService(References.MinimumLogLevel, "All"),
      );
      expect(outcome(exit)).toEqual([{ _tag: "Fail", error: typedFailure }]);
      expect(lines.some((line) => line.includes("SignatureKit event dropped"))).toBe(true);
      expect(lines.filter((line) => line.includes(marker))).toEqual([]);
    }).pipe(isolatedMetrics, withEvents({ sampleRate: 1 })),
  );

  it.live("interrupts promptly while an event publisher is suspended", () =>
    Effect.gen(function* () {
      const publishing = yield* Deferred.make<void>();
      const suspended = SignatureKitEvents.of({
        ...disabledEvents,
        enabled: true,
        emit: () => Deferred.succeed(publishing, undefined).pipe(Effect.andThen(Effect.never)),
      });
      const { observe } = makeObserver(suspended);
      const fiber = yield* Effect.forkChild(
        observe("pdf.sign", Effect.succeed(1), () => parsedDetails),
      );
      yield* Deferred.await(publishing);
      const interrupted = yield* Fiber.interrupt(fiber).pipe(
        Effect.andThen(Fiber.await(fiber)),
        Effect.timeoutOption("1 second"),
      );
      expect(Option.map(interrupted, outcome)).toEqual(Option.some([{ _tag: "Interrupt" }]));
      expect(yield* operationCounts).toEqual([
        { operation: "pdf.sign", status: "success", count: 1, durations: 1 },
      ]);
    }).pipe(isolatedMetrics),
  );

  for (const [name, effect, expected] of cases.slice(0, 3))
    it.effect(`keeps a ${name} when the publisher interrupts itself`, () =>
      Effect.gen(function* () {
        const { observe } = makeObserver(
          SignatureKitEvents.of({ ...disabledEvents, enabled: true, emit: () => Effect.interrupt }),
        );
        const plain = yield* Effect.exit(effect);
        const observed = yield* Effect.exit(observe("pdf.sign", effect, () => parsedDetails));
        expect(outcome(observed)).toEqual(outcome(plain));
        expect(yield* operationCounts).toEqual([
          { operation: "pdf.sign", ...expected, count: 1, durations: 1 },
        ]);
      }).pipe(isolatedMetrics),
    );

  const hostileCodes = [
    [
      "alternating",
      (marker: string) => {
        const reads = MutableRef.make(0);
        return () => (MutableRef.incrementAndGet(reads) % 2 === 1 ? "wrongPassword" : marker);
      },
      "wrongPassword",
    ],
    [
      "throwing",
      (marker: string) => () => {
        throw new Error(marker);
      },
      "unexpected",
    ],
  ] as const;
  for (const [name, makeGetter, code] of hostileCodes)
    it.effect(`reads an error code with an ${name} getter once and keeps the typed failure`, () =>
      Effect.gen(function* () {
        const marker = "private-marker-71be02";
        const error = Object.defineProperty({}, "code", { get: makeGetter(marker) });
        const lines: Array<string> = [];
        const collector = Logger.map(Logger.formatJson, (line) => {
          lines.push(line);
        });
        const { exit, spans } = yield* recordSpans(
          observe("pdf.sign", Effect.fail(error), undefined).pipe(
            Effect.provide(Logger.layer([collector])),
            Effect.provideService(References.MinimumLogLevel, "All"),
          ),
        );
        expect(Exit.isFailure(exit) && Cause.squash(exit.cause)).toBe(error);
        expect(yield* operationCounts).toEqual([
          { operation: "pdf.sign", status: "error", code, count: 1, durations: 1 },
        ]);
        expect(lines.some((line) => line.includes(code))).toBe(true);
        expect(lines.filter((line) => line.includes(marker))).toEqual([]);
        expect(spans.map(({ attributes }) => attributes)).toMatchObject([
          { "signatureKit.status": "error", "signatureKit.code": code },
        ]);
      }).pipe(isolatedMetrics),
    );

  const revokedProxy = () => {
    const { proxy, revoke } = Proxy.revocable({}, {});
    revoke();
    return proxy;
  };

  it.effect("counts a typed failure whose error code is a revoked proxy", () =>
    Effect.gen(function* () {
      const error = { code: revokedProxy() };
      const exit = yield* Effect.exit(observe("pdf.sign", Effect.fail(error), undefined));
      expect(Exit.isFailure(exit) && Cause.squash(exit.cause) === error).toBe(true);
      expect(yield* operationCounts).toEqual([
        { operation: "pdf.sign", status: "error", code: "unexpected", count: 1, durations: 1 },
      ]);
    }).pipe(isolatedMetrics),
  );

  it("omits pdf and cms codes that are revoked proxies", () => {
    const cause = { code: "wrongPassword", pdfCode: revokedProxy(), cmsCode: revokedProxy() };
    expect(signFailed("pades")(cause)).toEqual({
      type: "pdf.signFailed",
      format: "pades",
      code: "wrongPassword",
    });
  });
});
