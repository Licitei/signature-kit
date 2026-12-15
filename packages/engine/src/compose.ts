import { withFonts } from "./fonts.js";
import { observeCompose } from "./events.js";
import { Effect, Schema, SchemaIssue } from "effect";
import { ComposeError } from "./composition/config.js";
import { ComposeRuntime, composeSignatureBadge, renderComposition } from "./composition/runtime.js";
import type { ComposeRuntimeService } from "./composition/runtime.js";
import { ComposeOptionsSchema, DocumentSchema } from "./composition/schemas.js";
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

const formatIssue = (issue: SchemaIssue.Issue) => SchemaIssue.makeFormatterDefault()(issue);

const invalidDocument = ({ issue }: Schema.SchemaError) =>
  new ComposeError({ code: "invalidDocument", reason: formatIssue(issue) });

const decodeDocument = (document: ComposeDocument) =>
  Schema.decodeUnknownEffect(DocumentSchema, { onExcessProperty: "error" })(document).pipe(
    Effect.mapError(invalidDocument),
  );

const decodeOptions = (options: ComposeOptions) =>
  Schema.decodeUnknownEffect(ComposeOptionsSchema, { onExcessProperty: "error" })(options).pipe(
    Effect.mapError(invalidDocument),
  );

const composeTrusted = Effect.fnUntraced(function* (
  runtime: ComposeRuntimeService,
  document: ComposeDocument,
  options: ComposeOptions,
) {
  const settings = yield* decodeOptions(options);
  return yield* renderComposition(runtime, document, settings, runtime.fonts);
});

export const composeWithRuntime = Effect.fn(function* (
  runtime: ComposeRuntimeService,
  document: ComposeDocument,
  options: ComposeOptions = {},
) {
  return yield* composeTrusted(runtime, yield* decodeDocument(document), options);
});

export const composeDecoded = Effect.fn("composeDecoded")(
  function* (document: ComposeDocument, options: ComposeOptions = {}) {
    return yield* composeTrusted(yield* ComposeRuntime, document, options);
  },
  (effect, _document, options?) => observeCompose(effect, "view", options?.conformance),
);

const composeDecodedAsDocument = Effect.fn(
  function* (document: ComposeDocument, options: ComposeOptions = {}) {
    return yield* composeTrusted(yield* ComposeRuntime, document, options);
  },
  (effect, _document, options?) => observeCompose(effect, "document", options?.conformance),
);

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

export const composeDecodedDocument = Effect.fn(function* (
  document: ComposeDocument,
  options: ComposeOptions = {},
) {
  return yield* composeDecodedAsDocument(document, yield* withFonts(document, options));
});
