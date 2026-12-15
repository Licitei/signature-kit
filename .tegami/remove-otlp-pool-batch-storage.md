---
packages:
  "@signature-kit/engine":
    replay:
      - exit-prerelease(npm:@signature-kit/engine)
  "@signature-kit/browser":
    replay:
      - exit-prerelease(npm:@signature-kit/browser)
---

## In-memory batches on one worker, no span telemetry, `effect` as a peer

- `effect` is a peer dependency of both packages (`>=4.2.1 <5.0.0`). Install it next to them: `npm install @signature-kit/browser @signature-kit/engine effect`.
- Batches run in the runtime worker and live in its memory. `prepareBatch`, `confirmBatch`, `retryBatch`, `cancelBatch`, `batchEvents` and `releaseBatch` work as before; reloading the page or closing the worker discards the batch. `resumeId`, `deleteBatch`, the `persistence` capability, the `resumeBatches` worker option and the `batchResumeUnavailable`, `batchLocked`, `batchStorageFailed`, `batchStorageQuota`, `batchStorageCorrupt` and `batchResumeMismatch` codes are removed, and batch snapshots no longer carry `signingWorkers`.
- The signing helper pool is removed: the `signingWorkers`, `createSigningHelper` and `signingHelperTimeout` worker options and the `@signature-kit/browser/signing-helper`, `@signature-kit/browser/signing-helper-server`, `@signature-kit/engine/signing-helper` and `@signature-kit/engine/signature-compute` entry points.
- Worker span telemetry and OTLP export are removed: `@signature-kit/engine/telemetry`, `@signature-kit/browser/telemetry-otlp`, `@signature-kit/browser/worker-telemetry`, the `tracing` and `telemetry` worker options, `LocalTelemetry`, `collectTelemetry()` and the optional OpenTelemetry peers. Product events from `@signature-kit/engine/events` (`onEvent`, `telemetry` sampling options) are unchanged.
- Upgrade the browser client and worker together for RPC protocol 20.
