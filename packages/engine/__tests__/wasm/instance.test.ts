import { fileURLToPath } from "node:url";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import binaryen from "binaryen";
import { Cause, Effect, Exit, Fiber, FileSystem, Layer, Path, Redacted } from "effect";
import { TestClock } from "effect/testing";
import { describe } from "vitest";
import { Codecs, makeCodecs } from "../../dist/wasm/codecs.js";
import {
  PdfCoreError,
  PdfCoreErrorCodeValue,
  PdfCoreOperationValue,
} from "../../dist/wasm/config.js";
import { codecsFileLayer } from "../../dist/wasm/file.js";
import {
  fetchWasmModule,
  fileWasmModule,
  isWasmTrap,
  wasmInstanceRef,
  wasmModulesLayer,
  withWasmInstance,
} from "../../dist/wasm/instance.js";
import { nodeFileSystemLayer } from "../../dist/wasm/node.js";
import { compileBrowserModule } from "../../dist/wasm/signing-browser.js";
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

const trapped = <A, E>(exit: Exit.Exit<A, E>) =>
  Exit.isFailure(exit) && isWasmTrap(Cause.squash(exit.cause));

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

  it.effect("caches compiled Node modules per URL and retries failed loads", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const directory = yield* fileSystem.makeTempDirectoryScoped();
      const target = path.join(directory, "codecs.wasm");
      const url = yield* path.toFileUrl(target);
      const failure = (stage: string) =>
        new PdfCoreError({
          code: PdfCoreErrorCodeValue.wasmLoadFailed,
          operation: PdfCoreOperationValue.load,
          reason: stage,
        });
      const load = fileWasmModule(fileSystem, path, url, failure);
      expect((yield* Effect.flip(load)).reason).toBe("read");
      yield* fileSystem.writeFileString(target, "not wasm");
      expect((yield* Effect.flip(load)).reason).toBe("compile");
      yield* fileSystem.copyFile(builtWasm("codecs.wasm"), target);
      const first = yield* load;
      yield* fileSystem.remove(target);
      expect(yield* load).toBe(first);
      const shared = Effect.gen(function* () {
        const { module } = yield* Codecs;
        return [yield* module, yield* module] as const;
      }).pipe(Effect.provide(codecsFileLayer.pipe(Layer.provide(nodeFileSystemLayer))));
      const [warm, again] = yield* shared;
      expect(again).toBe(warm);
    }).pipe(Effect.scoped, Effect.provide([NodeServices.layer, wasmModulesLayer])),
  );

  it.effect("compiles a Node module once for concurrent cold loads", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const directory = yield* fileSystem.makeTempDirectoryScoped();
      const target = path.join(directory, "concurrent.wasm");
      yield* fileSystem.copyFile(builtWasm("codecs.wasm"), target);
      const url = yield* path.toFileUrl(target);
      const load = fileWasmModule(fileSystem, path, url, (stage) => stage);
      const [first, second, third] = yield* Effect.all([load, load, load], {
        concurrency: "unbounded",
      });
      expect(second).toBe(first);
      expect(third).toBe(first);
    }).pipe(Effect.scoped, Effect.provide([NodeServices.layer, wasmModulesLayer])),
  );

  it.effect("keeps modules of distinct file platforms for the same URL apart", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const directory = yield* fileSystem.makeTempDirectoryScoped();
      const target = path.join(directory, "engine.wasm");
      const url = yield* path.toFileUrl(target);
      yield* fileSystem.copyFile(builtWasm("codecs.wasm"), target);
      const viaServices = yield* fileWasmModule(fileSystem, path, url, (stage) => stage);
      yield* fileSystem.remove(target);
      yield* fileSystem.copyFile(builtWasm("compose.wasm"), target);
      const viaNode = yield* Effect.gen(function* () {
        const nodeFileSystem = yield* FileSystem.FileSystem;
        const nodePath = yield* Path.Path;
        return yield* fileWasmModule(nodeFileSystem, nodePath, url, (stage) => stage);
      }).pipe(Effect.provide(nodeFileSystemLayer));
      expect(viaNode).not.toBe(viaServices);
      expect(exportNames(viaServices)).toContain("codecs_pkcs12_open");
      expect(exportNames(viaNode)).not.toContain("codecs_pkcs12_open");
      expect(yield* fileWasmModule(fileSystem, path, url, (stage) => stage)).toBe(viaServices);
    }).pipe(Effect.scoped, Effect.provide([NodeServices.layer, wasmModulesLayer])),
  );

  it.live("fetches a module once for concurrent loads and retries transient failures", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const wasm = yield* fileSystem.readFile(builtWasm("codecs.wasm"));
      let available = false;
      const server = yield* localHttpServer(async (request) =>
        request.pathname === "/broken.wasm"
          ? { status: 200, headers: { "content-type": "application/wasm" }, body: "not wasm" }
          : request.pathname === "/mixed.wasm"
            ? { status: 200, headers: { "content-type": "Application/Wasm" }, body: wasm }
            : available
              ? { status: 200, headers: { "content-type": "application/wasm" }, body: wasm }
              : { status: 503, body: "unavailable" },
      );
      const url = new URL("/codecs.wasm", server.baseUrl);
      const load = fetchWasmModule(url, (stage) => stage);
      expect(yield* Effect.flip(load)).toBe("fetch");
      available = true;
      const [first, second, third] = yield* Effect.all([load, load, load], {
        concurrency: "unbounded",
      });
      expect(second).toBe(first);
      expect(third).toBe(first);
      expect(yield* load).toBe(first);
      expect(server.requests.filter(({ pathname }) => pathname === "/codecs.wasm")).toHaveLength(2);
      expect(
        yield* Effect.flip(fetchWasmModule(new URL("/broken.wasm", server.baseUrl), (s) => s)),
      ).toBe("compile");
      const mixed = yield* fetchWasmModule(new URL("/mixed.wasm", server.baseUrl), (s) => s);
      expect(exportNames(mixed)).toContain("codecs_pkcs12_open");
    }).pipe(Effect.scoped, Effect.provide([NodeServices.layer, wasmModulesLayer])),
  );

  it.live("releases the response when a fetch is interrupted mid-body and retries later", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const wasm = yield* fileSystem.readFile(builtWasm("codecs.wasm"));
      const started = Promise.withResolvers<void>();
      const closed = Promise.withResolvers<void>();
      let stalls = true;
      const server = yield* localHttpServer(async () => {
        if (!stalls)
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
      const load = fetchWasmModule(new URL("/stall.wasm", server.baseUrl), (stage) => stage);
      const pending = yield* Effect.forkChild(load);
      yield* Effect.promise(() => started.promise);
      yield* Fiber.interrupt(pending);
      yield* Effect.promise(() => closed.promise).pipe(Effect.timeout("5 seconds"));
      stalls = false;
      expect(exportNames(yield* load)).toContain("codecs_pkcs12_open");
      expect(server.requests).toHaveLength(2);
    }).pipe(Effect.scoped, Effect.provide([NodeServices.layer, wasmModulesLayer])),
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
});
