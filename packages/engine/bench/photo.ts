import * as NodeServices from "@effect/platform-node/NodeServices";
import { Effect, Layer } from "effect";
import { readFile } from "node:fs/promises";
import { performance } from "node:perf_hooks";
import { compose, Document, Page, Photo, photoSource, Text } from "../dist/compose.js";
import { composeFileLayer } from "../dist/wasm/compose.js";

const [path = "", trialsText = "9"] = process.argv.slice(2);
const trials = Number(trialsText);
const layer = composeFileLayer.pipe(Layer.provide(NodeServices.layer));

const program = Effect.gen(function* () {
  const bytes = new Uint8Array(yield* Effect.promise(() => readFile(path)));
  const source = yield* photoSource(bytes);
  const header = (height: number, dpi: number) =>
    Document(
      Page([Text("Proposta comercial")], {
        margins: [0, 0, 0, 0],
        header: Photo(source, { fit: "cover", dpi, quality: 78 }, { height }),
      }),
    );
  const cases = [
    { name: "3 cm header, 200 dpi", document: header(85, 200) },
    { name: "3 cm header, 300 dpi", document: header(85, 300) },
    { name: "5.3 cm header, 200 dpi", document: header(150, 200) },
  ];
  yield* compose(cases[0]?.document ?? header(85, 200));
  for (const { name, document } of cases) {
    const times: number[] = [];
    const sizes: number[] = [];
    for (const _trial of Array.from({ length: trials }, (_, index) => index)) {
      const start = performance.now();
      const pdf = yield* compose(document);
      times.push(performance.now() - start);
      sizes.push(pdf.byteLength);
    }
    const size = sizes.at(-1) ?? 0;
    times.sort((left, right) => left - right);
    const median = times[Math.floor(times.length / 2)] ?? 0;
    console.log(
      `${name}: median ${median.toFixed(1)} ms, min ${(times[0] ?? 0).toFixed(1)} ms, PDF ${size} B`,
    );
  }
});

await Effect.runPromise(program.pipe(Effect.provide(layer)));
