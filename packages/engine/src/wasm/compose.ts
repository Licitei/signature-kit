import { Effect, FileSystem, Layer, Path } from "effect";
import { ComposeError } from "../composition/config.js";
import { fetchComposeFont, makeComposeRuntime } from "../composition/runtime.js";
import type { BundledFontSpec } from "../composition/runtime.js";
import { WasmModules, wasmModulesLayer } from "./instance.js";
import type { WasmModulesService } from "./instance.js";
import { regularComposeFont } from "./signing-browser.js";

export { ComposeRuntime } from "../composition/runtime.js";
export { composeFromModuleLayer } from "./signing-browser.js";

const wasm = new URL("./compose.wasm", import.meta.url);
const artWasm = new URL("./compose-art.wasm", import.meta.url);

const otherFonts: ReadonlyArray<BundledFontSpec> = [
  { weight: 500, style: "normal", url: new URL("./IBMPlexSans-Medium.ttf", import.meta.url) },
  { weight: 700, style: "normal", url: new URL("./IBMPlexSans-Bold.ttf", import.meta.url) },
  { weight: 400, style: "italic", url: new URL("./IBMPlexSans-Italic.otf", import.meta.url) },
];

const fetchEngine = (modules: WasmModulesService, url: URL, name: string) =>
  modules
    .fetch(url)
    .pipe(
      Effect.mapError(
        () => new ComposeError({ code: "assetLoadFailed", reason: `Could not load ${name}` }),
      ),
    );

export const composeModuleLayer = (module: WebAssembly.Module) => {
  const load = Effect.succeed(module);
  return makeComposeRuntime(load, load);
};

export const composeBrowserLayer = Layer.unwrap(
  Effect.gen(function* () {
    const modules = yield* WasmModules;
    return makeComposeRuntime(
      fetchEngine(modules, wasm, "compose.wasm"),
      fetchEngine(modules, artWasm, "compose-art.wasm"),
      fetchComposeFont,
      regularComposeFont,
      otherFonts,
      "browser",
    );
  }),
).pipe(Layer.provide(wasmModulesLayer));

export const composeFileLayer = Layer.unwrap(
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const modules = yield* WasmModules;
    const readEngine = (url: URL, name: string) =>
      modules
        .file(fs, path, url)
        .pipe(
          Effect.mapError(
            () => new ComposeError({ code: "assetLoadFailed", reason: `Could not read ${name}` }),
          ),
        );
    return makeComposeRuntime(
      readEngine(wasm, "compose.wasm"),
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
).pipe(Layer.provide(wasmModulesLayer));
