import * as NodeServices from "@effect/platform-node/NodeServices";
import { Digest } from "effect/crypto";
import { Effect, Layer, Schema } from "effect";
import { createHash } from "node:crypto";
import { Brand, brandTheme } from "../dist/letterheads.js";
import { Letterhead, LetterheadDesign } from "../dist/pdf-letterheads.js";
import { component, composeView } from "../dist/pdf-ui.js";
import { PdfCore } from "../dist/wasm/pdf-core.js";
import { pdfCoreFileLayer } from "../dist/wasm/file.js";
import { composeFileLayer } from "../dist/wasm/compose.js";
import { fontLibraryFileLayer } from "../dist/wasm/fonts.js";
import { brands, proposal } from "../__tests__/compose/letterhead-fixtures.js";

const trials = 12;
const round = (value: number) => Math.round(value * 100) / 100;
const runtime = Layer.mergeAll(composeFileLayer, pdfCoreFileLayer, fontLibraryFileLayer).pipe(
  Layer.provide([NodeServices.layer, Digest.layerWebCrypto]),
);
const body = proposal(10);
const Sample = component({
  name: "LetterheadBench",
  props: Schema.Struct({ design: LetterheadDesign, brand: Brand }),
  model: Schema.Struct({}),
  message: Schema.Never,
}).make({
  init: () => ({}),
  update: ($) => $.model,
  view: (h) =>
    h.document(
      Letterhead(h, { design: h.props.design, brand: h.props.brand }).children(
        h.fragment.nodes(body),
      ),
    ),
});
const digest = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");

const summary = await Effect.runPromise(
  Effect.gen(function* () {
    const core = yield* PdfCore;
    const brand = yield* Schema.decodeUnknownEffect(Brand)(brands.logo);
    const options = { theme: brandTheme(brand) };
    const rows: Record<string, unknown> = {};
    for (const design of LetterheadDesign.literals) {
      const reference = yield* composeView(Sample, { design, brand }, options);
      const timings: number[] = [];
      for (const _trial of Array.from({ length: trials }, (_, index) => index)) {
        const started = performance.now();
        const pdf = yield* composeView(Sample, { design, brand }, options);
        timings.push(performance.now() - started);
        if (digest(pdf) !== digest(reference))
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
