---
packages:
  "@signature-kit/browser":
    type: patch
---

## Smaller signing worker: OTLP exporters load on demand

The worker now loads its OTLP exporter stack (`effect/observability` exporters and the `effect/http` fetch client) as a separate chunk, only when the `observability` configuration names a `traces`, `metrics` or `logs` endpoint. Workers without exporter endpoints, including console-only configurations, no longer download or parse it, which takes about 32 KB off the minified signing worker entry. The `ObservabilityConfig` contract, exporter behavior, console output and the silent default are unchanged; bundlers must keep the worker's code splitting (Vite does by default).
