import { Effect, Match } from "effect";
import type { Array as Arr } from "effect";

import type { PdfRevision } from "./engine.js";
import { fromVisible, pageSize, toVisible } from "./placement.js";
import type { NamedPlacement, PlacementPage } from "./placement.js";
import { LocalError } from "./rpc-signing.js";
import type { PdfSignaturePlacementSpec } from "./rpc-signing.js";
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

const positioned = (
  box: VisibleRect,
  spec: Extract<PdfSignaturePlacementSpec, { kind: "text" }>,
): VisibleRect => {
  const [offsetX, offsetY] = spec.offset ?? [0, 0];
  const { width, height } = spec.size;
  return Match.value(spec.position).pipe(
    Match.when("below", () =>
      visibleRect(
        box[0] + offsetX,
        box[3] + offsetY,
        box[0] + offsetX + width,
        box[3] + offsetY + height,
      ),
    ),
    Match.when("above", () =>
      visibleRect(
        box[0] + offsetX,
        box[1] - offsetY - height,
        box[0] + offsetX + width,
        box[1] - offsetY,
      ),
    ),
    Match.when("right", () =>
      visibleRect(
        box[2] + offsetX,
        box[1] + offsetY,
        box[2] + offsetX + width,
        box[1] + offsetY + height,
      ),
    ),
    Match.when("left", () =>
      visibleRect(
        box[0] - offsetX - width,
        box[1] + offsetY,
        box[0] - offsetX,
        box[1] + offsetY + height,
      ),
    ),
    Match.when("over", () =>
      visibleRect(
        box[0] + offsetX,
        box[1] + offsetY,
        box[0] + offsetX + width,
        box[1] + offsetY + height,
      ),
    ),
    Match.exhaustive,
  );
};

const clampVisible = (
  rect: VisibleRect,
  page: PdfCoreFindTextPage,
): Effect.Effect<VisibleRect, LocalError> => {
  const { width, height } = pageSize(page);
  const out = visibleRect(
    Math.max(0, Math.min(width, rect[0])),
    Math.max(0, Math.min(height, rect[1])),
    Math.max(0, Math.min(width, rect[2])),
    Math.max(0, Math.min(height, rect[3])),
  );
  return out[2] - out[0] > 0 && out[3] - out[1] > 0
    ? Effect.succeed(out)
    : Effect.fail(new LocalError({ code: "placementRectOutsidePage" }));
};

const fallbackRect = (
  searchPage: PdfCoreFindTextPage,
  fallback: Extract<PdfSignaturePlacementSpec, { kind: "text" }>["fallback"],
): Effect.Effect<PdfCoreBox, LocalError> => {
  if (fallback === undefined) return Effect.fail(new LocalError({ code: "placementNoMatch" }));
  const { width, height } = pageSize(searchPage);
  const { margin, size } = fallback;
  const rect = Match.value(fallback.corner).pipe(
    Match.when("bottomRight", () =>
      visibleRect(
        width - margin - size.width,
        height - margin - size.height,
        width - margin,
        height - margin,
      ),
    ),
    Match.when("bottomLeft", () =>
      visibleRect(margin, height - margin - size.height, margin + size.width, height - margin),
    ),
    Match.when("topRight", () =>
      visibleRect(width - margin - size.width, margin, width - margin, margin + size.height),
    ),
    Match.when("topLeft", () =>
      visibleRect(margin, margin, margin + size.width, margin + size.height),
    ),
    Match.exhaustive,
  );
  return clampVisible(rect, searchPage).pipe(
    Effect.map((visible) => fromVisible(searchPage, visible)),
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
        if (search.matches.length === 0) {
          const lastPage = search.pages.find((page) => page.pageIndex === search.pageCount - 1);
          if (lastPage === undefined || spec.fallback === undefined) {
            return yield* new LocalError({ code: "placementNoMatch" });
          }
          const rect = yield* fallbackRect(lastPage, spec.fallback);
          const created: PdfCorePrepareSignatureRequest["field"] = {
            kind: "create",
            name: spec.name,
            page: lastPage.pageIndex,
            rect,
          };
          return created;
        }
        if (search.matches.length !== 1) {
          return yield* new LocalError({ code: "placementAmbiguous" });
        }
        const [found] = search.matches;
        if (found === undefined) return yield* new LocalError({ code: "placementNoMatch" });
        const page = search.pages.find((candidate) => candidate.pageIndex === found.pageIndex);
        if (page === undefined) return yield* new LocalError({ code: "pdfInspectFailed" });
        const box = unionVisible(found.quads, page);
        const visible = yield* clampVisible(positioned(box, spec), page);
        const created: PdfCorePrepareSignatureRequest["field"] = {
          kind: "create",
          name: spec.name,
          page: found.pageIndex,
          rect: fromVisible(page, visible),
        };
        return created;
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
