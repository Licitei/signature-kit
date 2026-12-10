import { Context, Effect } from "effect";
import type { ComposeError } from "./config.js";
import { encodeComposition } from "./encode.js";
import type { ComposeDocument, ComposeFont, ComposeOptions } from "./schemas.js";

export class ComposeRuntime extends Context.Service<
  ComposeRuntime,
  {
    readonly fonts: Effect.Effect<readonly ComposeFont[], ComposeError>;
    readonly badgeFonts?: Effect.Effect<readonly ComposeFont[], ComposeError>;
    readonly prewarmBadge?: Effect.Effect<void, ComposeError>;
    readonly render: (
      input: Effect.Success<ReturnType<typeof encodeComposition>>,
    ) => Effect.Effect<Uint8Array, ComposeError>;
  }
>()("@signature-kit/engine/ComposeRuntime") {}

export type ComposeRuntimeService = Context.Service.Shape<typeof ComposeRuntime>;

export const renderComposition = Effect.fnUntraced(function* (
  runtime: ComposeRuntimeService,
  document: ComposeDocument,
  options: ComposeOptions,
  fonts: ComposeRuntimeService["fonts"],
) {
  const input = yield* encodeComposition(document, yield* fonts, options);
  return yield* runtime.render(input);
});

export const composeSignatureBadge = (
  runtime: ComposeRuntimeService,
  document: ComposeDocument,
  options: Pick<ComposeOptions, "theme">,
) => renderComposition(runtime, document, options, runtime.badgeFonts ?? runtime.fonts);
