import { createServer } from "node:http";
import type { IncomingMessage, Server, ServerResponse } from "node:http";
import { fileURLToPath } from "node:url";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import { Deferred, Duration, Effect, Exit, Fiber, FileSystem, Layer, MutableRef } from "effect";
import { TestClock } from "effect/testing";
import { describe } from "vitest";
import { fetchComposeFont } from "../../dist/composition/runtime.js";
import { makeCodecs } from "../../dist/wasm/codecs.js";
import {
  PdfCoreErrorCodeValue,
  PdfCoreOperationValue,
  WasmLoadTimeout,
  wasmLoadLayer,
} from "../../dist/wasm/config.js";
import { fetchWasmModule } from "../../dist/wasm/instance.js";
import { moduleFailed, moduleTimedOut } from "../../dist/wasm/parsers-runtime.js";
import { backgroundLoader, compileBrowserModule } from "../../dist/wasm/signing-browser.js";

type Reply = (response: ServerResponse) => void;

const scopedServer = (reply: (request: IncomingMessage) => Reply) =>
  Effect.acquireRelease(
    Effect.callback<Server>((resume) => {
      const listening = createServer((request, response) => reply(request)(response));
      listening.listen(0, "127.0.0.1", () => resume(Effect.succeed(listening)));
    }),
    (listening) =>
      Effect.sync(() => {
        listening.closeAllConnections();
        listening.close();
      }),
  ).pipe(
    Effect.flatMap((listening) => {
      const address = listening.address();
      return address === null || typeof address === "string"
        ? Effect.die("The local server has no TCP port.")
        : Effect.succeed((path: string) => new URL(`http://127.0.0.1:${address.port}${path}`));
    }),
  );

const builtWasm = fileURLToPath(new URL("../../dist/wasm/codecs.wasm", import.meta.url));

const exportNames = (module: WebAssembly.Module) =>
  WebAssembly.Module.exports(module).map(({ name }) => name);

const pending = <A, E>(fiber: Fiber.Fiber<A, E>) =>
  Effect.andThen(
    Effect.yieldNow,
    Effect.sync(() => (fiber.pollUnsafe() === undefined ? "pending" : "done")),
  );

describe("WebAssembly and asset download deadline", () => {
  it.effect("defaults to a 30 second deadline over a stalled response header", () =>
    Effect.gen(function* () {
      const received = yield* Deferred.make<void>();
      const closed = yield* Deferred.make<void>();
      const url = yield* scopedServer(() => (response) => {
        response.on("close", () => Deferred.doneUnsafe(closed, Exit.void));
        Deferred.doneUnsafe(received, Exit.void);
      });
      expect(Duration.toMillis(yield* WasmLoadTimeout)).toBe(30_000);
      const fiber = yield* Effect.forkChild(compileBrowserModule(url("/stalled-head.wasm")));
      yield* Deferred.await(received);
      yield* TestClock.adjust("29 seconds");
      expect(yield* pending(fiber)).toBe("pending");
      yield* TestClock.adjust("1 second");
      expect(yield* Effect.flip(Fiber.join(fiber))).toMatchObject({
        _tag: "PdfCoreError",
        code: PdfCoreErrorCodeValue.wasmLoadTimeout,
        operation: PdfCoreOperationValue.load,
        phase: "fetch",
      });
      yield* Deferred.await(closed);
    }).pipe(Effect.scoped),
  );

  it.effect("times out a stalled body, aborts the request and retries in its owner", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const wasm = yield* fileSystem.readFile(builtWasm);
      const consuming = yield* Deferred.make<void>();
      const closed = yield* Deferred.make<void>();
      const stalls = MutableRef.make(true);
      const requests = MutableRef.make(0);
      const url = yield* scopedServer(() => (response) => {
        MutableRef.increment(requests);
        response.writeHead(200, { "content-type": "application/wasm" });
        if (!MutableRef.get(stalls)) {
          response.end(wasm);
          return;
        }
        response.on("close", () => Deferred.doneUnsafe(closed, Exit.void));
        response.write(wasm.subarray(0, 64), () => Deferred.doneUnsafe(consuming, Exit.void));
      });
      const codecs = yield* makeCodecs(compileBrowserModule(url("/codecs.wasm")));
      const fiber = yield* Effect.forkChild(codecs.module);
      yield* Deferred.await(consuming);
      yield* TestClock.adjust("30 seconds");
      const error = yield* Effect.flip(Fiber.join(fiber));
      expect(error).toMatchObject({
        code: PdfCoreErrorCodeValue.wasmLoadTimeout,
        operation: PdfCoreOperationValue.load,
        phase: "fetch",
      });
      yield* Deferred.await(closed);
      MutableRef.set(stalls, false);
      const module = yield* codecs.module;
      expect(exportNames(module)).toContain("codecs_pkcs12_open");
      expect(yield* codecs.module).toBe(module);
      expect(MutableRef.get(requests)).toBe(2);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect("applies the configured deadline to parser modules and compose fonts", () =>
    Effect.gen(function* () {
      const received = yield* Deferred.make<void>();
      const url = yield* scopedServer(() => () => Deferred.doneUnsafe(received, Exit.void));
      const parsers = yield* Effect.forkChild(
        fetchWasmModule(url("/parsers.wasm"), moduleFailed, moduleTimedOut),
      );
      const font = yield* Effect.forkChild(fetchComposeFont(url("/font.ttf")));
      yield* Deferred.await(received);
      yield* TestClock.adjust("249 millis");
      expect(yield* pending(parsers)).toBe("pending");
      yield* TestClock.adjust("1 millis");
      expect(yield* Effect.flip(Fiber.join(parsers))).toMatchObject({
        _tag: "ParsersError",
        code: "wasmLoadTimeout",
        phase: "fetch",
      });
      expect(yield* Effect.flip(Fiber.join(font))).toMatchObject({
        _tag: "ComposeError",
        code: "assetLoadTimeout",
        phase: "fetch",
      });
    }).pipe(Effect.scoped, Effect.provide(wasmLoadLayer({ timeoutMillis: 250 }))),
  );

  it.effect(
    "shares an in-flight prefetch deadline with joiners and adopts the caller's on retry",
    () =>
      Effect.gen(function* () {
        const received = yield* Deferred.make<void>();
        const retried = yield* Deferred.make<void>();
        const requests = MutableRef.make(0);
        const url = yield* scopedServer(() => () => {
          Deferred.doneUnsafe(
            MutableRef.incrementAndGet(requests) === 1 ? received : retried,
            Exit.void,
          );
        });
        const load = yield* backgroundLoader(compileBrowserModule(url("/prefetch.wasm"))).pipe(
          Effect.provide(wasmLoadLayer({ timeoutMillis: 250 })),
        );
        yield* Deferred.await(received);
        const joined = yield* Effect.forkChild(
          load.pipe(Effect.provide(wasmLoadLayer({ timeoutMillis: 500 }))),
        );
        yield* TestClock.adjust("250 millis");
        expect(yield* Effect.flip(Fiber.join(joined))).toMatchObject({
          code: PdfCoreErrorCodeValue.wasmLoadTimeout,
        });
        expect(MutableRef.get(requests)).toBe(1);
        const retry = yield* Effect.forkChild(
          load.pipe(Effect.provide(wasmLoadLayer({ timeoutMillis: 500 }))),
        );
        yield* Deferred.await(retried);
        yield* TestClock.adjust("499 millis");
        expect(yield* pending(retry)).toBe("pending");
        yield* TestClock.adjust("1 millis");
        expect(yield* Effect.flip(Fiber.join(retry))).toMatchObject({
          code: PdfCoreErrorCodeValue.wasmLoadTimeout,
        });
        expect(MutableRef.get(requests)).toBe(2);
      }).pipe(Effect.scoped),
  );

  it.effect("keeps interruption distinct from the deadline and aborts the request", () =>
    Effect.gen(function* () {
      const received = yield* Deferred.make<void>();
      const closed = yield* Deferred.make<void>();
      const url = yield* scopedServer(() => (response) => {
        response.on("close", () => Deferred.doneUnsafe(closed, Exit.void));
        Deferred.doneUnsafe(received, Exit.void);
      });
      const fiber = yield* Effect.forkChild(compileBrowserModule(url("/interrupted.wasm")));
      yield* Deferred.await(received);
      const exit = yield* Fiber.interrupt(fiber).pipe(Effect.andThen(Fiber.await(fiber)));
      expect(Exit.hasInterrupts(exit)).toBe(true);
      yield* Deferred.await(closed);
    }).pipe(Effect.scoped),
  );

  it.effect("rejects a deadline that is not a positive integer number of milliseconds", () =>
    Effect.gen(function* () {
      for (const timeoutMillis of [0, -1, 1.5]) {
        const exit = yield* Effect.exit(Layer.build(wasmLoadLayer({ timeoutMillis })));
        expect(Exit.hasDies(exit)).toBe(true);
      }
      const configured = yield* WasmLoadTimeout.pipe(
        Effect.provide(wasmLoadLayer({ timeoutMillis: 1_500 })),
      );
      expect(Duration.toMillis(configured)).toBe(1_500);
    }).pipe(Effect.scoped),
  );
});
