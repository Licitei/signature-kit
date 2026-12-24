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
import type { PlacementContext } from "../src/placement.js";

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

const ruledTable = (rows: number): PlacementContext => {
  const cells = Array.from({ length: rows * 8 }, (_, index) => ({
    x: 30 + (index % 8) * 65,
    y: 40 + Math.floor(index / 8) * 12,
  }));
  const box = [0, 0, 595, rows * 12 + 100] as const;
  return {
    pages: [{ pageIndex: 0, mediaBox: box, cropBox: box, rotate: 0 }],
    textPages: [0],
    textLimited: false,
    text: cells.map(({ x, y }, index) => ({
      page: 0,
      text: index % 5 === 0 ? "Signature" : "10.00",
      rect: [x + 2, y + 2, x + 42, y + 9],
    })),
    rules: cells.flatMap(({ x, y }) => [
      { page: 0, rect: [x, y, x + 65, y + 0.5] as const, width: 0.5 },
      { page: 0, rect: [x, y, x + 0.5, y + 12] as const, width: 0.5 },
    ]),
    images: [],
    fields: [],
    zones: [],
  };
};

it("plans a ruled table in time proportional to its rows", () => {
  const fastest = (rows: number) => {
    const context = ruledTable(rows);
    return Math.min(
      ...Array.from({ length: 5 }, () => {
        const started = performance.now();
        autoPlace(context, [{ role: "Contratada" }]);
        return performance.now() - started;
      }),
    );
  };
  fastest(100);
  const small = fastest(100);
  const large = fastest(800);
  console.log(`placement-table-performance ${JSON.stringify({ small, large })}`);
  expect(large).toBeLessThan(small * 14);
}, 60_000);
