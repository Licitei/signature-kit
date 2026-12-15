import { pdfCoreBackendLayer } from "@signature-kit/engine/wasm/pdf-signing-core";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, layer } from "@effect/vitest";
import { Effect, Layer, Option, Redacted, Schema } from "effect";
import { Digest } from "effect/crypto";
import { TestClock } from "effect/testing";
import { spawnSync } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { brandTheme, Brand } from "@signature-kit/engine/letterheads";
import {
  Letterhead,
  LetterheadDesign,
  letterheadPlacementZones,
} from "@signature-kit/engine/pdf-letterheads";
import { component, composeView } from "@signature-kit/engine/pdf-ui";
import { composeFileLayer } from "@signature-kit/engine/wasm/compose";
import { pdfCoreFileLayer } from "@signature-kit/engine/wasm/file";
import { fontLibraryFileLayer } from "@signature-kit/engine/wasm/fonts";
import {
  A1Sessions,
  Documents,
  localRuntimeLayer,
  pdfEngineLayer,
  webCryptoLayer,
} from "../../src/engine.js";
import { PdfSignatures, pdfSignaturesLayer } from "../../src/pdf-signatures.js";
import {
  pdfToViewer,
  placementWarnings,
  rubricPlacements,
  stampSize,
  suggestPlacement,
} from "../../src/placement.js";
import type { PlacementPage, SignaturePlacement } from "../../src/placement.js";
import { codecsTestLayer } from "../fixtures/codecs.js";
import { brands, proposal } from "./letterhead-fixtures.js";

const wasm = pdfCoreBackendLayer.pipe(
  Layer.provideMerge(
    Layer.mergeAll(pdfCoreFileLayer, composeFileLayer, fontLibraryFileLayer).pipe(
      Layer.provide([NodeServices.layer, Digest.layerWebCrypto]),
    ),
  ),
);
const testLayer = pdfSignaturesLayer.pipe(
  Layer.provideMerge(pdfEngineLayer),
  Layer.provideMerge(
    localRuntimeLayer().pipe(Layer.provideMerge(Layer.mergeAll(webCryptoLayer, codecsTestLayer))),
  ),
  Layer.provideMerge(wasm),
);
const certificate = Effect.promise(async () =>
  Redacted.make(
    new Uint8Array(
      await readFile(
        new URL("../../../../tooling/testing/fixtures/local/ecpf.p12", import.meta.url),
      ),
    ),
  ),
);
const installed = (name: string) => spawnSync(name, ["-v"]).status === 0;
const popplerReady = installed("pdfsig") && installed("pdftoppm");
const directory = Effect.acquireRelease(
  Effect.promise(() => mkdtemp(join(tmpdir(), "signature-kit-letterhead-placement-"))),
  (path) => Effect.promise(() => rm(path, { recursive: true, force: true })),
);
const dpi = 72;

const Sample = component({
  name: "LetterheadPlacementSample",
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

const raster = Effect.fn(function* (folder: string, pdf: Uint8Array, page: number, name: string) {
  const file = join(folder, `${name}.pdf`);
  yield* Effect.promise(() => writeFile(file, pdf));
  const result = spawnSync(
    "pdftoppm",
    [
      "-r",
      String(dpi),
      "-cropbox",
      "-f",
      String(page + 1),
      "-l",
      String(page + 1),
      "-singlefile",
      file,
      join(folder, name),
    ],
    { encoding: "utf8", timeout: 60_000 },
  );
  expect(result.status, result.stderr).toBe(0);
  const ppm = yield* Effect.promise(() => readFile(join(folder, `${name}.ppm`)));
  const header = /^P6\s+(\d+)\s+(\d+)\s+255\s/u.exec(ppm.subarray(0, 32).toString("latin1"));
  if (header === null) return yield* Effect.die("pdftoppm did not write a binary PPM");
  return { width: Number(header[1]), pixels: ppm.subarray(header[0].length) };
});

const inkUnder = (
  image: { readonly width: number; readonly pixels: Uint8Array },
  page: PlacementPage,
  placement: SignaturePlacement,
) => {
  const box = pdfToViewer(page, { zoom: dpi / 72 }, placement.rect);
  const span = (from: number, to: number) =>
    Array.from({ length: Math.max(0, to - from) }, (_, offset) => from + offset);
  const pixels = span(Math.ceil(box.y) + 1, Math.floor(box.y + box.height) - 1).flatMap((y) =>
    span(Math.ceil(box.x) + 1, Math.floor(box.x + box.width) - 1).map(
      (x) => (y * image.width + x) * 3,
    ),
  );
  const ink = pixels.filter(
    (at) =>
      Math.min(image.pixels[at] ?? 0, image.pixels[at + 1] ?? 0, image.pixels[at + 2] ?? 0) < 200,
  ).length;
  return pixels.length === 0 ? 1 : ink / pixels.length;
};

const planned = Effect.fn(function* (design: LetterheadDesign) {
  const brand = yield* Schema.decodeUnknownEffect(Brand)(brands.logo);
  const pdf = yield* composeView(Sample, { design, brand }, { theme: brandTheme(brand) });
  const documents = yield* Documents;
  const signatures = yield* PdfSignatures;
  const source = yield* documents.open(pdf);
  const read = yield* signatures.placementContext(source);
  const context = {
    ...read,
    zones: [
      ...read.zones,
      ...letterheadPlacementZones({ design, brand, pages: read.pages.length }).filter(
        ({ kind }) => kind === "art",
      ),
    ],
  };
  const suggestion = Option.getOrUndefined(suggestPlacement(context, { size: stampSize() }));
  if (suggestion?._tag !== "zone") return yield* Effect.die("expected the composed field");
  const plan = rubricPlacements(context, { signaturePages: [suggestion.placement.page] });
  return { pdf, source, context, suggestion, plan, rubrics: plan.placements };
});

layer(testLayer, { buildPerTest: true })((it) => {
  describe.each(["classic", "stipple"] satisfies ReadonlyArray<LetterheadDesign>)(
    "%s letterhead placement",
    (design) => {
      it.effect(
        "suggests and signs the composed signature field and keeps rubrics off text",
        () =>
          Effect.gen(function* () {
            expect(popplerReady, "poppler-utils (pdfsig, pdftoppm) is required").toBe(true);
            yield* TestClock.setTime(Date.parse("2027-01-01T00:00:00Z"));
            const { source, context, suggestion, plan, rubrics } = yield* planned(design);
            expect(plan.notices).toEqual([]);
            expect(context.textLimited).toBe(false);
            expect(suggestion.zone.name).toBe("assinatura-representante");
            expect(placementWarnings(context, suggestion.placement)).toEqual([]);
            expect(rubrics.map(({ page }) => page)).toEqual(
              context.pages
                .map(({ pageIndex }) => pageIndex)
                .filter((index) => index !== suggestion.placement.page),
            );
            for (const rubric of rubrics) expect(placementWarnings(context, rubric)).toEqual([]);
            const documents = yield* Documents;
            const signatures = yield* PdfSignatures;
            const a1 = yield* A1Sessions;
            const session = yield* a1.open({
              pfx: yield* certificate,
              password: Redacted.make("changeit"),
            });
            const preparation = yield* signatures.prepare(source, {
              session,
              field: { kind: "existing", name: "assinatura-representante" },
              appearance: { kind: "badge" },
              policy: "cades",
            });
            const signed = (yield* signatures.confirm(preparation.preparationId)).signedRevision;
            const folder = yield* directory;
            const signedFile = join(folder, "signed.pdf");
            const signedBytes = yield* documents.read(signed);
            yield* Effect.promise(() => writeFile(signedFile, signedBytes));
            const pdfsig = spawnSync("pdfsig", [signedFile], {
              encoding: "utf8",
              timeout: 60_000,
            });
            expect(pdfsig.stdout).toContain("Signature is Valid");
          }).pipe(Effect.scoped),
        60_000,
      );

      it.effect(
        "keeps rubrics off letterhead art",
        () =>
          Effect.gen(function* () {
            expect(popplerReady, "poppler-utils (pdfsig, pdftoppm) is required").toBe(true);
            const { pdf, context, rubrics } = yield* planned(design);
            const folder = yield* directory;
            for (const rubric of rubrics) {
              const page = context.pages[rubric.page];
              if (page === undefined) return yield* Effect.die("missing page");
              const image = yield* raster(folder, pdf, rubric.page, `rubric-${rubric.page}`);
              expect(inkUnder(image, page, rubric), `rubric on page ${rubric.page}`).toBeLessThan(
                0.02,
              );
            }
          }).pipe(Effect.scoped),
        60_000,
      );
    },
  );
});
