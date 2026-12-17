import { expect, it } from "@effect/vitest";
import { Effect, Exit } from "effect";
import type { Layer } from "effect";
import { Headers } from "effect/http";
import { ServerClient } from "effect/rpc/Rpc";
import { RequestId } from "effect/rpc/RpcMessage";
import { createPages } from "../../../tooling/testing/fixtures/local/pdf.js";
import { interruptAtYield } from "../../../tooling/testing/interrupt-at-yield.js";
import { Documents, PdfEngine } from "../dist/engine.js";
import { LocalServerRpcs } from "../dist/rpc.js";
import type { Handle, LocalError, RevisionRef } from "../dist/rpc.js";
import { pointsWhere, sweepPoints } from "./fixtures/interruption.js";
import type { Outcome } from "./fixtures/interruption.js";
import { nodeHandlers } from "./node-rpc-server.ts";

const layer = nodeHandlers();
const pages = 4;
const plan = { kind: "everyPages", pages: 1 } as const;
type Services = Layer.Success<typeof layer>;
type Settled = Outcome & { readonly released: number };

const operations: Record<
  string,
  (source: RevisionRef) => Effect.Effect<unknown, LocalError, Services>
> = {
  "PdfEngine.split": (source) => PdfEngine.use((pdf) => pdf.split(source, plan)),
  "the PdfSplit handler": (revision) =>
    Effect.flatMap(LocalServerRpcs.accessHandler("PdfSplit"), (split) =>
      split(
        { revision, plan },
        {
          client: new ServerClient(0),
          requestId: RequestId(1),
          remoteParentSpan: undefined,
          headers: Headers.empty,
        },
      ),
    ),
};

it.live.each(Object.keys(operations))(
  "releases every output of %s when a release hook dies during the rollback",
  (name) =>
    Effect.gen(function* () {
      const operation = operations[name];
      if (operation === undefined) return yield* Effect.die("Expected a listed operation.");
      const outcomes = yield* sweepPoints<Settled, LocalError, never>((collect) =>
        Effect.gen(function* () {
          const documents = yield* Documents;
          const source = yield* documents.open(createPages(pages));
          const seen = { hooked: 0, released: new Set<Handle>() };
          yield* documents.onRelease(() =>
            Effect.suspend(() => {
              seen.hooked += 1;
              return seen.hooked === 2 ? Effect.die("release hook failed") : Effect.void;
            }),
          );
          yield* documents.onRelease((handle) => Effect.sync(() => seen.released.add(handle)));
          return yield* collect((point) =>
            Effect.gen(function* () {
              seen.hooked = 0;
              seen.released.clear();
              const { exit } = yield* interruptAtYield(operation(source), point);
              const released = seen.released.size;
              return {
                deadlocked: false,
                interrupted: Exit.isFailure(exit),
                leaked: Exit.isFailure(exit) && released !== 0 && released !== pages,
                released,
              };
            }),
          );
        }).pipe(Effect.scoped, Effect.provide(layer, { local: true }), Effect.orDie),
      );
      expect(pointsWhere(outcomes, ({ leaked }) => leaked)).toEqual([]);
      expect(outcomes.some(({ released }) => released === pages)).toBe(true);
    }),
  60_000,
);
