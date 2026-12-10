import { Schema } from "effect";

export const Hex = Schema.String.check(Schema.isPattern(/^#[a-fA-F0-9]{6}$/));

export const BlendMode = Schema.Literals([
  "normal",
  "multiply",
  "screen",
  "overlay",
  "darken",
  "lighten",
]);

export const DitherMethod = Schema.Literals([
  "bayer2",
  "bayer4",
  "bayer8",
  "blueNoise",
  "floydSteinberg",
  "atkinson",
  "halftoneDots",
  "halftoneLines",
]);
export type DitherMethod = typeof DitherMethod.Type;

const startsWith = (bytes: Uint8Array, signature: readonly number[], offset = 0) =>
  signature.every((value, index) => bytes[offset + index] === value);

export const PhotoFormat = Schema.Literals(["jpeg", "png", "webp"]);
export type PhotoFormat = typeof PhotoFormat.Type;

export const detectPhotoFormat = (bytes: Uint8Array): PhotoFormat | undefined =>
  startsWith(bytes, [0xff, 0xd8, 0xff])
    ? "jpeg"
    : startsWith(bytes, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
      ? "png"
      : startsWith(bytes, [0x52, 0x49, 0x46, 0x46]) &&
          startsWith(bytes, [0x57, 0x45, 0x42, 0x50], 8)
        ? "webp"
        : undefined;

export const ThemeSchema = Schema.Struct({
  accent: Schema.optional(Hex),
  fontFamily: Schema.optional(Schema.NonEmptyString),
  ink: Schema.optional(Hex),
  line: Schema.optional(Hex),
  muted: Schema.optional(Hex),
  paper: Schema.optional(Hex),
  tint: Schema.optional(Hex),
  white: Schema.optional(Hex),
});
export type Theme = typeof ThemeSchema.Type;

export const ComposeErrorCode = Schema.Literals([
  "invalidDocument",
  "invalidFont",
  "assetLoadFailed",
  "wasmFailed",
  "composeFailed",
  "unsupportedImage",
  "printEdgeExceeded",
  "printCoverageExceeded",
]);
export type ComposeErrorCode = (typeof ComposeErrorCode)["Type"];

export const ComposeErrorMessageLocale = Schema.Literals(["en-US", "pt-BR"]);
export type ComposeErrorMessageLocale = (typeof ComposeErrorMessageLocale)["Type"];
export const ComposeErrorMessagesSchema = Schema.Record(
  ComposeErrorMessageLocale,
  Schema.Record(ComposeErrorCode, Schema.String),
);
export type ComposeErrorMessages = (typeof ComposeErrorMessagesSchema)["Type"];

export const composeErrorMessages = {
  "en-US": {
    invalidDocument: "The document is not a valid composition.",
    invalidFont: "A font is missing or cannot be used.",
    assetLoadFailed: "A compose asset could not be loaded.",
    wasmFailed: "The compose engine failed to run.",
    composeFailed: "The document could not be composed.",
    unsupportedImage: "The image format is not supported.",
    printEdgeExceeded: "Background art extends beyond the print-safe edge.",
    printCoverageExceeded: "Background art inks too much of the page body to print safely.",
  },
  "pt-BR": {
    invalidDocument: "O documento não é uma composição válida.",
    invalidFont: "Uma fonte está ausente ou não pode ser usada.",
    assetLoadFailed: "Não foi possível carregar um recurso da composição.",
    wasmFailed: "O motor de composição falhou ao executar.",
    composeFailed: "Não foi possível compor o documento.",
    unsupportedImage: "O formato da imagem não é suportado.",
    printEdgeExceeded: "A arte de fundo ultrapassa a margem segura de impressão.",
    printCoverageExceeded:
      "A arte de fundo cobre tinta demais na área do texto para uma impressão segura.",
  },
} satisfies ComposeErrorMessages;

export class ComposeError extends Schema.TaggedError<
  ComposeError,
  { readonly brand: unique symbol }
>()("ComposeError", {
  code: ComposeErrorCode,
  reason: Schema.String,
  status: Schema.optional(Schema.Int),
}) {
  get message(): string {
    return this.reason;
  }
}
