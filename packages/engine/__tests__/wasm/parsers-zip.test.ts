import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import { Parsers, parsersFileLayer } from "@signature-kit/engine/parsers";
import { ParsersZip, parsersZipLayer } from "@signature-kit/engine/wasm/parsers-zip";
import { ParsersError } from "@signature-kit/engine/wasm/config";
import { Context, Effect, Exit, Layer, Ref } from "effect";
import { readFile } from "node:fs/promises";
import { decodeZipCreate, decodeZipExtract } from "../../dist/wasm/zip.js";

const parsersModule = Effect.promise(async () =>
  WebAssembly.compile(
    new Uint8Array(await readFile(new URL("../../dist/wasm/parsers.wasm", import.meta.url))),
  ),
);
const loadFailed = new ParsersError({ code: "wasmLoadFailed", phase: "fetch" });
const text = (value: string) => new TextEncoder().encode(value);

it.effect("creates archives that the full parsers service extracts", () =>
  Effect.gen(function* () {
    const zip = yield* ParsersZip;
    const archive = yield* zip.zipCreate([
      { name: "a.txt", data: "first" },
      { name: "b.bin", parts: [text("sec"), text("ond")], compression: "store" },
    ]);
    const entries = yield* Parsers.use((parsers) => parsers.zipExtract(archive));
    expect(entries.map(({ name, bytes }) => [name, new TextDecoder().decode(bytes)])).toEqual([
      ["a.txt", "first"],
      ["b.bin", "second"],
    ]);
  }).pipe(
    Effect.provide(
      Layer.mergeAll(
        parsersZipLayer(parsersModule),
        parsersFileLayer.pipe(Layer.provide(NodeServices.layer)),
      ),
    ),
  ),
);

const emptyModule = Effect.promise(() =>
  WebAssembly.compile(new Uint8Array([0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00])),
);
const invalidBytes = Effect.tryPromise({
  try: () => WebAssembly.compile(new Uint8Array([1, 2, 3])),
  catch: () => new ParsersError({ code: "wasmLoadFailed", phase: "compile" }),
});

it.effect("loads the module on first use and retries failed and incompatible loads", () =>
  Effect.gen(function* () {
    const attempts = yield* Ref.make(0);
    const sources = [Effect.fail(loadFailed), invalidBytes, emptyModule, parsersModule];
    const load = Effect.flatMap(
      Ref.getAndUpdate(attempts, (count) => count + 1),
      (count) => sources[Math.min(count, sources.length - 1)] ?? parsersModule,
    );
    const context = yield* Layer.build(parsersZipLayer(load));
    const zip = Context.get(context, ParsersZip);
    expect(yield* Ref.get(attempts)).toBe(0);
    for (const expected of [1, 2, 3]) {
      const failed = yield* Effect.flip(zip.zipCreate([{ name: "a", data: "a" }]));
      expect(failed).toMatchObject({ _tag: "ParsersError", code: "wasmLoadFailed" });
      expect(yield* Ref.get(attempts)).toBe(expected);
    }
    const archive = yield* zip.zipCreate([{ name: "a", data: "a" }]);
    expect(archive.byteLength).toBeGreaterThan(0);
    yield* zip.zipCreate([{ name: "b", data: "b" }]);
    expect(yield* Ref.get(attempts)).toBe(4);
  }).pipe(Effect.scoped),
);

it.effect("loads the module once for concurrent first calls", () =>
  Effect.gen(function* () {
    const attempts = yield* Ref.make(0);
    const load = Effect.andThen(
      Ref.update(attempts, (count) => count + 1),
      parsersModule,
    );
    const context = yield* Layer.build(parsersZipLayer(load));
    const zip = Context.get(context, ParsersZip);
    const archives = yield* Effect.forEach(
      Array.from({ length: 12 }, (_, index) => index),
      (index) => zip.zipCreate([{ name: `${index}.txt`, data: String(index) }]),
      { concurrency: "unbounded" },
    );
    expect(archives).toHaveLength(12);
    expect(yield* Ref.get(attempts)).toBe(1);
  }).pipe(Effect.scoped),
);

it("decodes ZIP results synchronously into an Exit", () => {
  const truncated = decodeZipCreate(new Uint8Array(4));
  expect(Exit.isFailure(truncated)).toBe(true);
  expect(Exit.isFailure(truncated) && truncated.cause.reasons[0]).toMatchObject({
    error: { _tag: "ParsersError", code: "invalidResult" },
  });
  const header = new DataView(new ArrayBuffer(12));
  header.setUint32(0, 0x5a58_4450, true);
  header.setUint32(4, 1, true);
  header.setUint32(8, 7, true);
  expect(Exit.isFailure(decodeZipExtract(new Uint8Array(header.buffer)))).toBe(true);
});
