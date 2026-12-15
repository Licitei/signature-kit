import { Traced, type ObservabilityConfig } from "@signature-kit/engine/rpc";
import {
  Context,
  Duration,
  Effect,
  Layer,
  Logger,
  LogLevel,
  Ref,
  References,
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

export const workerObservabilityLayer = Layer.effectContext(
  Effect.gen(function* () {
    const scope = yield* Effect.scope;
    const tracer = yield* Ref.make(yield* Effect.tracer);
    const loggers = yield* Ref.make<ReadonlySet<Logger.Logger<unknown, unknown>>>(new Set());
    const threshold = yield* Ref.make<LogLevel.LogLevel>("None");
    const installed = yield* Ref.make(false);
    const install = (config: ObservabilityConfig) =>
      Effect.gen(function* () {
        if (yield* Ref.getAndSet(installed, true)) return;
        const context = yield* Layer.buildWithScope(exporters(config), scope);
        if (config.traces !== undefined)
          yield* Ref.set(tracer, Traced.sanitizingTracer(Context.get(context, Tracer.Tracer)));
        yield* Ref.set(loggers, Context.get(context, Logger.CurrentLoggers));
        if (config.console !== undefined || config.logs !== undefined)
          yield* Ref.set(threshold, "Debug");
      });
    const delegatingTracer = Tracer.make({
      span: (options) => Ref.getUnsafe(tracer).span(options),
    });
    const delegatingLogger = Logger.make((options) => {
      if (LogLevel.isLessThan(options.logLevel, Ref.getUnsafe(threshold))) return;
      for (const logger of Ref.getUnsafe(loggers)) logger.log(options);
    });
    return Context.make(WorkerObservability, WorkerObservability.of({ install })).pipe(
      Context.add(Tracer.Tracer, delegatingTracer),
      Context.add(Logger.CurrentLoggers, new Set([delegatingLogger])),
      Context.add(References.MinimumLogLevel, "Debug"),
      Context.add(References.TracerEnabled, true),
    );
  }),
);
