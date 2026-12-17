import { it } from "@effect/vitest";
import { Cause, Effect, Exit, Layer, Option, Schema } from "effect";
import { expect } from "vitest";
import { eventsLayer } from "@signature-kit/engine/events";
import type { LocalError, RevisionRef } from "@signature-kit/engine/rpc";
import { LocalClient, localClientLayer } from "@signature-kit/browser/client";

const unavailable = () => {
  throw new Error("no worker in a decode test");
};

const compose = (input: unknown, events: boolean) =>
  Effect.gen(function* () {
    const client = yield* LocalClient;
    const untyped: {
      composeDocument(value: unknown): Effect.Effect<RevisionRef, LocalError>;
    } = client;
    return yield* Effect.exit(untyped.composeDocument(input));
  }).pipe(
    Effect.provide(
      events
        ? localClientLayer(unavailable).pipe(
            Layer.provide(eventsLayer({ sampleRate: 1, errorSampleRate: 1 })),
          )
        : localClientLayer(unavailable),
    ),
  );

const failure = (exit: Exit.Exit<unknown, unknown>) =>
  Exit.isFailure(exit)
    ? {
        error: Option.getOrUndefined(Exit.findErrorOption(exit)),
        defect: exit.cause.reasons.some(Cause.isDieReason),
      }
    : { error: undefined, defect: false };

it.effect.prop(
  "rejects malformed compose input with the same typed error with and without events",
  [
    Schema.Union([
      Schema.Null,
      Schema.Undefined,
      Schema.Boolean,
      Schema.Finite,
      Schema.String,
      Schema.Array(Schema.Unknown),
    ]),
  ],
  ([input]) =>
    Effect.gen(function* () {
      const plain = failure(yield* compose(input, false));
      const observed = failure(yield* compose(input, true));
      expect(observed.defect).toBe(false);
      expect(plain.defect).toBe(false);
      expect(observed.error).toMatchObject({
        _tag: "LocalError",
        code: "pdfComposeFailed",
        composeCode: "invalidDocument",
      });
      expect(observed.error).toEqual(plain.error);
    }),
  { arbitrary: { runs: 40 } },
);
