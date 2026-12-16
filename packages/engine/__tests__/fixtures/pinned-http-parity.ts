import { Effect, Layer, Schema } from "effect";
import { HttpClient, HttpClientRequest } from "effect/http";
import { nodeNetworkPolicyLayer, nodePinnedHttpClientLayer } from "../../dist/wasm/node.js";

const pinned = (allowPrivateHosts: boolean) =>
  nodePinnedHttpClientLayer.pipe(Layer.provide(nodeNetworkPolicyLayer({ allowPrivateHosts })));

const outcome = <A, E>(effect: Effect.Effect<A, E, HttpClient.HttpClient>) =>
  effect.pipe(
    Effect.map((value) => ({ ok: value })),
    Effect.catch((error) =>
      Effect.succeed({
        error: Schema.is(
          Schema.Struct({
            reason: Schema.Struct({
              _tag: Schema.String,
              cause: Schema.optional(Schema.Struct({ code: Schema.String })),
            }),
          }),
        )(error)
          ? `${error.reason._tag}:${error.reason.cause?.code ?? ""}`
          : "other",
      }),
    ),
  );

const program = Effect.gen(function* () {
  const port = yield* Schema.decodeUnknownEffect(Schema.FiniteFromString)(process.argv[2]);
  const blocked = yield* Effect.forEach(["127.0.0.1", "localhost", "[::ffff:7f00:1]"], (host) =>
    outcome(
      Effect.flatMap(HttpClient.HttpClient, (client) =>
        client.get(`http://${host}:${port}/blocked`),
      ).pipe(Effect.as("sent")),
    ),
  ).pipe(Effect.provide(pinned(false)));
  const open = yield* Effect.gen(function* () {
    const client = HttpClient.withScope(yield* HttpClient.HttpClient);
    const echo = yield* client
      .execute(
        HttpClientRequest.post(`http://localhost:${port}/echo`).pipe(
          HttpClientRequest.bodyUint8Array(
            new Uint8Array([0x30, 0x00]),
            "application/ocsp-request",
          ),
        ),
      )
      .pipe(
        Effect.flatMap((response) =>
          Effect.map(response.arrayBuffer, (body) => [response.status, [...new Uint8Array(body)]]),
        ),
        Effect.scoped,
      );
    const redirect = yield* client.get(`http://localhost:${port}/redirect`).pipe(
      Effect.map((response) => response.status),
      Effect.scoped,
    );
    const stall = yield* client.get(`http://localhost:${port}/stall`).pipe(
      Effect.flatMap((response) => response.arrayBuffer),
      Effect.as("body"),
      Effect.scoped,
      Effect.timeoutOrElse({ duration: "200 millis", orElse: () => Effect.succeed("timeout") }),
    );
    return { echo, redirect, stall };
  }).pipe(Effect.provide(pinned(true)));
  return { blocked, ...open };
});

process.stdout.write(JSON.stringify(await Effect.runPromise(program)));
