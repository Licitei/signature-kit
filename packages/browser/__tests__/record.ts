import { Effect, Exit, Layer, Scope, Stream } from "effect";
import {
  eventsLayer,
  SignatureKitEvents,
  type SignatureKitEvent,
  type TelemetryConfig,
} from "@signature-kit/engine/events";
import { Lifecycle, lifecycleLayer, type LifecycleEvent } from "@signature-kit/browser/client";

export const recordStream = Effect.fnUntraced(function* <A, R>(
  subscribe: Effect.Effect<Stream.Stream<A>, never, Scope.Scope | R>,
  push: (item: A) => void,
) {
  const scope = yield* Scope.make();
  const stream = yield* Scope.provide(subscribe, scope);
  yield* Stream.runForEach(stream, (item) => Effect.sync(() => push(item))).pipe(
    Effect.ensuring(Scope.close(scope, Exit.void)),
    Effect.forkDetach,
  );
});

export const observed = <A, E, R>(
  layer: Layer.Layer<A, E, R>,
  options: {
    readonly events?: SignatureKitEvent[];
    readonly config?: TelemetryConfig;
    readonly lifecycle?: (event: LifecycleEvent) => void;
  },
) =>
  layer.pipe(
    Layer.provide(
      Layer.effectDiscard(
        Effect.gen(function* () {
          const { events, lifecycle } = options;
          if (events !== undefined)
            yield* recordStream(
              SignatureKitEvents.use(({ subscribe }) => subscribe),
              (event) => events.push(event),
            );
          if (lifecycle !== undefined)
            yield* recordStream(
              Lifecycle.use(({ subscribe }) => subscribe),
              lifecycle,
            );
        }),
      ),
    ),
    Layer.provideMerge(Layer.merge(eventsLayer(options.config), lifecycleLayer)),
  );
