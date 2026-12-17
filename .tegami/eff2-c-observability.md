---
packages:
  "@signature-kit/engine":
    replay:
      - exit-prerelease(npm:@signature-kit/engine)
---

## Operation accounting survives interruption

Each observed operation now records exactly one `signatureKit.operations` count and one `signatureKit.operation.duration` sample, whether it succeeds, fails, dies, interrupts itself or is interrupted by another fiber. External interruption used to skip the count. The duration uses the monotonic clock, and the operation returns its original exit unchanged. Only this accounting runs uninterruptibly. The optional event publish keeps the caller's interruptibility, so interrupting an operation does not wait for a slow events subscriber. If an event-details callback throws, the event is dropped and a fixed Debug message with the operation name is logged. The thrown value is never logged, and the operation result stays the same, also when the event publisher interrupts itself. Metrics, spans, logs and events each extract the error code themselves, and every extraction validates the value it read; a code that cannot be read counts as `unexpected`.

## `SignatureKitEvents` has a disabled default

`SignatureKitEvents` is now a `Context.Reference` whose default is the disabled events service. `yield* SignatureKitEvents` works without `eventsLayer` and adds no requirement.

- **Breaking:** `currentEvents` is removed from `@signature-kit/engine/events` and `@signature-kit/engine/rpc`. Read the service with `yield* SignatureKitEvents`.

- `eventsLayer(config)` is typed `Layer<never>` (it was `Layer<SignatureKitEvents>`). It still replaces the default when provided.
- `Effect.serviceOption(SignatureKitEvents)` now returns `Some(disabledEvents)` instead of `None` when no events layer is installed. To detect an explicit install, use `Context.getOrUndefined(context, SignatureKitEvents)`, which ignores the default.
