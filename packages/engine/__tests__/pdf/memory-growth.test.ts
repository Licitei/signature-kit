import { readFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it } from "@effect/vitest";
import { Effect, Option, References } from "effect";
import { describe } from "vitest";
import { pooledPdfCore } from "../../dist/wasm/pdf-core.js";
import { PDF_CORE_FIXTURES_DIR } from "./corpus.ts";

const module = new WebAssembly.Module(
  readFileSync(new URL("../../dist/wasm/signature-kit.wasm", import.meta.url)),
);
const document = new Uint8Array(readFileSync(join(PDF_CORE_FIXTURES_DIR, "habilitacao-150.pdf")));
const largeMerge = Array.from({ length: 16 }, () => ({ pdf: document }));
const pages = { pageIndexes: [0, 1, 2] };

const reads = (core: Effect.Success<ReturnType<typeof pooledPdfCore>>) =>
  [
    core.inspect(document, { text: true, links: true, graphics: true }),
    core.text(document),
    core.renderPages(document, pages),
    core.tables(document),
    core.document(document),
  ] as const;

const sha256 = (bytes: Uint8Array) =>
  Effect.promise(() => crypto.subtle.digest("SHA-256", new Uint8Array(bytes))).pipe(
    Effect.map((digest) => new Uint8Array(digest)),
  );

const delays = Array.from({ length: 24 }, (_, index) => index * 3);
const digestDelays = Array.from({ length: 48 }, (_, index) => index);

const delayed = <A, E>(delay: number, effect: Effect.Effect<A, E>) =>
  Effect.andThen(Effect.replicateEffect(Effect.yieldNow, delay, { discard: true }), effect);

describe("PDF core memory growth", () => {
  it.effect(
    "decodes concurrent reads that interleave with a growing merge",
    () =>
      Effect.gen(function* () {
        const serial = yield* pooledPdfCore(Effect.succeed(module));
        const expected = yield* Effect.all(reads(serial));
        yield* Effect.forEach(
          delays,
          (delay) =>
            Effect.gen(function* () {
              const core = yield* pooledPdfCore(Effect.succeed(module));
              const before = yield* core.wasmMemoryBytes();
              const [merged, ...decoded] = yield* Effect.all(
                [delayed(delay, core.merge(largeMerge)), ...reads(core)],
                { concurrency: "unbounded" },
              ).pipe(Effect.provideService(References.MaxOpsBeforeYield, 1));
              expect(yield* core.wasmMemoryBytes()).toBeGreaterThan(before);
              expect(merged.byteLength).toBeGreaterThan(document.byteLength);
              expect(decoded).toEqual(expected);
            }).pipe(Effect.scoped),
          { discard: true },
        );
      }),
    60_000,
  );

  it.effect(
    "hashes a resident signing document while another call grows memory",
    () =>
      Effect.gen(function* () {
        const before = new Uint8Array([1, 2, 3]);
        const after = new Uint8Array([4, 5]);
        const whole = new Uint8Array(document.byteLength + before.byteLength + after.byteLength);
        whole.set(document);
        whole.set(before, document.byteLength);
        whole.set(after, document.byteLength + before.byteLength);
        const expected = yield* sha256(whole);
        yield* Effect.forEach(
          digestDelays,
          (delay) =>
            Effect.gen(function* () {
              const core = yield* pooledPdfCore(Effect.succeed(module));
              const session = yield* core.openSigningDocument([document], 16);
              const memory = yield* core.wasmMemoryBytes();
              const [, digest] = yield* Effect.all(
                [
                  core.merge(largeMerge),
                  delayed(delay, session.digestUpdate("sha256", before, after)),
                ],
                { concurrency: "unbounded" },
              ).pipe(Effect.provideService(References.MaxOpsBeforeYield, 1));
              expect(yield* core.wasmMemoryBytes()).toBeGreaterThan(memory);
              expect(digest).toEqual(Option.some(expected));
            }).pipe(Effect.scoped),
          { discard: true },
        );
      }),
    60_000,
  );
});
