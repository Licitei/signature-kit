import { readFile } from "node:fs/promises";
import { Effect, Layer, Logger, Redacted, References } from "effect";
import { readA1Certificate } from "../../dist/a1-raw.js";
import { nodePdfSigningLayer } from "../../dist/wasm/node.js";

const pfx = new Uint8Array(
  await readFile(
    new URL("../../../../tooling/testing/fixtures/validation/signer.p12", import.meta.url),
  ),
);
const logging = {
  default: Layer.empty,
  warning: Layer.mergeAll(
    Logger.layer([Logger.consoleJson]),
    Layer.succeed(References.MinimumLogLevel, "Warn"),
  ),
  debug: Layer.mergeAll(
    Logger.layer([Logger.consoleJson]),
    Layer.succeed(References.MinimumLogLevel, "Debug"),
  ),
}[process.argv[2]];

await Effect.runPromise(
  readA1Certificate({ pfx, password: Redacted.make("changeit") }).pipe(
    Effect.provide(nodePdfSigningLayer()),
    Effect.provide(logging),
  ),
);
