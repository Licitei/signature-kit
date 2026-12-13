import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import { pdfCoreFileLayer } from "@signature-kit/engine/wasm/file";
import { PdfCore } from "@signature-kit/engine/wasm/pdf-core";
import { Effect, Layer, Schema } from "effect";
import { readFile } from "node:fs/promises";
import {
  AutoPlaceSigner,
  PlacementBox,
  autoPlace,
  placementContextFrom,
  toVisible,
} from "../src/placement.js";
import type { AutoPlan, PlacementContext } from "../src/placement.js";

const Expected = Schema.Struct({
  signer: Schema.Int,
  page: Schema.Int,
  rect: PlacementBox,
  line: Schema.optional(PlacementBox),
  field: Schema.optional(Schema.String),
});

const Entry = Schema.Struct({
  file: Schema.String,
  category: Schema.String,
  signers: Schema.Array(AutoPlaceSigner),
  expected: Schema.Array(Expected),
  rubrics: Schema.optional(Schema.Boolean),
  expectWarning: Schema.optional(Schema.Boolean),
});
type Entry = typeof Entry.Type;

const Manifest = Schema.Array(Entry);

const corpus = new URL("./fixtures/auto-placement/", import.meta.url);
const layer = pdfCoreFileLayer.pipe(Layer.provide(NodeServices.layer));

type Rect = readonly [number, number, number, number];

const area = (rect: Rect) => Math.max(0, rect[2] - rect[0]) * Math.max(0, rect[3] - rect[1]);

const intersection = (left: Rect, right: Rect) =>
  Math.max(0, Math.min(left[2], right[2]) - Math.max(left[0], right[0])) *
  Math.max(0, Math.min(left[3], right[3]) - Math.max(left[1], right[1]));

const iou = (left: Rect, right: Rect) => {
  const shared = intersection(left, right);
  return shared / Math.max(area(left) + area(right) - shared, 1e-9);
};

const confident = 0.6;

const judge = (entry: Entry, context: PlacementContext, plan: AutoPlan) => {
  const collisions = plan.placements.flatMap(({ signer, placement }) => {
    const page = context.pages.find((candidate) => candidate.pageIndex === placement.page);
    if (page === undefined) return [`signer ${signer}: missing page`];
    const rect = toVisible(page, placement.rect);
    return context.text
      .filter((item) => item.page === placement.page && !/^[\s_.…-]*$/u.test(item.text))
      .filter((item) => intersection(rect, toVisible(page, item.rect)) > 0.5)
      .map((item) => `signer ${signer} over "${item.text.slice(0, 40)}"`);
  });
  if (entry.expectWarning === true) {
    const sure = plan.placements.some(({ confidence }) => confidence >= confident);
    return {
      hits: sure || plan.warnings.length === 0 ? 0 : 1,
      total: 1,
      collisions,
      misses: sure ? ["confident on unreadable page"] : [],
    };
  }
  const misses = entry.expected.flatMap((expected) => {
    const found = plan.placements.find(({ signer }) => signer === expected.signer);
    if (found === undefined) return [`signer ${expected.signer}: not placed`];
    if (found.placement.page !== expected.page)
      return [`signer ${expected.signer}: page ${found.placement.page} != ${expected.page}`];
    const page = context.pages.find((candidate) => candidate.pageIndex === expected.page);
    if (page === undefined) return [`signer ${expected.signer}: page missing`];
    if (expected.field !== undefined && found.field === expected.field) return [];
    const got = toVisible(page, found.placement.rect);
    const want = toVisible(page, expected.rect);
    if (iou(got, want) >= 0.5) return [];
    if (
      expected.line === undefined &&
      expected.field === undefined &&
      intersection(got, want) >= area(got) * 0.98
    )
      return [];
    if (expected.line !== undefined) {
      const line = toVisible(page, expected.line);
      const middle = (got[0] + got[2]) / 2;
      const onLine =
        middle >= line[0] && middle <= line[2] && got[3] >= line[1] - 16 && got[3] <= line[3] + 6;
      if (onLine) return [];
    }
    return [
      `signer ${expected.signer}: got ${got.map((value) => value.toFixed(0)).join(",")} want ${want
        .map((value) => value.toFixed(0))
        .join(",")} (${found.source}/${found.reason})`,
    ];
  });
  return {
    hits: entry.expected.length - misses.length,
    total: entry.expected.length,
    collisions,
    misses,
  };
};

it.effect(
  "auto placement hits the labeled corpus and never covers text",
  () =>
    Effect.gen(function* () {
      const core = yield* PdfCore;
      const raw = yield* Effect.promise(() => readFile(new URL("manifest.json", corpus), "utf8"));
      const manifest = yield* Schema.decodeUnknownEffect(Manifest)(JSON.parse(raw));
      const rows = yield* Effect.forEach(manifest, (entry) =>
        Effect.gen(function* () {
          const bytes = new Uint8Array(
            yield* Effect.promise(() => readFile(new URL(entry.file, corpus))),
          );
          const inspection = yield* core.inspect(bytes, {
            text: true,
            links: false,
            graphics: true,
          });
          const fields = yield* Effect.scoped(
            Effect.flatMap(core.openSigningDocument([bytes]), (session) => session.fields),
          );
          const context = placementContextFrom(inspection, fields, {
            textPages: inspection.pages.map((_, index) => index),
            textLimited: false,
          });
          const plan = autoPlace(context, entry.signers);
          return { entry, ...judge(entry, context, plan) };
        }),
      );
      const categories = [...new Set(rows.map(({ entry }) => entry.category))].sort();
      const table = categories.map((category) => {
        const scoped = rows.filter(({ entry }) => entry.category === category);
        const hits = scoped.reduce((sum, row) => sum + row.hits, 0);
        const total = scoped.reduce((sum, row) => sum + row.total, 0);
        const collisions = scoped.reduce((sum, row) => sum + row.collisions.length, 0);
        return { category, files: scoped.length, hits, total, collisions };
      });
      const hits = table.reduce((sum, row) => sum + row.hits, 0);
      const total = table.reduce((sum, row) => sum + row.total, 0);
      const collisions = rows.flatMap(({ entry, collisions: found }) =>
        found.map((detail) => `${entry.file}: ${detail}`),
      );
      const misses = rows.flatMap(({ entry, misses: found }) =>
        found.map((detail) => `${entry.file}: ${detail}`),
      );
      console.log(
        `auto-placement-corpus ${JSON.stringify({ files: rows.length, hits, total, accuracy: hits / total, table, misses, collisions })}`,
      );
      expect(rows.length).toBeGreaterThanOrEqual(60);
      expect(collisions).toEqual([]);
      expect(hits / total).toBeGreaterThanOrEqual(0.95);
    }).pipe(Effect.provide(layer)),
  120_000,
);
