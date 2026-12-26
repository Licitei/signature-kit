import { Context, Effect, Layer, Option, Schema, Scope } from "effect";
import * as RpcClient from "effect/rpc/RpcClient";
import { PdfPageBitmap } from "@signature-kit/engine/rpc";

const isPageBitmap = Schema.is(PdfPageBitmap);

export class BitmapOwner extends Context.Service<BitmapOwner, Scope.Scope>()(
  "@signature-kit/browser/BitmapOwner",
) {}

export const bitmapProtocolLayer = (owners: Map<string | number, Scope.Scope>) =>
  Layer.effect(
    RpcClient.Protocol,
    Effect.map(RpcClient.Protocol, (protocol) =>
      RpcClient.Protocol.of({
        ...protocol,
        send: (clientId, request, transferables) =>
          Effect.flatMap(Effect.serviceOption(BitmapOwner), (owner) => {
            const sending = protocol.send(clientId, request, transferables);
            if (request._tag !== "Request" || Option.isNone(owner)) return sending;
            owners.set(request.id, owner.value);
            return Effect.onError(sending, () => Effect.sync(() => owners.delete(request.id)));
          }),
        run: (clientId, receive) =>
          protocol.run(clientId, (message) => {
            if (message._tag !== "Exit") return receive(message);
            const owner = owners.get(message.requestId);
            owners.delete(message.requestId);
            if (message.exit._tag !== "Success" || !isPageBitmap(message.exit.value))
              return receive(message);
            const { bitmap } = message.exit.value;
            const close = Effect.sync(() => bitmap.close());
            return Effect.andThen(
              owner === undefined ? close : Scope.addFinalizer(owner, close),
              receive(message),
            );
          }),
      }),
    ),
  );
