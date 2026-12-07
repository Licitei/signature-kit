import * as BrowserWorker from "@effect/platform-browser/BrowserWorker";
import { Deferred, Effect, Schema } from "effect";
import { WorkerPlatform } from "effect/workers/Worker";

export const Extraction = Schema.TaggedStruct("Extracted", {
  elapsed: Schema.Finite,
  markdown: Schema.String,
});

export const ExtractionResponse = Schema.Union([Extraction, Schema.TaggedStruct("Failed", {})]);

export const extractFirstPage = (file: File) =>
  Effect.gen(function* () {
    const native = yield* Effect.acquireRelease(
      Effect.sync(
        () => new Worker(new URL("./pdf-core-worker.ts", import.meta.url), { type: "module" }),
      ),
      (worker) => Effect.sync(() => worker.terminate()),
    );
    const worker = yield* WorkerPlatform.use((platform) => platform.spawn<unknown, File>(0)).pipe(
      // [allow-provide: extraction spawns its own browser worker]
      Effect.provide(BrowserWorker.layer(() => native)),
    );
    const response = yield* Deferred.make<typeof ExtractionResponse.Type>();
    return yield* Effect.raceFirst(
      Deferred.await(response),
      worker.run(
        (message) =>
          Schema.decodeUnknownEffect(ExtractionResponse)(message).pipe(
            Effect.flatMap((decoded) => Deferred.succeed(response, decoded)),
          ),
        { onSpawn: worker.send(file).pipe(Effect.orDie) },
      ),
    );
  }).pipe(Effect.timeout("30 seconds"), Effect.scoped);
