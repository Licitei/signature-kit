import { readFile } from "node:fs/promises";
import {
  Context,
  Deferred,
  Effect,
  Exit,
  Fiber,
  Latch,
  Layer,
  ManagedRuntime,
  Queue,
  Redacted,
  Ref,
  References,
  Scope,
  Tracer,
} from "effect";
import * as RpcClient from "effect/rpc/RpcClient";
import type * as RpcGroup from "effect/rpc/RpcGroup";
import type * as RpcMessage from "effect/rpc/RpcMessage";
import * as RpcServer from "effect/rpc/RpcServer";
import * as RpcTest from "effect/rpc/RpcTest";
import * as TestClock from "effect/testing/TestClock";
import type { RpcClientError } from "effect/rpc/RpcClientError";
import { describe, expect, it } from "vitest";
import { composeDocumentInput } from "../dist/compose-input.js";
import { Document, Page, Text } from "../dist/compose.js";
import type { Theme } from "../dist/compose.js";
import type { Brand } from "../dist/contracts/letterheads.js";
import { brandTheme } from "../dist/letterheads.js";
import { LocalServerRpcs } from "../dist/rpc.js";
import type { Handle } from "../dist/contracts/signing.js";
import type { PdfReceipt, PreparationId, RegisteredFont } from "../dist/rpc.js";
import { PdfSignatures, pdfSignaturesLayer } from "../dist/pdf-signatures.js";
import { Documents } from "../dist/engine.js";
import { extractTextWithPdf } from "../dist/extract-text.js";
import { signingOptions } from "../dist/rpc-signing.js";
import { nodeComposeLayer, nodeParsersLayer, nodePdfCoreLayer } from "../dist/wasm/node.js";
import { nodeHandlers, nodeHandlersLayer } from "./node-rpc-server.ts";

const fixture = (path: string) =>
  readFile(new URL(`../../../${path}`, import.meta.url)).then((bytes) => new Uint8Array(bytes));

const local = <A, E>(effect: Effect.Effect<A, E | RpcClientError>) =>
  effect.pipe(Effect.catchTag("RpcClientError", (error) => Effect.die(error)));

class EndHookSpan extends Tracer.NativeSpan {
  constructor(
    options: Parameters<Tracer.Tracer["span"]>[0],
    private readonly onEnd: (name: string, exit: Exit.Exit<unknown, unknown>) => void,
  ) {
    super(options);
  }

  override end(endTime: bigint, exit: Exit.Exit<unknown, unknown>) {
    super.end(endTime, exit);
    this.onEnd(this.name, exit);
  }
}

describe("composeDocumentInput", () => {
  it("composes markdown with a letterhead and signatories outside the browser worker", async () => {
    await using runtime = ManagedRuntime.make(
      Layer.mergeAll(nodeComposeLayer, nodeParsersLayer, nodePdfCoreLayer),
    );
    const text = await runtime.runPromise(
      Effect.gen(function* () {
        const pdf = yield* composeDocumentInput(
          {
            markdown: "Licitação confidencial\n\nCláusula primeira",
            letterhead: {
              design: "minimal",
              brand: { name: "Exemplo", typography: { body: "Plex Serif" } },
            },
            signatories: [
              { id: "one", name: "Primeiro" },
              { id: "two", name: "Segundo" },
            ],
          },
          [],
        );
        return yield* extractTextWithPdf(new Uint8Array(pdf));
      }),
    );
    expect(text.text).toContain("Licitação confidencial");
    expect(text.text).toContain("Cláusula primeira");
    expect(text.text).toContain("Primeiro");
    expect(text.text).toContain("Segundo");
  });

  it("keeps the brand palette when options only override part of the theme", async () => {
    await using runtime = ManagedRuntime.make(nodeComposeLayer);
    const brand: Brand = {
      name: "Exemplo",
      colors: { primary: "#7a1f5c", neutral: "#445566" },
    };
    const render = (theme: Theme | undefined) =>
      runtime.runPromise(
        composeDocumentInput(
          {
            markdown: "# Proposta\n\n[Detalhes](https://example.org/)",
            letterhead: { design: "topBand", brand },
            options: { theme },
          },
          [],
        ),
      );
    const branded = await render(brandTheme(brand));
    expect(await render(undefined)).toEqual(branded);
    const serif = { fontFamily: "Plex Serif" };
    const merged = await render({ ...brandTheme(brand), ...serif });
    expect(merged).not.toEqual(branded);
    expect(await render(serif)).toEqual(merged);
  });
});

describe("RegisterFonts", () => {
  const font = (bytes: Uint8Array<ArrayBuffer>, index: number): RegisteredFont => ({
    family: `Family ${index}`,
    weight: 400,
    style: "normal",
    bytes: bytes.slice(),
  });

  it("merges concurrent registrations atomically and rejects merges past the replay limit", async () => {
    const bytes = await fixture("packages/engine/assets/fonts/Geist-Regular.ttf");
    await Effect.gen(function* () {
      const client = yield* RpcTest.makeClient(LocalServerRpcs);
      const batch = (from: number) =>
        Array.from({ length: 30 }, (_, index) => font(bytes, from + index));
      const composes = (family: string) =>
        local(
          client.PdfComposeDocument({
            document: Document(Page([Text("Hello")])),
            options: { theme: { fontFamily: family } },
          }),
        ).pipe(
          Effect.as(true),
          Effect.catchTag("LocalError", () => Effect.succeed(false)),
        );
      yield* Effect.all(
        [
          local(client.RegisterFonts({ fonts: batch(0) })),
          local(client.RegisterFonts({ fonts: batch(30) })),
        ],
        { concurrency: "unbounded" },
      );
      expect(
        yield* Effect.flip(
          local(client.RegisterFonts({ fonts: [font(bytes, 60), font(bytes, 0)] })),
        ),
      ).toMatchObject({ _tag: "LocalError", code: "pdfComposeFailed", composeCode: "invalidFont" });
      yield* local(client.RegisterFonts({ fonts: [font(bytes, 0)] }));
      expect(
        yield* Effect.all([composes("Family 0"), composes("Family 59"), composes("Family 60")]),
      ).toEqual([true, true, false]);
    }).pipe(Effect.scoped, Effect.provide(nodeHandlersLayer), Effect.runPromise);
  });
});

describe("signing handler ownership", () => {
  const PhaseGate = Effect.gen(function* () {
    const entry = yield* Latch.make(true);
    const exit = yield* Latch.make(true);
    const reached = yield* Queue.unbounded<void>();
    const left = yield* Queue.unbounded<void>();
    return {
      wrap: <A, E>(call: Effect.Effect<A, E>) =>
        entry.await.pipe(
          Effect.andThen(call),
          Effect.tap(() => Queue.offer(reached, undefined)),
          Effect.tap(() => exit.await),
          Effect.tap(() => Queue.offer(left, undefined)),
        ),
      hold: Effect.all([entry.close, exit.close, Queue.clear(reached), Queue.clear(left)]),
      enter: entry.open.pipe(Effect.andThen(Queue.take(reached))),
      leave: exit.open.pipe(Effect.andThen(Queue.take(left))),
      release: Effect.all([entry.open, exit.open]),
    };
  });
  class SigningGates extends Context.Service<
    SigningGates,
    {
      readonly prepare: Effect.Success<typeof PhaseGate>;
      readonly confirm: Effect.Success<typeof PhaseGate>;
    }
  >()("test/SigningGates") {}
  const signingGatesLayer = Layer.effect(
    SigningGates,
    Effect.all({ prepare: PhaseGate, confirm: PhaseGate }),
  );
  const gatedSignaturesLayer = Layer.effect(
    PdfSignatures,
    Effect.gen(function* () {
      const base = yield* PdfSignatures;
      const gates = yield* SigningGates;
      return PdfSignatures.of({
        ...base,
        prepare: (revision, options, allocation, rollback) =>
          gates.prepare.wrap(base.prepare(revision, options, allocation, rollback)),
        confirm: (preparationId, owner, rollback) =>
          gates.confirm.wrap(base.confirm(preparationId, owner, rollback)),
      });
    }),
  ).pipe(Layer.provide([pdfSignaturesLayer, signingGatesLayer]));
  const sweepHandlersLayer = Layer.merge(nodeHandlers({}, gatedSignaturesLayer), signingGatesLayer);
  const trackedClient = Effect.gen(function* () {
    const inFlight = yield* Ref.make(new Map<string, Deferred.Deferred<void>>());
    const peer =
      yield* Deferred.make<
        (
          message: RpcMessage.FromServer<RpcGroup.Rpcs<typeof LocalServerRpcs>>,
        ) => Effect.Effect<void>
      >();
    const server = yield* RpcServer.makeNoSerialization(LocalServerRpcs, {
      onFromServer: (response) =>
        Effect.gen(function* () {
          if (response._tag === "Exit") {
            const id = String(response.requestId);
            const done = yield* Ref.modify(inFlight, (current) => {
              const next = new Map(current);
              next.delete(id);
              return [current.get(id), next] as const;
            });
            if (done !== undefined) yield* Deferred.succeed(done, undefined);
          }
          return yield* (yield* Deferred.await(peer))(response);
        }),
    });
    const client = yield* RpcClient.makeNoSerialization(LocalServerRpcs, {
      supportsAck: true,
      onFromClient: ({ message }) =>
        Effect.gen(function* () {
          if (message._tag === "Request") {
            const done = yield* Deferred.make<void>();
            yield* Ref.update(inFlight, (current) =>
              new Map(current).set(String(message.id), done),
            );
          }
          return yield* server.write(0, message);
        }),
    });
    yield* Deferred.succeed(peer, client.write);
    const settled = Ref.get(inFlight).pipe(
      Effect.flatMap((current) =>
        Effect.forEach(current.values(), Deferred.await, { discard: true }),
      ),
    );
    return { client: client.client, settled };
  });
  type Sweep = {
    readonly client: RpcClient.FromGroup<typeof LocalServerRpcs>;
    readonly settled: Effect.Effect<void>;
    readonly gates: SigningGates["Service"];
  };
  const sweep = <A, E, R>(body: (sweep: Sweep) => Effect.Effect<A, E, R>) =>
    Effect.gen(function* () {
      const { client, settled } = yield* trackedClient;
      return yield* body({ client, settled, gates: yield* SigningGates });
    }).pipe(Effect.provideService(References.MaxOpsBeforeYield, 32));
  const serve = <A, E>(
    body: (
      sweep: Sweep,
      services: { readonly documents: Documents["Service"]; readonly pdf: Uint8Array<ArrayBuffer> },
    ) => Effect.Effect<A, E, Scope.Scope>,
  ) =>
    Effect.gen(function* () {
      const pdf = yield* Effect.promise(() =>
        fixture("crates/pdf/tests/fixtures/pdf/helvetica-winansi.pdf"),
      );
      const documents = yield* Documents;
      return yield* sweep((context) => body(context, { documents, pdf }));
    }).pipe(Effect.scoped, Effect.provide(sweepHandlersLayer), Effect.runPromise);
  const steps = Array.from({ length: 60 }, (_, index) => index);
  const interruptAt = <A, E>(
    step: number,
    {
      gate,
      settled,
    }: { readonly gate: Effect.Success<typeof PhaseGate>; readonly settled: Effect.Effect<void> },
    fiber: Fiber.Fiber<A, E>,
  ) =>
    Effect.gen(function* () {
      if (step >= 20) yield* gate.enter;
      if (step >= 40) yield* gate.leave;
      yield* Effect.yieldNow.pipe(Effect.repeat({ times: step % 20 }));
      yield* Fiber.interrupt(fiber);
      const exit = yield* Fiber.await(fiber);
      yield* gate.release;
      yield* settled;
      return exit;
    });
  const signingSession = (client: RpcClient.FromGroup<typeof LocalServerRpcs>) =>
    Effect.promise(() => fixture("tooling/testing/fixtures/local/ecpf.p12")).pipe(
      Effect.flatMap((pfx) =>
        local(client.A1Open({ pfx: Redacted.make(pfx), password: Redacted.make("changeit") })),
      ),
    );
  const prepareOptions = (session: Effect.Success<ReturnType<typeof signingSession>>) => {
    const options = signingOptions(
      {
        field: { kind: "lastPage", size: { width: 220, height: 70 } },
        stamp: "classic",
      },
      session,
    );
    return options === undefined
      ? Effect.die("Expected signing options.")
      : Effect.succeed(options);
  };
  const preparing = (client: RpcClient.FromGroup<typeof LocalServerRpcs>, pdf: Uint8Array) =>
    Effect.gen(function* () {
      const options = yield* prepareOptions(yield* signingSession(client));
      const open = local(client.DocumentsOpen({ bytes: pdf.slice() }));
      return { open, options };
    });

  const gatedConfirm = Effect.gen(function* () {
    const confirmed = yield* Deferred.make<{
      readonly fiber: Fiber.Fiber<unknown, unknown>;
      readonly receipt: PdfReceipt;
    }>();
    const proceed = yield* Deferred.make<void>();
    const layer = Layer.effect(
      PdfSignatures,
      Effect.gen(function* () {
        const base = yield* PdfSignatures;
        return PdfSignatures.of({
          ...base,
          confirm: (preparationId, owner, rollback) =>
            base.confirm(preparationId, owner, rollback).pipe(
              Effect.tap((receipt) =>
                Effect.withFiber((fiber) => Deferred.succeed(confirmed, { fiber, receipt })),
              ),
              Effect.tap(() => Deferred.await(proceed)),
            ),
        });
      }),
    ).pipe(Layer.provide(pdfSignaturesLayer));
    return { confirmed, proceed, layer };
  });
  const serveGated = <A, E>(
    body: (
      client: RpcClient.FromGroup<typeof LocalServerRpcs>,
      services: {
        readonly documents: Documents["Service"];
        readonly gate: Effect.Success<typeof gatedConfirm>;
        readonly preparationId: PreparationId;
      },
    ) => Effect.Effect<A, E, Scope.Scope>,
  ) =>
    Effect.gen(function* () {
      yield* TestClock.setTime(Date.UTC(2026, 11, 1));
      const pdf = yield* Effect.promise(() =>
        fixture("crates/pdf/tests/fixtures/pdf/helvetica-winansi.pdf"),
      );
      const gate = yield* gatedConfirm;
      return yield* Effect.gen(function* () {
        const client = yield* RpcTest.makeClient(LocalServerRpcs);
        const { open, options } = yield* preparing(client, pdf);
        const { preparationId } = yield* local(
          client.PdfPrepare({ revision: yield* open, options }),
        );
        return yield* body(client, { documents: yield* Documents, gate, preparationId });
      }).pipe(Effect.scoped, Effect.provide(nodeHandlers({}, gate.layer)));
    }).pipe(Effect.provide(TestClock.layer()), Effect.runPromise);

  it("abandons the receipt when a confirm is interrupted between signing and delivery", () =>
    serveGated((client, { documents, gate, preparationId }) =>
      Effect.gen(function* () {
        const confirming = yield* Effect.forkChild(local(client.PdfConfirm({ preparationId })));
        const { fiber, receipt } = yield* Deferred.await(gate.confirmed);
        fiber.interruptUnsafe();
        yield* Deferred.succeed(gate.proceed, undefined);
        expect(Exit.hasInterrupts(yield* Fiber.await(confirming))).toBe(true);
        expect(yield* Effect.flip(documents.export(receipt.signedRevision.handle))).toMatchObject({
          code: "unknownHandle",
        });
        expect(yield* Effect.flip(local(client.PdfConfirm({ preparationId })))).toMatchObject({
          _tag: "LocalError",
          code: "preparationUnknown",
        });
      }),
    ));

  it("delivers a confirmed receipt and returns it again on a repeated confirm", () =>
    serveGated((client, { documents, gate, preparationId }) =>
      Effect.gen(function* () {
        yield* Deferred.succeed(gate.proceed, undefined);
        const receipt = yield* local(client.PdfConfirm({ preparationId }));
        expect((yield* Deferred.await(gate.confirmed)).receipt).toEqual(receipt);
        yield* documents.export(receipt.signedRevision.handle);
        const repeated = yield* local(client.PdfConfirm({ preparationId }));
        expect(repeated.signedRevision.handle).toBe(receipt.signedRevision.handle);
      }),
    ));

  it("gives duplicate concurrent confirms the same delivered receipt", () =>
    serveGated((client, { documents, gate, preparationId }) =>
      Effect.gen(function* () {
        const first = yield* Effect.forkChild(local(client.PdfConfirm({ preparationId })));
        yield* Deferred.await(gate.confirmed);
        const second = yield* Effect.forkChild(local(client.PdfConfirm({ preparationId })));
        yield* Deferred.succeed(gate.proceed, undefined);
        const [one, two] = yield* Effect.all([Fiber.join(first), Fiber.join(second)]);
        expect(two.signedRevision.handle).toBe(one.signedRevision.handle);
        yield* documents.export(one.signedRevision.handle);
      }),
    ));

  it("keeps a delivered receipt when a duplicate confirm is interrupted", () =>
    serve(({ client, settled, gates }, { documents, pdf }) =>
      Effect.gen(function* () {
        const { open, options } = yield* preparing(client, pdf);
        yield* Effect.forEach(steps, (step) =>
          Effect.gen(function* () {
            const revision = yield* open;
            const { preparationId } = yield* local(client.PdfPrepare({ revision, options }));
            yield* gates.confirm.hold;
            const first = yield* Effect.forkChild(local(client.PdfConfirm({ preparationId })));
            const duplicate = yield* Effect.forkChild(local(client.PdfConfirm({ preparationId })));
            yield* interruptAt(step, { gate: gates.confirm, settled }, duplicate);
            const receipt = yield* Fiber.join(first);
            yield* documents.export(receipt.signedRevision.handle);
            const retried = yield* local(client.PdfConfirm({ preparationId }));
            expect(retried.signedRevision.handle).toBe(receipt.signedRevision.handle);
          }),
        );
      }),
    ));

  it("keeps the receipt of a waiting confirm when the first confirm is interrupted", () =>
    serve(({ client, settled, gates }, { documents, pdf }) =>
      Effect.gen(function* () {
        const { open, options } = yield* preparing(client, pdf);
        yield* Effect.forEach(steps, (step) =>
          Effect.gen(function* () {
            const revision = yield* open;
            const { preparationId } = yield* local(client.PdfPrepare({ revision, options }));
            yield* gates.confirm.hold;
            const first = yield* Effect.forkChild(local(client.PdfConfirm({ preparationId })));
            const second = yield* Effect.forkChild(local(client.PdfConfirm({ preparationId })));
            yield* interruptAt(step, { gate: gates.confirm, settled }, first);
            const receipt = yield* Fiber.join(second);
            yield* documents.export(receipt.signedRevision.handle);
            const retried = yield* local(client.PdfConfirm({ preparationId }));
            expect(retried.signedRevision.handle).toBe(receipt.signedRevision.handle);
          }),
        );
      }),
    ));

  it("keeps a shared preparation when an equivalent prepare is interrupted", () =>
    serve(({ client, settled, gates }, { pdf }) =>
      Effect.gen(function* () {
        const { open, options } = yield* preparing(client, pdf);
        yield* Effect.forEach(steps, (step) =>
          Effect.gen(function* () {
            const revision = yield* open;
            const first = yield* local(client.PdfPrepare({ revision, options }));
            yield* gates.prepare.hold;
            const equivalent = yield* Effect.forkChild(
              local(client.PdfPrepare({ revision, options })),
            );
            yield* interruptAt(step, { gate: gates.prepare, settled }, equivalent);
            const receipt = yield* local(client.PdfConfirm({ preparationId: first.preparationId }));
            expect(receipt.preparationId).toBe(first.preparationId);
          }),
        );
      }),
    ));

  it("rolls back an equivalent preparation interrupted as its prepare span ends", () => {
    const armed = { interrupt: false };
    const tracer = Tracer.make({
      span: (options) =>
        new EndHookSpan(options, (name, exit) => {
          if (!armed.interrupt || name !== "local.pdf.prepare" || !Exit.isSuccess(exit)) return;
          armed.interrupt = false;
          Fiber.getCurrent()?.interruptUnsafe();
        }),
    });
    return Effect.gen(function* () {
      yield* TestClock.setTime(Date.UTC(2026, 11, 1));
      const pdf = yield* Effect.promise(() =>
        fixture("crates/pdf/tests/fixtures/pdf/helvetica-winansi.pdf"),
      );
      const documents = yield* Documents;
      const released: Handle[] = [];
      yield* documents.onRelease((handle) => Effect.sync(() => released.push(handle)));
      yield* sweep(({ client, settled }) =>
        Effect.gen(function* () {
          const { open, options } = yield* preparing(client, pdf);
          const revision = yield* open;
          const first = yield* local(client.PdfPrepare({ revision, options }));
          const beforeControl = released.length;
          const control = yield* local(client.PdfPrepare({ revision, options }));
          const intermediates = released.length - beforeControl;
          expect(control.preparationId).toBe(first.preparationId);
          const before = released.length;
          armed.interrupt = true;
          const exit = yield* Effect.exit(local(client.PdfPrepare({ revision, options })));
          yield* settled;
          expect(armed.interrupt).toBe(false);
          expect(Exit.hasInterrupts(exit)).toBe(true);
          const rolledBack = released.slice(before);
          expect(rolledBack).toHaveLength(intermediates + 1);
          for (const kept of [revision, first.previewRevision, control.previewRevision])
            expect(rolledBack).not.toContain(kept.handle);
          for (const handle of rolledBack)
            expect(yield* Effect.flip(documents.export(handle))).toMatchObject({
              code: "unknownHandle",
            });
          yield* documents.export(first.previewRevision.handle);
          const receipt = yield* local(client.PdfConfirm({ preparationId: first.preparationId }));
          expect(receipt.preparationId).toBe(first.preparationId);
        }),
      );
    }).pipe(
      Effect.withTracer(tracer),
      Effect.withTracerEnabled(true),
      Effect.scoped,
      Effect.provide(sweepHandlersLayer),
      Effect.provide(TestClock.layer()),
      Effect.runPromise,
    );
  });

  it("cancels and releases a batch whose prepare is interrupted after it was created", async () => {
    const pdf = await fixture("crates/pdf/tests/fixtures/pdf/helvetica-winansi.pdf");
    const released = new Set<string>();
    const hooks = Scope.makeUnsafe();
    const runtime = ManagedRuntime.make(sweepHandlersLayer);
    const interrupted = await runtime.runPromise(
      Effect.gen(function* () {
        const documents = yield* Documents;
        yield* documents
          .onRelease((handle) => Effect.sync(() => released.add(handle)))
          .pipe(Scope.provide(hooks));
        return yield* sweep(({ client, settled, gates }) =>
          Effect.gen(function* () {
            const session = yield* signingSession(client);
            return yield* Effect.forEach(steps, (step) =>
              Effect.gen(function* () {
                const revision = yield* local(client.DocumentsOpen({ bytes: pdf.slice() }));
                yield* gates.prepare.hold;
                const preparing = yield* Effect.forkChild(
                  local(
                    client.BatchPrepare({
                      session,
                      documents: [{ itemId: "contract", revision }],
                      template: {
                        field: { kind: "lastPage", size: { width: 220, height: 70 } },
                        policy: "cades",
                        stampConfig: "classic",
                      },
                    }),
                  ),
                );
                const exit = yield* interruptAt(step, { gate: gates.prepare, settled }, preparing);
                if (Exit.isSuccess(exit)) {
                  yield* local(client.BatchCancel({ batchId: exit.value.batchId }));
                  yield* local(client.BatchRelease({ batchId: exit.value.batchId }));
                }
                yield* local(client.DocumentsRelease({ handle: revision.handle }));
                return Exit.isFailure(exit);
              }),
            );
          }),
        );
      }).pipe(Effect.scoped),
    );
    expect(interrupted).toContain(true);
    const settled = released.size;
    await runtime.dispose();
    expect(released.size).toBe(settled);
    await Effect.runPromise(Scope.close(hooks, Exit.void));
  });
});
