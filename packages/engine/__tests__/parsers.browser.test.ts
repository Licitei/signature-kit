import { Parsers, parsersBrowserLayer } from "@signature-kit/engine/wasm/parsers";
import { Effect } from "effect";
import { expect, it } from "vitest";

it("loads the bundled parser in a browser and reads a zipped CSV", async () => {
  const rows = await Effect.runPromise(
    Effect.gen(function* () {
      const parsers = yield* Parsers;
      const csv = new TextEncoder().encode("name,amount\nAlice,42");
      const bundle = yield* parsers.zipCreate([{ name: "items.csv", parts: [csv] }]);
      const entries = yield* parsers.zipExtract(bundle);
      return yield* Effect.forEach(entries, ({ bytes }) =>
        parsers.parseCsv(bytes).pipe(Effect.map((document) => document.rows)),
      );
    }).pipe(Effect.provide(parsersBrowserLayer)),
  );
  expect(rows).toEqual([[["Alice", "42"]]]);
});
