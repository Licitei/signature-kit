import * as BrowserRuntime from "@effect/platform-browser/BrowserRuntime";
import * as BrowserWorkerRunner from "@effect/platform-browser/BrowserWorkerRunner";
import { pdfCoreBrowserLayer } from "@signature-kit/engine/wasm/browser";
import { PdfCore, pdfCoreBlobSource } from "@signature-kit/engine/wasm/pdf-core";
import { Effect, Layer, Schema } from "effect";
import { WorkerRunnerPlatform } from "effect/workers/WorkerRunner";
import { ExtractionRequest } from "./pdf-core-extraction";
import type { ExtractionPages, ExtractionResponse } from "./pdf-core-extraction";

const extract = (id: number, file: File, pages: ExtractionPages) =>
  Effect.gen(function* () {
    const core = yield* PdfCore;
    const start = performance.now();
    const pdf = yield* core.openLazy(
      pdfCoreBlobSource(file),
      pages === "first" ? { pageLimit: 1 } : { allowFullRead: true },
    );
    const text = yield* pdf.text({ format: "markdown" });
    return {
      _tag: "Extracted",
      id,
      pages: pages === "first" ? text.slice(0, 1) : text,
      elapsed: performance.now() - start,
    } satisfies ExtractionResponse;
  }).pipe(Effect.scoped);

BrowserRuntime.runMain(
  Effect.gen(function* () {
    const platform = yield* WorkerRunnerPlatform;
    const runner = yield* platform.start<ExtractionResponse>();
    yield* runner.run((port, message) =>
      Schema.decodeUnknownEffect(ExtractionRequest)(message).pipe(
        Effect.flatMap((request) =>
          request._tag === "Warm"
            ? runner.send(port, { _tag: "Ready", id: request.id })
            : extract(request.id, request.file, request.pages).pipe(
                Effect.matchEffect({
                  onSuccess: (result) => runner.send(port, result),
                  onFailure: () => runner.send(port, { _tag: "Failed", id: request.id }),
                }),
              ),
        ),
        Effect.ignore,
      ),
    );
    // [allow-provide: docs extraction worker entry]
  }).pipe(Effect.provide(Layer.mergeAll(BrowserWorkerRunner.layer, pdfCoreBrowserLayer))),
);
