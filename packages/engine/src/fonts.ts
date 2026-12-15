import { Cache, Context, Duration, Effect, Exit, Schema } from "effect";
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
export { httpResourceLoaderLayer, ResourceLoader } from "./composition/sources.js";
export type { HttpResourceLoaderOptions, ResourceLoaderService } from "./composition/sources.js";
export { NetworkPolicy, networkPolicyLayer } from "./network-policy.js";

export const FontFamily = Schema.Literals(["Plex Sans", "Plex Serif", "Plex Mono", "Geist"]);
export type FontFamily = typeof FontFamily.Type;

export const ScriptFamily = Schema.Literals(["Sacramento", "Mr Dafoe"]);
export type ScriptFamily = typeof ScriptFamily.Type;

export const FontFace = Schema.Struct({
  family: Schema.Union([FontFamily, ScriptFamily]),
  weight: Schema.Int.check(Schema.isBetween({ minimum: 100, maximum: 900 })),
  style: Schema.Literals(["normal", "italic"]),
});
export type FontFace = typeof FontFace.Type;

export class FontLibrary extends Context.Service<
  FontLibrary,
  {
    readonly faces: ReadonlyArray<FontFace>;
    readonly load: (face: FontFace) => Effect.Effect<ComposeFont, ComposeError>;
  }
>()("@signature-kit/engine/FontLibrary") {}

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

export const fontsFor = Effect.fn("fontsFor")(function* (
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
});

export const withFonts = Effect.fn("withFonts")(function* (
  document: ComposeDocument,
  options: ComposeOptions = {},
) {
  const fonts = yield* fontsFor(document, options);
  return { ...options, fonts: [...fonts, ...(options.fonts ?? [])] } satisfies ComposeOptions;
});

export type FontFamilyFace = {
  readonly weight: number;
  readonly style?: "normal" | "italic" | undefined;
  readonly src: ByteSource;
};

export type FontFamilyDefinition = {
  readonly family: string;
  readonly faces: ReadonlyArray<FontFamilyFace>;
};

export const loadFontFamily = Effect.fn("loadFontFamily")(function* ({
  family,
  faces,
}: FontFamilyDefinition) {
  const fonts: ReadonlyArray<ComposeFont> = yield* Effect.forEach(
    faces,
    ({ weight, style = "normal", src }) =>
      Effect.map(loadBytes(src), (bytes): ComposeFont => ({ family, weight, style, bytes })),
    { concurrency: "unbounded" },
  );
  return fonts;
});

export const createFontFamily = Effect.fn("createFontFamily")(function* (
  definition: FontFamilyDefinition,
) {
  const cache = yield* Cache.makeWith(() => loadFontFamily(definition), {
    capacity: 1,
    timeToLive: (exit) => (Exit.isSuccess(exit) ? Duration.infinity : Duration.zero),
  });
  return { family: definition.family, load: Cache.get(cache, definition.family) };
});
