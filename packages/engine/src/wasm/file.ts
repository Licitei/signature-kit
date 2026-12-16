import { Effect, FileSystem, Layer, Path } from "effect";

import { codecsLayer } from "./codecs.js";
import type { Codecs } from "./codecs.js";
import { PdfCoreError, PdfCoreErrorCodeValue, PdfCoreOperationValue } from "./config.js";
import { makeWasmModuleCache } from "./instance.js";
import type { WasmModuleCache } from "./instance.js";
import { PdfCore, pooledPdfCore } from "./pdf-core.js";
import type { PdfCoreRangeSource } from "./pdf-core.js";

const readFileWasmModule = (
  modules: WasmModuleCache,
  fileSystem: FileSystem.FileSystem,
  path: Path.Path,
  url: URL,
  label: string,
) =>
  modules.file(fileSystem, path, url).pipe(
    Effect.mapError(
      (stage) =>
        new PdfCoreError({
          code: PdfCoreErrorCodeValue.wasmLoadFailed,
          operation: PdfCoreOperationValue.load,
          reason:
            stage === "location"
              ? `The ${label} WebAssembly location is not a file URL.`
              : stage === "read"
                ? `The ${label} WebAssembly module could not be read.`
                : `The ${label} WebAssembly module could not be compiled.`,
        }),
    ),
  );

export const pdfCoreFileLayer: Layer.Layer<
  PdfCore,
  PdfCoreError,
  FileSystem.FileSystem | Path.Path
> = Layer.effect(
  PdfCore,
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const module = yield* readFileWasmModule(
      yield* makeWasmModuleCache,
      fileSystem,
      path,
      new URL("./signature-kit.wasm", import.meta.url),
      "PDF core",
    );
    return yield* pooledPdfCore(Effect.succeed(module));
  }),
);

export const codecsFileLayer: Layer.Layer<Codecs, never, FileSystem.FileSystem | Path.Path> =
  Layer.unwrap(
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const modules = yield* makeWasmModuleCache;
      return codecsLayer(
        readFileWasmModule(
          modules,
          fileSystem,
          path,
          new URL("./codecs.wasm", import.meta.url),
          "codecs",
        ),
      );
    }),
  );

export const pdfCoreFileSource = Effect.fn(function* (location: string) {
  const fileSystem = yield* FileSystem.FileSystem;
  const file = yield* fileSystem.open(location, { flag: "r" }).pipe(
    Effect.mapError(
      () =>
        new PdfCoreError({
          code: PdfCoreErrorCodeValue.rangeReadFailed,
          operation: PdfCoreOperationValue.openLazy,
          reason: "The PDF file could not be opened.",
        }),
    ),
  );
  const info = yield* file.stat.pipe(
    Effect.mapError(
      () =>
        new PdfCoreError({
          code: PdfCoreErrorCodeValue.rangeReadFailed,
          operation: PdfCoreOperationValue.openLazy,
          reason: "The PDF file size could not be read.",
        }),
    ),
  );
  return {
    size: Number(info.size),
    read: Effect.fn(function* (offset: number, length: number) {
      const bytes = new Uint8Array(length);
      const readFrom = (total: number): Effect.Effect<Uint8Array, PdfCoreError> =>
        total >= length
          ? Effect.succeed(bytes.subarray(0, total))
          : file.read(bytes.subarray(total), { position: BigInt(offset + total) }).pipe(
              Effect.mapError(
                () =>
                  new PdfCoreError({
                    code: PdfCoreErrorCodeValue.rangeReadFailed,
                    operation: PdfCoreOperationValue.readRange,
                    reason: `The PDF file could not read ${length} bytes at offset ${offset}.`,
                  }),
              ),
              Effect.flatMap((count) =>
                count === 0
                  ? Effect.succeed(bytes.subarray(0, total))
                  : readFrom(total + Number(count)),
              ),
            );
      return yield* readFrom(0);
    }),
  } satisfies PdfCoreRangeSource;
});
