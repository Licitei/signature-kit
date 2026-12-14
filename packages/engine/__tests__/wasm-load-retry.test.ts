import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import { Effect, FileSystem, Layer, Path } from "effect";
import { Digest } from "effect/crypto";
import { Document, Page, Text, compose } from "../dist/compose.js";
import { ComposeError } from "../dist/composition/config.js";
import { instantiateComposeBytes, makeComposeRuntime } from "../dist/composition/runtime.js";
import { makeCodecs } from "../dist/wasm/codecs.js";
import { PdfCoreError, PdfCoreErrorCodeValue, PdfCoreOperationValue } from "../dist/wasm/config.js";
import { makeLazyPdfCore } from "../dist/wasm/pdf-core.js";
import { regularComposeFont } from "../dist/wasm/signing-browser.js";

const built = (name: string) => new URL(`../dist/wasm/${name}`, import.meta.url);

const staged = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const directory = yield* fs.makeTempDirectoryScoped();
  const target = (name: string) => path.join(directory, name);
  const publish = Effect.fnUntraced(function* (name: string) {
    yield* fs.copyFile(yield* path.fromFileUrl(built(name)), target(name));
  });
  const read = (name: string) =>
    fs.readFile(target(name)).pipe(Effect.map((bytes) => new Uint8Array(bytes)));
  return { publish, read };
});

const missing = () =>
  new PdfCoreError({
    code: PdfCoreErrorCodeValue.wasmLoadFailed,
    operation: PdfCoreOperationValue.load,
    reason: "The staged module is not published yet.",
  });

const moduleFrom = (bytes: Uint8Array) =>
  Effect.tryPromise({
    try: () => WebAssembly.compile(new Uint8Array(bytes)),
    catch: missing,
  });

it.effect("recovers PDF core and codecs loads after a transient failure", () =>
  Effect.gen(function* () {
    const { publish, read } = yield* staged;
    const load = (name: string) =>
      read(name).pipe(Effect.mapError(missing), Effect.flatMap(moduleFrom));
    const core = yield* makeLazyPdfCore(load("signature-kit.wasm"));
    const codecs = yield* makeCodecs(load("codecs.wasm"));
    expect((yield* Effect.flip(core)).code).toBe(PdfCoreErrorCodeValue.wasmLoadFailed);
    expect((yield* Effect.flip(codecs.load)).code).toBe(PdfCoreErrorCodeValue.wasmLoadFailed);
    yield* publish("signature-kit.wasm");
    yield* publish("codecs.wasm");
    const [first, second] = yield* Effect.all([core, core], { concurrency: 2 });
    expect(second).toBe(first);
    yield* codecs.load;
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect("recovers the compose engine after a transient failure", () =>
  Effect.gen(function* () {
    const { publish, read } = yield* staged;
    const engine = read("compose.wasm").pipe(
      Effect.mapError(() => new ComposeError({ code: "assetLoadFailed", reason: "missing" })),
      Effect.flatMap(instantiateComposeBytes),
    );
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const runtime = makeComposeRuntime(
      engine,
      engine,
      engine,
      (url) =>
        path.fromFileUrl(url).pipe(
          Effect.flatMap(fs.readFile),
          Effect.mapError(() => new ComposeError({ code: "assetLoadFailed", reason: "font" })),
        ),
      regularComposeFont,
      [],
      "file",
    );
    yield* Effect.gen(function* () {
      const document = Document(Page([Text("Proposta")]));
      expect((yield* Effect.flip(compose(document))).code).toBe("assetLoadFailed");
      yield* publish("compose.wasm");
      expect((yield* compose(document)).byteLength).toBeGreaterThan(0);
    }).pipe(Effect.provide(runtime.pipe(Layer.provide(Digest.layerWebCrypto))));
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);
