import { Cache, Duration, Effect, Exit, FileSystem, Layer, Path } from "effect";
import { ComposeError } from "../composition/config.js";
import { FontLibrary } from "../fonts.js";
import type { FontFace } from "../fonts.js";
import { fetchAssetBytes } from "./instance.js";

const bundled = [
  {
    family: "Plex Sans",
    weight: 400,
    style: "normal",
    url: new URL("./IBMPlexSans-Regular.ttf", import.meta.url),
  },
  {
    family: "Plex Sans",
    weight: 500,
    style: "normal",
    url: new URL("./IBMPlexSans-Medium.ttf", import.meta.url),
  },
  {
    family: "Plex Sans",
    weight: 700,
    style: "normal",
    url: new URL("./IBMPlexSans-Bold.ttf", import.meta.url),
  },
  {
    family: "Plex Sans",
    weight: 400,
    style: "italic",
    url: new URL("./IBMPlexSans-Italic.otf", import.meta.url),
  },
  {
    family: "Plex Serif",
    weight: 400,
    style: "normal",
    url: new URL("./IBMPlexSerif-Regular.ttf", import.meta.url),
  },
  {
    family: "Plex Serif",
    weight: 500,
    style: "normal",
    url: new URL("./IBMPlexSerif-Medium.ttf", import.meta.url),
  },
  {
    family: "Plex Serif",
    weight: 600,
    style: "normal",
    url: new URL("./IBMPlexSerif-SemiBold.ttf", import.meta.url),
  },
  {
    family: "Plex Serif",
    weight: 700,
    style: "normal",
    url: new URL("./IBMPlexSerif-Bold.ttf", import.meta.url),
  },
  {
    family: "Plex Serif",
    weight: 400,
    style: "italic",
    url: new URL("./IBMPlexSerif-Italic.ttf", import.meta.url),
  },
  {
    family: "Plex Mono",
    weight: 400,
    style: "normal",
    url: new URL("./IBMPlexMono-Regular.ttf", import.meta.url),
  },
  {
    family: "Plex Mono",
    weight: 700,
    style: "normal",
    url: new URL("./IBMPlexMono-Bold.ttf", import.meta.url),
  },
  {
    family: "Geist",
    weight: 400,
    style: "normal",
    url: new URL("./Geist-Regular.ttf", import.meta.url),
  },
  {
    family: "Geist",
    weight: 500,
    style: "normal",
    url: new URL("./Geist-Medium.ttf", import.meta.url),
  },
  {
    family: "Geist",
    weight: 600,
    style: "normal",
    url: new URL("./Geist-SemiBold.ttf", import.meta.url),
  },
  {
    family: "Geist",
    weight: 700,
    style: "normal",
    url: new URL("./Geist-Bold.ttf", import.meta.url),
  },
  {
    family: "Geist",
    weight: 400,
    style: "italic",
    url: new URL("./Geist-Italic.ttf", import.meta.url),
  },
  {
    family: "Sacramento",
    weight: 400,
    style: "normal",
    url: new URL("./Sacramento-Regular.ttf", import.meta.url),
  },
  {
    family: "Mr Dafoe",
    weight: 400,
    style: "normal",
    url: new URL("./MrDafoe-Regular.ttf", import.meta.url),
  },
] satisfies ReadonlyArray<FontFace & { readonly url: URL }>;

const keyOf = (face: FontFace) => `${face.family}/${face.style}/${face.weight}`;

const make = (read: (url: URL) => Effect.Effect<Uint8Array, ComposeError>) =>
  Layer.effect(
    FontLibrary,
    Effect.gen(function* () {
      const urls = new Map(bundled.map((face) => [keyOf(face), face]));
      const cache = yield* Cache.makeWith(
        (key: string) => {
          const face = urls.get(key);
          return face === undefined
            ? Effect.fail(
                new ComposeError({ code: "invalidFont", reason: `No bundled font face ${key}` }),
              )
            : read(face.url).pipe(
                Effect.map((bytes) => ({
                  family: face.family,
                  weight: face.weight,
                  style: face.style,
                  bytes,
                })),
              );
        },
        {
          capacity: bundled.length,
          timeToLive: (exit) => (Exit.isSuccess(exit) ? Duration.infinity : Duration.zero),
        },
      );
      return FontLibrary.of({
        faces: bundled.map(({ family, weight, style }) => ({ family, weight, style })),
        load: (face) => Cache.get(cache, keyOf(face)),
      });
    }),
  );

export const fontLibraryBrowserLayer = make((url) =>
  fetchAssetBytes(
    url,
    (phase, status) =>
      new ComposeError({
        code: "assetLoadFailed",
        reason: "Could not load a bundled font",
        status,
        phase,
      }),
    () =>
      new ComposeError({
        code: "assetLoadTimeout",
        reason: "Timed out loading a bundled font",
        phase: "fetch",
      }),
  ),
);

export const fontLibraryFileLayer = Layer.unwrap(
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    return make((url) =>
      path.fromFileUrl(url).pipe(
        Effect.flatMap(fs.readFile),
        Effect.mapError(
          () =>
            new ComposeError({ code: "assetLoadFailed", reason: "Could not read a bundled font" }),
        ),
      ),
    );
  }),
);
