---
packages:
  "@signature-kit/engine":
    replay:
      - exit-prerelease(npm:@signature-kit/engine)
  "@signature-kit/browser":
    replay:
      - exit-prerelease(npm:@signature-kit/browser)
---

## Product events and lifecycle as Streams; OpenTelemetry instrumentation replaces the PostHog sink

**Breaking:** listener callbacks are replaced by Effect Streams, and the PostHog sink is removed. SignatureKit is now instrumentation only: spans, metrics and logs go to whatever tracer, metrics exporter and logger the application provides. The zero-PII event schema is unchanged.

- `@signature-kit/engine/events`: `SignatureKitEvents` stays optional: services read it with `yield* SignatureKitEvents`, which falls back to a disabled service. `eventsLayer(config)` owns a sliding `PubSub` and exposes `events: Stream<SignatureKitEvent>` and a scoped `subscribe` Effect. Sampling, dedupe and per-minute limits keep their state in a `Ref` and use `Clock`. `TelemetryConfig` no longer has `onEvent`. Invalid configuration fails the layer build instead of being clamped or dropped. The optional `bufferSize` sets how many events a slow subscriber keeps. `createEventEmitter` and `EventListener` are removed.
- Services capture the events service when their layer is built: the browser `localClientLayer`, `Parsers` and A1 sessions. `observe` takes an `Operation` literal first and no browser version. The RPC subpath exports `makeObserver` and `SignatureKitEvents` in place of `observe` and `observeParser`.
- Each public operation runs in a `signatureKit.<operation>` span and records the `signatureKit.operations` counter and the `signatureKit.operation.duration` timer. Metric attributes are `operation`, `status` and `code` only. Operations log at Debug, and the library never logs above Debug. Failed SignatureKit spans, including RPC client spans and all worker spans, end with a sanitized cause (error tag and code, no message or stack). Callers still receive the original typed error. The library installs no tracer, metrics exporter or logger in the application runtime, so nothing is exported or printed unless the application provides them.
- `@signature-kit/browser`: `onLifecycle` is replaced by the optional `Lifecycle` service and `lifecycleLayer`, with a `changes` Stream and a scoped `subscribe` Effect. A new subscriber first receives the 16 most recent lifecycle events. On `SignatureKit`, `lifecycle` exposes `changes` and `telemetry` exposes `events` (product events only), and `lifecycle.subscribe` / `telemetry.subscribe` now return a scoped `Stream` instead of registering a listener. `SignatureKitSettings` no longer accepts `onLifecycle` or `telemetry.onEvent`.
- `createAnonymousPostHogSink` is removed with no replacement in the library. Export through OTLP instead: provide `OtlpTracer.layer` / `OtlpMetrics.layer` with `OtlpSerialization.layerJson`, an `HttpClient` and `Logger.layer([])` under the exporters at your edge, and point them at your own relay or any OTLP-compatible collector.
- RPC tracing is enabled: page calls create `signatureKit.rpc.<Method>` spans, and the worker continues the trace in `signatureKit.worker.<Method>` spans.
- **Protocol 22.** `Hello` takes an optional `init: WorkerInit` (`@signature-kit/engine/rpc`) that carries the registered `fonts` and the worker's `observability` (`ObservabilityConfig`: `traces`, `metrics`, `logs` URLs, plain `headers`, `resource`, `exportIntervalMs`, `console: { level, format }`). The client sends it on the `Hello` that opens each worker session, and the worker installs it before answering. Registered fonts no longer travel as the RPC worker protocol's initial message. Clients and workers on different protocol versions fail with a typed `protocolMismatch`. The worker builds OTLP exporters over `fetch` with `credentials: "omit"`, `referrerPolicy: "no-referrer"` and `redirect: "error"`, plus a console logger, in its own isolated runtime. Without the option, the worker exports and prints nothing. Upgrade the browser client and worker together.
