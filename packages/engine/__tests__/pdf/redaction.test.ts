import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, layer } from "@effect/vitest";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { inflateSync } from "node:zlib";
import { Effect, Layer, Result, Schema } from "effect";

import { pdfCoreFileLayer } from "../../dist/wasm/file.js";
import { PdfCore } from "../../dist/wasm/pdf-core.js";

const FIXTURES = join(import.meta.dirname, "../../../../crates/redact/tests/fixtures/redaction");
const testLayer = pdfCoreFileLayer.pipe(Layer.provide(NodeServices.layer));

const ERROR_CODES = {
  invalidPdf: "pdfCore.INVALID_PDF",
  limitExceeded: "pdfCore.LIMIT_EXCEEDED",
  ok: undefined,
  unsupportedFeature: "pdfCore.UNSUPPORTED_FEATURE",
} as const;

const isExpectation = Schema.is(
  Schema.Literals(["ok", "invalidPdf", "limitExceeded", "unsupportedFeature"]),
);

const split = (field: string): ReadonlyArray<string> =>
  field.split("|").filter((part) => part !== "");

type RedactionCase = {
  readonly name: string;
  readonly finding: string;
  readonly targets: ReadonlyArray<{
    readonly pageIndex: number;
    readonly rects: ReadonlyArray<readonly [number, number, number, number]>;
  }>;
  readonly expected: keyof typeof ERROR_CODES;
  readonly secrets: ReadonlyArray<string>;
  readonly keeps: ReadonlyArray<string>;
  readonly outside: string;
};

const cases: ReadonlyArray<RedactionCase> = readFileSync(join(FIXTURES, "cases.tsv"), "utf8")
  .trimEnd()
  .split("\n")
  .slice(1)
  .map((line): RedactionCase => {
    const [name = "", finding = "", rects = "", expected, secrets = "", keeps = "", outside = ""] =
      line.split("\t");
    if (!isExpectation(expected)) {
      throw new Error(`unknown expectation in cases.tsv: ${line}`);
    }
    return {
      name,
      finding,
      targets: rects.split(";").map((part) => {
        const [rect = "", page = "0"] = part.split(":").reverse();
        const [x0 = 0, y0 = 0, x1 = 0, y1 = 0] = rect.split(" ").map(Number);
        return { pageIndex: Number(page), rects: [[x0, y0, x1, y1] as const] };
      }),
      expected,
      secrets: split(secrets),
      keeps: split(keeps),
      outside,
    };
  });

const everyStream = (pdf: Uint8Array): string => {
  const source = Buffer.from(pdf);
  const latin = source.toString("latin1");
  const decoded = [
    ...latin.matchAll(/<<(?:(?!endobj)[^])*?\/Length (\d+)(?:(?!endobj)[^])*?>>\nstream\n/g),
  ].map((match) => {
    const header: string = match[0];
    const start = match.index + header.length;
    const data = source.subarray(start, start + Number(match[1]));
    return header.includes("/FlateDecode") ? inflateSync(data).toString("latin1") : "";
  });
  return [latin, ...decoded].join("\n");
};

type Raster = { readonly width: number; readonly height: number; readonly pixels: Uint8Array };
type Box = readonly [number, number, number, number];

const MARGIN = 3;
const NOISE = 8;

const pagesIn = (output: Uint8Array): ReadonlyArray<Raster> => {
  const header = /^P5\n(\d+) (\d+)\n255\n/u.exec(
    Buffer.from(output.subarray(0, 32)).toString("latin1"),
  );
  if (header === null) return [];
  const [width, height] = [Number(header[1]), Number(header[2])];
  const end = header[0].length + width * height;
  return [
    { width, height, pixels: output.subarray(header[0].length, end) },
    ...pagesIn(output.subarray(end)),
  ];
};

const painted = (pdf: Uint8Array): ReadonlyArray<Raster> => {
  const result = spawnSync("pdftoppm", ["-r", "72", "-gray", "-"], {
    input: pdf,
    maxBuffer: 1 << 28,
    timeout: 60_000,
  });
  expect(
    result.status,
    `poppler-utils (pdftoppm) must be installed: ${result.stderr.toString()}`,
  ).toBe(0);
  return pagesIn(result.stdout);
};

const boxesOn = (testCase: RedactionCase, page: number): ReadonlyArray<Box> =>
  testCase.targets.filter(({ pageIndex }) => pageIndex === page).flatMap(({ rects }) => rects);

const changesOutside = (
  before: Raster,
  after: Raster | undefined,
  boxes: ReadonlyArray<Box>,
): number =>
  before.pixels.reduce((count, value, index) => {
    if (Math.abs(value - (after?.pixels[index] ?? Number.POSITIVE_INFINITY)) <= NOISE) return count;
    const x = index % before.width;
    const y = before.height - Math.floor(index / before.width);
    const isNearTarget = boxes.some(
      ([x0, y0, x1, y1]) =>
        x + 1 >= x0 - MARGIN && x <= x1 + MARGIN && y >= y0 - MARGIN && y - 1 <= y1 + MARGIN,
    );
    return isNearTarget ? count : count + 1;
  }, 0);

layer(testLayer)("redaction corpus over the WASM ABI", (it) => {
  it.effect.each(cases)("$finding $name", (testCase) =>
    Effect.gen(function* () {
      const core = yield* PdfCore;
      const pdf = new Uint8Array(readFileSync(join(FIXTURES, testCase.name)));
      const outcome = yield* Effect.result(core.redact(pdf, { targets: testCase.targets }));
      if (testCase.expected !== "ok") {
        expect(Result.isFailure(outcome) ? outcome.failure.code : "ok").toBe(
          ERROR_CODES[testCase.expected],
        );
        return;
      }
      const report = yield* Effect.fromResult(outcome);
      const searchable = everyStream(report.bytes);
      expect(testCase.secrets.filter((secret) => searchable.includes(secret))).toEqual([]);
      expect(testCase.keeps.filter((kept) => !searchable.includes(kept))).toEqual([]);
    }),
  );

  it.effect.each(cases.filter(({ outside }) => outside === "same"))(
    "Poppler paints the same around the target in $name",
    (testCase) =>
      Effect.gen(function* () {
        const core = yield* PdfCore;
        const pdf = new Uint8Array(readFileSync(join(FIXTURES, testCase.name)));
        const report = yield* core.redact(pdf, { targets: testCase.targets });
        const before = painted(pdf);
        const after = painted(report.bytes);
        expect(after).toHaveLength(before.length);
        expect(
          before.map((page, index) => changesOutside(page, after[index], boxesOn(testCase, index))),
        ).toEqual(before.map(() => 0));
      }),
  );

  it.effect.each([
    { name: "tall-image.pdf", count: 512, step: 0, expected: "ok" },
    { name: "tall-image.pdf", count: 512, step: 1e-6, expected: "ok" },
    { name: "wide-image.pdf", count: 700, step: 1e-6, expected: "limitExceeded" },
  ] as const)("$count targets $step pt apart on $name: $expected", (load) =>
    Effect.gen(function* () {
      const core = yield* PdfCore;
      const testCase = cases.find(({ name }) => name === load.name);
      const [rect] = testCase?.targets[0]?.rects ?? [];
      if (rect === undefined) return expect.fail(`${load.name} has no target`);
      const [x0, y0, x1, y1] = rect;
      const rects = Array.from(
        { length: load.count },
        (_, index) => [x0, y0 + index * load.step, x1, y1 + index * load.step] as const,
      );
      const pdf = new Uint8Array(readFileSync(join(FIXTURES, load.name)));
      const outcome = yield* Effect.result(
        core.redact(pdf, { targets: [{ pageIndex: 0, rects }] }),
      );
      expect(Result.isFailure(outcome) ? outcome.failure.code : undefined).toBe(
        ERROR_CODES[load.expected],
      );
    }),
  );
});
