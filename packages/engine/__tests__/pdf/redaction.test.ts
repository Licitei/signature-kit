import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, layer } from "@effect/vitest";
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
};

const cases: ReadonlyArray<RedactionCase> = readFileSync(join(FIXTURES, "cases.tsv"), "utf8")
  .trimEnd()
  .split("\n")
  .slice(1)
  .map((line): RedactionCase => {
    const [name = "", finding = "", rects = "", expected, secrets = "", keeps = ""] =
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
});
