import type { Scope, Take } from "effect";
import { Context, Effect, Exit, Layer, Option, PubSub, Schema, Stream } from "effect";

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
  readonly publishUnsafe: (event: LifecycleEvent) => void;
  readonly changes: Stream.Stream<LifecycleEvent>;
  readonly subscribe: Effect.Effect<Stream.Stream<LifecycleEvent>, never, Scope.Scope>;
};

const disabledLifecycle: LifecycleService = {
  publishUnsafe: () => undefined,
  changes: Stream.empty,
  subscribe: Effect.succeed(Stream.empty),
};

export class Lifecycle extends Context.Service<Lifecycle, LifecycleService>()(
  "@signature-kit/browser/Lifecycle",
) {}

export const currentLifecycle: Effect.Effect<LifecycleService> = Effect.map(
  Effect.serviceOption(Lifecycle),
  Option.getOrElse(() => disabledLifecycle),
);

export const lifecycleLayer = Layer.effect(
  Lifecycle,
  Effect.gen(function* () {
    const pubsub = yield* PubSub.sliding<Take.Take<LifecycleEvent>>({ capacity: 64, replay: 16 });
    yield* Effect.addFinalizer(() => PubSub.end(pubsub, Exit.void));
    return Lifecycle.of({
      publishUnsafe: (event) => {
        PubSub.publishUnsafe(pubsub, [event]);
      },
      changes: Stream.fromPubSubTake(pubsub),
      subscribe: Effect.map(PubSub.subscribe(pubsub), (subscription) =>
        Stream.flattenTake(Stream.fromSubscription(subscription)),
      ),
    });
  }),
);
