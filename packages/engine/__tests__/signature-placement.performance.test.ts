import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import { pdfCoreFileLayer } from "@signature-kit/engine/wasm/file";
import { PdfCore } from "@signature-kit/engine/wasm/pdf-core";
import { Effect, Layer } from "effect";
import { readFile } from "node:fs/promises";

const layer = pdfCoreFileLayer.pipe(Layer.provide(NodeServices.layer));
const fixture = Effect.promise(
  async () =>
    new Uint8Array(
      await readFile(
        new URL("../../../crates/pdf/tests/fixtures/pdf/habilitacao-150.pdf", import.meta.url),
      ),
    ),
);
const median = (values: ReadonlyArray<number>) => {
  const sorted = [...values].sort((left, right) => left - right);
  return sorted[Math.floor(sorted.length / 2)] ?? 0;
};
const quantile = (values: ReadonlyArray<number>, q: number) => {
  const sorted = [...values].sort((left, right) => left - right);
  return sorted[Math.min(sorted.length - 1, Math.floor(q * sorted.length))] ?? 0;
};
const ratios = (numerators: ReadonlyArray<number>, denominators: ReadonlyArray<number>) =>
  numerators.map((value, index) => value / (denominators[index] ?? Number.NaN));
const minimum = (values: ReadonlyArray<number>) =>
  values.reduce((low, value) => Math.min(low, value), Number.POSITIVE_INFINITY);
const fold = (value: string) =>
  value
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/gu, "")
    .toLowerCase()
    .replace(/\s+/gu, " ")
    .trim();

it.effect(
  "measures scoped positioned search against full extraction plus matching",
  () =>
    Effect.gen(function* () {
      const core = yield* PdfCore;
      const pdf = yield* fixture;
      const measure = <A>(operation: Effect.Effect<A, unknown>) =>
        Effect.gen(function* () {
          const started = performance.now();
          yield* operation;
          return performance.now() - started;
        });
      const search = (query: string) =>
        Effect.scoped(
          Effect.gen(function* () {
            const session = yield* core.openSigningDocument([pdf]);
            return yield* session.findText({
              query,
              caseInsensitive: true,
              accentInsensitive: true,
              occurrence: { kind: "first" },
            });
          }),
        );
      const positionedBaseline = (query: string) =>
        Effect.gen(function* () {
          const inspection = yield* core.inspect(pdf, { text: true, links: false, runs: true });
          const needle = fold(query);
          return inspection.text.some((page) => fold(page.text).includes(needle));
        });
      yield* measure(search("[[licitei-assinatura]]"));
      yield* measure(search("habilitacao"));
      yield* measure(positionedBaseline("[[licitei-assinatura]]"));
      yield* measure(core.text(pdf));
      const anchored: number[] = [];
      const early: number[] = [];
      const positioned: number[] = [];
      const positionedRepeat: number[] = [];
      const fullText: number[] = [];
      yield* Effect.forEach(Array.from({ length: 15 }), () =>
        Effect.gen(function* () {
          anchored.push(yield* measure(search("[[licitei-assinatura]]")));
          early.push(yield* measure(search("habilitacao")));
          positioned.push(yield* measure(positionedBaseline("[[licitei-assinatura]]")));
          positionedRepeat.push(yield* measure(positionedBaseline("[[licitei-assinatura]]")));
          fullText.push(yield* measure(core.text(pdf)));
        }),
      );
      const summarize = (values: ReadonlyArray<number>) => ({
        minMs: minimum(values),
        medianMs: median(values),
        runsMs: values,
      });
      const report = {
        fixture: "habilitacao-150.pdf",
        repeats: anchored.length,
        interleaved: true,
        anchoredLastPage: summarize(anchored),
        earlyFirstPage: summarize(early),
        positionedExtractionPlusMatch: summarize(positioned),
        plainFullTextExtraction: summarize(fullText),
        pairedRatios: {
          anchoredOverPositioned: median(ratios(anchored, positioned)),
          earlyOverAnchored: median(ratios(early, anchored)),
          positionedNoiseLow: quantile(ratios(positionedRepeat, positioned), 0.1),
          positionedNoiseHigh: quantile(ratios(positionedRepeat, positioned), 0.9),
        },
      };
      console.log(`signature-placement-performance ${JSON.stringify(report)}`);
      expect(report.pairedRatios.anchoredOverPositioned).toBeLessThanOrEqual(
        report.pairedRatios.positionedNoiseHigh,
      );
      expect(report.pairedRatios.earlyOverAnchored).toBeLessThan(
        report.pairedRatios.positionedNoiseLow,
      );
    }).pipe(Effect.provide(layer)),
  30_000,
);
