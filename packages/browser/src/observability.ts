import { Traced, type ObservabilityConfig } from "@signature-kit/engine/rpc";
import {
  Context,
  Effect,
  Exit,
  Layer,
  Logger,
  LogLevel,
  Option,
  References,
  Scope,
  SynchronizedRef,
  Tracer,
} from "effect";

export class WorkerObservability extends Context.Service<
  WorkerObservability,
  { readonly install: (config: ObservabilityConfig) => Effect.Effect<void> }
>()("@signature-kit/browser/WorkerObservability") {}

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

const exporters = (config: ObservabilityConfig) => {
  const consoleLoggers =
    config.console === undefined
      ? []
      : [
          atLeast(
            consoleLevels[config.console.level],
            config.console.format === "json" ? Logger.consoleJson : Logger.consolePrettyBrowser(),
          ),
        ];
  return config.traces === undefined && config.metrics === undefined && config.logs === undefined
    ? Logger.layer(consoleLoggers)
    : Layer.unwrap(
        Effect.map(
          Effect.promise(() => import("./observability-otlp.js")),
          ({ otlpExporters }) => otlpExporters(config, consoleLoggers),
        ),
      );
};

type Installed = {
  readonly tracer: Tracer.Tracer;
  readonly loggers: ReadonlySet<Logger.Logger<unknown, unknown>>;
  readonly threshold: LogLevel.LogLevel;
};

export const workerObservabilityLayer = Layer.unwrap(
  Effect.gen(function* () {
    const scope = yield* Effect.scope;
    const fallbackTracer = yield* Effect.tracer;
    const state = yield* SynchronizedRef.make(Option.none<Installed>());
    const build = (config: ObservabilityConfig) =>
      Effect.acquireUseRelease(
        Scope.fork(scope),
        (attempt) =>
          Effect.suspend(() => Layer.buildWithScope(exporters(config), attempt)).pipe(
            Effect.map((context) =>
              Option.some<Installed>({
                tracer:
                  config.traces === undefined
                    ? fallbackTracer
                    : Traced.sanitizingTracer(Context.get(context, Tracer.Tracer)),
                loggers: Context.get(context, Logger.CurrentLoggers),
                threshold:
                  config.console === undefined && config.logs === undefined ? "None" : "Debug",
              }),
            ),
          ),
        (attempt, exit) => (Exit.isFailure(exit) ? Scope.close(attempt, exit) : Effect.void),
      );
    const install = (config: ObservabilityConfig) =>
      SynchronizedRef.updateEffect(state, (current) =>
        Option.isSome(current) ? Effect.succeed(current) : build(config),
      );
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
