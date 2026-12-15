import { LocalClient } from "../src/client.js";
import { Effect, Redacted } from "effect";
import type { A1SessionBinding, BatchItem, BatchSelection } from "@signature-kit/engine/rpc";
import { contractDocument } from "../../../tooling/testing/compose-documents.js";
import ecpf from "../../../tooling/testing/fixtures/local/ecpf.p12?inline";

export const beginSession = Effect.gen(function* () {
  const client = yield* LocalClient;
  const bytes = yield* Effect.promise(
    async () => new Uint8Array(await (await fetch(ecpf)).arrayBuffer()),
  );
  return yield* client.openA1({ pfx: Redacted.make(bytes), password: Redacted.make("changeit") });
});
export const prepareContracts = Effect.fn(function* (count: number, session: A1SessionBinding) {
  const client = yield* LocalClient;
  return yield* Effect.scoped(
    Effect.gen(function* () {
      const contracts = yield* Effect.forEach(
        Array.from({ length: count }, (_, index) => index),
        (index) =>
          Effect.acquireRelease(
            client.composeDocument({ document: contractDocument(2 + (index % 2)) }),
            (revision) => client.releaseDocument(revision.handle).pipe(Effect.ignore),
          ).pipe(Effect.map((revision) => ({ itemId: String(index + 1), revision }))),
      );
      const [first, ...rest] = contracts;
      if (first === undefined) return yield* Effect.die("Expected at least one contract.");
      return yield* client.prepareBatch({
        session,
        documents: [first, ...rest],
        template: {
          field: { kind: "existing", name: "assinatura-contratante" },
          appearance: { kind: "visible" },
          policy: "cades",
        },
      });
    }),
  );
});
export const reviewedSelection = (items: ReadonlyArray<BatchItem>) => {
  const [first, ...rest] = items.flatMap(({ itemId, preparation }) =>
    preparation === undefined ? [] : [{ itemId, preparationId: preparation.preparationId }],
  );
  return first === undefined
    ? Effect.die("Expected at least one reviewed item.")
    : Effect.succeed([first, ...rest] satisfies BatchSelection);
};
