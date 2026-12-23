import { Context, Effect, Layer, MutableRef, Option, Schema, Scope } from "effect";
import * as RpcClient from "effect/rpc/RpcClient";
import { PdfPageBitmap } from "@signature-kit/engine/rpc";

const isPageBitmap = Schema.is(PdfPageBitmap);

export class BitmapDelivery extends Context.Service<
  BitmapDelivery,
  { readonly offer: (bitmap: ImageBitmap) => void }
>()("@signature-kit/browser/BitmapDelivery") {}

export const bitmapDelivery = Effect.fnUntraced(function* (rollback: Scope.Scope) {
  const state = MutableRef.make<{ readonly closed: boolean; readonly bitmap?: ImageBitmap }>({
    closed: false,
  });
  yield* Scope.addFinalizer(
    rollback,
    Effect.sync(() => MutableRef.getAndSet(state, { closed: true }).bitmap?.close()),
  );
  return BitmapDelivery.of({
    offer: (bitmap) => {
      if (MutableRef.get(state).closed) bitmap.close();
      else MutableRef.set(state, { closed: false, bitmap });
    },
  });
});

export const bitmapProtocolLayer = Layer.effect(
  RpcClient.Protocol,
  Effect.map(RpcClient.Protocol, (protocol) => {
    const deliveries = new Map<string | number, BitmapDelivery["Service"]>();
    return RpcClient.Protocol.of({
      ...protocol,
      send: (clientId, request, transferables) =>
        Effect.flatMap(Effect.serviceOption(BitmapDelivery), (delivery) => {
          if (request._tag === "Request" && Option.isSome(delivery))
            deliveries.set(request.id, delivery.value);
          return protocol.send(clientId, request, transferables);
        }),
      run: (clientId, receive) =>
        protocol.run(clientId, (message) => {
          if (message._tag === "Exit") {
            const delivery = deliveries.get(message.requestId);
            deliveries.delete(message.requestId);
            if (
              delivery !== undefined &&
              message.exit._tag === "Success" &&
              isPageBitmap(message.exit.value)
            )
              delivery.offer(message.exit.value.bitmap);
          }
          return receive(message);
        }),
    });
  }),
);
