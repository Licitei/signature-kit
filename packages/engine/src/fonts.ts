import { Cache, Context, Duration, Effect, Exit, Layer } from "effect";
import type {
  ComposeDocument,
  ComposeFont,
  ComposeNode,
  ComposeOptions,
  TextStyle,
} from "./compose.js";
import type { ComposeError } from "./composition/config.js";
import { nearestFace } from "./composition/encode.js";
import { loadBytes } from "./composition/sources.js";
import type { ByteSource } from "./composition/sources.js";
import * as Traced from "./tracing.js";
export { httpResourceLoaderLayer, ResourceLoader } from "./composition/sources.js";
export type { HttpResourceLoaderOptions, ResourceLoaderService } from "./composition/sources.js";
export { defaultNetworkPolicyLayer, NetworkPolicy, networkPolicyLayer } from "./network-policy.js";
import type { FontFace } from "./contracts/fonts.js";
export { FontFace, FontFamily, FontFamilyName, ScriptFamily } from "./contracts/fonts.js";

export class FontLibrary extends Context.Service<
  FontLibrary,
  {
    readonly faces: ReadonlyArray<FontFace>;
    readonly load: (face: FontFace) => Effect.Effect<ComposeFont, ComposeError>;
  }
>()("@signature-kit/engine/FontLibrary") {}

const faceKey = ({ family, weight, style }: FontFace) => `${family}/${style}/${weight}`;

export const extendFontLibrary = (
  base: FontLibrary["Service"],
  extra: ReadonlyArray<ComposeFont>,
): FontLibrary["Service"] => {
  if (extra.length === 0) return base;
  const overrides = new Map<string, ComposeFont>();
  for (const font of extra) {
    overrides.set(faceKey({ family: font.family, weight: font.weight, style: font.style }), font);
  }
  const merged = new Map<string, FontFace>();
  for (const face of base.faces) merged.set(faceKey(face), face);
  for (const [key, font] of overrides) {
    merged.set(key, { family: font.family, weight: font.weight, style: font.style });
  }
  return FontLibrary.of({
    faces: Array.from(merged.values()),
    load: (face) => {
      const custom = overrides.get(faceKey(face));
      return custom !== undefined ? Effect.succeed(custom) : base.load(face);
    },
  });
};

export const withRegisteredFonts = (
  fonts: ReadonlyArray<ComposeFont>,
): Layer.Layer<FontLibrary, never, FontLibrary> =>
  Layer.effect(
    FontLibrary,
    Effect.gen(function* () {
      const base = yield* FontLibrary;
      return extendFontLibrary(base, fonts);
    }),
  );

type Wanted = {
  readonly family: string;
  readonly weight: number;
  readonly style: "normal" | "italic";
};

const facesOf = (
  node: ComposeNode,
  parent: TextStyle,
  found: Map<string, Wanted>,
  family: string,
): void => {
  const appearance: TextStyle = { ...parent, ...node.style };
  const note = (style: TextStyle) => {
    const face: Wanted = {
      family: style.family ?? family,
      weight: style.fontWeight ?? 400,
      style: style.fontStyle ?? "normal",
    };
    found.set(`${face.family}/${face.style}/${face.weight}`, face);
  };
  switch (node.kind) {
    case "text":
      for (const run of node.runs) {
        if (typeof run === "string") note(appearance);
        else if (run.kind === "span") note({ ...appearance, ...run.style });
        else if (
          run.kind === "pageNumber" ||
          run.kind === "totalPages" ||
          run.kind === "pageRef" ||
          run.kind === "leader"
        )
          note({ ...appearance, ...run.style });
        else if (run.kind === "footnote") {
          note({ ...appearance, ...run.style });
          for (const part of run.content)
            note({
              ...appearance,
              fontWeight: 400,
              fontStyle: "normal",
              ...(typeof part === "string" ? {} : part.style),
            });
        }
      }
      return;
    case "view":
    case "link":
    case "columns":
    case "layer":
    case "clip":
      for (const child of node.children) facesOf(child, appearance, found, family);
      return;
    case "table":
      for (const child of [...node.header, ...node.rows]) facesOf(child, appearance, found, family);
      return;
    case "list":
      note({ ...appearance, ...node.markerStyle });
      for (const child of node.items) facesOf(child, appearance, found, family);
      return;
    case "dither":
    case "glyphs": {
      const faces = [
        node.source.kind === "text" ? { fallback: family, face: node.source } : undefined,
        node.kind === "glyphs" &&
        (node.marks.kind === "characters" || node.marks.kind === "sequence")
          ? { fallback: "Plex Mono", face: node.marks }
          : undefined,
      ];
      for (const entry of faces) {
        if (entry !== undefined)
          note({ family: entry.face.family ?? entry.fallback, fontWeight: entry.face.fontWeight });
      }
      return;
    }
    case "math":
    case "diagram":
      note(appearance);
      return;
    case "plot":
      note(appearance);
      for (const axis of [node.left, node.bottom]) note({ ...appearance, ...axis.style });
      for (const label of node.labels) note({ ...appearance, ...label.style });
      return;
    case "image":
    case "photo":
    case "shape":
    case "drawing":
    case "anchor":
    case "rubric":
    case "pageBreak":
    case "mark":
    case "field":
    case "svg":
    case "code":
      return;
  }
};

export const fontsFor = Effect.fn(function* (
  document: ComposeDocument,
  options: Pick<ComposeOptions, "theme"> = {},
) {
  const library = yield* FontLibrary;
  const family = options.theme?.fontFamily ?? "Plex Sans";
  const found = new Map<string, Wanted>();
  for (const page of document.pages) {
    const roots = [
      page.header,
      page.footer,
      page.body,
      page.background,
      page.book?.rectoHeader,
      page.book?.versoHeader,
      page.firstPage?.header,
      page.firstPage?.footer,
      page.firstPage?.background,
    ];
    for (const root of roots)
      if (root !== undefined) facesOf(root, page.style ?? {}, found, family);
  }
  const wanted = new Map<string, FontFace>();
  for (const face of found.values()) {
    if (face.family === "Plex Sans") continue;
    const match = nearestFace(library.faces, face);
    if (match !== undefined) wanted.set(`${match.family}/${match.style}/${match.weight}`, match);
  }
  return yield* Effect.forEach(wanted.values(), library.load, { concurrency: "unbounded" });
}, Traced.withSpan("fontsFor"));

export const withFonts = Effect.fn(function* (
  document: ComposeDocument,
  options: ComposeOptions = {},
) {
  const fonts = yield* fontsFor(document, options);
  return { ...options, fonts: [...fonts, ...(options.fonts ?? [])] } satisfies ComposeOptions;
}, Traced.withSpan("withFonts"));

export type FontFamilyFace = {
  readonly weight: number;
  readonly style?: "normal" | "italic" | undefined;
  readonly src: ByteSource;
};

export type FontFamilyDefinition = {
  readonly family: string;
  readonly faces: ReadonlyArray<FontFamilyFace>;
};

export const loadFontFamily = Effect.fn(function* ({ family, faces }: FontFamilyDefinition) {
  const fonts: ReadonlyArray<ComposeFont> = yield* Effect.forEach(
    faces,
    ({ weight, style = "normal", src }) =>
      Effect.map(loadBytes(src), (bytes): ComposeFont => ({ family, weight, style, bytes })),
    { concurrency: "unbounded" },
  );
  return fonts;
}, Traced.withSpan("loadFontFamily"));

export const createFontFamily = Effect.fn(function* (definition: FontFamilyDefinition) {
  const cache = yield* Cache.makeWith(() => loadFontFamily(definition), {
    capacity: 1,
    timeToLive: (exit) => (Exit.isSuccess(exit) ? Duration.infinity : Duration.zero),
  });
  return { family: definition.family, load: Cache.get(cache, definition.family) };
}, Traced.withSpan("createFontFamily"));
