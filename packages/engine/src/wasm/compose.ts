import { Effect, FileSystem, Layer, Path } from "effect";
import { ComposeError } from "../composition/config.js";
import {
  fetchComposeFont,
  instantiateCompose,
  instantiateComposeBytes,
  makeComposeRuntime,
} from "../composition/runtime.js";
import type { BundledFontSpec } from "../composition/runtime.js";
import { regularComposeFont } from "./signing-browser.js";

export { ComposeRuntime } from "../composition/runtime.js";
export { composeFromModuleLayer } from "./signing-browser.js";

const wasm = new URL("./compose.wasm", import.meta.url);
const fullWasm = new URL("./compose-full.wasm", import.meta.url);
const artWasm = new URL("./compose-art.wasm", import.meta.url);

const otherFonts: ReadonlyArray<BundledFontSpec> = [
  { weight: 500, style: "normal", url: new URL("./IBMPlexSans-Medium.ttf", import.meta.url) },
  { weight: 700, style: "normal", url: new URL("./IBMPlexSans-Bold.ttf", import.meta.url) },
  { weight: 400, style: "italic", url: new URL("./IBMPlexSans-Italic.otf", import.meta.url) },
];

const fetchEngine = (url: URL, name: string) =>
  Effect.tryPromise({
    try: async (signal) => {
      const response = await fetch(url, { signal });
      return response.ok ? response.arrayBuffer() : Promise.reject(response.status);
    },
    catch: () => new ComposeError({ code: "assetLoadFailed", reason: `Could not load ${name}` }),
  }).pipe(Effect.flatMap(instantiateComposeBytes));

export const composeModuleLayer = (module: WebAssembly.Module) => {
  const load = instantiateCompose(() => WebAssembly.instantiate(module));
  return makeComposeRuntime(load, load, load);
};

export const composeBrowserLayer = makeComposeRuntime(
  fetchEngine(wasm, "compose.wasm"),
  fetchEngine(fullWasm, "compose-full.wasm"),
  fetchEngine(artWasm, "compose-art.wasm"),
  fetchComposeFont,
  regularComposeFont,
  otherFonts,
  "browser",
);

export const composeFileLayer = Layer.unwrap(
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const readEngine = (url: URL, name: string) =>
      path.fromFileUrl(url).pipe(
        Effect.flatMap((location) => fs.readFile(location)),
        Effect.map((bytes) => new Uint8Array(bytes)),
        Effect.mapError(
          () => new ComposeError({ code: "assetLoadFailed", reason: `Could not read ${name}` }),
        ),
        Effect.flatMap(instantiateComposeBytes),
      );
    return makeComposeRuntime(
      readEngine(wasm, "compose.wasm"),
      readEngine(fullWasm, "compose-full.wasm"),
      readEngine(artWasm, "compose-art.wasm"),
      (font) =>
        path.fromFileUrl(font).pipe(
          Effect.flatMap(fs.readFile),
          Effect.mapError(
            () =>
              new ComposeError({
                code: "assetLoadFailed",
                reason: "Could not read a bundled font",
              }),
          ),
        ),
      regularComposeFont,
      otherFonts,
      "file",
    );
  }),
);
