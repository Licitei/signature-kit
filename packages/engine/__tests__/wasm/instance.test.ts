import { createServer } from "node:http";
import type { Server } from "node:http";
import { fileURLToPath } from "node:url";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import binaryen from "binaryen";
import {
  Cause,
  Deferred,
  Effect,
  Exit,
  Fiber,
  FileSystem,
  Layer,
  MutableRef,
  Path,
  Redacted,
  Schema,
} from "effect";
import { TestClock } from "effect/testing";
import { describe } from "vitest";
import { Codecs, makeCodecs } from "../../dist/wasm/codecs.js";
import {
  PdfCoreError,
  PdfCoreErrorCodeValue,
  PdfCoreOperationValue,
} from "../../dist/wasm/config.js";
import { codecsFileLayer } from "../../dist/wasm/file.js";
import { ComposeError } from "../../dist/composition/config.js";
import {
  fetchAssetBytes,
  readWasmModule,
  wasmInstanceRef,
  withWasmInstance,
} from "../../dist/wasm/instance.js";
import { nodeFileSystemLayer } from "../../dist/wasm/node.js";
import { backgroundLoader, compileBrowserModule } from "../../dist/wasm/signing-browser.js";
import { localHttpServer } from "../../../../tooling/testing/local-http.js";

const codecEntries = [
  "codecs_x509",
  "codecs_cms_detached",
  "codecs_cms_finish",
  "codecs_cms_attach_timestamp",
  "codecs_signed_data",
  "codecs_unpad",
  "codecs_timestamp_request",
  "codecs_timestamp_response",
  "codecs_ocsp",
  "codecs_ocsp_request",
];

const trappingCodecs = () => {
  const counted = codecEntries.map((name) => `(export "${name}" (func $count))`).join("\n");
  const module = binaryen.parseText(`
    (module
      (memory (export "memory") 1)
      (global $calls (mut i32) (i32.const 0))
      (global $poisoned (mut i32) (i32.const 0))
      (data (i32.const 64) "\\0d\\00\\00\\00\\00\\00\\00\\00\\01\\00\\00\\00\\00")
      (func (export "sk_alloc") (param i32) (result i32) (i32.const 1024))
      (func (export "sk_free") (param i32 i32))
      (func (export "codecs_wipe") (param i32 i32))
      (func $trap (param i32 i32) (result i32)
        (global.set $poisoned (i32.const 1))
        (unreachable))
      (func $count (param i32 i32) (result i32)
        (if (global.get $poisoned) (then (unreachable)))
        (global.set $calls (i32.add (global.get $calls) (i32.const 1)))
        (i32.store8 (i32.const 76) (global.get $calls))
        (i32.const 64))
      (export "codecs_pkcs12_open" (func $trap))
      (export "codecs_crl" (func $trap))
      ${counted})
  `);
  const binary = module.emitBinary();
  module.dispose();
  return new WebAssembly.Module(new Uint8Array(binary));
};

const builtWasm = (name: string) =>
  fileURLToPath(new URL(`../../dist/wasm/${name}`, import.meta.url));

const exportNames = (module: WebAssembly.Module) =>
  WebAssembly.Module.exports(module).map(({ name }) => name);

const trapped = <A, E>(exit: Exit.Exit<A, E>) => {
  if (Exit.isSuccess(exit) || exit.cause.reasons.some(Cause.isDieReason)) return false;
  const error = Cause.squash(exit.cause);
  return Schema.is(PdfCoreError)(error) && error.code === PdfCoreErrorCodeValue.invalidResult;
};

describe("WebAssembly instance lifecycle", () => {
  it.effect("opens PKCS#12 in a disposable instance and discards trapped shared instances", () =>
    Effect.gen(function* () {
      const codecs = yield* makeCodecs(Effect.succeed(trappingCodecs()));
      const der = new Uint8Array([0x30, 0x00]);
      const count = codecs.ocspRequest(der, der).pipe(Effect.map(([value]) => value));
      expect(yield* count).toBe(1);
      expect(yield* count).toBe(2);
      const pfx = new Uint8Array([0x30, 0x03, 0x02, 0x01, 0x03]);
      const opened = yield* Effect.exit(codecs.pkcs12(pfx, Redacted.make("changeit")));
      expect(trapped(opened)).toBe(true);
      expect(yield* count).toBe(3);
      const revoked = yield* Effect.exit(
        codecs.crl({ evidence: der, signer: der, issuer: der, at: new Date(0) }),
      );
      expect(trapped(revoked)).toBe(true);
      expect(yield* count).toBe(1);
      expect(yield* count).toBe(2);
      yield* TestClock.adjust("29 seconds");
      expect(yield* count).toBe(3);
      yield* TestClock.adjust("31 seconds");
      expect(yield* count).toBe(1);
    }).pipe(Effect.scoped),
  );

  it.effect(
    "retains a warm instance past 30 seconds and releases it after the configured idle window",
    () =>
      Effect.gen(function* () {
        const module = trappingCodecs();
        const ref = yield* wasmInstanceRef(
          Effect.sync(() => new WebAssembly.Instance(module)),
          { idleTimeToLive: "5 minutes" },
        );
        const instance = withWasmInstance(ref, Effect.succeed);
        const first = yield* instance;
        yield* TestClock.adjust("31 seconds");
        expect(yield* instance).toBe(first);
        yield* TestClock.adjust("5 minutes");
        expect(yield* instance).not.toBe(first);
      }).pipe(Effect.scoped),
  );

  it.effect("invalidates an instance after any defect, not only WebAssembly traps", () =>
    Effect.gen(function* () {
      const ref = yield* wasmInstanceRef(Effect.sync(() => ({})));
      const instance = withWasmInstance(ref, Effect.succeed);
      const first = yield* instance;
      expect(yield* instance).toBe(first);
      const broken = yield* Effect.exit(
        withWasmInstance(ref, () => Effect.die(new RangeError("Offset is outside the bounds"))),
      );
      expect(Exit.hasDies(broken)).toBe(true);
      expect(yield* instance).not.toBe(first);
    }).pipe(Effect.scoped),
  );

  it.effect("prefetches a background loader in its scope and retries a failed prefetch", () =>
    Effect.gen(function* () {
      const calls = MutableRef.make(0);
      const available = MutableRef.make(false);
      const load = Effect.suspend(() => {
        const call = MutableRef.incrementAndGet(calls);
        return MutableRef.get(available)
          ? Effect.succeed(call)
          : Effect.fail(
              new PdfCoreError({
                code: PdfCoreErrorCodeValue.wasmLoadFailed,
                operation: PdfCoreOperationValue.load,
              }),
            );
      });
      const cached = yield* backgroundLoader(load);
      yield* Effect.yieldNow;
      expect(MutableRef.get(calls)).toBe(1);
      expect((yield* Effect.flip(cached)).code).toBe(PdfCoreErrorCodeValue.wasmLoadFailed);
      MutableRef.set(available, true);
      const [first, second] = yield* Effect.all([cached, cached], { concurrency: "unbounded" });
      expect(first).toBe(3);
      expect(second).toBe(3);
      expect(yield* cached).toBe(3);
    }).pipe(Effect.scoped),
  );

  it.effect("reads Node modules with typed failures and caches only successes in their owner", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const directory = yield* fileSystem.makeTempDirectoryScoped();
      const target = path.join(directory, "codecs.wasm");
      const url = yield* path.toFileUrl(target);
      const reads = MutableRef.make(0);
      const load = Effect.suspend(() => {
        MutableRef.increment(reads);
        return readWasmModule(
          fileSystem,
          path,
          url,
          (phase) =>
            new PdfCoreError({
              code: PdfCoreErrorCodeValue.wasmLoadFailed,
              operation: PdfCoreOperationValue.load,
              phase,
            }),
        );
      });
      const codecs = yield* makeCodecs(load);
      expect(yield* Effect.flip(codecs.module)).toMatchObject({
        code: PdfCoreErrorCodeValue.wasmLoadFailed,
        operation: PdfCoreOperationValue.load,
        phase: "read",
      });
      yield* fileSystem.writeFileString(target, "not wasm");
      expect(yield* Effect.flip(codecs.module)).toMatchObject({
        code: PdfCoreErrorCodeValue.wasmLoadFailed,
        operation: PdfCoreOperationValue.load,
        phase: "compile",
      });
      yield* fileSystem.copyFile(builtWasm("codecs.wasm"), target);
      const [first, second, third] = yield* Effect.all(
        [codecs.module, codecs.module, codecs.module],
        { concurrency: "unbounded" },
      );
      expect(second).toBe(first);
      expect(third).toBe(first);
      yield* fileSystem.remove(target);
      expect(yield* codecs.module).toBe(first);
      expect(MutableRef.get(reads)).toBe(3);
      expect(exportNames(first)).toContain("codecs_pkcs12_open");
      const shared = Effect.gen(function* () {
        const { module } = yield* Codecs;
        return [yield* module, yield* module] as const;
      }).pipe(Effect.provide(codecsFileLayer.pipe(Layer.provide(nodeFileSystemLayer))));
      const [warm, again] = yield* shared;
      expect(again).toBe(warm);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.live("fetches a module with its HTTP status, coalesces owner loads and retries failures", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const wasm = yield* fileSystem.readFile(builtWasm("codecs.wasm"));
      const available = MutableRef.make(false);
      const server = yield* localHttpServer(async (request) =>
        request.pathname === "/broken.wasm"
          ? { status: 200, headers: { "content-type": "application/wasm" }, body: "not wasm" }
          : request.pathname === "/mixed.wasm"
            ? { status: 200, headers: { "content-type": "Application/Wasm" }, body: wasm }
            : MutableRef.get(available)
              ? { status: 200, headers: { "content-type": "application/wasm" }, body: wasm }
              : { status: 503, body: "unavailable" },
      );
      const codecs = yield* makeCodecs(
        compileBrowserModule(new URL("/codecs.wasm", server.baseUrl)),
      );
      expect(yield* Effect.flip(codecs.module)).toMatchObject({
        code: PdfCoreErrorCodeValue.wasmLoadFailed,
        operation: PdfCoreOperationValue.load,
        phase: "fetch",
        status: 503,
      });
      MutableRef.set(available, true);
      const [first, second, third] = yield* Effect.all(
        [codecs.module, codecs.module, codecs.module],
        { concurrency: "unbounded" },
      );
      expect(second).toBe(first);
      expect(third).toBe(first);
      expect(yield* codecs.module).toBe(first);
      const modules = server.requests.filter(({ pathname }) => pathname === "/codecs.wasm");
      expect(modules).toHaveLength(2);
      for (const { headers } of modules) {
        expect(headers.traceparent).toBeUndefined();
        expect(headers.b3).toBeUndefined();
      }
      const broken = yield* Effect.flip(
        compileBrowserModule(new URL("/broken.wasm", server.baseUrl)),
      );
      expect(broken).toMatchObject({
        code: PdfCoreErrorCodeValue.wasmLoadFailed,
        operation: PdfCoreOperationValue.load,
        phase: "compile",
      });
      expect(broken.status).toBeUndefined();
      const mixed = yield* compileBrowserModule(new URL("/mixed.wasm", server.baseUrl));
      expect(exportNames(mixed)).toContain("codecs_pkcs12_open");
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.live("reports a connection dropped mid-body as a fetch failure, not a compile failure", () =>
    Effect.gen(function* () {
      const server = yield* Effect.acquireRelease(
        Effect.callback<Server>((resume) => {
          const listening = createServer((_request, response) => {
            response.writeHead(200, {
              "content-type": "application/wasm",
              "content-length": "1048576",
            });
            response.write(new Uint8Array([0, 0x61, 0x73, 0x6d, 1, 0, 0, 0]), () =>
              response.socket?.destroy(),
            );
          });
          listening.listen(0, "127.0.0.1", () => resume(Effect.succeed(listening)));
        }),
        (listening) =>
          Effect.sync(() => {
            listening.closeAllConnections();
            listening.close();
          }),
      );
      const address = server.address();
      if (address === null || typeof address === "string")
        return yield* Effect.die("The local server has no TCP port.");
      const error = yield* Effect.flip(
        compileBrowserModule(new URL(`http://127.0.0.1:${address.port}/dropped.wasm`)),
      );
      expect(error).toMatchObject({
        code: PdfCoreErrorCodeValue.wasmLoadFailed,
        operation: PdfCoreOperationValue.load,
        phase: "fetch",
      });
      expect(error.status).toBeUndefined();
    }).pipe(Effect.scoped),
  );

  it.live("releases the response when a fetch is interrupted mid-body and retries later", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const wasm = yield* fileSystem.readFile(builtWasm("codecs.wasm"));
      const started = Promise.withResolvers<void>();
      const closed = Promise.withResolvers<void>();
      const stalls = MutableRef.make(true);
      const server = yield* localHttpServer(async () => {
        if (!MutableRef.get(stalls))
          return { status: 200, headers: { "content-type": "application/wasm" }, body: wasm };
        started.resolve();
        return {
          status: 200,
          headers: { "content-type": "application/wasm" },
          body: "\0asm",
          keepOpen: true,
          onClose: () => closed.resolve(),
        };
      });
      const load = compileBrowserModule(new URL("/stall.wasm", server.baseUrl));
      const pending = yield* Effect.forkChild(load);
      yield* Effect.promise(() => started.promise);
      yield* Fiber.interrupt(pending);
      yield* Effect.promise(() => closed.promise).pipe(Effect.timeout("5 seconds"));
      MutableRef.set(stalls, false);
      expect(exportNames(yield* load)).toContain("codecs_pkcs12_open");
      expect(server.requests).toHaveLength(2);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.live("cancels an unsuccessful asset body, keeps its status and retries later", () =>
    Effect.gen(function* () {
      const closed = yield* Deferred.make<void>();
      const available = MutableRef.make(false);
      const server = yield* localHttpServer(async () =>
        MutableRef.get(available)
          ? { status: 200, headers: { "content-type": "font/ttf" }, body: "font" }
          : {
              status: 500,
              headers: { "content-type": "text/plain" },
              body: "failing",
              keepOpen: true,
              onClose: () => Deferred.doneUnsafe(closed, Exit.void),
            },
      );
      const font = fetchAssetBytes(
        new URL("/font.ttf", server.baseUrl),
        (phase, status) =>
          new ComposeError({ code: "assetLoadFailed", reason: "font", status, phase }),
        () => new ComposeError({ code: "assetLoadTimeout", reason: "font", phase: "fetch" }),
      );
      expect(yield* Effect.flip(font)).toMatchObject({
        code: "assetLoadFailed",
        phase: "fetch",
        status: 500,
      });
      yield* Deferred.await(closed).pipe(Effect.timeout("2 seconds"));
      MutableRef.set(available, true);
      expect(new TextDecoder().decode(yield* font)).toBe("font");
    }).pipe(Effect.scoped),
  );

  it.live("compiles WebAssembly responses with parameterized or generic content types", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const wasm = yield* fileSystem.readFile(
        yield* path.fromFileUrl(new URL("../../dist/wasm/codecs.wasm", import.meta.url)),
      );
      const server = yield* localHttpServer(async (request) => ({
        status: 200,
        headers: {
          "content-type":
            request.pathname === "/exact.wasm"
              ? "application/wasm"
              : request.pathname === "/charset.wasm"
                ? "application/wasm; charset=binary"
                : "application/octet-stream",
        },
        body: wasm,
      }));
      for (const name of ["exact", "charset", "generic"]) {
        const module = yield* compileBrowserModule(new URL(`/${name}.wasm`, server.baseUrl));
        expect(WebAssembly.Module.exports(module).map(({ name }) => name)).toContain(
          "codecs_pkcs12_open",
        );
      }
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.live("cancels a stalled unsuccessful WebAssembly response and keeps its status", () =>
    Effect.gen(function* () {
      const closed = yield* Deferred.make<void>();
      const server = yield* localHttpServer(async () => ({
        status: 503,
        headers: { "content-type": "text/plain" },
        body: "unavailable",
        keepOpen: true,
        onClose: () => Deferred.doneUnsafe(closed, Exit.void),
      }));
      const error = yield* Effect.flip(
        compileBrowserModule(new URL("/stalled.wasm", server.baseUrl)),
      );
      expect(error).toMatchObject({
        code: PdfCoreErrorCodeValue.wasmLoadFailed,
        phase: "fetch",
        status: 503,
      });
      yield* Deferred.await(closed).pipe(Effect.timeout("2 seconds"));
    }).pipe(Effect.scoped),
  );

  it.live("closes the WebAssembly response when interrupted while its body is consumed", () =>
    Effect.gen(function* () {
      const consuming = yield* Deferred.make<void>();
      const closed = yield* Deferred.make<void>();
      const server = yield* Effect.acquireRelease(
        Effect.callback<Server>((resume) => {
          const listening = createServer((_request, response) => {
            response.on("close", () => Deferred.doneUnsafe(closed, Exit.void));
            response.writeHead(200, { "content-type": "application/octet-stream" });
            response.once("drain", () => Deferred.doneUnsafe(consuming, Exit.void));
            if (response.write(new Uint8Array(16 * 1024 * 1024)))
              Deferred.doneUnsafe(consuming, Exit.void);
          });
          listening.listen(0, "127.0.0.1", () => resume(Effect.succeed(listening)));
        }),
        (listening) =>
          Effect.sync(() => {
            listening.closeAllConnections();
            listening.close();
          }),
      );
      const address = server.address();
      if (address === null || typeof address === "string")
        return yield* Effect.die("The local server has no TCP port.");
      const fiber = yield* Effect.forkChild(
        compileBrowserModule(new URL(`http://127.0.0.1:${address.port}/partial.wasm`)),
      );
      yield* Deferred.await(consuming).pipe(Effect.timeout("10 seconds"));
      const exit = yield* Fiber.interrupt(fiber).pipe(Effect.andThen(Fiber.await(fiber)));
      expect(Exit.hasInterrupts(exit)).toBe(true);
      yield* Deferred.await(closed).pipe(Effect.timeout("2 seconds"));
    }).pipe(Effect.scoped),
  );
});
