import { withFonts } from "./fonts.js";
import { observeCompose } from "./events.js";
import { Effect, Schema } from "effect";
import { invalidDocument, renderDecoded } from "./compose-decoded.js";
import { ComposeRuntime, composeSignatureBadge } from "./composition/runtime.js";
import type { ComposeRuntimeService } from "./composition/runtime.js";
import { DocumentSchema } from "./composition/schemas.js";
import type { ComposeDocument, ComposeOptions } from "./composition/schemas.js";

export * from "./compose-dsl.js";
export {
  ComposeError,
  ComposeErrorCode,
  composeErrorMessages,
  ComposeErrorMessagesSchema,
  PhotoFormat,
  ThemeSchema,
  detectPhotoFormat,
} from "./composition/config.js";
export type { ComposeErrorMessages, DitherMethod, Theme } from "./composition/config.js";
export {
  AttachmentRelationship,
  ComposeAttachment,
  ComposeFont as ComposeFontSchema,
  ComposeOptionsSchema,
  Conformance,
  DocumentSchema,
  BookMasterSchema,
  FirstPageSchema,
  PrintSafeSchema,
  LinkUri,
  ListMarker,
  PhotoAdjustments,
  PhotoFocus,
  PhotoPlacement,
  PhotoSource,
  StyleSchema,
  TextDecoration,
} from "./composition/schemas.js";
export type {
  ComposeDocument,
  ComposeFont,
  DitherArt,
  DitherSource,
  GlyphArt,
  GlyphMarks,
  ComposeNode,
  ComposeOptions,
  ComposePage,
  BookMaster,
  FirstPage,
  PrintSafe,
  Gradient,
  Inline,
  Matrix,
  PathCommand,
  PathSegment,
  ShapePaint,
  Style,
  TextStyle,
  VectorShape,
} from "./composition/schemas.js";
export { listLabel, rasterImage } from "./composition/encode.js";
export {
  LineGrid,
  noiseProfile,
  PathShape,
  PixelGrid,
  RadialTicks,
  RegistrationMarks,
  Rosette,
} from "./composition/patterns.js";

export { ComposeRuntime, composeSignatureBadge };
export type { ComposeRuntimeService };

export const composeWithRuntime = Effect.fn(function* (
  runtime: ComposeRuntimeService,
  document: ComposeDocument,
  options: ComposeOptions = {},
) {
  const tree = yield* Schema.decodeUnknownEffect(DocumentSchema, { onExcessProperty: "error" })(
    document,
  ).pipe(Effect.mapError(invalidDocument));
  return yield* renderDecoded(runtime, tree, options);
});

export const compose = Effect.fn(
  function* (document: ComposeDocument, options: ComposeOptions = {}) {
    return yield* composeWithRuntime(yield* ComposeRuntime, document, options);
  },
  (effect, _document, options?) => observeCompose(effect, "document", options?.conformance),
);

export const composeDocument = Effect.fn(function* (
  document: ComposeDocument,
  options: ComposeOptions = {},
) {
  return yield* compose(document, yield* withFonts(document, options));
});
