import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import { Effect, Layer, Option, Schema } from "effect";
import { Digest } from "effect/crypto";
import { brandTheme, Brand } from "../../dist/letterheads.js";
import { Letterhead, LetterheadDesign } from "../../dist/pdf-letterheads.js";
import { component, composeView } from "../../dist/pdf-ui.js";
import { composeFileLayer } from "../../dist/wasm/compose.js";
import { pdfCoreFileLayer } from "../../dist/wasm/file.js";
import { fontLibraryFileLayer } from "../../dist/wasm/fonts.js";
import { PdfCore } from "../../dist/wasm/pdf-core.js";
import { PageSchema } from "../../src/composition/config.js";
import { Documents, localRuntimeLayer, pdfEngineLayer, webCryptoLayer } from "../../src/engine.js";
import { PdfSignatures, pdfSignaturesLayer } from "../../src/pdf-signatures.js";
import {
  defaultSafeMargin,
  rubricPlacementsFor,
  stampSize,
  suggestPlacement,
  toVisible,
} from "../../src/placement.js";
import { codecsTestLayer } from "../fixtures/codecs.js";
import { brands, proposal } from "../compose/letterhead-fixtures.js";
import { paintedInk } from "./ink.js";
import { placementModel, quarterTurnOf } from "./placement-model.js";
import type { Box } from "./placement-model.js";
import { numbers } from "../../../../tooling/formal/arith.js";

const wasm = Layer.mergeAll(pdfCoreFileLayer, composeFileLayer, fontLibraryFileLayer).pipe(
  Layer.provide([NodeServices.layer, Digest.layerWebCrypto]),
);
const layer = pdfSignaturesLayer.pipe(
  Layer.provideMerge(pdfEngineLayer),
  Layer.provideMerge(
    localRuntimeLayer().pipe(Layer.provideMerge(Layer.mergeAll(webCryptoLayer, codecsTestLayer))),
  ),
  Layer.provideMerge(wasm),
);

const Sample = component({
  name: "LetterheadZoneSample",
  props: Schema.Struct({ design: LetterheadDesign, brand: Brand }),
  model: Schema.Struct({}),
  message: Schema.Never,
}).make({
  init: () => ({}),
  update: ($) => $.model,
  view: (h) =>
    h.document(
      Letterhead(h, { design: h.props.design, brand: h.props.brand }).children(
        h.fragment.nodes(proposal(2)),
      ),
    ),
});

const exact = placementModel(numbers);

const area = (left: Box<number>, right: Box<number>) =>
  Math.max(0, Math.min(left[2], right[2]) - Math.max(left[0], right[0])) *
  Math.max(0, Math.min(left[3], right[3]) - Math.max(left[1], right[1]));

const brandNames = ["logo", "noLogo", "longName"] satisfies ReadonlyArray<keyof typeof brands>;
const cases = LetterheadDesign.literals.flatMap((design) =>
  brandNames.map((brand) => ({ design, brand })),
);

const artWithoutZones = new Set([
  "topBand",
  "photo",
  "chapada",
  "horizon",
  "stipple",
  "bitmap",
  "scanline",
]);
const knownArtCollision = ({
  design,
  brand,
}: {
  readonly design: string;
  readonly brand: string;
}) => artWithoutZones.has(design) || (design === "minimal" && brand !== "noLogo");

const plan = Effect.fn(function* (
  design: LetterheadDesign,
  brandName: (typeof brandNames)[number],
) {
  const brand = yield* Schema.decodeUnknownEffect(Brand)(brands[brandName]);
  const pdf = yield* composeView(Sample, { design, brand }, { theme: brandTheme(brand) });
  const documents = yield* Documents;
  const signatures = yield* PdfSignatures;
  const context = yield* signatures.placementContext(yield* documents.open(pdf));
  const lists = yield* (yield* PdfCore).renderPages(pdf, { scale: 1 });
  return { pdf, context, lists };
});

const zoneFailures = Effect.fn(function* (
  design: LetterheadDesign,
  brand: (typeof brandNames)[number],
) {
  const { context, lists } = yield* plan(design, brand);
  const suggestion = Option.getOrUndefined(suggestPlacement(context, { size: stampSize() }));
  if (suggestion?._tag !== "zone")
    return [`signature suggestion ${suggestion?._tag ?? "none"} is not a zone`];
  const signaturePage = suggestion.placement.page;
  const plans = rubricPlacementsFor(context, { signaturePages: [signaturePage], signers: 3 });
  const failures: Array<string> = [];
  for (const page of context.pages) {
    const list = lists[page.pageIndex];
    expect(list, `display list ${page.pageIndex}`).toBeDefined();
    if (list === undefined) continue;
    const walk = paintedInk(list.ops, list.view);
    expect(walk.failed, `display list ${page.pageIndex} decodes`).toBe(false);
    const turn = quarterTurnOf(page.rotate);
    const safe = exact.safeArea(turn, page.cropBox, defaultSafeMargin);
    const text = context.text
      .filter((item) => item.page === page.pageIndex && !/^[\s_.…-]*$/u.test(item.text))
      .map((item) => ({ name: `text "${item.text}"`, rect: toVisible(page, item.rect) }));
    const art = walk.ink.map((rect, index) => ({
      name: `art #${index}`,
      rect: toVisible(page, rect),
    }));
    const foreground = art.filter((ink) => !text.some((item) => area(item.rect, ink.rect) > 0));
    const fields = context.fields
      .filter((field) => field.page === page.pageIndex)
      .map((field) => ({ name: `field ${field.name}`, rect: toVisible(page, field.rect) }));
    const zone = toVisible(page, suggestion.placement.rect);
    const targets = [
      ...(page.pageIndex === signaturePage
        ? [
            {
              name: "signature zone",
              rect: zone,
              obstacles: [
                ...text.filter((item) => !exact.contains(zone, item.rect)),
                ...foreground,
              ],
            },
          ]
        : []),
      ...plans.flatMap((rubrics, signer) =>
        rubrics.placements
          .filter((placement) => placement.page === page.pageIndex)
          .map((placement) => ({
            name: `rubric of signer ${signer}`,
            rect: toVisible(page, placement.rect),
            obstacles: [...text, ...art, ...fields],
          })),
      ),
    ];
    for (const target of targets) {
      if (target.name !== "signature zone" && !exact.contains(safe, target.rect))
        failures.push(`${target.name} on page ${page.pageIndex} leaves the safe area`);
      for (const obstacle of target.obstacles)
        if (area(target.rect, obstacle.rect) > 0)
          failures.push(
            `${target.name} on page ${page.pageIndex} meets ${obstacle.name} ${JSON.stringify(obstacle.rect.map(Math.round))} vs ${JSON.stringify(target.rect.map(Math.round))}`,
          );
    }
    for (const [index, left] of targets.entries())
      for (const right of targets.slice(index + 1))
        if (area(left.rect, right.rect) > 0)
          failures.push(`${left.name} meets ${right.name} on page ${page.pageIndex}`);
  }
  failures.push(
    ...plans.flatMap(({ notices }) => notices.map((notice) => `notice ${JSON.stringify(notice)}`)),
  );
  return failures;
});

describe("letterhead signature and rubric zones (exhaustive over the design catalog)", () => {
  it("letterheads compose on the engine's own page-size catalog", () => {
    const literal = PageSchema.fields.size.members[0];
    expect(literal.literals).toEqual(["A4", "Letter"]);
  });

  it.effect.each(cases.filter((entry) => !knownArtCollision(entry)))(
    "$design × $brand: the signature zone and every signer's rubric stay off text, art, fields and each other",
    ({ design, brand }) =>
      Effect.gen(function* () {
        const failures = yield* zoneFailures(design, brand);
        expect(failures, `${design} × ${brand}:\n${failures.join("\n")}`).toEqual([]);
      }).pipe(Effect.provide(layer)),
    60_000,
  );

  it.effect.each(cases.filter(knownArtCollision))(
    "$design × $brand: art without placement zones still collides (promote to the strict list once art zones land)",
    ({ design, brand }) =>
      Effect.gen(function* () {
        const failures = yield* zoneFailures(design, brand);
        expect(failures.length).toBeGreaterThan(0);
      }).pipe(Effect.provide(layer)),
    60_000,
  );
});
