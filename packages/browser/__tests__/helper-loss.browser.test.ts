import { Duration, Effect, Stream } from "effect";
import { expect, it } from "vitest";
import { LocalClient, localClientLayer } from "../src/client.js";
import { beginSession, prepareContracts, reviewedSelection } from "./batch-page.js";

const signWithFailingHelpers = (failure: "close" | "error") =>
  Effect.gen(function* () {
    const client = yield* LocalClient;
    const session = yield* beginSession;
    yield* client.prewarm();
    const reviewed = yield* prepareContracts(20, session);
    expect(reviewed.signingWorkers).toBe(2);
    yield* client.confirmBatch(reviewed.batchId, yield* reviewedSelection(reviewed.items));
    yield* client.batchEvents(reviewed.batchId).pipe(Stream.runDrain);
    return yield* client.batchSnapshot(reviewed.batchId);
  }).pipe(
    Effect.timeoutOrElse({
      duration: Duration.seconds(20),
      orElse: () => Effect.die("The batch did not finish after its signing helpers failed."),
    }),
    Effect.scoped,
    Effect.provide(
      localClientLayer(
        () =>
          new Worker(new URL("./failing-helper-pool.worker.ts", import.meta.url), {
            type: "module",
            name: `${failure}:3`,
          }),
        { requestTimeout: Duration.seconds(60) },
      ),
    ),
  );

it("finishes a batch when signing helpers exit in the middle of it", async () => {
  const completed = await Effect.runPromise(signWithFailingHelpers("close"));
  expect(completed.state).toBe("completed");
  expect(completed.progress.signed).toBe(20);
}, 45_000);

it("keeps the runtime worker serving when a signing helper reports an uncaught error", async () => {
  const completed = await Effect.runPromise(signWithFailingHelpers("error"));
  expect(completed.state).toBe("completed");
  expect(completed.progress.signed).toBe(20);
}, 45_000);
