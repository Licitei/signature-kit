import { Context, Effect, Layer, Schema } from "effect";
import { observeParser } from "../events.js";
import { ZipCreateOptionsSchema } from "./config.js";
import type { ParsersError, ZipCreateOptions } from "./config.js";
import { fetchWasmModule } from "./instance.js";
import { invalidOptions, makeParsersRun, moduleFailed, moduleTimedOut } from "./parsers-runtime.js";
import type { ParsersRun } from "./parsers-runtime.js";
import { decodeZipCreate, zipCreateRequest, ZipCreateEntry, zipParts } from "./zip.js";

const ZIP_CREATE = 5;

export const makeZipCreate = (run: ParsersRun) =>
  Effect.fn(
    function* (entries: ReadonlyArray<ZipCreateEntry>, options: ZipCreateOptions = {}) {
      const input = yield* Schema.decodeUnknownEffect(Schema.Array(ZipCreateEntry))(entries).pipe(
        Effect.mapError(invalidOptions("ZipCreateEntries")),
      );
      const validated = yield* Schema.decodeUnknownEffect(ZipCreateOptionsSchema)(options).pipe(
        Effect.mapError(invalidOptions("ZipCreateOptions")),
      );
      return yield* run(
        ZIP_CREATE,
        zipCreateRequest(input.map(zipParts), validated),
        decodeZipCreate,
      );
    },
    (effect, _entries, _options?) => observeParser(effect, "zip"),
  );

export class ParsersZip extends Context.Service<
  ParsersZip,
  { readonly zipCreate: ReturnType<typeof makeZipCreate> }
>()("@signature-kit/engine/ParsersZip") {}

export const parsersZipLayer = (
  load: Effect.Effect<WebAssembly.Module, ParsersError>,
): Layer.Layer<ParsersZip> =>
  Layer.effect(
    ParsersZip,
    Effect.gen(function* () {
      const run = yield* makeParsersRun(load);
      return ParsersZip.of({ zipCreate: makeZipCreate(run) });
    }),
  );

export const parsersZipBrowserLayer = parsersZipLayer(
  fetchWasmModule(new URL("./parsers.wasm", import.meta.url), moduleFailed, moduleTimedOut),
);
