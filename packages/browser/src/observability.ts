import { Traced, type ObservabilityConfig } from "@signature-kit/engine/rpc";
import {
  Context,
  Duration,
  Effect,
  Exit,
  Fiber,
  Layer,
  Logger,
  LogLevel,
  Option,
  References,
  Schema,
  Scope,
  Semaphore,
  SynchronizedRef,
  Tracer,
} from "effect";

export class WorkerObservability extends Context.Service<
  WorkerObservability,
  { readonly install: (config: ObservabilityConfig) => Effect.Effect<void> }
>()("@signature-kit/browser/WorkerObservability") {}

export const ObservabilityExporterErrorCode = Schema.Literals([
  "exporterUnavailable",
  "exporterBuildFailed",
  "exporterTimeout",
]);
export type ObservabilityExporterErrorCode = typeof ObservabilityExporterErrorCode.Type;

export const observabilityExporterErrorMessages = {
  exporterUnavailable: "The telemetry exporter module could not be loaded.",
  exporterBuildFailed: "The telemetry exporters could not be started.",
  exporterTimeout: "The telemetry exporters did not start before the install deadline.",
} satisfies Record<ObservabilityExporterErrorCode, string>;

export class ObservabilityExporterError extends Schema.TaggedError<
  ObservabilityExporterError,
  { readonly brand: unique symbol }
>()("ObservabilityExporterError", { code: ObservabilityExporterErrorCode }) {
  get message(): string {
    return observabilityExporterErrorMessages[this.code];
  }
}

const exporterInstallDeadline = Duration.seconds(1);

const consoleLevels = {
  Debug: "Debug",
  Info: "Info",
  Warning: "Warn",
  Error: "Error",
} satisfies Record<NonNullable<ObservabilityConfig["console"]>["level"], LogLevel.LogLevel>;

const atLeast = <Message, Output>(
  level: LogLevel.LogLevel,
  logger: Logger.Logger<Message, Output>,
) =>
  Logger.make<Message, void>((options) => {
    if (!LogLevel.isLessThan(options.logLevel, level)) logger.log(options);
  });

const consoleLoggersOf = (config: ObservabilityConfig) =>
  config.console === undefined
    ? []
    : [
        atLeast(
          consoleLevels[config.console.level],
          config.console.format === "json" ? Logger.consoleJson : Logger.consolePrettyBrowser(),
        ),
      ];

const loadExporters = Effect.tryPromise({
  try: () => import("./observability-otlp.js"),
  catch: () => new ObservabilityExporterError({ code: "exporterUnavailable" }),
});

type Installed = {
  readonly tracer: Tracer.Tracer;
  readonly loggers: ReadonlySet<Logger.Logger<unknown, unknown>>;
  readonly threshold: LogLevel.LogLevel;
  readonly exporters: "none" | "pending" | "ready" | "failed";
};

const reportExporterFailure = (error: ObservabilityExporterError) =>
  Effect.logDebug("SignatureKit telemetry exporters unavailable", error.code);

export const workerObservabilityLayer = Layer.unwrap(
  Effect.gen(function* () {
    const scope = yield* Effect.scope;
    const fallbackTracer = yield* Effect.tracer;
    const state = yield* SynchronizedRef.make(Option.none<Installed>());
    const lock = yield* Semaphore.make(1);
    const startExporters = (
      config: ObservabilityConfig,
      local: Installed,
      consoleLoggers: ReadonlyArray<Logger.Logger<unknown, unknown>>,
    ) =>
      Effect.acquireUseRelease(
        Scope.fork(scope),
        (attempt) =>
          Effect.flatMap(loadExporters, ({ otlpExporters }) =>
            Layer.buildWithScope(otlpExporters(config, consoleLoggers), attempt).pipe(
              Effect.catchDefect(() =>
                Effect.fail(new ObservabilityExporterError({ code: "exporterBuildFailed" })),
              ),
            ),
          ),
        (attempt, exit) => (Exit.isFailure(exit) ? Scope.close(attempt, exit) : Effect.void),
      ).pipe(
        Effect.flatMap((context) =>
          SynchronizedRef.set(
            state,
            Option.some<Installed>({
              ...local,
              tracer:
                config.traces === undefined
                  ? fallbackTracer
                  : Traced.sanitizingTracer(Context.get(context, Tracer.Tracer)),
              loggers: Context.get(context, Logger.CurrentLoggers),
              exporters: "ready",
            }),
          ),
        ),
        Effect.catch((error) =>
          SynchronizedRef.set(
            state,
            Option.some<Installed>({ ...local, exporters: "failed" }),
          ).pipe(Effect.andThen(reportExporterFailure(error))),
        ),
      );
    const install = (config: ObservabilityConfig) =>
      Effect.suspend(() => {
        const consoleLoggers = consoleLoggersOf(config);
        const wantsExporters =
          config.traces !== undefined || config.metrics !== undefined || config.logs !== undefined;
        const local: Installed = {
          tracer: fallbackTracer,
          loggers: new Set(consoleLoggers),
          threshold: config.console === undefined && config.logs === undefined ? "None" : "Debug",
          exporters: wantsExporters ? "pending" : "none",
        };
        return lock.withPermits(1)(
          Effect.gen(function* () {
            const current = yield* SynchronizedRef.get(state);
            if (Option.isSome(current) && current.value.exporters !== "failed") return;
            yield* SynchronizedRef.set(state, Option.some(local));
            if (!wantsExporters) return;
            const started = yield* Effect.forkIn(
              startExporters(config, local, consoleLoggers),
              scope,
            );
            const joined = yield* Effect.timeoutOption(
              Fiber.join(started),
              exporterInstallDeadline,
            );
            if (Option.isNone(joined))
              yield* reportExporterFailure(
                new ObservabilityExporterError({ code: "exporterTimeout" }),
              );
          }),
        );
      });
    const delegatingTracer = Traced.delegatingTracer(() => {
      const installed = SynchronizedRef.getUnsafe(state);
      return Option.isSome(installed) ? installed.value.tracer : fallbackTracer;
    });
    const delegatingLogger = Logger.make((options) => {
      const installed = SynchronizedRef.getUnsafe(state);
      if (
        Option.isNone(installed) ||
        LogLevel.isLessThan(options.logLevel, installed.value.threshold)
      )
        return;
      for (const logger of installed.value.loggers) logger.log(options);
    });
    return Layer.mergeAll(
      Layer.succeed(WorkerObservability, WorkerObservability.of({ install })),
      Layer.succeed(Tracer.Tracer, delegatingTracer),
      Logger.layer([delegatingLogger]),
      Layer.succeed(References.MinimumLogLevel, "Debug"),
      Layer.succeed(References.TracerEnabled, true),
    );
  }),
);
