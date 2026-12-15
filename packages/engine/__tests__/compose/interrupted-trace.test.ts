import { expect, it } from "@effect/vitest";
import { Effect, Exit, Fiber, Layer, MutableRef, Ref, Tracer } from "effect";
import { Digest } from "effect/crypto";
import { readFile } from "node:fs/promises";
import { compose, Document, Page, Text } from "../../dist/compose.js";
import { makeComposeRuntime } from "../../dist/composition/runtime.js";

const leb = (value: number): number[] => {
  const byte = value & 0x7f;
  const rest = value >>> 7;
  return rest === 0 ? [byte] : [byte | 0x80, ...leb(rest)];
};

const readLeb = (bytes: Uint8Array, at: number) => {
  const terminator = bytes.subarray(at).findIndex((byte) => (byte & 0x80) === 0);
  const next = terminator < 0 ? Math.max(at, bytes.length) + 1 : at + terminator + 1;
  const value = bytes
    .subarray(at, next)
    .reduce((total, byte, index) => total | ((byte & 0x7f) << (7 * index)), 0);
  return { value: value >>> 0, next };
};

const capMemory = (bytes: Uint8Array, extraPages: number) => {
  const sections = (at: number): Uint8Array[] => {
    if (at >= bytes.length) return [];
    const id = bytes[at] ?? 0;
    const size = readLeb(bytes, at + 1);
    const end = size.next + size.value;
    if (id !== 5) return [bytes.subarray(at, end), ...sections(end)];
    const count = readLeb(bytes, size.next);
    expect(count.value).toBe(1);
    expect(bytes[count.next]).toBe(0);
    const initial = readLeb(bytes, count.next + 1).value;
    const body = [1, 1, ...leb(initial), ...leb(initial + extraPages)];
    return [new Uint8Array([5, ...leb(body.length), ...body]), ...sections(end)];
  };
  const parts = [bytes.subarray(0, 8), ...sections(8)];
  const out = new Uint8Array(parts.reduce((total, part) => total + part.length, 0));
  parts.reduce((offset, part) => {
    out.set(part, offset);
    return offset + part.length;
  }, 0);
  return out;
};

it.effect(
  "frees the composed output when interrupted while its WASM spans are emitted",
  () =>
    Effect.gen(function* () {
      const load = (file: string) => readFile(new URL("../../dist/wasm/" + file, import.meta.url));
      const [wasm, font] = yield* Effect.promise(() =>
        Promise.all([load("compose.wasm"), load("IBMPlexSans-Regular.ttf")]),
      );
      const module = yield* Effect.promise(() => WebAssembly.compile(capMemory(wasm, 32)));
      const loads = yield* Ref.make(0);
      const counted = Ref.update(loads, (count) => count + 1).pipe(Effect.as(module));
      const fonts = [{ family: "Plex Sans", weight: 400, style: "normal" as const, bytes: font }];
      const document = Document(Page([Text("Cancelamento durante a emissão dos spans.")]));
      const target = MutableRef.make<Fiber.Fiber<unknown, unknown> | undefined>(undefined);
      const interrupting = Tracer.make({
        span: (options) => {
          if (options.name === "wasm.compose.paint") MutableRef.get(target)?.interruptUnsafe();
          return Tracer.nativeTracer.span(options);
        },
      });
      yield* Effect.gen(function* () {
        expect((yield* compose(document, { fonts })).byteLength).toBeGreaterThan(0);
        const attempts = yield* Effect.forEach(Array.from({ length: 600 }), () =>
          Effect.gen(function* () {
            const fiber = yield* Effect.forkChild(
              compose(document, { fonts }).pipe(
                Effect.withSpan("test.cancelled"),
                Effect.provideService(Tracer.Tracer, interrupting),
              ),
            );
            MutableRef.set(target, fiber);
            const exit = yield* Fiber.await(fiber);
            MutableRef.set(target, undefined);
            if (Exit.isFailure(exit) && Exit.hasInterrupts(exit)) return true;
            expect(Exit.isSuccess(exit)).toBe(true);
            return false;
          }),
        );
        expect(attempts.filter(Boolean).length).toBe(600);
        yield* Effect.forEach(
          Array.from({ length: 20 }),
          () =>
            compose(document, { fonts }).pipe(
              Effect.map((bytes) => expect(bytes.byteLength).toBeGreaterThan(0)),
            ),
          { discard: true },
        );
        expect(yield* Ref.get(loads)).toBe(1);
      }).pipe(
        Effect.provide(
          makeComposeRuntime(counted, counted).pipe(Layer.provide(Digest.layerWebCrypto)),
        ),
      );
    }),
  60_000,
);
