import { expect, it } from "vitest";
import { it as effect } from "@effect/vitest";
import { Deferred, Effect, Exit, Fiber, Option, Ref, Scope } from "effect";
import { claim } from "../src/page-paint.js";
import { findPageMatches, searchPage } from "../src/viewer.js";
import type { PdfReadPageResult } from "@signature-kit/engine/rpc";

const page = {
  pageIndex: 0,
  page: { mediaBox: [0, 0, 300, 200], cropBox: [0, 0, 300, 200], rotate: 0 },
  runs: [
    { text: "Licitação", rect: [20, 90, 110, 100], fontSize: 10, style: 0 },
    { text: "Pública", rect: [120, 90, 190, 100], fontSize: 10, style: 0 },
    { text: "Cafe\u0301 [a+b]", rect: [20, 50, 130, 60], fontSize: 10, style: 0 },
  ],
  links: [],
  diagnostics: {
    pageIndex: 0,
    textLayer: "usable",
    glyphs: 27,
    usableChars: 27,
    unmapped: 0,
    imageCount: 0,
  },
} satisfies PdfReadPageResult;

it("groups runs and preserves accents, decomposed marks and literal search punctuation", () => {
  const viewport = { zoom: 1 };
  const [match] = findPageMatches(page, viewport, "LICITACAO   publica");
  expect(match).toMatchObject({ index: 0, text: "Licitação Pública" });
  expect(match?.rects).toHaveLength(2);
  expect(findPageMatches(page, viewport, "cafe")[0]?.text).toBe("Cafe\u0301");
  expect(searchPage(page, viewport, "[a+b]")[0]?.x).toBe(80);
  expect(searchPage(page, viewport, "licitacao", { accentInsensitive: false })).toEqual([]);
  expect(searchPage(page, viewport, "Licitacao", { caseInsensitive: false })).toHaveLength(1);
  expect(searchPage(page, viewport, "licitação", { caseInsensitive: false })).toEqual([]);
  expect(searchPage(page, viewport, "")).toEqual([]);
});
it("uses the bitmap's effective rotation including the original page angle", () => {
  const rotated = { ...page, page: { ...page.page, rotate: 90 } };
  expect(searchPage(rotated, { zoom: 1, rotation: 180 }, "Licitação")).toEqual([
    { x: 190, y: 90, width: 90, height: 10 },
  ]);
  expect(searchPage(rotated, { zoom: 2, rotation: 0 }, "Licitação")).toEqual([
    { x: 40, y: 200, width: 180, height: 20 },
  ]);
});

it("keeps style boundaries inside words, separates real gaps and folds only line-end hyphens", () => {
  const split: PdfReadPageResult = {
    ...page,
    runs: [
      { text: "Licita", rect: [10, 100, 40, 110], fontSize: 10, style: 0 },
      { text: "ção", rect: [40.25, 100, 55, 110], fontSize: 10, style: 1 },
      { text: "pública", rect: [58, 100, 93, 110], fontSize: 10, style: 0 },
      { text: "licita-", rect: [110, 80, 145, 90], fontSize: 10, style: 0 },
      { text: "cao", rect: [10, 65, 25, 75], fontSize: 10, style: 0 },
      { text: "pré-", rect: [35, 65, 55, 75], fontSize: 10, style: 0 },
      { text: "edital", rect: [55, 65, 85, 75], fontSize: 10, style: 1 },
    ],
  };
  const viewport = { zoom: 1 };
  expect(findPageMatches(split, viewport, "  licitacao\n")).toEqual([
    {
      index: 0,
      text: "Licitação",
      rects: [
        { x: 10, y: 90, width: 30, height: 10 },
        { x: 40.25, y: 90, width: 14.75, height: 10 },
      ],
    },
    {
      index: 1,
      text: "licitacao",
      rects: [
        { x: 110, y: 110, width: 30, height: 10 },
        { x: 10, y: 125, width: 15, height: 10 },
      ],
    },
  ]);
  expect(searchPage(split, viewport, "cao publica")).toHaveLength(2);
  expect(searchPage(split, viewport, "caopublica")).toEqual([]);
  expect(searchPage(split, viewport, "pre-edital")).toHaveLength(2);
  expect(searchPage(split, viewport, "preedital")).toEqual([]);
  expect(searchPage(split, viewport, "\t \n ")).toEqual([]);
});

it("clips sub-run matches against the visible crop before rotation and user scaling", () => {
  const cropped: PdfReadPageResult = {
    ...page,
    page: { ...page.page, cropBox: [55, 85, 115, 95], userUnit: 2 },
  };
  expect(searchPage(cropped, { zoom: 1, rotation: 90 }, "Licitação")).toEqual([
    { x: 10, y: 0, width: 10, height: 110 },
  ]);
  expect(searchPage(cropped, { zoom: 1 }, "Lic")).toEqual([]);
  expect(searchPage(cropped, { zoom: 1 }, "Pública")).toEqual([]);
});

effect.effect("lets callers abandon a claim while its owner awaits the transfer", () =>
  Effect.gen(function* () {
    const owner = yield* Scope.make();
    const caller = yield* Scope.make();
    const gate = yield* Deferred.make<void>();
    const released = yield* Ref.make<ReadonlyArray<string>>([]);
    const closed = yield* Ref.make(false);
    yield* Effect.gen(function* () {
      const waiting = yield* claim(
        Option.some(owner),
        Effect.as(Deferred.await(gate), "bitmap"),
        (value) => Ref.update(released, (values) => [...values, value]),
      ).pipe(Scope.provide(caller), Effect.forkChild);
      yield* Effect.yieldNow;
      yield* Fiber.interrupt(waiting);
      yield* Scope.close(caller, Exit.void);
      const closing = yield* Scope.close(owner, Exit.void).pipe(
        Effect.andThen(Ref.set(closed, true)),
        Effect.forkChild,
      );
      yield* Effect.yieldNow;
      expect(yield* Ref.get(closed)).toBe(false);
      expect(yield* Ref.get(released)).toEqual([]);
      yield* Deferred.succeed(gate, undefined);
      yield* Fiber.join(closing);
      expect(yield* Ref.get(closed)).toBe(true);
      expect(yield* Ref.get(released)).toEqual(["bitmap"]);
    }).pipe(Effect.ensuring(Deferred.succeed(gate, undefined)));
  }),
);
