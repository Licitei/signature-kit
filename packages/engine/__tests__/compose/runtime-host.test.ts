import { expect, it } from "@effect/vitest";
import binaryen from "binaryen";
import { Context, Deferred, Effect, Exit, Fiber, Layer, Scheduler } from "effect";
import { Digest } from "effect/crypto";
import { describe } from "vitest";
import {
  ComposeRuntime,
  fetchComposeFont,
  makeComposeRuntime,
} from "../../dist/composition/runtime.js";
import { localHttpServer } from "../../../../tooling/testing/local-http.ts";

const OK = 0;
const TRAP = 1;
const FAILED = 2;
const OUT_OF_BOUNDS = 3;
const OUTPUT = 4096;
const FAILURE = 4608;

const u32 = (value: number) => [
  value & 0xff,
  (value >>> 8) & 0xff,
  (value >>> 16) & 0xff,
  (value >>> 24) & 0xff,
];
const escape = (data: ReadonlyArray<number>) =>
  data.map((byte) => `\\${byte.toString(16).padStart(2, "0")}`).join("");
const reason = [...new TextEncoder().encode("bad layout")];

const composeModule = (
  arity = 2,
  { allocation, trapOnFree = false }: { allocation?: number; trapOnFree?: boolean } = {},
) => {
  const parameters = Array.from({ length: arity }, () => "i32").join(" ");
  const module = binaryen.parseText(`
    (module
      (memory (export "memory") 1)
      (global $calls (mut i32) (i32.const 0))
      (global $registered (mut i32) (i32.const 0))
      (global $next (mut i32) (i32.const 1024))
      (global $trapped (mut i32) (i32.const 0))
      (data (i32.const ${OUTPUT}) "${escape([...u32(0), ...u32(8)])}")
      (data (i32.const ${FAILURE}) "${escape([...u32(3), ...u32(reason.length), ...reason])}")
      (func $live (if (global.get $trapped) (then (unreachable))))
      (func (export "sk_alloc") (param i32) (result i32) (local $pointer i32)
        (call $live)
        (local.set $pointer ${allocation === undefined ? "(global.get $next)" : `(i32.const ${allocation})`})
        (global.set $next (i32.add (global.get $next) (i32.const 256)))
        (local.get $pointer))
      (func (export "sk_free") (param i32 i32)
        (call $live)
        ${trapOnFree ? "(global.set $trapped (i32.const 1)) (unreachable)" : ""})
      (func (export "pdf_compose_register_asset") (param i32 i32) (result i32)
        (call $live)
        (global.set $registered (i32.add (global.get $registered) (i32.const 1)))
        (global.get $registered))
      (func (export "pdf_compose_unregister_asset") (param i32) (call $live))
      (func (export "pdf_compose_run") (param ${parameters}) (result i32) (local $mode i32)
        (call $live)
        (global.set $calls (i32.add (global.get $calls) (i32.const 1)))
        (local.set $mode (i32.load8_u (local.get 0)))
        (if (i32.eq (local.get $mode) (i32.const ${TRAP}))
          (then (global.set $trapped (i32.const 1)) (unreachable)))
        (if (i32.eq (local.get $mode) (i32.const ${FAILED}))
          (then (return (i32.const ${FAILURE}))))
        (if (i32.eq (local.get $mode) (i32.const ${OUT_OF_BOUNDS}))
          (then (return (i32.const 0xfffc))))
        (i32.store (i32.const ${OUTPUT + 8}) (global.get $calls))
        (i32.store (i32.const ${OUTPUT + 12}) (global.get $registered))
        (i32.const ${OUTPUT})))
  `);
  const binary = module.emitBinary();
  module.dispose();
  return new WebAssembly.Module(new Uint8Array(binary));
};

const asset = new Uint8Array([7, 7, 7, 7]);

const request = (mode: number) => {
  const bytes = new Uint8Array(32);
  bytes[0] = mode;
  return bytes;
};

const fixture = (...options: Parameters<typeof composeModule>) =>
  Effect.gen(function* () {
    const load = Effect.succeed(composeModule(...options));
    const context = yield* Layer.build(
      makeComposeRuntime(load, load).pipe(Layer.provide(Digest.layerWebCrypto)),
    );
    const runtime = Context.get(context, ComposeRuntime);
    const render = (mode: number) =>
      runtime.render({ request: request(mode), assets: [asset], art: false });
    const probe = render(OK).pipe(
      Effect.map((body) => {
        const view = new DataView(body.buffer, body.byteOffset, body.byteLength);
        return { calls: view.getUint32(0, true), registered: view.getUint32(4, true) };
      }),
    );
    return { render, probe };
  });

describe("compose WebAssembly host", () => {
  it.effect("fails a trap with a typed error and rebuilds the asset registry", () =>
    Effect.gen(function* () {
      const { render, probe } = yield* fixture();
      expect(yield* probe).toEqual({ calls: 1, registered: 1 });
      expect(yield* probe).toEqual({ calls: 2, registered: 1 });
      expect((yield* Effect.flip(render(TRAP))).code).toBe("wasmFailed");
      expect(yield* probe).toEqual({ calls: 1, registered: 1 });
    }).pipe(Effect.scoped),
  );

  it.effect("keeps the engine and its assets after an ordinary compose failure", () =>
    Effect.gen(function* () {
      const { render, probe } = yield* fixture();
      expect(yield* probe).toEqual({ calls: 1, registered: 1 });
      const error = yield* Effect.flip(render(FAILED));
      expect(error).toMatchObject({ code: "composeFailed", status: 3, reason: "bad layout" });
      expect(yield* probe).toEqual({ calls: 3, registered: 1 });
    }).pipe(Effect.scoped),
  );

  it.effect("discards the engine when the output header is outside memory", () =>
    Effect.gen(function* () {
      const { render, probe } = yield* fixture();
      expect(yield* probe).toEqual({ calls: 1, registered: 1 });
      expect((yield* Effect.flip(render(OUT_OF_BOUNDS))).code).toBe("wasmFailed");
      expect(yield* probe).toEqual({ calls: 1, registered: 1 });
    }).pipe(Effect.scoped),
  );

  it.effect("fails with a typed error when releasing a block traps", () =>
    Effect.gen(function* () {
      const { probe } = yield* fixture(2, { trapOnFree: true });
      expect((yield* Effect.flip(probe)).code).toBe("wasmFailed");
      expect((yield* Effect.flip(probe)).code).toBe("wasmFailed");
    }).pipe(Effect.scoped),
  );

  it.effect("poisons the engine when the allocator returns memory out of bounds", () =>
    Effect.gen(function* () {
      const { probe } = yield* fixture(2, { allocation: 0xffff });
      expect((yield* Effect.flip(probe)).code).toBe("wasmFailed");
    }).pipe(Effect.scoped),
  );

  it.effect("rejects a wrong-arity export with the typed load error", () =>
    Effect.gen(function* () {
      const { probe } = yield* fixture(3);
      expect((yield* Effect.flip(probe)).code).toBe("assetLoadFailed");
    }).pipe(Effect.scoped),
  );
});

const REGISTERED = 2048;
const REGISTRY_OUTPUT = 12288;
const UNREGISTERED = 12800;
const unregistered = [...new TextEncoder().encode("Unregistered image")];

const registryModule = () => {
  const module = binaryen.parseText(`
    (module
      (memory (export "memory") 64)
      (global $next (mut i32) (i32.const 16384))
      (global $ids (mut i32) (i32.const 0))
      (data (i32.const ${REGISTRY_OUTPUT}) "${escape([...u32(0), ...u32(0)])}")
      (data (i32.const ${UNREGISTERED}) "${escape([...u32(4), ...u32(unregistered.length), ...unregistered])}")
      (func (export "sk_alloc") (param $length i32) (result i32) (local $pointer i32)
        (local.set $pointer (global.get $next))
        (global.set $next
          (i32.add (global.get $next) (i32.and (i32.add (local.get $length) (i32.const 15)) (i32.const -16))))
        (local.get $pointer))
      (func (export "sk_free") (param i32 i32))
      (func (export "pdf_compose_register_asset") (param i32 i32) (result i32)
        (global.set $ids (i32.add (global.get $ids) (i32.const 1)))
        (i32.store8 (i32.add (i32.const ${REGISTERED}) (global.get $ids)) (i32.const 1))
        (global.get $ids))
      (func (export "pdf_compose_unregister_asset") (param $id i32)
        (i32.store8 (i32.add (i32.const ${REGISTERED}) (local.get $id)) (i32.const 0)))
      (func (export "pdf_compose_run") (param $input i32) (param $length i32) (result i32) (local $at i32)
        (local.set $at (i32.add (local.get $input) (i32.const 16)))
        (block $done
          (loop $next
            (br_if $done (i32.ge_u (local.get $at) (i32.add (local.get $input) (local.get $length))))
            (if (i32.eqz (i32.load8_u (i32.add (i32.const ${REGISTERED}) (i32.load (local.get $at)))))
              (then (return (i32.const ${UNREGISTERED}))))
            (local.set $at (i32.add (local.get $at) (i32.const 4)))
            (br $next)))
        (i32.const ${REGISTRY_OUTPUT})))
  `);
  const binary = module.emitBinary();
  module.dispose();
  return new WebAssembly.Module(new Uint8Array(binary));
};

const distinctAsset = (index: number) => new Uint8Array(u32(index + 1));

describe("compose asset registry", () => {
  it.effect("keeps the registry consistent when a full-registry swap is interrupted anywhere", () =>
    Effect.gen(function* () {
      const load = Effect.succeed(registryModule());
      const context = yield* Layer.build(
        makeComposeRuntime(load, load).pipe(Layer.provide(Digest.layerWebCrypto)),
      );
      const runtime = Context.get(context, ComposeRuntime);
      const render = (assets: Array<Uint8Array>) =>
        runtime.render({ request: new Uint8Array(16 + 4 * assets.length), assets, art: false });
      const resident = Array.from({ length: 512 }, (_, index) => distinctAsset(index));
      yield* render(resident);
      for (const ops of Array.from({ length: 240 }, (_, index) => index + 1)) {
        const swapped = [distinctAsset(1000 + ops)];
        yield* render(swapped);
        yield* render(resident);
        const fiber = yield* Effect.forkChild(
          render(swapped).pipe(Effect.provideService(Scheduler.MaxOpsBeforeYield, ops)),
        );
        yield* Effect.yieldNow;
        yield* Fiber.interrupt(fiber);
        yield* render(resident);
        yield* render(swapped);
      }
    }).pipe(Effect.scoped),
  );
});

describe("bundled compose font fetch", () => {
  it.effect("cancels a failed response body, keeps the status and recovers", () =>
    Effect.gen(function* () {
      const closed = yield* Deferred.make<void>();
      const attempts = { count: 0 };
      const server = yield* localHttpServer(async () => {
        attempts.count += 1;
        return attempts.count === 1
          ? {
              status: 500,
              body: "partial",
              keepOpen: true,
              onClose: () => Deferred.doneUnsafe(closed, Exit.void),
            }
          : { status: 200, body: new Uint8Array([1, 2, 3]) };
      });
      const url = new URL("/font.ttf", server.baseUrl);
      const error = yield* Effect.flip(fetchComposeFont(url));
      expect(error).toMatchObject({ code: "assetLoadFailed", status: 500 });
      yield* Deferred.await(closed);
      expect(yield* fetchComposeFont(url)).toEqual(new Uint8Array([1, 2, 3]));
    }).pipe(Effect.scoped),
  );
});
