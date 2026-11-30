import { Effect, Match } from "effect";

import type { PdfRevision } from "./engine.js";
import { LocalError } from "./rpc.js";
import type { PdfSignaturePlacementSpec } from "./rpc.js";
import type {
  PdfCoreBox,
  PdfCoreFindTextPage,
  PdfCorePrepareSignatureRequest,
} from "./wasm/config.js";

type VisibleRect = readonly [number, number, number, number];
type CoreField = PdfCorePrepareSignatureRequest["field"];

const existingField = (name: string): CoreField => ({ kind: "existing", name });
const createdField = (name: string, page: number, rect: PdfCoreBox): CoreField => ({
  kind: "create",
  name,
  page,
  rect,
});

const visibleRect = (x0: number, y0: number, x1: number, y1: number): VisibleRect => [
  x0,
  y0,
  x1,
  y1,
];

const rotation = (value: number) => ((value % 360) + 360) % 360;

const visibleSize = (page: PdfCoreFindTextPage): readonly [number, number] => {
  const width = page.cropBox[2] - page.cropBox[0];
  const height = page.cropBox[3] - page.cropBox[1];
  return rotation(page.rotate) % 180 === 0 ? [width, height] : [height, width];
};

const rectToVisible = (rect: PdfCoreBox, page: PdfCoreFindTextPage): VisibleRect => {
  const [x0, y0, x1, y1] = rect;
  const [cx0, cy0, cx1, cy1] = page.cropBox;
  return Match.value(rotation(page.rotate)).pipe(
    Match.when(90, () => visibleRect(y0 - cy0, x0 - cx0, y1 - cy0, x1 - cx0)),
    Match.when(180, () => visibleRect(cx1 - x1, y0 - cy0, cx1 - x0, y1 - cy0)),
    Match.when(270, () => visibleRect(cy1 - y1, cx1 - x1, cy1 - y0, cx1 - x0)),
    Match.orElse(() => visibleRect(x0 - cx0, cy1 - y1, x1 - cx0, cy1 - y0)),
  );
};

const rectFromVisible = (rect: VisibleRect, page: PdfCoreFindTextPage): PdfCoreBox => {
  const [x0, y0, x1, y1] = rect;
  const [cx0, cy0, cx1, cy1] = page.cropBox;
  return Match.value(rotation(page.rotate)).pipe(
    Match.when(90, () => visibleRect(cx0 + y0, cy0 + x0, cx0 + y1, cy0 + x1)),
    Match.when(180, () => visibleRect(cx1 - x1, cy0 + y0, cx1 - x0, cy0 + y1)),
    Match.when(270, () => visibleRect(cx1 - y1, cy1 - x1, cx1 - y0, cy1 - x0)),
    Match.orElse(() => visibleRect(cx0 + x0, cy1 - y1, cx0 + x1, cy1 - y0)),
  );
};

const unionVisible = (quads: ReadonlyArray<PdfCoreBox>, page: PdfCoreFindTextPage): VisibleRect => {
  const visible = quads.map((quad) => rectToVisible(quad, page));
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
  const [width, height] = visibleSize(page);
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
  const [width, height] = visibleSize(searchPage);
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
    Effect.map((visible) => rectFromVisible(visible, searchPage)),
  );
};

export const resolveSignaturePlacement = (
  source: PdfRevision,
  field: PdfSignaturePlacementSpec | PdfCorePrepareSignatureRequest["field"],
): Effect.Effect<PdfCorePrepareSignatureRequest["field"], LocalError> =>
  Match.value(field).pipe(
    Match.when({ kind: "existing" }, (value) => Effect.succeed(value)),
    Match.when({ kind: "create" }, (value) => Effect.succeed(value)),
    Match.when({ kind: "field" }, (value) => Effect.succeed(existingField(value.name))),
    Match.when({ kind: "rect" }, (value) =>
      Effect.succeed(createdField(value.name, value.page, value.rect)),
    ),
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
          return createdField(spec.name, lastPage.pageIndex, rect);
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
        return createdField(spec.name, found.pageIndex, rectFromVisible(visible, page));
      }),
    ),
    Match.exhaustive,
  );
