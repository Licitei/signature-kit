---
packages:
  "@signature-kit/engine":
    replay:
      - exit-prerelease(npm:@signature-kit/engine)
---

## Operation accounting survives interruption

Each observed operation now records exactly one `signatureKit.operations` count and one `signatureKit.operation.duration` sample, whether it succeeds, fails, dies, interrupts itself or is interrupted by another fiber. External interruption used to skip the count. The duration uses the monotonic clock, and the operation returns its original exit unchanged. If an event-details callback throws, the event is dropped and logged at Debug level. The operation result stays the same.

`SignatureKitEvents` is now a `Context.Reference` whose default is the disabled events service. `yield* SignatureKitEvents` works without `eventsLayer` and adds no requirement. `eventsLayer(config)` still replaces it, and `currentEvents` reads the same value.

`createFontFamily` memoizes its load with `Effect.cachedWithTTL`. Successful loads stay cached, and failed or interrupted loads are retried on the next call.
