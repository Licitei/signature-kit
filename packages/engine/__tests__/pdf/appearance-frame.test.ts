import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import { Effect, Layer } from "effect";
import { pdfCoreFileLayer } from "../../dist/wasm/file.js";
import { PdfCore } from "../../dist/wasm/pdf-core.js";
import type { PdfCorePrepareSignatureRequest } from "../../dist/wasm/config.js";
import { toVisible } from "../../src/placement.js";
import { exact, quarterTurnCatalog, quarterTurnOf } from "./placement-model.js";
import type { Box, Matrix } from "./placement-model.js";

type Case = {
  readonly rotate: number;
  readonly crop: Box;
  readonly rect: Box;
};

const shapes: ReadonlyArray<Omit<Case, "rotate">> = [
  { crop: [-320, -180, 280, 620], rect: [-34, -50, -242, -98] },
  { crop: [0, 0, 610, 810], rect: [92.5, 135.25, 46, 311] },
  { crop: [-240, 31, 400, 801], rect: [-108, 292, 86, 222] },
  { crop: [63, 535, 635, 1290], rect: [97, 742, 277, 794] },
];

const cases = [...quarterTurnCatalog, -90, 450, 1260, 45].flatMap((rotate) =>
  shapes.map(({ crop, rect }) => ({ rotate, crop, rect })),
);

const appearanceFrame = ({ rotate, rect }: Case) => {
  const [x0, y0, x1, y1] = exact.normalize(rect);
  const width = x1 - x0;
  const height = y1 - y0;
  const turn = quarterTurnOf(rotate);
  const matrix: Matrix =
    turn === 90
      ? [0, 1, -1, 0, width, 0]
      : turn === 180
        ? [-1, 0, 0, -1, width, height]
        : turn === 270
          ? [0, -1, 1, 0, 0, height]
          : [1, 0, 0, 1, 0, 0];
  const sideways = turn === 90 || turn === 270;
  return { matrix, boxWidth: sideways ? height : width, boxHeight: sideways ? width : height };
};

const checkMapping = (entry: Case, [a, b, c, d, e, f]: Matrix) => {
  const { crop, rect, rotate } = entry;
  const { boxWidth, boxHeight } = appearanceFrame(entry);
  const normalized = exact.normalize(rect);
  const page = { pageIndex: 0, mediaBox: crop, cropBox: crop, rotate };
  const [left, top, right, bottom] = toVisible(page, rect);
  expect([right - left, bottom - top]).toEqual([boxWidth, boxHeight]);
  const xs: number[] = [];
  const ys: number[] = [];
  for (const u of [0, boxWidth / 2, boxWidth])
    for (const v of [0, boxHeight / 2, boxHeight]) {
      const x = normalized[0] + a * u + c * v + e;
      const y = normalized[1] + b * u + d * v + f;
      xs.push(x);
      ys.push(y);
      expect(toVisible(page, [x, y, x, y])).toEqual([left + u, bottom - v, left + u, bottom - v]);
    }
  expect([Math.min(...xs), Math.min(...ys), Math.max(...xs), Math.max(...ys)]).toEqual(normalized);
};

it.each(cases)("maps the entire appearance frame upright at $rotate degrees on $crop", (entry) => {
  const { matrix } = appearanceFrame(entry);
  const [a, b, c, d] = matrix;
  const [p, q, r, s] = exact.displayTransform(quarterTurnOf(entry.rotate), entry.crop, 1);
  expect(p * a + r * b).toBe(1);
  expect(Math.abs(q * a + s * b)).toEqual(0);
  expect(Math.abs(p * c + r * d)).toEqual(0);
  expect(q * c + s * d).toBe(-1);
  checkMapping(entry, matrix);
});

const latin1 = (bytes: Uint8Array) =>
  Array.from(bytes, (byte) => String.fromCharCode(byte)).join("");

const pdfFrom = (objects: ReadonlyArray<string>) => {
  const header = "%PDF-1.7\n";
  const chunks = objects.map((object, index) => `${index + 1} 0 obj\n${object}\nendobj\n`);
  const starts = chunks.reduce(
    (list, chunk) => {
      list.push((list.at(-1) ?? 0) + chunk.length);
      return list;
    },
    [header.length],
  );
  const xref = starts.at(-1) ?? header.length;
  const rows = starts
    .slice(0, -1)
    .map((offset) => `${String(offset).padStart(10, "0")} 00000 n \n`)
    .join("");
  return new TextEncoder().encode(
    `${header}${chunks.join("")}xref\n0 ${objects.length + 1}\n0000000000 65535 f \n${rows}trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`,
  );
};

const objectBody = (text: string, number: number) => {
  const starts = [...text.matchAll(new RegExp(`(?:^|\\s)${number} 0 obj`, "gu"))];
  const start = starts.at(-1)?.index;
  if (start === undefined) return undefined;
  const end = text.indexOf("endobj", start);
  return text.slice(start, end);
};

const numbersOf = (body: string | undefined, key: string) => {
  const match =
    body === undefined ? null : new RegExp(`/${key}\\s*\\[([^\\]]*)\\]`, "u").exec(body);
  return match === null ? undefined : (match[1] ?? "").trim().split(/\s+/u).map(Number);
};

const appearanceOf = (pdf: Uint8Array, field: string) => {
  const text = latin1(pdf);
  const widgets = [...text.matchAll(/(\d+) 0 obj/gu)]
    .map((match) => Number(match[1]))
    .map((number) => ({ number, body: objectBody(text, number) ?? "" }))
    .filter(({ body }) => body.includes(`/T (${field})`) && body.includes("/AP"));
  const widget = widgets.at(-1)?.body;
  const form = /\/N\s+(\d+)\s+0\s+R/u.exec(widget ?? "");
  const formBody = form === null ? undefined : objectBody(text, Number(form[1]));
  return {
    rect: numbersOf(widget, "Rect"),
    bbox: numbersOf(formBody, "BBox"),
    matrix: numbersOf(formBody, "Matrix") ?? [1, 0, 0, 1, 0, 0],
  };
};

const sourcePdf = ({ rotate, crop, rect }: Case) =>
  pdfFrom([
    "<< /Type /Catalog /Pages 2 0 R /AcroForm << /Fields [4 0 R] >> >>",
    "<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
    `<< /Type /Page /Parent 2 0 R /MediaBox [${crop[0] - 20} ${crop[1] - 20} ${crop[2] + 20} ${crop[3] + 20}] /CropBox [${crop.join(" ")}] /Rotate ${rotate} /Annots [4 0 R] >>`,
    `<< /Type /Annot /Subtype /Widget /FT /Sig /T (Inverted) /F 4 /P 3 0 R /Rect [${rect.join(" ")}] >>`,
  ]);

const signing = (
  field: PdfCorePrepareSignatureRequest["field"],
  appearance: PdfCorePrepareSignatureRequest["appearance"],
): PdfCorePrepareSignatureRequest => ({
  field,
  appearance,
  contentsCapacity: 4096,
  date: "D:20261208120000Z",
});

const layer = pdfCoreFileLayer.pipe(Layer.provide(NodeServices.layer));
const expectFrame = (read: ReturnType<typeof appearanceOf>, entry: Case) => {
  const { matrix, boxWidth, boxHeight } = appearanceFrame(entry);
  const [x0 = NaN, y0 = NaN, x1 = NaN, y1 = NaN] = read.rect ?? [];
  expect(exact.normalize([x0, y0, x1, y1])).toEqual(exact.normalize(entry.rect));
  expect(read.bbox).toEqual([0, 0, boxWidth, boxHeight]);
  expect(read.matrix).toEqual(matrix);
  const [a = NaN, b = NaN, c = NaN, d = NaN, e = NaN, f = NaN] = read.matrix;
  checkMapping(entry, [a, b, c, d, e, f]);
};

describe("Rust signing engine appearance conformance", () => {
  it.effect(
    "maps existing and created signature appearances onto their widgets",
    () =>
      Effect.gen(function* () {
        const core = yield* PdfCore;
        for (const entry of cases) {
          const source = sourcePdf(entry);
          const existing = yield* core.prepareSignature(
            source,
            signing(
              { kind: "existing", name: "Inverted" },
              { kind: "visible", lines: [], border: { width: 1, color: [0] } },
            ),
          );
          expectFrame(appearanceOf(existing.pdf, "Inverted"), entry);
          const normalized = exact.normalize(entry.rect);
          const { boxWidth: width, boxHeight: height } = appearanceFrame(entry);
          const ink = `0 0 ${width} ${height} re f`;
          const vector = pdfFrom([
            "<< /Type /Catalog /Pages 2 0 R >>",
            "<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
            `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${width} ${height}] /Resources << >> /Contents 4 0 R >>`,
            `<< /Length ${ink.length} >>\nstream\n${ink}\nendstream`,
          ]);
          const existingVector = yield* core.prepareSignature(
            source,
            signing({ kind: "existing", name: "Inverted" }, { kind: "vector", pdf: vector }),
          );
          expectFrame(appearanceOf(existingVector.pdf, "Inverted"), entry);
          const created = yield* core.prepareSignature(
            source,
            signing(
              { kind: "create", name: "Created", page: 0, rect: normalized },
              { kind: "vector", pdf: vector },
            ),
          );
          expectFrame(appearanceOf(created.pdf, "Created"), { ...entry, rect: normalized });
        }
      }).pipe(Effect.scoped, Effect.provide(layer)),
    120_000,
  );
});
