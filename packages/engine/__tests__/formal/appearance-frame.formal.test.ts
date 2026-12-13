import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import { Effect, Layer } from "effect";
import { pdfCoreFileLayer } from "../../dist/wasm/file.js";
import { PdfCore } from "../../dist/wasm/pdf-core.js";
import type { PdfCorePrepareSignatureRequest } from "../../dist/wasm/config.js";
import { numbers, prove, reals, witness } from "../../../../tooling/formal/arith.js";
import type { Algebra, Real } from "../../../../tooling/formal/arith.js";
import { z3Context } from "../../../../tooling/formal/z3.js";
import { toVisible } from "../../src/placement.js";
import { placementModel, quarterTurnCatalog, quarterTurnOf } from "./placement-model.js";
import type { Box, Matrix, QuarterTurn } from "./placement-model.js";

const appearanceFrame = <N, B>(A: Algebra<N, B>, turn: QuarterTurn, width: N, height: N) => {
  const zero = A.num(0);
  const one = A.num(1);
  const minus = A.neg(one);
  const matrix: Matrix<N> =
    turn === 90
      ? [zero, one, minus, zero, width, zero]
      : turn === 180
        ? [minus, zero, zero, minus, width, height]
        : turn === 270
          ? [zero, minus, one, zero, zero, height]
          : [one, zero, zero, one, zero, zero];
  const size: readonly [N, N] = turn === 90 || turn === 270 ? [height, width] : [width, height];
  return { matrix, size };
};

const apply = <N, B>(A: Algebra<N, B>, [a, b, c, d, e, f]: Matrix<N>, u: N, v: N) =>
  [A.add(A.add(A.mul(a, u), A.mul(c, v)), e), A.add(A.add(A.mul(b, u), A.mul(d, v)), f)] satisfies [
    N,
    N,
  ];

describe("signature appearance frame (Z3 over the reals)", () => {
  it.effect.each(quarterTurnCatalog)(
    "the /Matrix maps the /BBox exactly onto the /Rect and keeps the appearance upright on /Rotate %s",
    (turn) =>
      Effect.gen(function* () {
        const z3 = yield* z3Context;
        const A = reals(z3);
        const R = placementModel(A);
        const crop: Box<Real> = [
          z3.Real.const("cx0"),
          z3.Real.const("cy0"),
          z3.Real.const("cx1"),
          z3.Real.const("cy1"),
        ];
        const rect: Box<Real> = [
          z3.Real.const("rx0"),
          z3.Real.const("ry0"),
          z3.Real.const("rx1"),
          z3.Real.const("ry1"),
        ];
        const u = z3.Real.const("u");
        const v = z3.Real.const("v");
        const terms = Object.fromEntries(
          [...crop, ...rect, u, v].map((term) => [term.sexpr(), term]),
        );
        const [x0, y0, x1, y1] = R.normalize(rect);
        const width = A.sub(x1, x0);
        const height = A.sub(y1, y0);
        const frame = appearanceFrame(A, turn, width, height);
        const [boxWidth, boxHeight] = frame.size;
        const corners = [
          apply(A, frame.matrix, A.num(0), A.num(0)),
          apply(A, frame.matrix, boxWidth, A.num(0)),
          apply(A, frame.matrix, A.num(0), boxHeight),
          apply(A, frame.matrix, boxWidth, boxHeight),
        ];
        const xs = corners.map(([x]) => x);
        const ys = corners.map(([, y]) => y);
        const fold = (values: ReadonlyArray<Real>, pick: typeof A.min) =>
          values.reduce((current, next) => pick(current, next));
        const positive = [A.lt(A.num(0), width), A.lt(A.num(0), height)];
        const verdict = yield* prove(
          z3,
          terms,
          positive,
          A.and(
            A.eq(fold(xs, A.min), A.num(0)),
            A.eq(fold(xs, A.max), width),
            A.eq(fold(ys, A.min), A.num(0)),
            A.eq(fold(ys, A.max), height),
          ),
        );
        expect(verdict, JSON.stringify(verdict)).toEqual({ _tag: "proved" });
        const [px, py] = apply(A, frame.matrix, u, v);
        const point = R.box(A.add(x0, px), A.add(y0, py), A.add(x0, px), A.add(y0, py));
        const [vx, vy] = R.toVisible(turn, crop, point);
        const visible = R.toVisible(turn, crop, rect);
        const upright = yield* prove(
          z3,
          terms,
          [
            ...positive,
            A.le(A.num(0), u),
            A.le(u, boxWidth),
            A.le(A.num(0), v),
            A.le(v, boxHeight),
          ],
          A.and(
            A.eq(vx, A.add(visible[0], u)),
            A.eq(vy, A.sub(visible[3], v)),
            A.eq(A.sub(visible[2], visible[0]), boxWidth),
            A.eq(A.sub(visible[3], visible[1]), boxHeight),
          ),
        );
        expect(upright, JSON.stringify(upright)).toEqual({ _tag: "proved" });
      }).pipe(Effect.scoped),
  );
});

const latin1 = (bytes: Uint8Array) =>
  Array.from(bytes, (byte) => String.fromCharCode(byte)).join("");

const pdfFrom = (objects: ReadonlyArray<string>) => {
  let body = "%PDF-1.7\n";
  const offsets = objects.map((object, index) => {
    const offset = body.length;
    body += `${index + 1} 0 obj\n${object}\nendobj\n`;
    return offset;
  });
  const xref = body.length;
  body += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  body += offsets.map((offset) => `${String(offset).padStart(10, "0")} 00000 n \n`).join("");
  body += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return new TextEncoder().encode(body);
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

type Case = {
  readonly rotate: number;
  readonly crop: readonly [number, number, number, number];
  readonly rect: readonly [number, number, number, number];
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
const sixtyFourths = (value: number) => Math.round(value * 64) / 64;

const expectFrame = (read: ReturnType<typeof appearanceOf>, { rotate, crop, rect }: Case) => {
  const turn = quarterTurnOf(rotate);
  const exact = placementModel(numbers);
  const normalized = exact.normalize(rect);
  const width = normalized[2] - normalized[0];
  const height = normalized[3] - normalized[1];
  const frame = appearanceFrame(numbers, turn, width, height);
  expect(read.rect, "rect").toBeDefined();
  const [r0 = Number.NaN, r1 = Number.NaN, r2 = Number.NaN, r3 = Number.NaN] = read.rect ?? [];
  expect(exact.normalize([r0, r1, r2, r3])).toEqual(normalized);
  expect(read.bbox, "bbox").toEqual([0, 0, ...frame.size]);
  for (const [index, value] of frame.matrix.entries())
    expect(read.matrix[index] ?? Number.NaN, `matrix[${index}]`).toBeCloseTo(value, 9);
  const page = { pageIndex: 0, mediaBox: crop, cropBox: crop, rotate };
  const visible = toVisible(page, rect);
  const [boxWidth, boxHeight] = frame.size;
  for (const [u, v] of [
    [0, 0],
    [boxWidth, 0],
    [0, boxHeight],
    [boxWidth / 3, boxHeight / 5],
  ] satisfies ReadonlyArray<readonly [number, number]>) {
    const matrix = read.matrix;
    const px = normalized[0] + (matrix[0] ?? 0) * u + (matrix[2] ?? 0) * v + (matrix[4] ?? 0);
    const py = normalized[1] + (matrix[1] ?? 0) * u + (matrix[3] ?? 0) * v + (matrix[5] ?? 0);
    const [vx, vy] = toVisible(page, [px, py, px, py]);
    expect(vx).toBeCloseTo(visible[0] + u, 6);
    expect(vy).toBeCloseTo(visible[3] - v, 6);
  }
};

describe("appearance_frame conformance with the Rust signing engine", () => {
  it.effect(
    "Z3-chosen rotations, CropBoxes and inverted rectangles sign with the proved frame",
    () =>
      Effect.gen(function* () {
        const z3 = yield* z3Context;
        const A = reals(z3);
        const core = yield* PdfCore;
        const cx0 = z3.Real.const("cx0");
        const cy0 = z3.Real.const("cy0");
        const cx1 = z3.Real.const("cx1");
        const cy1 = z3.Real.const("cy1");
        const rx0 = z3.Real.const("rx0");
        const ry0 = z3.Real.const("ry0");
        const rx1 = z3.Real.const("rx1");
        const ry1 = z3.Real.const("ry1");
        const terms = { cx0, cy0, cx1, cy1, rx0, ry0, rx1, ry1 };
        const shapes = [
          [
            A.lt(rx1, rx0),
            A.lt(ry1, ry0),
            A.lt(A.num(150), A.sub(rx0, rx1)),
            A.lt(A.sub(ry0, ry1), A.num(70)),
          ],
          [
            A.lt(rx1, rx0),
            A.lt(ry0, ry1),
            A.lt(A.sub(rx0, rx1), A.num(60)),
            A.lt(A.num(120), A.sub(ry1, ry0)),
          ],
          [
            A.lt(rx0, rx1),
            A.lt(ry1, ry0),
            A.lt(cx0, A.num(-200)),
            A.lt(A.num(40), A.sub(ry0, ry1)),
          ],
          [A.lt(rx0, rx1), A.lt(ry0, ry1), A.lt(A.num(500), cy0), A.lt(A.num(90), A.sub(rx1, rx0))],
        ];
        const cases: Array<Case> = [];
        for (const [index, shape] of shapes.entries()) {
          const values = yield* witness(z3, terms, [
            A.lt(A.num(200), A.sub(cx1, cx0)),
            A.lt(A.num(200), A.sub(cy1, cy0)),
            A.lt(A.sub(cx1, cx0), A.num(900)),
            A.lt(A.sub(cy1, cy0), A.num(900)),
            A.lt(cx0, A.min(rx0, rx1)),
            A.lt(A.max(rx0, rx1), cx1),
            A.lt(cy0, A.min(ry0, ry1)),
            A.lt(A.max(ry0, ry1), cy1),
            A.lt(A.num(20), A.sub(A.max(rx0, rx1), A.min(rx0, rx1))),
            A.lt(A.num(20), A.sub(A.max(ry0, ry1), A.min(ry0, ry1))),
            ...shape,
          ]);
          expect(values, `shape ${index}`).toBeDefined();
          const value = (name: keyof typeof terms) => sixtyFourths(values?.[name] ?? 0);
          for (const rotate of [0, 90, 180, 270, -90, 450, 1260, 45])
            cases.push({
              rotate,
              crop: [value("cx0"), value("cy0"), value("cx1"), value("cy1")],
              rect: [value("rx0"), value("ry0"), value("rx1"), value("ry1")],
            });
        }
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
          const normalized = placementModel(numbers).normalize(entry.rect);
          const [width, height] = appearanceFrame(
            numbers,
            quarterTurnOf(entry.rotate),
            normalized[2] - normalized[0],
            normalized[3] - normalized[1],
          ).size;
          const ink = `0 0 ${width} ${height} re f`;
          const vector = pdfFrom([
            "<< /Type /Catalog /Pages 2 0 R >>",
            "<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
            `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${width} ${height}] /Resources << >> /Contents 4 0 R >>`,
            `<< /Length ${ink.length} >>\nstream\n${ink}\nendstream`,
          ]);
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
