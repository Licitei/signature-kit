import * as BrowserRuntime from "@effect/platform-browser/BrowserRuntime";
import * as BrowserWorkerRunner from "@effect/platform-browser/BrowserWorkerRunner";
import { pdfCoreBrowserLayer } from "@signature-kit/engine/wasm/browser";
import { PdfCore, pdfCoreBlobSource } from "@signature-kit/engine/wasm/pdf-core";
import { Effect, Schema } from "effect";
import { WorkerRunnerPlatform } from "effect/workers/WorkerRunner";
import type { Extraction, ExtractionResponse } from "./pdf-core-extraction";

const extract = (file: File) =>
  Effect.gen(function* () {
    const core = yield* PdfCore;
    const start = performance.now();
    const pdf = yield* core.openLazy(pdfCoreBlobSource(file), { pageLimit: 1 });
    const [markdown = ""] = yield* pdf.text({ format: "markdown" });
    return {
      _tag: "Extracted",
      markdown,
      elapsed: performance.now() - start,
    } satisfies typeof Extraction.Type;
    // [allow-provide: worker entry assembles the PDF core layer]
  }).pipe(Effect.provide(pdfCoreBrowserLayer), Effect.scoped);

BrowserRuntime.runMain(
  Effect.gen(function* () {
    const platform = yield* WorkerRunnerPlatform;
    const runner = yield* platform.start<typeof ExtractionResponse.Type>();
    yield* runner.run((id, message) =>
      Schema.decodeUnknownEffect(Schema.File)(message).pipe(
        Effect.flatMap(extract),
        Effect.matchEffect({
          onSuccess: (result) => runner.send(id, result),
          onFailure: () => runner.send(id, { _tag: "Failed" }),
        }),
      ),
    );
    // [allow-provide: worker entry assembles the worker runner]
  }).pipe(Effect.provide(BrowserWorkerRunner.layer)),
);
