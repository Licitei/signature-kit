import { pdfBackendTestLayer } from "./fixtures/pdf-backend.js";
import { it } from "@effect/vitest";
import { PdfCore, pdfCoreBytesSource } from "@signature-kit/engine/wasm/pdf-core";
import { Cause, Context, Deferred, Effect, Exit, Fiber, Layer } from "effect";
import { readFile } from "node:fs/promises";
import { expect } from "vitest";
import { recordSpans } from "../../../tooling/testing/tracing.ts";
import {
  Documents,
  PdfEngine,
  localRuntimeLayer,
  webCryptoLayer,
  pdfEngineLayer,
} from "../src/engine.js";
import { createPages } from "../../../tooling/testing/fixtures/local/pdf.js";
import { DocumentStore, PdfRevisions } from "../src/engine-internals.js";
import { PdfCoreRevisionChangeKindSchema } from "../src/wasm/config.js";
import type { PdfCoreSigningSession } from "../src/wasm/pdf-signing-session.js";
import { decodeRevisionChanges, payloadWriter } from "../src/wasm/signing-payload.js";
import { codecsTestLayer } from "./fixtures/codecs.js";

const layer = pdfEngineLayer.pipe(
  Layer.provideMerge(
    localRuntimeLayer().pipe(Layer.provideMerge(Layer.mergeAll(webCryptoLayer, codecsTestLayer))),
  ),
  Layer.provideMerge(pdfBackendTestLayer),
);

it.effect("inspects and renders a cropped, rotated document through one cached WASM handle", () =>
  Effect.gen(function* () {
    const documents = yield* Documents;
    const pdf = yield* PdfEngine;
    const { handle } = yield* documents.open(createPages(2));

    const { spans, exit } = yield* recordSpans(
      Effect.gen(function* () {
        const inspection = yield* pdf.inspect(handle);
        expect(inspection).toEqual({
          pageCount: 2,
          pages: Array.from({ length: 2 }, () => ({
            mediaBox: [0, 0, 220, 160],
            cropBox: [20, 10, 200, 130],
            rotate: 90,
            userUnit: 1,
          })),
        });
        const first = yield* pdf.renderPage({ handle, pageIndex: 0, scale: 1 });
        expect(first.viewport).toEqual({
          rotation: 90,
          width: 120,
          height: 180,
          transform: [0, 1, 1, 0, -10, -20],
        });
        const second = yield* pdf.renderPage({ handle, pageIndex: 1, scale: 2, rotation: 90 });
        expect(second.viewport).toEqual({
          rotation: 180,
          width: 360,
          height: 240,
          transform: [-2, 0, 0, 2, 400, -20],
        });
        expect(second.list.pageIndex).toBe(1);
        expect(
          yield* Effect.flip(pdf.renderPage({ handle, pageIndex: 2, scale: 1 })),
        ).toMatchObject({
          code: "invalidPageIndex",
          pdfCode: "pdfCore.PAGE_OUT_OF_RANGE",
        });
      }),
    );
    yield* exit;
    expect(spans.filter(({ name }) => name === "pdfCore.openLazy")).toHaveLength(1);

    yield* documents.release(handle);
    yield* documents.release(handle);
    expect(yield* Effect.flip(pdf.inspect(handle))).toMatchObject({ code: "unknownHandle" });
    expect(yield* Effect.flip(pdf.renderPage({ handle, pageIndex: 0, scale: 1 }))).toMatchObject({
      code: "unknownHandle",
    });
    const reopened = yield* documents.open(createPages(2));
    const next = yield* recordSpans(
      pdf.renderPage({ handle: reopened.handle, pageIndex: 0, scale: 1 }),
    );
    yield* next.exit;
    expect(next.spans.filter(({ name }) => name === "pdfCore.openLazy")).toHaveLength(1);

    const malformed = yield* documents.open(new Uint8Array([37, 80, 68, 70]));
    expect(yield* Effect.flip(pdf.inspect(malformed.handle))).toMatchObject({
      code: "pdfInspectFailed",
      pdfCode: "pdfCore.INVALID_PDF",
    });
  }).pipe(Effect.provide(layer)),
);

it.effect("caches layout per handle and normalized pageIndexes until release", () =>
  Effect.gen(function* () {
    const documents = yield* Documents;
    const revisions = yield* PdfRevisions;
    const revision = yield* documents.open(createPages(3));

    const first = yield* recordSpans(
      revisions.withRevision(revision, ({ layout }) =>
        Effect.gen(function* () {
          const a = yield* layout([2, 0]);
          const b = yield* layout([0, 2, 0]);
          const all = yield* layout();
          const allAgain = yield* layout();
          expect(b).toBe(a);
          expect(allAgain).toBe(all);
          expect(all.pages).toHaveLength(3);
          expect(a.text.map((page) => page.pageIndex)).toEqual(
            b.text.map((page) => page.pageIndex),
          );
        }),
      ),
    );
    yield* first.exit;
    expect(first.spans.filter(({ name }) => name === "pdfCore.inspect")).toHaveLength(2);

    yield* documents.release(revision.handle);
    const reopened = yield* documents.open(createPages(3));
    const second = yield* recordSpans(
      revisions.withRevision(reopened, ({ layout }) => layout([0, 2])),
    );
    yield* second.exit;
    expect(second.spans.filter(({ name }) => name === "pdfCore.inspect")).toHaveLength(1);
    yield* documents.release(reopened.handle);
  }).pipe(Effect.provide(layer)),
);

it("decodes every revision change kind and rejects malformed result frames", () => {
  const writer = payloadWriter();
  const kinds = PdfCoreRevisionChangeKindSchema.literals;
  [0x48435350, 1, 0, 0, kinds.length].forEach(writer.u32);
  for (const index of kinds.keys()) [index + 1, 0, index, 1, 100, 0].forEach(writer.u32);
  writer.u32(0);
  const bytes = writer.finish();
  expect(decodeRevisionChanges(bytes)?.changes.map((entry) => entry.kind)).toEqual(kinds);
  expect(decodeRevisionChanges(bytes.subarray(0, -1))).toBeUndefined();
  expect(decodeRevisionChanges(bytes.slice().fill(0, 0, 4))).toBeUndefined();
  expect(decodeRevisionChanges(bytes.slice().fill(0, 4, 8))).toBeUndefined();
});

it.effect("encodes binary payloads across buffer growth without extra copies", () =>
  Effect.sync(() => {
    const writer = payloadWriter();
    writer.u32(0x12345678);
    writer.u64(0x1_0000_0002);
    writer.f64(42.5);
    const large = new Uint8Array(400).fill(0xab);
    writer.bytes(large);
    const label = "Assinatura Eletrônica · Licitei 🚀";
    writer.text(label);
    const out = writer.finish();
    const view = new DataView(out.buffer, out.byteOffset, out.byteLength);
    expect(view.getUint32(0, true)).toBe(0x12345678);
    expect(view.getUint32(4, true) + view.getUint32(8, true) * 0x1_0000_0000).toBe(0x1_0000_0002);
    expect(view.getFloat64(12, true)).toBe(42.5);
    expect(view.getUint32(20, true)).toBe(400);
    expect(out.subarray(24, 424)).toEqual(large);
    const labelBytes = new TextEncoder().encode(label);
    expect(view.getUint32(424, true)).toBe(labelBytes.byteLength);
    expect(out.subarray(428)).toEqual(labelBytes);
    expect(out.byteLength).toBe(428 + labelBytes.byteLength);
  }),
);

it.effect("optimizes a document revision into a new immutable revision", () =>
  Effect.gen(function* () {
    const documents = yield* Documents;
    const pdf = yield* PdfEngine;
    const input = createPages(2);
    const original = yield* documents.open(input);
    const { exit, spans } = yield* recordSpans(pdf.optimize(original));
    const optimized = yield* exit;
    const stored = yield* (yield* DocumentStore).loadRevision(optimized.revision.handle);
    expect(stored.parts).toHaveLength(1);
    expect(stored.parts[0]?.byteLength).toBe(optimized.revision.byteLength);
    expect(
      spans
        .filter(({ name }) => name === "pdfCore.wasm.copyOut")
        .map(({ attributes }) => attributes["signature_kit.wasm.output_bytes"]),
    ).toEqual([optimized.revision.byteLength]);
    expect(optimized.stats.inputBytes).toBe(input.byteLength);
    expect(optimized.stats.outputBytes).toBeGreaterThan(0);
    expect(yield* documents.export(original.handle)).toEqual(input);
    const transformed = yield* pdf.transform(original, [
      { op: "rotate", degrees: 90, pages: [{ start: 0, end: 0 }] },
    ]);
    expect(transformed.revision.handle).not.toBe(original.handle);
    const split = yield* pdf.split(original, { kind: "everyPages", pages: 1 });
    expect(split.revisions).toHaveLength(2);
    expect(split.overBudget).toEqual([]);
    const inspection = yield* pdf.inspect(optimized.revision.handle);
    expect(inspection.pageCount).toBe(2);
    yield* documents.release(original.handle);
    yield* documents.release(transformed.revision.handle);
    for (const revision of split.revisions) {
      yield* documents.release(revision.handle);
    }
    yield* documents.release(optimized.revision.handle);
  }).pipe(Effect.provide(layer)),
);

it.effect("closes the parsed cache and the document store with the layer scope", () =>
  Effect.gen(function* () {
    const { documents, pdf, handle } = yield* Effect.scoped(
      Effect.gen(function* () {
        const context = yield* Layer.build(layer);
        const documents = Context.get(context, Documents);
        const pdf = Context.get(context, PdfEngine);
        const { handle } = yield* documents.open(createPages(1));
        yield* pdf.renderPage({ handle, pageIndex: 0, scale: 1 });
        return { documents, pdf, handle };
      }),
    );
    expect(yield* Effect.flip(documents.export(handle))).toMatchObject({ code: "runtimeClosed" });
    const inspect = yield* Effect.exit(pdf.inspect(handle));
    expect(Exit.isFailure(inspect) && Cause.hasInterruptsOnly(inspect.cause)).toBe(true);
  }),
);

it.effect("measures reopening versus keeping the parsed document between renders", () =>
  Effect.gen(function* () {
    const documents = yield* Documents;
    const pdf = yield* PdfEngine;
    const core = yield* PdfCore;
    const habilitacao = yield* Effect.promise(
      async () =>
        new Uint8Array(
          await readFile(
            new URL("../../../crates/pdf/tests/fixtures/pdf/habilitacao-150.pdf", import.meta.url),
          ),
        ),
    );
    const sources = [
      { name: "generated-200", bytes: createPages(200) },
      { name: "habilitacao-150", bytes: habilitacao },
    ];
    const pages = Array.from({ length: 40 }, (_, index) => index + 1);
    const time = <A, E>(operation: (pageIndex: number) => Effect.Effect<A, E>) =>
      Effect.gen(function* () {
        const start = performance.now();
        yield* Effect.forEach(pages, operation, { discard: true });
        return (performance.now() - start) / pages.length;
      });
    for (const { name, bytes } of sources) {
      const { handle } = yield* documents.open(bytes);
      const warmup = yield* pdf.renderPage({ handle, pageIndex: 0, scale: 1 });
      expect(warmup.list.ops.byteLength).toBeGreaterThan(0);

      const cachedMs = yield* time((pageIndex) => pdf.renderPage({ handle, pageIndex, scale: 1 }));
      const reopenedLazyMs = yield* time((pageIndex) =>
        core.openLazy(pdfCoreBytesSource(bytes)).pipe(
          Effect.flatMap((document) =>
            document.renderPages({ pageIndexes: [pageIndex], scale: 1 }),
          ),
          Effect.scoped,
        ),
      );
      const eagerMs = yield* time((pageIndex) =>
        core.renderPages(bytes, { pageIndexes: [pageIndex], scale: 1 }),
      );
      yield* documents.release(handle);
      console.info({ name, measuredPages: pages.length, cachedMs, reopenedLazyMs, eagerMs });
    }
  }).pipe(Effect.provide(layer)),
);

it.effect(
  "holds a revision session for the callback lifetime across release and interruption",
  () =>
    Effect.gen(function* () {
      const documents = yield* Documents;
      const revisions = yield* PdfRevisions;
      const closed = (session: PdfCoreSigningSession) =>
        Effect.flip(session.fields).pipe(Effect.map(({ code }) => code));

      const completed = yield* documents.open(createPages(1));
      const entered = yield* Deferred.make<PdfCoreSigningSession>();
      const proceed = yield* Deferred.make<void>();
      const finishing = yield* revisions
        .withRevision(completed, (source) =>
          Effect.gen(function* () {
            const session = yield* source.signing;
            yield* Deferred.succeed(entered, session);
            yield* Deferred.await(proceed);
            return { session, fields: yield* session.fields };
          }),
        )
        .pipe(Effect.forkChild);
      const held = yield* Deferred.await(entered);
      yield* documents.release(completed.handle);
      expect((yield* held.fields).fields).toEqual([]);
      yield* Deferred.succeed(proceed, undefined);
      const { session, fields } = yield* Fiber.join(finishing);
      expect(fields.fields).toEqual([]);
      expect(yield* closed(session)).toBe("pdfCore.DOCUMENT_CLOSED");

      const interrupted = yield* documents.open(createPages(1));
      const parked = yield* Deferred.make<PdfCoreSigningSession>();
      const waiting = yield* revisions
        .withRevision(interrupted, (source) =>
          source.signing.pipe(
            Effect.tap((session) => Deferred.succeed(parked, session)),
            Effect.andThen(Effect.never),
          ),
        )
        .pipe(Effect.forkChild);
      const parkedSession = yield* Deferred.await(parked);
      yield* documents.release(interrupted.handle);
      expect((yield* parkedSession.fields).fields).toEqual([]);
      yield* Fiber.interrupt(waiting);
      expect(yield* closed(parkedSession)).toBe("pdfCore.DOCUMENT_CLOSED");

      const idle = yield* documents.open(createPages(1));
      const idleSession = yield* revisions.withRevision(idle, (source) => source.signing);
      expect((yield* idleSession.fields).fields).toEqual([]);
      yield* documents.release(idle.handle);
      expect(yield* closed(idleSession)).toBe("pdfCore.DOCUMENT_CLOSED");
    }).pipe(Effect.provide(layer)),
);

it.effect("rejects fresh reads of a released document while its revision lease is active", () =>
  Effect.gen(function* () {
    const documents = yield* Documents;
    const pdf = yield* PdfEngine;
    const revisions = yield* PdfRevisions;
    const revision = yield* documents.open(createPages(2));
    const { handle } = revision;
    yield* pdf.inspect(handle);
    yield* pdf.readPage({ handle, pageIndex: 0 });
    yield* pdf.renderPage({ handle, pageIndex: 0, scale: 1 });

    const entered = yield* Deferred.make<PdfCoreSigningSession>();
    const proceed = yield* Deferred.make<void>();
    const leased = yield* revisions
      .withRevision(revision, (source) =>
        Effect.gen(function* () {
          const session = yield* source.signing;
          yield* Deferred.succeed(entered, session);
          yield* Deferred.await(proceed);
          return yield* session.fields;
        }),
      )
      .pipe(Effect.forkChild);
    const held = yield* Deferred.await(entered);
    yield* documents.release(handle);

    expect(yield* Effect.flip(documents.validate(revision))).toMatchObject({
      code: "unknownHandle",
    });
    expect(yield* Effect.flip(pdf.readPage({ handle, pageIndex: 0 }))).toMatchObject({
      code: "unknownHandle",
    });
    expect(yield* Effect.flip(pdf.renderPage({ handle, pageIndex: 1, scale: 1 }))).toMatchObject({
      code: "unknownHandle",
    });
    expect(yield* Effect.flip(pdf.inspect(handle))).toMatchObject({ code: "unknownHandle" });
    expect((yield* held.fields).fields).toEqual([]);

    yield* Deferred.succeed(proceed, undefined);
    expect((yield* Fiber.join(leased)).fields).toEqual([]);
    expect((yield* Effect.flip(held.fields)).code).toBe("pdfCore.DOCUMENT_CLOSED");
  }).pipe(Effect.provide(layer)),
);
