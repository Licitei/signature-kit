import { readFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it } from "@effect/vitest";
import binaryen from "binaryen";
import { Cause, Deferred, Effect, Exit, Fiber, Option, References } from "effect";
import { describe } from "vitest";
import { PdfCoreErrorCodeValue } from "../../dist/wasm/config.js";
import { pooledPdfCore } from "../../dist/wasm/pdf-core.js";
import { PDF_CORE_FIXTURES_DIR } from "../pdf/corpus.ts";
import { isWasmTrap } from "./wasm-trap.js";

const singleResidentModule = () => {
  const module = binaryen.parseText(`
    (module
      (memory (export "memory") 2)
      (global $base (mut i32) (i32.const 0))
      (global $extended (mut i32) (i32.const 0))
      (func (export "sk_alloc") (param i32) (result i32) (i32.const 4096))
      (func (export "sk_free") (param i32 i32))
      (func (export "pdf_core_sha2") (param i32 i32 i32 i32) (result i32) (unreachable))
      (func (export "pdf_core_inspect") (param i32 i32 i32 i32 i32) (result i32) (unreachable))
      (func (export "pdf_core_signatures") (param i32 i32 i32) (result i32) (unreachable))
      (func (export "pdf_core_signing_open") (param i32 i32) (result i32)
        (if (global.get $base) (then (unreachable)))
        (global.set $base (i32.const 1))
        (i32.const 1))
      (func (export "pdf_core_signing_extend") (param i32 i32) (result i32)
        (if (global.get $extended) (then (unreachable)))
        (global.set $extended (i32.const 1))
        (i32.const 2))
      (func (export "pdf_core_signing_buffer") (param i32) (result i32) (i32.const 65536))
      (func (export "pdf_core_signing_close") (param $handle i32)
        (if (i32.eq (local.get $handle) (i32.const 1)) (then (global.set $base (i32.const 0))))
        (if (i32.eq (local.get $handle) (i32.const 2)) (then (global.set $extended (i32.const 0)))))
      (func (export "pdf_core_revision_complete") (param i32 i32 i32) (result i32) (i32.const 1)))
  `);
  const binary = module.emitBinary();
  module.dispose();
  return new WebAssembly.Module(new Uint8Array(binary));
};

const pdf = new Uint8Array([0x25, 0x50, 0x44, 0x46]);
const appendix = new Uint8Array([0x0a]);

const traps = (exit: Exit.Exit<unknown, unknown>) =>
  Exit.isFailure(exit)
    ? exit.cause.reasons.filter((reason) => Cause.isDieReason(reason) && isWasmTrap(reason.defect))
        .length
    : 0;

const budgets = Array.from({ length: 48 }, (_, index) => index + 1);

describe("PDF signing session lifetime", () => {
  it.effect("closes the resident handle when the session scope closes", () =>
    Effect.gen(function* () {
      const core = yield* pooledPdfCore(Effect.succeed(singleResidentModule()));
      yield* Effect.forEach(
        Array.from({ length: 4 }, (_, index) => index),
        () =>
          Effect.gen(function* () {
            const session = yield* core.openSigningDocument([pdf], 16);
            const checked = yield* session.withAppendix(appendix, () => Effect.succeed(true));
            expect(checked).toEqual(Option.some(true));
            const digest = yield* session.digestUpdate("sha256", appendix, appendix);
            expect(Option.isSome(digest)).toBe(true);
          }).pipe(Effect.scoped),
        { discard: true },
      );
      const session = yield* Effect.scoped(core.openSigningDocument([pdf], 16));
      const error = yield* Effect.flip(session.digestUpdate("sha256", appendix, appendix));
      expect(error.code).toBe(PdfCoreErrorCodeValue.documentClosed);
    }).pipe(Effect.scoped),
  );

  it.effect("leaves no resident handle when opening or a session call is interrupted", () =>
    Effect.gen(function* () {
      const core = yield* pooledPdfCore(Effect.succeed(singleResidentModule()));
      yield* Effect.forEach(
        budgets,
        (budget) =>
          Effect.gen(function* () {
            const opened = yield* Effect.forkChild(
              Effect.scoped(
                Effect.andThen(core.openSigningDocument([pdf], 16), (session) =>
                  session.digestUpdate("sha256", appendix, appendix),
                ),
              ),
            );
            yield* Effect.replicateEffect(Effect.yieldNow, budget % 7, { discard: true });
            yield* Fiber.interrupt(opened);
            const reopened = yield* Effect.exit(Effect.scoped(core.openSigningDocument([pdf], 16)));
            expect(traps(reopened)).toBe(0);
            expect(Exit.isSuccess(reopened)).toBe(true);
          }).pipe(Effect.provideService(References.MaxOpsBeforeYield, budget)),
        { discard: true },
      );
    }).pipe(Effect.scoped),
  );

  it.effect("closes the appendix handle when its verification is interrupted", () =>
    Effect.gen(function* () {
      const core = yield* pooledPdfCore(Effect.succeed(singleResidentModule()));
      const session = yield* core.openSigningDocument([pdf], 16);
      yield* Effect.forEach(
        budgets,
        () =>
          Effect.gen(function* () {
            const entered = yield* Deferred.make<void>();
            const checking = yield* Effect.forkChild(
              session.withAppendix(appendix, () =>
                Deferred.succeed(entered, undefined).pipe(Effect.andThen(Effect.never)),
              ),
            );
            yield* Deferred.await(entered);
            yield* Fiber.interrupt(checking);
            const again = yield* Effect.exit(
              session.withAppendix(appendix, () => Effect.succeed(true)),
            );
            expect(traps(again)).toBe(0);
            expect(again).toEqual(Exit.succeed(Option.some(true)));
          }),
        { discard: true },
      );
    }).pipe(Effect.scoped),
  );

  it.effect("returns resident document memory to the allocator after release", () =>
    Effect.gen(function* () {
      const document = new Uint8Array(
        readFileSync(join(PDF_CORE_FIXTURES_DIR, "habilitacao-150.pdf")),
      );
      const module = new WebAssembly.Module(
        readFileSync(new URL("../../dist/wasm/signature-kit.wasm", import.meta.url)),
      );
      const core = yield* pooledPdfCore(Effect.succeed(module));
      const cycle = Effect.gen(function* () {
        const session = yield* core.openSigningDocument([document], 1 << 20);
        const fields = yield* session.fields;
        expect(fields.revisions.length).toBeGreaterThan(0);
        yield* session.signatures("verification");
      }).pipe(Effect.scoped);
      yield* cycle;
      const settled = yield* core.wasmMemoryBytes();
      yield* Effect.forEach(
        Array.from({ length: 24 }, () => cycle),
        (run) => run,
        {
          discard: true,
        },
      );
      expect(yield* core.wasmMemoryBytes()).toBe(settled);
    }).pipe(Effect.scoped),
  );
});
