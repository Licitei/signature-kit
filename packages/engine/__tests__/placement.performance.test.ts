import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import { pdfCoreFileLayer } from "@signature-kit/engine/wasm/file";
import { PdfCore } from "@signature-kit/engine/wasm/pdf-core";
import { Effect, Layer } from "effect";
import { readFile } from "node:fs/promises";
import {
  findAnchors,
  placementContextFrom,
  placementWarnings,
  rubricPlacements,
  stampSize,
  suggestSignerPlacements,
} from "../src/placement.js";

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

it.effect(
  "keeps placement geometry far below the text extraction it depends on",
  () =>
    Effect.gen(function* () {
      const core = yield* PdfCore;
      const pdf = yield* fixture;
      const extract = Effect.gen(function* () {
        const inspection = yield* core.inspect(pdf, { text: true, links: false });
        const fields = yield* Effect.scoped(
          Effect.flatMap(core.openSigningDocument([pdf]), (session) => session.fields),
        );
        return placementContextFrom(inspection, fields, {
          textPages: inspection.pages.map((_, index) => index),
          textLimited: false,
        });
      });
      const context = yield* extract;
      const plan = () => {
        const anchors = findAnchors(context);
        const suggestions = suggestSignerPlacements(context, {
          size: stampSize(),
          signers: 4,
        });
        const signaturePages = suggestions.map(({ placement }) => placement.page);
        const rubrics = rubricPlacements(context, { signaturePages }).placements;
        const warnings = suggestions.flatMap(({ placement }) =>
          placementWarnings(context, placement),
        );
        return anchors.length + suggestions.length + rubrics.length + warnings.length;
      };
      const extraction: number[] = [];
      const planning: number[] = [];
      yield* extract;
      plan();
      for (let round = 0; round < 9; round += 1) {
        const started = performance.now();
        yield* extract;
        extraction.push(performance.now() - started);
        const planned = performance.now();
        plan();
        planning.push(performance.now() - planned);
      }
      const report = {
        fixture: "habilitacao-150.pdf",
        pages: context.pages.length,
        textItems: context.text.length,
        repeats: extraction.length,
        interleaved: true,
        extractionMedianMs: median(extraction),
        planningMedianMs: median(planning),
        extractionRunsMs: extraction,
        planningRunsMs: planning,
      };
      console.log(`placement-performance ${JSON.stringify(report)}`);
      expect(context.pages.length).toBe(150);
      expect(report.planningMedianMs).toBeLessThan(report.extractionMedianMs * 0.5);
    }).pipe(Effect.provide(layer)),
  60_000,
);
