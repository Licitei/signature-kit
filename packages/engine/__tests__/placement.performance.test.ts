import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import { pdfCoreFileLayer } from "@signature-kit/engine/wasm/file";
import { PdfCore } from "@signature-kit/engine/wasm/pdf-core";
import { Effect, Layer } from "effect";
import { readFile } from "node:fs/promises";
import {
  autoPlace,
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
        const inspection = yield* core.inspect(pdf, { text: true, links: false, graphics: true });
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
      const signers = [
        { name: "Maria Aparecida de Souza", document: "123.456.789-09" },
        { role: "Contratada" },
        {},
        {},
      ];
      const automatic = () => autoPlace(context, signers);
      const extraction: number[] = [];
      const planning: number[] = [];
      const autoPlanning: number[] = [];
      yield* extract;
      plan();
      automatic();
      for (const _round of Array.from({ length: 9 }, (_, index) => index)) {
        const started = performance.now();
        yield* extract;
        extraction.push(performance.now() - started);
        const planned = performance.now();
        plan();
        planning.push(performance.now() - planned);
        const autoStarted = performance.now();
        automatic();
        autoPlanning.push(performance.now() - autoStarted);
      }
      const report = {
        fixture: "habilitacao-150.pdf",
        pages: context.pages.length,
        textItems: context.text.length,
        repeats: extraction.length,
        interleaved: true,
        extractionMedianMs: median(extraction),
        planningMedianMs: median(planning),
        autoPlaceMedianMs: median(autoPlanning),
        extractionRunsMs: extraction,
        planningRunsMs: planning,
        autoPlaceRunsMs: autoPlanning,
      };
      console.log(`placement-performance ${JSON.stringify(report)}`);
      expect(context.pages.length).toBe(150);
      expect(report.planningMedianMs).toBeLessThan(report.extractionMedianMs * 0.5);
      expect(automatic().placements).toHaveLength(4);
      expect(report.autoPlaceMedianMs).toBeLessThanOrEqual(20);
    }).pipe(Effect.provide(layer)),
  60_000,
);
