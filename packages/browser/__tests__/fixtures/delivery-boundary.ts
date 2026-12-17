import { LocalClient } from "@signature-kit/browser/client";
import { Effect } from "effect";

const openOwned = (pdf: Uint8Array) =>
  Effect.gen(function* () {
    const client = yield* LocalClient;
    return yield* Effect.acquireRelease(
      client.openDocument(pdf),
      ({ handle }) => client.releaseDocument(handle).pipe(Effect.ignore),
      { interruptible: true },
    );
  });

export const openAll = (contract: Uint8Array, annex: Uint8Array, receipt: Uint8Array) =>
  Effect.all([openOwned(contract), openOwned(annex), openOwned(receipt)], { concurrency: 2 });

export const openFirst = (primary: Uint8Array, mirror: Uint8Array) =>
  Effect.race(openOwned(primary), openOwned(mirror));

export const openInTime = (pdf: Uint8Array) => openOwned(pdf).pipe(Effect.timeout("10 seconds"));
