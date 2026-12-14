import { Effect, Match } from "effect";
import type { Array as Arr } from "effect";

import type { PdfRevision } from "./engine.js";
import { fromVisible, pageSize, toVisible } from "./placement.js";
import type { NamedPlacement, PlacementPage } from "./placement.js";
import { LocalError } from "./rpc-signing.js";
import type {
  PdfSignaturePlacementSpec,
  PdfSignatureTextPlacement,
  PdfSignaturePlacementSize,
} from "./rpc-signing.js";
import type {
  PdfCoreBox,
  PdfCoreFindTextPage,
  PdfCoreNewSignatureFields,
  PdfCorePrepareSignatureRequest,
} from "./wasm/config.js";

type VisibleRect = readonly [number, number, number, number];

const visibleRect = (x0: number, y0: number, x1: number, y1: number): VisibleRect => [
  x0,
  y0,
  x1,
  y1,
];

const unionVisible = (quads: ReadonlyArray<PdfCoreBox>, page: PdfCoreFindTextPage): VisibleRect => {
  const visible = quads.map((quad) => toVisible(page, quad));
  const [first = [0, 0, 0, 0]] = visible;
  return visibleRect(
    Math.min(...visible.map((rect) => rect[0]), first[0]),
    Math.min(...visible.map((rect) => rect[1]), first[1]),
    Math.max(...visible.map((rect) => rect[2]), first[2]),
    Math.max(...visible.map((rect) => rect[3]), first[3]),
  );
};

const clampVisible = (
  page: PdfCoreFindTextPage,
  size: PdfSignaturePlacementSize,
  x: number,
  y: number,
): PdfCoreBox | undefined => {
  const { width, height } = pageSize(page);
  if (
    size.width > width ||
    size.height > height ||
    x >= width ||
    y >= height ||
    x + size.width <= 0 ||
    y + size.height <= 0
  )
    return undefined;
  const left = Math.max(0, Math.min(width - size.width, x));
  const top = Math.max(0, Math.min(height - size.height, y));
  return fromVisible(page, [left, top, left + size.width, top + size.height]);
};

export const positionTextStamp = (
  page: PdfCoreFindTextPage,
  box: VisibleRect,
  spec: PdfSignatureTextPlacement,
): PdfCoreBox | undefined => {
  const [offsetX, offsetY] = spec.offset ?? [0, 0];
  const { size } = spec;
  const x = box[0] + offsetX;
  const y = box[1] + offsetY;
  const above = box[1] - offsetY - size.height;
  const below = box[3] + offsetY;
  const fits = (top: number) => top >= 0 && top + size.height <= pageSize(page).height;
  return Match.value(spec.position).pipe(
    Match.when("below", () =>
      clampVisible(page, size, x, !fits(below) && fits(above) ? above : below),
    ),
    Match.when("above", () =>
      clampVisible(page, size, x, !fits(above) && fits(below) ? below : above),
    ),
    Match.when("right", () => clampVisible(page, size, box[2] + offsetX, y)),
    Match.when("left", () => clampVisible(page, size, box[0] - offsetX - size.width, y)),
    Match.when("over", () => clampVisible(page, size, x, y)),
    Match.exhaustive,
  );
};

export const resolveSignaturePlacement = (
  source: PdfRevision,
  field: PdfSignaturePlacementSpec,
): Effect.Effect<PdfCorePrepareSignatureRequest["field"], LocalError> =>
  Match.value(field).pipe(
    Match.when({ kind: "existing" }, (value) => Effect.succeed(value)),
    Match.when({ kind: "create" }, (value) => Effect.succeed(value)),
    Match.when({ kind: "text" }, (spec) =>
      Effect.gen(function* () {
        const signing = yield* source.signing;
        const search = yield* signing
          .findText({
            query: spec.text,
            caseInsensitive: spec.caseInsensitive ?? false,
            accentInsensitive: spec.accentInsensitive ?? false,
            occurrence: spec.occurrence,
            pageIndexes: spec.pageIndexes,
          })
          .pipe(
            Effect.mapError(({ code }) => new LocalError({ code: "pdfReadFailed", pdfCode: code })),
          );
        if (search.matches.length > 1) return yield* new LocalError({ code: "placementAmbiguous" });
        const [found] = search.matches;
        if (found !== undefined) {
          const page = search.pages.find((candidate) => candidate.pageIndex === found.pageIndex);
          if (page === undefined) return yield* new LocalError({ code: "pdfInspectFailed" });
          const rect = positionTextStamp(page, unionVisible(found.quads, page), spec);
          if (rect !== undefined) {
            return {
              kind: "create",
              name: spec.name,
              page: page.pageIndex,
              rect,
            } satisfies PdfCorePrepareSignatureRequest["field"];
          }
        }
        const last = search.pages.find((page) => page.pageIndex === search.pageCount - 1);
        if (spec.fallback === undefined || last === undefined)
          return yield* new LocalError({
            code: found === undefined ? "placementNoMatch" : "placementRectOutsidePage",
          });
        const { margin, size, corner } = spec.fallback;
        const { width, height } = pageSize(last);
        const x =
          corner === "bottomLeft" || corner === "topLeft" ? margin : width - margin - size.width;
        const y =
          corner === "topLeft" || corner === "topRight" ? margin : height - margin - size.height;
        const rect = clampVisible(last, size, x, y);
        if (rect === undefined) return yield* new LocalError({ code: "placementRectOutsidePage" });
        return {
          kind: "create",
          name: spec.name,
          page: last.pageIndex,
          rect,
        } satisfies PdfCorePrepareSignatureRequest["field"];
      }),
    ),
    Match.exhaustive,
  );

export const signatureFieldsFor = (
  pages: ReadonlyArray<PlacementPage>,
  entries: Arr.NonEmptyReadonlyArray<NamedPlacement>,
): Effect.Effect<PdfCoreNewSignatureFields, LocalError> => {
  const names = entries.map(({ name }) => name);
  if (new Set(names).size !== names.length)
    return Effect.fail(new LocalError({ code: "placementDuplicateName" }));
  return Effect.forEach(entries, ({ name, placement }) => {
    const page = pages.find((candidate) => candidate.pageIndex === placement.page);
    if (page === undefined) return Effect.fail(new LocalError({ code: "invalidPageIndex" }));
    const rect = toVisible(page, placement.rect);
    return rect[2] - rect[0] > 0 &&
      rect[3] - rect[1] > 0 &&
      rect[0] >= -0.01 &&
      rect[1] >= -0.01 &&
      rect[2] <= pageSize(page).width + 0.01 &&
      rect[3] <= pageSize(page).height + 0.01
      ? Effect.succeed({ name, page: placement.page, rect: fromVisible(page, rect) })
      : Effect.fail(new LocalError({ code: "placementRectOutsidePage" }));
  });
};
