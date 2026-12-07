import * as NodeServices from "@effect/platform-node/NodeServices";
import { Effect, Layer, Schema } from "effect";
import { createHash } from "node:crypto";
import { compose } from "../dist/compose.js";
import { Brand, LetterheadDesign, letterhead, letterheadDocument } from "../dist/letterheads.js";
import { PdfCore } from "../dist/wasm/pdf-core.js";
import { pdfCoreFileLayer } from "../dist/wasm/file.js";
import { composeFileLayer } from "../dist/wasm/compose.js";
import { brands, proposal } from "../__tests__/compose/letterhead-fixtures.js";

const trials = 12;
const round = (value: number) => Math.round(value * 100) / 100;
const runtime = Layer.merge(composeFileLayer, pdfCoreFileLayer).pipe(
  Layer.provide(NodeServices.layer),
);

const summary = await Effect.runPromise(
  Effect.gen(function* () {
    const core = yield* PdfCore;
    const brand = yield* Schema.decodeUnknownEffect(Brand)(brands.logo);
    const body = proposal(10);
    const rows: Record<string, unknown> = {};
    for (const design of LetterheadDesign.literals) {
      const furniture = letterhead(design, brand);
      const document = letterheadDocument(furniture, body);
      const options = { theme: furniture.theme };
      const reference = yield* compose(document, options);
      const timings: number[] = [];
      for (let trial = 0; trial < trials; trial += 1) {
        const started = performance.now();
        const pdf = yield* compose(document, options);
        timings.push(performance.now() - started);
        if (
          createHash("sha256").update(pdf).digest("hex") !==
          createHash("sha256").update(reference).digest("hex")
        )
          return yield* Effect.fail(`${design} is not deterministic`);
      }
      const sorted = [...timings].sort((left, right) => left - right);
      const { pages } = yield* core.inspect(reference, { text: false, links: false });
      rows[design] = {
        pages: pages.length,
        bytes: reference.length,
        minMs: round(sorted[0] ?? 0),
        medianMs: round(sorted[Math.floor((sorted.length - 1) / 2)] ?? 0),
      };
    }
    return { trials, rows };
  }).pipe(Effect.provide(runtime), Effect.scoped, Effect.orDie),
);

console.log(JSON.stringify(summary, undefined, 2));
