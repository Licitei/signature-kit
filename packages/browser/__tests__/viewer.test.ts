import { expect, it } from "vitest";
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
