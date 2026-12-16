import { stampingBackendTestLayer } from "./fixtures/pdf-backend.js";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import {
  A1Sessions,
  Documents,
  LocalRuntime,
  localRuntimeLayer,
  pdfEngineLayer,
} from "@signature-kit/engine/engine";
import { pdfSignaturesLayer, withA1 } from "@signature-kit/engine/pdf-signatures";
import { stampResolverLayer } from "@signature-kit/engine/pdf-stamps";
import { Handle } from "@signature-kit/engine/rpc-signing";
import type { A1Signer } from "@signature-kit/engine/rpc-signing";
import { stampConfig } from "@signature-kit/engine/stamp";
import { PdfCoreError, PdfCoreErrorCodeValue } from "@signature-kit/engine/wasm/config";
import { codecsFileLayer } from "@signature-kit/engine/wasm/file";
import { makeLazyPdfCore } from "@signature-kit/engine/wasm/pdf-core";
import { PdfTools } from "@signature-kit/engine/wasm/pdf-signing-core";
import { Deferred, Effect, Exit, Fiber, Layer, Redacted, Schedule, Tracer } from "effect";
import { Digest, SecureRandom, Signature } from "effect/crypto";
import { readFile } from "node:fs/promises";
import { localHttpServer } from "../../../tooling/testing/local-http.js";
import type { LocalResponse } from "../../../tooling/testing/local-http.js";

const fixture = (path: string) =>
  Effect.promise(
    async () =>
      new Uint8Array(await readFile(new URL(`../../../tooling/testing/${path}`, import.meta.url))),
  );

const credentials = Effect.map(fixture("fixtures/cosign/ecpf.p12"), (pfx) => ({
  pfx: Redacted.make(pfx),
  password: Redacted.make("changeit"),
}));

const request = Effect.map(
  fixture("fixtures/cosign/sent.pdf"),
  (pdf) =>
    ({
      pdf,
      field: { kind: "create", name: "Interrupted", page: 0, rect: [48, 48, 288, 128] },
      stamp: stampConfig("classic"),
      policy: "cades",
    }) as const,
);

const deterministicRandom = () => {
  const state = { next: 0 };
  const bytesAt = (index: number, size: number) => {
    const bytes = new Uint8Array(size);
    new DataView(bytes.buffer).setUint32(0, index, true);
    bytes[size - 1] = 0xa5;
    return bytes;
  };
  const random = SecureRandom.make((size) => {
    state.next += 1;
    return bytesAt(state.next, size);
  });
  const issued = (from: number) =>
    Effect.suspend(() =>
      Effect.forEach(
        Array.from({ length: state.next - from }, (_, index) => from + index + 1),
        (index) => SecureRandom.make((size) => bytesAt(index, size)).uuidV4(),
      ),
    );
  return { random, issued, state };
};

const runtime = (random: SecureRandom.SecureRandom["Service"], tools?: Layer.Layer<PdfTools>) =>
  stampResolverLayer.pipe(
    Layer.provideMerge(pdfSignaturesLayer),
    Layer.provideMerge(pdfEngineLayer),
    Layer.provideMerge(
      localRuntimeLayer().pipe(
        Layer.provideMerge(
          Layer.mergeAll(
            Digest.layerWebCrypto,
            Signature.layerWebCrypto.pipe(Layer.provide(SecureRandom.layerWebCrypto)),
            Layer.succeed(SecureRandom.SecureRandom, random),
            codecsFileLayer.pipe(Layer.provide(NodeServices.layer)),
          ),
        ),
      ),
    ),
    Layer.provideMerge(
      tools === undefined ? stampingBackendTestLayer : Layer.merge(stampingBackendTestLayer, tools),
    ),
  );

const liveHandles = (issued: ReadonlyArray<string>) =>
  Effect.gen(function* () {
    const documents = yield* Documents;
    const { instanceId } = yield* LocalRuntime;
    const alive = yield* Effect.forEach(issued, (id) =>
      Effect.map(Effect.exit(documents.export(Handle.make(`${instanceId}/${id}`))), Exit.isSuccess),
    );
    return alive.filter(Boolean).length;
  });

const liveSessions = (issued: ReadonlyArray<string>, generations: number) =>
  Effect.gen(function* () {
    const sessions = yield* A1Sessions;
    const alive = yield* Effect.forEach(issued, (sessionId) =>
      Effect.forEach(
        Array.from({ length: generations + 1 }, (_, generation) => generation),
        (generation) =>
          Effect.map(Effect.exit(sessions.validate({ sessionId, generation })), Exit.isSuccess),
      ),
    );
    return alive.flat().filter(Boolean).length;
  });

class EndHookSpan extends Tracer.NativeSpan {
  constructor(
    options: Parameters<Tracer.Tracer["span"]>[0],
    private readonly onEnd: () => void,
  ) {
    super(options);
  }

  override end(endTime: bigint, exit: Exit.Exit<unknown, unknown>) {
    super.end(endTime, exit);
    this.onEnd();
  }
}

const signOnce = (interruptAt: number) =>
  Effect.gen(function* () {
    const input = yield* credentials;
    const document = yield* request;
    const ready = yield* Deferred.make<void>();
    const holder: { fiber: Fiber.Fiber<unknown, unknown> | undefined; ended: number } = {
      fiber: undefined,
      ended: 0,
    };
    const tracer = Tracer.make({
      span: (options) =>
        new EndHookSpan(options, () => {
          holder.ended += 1;
          if (holder.ended === interruptAt) holder.fiber?.interruptUnsafe();
        }),
    });
    const fiber = yield* Deferred.await(ready).pipe(
      Effect.andThen(withA1(input, (signer) => signer.signPdf(document))),
      Effect.withTracer(tracer),
      Effect.withTracerEnabled(true),
      Effect.forkChild,
    );
    holder.fiber = fiber;
    yield* Deferred.succeed(ready, undefined);
    return { exit: yield* Fiber.await(fiber), ended: holder.ended };
  });

it.live(
  "leaves no revision or A1 session behind wherever withA1 signing is interrupted",
  () =>
    Effect.gen(function* () {
      const { random, issued, state } = deterministicRandom();
      yield* Effect.gen(function* () {
        const complete = yield* signOnce(0);
        expect(Exit.isSuccess(complete.exit)).toBe(true);
        expect(complete.ended).toBeGreaterThan(4);
        const outcomes: Array<"interrupted" | "completed"> = [];
        for (const point of Array.from({ length: complete.ended }, (_, index) => index + 1)) {
          const from = state.next;
          const { exit } = yield* signOnce(point);
          outcomes.push(Exit.hasInterrupts(exit) ? "interrupted" : "completed");
          if (Exit.isFailure(exit) && !Exit.hasInterrupts(exit)) expect(exit).toBeUndefined();
          const ids = yield* issued(from);
          expect(yield* liveHandles(ids)).toBe(0);
          expect(yield* liveSessions(ids, 3 * (point + 2))).toBe(0);
        }
        expect(outcomes).toContain("interrupted");
      }).pipe(Effect.provide(runtime(random)));
    }),
  180_000,
);

it.live(
  "interrupts withA1 promptly while stamp resolution waits for the tools module",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const server = yield* localHttpServer(() => new Promise<LocalResponse>(() => undefined));
        const tools = Layer.effect(
          PdfTools,
          Effect.map(
            makeLazyPdfCore(
              Effect.tryPromise({
                try: (signal) =>
                  fetch(new URL("/signature-kit.wasm", server.baseUrl), { signal })
                    .then((response) => response.arrayBuffer())
                    .then((bytes) => WebAssembly.compile(bytes)),
                catch: () => new PdfCoreError({ code: PdfCoreErrorCodeValue.wasmLoadFailed }),
              }),
            ),
            (load) => ({ _tag: "Available" as const, load }),
          ),
        );
        const { random, issued } = deterministicRandom();
        yield* Effect.gen(function* () {
          const input = yield* credentials;
          const document = yield* request;
          const holder: { signer: A1Signer | undefined } = { signer: undefined };
          const fiber = yield* withA1(input, (signer) =>
            Effect.sync(() => {
              holder.signer = signer;
            }).pipe(Effect.andThen(signer.signPdf(document))),
          ).pipe(Effect.forkChild);
          yield* Effect.suspend(() =>
            server.requests.length > 0 ? Effect.void : Effect.fail("pending" as const),
          ).pipe(Effect.retry(Schedule.spaced("10 millis")));
          yield* Fiber.interrupt(fiber).pipe(
            Effect.timeoutOrElse({
              duration: "5 seconds",
              orElse: () => Effect.die("withA1 did not observe the interruption"),
            }),
          );
          const ids = yield* issued(0);
          expect(yield* liveHandles(ids)).toBe(0);
          expect(yield* liveSessions(ids, 2)).toBe(0);
          expect(holder.signer).toBeDefined();
          if (holder.signer !== undefined)
            expect(yield* Effect.flip(holder.signer.details())).toMatchObject({
              _tag: "LocalError",
            });
        }).pipe(Effect.provide(runtime(random, tools)));
      }),
    ),
  60_000,
);
