import { Traced, type ObservabilityConfig } from "@signature-kit/engine/rpc";
import {
  Context,
  Duration,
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
import { FetchHttpClient } from "effect/http";
import {
  OtlpExporter,
  OtlpLogger,
  OtlpMetrics,
  OtlpSerialization,
  OtlpTracer,
} from "effect/observability";

export class WorkerObservability extends Context.Service<
  WorkerObservability,
  { readonly install: (config: ObservabilityConfig) => Effect.Effect<void> }
>()("@signature-kit/browser/WorkerObservability") {}

const exporterTransport = Layer.mergeAll(
  OtlpSerialization.layerJson,
  OtlpExporter.layerFlusher,
  FetchHttpClient.layer,
  Layer.succeed(FetchHttpClient.RequestInit, {
    credentials: "omit",
    referrerPolicy: "no-referrer",
    redirect: "error",
  }),
  Logger.layer([]),
);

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
  const options = {
    resource: {
      serviceName: config.resource?.serviceName ?? "signature-kit",
      serviceVersion: config.resource?.serviceVersion,
      attributes: { ...config.resource?.attributes, "signatureKit.runtime": "worker" },
    },
    headers: config.headers,
    exportInterval:
      config.exportIntervalMs === undefined ? undefined : Duration.millis(config.exportIntervalMs),
  };
  return Layer.mergeAll(
    config.traces === undefined
      ? Layer.empty
      : OtlpTracer.layer({ ...options, url: config.traces }),
    config.metrics === undefined
      ? Layer.empty
      : OtlpMetrics.layer({ ...options, url: config.metrics }),
    Logger.layer([
      ...(config.console === undefined
        ? []
        : [
            atLeast(
              consoleLevels[config.console.level],
              config.console.format === "json" ? Logger.consoleJson : Logger.consolePrettyBrowser(),
            ),
          ]),
      ...(config.logs === undefined ? [] : [OtlpLogger.make({ ...options, url: config.logs })]),
    ]),
  ).pipe(Layer.provide(exporterTransport));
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
