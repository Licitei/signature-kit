import { pdfCoreBackendLayer } from "@signature-kit/engine/wasm/pdf-signing-core";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import { pdfCoreFileLayer } from "@signature-kit/engine/wasm/file";
import { Effect, Layer, Option, Redacted } from "effect";
import { Digest } from "effect/crypto";
import { TestClock } from "effect/testing";
import { spawnSync } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { composeFileLayer } from "@signature-kit/engine/wasm/compose";
import {
  A1Sessions,
  Documents,
  localRuntimeLayer,
  pdfEngineLayer,
  webCryptoLayer,
} from "../src/engine.js";
import { PdfSignatures, pdfSignaturesLayer } from "../src/pdf-signatures.js";
import { PdfVerification, pdfVerificationLayer } from "../src/pdf-verification.js";
import {
  findAnchors,
  fromVisible,
  pageSize,
  pdfToViewer,
  placementWarnings,
  stampSize,
  suggestPlacement,
  suggestSignerPlacements,
  toVisible,
  viewerToPdf,
} from "../src/placement.js";
import type {
  NamedPlacement,
  PlacementBox,
  PlacementPage,
  SignaturePlacement,
} from "../src/placement.js";
import type { RevisionRef } from "../src/rpc.js";
import { signatureFieldsFor } from "../src/signature-placement.js";
import { codecsTestLayer } from "./fixtures/codecs.js";

const wasm = pdfCoreBackendLayer.pipe(
  Layer.provideMerge(
    Layer.merge(pdfCoreFileLayer, composeFileLayer).pipe(
      Layer.provide([NodeServices.layer, Digest.layerWebCrypto]),
    ),
  ),
);
const layer = Layer.merge(pdfSignaturesLayer, pdfVerificationLayer).pipe(
  Layer.provideMerge(pdfEngineLayer),
  Layer.provideMerge(
    localRuntimeLayer().pipe(Layer.provideMerge(Layer.mergeAll(webCryptoLayer, codecsTestLayer))),
  ),
  Layer.provideMerge(wasm),
);
const password = Redacted.make("changeit");
const fixture = (name: string) =>
  Effect.promise(
    async () =>
      new Uint8Array(
        await readFile(new URL(`../../../crates/pdf/tests/fixtures/pdf/${name}`, import.meta.url)),
      ),
  );
const certificate = Effect.promise(async () =>
  Redacted.make(
    new Uint8Array(
      await readFile(new URL("../../../tooling/testing/fixtures/local/ecpf.p12", import.meta.url)),
    ),
  ),
);
const installed = (name: string, flag: string) => spawnSync(name, [flag]).status === 0;
const popplerReady = installed("pdfsig", "-v") && installed("pdftoppm", "-v");
const program = (name: string, args: ReadonlyArray<string>) =>
  Effect.sync(() => spawnSync(name, [...args], { encoding: "utf8", timeout: 60_000 }));
const directory = Effect.acquireRelease(
  Effect.promise(() => mkdtemp(join(tmpdir(), "signature-kit-placement-"))),
  (path) => Effect.promise(() => rm(path, { recursive: true, force: true })),
);

const closeBox = (actual: ReadonlyArray<number> | undefined, expected: PlacementBox) => {
  expect(actual).toHaveLength(4);
  for (const [index, value] of expected.entries())
    expect(Math.abs((actual?.[index] ?? Number.NaN) - value)).toBeLessThanOrEqual(1e-3);
};

const dpi = 144;
const zoom = dpi / 72;

const raster = Effect.fn(function* (folder: string, pdf: Uint8Array, page: number, name: string) {
  const file = join(folder, `${name}.pdf`);
  yield* Effect.promise(() => writeFile(file, pdf));
  const result = yield* program("pdftoppm", [
    "-r",
    String(dpi),
    "-aa",
    "no",
    "-aaVector",
    "no",
    "-f",
    String(page + 1),
    "-l",
    String(page + 1),
    "-cropbox",
    "-singlefile",
    file,
    join(folder, name),
  ]);
  expect(result.status, result.stderr).toBe(0);
  const ppm = yield* Effect.promise(() => readFile(join(folder, `${name}.ppm`)));
  const header = /^P6\s+(\d+)\s+(\d+)\s+255\s/u.exec(ppm.subarray(0, 32).toString("latin1"));
  if (header === null) return yield* Effect.die("pdftoppm did not write a binary PPM");
  return {
    width: Number(header[1]),
    height: Number(header[2]),
    pixels: ppm.subarray(header[0].length),
  };
});

type Bounds = readonly [number, number, number, number];

const growBounds = (bounds: Bounds | undefined, x: number, y: number): Bounds =>
  bounds === undefined
    ? [x, y, x + 1, y + 1]
    : [
        Math.min(bounds[0], x),
        Math.min(bounds[1], y),
        Math.max(bounds[2], x + 1),
        Math.max(bounds[3], y + 1),
      ];

const pixelsIn = (x0: number, y0: number, x1: number, y1: number) =>
  Array.from({ length: Math.max(0, y1 - y0) * Math.max(0, x1 - x0) }, (_, index) => ({
    x: x0 + (index % Math.max(1, x1 - x0)),
    y: y0 + Math.floor(index / Math.max(1, x1 - x0)),
  }));

const changedBounds = (
  before: { readonly width: number; readonly height: number; readonly pixels: Uint8Array },
  after: { readonly width: number; readonly height: number; readonly pixels: Uint8Array },
) => {
  expect([after.width, after.height]).toEqual([before.width, before.height]);
  return pixelsIn(0, 0, before.width, before.height).reduce<Bounds | undefined>(
    (bounds, { x, y }) => {
      const at = (y * before.width + x) * 3;
      return before.pixels[at] !== after.pixels[at] ||
        before.pixels[at + 1] !== after.pixels[at + 1] ||
        before.pixels[at + 2] !== after.pixels[at + 2]
        ? growBounds(bounds, x, y)
        : bounds;
    },
    undefined,
  );
};

const expectAppearanceInside = (
  bounds: readonly [number, number, number, number] | undefined,
  page: PlacementPage,
  placement: SignaturePlacement,
) => {
  const target = pdfToViewer(page, { zoom }, placement.rect);
  expect(bounds).toBeDefined();
  const [x0, y0, x1, y1] = bounds ?? [0, 0, 0, 0];
  const slack = 2;
  expect(x0).toBeGreaterThanOrEqual(Math.floor(target.x) - slack);
  expect(y0).toBeGreaterThanOrEqual(Math.floor(target.y) - slack);
  expect(x1).toBeLessThanOrEqual(Math.ceil(target.x + target.width) + slack);
  expect(y1).toBeLessThanOrEqual(Math.ceil(target.y + target.height) + slack);
  expect(x1 - x0).toBeGreaterThanOrEqual(target.width * 0.9);
  expect(y1 - y0).toBeGreaterThanOrEqual(target.height * 0.9);
};

type Raster = { readonly width: number; readonly height: number; readonly pixels: Uint8Array };

const expectUprightInk = (
  before: Raster,
  after: Raster,
  page: PlacementPage,
  placement: SignaturePlacement,
) => {
  const target = pdfToViewer(page, { zoom }, placement.rect);
  const inset = 4;
  const x0 = Math.ceil(target.x) + inset;
  const y0 = Math.ceil(target.y) + inset;
  const x1 = Math.floor(target.x + target.width) - inset;
  const y1 = Math.floor(target.y + target.height) - inset;
  const centerX = (x0 + x1) / 2;
  const centerY = (y0 + y1) / 2;
  const inked = pixelsIn(x0, y0, x1, y1).flatMap(({ x, y }) => {
    const at = (y * after.width + x) * 3;
    const red = after.pixels[at] ?? 255;
    const green = after.pixels[at + 1] ?? 255;
    const blue = after.pixels[at + 2] ?? 255;
    const changed =
      red !== before.pixels[at] ||
      green !== before.pixels[at + 1] ||
      blue !== before.pixels[at + 2];
    const luminance = 0.299 * red + 0.587 * green + 0.114 * blue;
    return changed && luminance <= 160 ? [{ x, y, luminance }] : [];
  });
  const ink = inked.reduce<Bounds | undefined>(
    (bounds, { x, y }) => growBounds(bounds, x, y),
    undefined,
  );
  const dark = inked.filter(({ luminance }) => luminance <= 80);
  const topLeft = dark.filter(({ x, y }) => y < centerY && x < centerX).length;
  const topRight = dark.filter(({ x, y }) => y < centerY && x >= centerX).length;
  const bottomLeft = dark.filter(({ x, y }) => y >= centerY && x < centerX).length;
  const bottomRight = dark.filter(({ x, y }) => y >= centerY && x >= centerX).length;
  const sumX = dark.reduce((sum, { x }) => sum + x, 0);
  const sumY = dark.reduce((sum, { y }) => sum + y, 0);
  const count = topLeft + topRight + bottomLeft + bottomRight;
  expect(count).toBeGreaterThan(50);
  expect(sumX / count).toBeLessThan(centerX);
  expect(sumY / count).toBeLessThan(centerY);
  expect(topLeft).toBeGreaterThan(Math.max(topRight, bottomLeft, bottomRight));
  const [ix0, iy0, ix1, iy1] = ink ?? [0, 0, 0, 0];
  expect(ix1 - ix0 > iy1 - iy0).toBe(target.width > target.height);
  expect(ix1 - ix0).toBeGreaterThanOrEqual((x1 - x0) * 0.8);
  expect(iy1 - iy0).toBeGreaterThanOrEqual((y1 - y0) * 0.8);
};

const latin1 = (value: string) => Uint8Array.from(value, (char) => char.charCodeAt(0) & 0xff);

const uprightPdf = (rotate: number, lines: ReadonlyArray<readonly [number, number, string]>) => {
  const page: PlacementPage = {
    pageIndex: 0,
    mediaBox: [-40, -30, 620, 830],
    cropBox: [23, 31, 571, 761],
    rotate,
  };
  const { height } = pageSize(page);
  const point = (u: number, v: number) => fromVisible(page, [u, height - v, u, height - v]);
  const [ex, ey] = point(0, 0);
  const [ax, ay] = point(1, 0);
  const [cx, cy] = point(0, 1);
  const matrix = [ax - ex, ay - ey, cx - ex, cy - ey, ex, ey].map((value) => value.toFixed(6));
  const text = lines
    .map(([u, v, value]) => `BT /F1 11 Tf ${u} ${v} Td (${value}) Tj ET`)
    .join("\n");
  const content = `q ${matrix.join(" ")} cm\n${text}\nQ\n`;
  const objects = [
    "<< /Type /Catalog /Pages 2 0 R >>",
    "<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
    `<< /Type /Page /Parent 2 0 R /MediaBox [${page.mediaBox.join(" ")}] /CropBox [${page.cropBox.join(" ")}] /Rotate ${rotate} /Resources << /Font << /F1 5 0 R >> >> /Contents 4 0 R >>`,
    `<< /Length ${content.length} >>\nstream\n${content}endstream`,
    "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>",
  ];
  const header = "%PDF-1.7\n";
  const chunks = objects.map((object, index) => `${index + 1} 0 obj\n${object}\nendobj\n`);
  const starts = chunks.reduce<ReadonlyArray<number>>(
    (list, chunk, index) => [...list, (list[index] ?? 0) + chunk.length],
    [header.length],
  );
  const xref = starts[chunks.length] ?? header.length;
  const table = starts
    .slice(0, chunks.length)
    .map((offset) => `${String(offset).padStart(10, "0")} 00000 n \n`)
    .join("");
  return latin1(
    `${header}${chunks.join("")}xref\n0 ${objects.length + 1}\n0000000000 65535 f \n${table}trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`,
  );
};

const contractLines = (rotate: number): ReadonlyArray<readonly [number, number, string]> => {
  const sideways = rotate % 180 !== 0;
  const top = sideways ? 520 : 700;
  return [
    [60, top, "Contrato de prestacao de servicos."],
    [60, top - 18, "A assinatura deste contrato implica aceite das clausulas."],
    [60, top - 36, "Sao Paulo, 8 de dezembro de 2026."],
    [60, top - 220, "______________________________"],
    [66, top - 234, "Assinatura do contratante"],
    [300, top - 220, "______________________________"],
    [306, top - 234, "Assinatura da contratada"],
  ];
};

describe("signature placement end to end", () => {
  for (const rotate of [0, 90, 180, 270]) {
    it.effect(
      `signs two signers at suggested anchors on a /Rotate ${rotate} page with a shifted CropBox`,
      () =>
        Effect.gen(function* () {
          yield* TestClock.setTime(Date.parse("2027-01-01T00:00:00Z"));
          const documents = yield* Documents;
          const pdf = yield* PdfSignatures;
          const verification = yield* PdfVerification;
          const a1 = yield* A1Sessions;
          const session = yield* a1.open({ pfx: yield* certificate, password });
          const source = yield* documents.open(uprightPdf(rotate, contractLines(rotate)));
          const context = yield* pdf.placementContext(source);
          const page = context.pages[0];
          if (page === undefined) return yield* Effect.die("missing page");
          expect(page.rotate).toBe(rotate);
          expect(page.cropBox).toEqual([23, 31, 571, 761]);
          expect(findAnchors(context).map(({ kind }) => kind)).toEqual([
            "signatureLine",
            "signatureLine",
            "label",
            "label",
          ]);
          const size = stampSize("compact");
          const suggestions = suggestSignerPlacements(context, { size, signers: 2 });
          expect(suggestions.map(({ _tag }) => _tag)).toEqual(["anchor", "anchor"]);
          const [first, second] = suggestions;
          if (first === undefined || second === undefined)
            return yield* Effect.die("missing suggestions");
          expect(first.placement.page).toBe(0);
          expect(second.placement.page).toBe(0);
          const firstVisible = toVisible(page, first.placement.rect);
          const secondVisible = toVisible(page, second.placement.rect);
          expect(firstVisible[2]).toBeLessThan(secondVisible[0]);
          expect(Math.abs(firstVisible[3] - secondVisible[3])).toBeLessThan(1e-6);
          const named: readonly [NamedPlacement, NamedPlacement] = [
            { name: "Contratante", placement: first.placement },
            { name: "Contratada", placement: second.placement },
          ];
          for (const entry of named)
            expect(
              placementWarnings(context, entry.placement, {
                others: named.filter((other) => other.name !== entry.name),
              }),
            ).toEqual([]);
          const fields = yield* signatureFieldsFor(context.pages, named);
          const withFields = yield* pdf.addFields(source, fields);
          const fielded = yield* pdf.placementContext(withFields);
          const zoned = suggestSignerPlacements(fielded, { size, signers: 2 });
          expect(
            zoned.map((suggestion) =>
              suggestion._tag === "zone" ? suggestion.zone.name : suggestion._tag,
            ),
          ).toEqual(["Contratante", "Contratada"]);
          for (const [index, suggestion] of zoned.entries())
            closeBox(suggestion.placement.rect, named[index]?.placement.rect ?? [0, 0, 0, 0]);
          const revision = yield* Effect.reduce(
            named,
            (): RevisionRef => withFields,
            (current, entry) =>
              Effect.gen(function* () {
                const preparation = yield* pdf.prepare(current, {
                  session,
                  field: { kind: "existing", name: entry.name },
                  appearance: { kind: "badge" },
                  policy: "cades",
                });
                expect(preparation.widget.kind).toBe("visible");
                if (preparation.widget.kind === "visible") {
                  expect(preparation.widget.page).toBe(0);
                  closeBox(preparation.widget.rect, entry.placement.rect);
                }
                return (yield* pdf.confirm(preparation.preparationId)).signedRevision;
              }),
          );
          const report = yield* verification.verify(revision);
          expect(
            report.signatures.map(({ fieldName, integrity }) => [fieldName, integrity]),
          ).toEqual([
            ["Contratante", "valid"],
            ["Contratada", "valid"],
          ]);
          const signedFields = yield* pdf.fields(revision);
          for (const entry of named) {
            const field = signedFields.fields.find(({ name }) => name === entry.name);
            expect(field?.signed).toBe(true);
            expect(field?.widgets[0]?.page).toBe(0);
            closeBox(field?.widgets[0]?.rect, entry.placement.rect);
          }
          expect(popplerReady, "poppler-utils (pdfsig, pdftoppm) must be installed").toBe(true);
          const folder = yield* directory;
          const signedBytes = yield* documents.read(revision);
          const signedFile = join(folder, "signed.pdf");
          yield* Effect.promise(() => writeFile(signedFile, signedBytes));
          const pdfsig = yield* program("pdfsig", [signedFile]);
          expect(pdfsig.status, pdfsig.stderr).toBe(0);
          expect(pdfsig.stdout.match(/Signature is Valid/gu)).toHaveLength(2);
          expect(pdfsig.stdout).toContain("Contratante");
          const before = yield* raster(folder, yield* documents.read(withFields), 0, "before");
          const pdfSize = pdfToViewer(page, { zoom }, page.cropBox);
          expect(Math.abs(before.width - pdfSize.width)).toBeLessThanOrEqual(1);
          expect(Math.abs(before.height - pdfSize.height)).toBeLessThanOrEqual(1);
          const middle = yield* pdf.prepare(withFields, {
            session,
            field: { kind: "existing", name: "Contratante" },
            appearance: { kind: "badge" },
            policy: "cades",
          });
          const firstSigned = (yield* pdf.confirm(middle.preparationId)).signedRevision;
          const afterFirst = yield* raster(folder, yield* documents.read(firstSigned), 0, "first");
          expectAppearanceInside(changedBounds(before, afterFirst), page, first.placement);
          expectUprightInk(before, afterFirst, page, first.placement);
          const afterSecond = yield* raster(folder, signedBytes, 0, "second");
          expectAppearanceInside(changedBounds(afterFirst, afterSecond), page, second.placement);
          expectUprightInk(afterFirst, afterSecond, page, second.placement);
        }).pipe(Effect.scoped, Effect.provide(layer)),
      60_000,
    );
  }

  it.effect(
    "creates the field from a viewer rectangle on a rotated cropped corpus page",
    () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(Date.parse("2027-01-01T00:00:00Z"));
        const documents = yield* Documents;
        const pdf = yield* PdfSignatures;
        const verification = yield* PdfVerification;
        const a1 = yield* A1Sessions;
        const session = yield* a1.open({ pfx: yield* certificate, password });
        const source = yield* documents.open(yield* fixture("rotated-cropped.pdf"));
        const context = yield* pdf.placementContext(source);
        const page = context.pages.at(-1);
        if (page === undefined) return yield* Effect.die("missing page");
        const viewport = { zoom: 1.75, devicePixelRatio: 2 };
        const rect = viewerToPdf(page, viewport, { x: 40, y: 60, width: 175, height: 56 });
        const placement = { page: page.pageIndex, rect };
        const preparation = yield* pdf.prepare(source, {
          session,
          field: { kind: "create", name: "Escolhido", ...placement },
          appearance: { kind: "badge" },
          policy: "cades",
        });
        const receipt = yield* pdf.confirm(preparation.preparationId);
        const report = yield* verification.verify(receipt.signedRevision);
        expect(report.signatures[0]).toMatchObject({ fieldName: "Escolhido", integrity: "valid" });
        const [field] = (yield* pdf.fields(receipt.signedRevision)).fields;
        closeBox(field?.widgets[0]?.rect, rect);
        const back = pdfToViewer(page, viewport, field?.widgets[0]?.rect ?? rect);
        expect(back.x).toBeCloseTo(40, 6);
        expect(back.y).toBeCloseTo(60, 6);
        expect(back.width).toBeCloseTo(175, 6);
        expect(back.height).toBeCloseTo(56, 6);
        expect(popplerReady, "poppler-utils (pdfsig, pdftoppm) must be installed").toBe(true);
        const folder = yield* directory;
        const before = yield* raster(folder, yield* documents.read(source), page.pageIndex, "a");
        const after = yield* raster(
          folder,
          yield* documents.read(receipt.signedRevision),
          page.pageIndex,
          "b",
        );
        expectAppearanceInside(changedBounds(before, after), page, placement);
        expectUprightInk(before, after, page, placement);
      }).pipe(Effect.scoped, Effect.provide(layer)),
    60_000,
  );

  it.effect(
    "suggests a placement for every corpus document without overlapping existing content",
    () =>
      Effect.gen(function* () {
        const documents = yield* Documents;
        const pdf = yield* PdfSignatures;
        for (const name of [
          "helvetica-winansi.pdf",
          "rotated-cropped.pdf",
          "icp-signed.pdf",
          "incremental-update.pdf",
          "object-streams.pdf",
          "react-pdf-declaration.pdf",
          "takumi-declaration.pdf",
          "habilitacao-150.pdf",
        ]) {
          const source = yield* documents.open(yield* fixture(name));
          const context = yield* pdf.placementContext(source);
          expect(context.textLimited, name).toBe(false);
          expect(context.textPages, name).toEqual(context.pages.map(({ pageIndex }) => pageIndex));
          const suggestion = suggestPlacement(context, { size: stampSize() });
          if (Option.isNone(suggestion)) continue;
          expect(placementWarnings(context, suggestion.value.placement), name).toEqual([]);
        }
      }).pipe(Effect.provide(layer)),
    120_000,
  );
});
