import { Effect, Match, Option } from "effect";
import type { Array as Arr } from "effect";

import type { PdfRevision } from "./engine-internals.js";
import {
  clampPlacement,
  fromVisible,
  pageSize,
  placementContextFrom,
  suggestPlacement,
  toVisible,
} from "./placement.js";
import type { NamedPlacement, PlacementPage } from "./placement.js";
import { LocalError } from "./rpc-signing.js";
import type {
  PdfSignaturePlacementSpec,
  PdfSignatureFields,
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

const clampVisibleRect = (
  page: PdfCoreFindTextPage,
  size: PdfSignaturePlacementSize,
  x: number,
  y: number,
): VisibleRect | undefined => {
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
  return visibleRect(left, top, left + size.width, top + size.height);
};

const clampVisible = (
  page: PdfCoreFindTextPage,
  size: PdfSignaturePlacementSize,
  x: number,
  y: number,
): PdfCoreBox | undefined => {
  const rect = clampVisibleRect(page, size, x, y);
  return rect === undefined ? undefined : fromVisible(page, rect);
};

type Point = readonly [number, number];

type TextSide = Exclude<PdfSignatureTextPlacement["position"], "over">;

const oppositeSide = (side: TextSide): TextSide =>
  Match.value(side).pipe(
    Match.when("right", (): TextSide => "left"),
    Match.when("left", (): TextSide => "right"),
    Match.when("above", (): TextSide => "below"),
    Match.when("below", (): TextSide => "above"),
    Match.exhaustive,
  );

const sideStamp = (
  page: PdfCoreFindTextPage,
  box: VisibleRect,
  spec: PdfSignatureTextPlacement,
  side: TextSide,
): PdfCoreBox | undefined => {
  const [offsetX, offsetY] = spec.offset ?? [0, 0];
  const { size } = spec;
  const { width, height } = pageSize(page);
  const [x, y] = Match.value(side).pipe(
    Match.when("right", (): Point => [box[2] + offsetX, box[1] + offsetY]),
    Match.when("left", (): Point => [box[0] - offsetX - size.width, box[1] + offsetY]),
    Match.when("below", (): Point => [box[0] + offsetX, box[3] + offsetY]),
    Match.when("above", (): Point => [box[0] + offsetX, box[1] - offsetY - size.height]),
    Match.exhaustive,
  );
  const horizontal = side === "right" || side === "left";
  const fitsMainAxis = horizontal
    ? x >= 0 && x + size.width <= width
    : y >= 0 && y + size.height <= height;
  if (!fitsMainAxis) return undefined;
  const rect = clampVisibleRect(page, size, x, y);
  if (rect === undefined) return undefined;
  const covers =
    Math.min(rect[2], box[2]) - Math.max(rect[0], box[0]) > 0 &&
    Math.min(rect[3], box[3]) - Math.max(rect[1], box[1]) > 0;
  return covers ? undefined : fromVisible(page, rect);
};

export const positionTextStamp = (
  page: PdfCoreFindTextPage,
  box: VisibleRect,
  spec: PdfSignatureTextPlacement,
): PdfCoreBox | undefined => {
  const [offsetX, offsetY] = spec.offset ?? [0, 0];
  const { position } = spec;
  if (position === "over") return clampVisible(page, spec.size, box[0] + offsetX, box[1] + offsetY);
  return sideStamp(page, box, spec, position) ?? sideStamp(page, box, spec, oppositeSide(position));
};

export const preferredSignatureField = (
  report: PdfSignatureFields,
  prefer: "existingVisible" | "existing" | "never" = "existingVisible",
) =>
  report.fields.find(({ signed, widgets }) => {
    if (signed || prefer === "never") return false;
    if (prefer === "existing") return true;
    const [widget] = widgets;
    const rect = widget?.rect;
    return (
      widgets.length === 1 &&
      widget?.page !== undefined &&
      rect !== undefined &&
      rect[2] > rect[0] &&
      rect[3] > rect[1]
    );
  });

const nextFieldName = (report: PdfSignatureFields, prefix = "signature-") => {
  const names = new Set([
    ...report.fields.map(({ name }) => name),
    ...report.rubrics.map(({ name }) => name),
    ...(report.otherNames ?? []),
  ]);
  const index = Array.from({ length: names.size + 1 }, (_, offset) => offset + 1).find(
    (candidate) => !names.has(prefix + candidate),
  );
  return prefix + (index ?? names.size + 1);
};

export const resolveSignaturePlacement = (
  source: PdfRevision,
  field: PdfSignaturePlacementSpec,
): Effect.Effect<PdfCorePrepareSignatureRequest["field"], LocalError> =>
  Match.value(field).pipe(
    Match.when({ kind: "existing" }, (value) => Effect.succeed(value)),
    Match.when({ kind: "create" }, (value) =>
      Effect.gen(function* () {
        const [x0, y0, x1, y1] = value.rect;
        if (x0 === x1 || y0 === y1) return value;
        const info = (yield* source.inspection).pages[value.page];
        if (info === undefined) return yield* new LocalError({ code: "invalidPageIndex" });
        yield* signatureFieldsFor(
          [{ ...info, pageIndex: value.page }],
          [{ name: value.name, placement: { page: value.page, rect: value.rect } }],
        );
        return value;
      }),
    ),
    Match.when({ kind: "visibleRect" }, (spec) =>
      Effect.gen(function* () {
        const { pageIndex, x, y, width, height } = spec;
        const info = (yield* source.inspection).pages[pageIndex];
        if (info === undefined) return yield* new LocalError({ code: "invalidPageIndex" });
        const page = { ...info, pageIndex };
        const placement = {
          page: pageIndex,
          rect: fromVisible(page, [x, y, x + width, y + height]),
        };
        const name = spec.name ?? nextFieldName(yield* source.fields);
        const [resolved] = yield* signatureFieldsFor(
          [page],
          [
            {
              name,
              placement:
                spec.clamp === true
                  ? clampPlacement(page, placement, { safeMargin: 0 })
                  : placement,
            },
          ],
        );
        return { kind: "create", ...resolved } satisfies PdfCorePrepareSignatureRequest["field"];
      }),
    ),
    Match.whenOr({ kind: "auto" }, { kind: "lastPage" }, (spec) =>
      Effect.gen(function* () {
        const report = yield* source.fields;
        const selected =
          spec.kind === "auto" ? preferredSignatureField(report, spec.prefer) : undefined;
        if (selected !== undefined)
          return {
            kind: "existing",
            name: selected.name,
          } satisfies PdfCorePrepareSignatureRequest["field"];
        const {
          size,
          margin,
          position,
          avoidContent = true,
        } = spec.kind === "auto" ? spec.fallback : spec;
        const { pages } = yield* source.inspection;
        const page = pages.length - 1;
        const layout = avoidContent
          ? yield* source.layout([page])
          : { pages, text: [], graphics: [], textLimited: false };
        const context = placementContextFrom(layout, report, {
          textPages: layout.textLimited ? [] : [page],
          textLimited: layout.textLimited,
        });
        const avoid = report.rubrics.flatMap(({ widgets }) =>
          widgets.flatMap((widget) =>
            widget.page === page && widget.rect !== undefined ? [{ page, rect: widget.rect }] : [],
          ),
        );
        const suggestion = suggestPlacement(
          { ...context, zones: [] },
          {
            size,
            corner: position ?? "bottomRight",
            anchors: [],
            avoid,
            ...(margin === undefined ? {} : { safeMargin: margin }),
          },
        );
        if (Option.isNone(suggestion))
          return yield* new LocalError({ code: "placementRectOutsidePage" });
        return {
          kind: "create",
          name:
            spec.kind === "lastPage"
              ? (spec.name ?? nextFieldName(report))
              : nextFieldName(report, spec.namePrefix),
          ...suggestion.value.placement,
        } satisfies PdfCorePrepareSignatureRequest["field"];
      }),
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
