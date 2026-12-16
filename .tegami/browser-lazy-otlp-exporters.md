---
packages:
  "@signature-kit/browser":
    replay:
      - exit-prerelease(npm:@signature-kit/browser)
---

## Smaller signing worker: OTLP exporters load on demand

The worker now loads its OTLP exporter stack (`effect/observability` exporters and the `effect/http` fetch client) as a separate chunk, only when the `observability` configuration names a `traces`, `metrics` or `logs` endpoint. Workers without exporter endpoints, including console-only configurations, never download or parse it, which takes about 32 KB off the minified signing worker entry.

Telemetry never blocks the worker: the console logger installs immediately, and the worker waits at most one second for the exporter chunk before answering `Hello`. If the chunk cannot be loaded or the exporters fail to start, signing keeps working without exporters and the worker logs a Debug line with only a code (`exporterUnavailable`, `exporterBuildFailed` or `exporterTimeout`), never endpoint URLs or headers; a later configuration can retry. If the chunk is still downloading at the deadline, exporters start when it arrives.

The split needs ES module workers: use the `@signature-kit/browser/vite` plugin (or set `worker.format: "es"` yourself) and serve the generated `assets/observability-otlp-*.js` chunk next to the worker. With an `iife` worker format, Vite inlines the exporters back into the worker entry. The `ObservabilityConfig` contract, exporter behavior, console output and the silent default are unchanged.
