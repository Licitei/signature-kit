import { expect, it } from "@effect/vitest";
import binaryen from "binaryen";
import { Cause, Deferred, Effect, Exit, Fiber, MutableRef, References, Tracer } from "effect";
import type { Scope } from "effect";
import { describe } from "vitest";
import { PdfCoreErrorCodeValue } from "../../dist/wasm/config.js";
import type { PdfCoreError } from "../../dist/wasm/config.js";
import { isWasmTrap } from "./wasm-trap.js";
import { makePdfCore, pdfCoreBytesSource, pooledPdfCore } from "../../dist/wasm/pdf-core.js";
import type { PdfCoreRangeSource, PdfCoreService } from "../../dist/wasm/pdf-core.js";
import { pooledSigningPdfCore } from "../../dist/wasm/signing-browser.js";
import { wasmInstanceRef } from "../../dist/wasm/instance.js";
import { livePdfCoreInstance, pooledPdfCoreInstance } from "../../dist/wasm/pdf-bindings.js";

const trappingPdfCore = (extraExports = "") => {
  const module = binaryen.parseText(`
    (module
      (memory (export "memory") 1)
      (global $poisoned (mut i32) (i32.const 0))
      (data (i32.const 64) "\\14\\00\\00\\00\\00\\00\\00\\00\\01\\00\\00\\00\\00\\00\\00\\00\\04\\00\\00\\00")
      (func $live (if (global.get $poisoned) (then (unreachable))))
      (func $trap (global.set $poisoned (i32.const 1)) (unreachable))
      (func (export "sk_alloc") (param i32) (result i32) (call $live) (i32.const 4096))
      (func (export "sk_free") (param i32 i32) (call $live))
      (func (export "pdf_core_sha2") (param i32 i32 i32 i32) (result i32) (unreachable))
      (func (export "pdf_core_inspect") (param i32 i32 i32 i32 i32) (result i32)
        (call $trap) (i32.const 0))
      (func (export "pdf_core_signatures") (param i32 i32 i32) (result i32)
        (call $trap) (i32.const 0))
      (func (export "pdf_core_find_text") (param i32 i32 i32 i32 i32 i32 i32 i32) (result i32)
        (call $trap) (i32.const 0))
      (func (export "pdf_core_signing_open") (param i32 i32) (result i32) (call $live) (i32.const 1))
      (func (export "pdf_core_signing_extend") (param i32 i32) (result i32) (call $live) (i32.const 2))
      (func (export "pdf_core_signing_buffer") (param i32) (result i32) (call $live) (i32.const 8192))
      (func (export "pdf_core_signing_close") (param i32) (call $live))
      (func (export "pdf_core_revision_complete") (param i32 i32 i32) (result i32)
        (call $live) (i32.const 1))
      (func (export "pdf_core_text") (param i32 i32 i32 i32 i32) (result i32)
        (call $trap) (i32.const 0))
      (func (export "pdf_core_lazy_open") (param i32 i32 i32 i32) (result i32)
        (call $live) (i32.const 1))
      (func (export "pdf_core_lazy_close") (param i32) (call $live))
      (func (export "pdf_core_lazy_full_bytes") (param i32) (result i32) (call $trap) (i32.const 0))
      (func (export "pdf_core_lazy_feed") (param i32 i32 i32 i32) (result i32)
        (call $trap) (i32.const 0))
      (func (export "pdf_core_lazy_plan") (param i32 i32 i32 i32 i32) (result i32)
        (call $live) (i32.const 64))
      (func (export "pdf_core_lazy_run") (param i32 i32 i32 i32) (result i32)
        (call $trap) (i32.const 0))
      (func (export "pdf_core_lazy_trim") (param i32 i32) (result i32) (call $live) (i32.const 0))
      ${extraExports})
  `);
  const binary = module.emitBinary();
  module.dispose();
  return new WebAssembly.Module(new Uint8Array(binary));
};

const pdf = new Uint8Array([0x25, 0x50, 0x44, 0x46]);

const countedLoad = () => {
  const module = trappingPdfCore();
  const loads = MutableRef.make(0);
  return {
    load: Effect.sync(() => {
      MutableRef.increment(loads);
      return module;
    }),
    loads: () => MutableRef.get(loads),
  };
};

const traps = (exit: Exit.Exit<unknown, unknown>) =>
  Exit.isFailure(exit)
    ? exit.cause.reasons.filter((reason) => Cause.isDieReason(reason) && isWasmTrap(reason.defect))
        .length
    : 0;

const interleaved = <A, E>(scenario: Effect.Effect<A, E>) =>
  Effect.forEach(
    Array.from({ length: 64 }, (_, index) => index + 1),
    (budget) => Effect.provideService(scenario, References.MaxOpsBeforeYield, budget),
    { discard: true },
  );

const closed = (error: PdfCoreError) => error.code === PdfCoreErrorCodeValue.documentClosed;

const sha2Trap = (core: Pick<PdfCoreService, "sha2">) =>
  Effect.exit(core.sha2("sha256", undefined, new Uint8Array(64))).pipe(
    Effect.map((exit) => expect(traps(exit)).toBe(1)),
  );

const traceExports = `
  (func (export "sk_trace_enable") (param i32) (call $live))
  (func (export "sk_trace_drain") (result i32) (call $live) (i32.const 0))`;

const forwardingTracer = Tracer.make({ span: (options) => Tracer.nativeTracer.span(options) });

describe("PDF core traps", () => {
  it.effect("routes trace enable and drain through the trap guard of a traced instance", () =>
    Effect.gen(function* () {
      const module = trappingPdfCore(traceExports);
      const loads = MutableRef.make(0);
      const core = yield* pooledPdfCore(
        Effect.sync(() => {
          MutableRef.increment(loads);
          return module;
        }),
      );
      const fresh = core.revisionComplete(pdf, pdf.byteLength);
      expect(yield* fresh).toBe(true);
      yield* sha2Trap(core);
      yield* Effect.gen(function* () {
        const session = yield* core.openSigningDocument([pdf], 16);
        expect(traps(yield* Effect.exit(session.signatures("dictionaries")))).toBe(1);
        expect(closed(yield* Effect.flip(session.signatures("dictionaries")))).toBe(true);
      }).pipe(Effect.scoped);
      expect(yield* fresh).toBe(true);
      expect(MutableRef.get(loads)).toBe(3);
    }).pipe(
      Effect.scoped,
      Effect.withSpan("test.operation"),
      Effect.provideService(Tracer.Tracer, forwardingTracer),
    ),
  );

  it.effect("poisons signing sessions and evicts only the trapped pooled instance", () =>
    Effect.gen(function* () {
      const { load, loads } = countedLoad();
      const core = yield* pooledPdfCore(load);
      const fresh = core.revisionComplete(pdf, pdf.byteLength);
      yield* Effect.gen(function* () {
        const session = yield* core.openSigningDocument([pdf], 16);
        expect(traps(yield* Effect.exit(session.signatures("dictionaries")))).toBe(1);
        const poisoned = yield* Effect.flip(session.signatures("dictionaries"));
        expect(closed(poisoned)).toBe(true);
        expect(poisoned.operation).toBe("pdfCore.signatures");
        expect(closed(yield* Effect.flip(session.withAppendix(pdf, () => Effect.void)))).toBe(true);
        const oversized = yield* Effect.flip(
          session.withAppendix(new Uint8Array(64), () => Effect.void),
        );
        expect(closed(oversized)).toBe(true);
        expect(closed(yield* Effect.flip(session.digestUpdate("sha256", pdf, pdf)))).toBe(true);
        expect(yield* fresh).toBe(true);
        expect(loads()).toBe(2);
      }).pipe(Effect.scoped);
      expect(yield* fresh).toBe(true);
      expect(loads()).toBe(2);
    }).pipe(Effect.scoped),
  );

  it.effect("keeps a replacement instance when a stale session meets a direct-call trap", () =>
    Effect.gen(function* () {
      const { load, loads } = countedLoad();
      const core = yield* pooledPdfCore(load);
      const fresh = core.revisionComplete(pdf, pdf.byteLength);
      yield* Effect.gen(function* () {
        const session = yield* core.openSigningDocument([pdf], 16);
        yield* sha2Trap(core);
        expect(yield* fresh).toBe(true);
        expect(loads()).toBe(2);
        expect(closed(yield* Effect.flip(session.signatures("dictionaries")))).toBe(true);
        expect(yield* fresh).toBe(true);
        expect(loads()).toBe(2);
      }).pipe(Effect.scoped);
      expect(yield* fresh).toBe(true);
      expect(loads()).toBe(2);
    }).pipe(Effect.scoped),
  );

  it.effect("fails nested appendix verification after its first trap", () =>
    Effect.gen(function* () {
      const core = yield* pooledPdfCore(countedLoad().load);
      const session = yield* core.openSigningDocument([pdf], 16);
      const second = yield* session.withAppendix(pdf, (verification) =>
        Effect.gen(function* () {
          expect(traps(yield* Effect.exit(verification.signatures("dictionaries")))).toBe(1);
          return yield* Effect.flip(verification.signatures("dictionaries"));
        }),
      );
      expect(second._tag === "Some" && closed(second.value)).toBe(true);
    }).pipe(Effect.scoped),
  );

  it.effect("traps once when lazy feeding fails and closes the document cleanly", () =>
    Effect.gen(function* () {
      const { load, loads } = countedLoad();
      const core = yield* pooledPdfCore(load);
      yield* Effect.gen(function* () {
        const document = yield* core.openLazy(pdfCoreBytesSource(pdf));
        expect(traps(yield* Effect.exit(document.text()))).toBe(1);
        expect(closed(yield* Effect.flip(document.text()))).toBe(true);
        expect(closed(yield* Effect.flip(document.findText({ query: "a" })))).toBe(true);
      }).pipe(Effect.scoped);
      expect(yield* core.revisionComplete(pdf, pdf.byteLength)).toBe(true);
      expect(loads()).toBe(2);
    }).pipe(Effect.scoped),
  );

  it.effect("rejects lazy findText after a sibling trap", () =>
    Effect.gen(function* () {
      const core = yield* pooledPdfCore(countedLoad().load);
      const document = yield* core.openLazy(pdfCoreBytesSource(pdf));
      yield* sha2Trap(core);
      const error = yield* Effect.flip(document.findText({ query: "a" }));
      expect(closed(error)).toBe(true);
      expect(error.operation).toBe("pdfCore.findText");
    }).pipe(Effect.scoped),
  );

  it.effect("stops a suspended lazy read from re-entering a trapped instance", () =>
    Effect.gen(function* () {
      const { load, loads } = countedLoad();
      const core = yield* pooledPdfCore(load);
      const requested = yield* Deferred.make<void>();
      const release = yield* Deferred.make<void>();
      const source: PdfCoreRangeSource = {
        size: pdf.byteLength,
        read: (offset, length) =>
          Deferred.succeed(requested, undefined).pipe(
            Effect.andThen(Deferred.await(release)),
            Effect.as(pdf.subarray(offset, offset + length)),
          ),
      };
      const document = yield* core.openLazy(source);
      const reading = yield* Effect.forkChild(Effect.flip(document.text()));
      yield* Deferred.await(requested);
      yield* sha2Trap(core);
      expect(yield* core.revisionComplete(pdf, pdf.byteLength)).toBe(true);
      expect(loads()).toBe(2);
      yield* Deferred.succeed(release, undefined);
      expect(closed(yield* Fiber.join(reading))).toBe(true);
      expect(yield* core.revisionComplete(pdf, pdf.byteLength)).toBe(true);
      expect(loads()).toBe(2);
    }).pipe(Effect.scoped),
  );

  const pools = [
    { name: "PDF core pool", make: pooledPdfCore },
    {
      name: "browser signing pool",
      make: (load: Effect.Effect<WebAssembly.Module>) =>
        Effect.map(
          pooledSigningPdfCore(load, () => Effect.die("ZIP creation is not part of this test.")),
          ({ service }) => service,
        ),
    },
  ];

  for (const { name, make } of pools) {
    it.effect(`lets only one concurrent call trap an instance in the ${name}`, () =>
      Effect.gen(function* () {
        const core = yield* make(countedLoad().load);
        const session = yield* core.openSigningDocument([pdf], 16);
        const exits: ReadonlyArray<Exit.Exit<unknown, PdfCoreError>> = yield* Effect.all(
          [
            Effect.exit(session.signatures("dictionaries")),
            ...Array.from({ length: 8 }, () =>
              Effect.exit(core.revisionComplete(pdf, pdf.byteLength)),
            ),
          ],
          { concurrency: "unbounded" },
        );
        expect(exits.reduce((total, exit) => total + traps(exit), 0)).toBe(1);
        for (const exit of exits) {
          if (Exit.isFailure(exit) && traps(exit) === 0) {
            const error = Cause.findErrorOption(exit.cause);
            expect(error._tag === "Some" && closed(error.value)).toBe(true);
          }
        }
      }).pipe(Effect.scoped, interleaved),
    );

    it.effect(`replaces a trapped instance once under concurrent calls in the ${name}`, () =>
      Effect.gen(function* () {
        const { load, loads } = countedLoad();
        const core = yield* make(load);
        yield* Effect.gen(function* () {
          const session = yield* core.openSigningDocument([pdf], 16);
          expect(traps(yield* Effect.exit(session.signatures("dictionaries")))).toBe(1);
        }).pipe(Effect.scoped);
        const fresh = core.revisionComplete(pdf, pdf.byteLength);
        expect(
          yield* Effect.all(
            Array.from({ length: 8 }, () => fresh),
            { concurrency: "unbounded" },
          ),
        ).toEqual(Array.from({ length: 8 }, () => true));
        expect(loads()).toBe(2);
      }).pipe(Effect.scoped, interleaved),
    );
  }

  it.effect("releases a trapped instance when its last borrower leaves", () =>
    Effect.gen(function* () {
      const released = MutableRef.make(0);
      const module = trappingPdfCore();
      const ref = yield* wasmInstanceRef(
        Effect.acquireRelease(
          pooledPdfCoreInstance((host) => makePdfCore(module, host)),
          () => Effect.sync(() => MutableRef.increment(released)),
        ),
      );
      const borrow = <A, E>(use: (core: PdfCoreService) => Effect.Effect<A, E, Scope.Scope>) =>
        Effect.scoped(livePdfCoreInstance(ref, use));
      yield* borrow((core) => core.revisionComplete(pdf, pdf.byteLength));
      expect(MutableRef.get(released)).toBe(0);
      yield* sha2Trap({ sha2: (...input) => borrow((core) => core.sha2(...input)) });
      expect(MutableRef.get(released)).toBe(1);
      yield* Effect.scoped(
        Effect.gen(function* () {
          const session = yield* livePdfCoreInstance(ref, (core) =>
            core.openSigningDocument([pdf], 16),
          );
          expect(traps(yield* Effect.exit(session.signatures("dictionaries")))).toBe(1);
          expect(MutableRef.get(released)).toBe(1);
        }),
      );
      expect(MutableRef.get(released)).toBe(2);
    }).pipe(Effect.scoped),
  );

  it.effect("applies the same trap policy to the browser signing pool", () =>
    Effect.gen(function* () {
      const { load, loads } = countedLoad();
      const { service: core } = yield* pooledSigningPdfCore(load, () =>
        Effect.die("ZIP creation is not part of this test."),
      );
      const fresh = core.revisionComplete(pdf, pdf.byteLength);
      yield* Effect.gen(function* () {
        const session = yield* core.openSigningDocument([pdf], 16);
        const other = yield* core.openSigningDocument([pdf], 16);
        expect(traps(yield* Effect.exit(session.signatures("dictionaries")))).toBe(1);
        expect(closed(yield* Effect.flip(session.signatures("dictionaries")))).toBe(true);
        expect(closed(yield* Effect.flip(other.changes(0)))).toBe(true);
        expect(yield* fresh).toBe(true);
        yield* sha2Trap(core);
        expect(yield* fresh).toBe(true);
        expect(loads()).toBe(3);
      }).pipe(Effect.scoped);
      expect(yield* fresh).toBe(true);
      expect(loads()).toBe(3);
    }).pipe(Effect.scoped),
  );
});
