import type { ObservabilityConfig } from "@signature-kit/engine/rpc";
import { Duration, Layer, Logger } from "effect";
import { FetchHttpClient } from "effect/http";
import {
  OtlpExporter,
  OtlpLogger,
  OtlpMetrics,
  OtlpSerialization,
  OtlpTracer,
} from "effect/observability";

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

export const otlpExporters = (
  config: ObservabilityConfig,
  consoleLoggers: ReadonlyArray<Logger.Logger<unknown, unknown>>,
) => {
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
      ...consoleLoggers,
      ...(config.logs === undefined ? [] : [OtlpLogger.make({ ...options, url: config.logs })]),
    ]),
  ).pipe(Layer.provide(exporterTransport));
};
