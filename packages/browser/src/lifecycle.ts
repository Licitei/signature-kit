import type { Scope, Take } from "effect";
import { Context, Effect, Exit, Layer, PubSub, Schema, Stream } from "effect";

export const LifecycleEventSchema = Schema.Struct({
  worker: Schema.Literals(["tools", "signer"]),
  type: Schema.Literals([
    "worker.starting",
    "worker.ready",
    "worker.crashed",
    "worker.respawned",
    "worker.disposed",
  ]),
});
export type LifecycleEvent = typeof LifecycleEventSchema.Type;

export type LifecycleService = {
  readonly changes: Stream.Stream<LifecycleEvent>;
  readonly subscribe: Effect.Effect<Stream.Stream<LifecycleEvent>, never, Scope.Scope>;
};

export class Lifecycle extends Context.Service<Lifecycle, LifecycleService>()(
  "@signature-kit/browser/Lifecycle",
) {}

export const LifecyclePublisher = Context.Reference<{
  readonly publishUnsafe: (event: LifecycleEvent) => void;
}>("@signature-kit/browser/LifecyclePublisher", {
  defaultValue: () => ({ publishUnsafe: () => undefined }),
});

export const lifecycleLayer: Layer.Layer<Lifecycle> = Layer.effectContext(
  Effect.gen(function* () {
    const pubsub = yield* PubSub.sliding<Take.Take<LifecycleEvent>>({ capacity: 64, replay: 16 });
    yield* Effect.addFinalizer(() => PubSub.end(pubsub, Exit.void));
    return Context.make(
      Lifecycle,
      Lifecycle.of({
        changes: Stream.fromPubSubTake(pubsub),
        subscribe: Effect.map(PubSub.subscribe(pubsub), (subscription) =>
          Stream.flattenTake(Stream.fromSubscription(subscription)),
        ),
      }),
    ).pipe(
      Context.add(LifecyclePublisher, {
        publishUnsafe: (event) => {
          PubSub.publishUnsafe(pubsub, [event]);
        },
      }),
    );
  }),
);
