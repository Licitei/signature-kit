import { Effect, Schema } from "effect";
import { expect, it } from "vitest";
import { commands } from "vitest/browser";
import pfxUrl from "../../../tooling/testing/fixtures/cosign/ecpf.p12?url&inline";
import rootUrl from "../../../tooling/testing/fixtures/cosign/root.der?url&inline";

const ResponseSchema = Schema.Union([
  Schema.Struct({
    ok: Schema.Literal(true),
    trials: Schema.Finite,
    json: Schema.String,
  }),
  Schema.Struct({
    ok: Schema.Literal(false),
    error: Schema.String,
  }),
]);

it("interleaves full and checkpointed hashing, preparation, and comparison", async () => {
  const pfx = new Uint8Array(await (await fetch(pfxUrl)).arrayBuffer());
  const root = new Uint8Array(await (await fetch(rootUrl)).arrayBuffer());
  const response = await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const worker = yield* Effect.acquireRelease(
          Effect.sync(
            () =>
              new Worker(new URL("./revision-hash.worker.ts", import.meta.url), {
                type: "module",
              }),
          ),
          (instance) => Effect.sync(() => instance.terminate()),
        );
        const data = yield* Effect.callback<unknown>((resume) => {
          worker.onmessage = (event) => resume(Effect.succeed(event.data));
          worker.onerror = (event) => resume(Effect.die(event.message));
          worker.postMessage({ pfx, root }, [pfx.buffer, root.buffer]);
        });
        return yield* Schema.decodeUnknownEffect(ResponseSchema)(data);
      }),
    ),
  );
  if (!response.ok) throw new Error(response.error);
  expect(response.trials).toBe(12);
  await commands.writeBenchmark("revision-hash", response.json);
}, 120_000);
