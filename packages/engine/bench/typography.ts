import * as NodeServices from "@effect/platform-node/NodeServices";
import { Effect, Layer } from "effect";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { renderDocument } from "../dist/pdf-ui.js";
import { compose } from "../dist/compose.js";
import { withFonts } from "../dist/fonts.js";
import { composeFileLayer } from "../dist/wasm/compose.js";
import { fontLibraryFileLayer } from "../dist/wasm/fonts.js";
import { Edital, typographyOptions } from "../__tests__/compose/typography-fixture.ts";

const output = process.argv[2] ?? "typography-out";
const trials = Number(process.argv[3] ?? 15);
const layer = Layer.mergeAll(composeFileLayer, fontLibraryFileLayer).pipe(
  Layer.provide(NodeServices.layer),
);

const program = Effect.gen(function* () {
  const document = yield* renderDocument(Edital, {});
  const options = yield* withFonts(document, typographyOptions);
  const pdf = yield* compose(document, options);
  for (const _index of Array.from({ length: 3 }, (_, index) => index))
    yield* compose(document, options);
  const samples: number[] = [];
  for (const _index of Array.from({ length: trials }, (_, index) => index)) {
    const start = performance.now();
    yield* compose(document, options);
    samples.push(performance.now() - start);
  }
  samples.sort((left, right) => left - right);
  yield* Effect.promise(() => mkdir(output, { recursive: true }));
  yield* Effect.promise(() => writeFile(join(output, "edital.pdf"), pdf));
  return {
    bytes: pdf.length,
    trials,
    median: samples[Math.floor(samples.length / 2)],
    min: samples[0],
    max: samples.at(-1),
  };
});

const result = await Effect.runPromise(program.pipe(Effect.provide(layer)));
console.log(JSON.stringify(result));
