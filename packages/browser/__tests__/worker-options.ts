import { Effect, Schema } from "effect";
import { LocalWorkerOptionsSchema, localWorker } from "../src/worker-server.js";

export const LocalWorkerOptionsJson = Schema.fromJsonString(LocalWorkerOptionsSchema);

export const localWorkerFromJson = (json: string) =>
  Schema.decodeUnknownEffect(LocalWorkerOptionsJson, { onExcessProperty: "error" })(json).pipe(
    Effect.orDie,
    Effect.flatMap(localWorker),
  );
