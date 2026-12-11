import { it } from "@effect/vitest";
import { Clock, Deferred, Duration, Effect, Exit, Fiber, Layer, Option, Schema } from "effect";
import * as TestClock from "effect/testing/TestClock";
import { expect } from "vitest";

import {
  ExecutionBackendSchema,
  ObservabilityEventSchema,
  OperationNameSchema,
  OperationNameValue,
  OperationOutcomeSchema,
  TelemetrySink,
  telemetryDisabledLayer,
  withObservedOperation,
} from "../src/telemetry.js";
import type { ObservabilityEvent } from "../src/telemetry.js";
import { PoolSaturated } from "../src/worker-pool.js";

const decodeStrictEvent = Schema.decodeUnknownOption(ObservabilityEventSchema, {
  onExcessProperty: "error",
});

it.effect("enforces strictly PII-free schemas across all observability events", () =>
  Effect.sync(() => {
    expect(OperationNameSchema.literals.length).toBeGreaterThan(0);
    expect(ExecutionBackendSchema.literals).toEqual(["inline", "helper", "wasm-cpu", "webgpu"]);
    expect(OperationOutcomeSchema.literals).toEqual([
      "success",
      "failure",
      "interrupted",
      "saturated",
    ]);

    const validFinished = decodeStrictEvent({
      _tag: "OperationFinished",
      operation: OperationNameValue.pdfSign,
      backend: "helper",
      outcome: "success",
      durationMs: 42,
      inputBytes: 120_000,
      outputBytes: 124_000,
      pageCount: 5,
      warm: true,
    });
    expect(Option.isSome(validFinished)).toBe(true);

    const validBoot = decodeStrictEvent({
      _tag: "WorkerBoot",
      lane: "signing",
      backend: "helper",
      durationMs: 18,
      respawn: true,
      activeSlots: 2,
    });
    expect(Option.isSome(validBoot)).toBe(true);

    const validSaturated = decodeStrictEvent({
      _tag: "PoolSaturated",
      lane: "pdf",
      reason: "byteBudget",
      activeSlots: 2,
      queuedJobs: 1,
      reservedBytes: 60_000_000,
      requestedBytes: 10_000_000,
    });
    expect(Option.isSome(validSaturated)).toBe(true);

    const forbiddenPayloads: ReadonlyArray<Record<string, unknown>> = [
      {
        _tag: "OperationFinished",
        operation: OperationNameValue.pdfSign,
        backend: "helper",
        outcome: "success",
        durationMs: 10,
        inputBytes: 100,
        outputBytes: 100,
        filename: "Termo de Referência.pdf",
      },
      {
        _tag: "OperationFinished",
        operation: OperationNameValue.pdfSign,
        backend: "helper",
        outcome: "success",
        durationMs: 10,
        inputBytes: 100,
        outputBytes: 100,
        handle: "00000000-0000-0000-0000-000000000000/00000000-0000-0000-0000-000000000001",
      },
      {
        _tag: "OperationFinished",
        operation: OperationNameValue.pdfSign,
        backend: "helper",
        outcome: "success",
        durationMs: 10,
        inputBytes: 100,
        outputBytes: 100,
        holderKind: "e-cpf",
      },
      {
        _tag: "OperationFinished",
        operation: OperationNameValue.pdfSign,
        backend: "helper",
        outcome: "success",
        durationMs: 10,
        inputBytes: 100,
        outputBytes: 100,
        policy: "icpBrasilAdRbV11",
      },
      {
        _tag: "OperationFinished",
        operation: OperationNameValue.pdfSign,
        backend: "helper",
        outcome: "success",
        durationMs: 10,
        inputBytes: 100,
        outputBytes: 100,
        certificateSubject: "CN=Empresa",
      },
      {
        _tag: "OperationFinished",
        operation: OperationNameValue.pdfSign,
        backend: "helper",
        outcome: "success",
        durationMs: -1,
        inputBytes: 100,
        outputBytes: 100,
      },
    ];

    for (const payload of forbiddenPayloads) {
      expect(Option.isNone(decodeStrictEvent(payload))).toBe(true);
    }
  }),
);

it.effect("skips clock reads completely when TelemetrySink is disabled or absent", () =>
  Effect.gen(function* () {
    let clockReads = 0;
    const countingClock: Clock.Clock = {
      currentTimeMillisUnsafe: () => {
        clockReads += 1;
        return 1_000;
      },
      currentTimeMillis: Effect.sync(() => {
        clockReads += 1;
        return 1_000;
      }),
      monotonicTimeNanosUnsafe: () => {
        clockReads += 1;
        return 1_000_000_000n;
      },
      monotonicTimeNanos: Effect.sync(() => {
        clockReads += 1;
        return 1_000_000_000n;
      }),
      currentTimeNanosUnsafe: () => {
        clockReads += 1;
        return 1_000_000_000n;
      },
      currentTimeNanos: Effect.sync(() => {
        clockReads += 1;
        return 1_000_000_000n;
      }),
      sleep: () => Effect.void,
    };

    const runOne = withObservedOperation(
      {
        operation: OperationNameValue.pdfInspect,
        backend: "wasm-cpu",
        inputBytes: 2_048,
      },
      Effect.succeed(new Uint8Array([1, 2, 3])),
      (bytes) => bytes.byteLength,
    );

    const disabledResult = yield* runOne.pipe(
      Effect.provide(telemetryDisabledLayer),
      Effect.provideService(Clock.Clock, countingClock),
    );
    expect(disabledResult.byteLength).toBe(3);
    expect(clockReads).toBe(0);

    const absentResult = yield* runOne.pipe(Effect.provideService(Clock.Clock, countingClock));
    expect(absentResult.byteLength).toBe(3);
    expect(clockReads).toBe(0);
  }),
);

it.effect("records success, failure, saturated, and interrupted outcomes with duration", () =>
  Effect.gen(function* () {
    const recorded: Array<ObservabilityEvent> = [];
    const sinkLayer = Layer.succeed(
      TelemetrySink,
      TelemetrySink.of({
        enabled: true,
        record: (event) =>
          Effect.sync(() => {
            recorded.push(event);
          }),
      }),
    );

    yield* Effect.gen(function* () {
      const successFiber = yield* Effect.forkChild(
        withObservedOperation(
          {
            operation: OperationNameValue.pdfOptimize,
            backend: "wasm-cpu",
            inputBytes: 10_000,
            pageCount: 4,
            warm: true,
          },
          Effect.sleep(Duration.millis(25)).pipe(Effect.as(new Uint8Array(6_500))),
          (bytes) => bytes.byteLength,
        ),
      );
      yield* TestClock.adjust(Duration.millis(25));
      const output = yield* Fiber.join(successFiber);
      expect(output.byteLength).toBe(6_500);

      const failExit = yield* Effect.exit(
        withObservedOperation(
          {
            operation: OperationNameValue.zipExtract,
            backend: "wasm-cpu",
            inputBytes: 512,
          },
          Effect.fail("corrupt"),
        ),
      );
      expect(Exit.isFailure(failExit)).toBe(true);

      const saturatedExit = yield* Effect.exit(
        withObservedOperation(
          {
            operation: OperationNameValue.pdfRender,
            backend: "helper",
            inputBytes: 1_024,
          },
          Effect.fail(
            new PoolSaturated({
              reason: "queueFull",
              lane: "pdf",
              activeSlots: 2,
              queuedJobs: 4,
              reservedBytes: 1_024,
              requestedBytes: 1_024,
            }),
          ),
        ),
      );
      expect(Exit.isFailure(saturatedExit)).toBe(true);

      const entered = yield* Deferred.make<void>();
      const interruptFiber = yield* Effect.forkChild(
        withObservedOperation(
          {
            operation: OperationNameValue.visionOcr,
            backend: "webgpu",
            inputBytes: 4_096,
          },
          Deferred.succeed(entered, undefined).pipe(Effect.andThen(Effect.never)),
        ),
      );
      yield* Deferred.await(entered);
      yield* Fiber.interrupt(interruptFiber);
    }).pipe(Effect.provide(sinkLayer));

    expect(recorded).toEqual([
      {
        _tag: "OperationFinished",
        operation: OperationNameValue.pdfOptimize,
        backend: "wasm-cpu",
        outcome: "success",
        durationMs: 25,
        inputBytes: 10_000,
        outputBytes: 6_500,
        pageCount: 4,
        warm: true,
      },
      {
        _tag: "OperationFinished",
        operation: OperationNameValue.zipExtract,
        backend: "wasm-cpu",
        outcome: "failure",
        durationMs: 0,
        inputBytes: 512,
        outputBytes: 0,
      },
      {
        _tag: "OperationFinished",
        operation: OperationNameValue.pdfRender,
        backend: "helper",
        outcome: "saturated",
        durationMs: 0,
        inputBytes: 1_024,
        outputBytes: 0,
      },
      {
        _tag: "OperationFinished",
        operation: OperationNameValue.visionOcr,
        backend: "webgpu",
        outcome: "interrupted",
        durationMs: 0,
        inputBytes: 4_096,
        outputBytes: 0,
      },
    ]);
  }),
);

it.effect("adapts cleanly to a PostHog-compatible capture client without leaking PII", () =>
  Effect.gen(function* () {
    const captured: Array<{
      readonly event: string;
      readonly properties: Record<string, unknown>;
    }> = [];
    const posthog = {
      capture: (event: string, properties: Record<string, unknown>) => {
        captured.push({ event, properties });
      },
    };
    const posthogLayer = Layer.succeed(
      TelemetrySink,
      TelemetrySink.of({
        enabled: true,
        record: (event) =>
          Effect.sync(() => {
            const { _tag, ...properties } = event;
            posthog.capture(`signature_kit.${_tag}`, properties);
          }),
      }),
    );

    yield* withObservedOperation(
      {
        operation: OperationNameValue.pdfSign,
        backend: "helper",
        inputBytes: 8_192,
        pageCount: 2,
        warm: false,
      },
      Effect.succeed(new Uint8Array(9_000)),
      (bytes) => bytes.byteLength,
    ).pipe(Effect.provide(posthogLayer));

    expect(captured).toEqual([
      {
        event: "signature_kit.OperationFinished",
        properties: {
          operation: "pdf.sign",
          backend: "helper",
          outcome: "success",
          durationMs: 0,
          inputBytes: 8_192,
          outputBytes: 9_000,
          pageCount: 2,
          warm: false,
        },
      },
    ]);
  }),
);
