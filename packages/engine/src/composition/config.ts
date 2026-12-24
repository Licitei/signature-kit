import { Schema, SchemaGetter } from "effect";
import { Locale } from "../locale.js";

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

export const pageSizes = { A4: [595.2756, 841.8898], Letter: [612, 792] } as const;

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

const ScaleStep = Schema.Finite.check(Schema.isBetween({ minimum: 0, maximum: 14400 }));
const TypeStep = ScaleStep.check(Schema.isGreaterThan(0));

export const ThemeTypeScaleSchema = Schema.Struct({
  caption: Schema.optional(TypeStep),
  small: Schema.optional(TypeStep),
  body: Schema.optional(TypeStep),
  subtitle: Schema.optional(TypeStep),
  title: Schema.optional(TypeStep),
  display: Schema.optional(TypeStep),
});
export type ThemeTypeScale = typeof ThemeTypeScaleSchema.Type;

export const ThemeSpaceScaleSchema = Schema.Struct({
  xs: Schema.optional(ScaleStep),
  sm: Schema.optional(ScaleStep),
  md: Schema.optional(ScaleStep),
  lg: Schema.optional(ScaleStep),
  xl: Schema.optional(ScaleStep),
  xxl: Schema.optional(ScaleStep),
});
export type ThemeSpaceScale = typeof ThemeSpaceScaleSchema.Type;

export const defaultTypeScale = {
  caption: 8,
  small: 9,
  body: 11,
  subtitle: 15,
  title: 24,
  display: 37,
} satisfies Record<keyof ThemeTypeScale, number>;

export const defaultSpaceScale = {
  xs: 4,
  sm: 8,
  md: 12,
  lg: 18,
  xl: 26,
  xxl: 40,
} satisfies Record<keyof ThemeSpaceScale, number>;

export const resolveTypeScale = (
  scale: ThemeTypeScale = {},
): Record<keyof ThemeTypeScale, number> => ({
  caption: scale.caption ?? defaultTypeScale.caption,
  small: scale.small ?? defaultTypeScale.small,
  body: scale.body ?? defaultTypeScale.body,
  subtitle: scale.subtitle ?? defaultTypeScale.subtitle,
  title: scale.title ?? defaultTypeScale.title,
  display: scale.display ?? defaultTypeScale.display,
});

export const resolveSpaceScale = (
  scale: ThemeSpaceScale = {},
): Record<keyof ThemeSpaceScale, number> => ({
  xs: scale.xs ?? defaultSpaceScale.xs,
  sm: scale.sm ?? defaultSpaceScale.sm,
  md: scale.md ?? defaultSpaceScale.md,
  lg: scale.lg ?? defaultSpaceScale.lg,
  xl: scale.xl ?? defaultSpaceScale.xl,
  xxl: scale.xxl ?? defaultSpaceScale.xxl,
});

export const ThemeSchema = Schema.Struct({
  accent: Schema.optional(Hex),
  fontFamily: Schema.optional(Schema.NonEmptyString),
  ink: Schema.optional(Hex),
  line: Schema.optional(Hex),
  muted: Schema.optional(Hex),
  paper: Schema.optional(Hex),
  tint: Schema.optional(Hex),
  white: Schema.optional(Hex),
  type: Schema.optional(ThemeTypeScaleSchema),
  space: Schema.optional(ThemeSpaceScaleSchema),
});
export type Theme = typeof ThemeSchema.Type;

export const composeLimits = {
  assetBytes: 64 * 1024 * 1024,
  requestBytes: 128 * 1024 * 1024,
  registryCapacity: 512,
  depth: 48,
  children: 100_000,
  items: 10_000,
} as const;

export const isArrayBufferBytes = (bytes: Uint8Array): bytes is Uint8Array<ArrayBuffer> =>
  Object.prototype.toString.call(bytes.buffer) === "[object ArrayBuffer]";

const isUint8Array = Schema.is(Schema.Uint8Array);

export const ArrayBufferBytes = Schema.declare(
  (value): value is Uint8Array<ArrayBuffer> => isUint8Array(value) && isArrayBufferBytes(value),
  { expected: "Uint8Array<ArrayBuffer>" },
);

export const isDedicatedBuffer = (bytes: Uint8Array): bytes is Uint8Array<ArrayBuffer> =>
  bytes.byteOffset === 0 &&
  bytes.byteLength === bytes.buffer.byteLength &&
  isArrayBufferBytes(bytes);

export const DedicatedBytes = Schema.Uint8Array.pipe(
  Schema.decode({
    decode: SchemaGetter.passthrough(),
    encode: SchemaGetter.transform((bytes: Uint8Array) =>
      isDedicatedBuffer(bytes) ? bytes : new Uint8Array(bytes),
    ),
  }),
);

export const ComposeErrorCode = Schema.Literals([
  "invalidDocument",
  "invalidFont",
  "assetLoadFailed",
  "assetLoadTimeout",
  "wasmFailed",
  "composeFailed",
  "unsupportedImage",
  "printEdgeExceeded",
  "printCoverageExceeded",
]);
export type ComposeErrorCode = (typeof ComposeErrorCode)["Type"];

export const ComposeErrorMessagesSchema = Schema.Record(
  Locale,
  Schema.Record(ComposeErrorCode, Schema.String),
);
export type ComposeErrorMessages = (typeof ComposeErrorMessagesSchema)["Type"];

export const composeErrorMessages = {
  "en-US": {
    invalidDocument: "The document is not a valid composition.",
    invalidFont: "A font is missing or cannot be used.",
    assetLoadFailed: "A compose asset could not be loaded.",
    assetLoadTimeout: "A compose asset did not load before the deadline.",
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
    assetLoadTimeout: "Um recurso da composição não terminou de carregar dentro do prazo.",
    wasmFailed: "O motor de composição falhou ao executar.",
    composeFailed: "Não foi possível compor o documento.",
    unsupportedImage: "O formato da imagem não é suportado.",
    printEdgeExceeded: "A arte de fundo ultrapassa a margem segura de impressão.",
    printCoverageExceeded:
      "A arte de fundo cobre tinta demais na área do texto para uma impressão segura.",
  },
} satisfies ComposeErrorMessages;

export const WasmLoadPhase = Schema.Literals(["fetch", "read", "compile"]);
export type WasmLoadPhase = typeof WasmLoadPhase.Type;

export class ComposeError extends Schema.TaggedError<
  ComposeError,
  { readonly brand: unique symbol }
>()("ComposeError", {
  code: ComposeErrorCode,
  reason: Schema.String,
  status: Schema.optional(Schema.Int),
  phase: Schema.optional(WasmLoadPhase),
}) {
  get message(): string {
    return this.reason;
  }
}
