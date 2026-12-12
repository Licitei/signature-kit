import * as BrowserWorker from "@effect/platform-browser/BrowserWorker";
import { Context, Effect, Fiber, Layer, Queue, Ref, Schema, Semaphore } from "effect";
import { WorkerPlatform } from "effect/workers/Worker";

export const ExtractionPages = Schema.Literals(["first", "all"]);
export type ExtractionPages = typeof ExtractionPages.Type;

export const ExtractionRequest = Schema.Union([
  Schema.TaggedStruct("Warm", { id: Schema.Int }),
  Schema.TaggedStruct("Extract", {
    id: Schema.Int,
    file: Schema.File,
    pages: ExtractionPages,
  }),
]);
export type ExtractionRequest = typeof ExtractionRequest.Type;

export const Extraction = Schema.TaggedStruct("Extracted", {
  elapsed: Schema.Finite,
  pages: Schema.Array(Schema.String),
});
export type Extraction = typeof Extraction.Type;

export const ExtractionResponse = Schema.Union([
  Schema.TaggedStruct("Ready", { id: Schema.Int }),
  Schema.TaggedStruct("Extracted", {
    id: Schema.Int,
    elapsed: Schema.Finite,
    pages: Schema.Array(Schema.String),
  }),
  Schema.TaggedStruct("Failed", { id: Schema.Int }),
]);
export type ExtractionResponse = typeof ExtractionResponse.Type;

export const ExtractionFailure = Schema.TaggedStruct("Failed", {});
export const ExtractionResult = Schema.Union([Extraction, ExtractionFailure]);
export type ExtractionResult = typeof ExtractionResult.Type;

export class PdfCoreExtractor extends Context.Service<
  PdfCoreExtractor,
  {
    readonly warm: Effect.Effect<boolean>;
    readonly extract: (file: File, pages: ExtractionPages) => Effect.Effect<ExtractionResult>;
  }
>()("docs/PdfCoreExtractor") {
  static readonly layer = Layer.effect(
    PdfCoreExtractor,
    Effect.gen(function* () {
      const native = yield* Effect.acquireRelease(
        Effect.sync(
          () => new Worker(new URL("./pdf-core-worker.ts", import.meta.url), { type: "module" }),
        ),
        (worker) => Effect.sync(() => worker.terminate()),
      );
      const worker = yield* WorkerPlatform.use((platform) =>
        platform.spawn<unknown, ExtractionRequest>(0),
      ).pipe(
        // [allow-provide: docs page spawns its own extraction worker]
        Effect.provide(BrowserWorker.layer(() => native)),
      );
      const responses = yield* Queue.unbounded<ExtractionResponse>();
      const running = yield* worker
        .run((message) =>
          Schema.decodeUnknownEffect(ExtractionResponse)(message).pipe(
            Effect.flatMap((response) => Queue.offer(responses, response)),
          ),
        )
        .pipe(Effect.forkScoped);
      const ids = yield* Ref.make(0);
      const lock = yield* Semaphore.make(1);
      const request = (make: (id: number) => ExtractionRequest) =>
        Effect.gen(function* () {
          const id = yield* Ref.updateAndGet(ids, (current) => current + 1);
          yield* worker.send(make(id));
          const take: Effect.Effect<ExtractionResponse> = Queue.take(responses).pipe(
            Effect.filterOrElse(
              (response) => response.id === id,
              () => take,
            ),
          );
          return yield* Effect.raceFirst(take, Fiber.join(running));
        }).pipe(lock.withPermits(1), Effect.timeout("2 minutes"));
      return {
        warm: request((id) => ({ _tag: "Warm", id })).pipe(
          Effect.as(true),
          Effect.orElseSucceed(() => false),
        ),
        extract: (file, pages) =>
          request((id) => ({ _tag: "Extract", id, file, pages })).pipe(
            Effect.map((response): ExtractionResult =>
              response._tag === "Extracted"
                ? { _tag: "Extracted", elapsed: response.elapsed, pages: response.pages }
                : { _tag: "Failed" },
            ),
            Effect.orElseSucceed((): ExtractionResult => ({ _tag: "Failed" })),
          ),
      };
    }),
  );
}
