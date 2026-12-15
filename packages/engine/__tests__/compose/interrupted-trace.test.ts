import { expect, it } from "@effect/vitest";
import { Effect, Exit, Fiber, Layer, Tracer } from "effect";
import { Digest } from "effect/crypto";
import { readFile } from "node:fs/promises";
import { compose, Document, Page, Text } from "../../dist/compose.js";
import { makeComposeRuntime } from "../../dist/composition/runtime.js";

const leb = (value: number) => {
  const bytes: number[] = [];
  let rest = value;
  do {
    const byte = rest & 0x7f;
    rest >>>= 7;
    bytes.push(rest === 0 ? byte : byte | 0x80);
  } while (rest !== 0);
  return bytes;
};

const readLeb = (bytes: Uint8Array, at: number) => {
  let value = 0;
  let shift = 0;
  let next = at;
  for (;;) {
    const byte = bytes[next] ?? 0;
    next += 1;
    value |= (byte & 0x7f) << shift;
    shift += 7;
    if ((byte & 0x80) === 0) return { value: value >>> 0, next };
  }
};

const capMemory = (bytes: Uint8Array, extraPages: number) => {
  const parts: Uint8Array[] = [bytes.subarray(0, 8)];
  let at = 8;
  while (at < bytes.length) {
    const id = bytes[at] ?? 0;
    const size = readLeb(bytes, at + 1);
    const end = size.next + size.value;
    if (id === 5) {
      const count = readLeb(bytes, size.next);
      expect(count.value).toBe(1);
      expect(bytes[count.next]).toBe(0);
      const initial = readLeb(bytes, count.next + 1).value;
      const body = [1, 1, ...leb(initial), ...leb(initial + extraPages)];
      parts.push(new Uint8Array([5, ...leb(body.length), ...body]));
    } else {
      parts.push(bytes.subarray(at, end));
    }
    at = end;
  }
  const out = new Uint8Array(parts.reduce((total, part) => total + part.length, 0));
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.length;
  }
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
      let loads = 0;
      const counted = Effect.sync(() => {
        loads += 1;
        return module;
      });
      const fonts = [{ family: "Plex Sans", weight: 400, style: "normal" as const, bytes: font }];
      const document = Document(Page([Text("Cancelamento durante a emissão dos spans.")]));
      let target: Fiber.Fiber<unknown, unknown> | undefined;
      const interrupting = Tracer.make({
        span: (options) => {
          if (options.name === "wasm.compose.paint") target?.interruptUnsafe();
          return Tracer.nativeTracer.span(options);
        },
      });
      yield* Effect.gen(function* () {
        expect((yield* compose(document, { fonts })).byteLength).toBeGreaterThan(0);
        let interrupted = 0;
        for (let attempt = 0; attempt < 600; attempt++) {
          const fiber = yield* Effect.forkChild(
            compose(document, { fonts }).pipe(
              Effect.withSpan("test.cancelled"),
              Effect.provideService(Tracer.Tracer, interrupting),
            ),
          );
          target = fiber;
          const exit = yield* Fiber.await(fiber);
          target = undefined;
          if (Exit.isFailure(exit) && Exit.hasInterrupts(exit)) interrupted += 1;
          else expect(Exit.isSuccess(exit)).toBe(true);
        }
        expect(interrupted).toBe(600);
        for (let control = 0; control < 20; control++) {
          expect((yield* compose(document, { fonts })).byteLength).toBeGreaterThan(0);
        }
        expect(loads).toBe(1);
      }).pipe(
        Effect.provide(
          makeComposeRuntime(counted, counted).pipe(Layer.provide(Digest.layerWebCrypto)),
        ),
      );
    }),
  60_000,
);
