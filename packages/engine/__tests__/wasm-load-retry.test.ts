import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import { Effect, FileSystem, Layer, Path } from "effect";
import { Digest } from "effect/crypto";
import { Document, Page, Text, compose } from "../dist/compose.js";
import { ComposeError } from "../dist/composition/config.js";
import { compileCompose, makeComposeRuntime } from "../dist/composition/runtime.js";
import { makeCodecs } from "../dist/wasm/codecs.js";
import { PdfCoreError, PdfCoreErrorCodeValue, PdfCoreOperationValue } from "../dist/wasm/config.js";
import { makeLazyPdfCore } from "../dist/wasm/pdf-core.js";
import { compileBrowserModule, regularComposeFont } from "../dist/wasm/signing-browser.js";
import { pdfToolsUnavailableLayer, SigningPdfCore } from "../dist/wasm/pdf-signing-core.js";
import {
  Documents,
  PdfEngine,
  localRuntimeLayer,
  pdfEngineLayer,
  webCryptoLayer,
} from "../dist/engine.js";
import { PdfRevisions } from "../dist/engine-internals.js";
import { readFile } from "node:fs/promises";
import { createPages } from "../../../tooling/testing/fixtures/local/pdf.js";
import { localHttpServer } from "../../../tooling/testing/local-http.ts";
import { codecsFileLayer } from "../dist/wasm/file.js";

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
      Effect.flatMap(compileCompose),
    );
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const runtime = makeComposeRuntime(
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

const stagedSigningRuntime = Effect.fnUntraced(function* (delay: number) {
  const wasm = yield* Effect.promise(() =>
    readFile(new URL("../dist/wasm/signature-kit.wasm", import.meta.url)),
  );
  const published = { ready: false };
  const server = yield* localHttpServer(async () => {
    if (published.ready)
      return { status: 200, headers: { "content-type": "application/wasm" }, body: wasm };
    await new Promise((resolve) => setTimeout(resolve, delay));
    return { status: 503, body: "unavailable" };
  });
  const signingLayer = Layer.mergeAll(
    Layer.effect(
      SigningPdfCore,
      makeLazyPdfCore(compileBrowserModule(new URL("/signature-kit.wasm", server.baseUrl))),
    ),
    pdfToolsUnavailableLayer,
  );
  const layer = pdfEngineLayer.pipe(
    Layer.provideMerge(
      localRuntimeLayer().pipe(
        Layer.provideMerge(
          Layer.mergeAll(
            webCryptoLayer,
            codecsFileLayer.pipe(Layer.provide(NodeServices.layer)),
            signingLayer,
          ),
        ),
      ),
    ),
  );
  const moduleRequests = () =>
    server.requests.filter(({ pathname }) => pathname === "/signature-kit.wasm").length;
  const publish = Effect.sync(() => {
    published.ready = true;
  });
  return { layer, moduleRequests, publish };
});

it.effect("recovers a revision's signing session after a transient module load failure", () =>
  Effect.gen(function* () {
    const { layer, moduleRequests, publish } = yield* stagedSigningRuntime(0);
    yield* Effect.gen(function* () {
      const documents = yield* Documents;
      const revisions = yield* PdfRevisions;
      const revision = yield* documents.open(createPages(1));
      const unavailable = yield* Effect.flip(
        revisions.withRevision(revision, ({ signing }) => signing),
      );
      expect(unavailable).toMatchObject({
        code: "pdfReadFailed",
        pdfCode: PdfCoreErrorCodeValue.wasmLoadFailed,
      });
      yield* publish;
      const { fields } = yield* revisions.withRevision(revision, (source) => source.fields);
      expect(fields).toEqual([]);

      const malformed = yield* documents.open(new TextEncoder().encode("not a pdf document"));
      const broken = revisions.withRevision(malformed, ({ fields }) => Effect.flip(fields));
      const first = yield* broken;
      expect(first.pdfCode).not.toBe(PdfCoreErrorCodeValue.wasmLoadFailed);
      expect(yield* broken).toBe(first);
      expect(moduleRequests()).toBe(2);
    }).pipe(Effect.provide(layer));
  }).pipe(Effect.scoped),
);

it.effect("shares one inspection attempt across concurrent inspects of a handle", () =>
  Effect.gen(function* () {
    const { layer, moduleRequests, publish } = yield* stagedSigningRuntime(100);
    yield* Effect.gen(function* () {
      const documents = yield* Documents;
      const pdf = yield* PdfEngine;
      const { handle } = yield* documents.open(createPages(2));
      const failures = yield* Effect.forEach(
        Array.from({ length: 8 }, () => handle),
        (target) => Effect.flip(pdf.inspect(target)),
        { concurrency: "unbounded" },
      );
      for (const failure of failures)
        expect(failure).toMatchObject({
          code: "pdfInspectFailed",
          pdfCode: PdfCoreErrorCodeValue.wasmLoadFailed,
        });
      expect(moduleRequests()).toBe(1);
      yield* publish;
      expect((yield* pdf.inspect(handle)).pageCount).toBe(2);
      expect(moduleRequests()).toBe(2);
    }).pipe(Effect.provide(layer));
  }).pipe(Effect.scoped),
);
