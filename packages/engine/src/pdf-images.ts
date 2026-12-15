import { Effect, Match, Schema, SchemaIssue } from "effect";
import { compose, Document, Page, Photo, photoSource } from "./compose.js";
import { ComposeError } from "./composition/config.js";
import { ComposeMetadata } from "./composition/schemas.js";
import type { ComposePage } from "./composition/schemas.js";
import { readImageDimensions } from "./composition/images.js";
import type { ImageDimensions } from "./composition/images.js";
import { loadBytes } from "./composition/sources.js";
import type { ByteSource } from "./composition/sources.js";
import * as Traced from "./tracing.js";
export { httpResourceLoaderLayer, ResourceLoader } from "./composition/sources.js";
export type { HttpResourceLoaderOptions, ResourceLoaderService } from "./composition/sources.js";
export { defaultNetworkPolicyLayer, NetworkPolicy, networkPolicyLayer } from "./network-policy.js";

const A4_SHORT = 595.2756;
const A4_LONG = 841.8898;
const LETTER_SHORT = 612;
const LETTER_LONG = 792;
const MAX_PAGE_SIDE = 14_400;

export const ImagePageSize = Schema.Literals(["a4", "letter", "auto"]);
export type ImagePageSize = typeof ImagePageSize.Type;

export const ImageOrientation = Schema.Literals(["auto", "portrait", "landscape"]);
export type ImageOrientation = typeof ImageOrientation.Type;

export const ImageFit = Schema.Literals(["contain", "cover"]);
export type ImageFit = typeof ImageFit.Type;

export const ImagesToPdfInputSchema = Schema.Array(Schema.Uint8Array).check(
  Schema.isMinLength(1),
  Schema.isMaxLength(64),
);
export type ImagesToPdfInput = typeof ImagesToPdfInputSchema.Type;

export const ImagesToPdfOptionsSchema = Schema.Struct({
  pageSize: Schema.optional(ImagePageSize),
  orientation: Schema.optional(ImageOrientation),
  margin: Schema.optional(Schema.Finite.check(Schema.isBetween({ minimum: 0, maximum: 360 }))),
  fit: Schema.optional(ImageFit),
  dpi: Schema.optional(Schema.Int.check(Schema.isBetween({ minimum: 36, maximum: 1200 }))),
  quality: Schema.optional(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 100 }))),
  metadata: Schema.optional(ComposeMetadata),
});
export type ImagesToPdfOptions = typeof ImagesToPdfOptionsSchema.Type;

const formatIssue = (issue: SchemaIssue.Issue) => SchemaIssue.makeFormatterDefault()(issue);

export { readImageDimensions };
export type { ImageDimensions };

export type ImageInfo = ImageDimensions & { readonly bytes: Uint8Array };

export type ImageSource = ByteSource;

export const readImage = (bytes: Uint8Array): Effect.Effect<ImageInfo, ComposeError> => {
  const dimensions = Schema.is(Schema.Uint8Array)(bytes) ? readImageDimensions(bytes) : undefined;
  return dimensions === undefined
    ? Effect.fail(
        new ComposeError({
          code: "unsupportedImage",
          reason: "Could not read image dimensions from a PNG, JPEG or WebP header",
        }),
      )
    : Effect.succeed({ bytes, ...dimensions });
};

export const loadImage = Effect.fn(function* (source: ImageSource) {
  return yield* readImage(yield* loadBytes(source));
}, Traced.withSpan("loadImage"));

const orientFixed = (
  shortSide: number,
  longSide: number,
  orientation: ImageOrientation,
  imageWidth: number,
  imageHeight: number,
): readonly [number, number] =>
  Match.value(orientation).pipe(
    Match.when("portrait", (): readonly [number, number] => [shortSide, longSide]),
    Match.when("landscape", (): readonly [number, number] => [longSide, shortSide]),
    Match.when("auto", (): readonly [number, number] =>
      imageWidth > imageHeight ? [longSide, shortSide] : [shortSide, longSide],
    ),
    Match.exhaustive,
  );

const resolvePageSize = (
  pageSize: ImagePageSize,
  orientation: ImageOrientation,
  margin: number,
  imageWidth: number,
  imageHeight: number,
  dpi: number,
): readonly [number, number] =>
  Match.value(pageSize).pipe(
    Match.when("a4", () => orientFixed(A4_SHORT, A4_LONG, orientation, imageWidth, imageHeight)),
    Match.when("letter", () =>
      orientFixed(LETTER_SHORT, LETTER_LONG, orientation, imageWidth, imageHeight),
    ),
    Match.when("auto", (): readonly [number, number] => {
      const pointsWidth = (imageWidth * 72) / dpi;
      const pointsHeight = (imageHeight * 72) / dpi;
      const maxContent = MAX_PAGE_SIDE - margin * 2;
      const largest = Math.max(pointsWidth, pointsHeight);
      const scale = largest > maxContent ? maxContent / largest : 1;
      const width = pointsWidth * scale + margin * 2;
      const height = pointsHeight * scale + margin * 2;
      return Match.value(orientation).pipe(
        Match.when("auto", (): readonly [number, number] => [width, height]),
        Match.when("portrait", (): readonly [number, number] =>
          width > height ? [height, width] : [width, height],
        ),
        Match.when("landscape", (): readonly [number, number] =>
          width < height ? [height, width] : [width, height],
        ),
        Match.exhaustive,
      );
    }),
    Match.exhaustive,
  );

export const imagesToPdf = Effect.fn(function* (
  images: ImagesToPdfInput,
  options: ImagesToPdfOptions = {},
) {
  const validatedImages = yield* Schema.decodeUnknownEffect(ImagesToPdfInputSchema)(images).pipe(
    Effect.mapError(
      ({ issue }) => new ComposeError({ code: "invalidDocument", reason: formatIssue(issue) }),
    ),
  );
  const settings = yield* Schema.decodeUnknownEffect(ImagesToPdfOptionsSchema, {
    onExcessProperty: "error",
  })(options).pipe(
    Effect.mapError(
      ({ issue }) => new ComposeError({ code: "invalidDocument", reason: formatIssue(issue) }),
    ),
  );
  const pageSize = settings.pageSize ?? "a4";
  const orientation = settings.orientation ?? "auto";
  const margin = settings.margin ?? (pageSize === "auto" ? 0 : 24);
  const fit = settings.fit ?? "contain";
  const dpi = settings.dpi ?? 200;
  const quality = settings.quality ?? 85;
  const pages: ComposePage[] = [];
  for (const bytes of validatedImages) {
    const source = yield* photoSource(bytes);
    const { width: imageWidth, height: imageHeight } = yield* readImage(bytes);
    const [pageWidth, pageHeight] = resolvePageSize(
      pageSize,
      orientation,
      margin,
      imageWidth,
      imageHeight,
      dpi,
    );
    const contentWidth = pageWidth - margin * 2;
    const contentHeight = pageHeight - margin * 2;
    if (contentWidth <= 0 || contentHeight <= 0) {
      return yield* new ComposeError({
        code: "invalidDocument",
        reason: "Margin exceeds available page dimensions",
      });
    }
    pages.push(
      Page(
        [
          Photo(
            source,
            {
              fit,
              focus: { x: 0.5, y: 0.5 },
              dpi,
              quality,
            },
            { width: contentWidth, height: contentHeight },
          ),
        ],
        {
          size: [pageWidth, pageHeight],
          margins: margin,
        },
      ),
    );
  }
  return yield* compose(
    Document(...pages),
    settings.metadata === undefined ? {} : { metadata: settings.metadata },
  );
}, Traced.withSpan("imagesToPdf"));
