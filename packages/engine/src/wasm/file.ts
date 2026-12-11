import { Effect, FileSystem, Layer, Path } from "effect";

import { codecsLayer } from "./codecs.js";
import type { Codecs } from "./codecs.js";
import { PdfCoreError, PdfCoreErrorCodeValue, PdfCoreOperationValue } from "./config.js";
import { PdfCore, makePdfCore } from "./pdf-core.js";
import type { PdfCoreRangeSource } from "./pdf-core.js";

const readFileWasmModule = (
  fileSystem: FileSystem.FileSystem,
  path: Path.Path,
  url: URL,
  label: string,
) =>
  path.fromFileUrl(url).pipe(
    Effect.mapError(
      () =>
        new PdfCoreError({
          code: PdfCoreErrorCodeValue.wasmLoadFailed,
          operation: PdfCoreOperationValue.load,
          reason: `The ${label} WebAssembly location is not a file URL.`,
        }),
    ),
    Effect.flatMap((location) =>
      fileSystem.readFile(location).pipe(
        Effect.mapError(
          () =>
            new PdfCoreError({
              code: PdfCoreErrorCodeValue.wasmLoadFailed,
              operation: PdfCoreOperationValue.load,
              reason: `The ${label} WebAssembly module could not be read.`,
            }),
        ),
      ),
    ),
    Effect.flatMap((bytes) =>
      Effect.tryPromise({
        try: () => WebAssembly.compile(new Uint8Array(bytes)),
        catch: () =>
          new PdfCoreError({
            code: PdfCoreErrorCodeValue.wasmLoadFailed,
            operation: PdfCoreOperationValue.load,
            reason: `The ${label} WebAssembly module could not be compiled.`,
          }),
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
      fileSystem,
      path,
      new URL("./signature-kit.wasm", import.meta.url),
      "PDF core",
    );
    return yield* makePdfCore(module);
  }),
);

export const codecsFileLayer: Layer.Layer<Codecs, never, FileSystem.FileSystem | Path.Path> =
  Layer.unwrap(
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      return codecsLayer(
        readFileWasmModule(fileSystem, path, new URL("./codecs.wasm", import.meta.url), "codecs"),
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
      let total = 0;
      while (total < length) {
        const count = yield* file
          .read(bytes.subarray(total), { position: BigInt(offset + total) })
          .pipe(
            Effect.mapError(
              () =>
                new PdfCoreError({
                  code: PdfCoreErrorCodeValue.rangeReadFailed,
                  operation: PdfCoreOperationValue.readRange,
                  reason: `The PDF file could not read ${length} bytes at offset ${offset}.`,
                }),
            ),
          );
        if (count === 0) {
          break;
        }
        total += count;
      }
      return bytes.subarray(0, total);
    }),
  } satisfies PdfCoreRangeSource;
});
