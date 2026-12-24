import { Effect, Schema, SchemaIssue } from "effect";
import { ComposeError } from "./composition/config.js";
import { ComposeRuntime, renderComposition } from "./composition/runtime.js";
import type { ComposeRuntimeService } from "./composition/runtime.js";
import { ComposeOptionsSchema } from "./composition/schemas.js";
import type { ComposeDocument, ComposeOptions } from "./composition/schemas.js";
import { observeCompose } from "./events.js";
import { withFonts } from "./fonts.js";

const formatIssue = SchemaIssue.makeFormatterDefault();

export const invalidDocument = ({ issue }: Schema.SchemaError) =>
  new ComposeError({ code: "invalidDocument", reason: formatIssue(issue) });

export const renderDecoded = Effect.fnUntraced(function* (
  runtime: ComposeRuntimeService,
  document: ComposeDocument,
  options: ComposeOptions,
) {
  const settings = yield* Schema.decodeUnknownEffect(ComposeOptionsSchema, {
    onExcessProperty: "error",
  })(options).pipe(Effect.mapError(invalidDocument));
  return yield* renderComposition(runtime, document, settings, runtime.fonts);
});

export const composeDecoded = Effect.fn(function* (
  document: ComposeDocument,
  options: ComposeOptions,
  format: "document" | "view",
) {
  const settings = yield* withFonts(document, options);
  return yield* observeCompose(
    renderDecoded(yield* ComposeRuntime, document, settings),
    format,
    settings.conformance,
  );
});
