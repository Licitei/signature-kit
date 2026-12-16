import { readFile } from "node:fs/promises";
import {
  Deferred,
  Duration,
  Effect,
  Exit,
  Fiber,
  Layer,
  ManagedRuntime,
  Redacted,
  Scope,
} from "effect";
import type * as RpcClient from "effect/rpc/RpcClient";
import * as RpcTest from "effect/rpc/RpcTest";
import * as TestClock from "effect/testing/TestClock";
import type { RpcClientError } from "effect/rpc/RpcClientError";
import { describe, expect, it } from "vitest";
import { composeDocumentInput } from "../dist/compose-input.js";
import { Document, Page, Text } from "../dist/compose.js";
import { LocalServerRpcs } from "../dist/rpc.js";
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
  const serve = <A, E>(
    body: (
      client: RpcClient.FromGroup<typeof LocalServerRpcs>,
      services: { readonly documents: Documents["Service"]; readonly pdf: Uint8Array<ArrayBuffer> },
    ) => Effect.Effect<A, E, Scope.Scope>,
  ) =>
    Effect.gen(function* () {
      const pdf = yield* Effect.promise(() =>
        fixture("crates/pdf/tests/fixtures/pdf/helvetica-winansi.pdf"),
      );
      const client = yield* RpcTest.makeClient(LocalServerRpcs);
      return yield* body(client, { documents: yield* Documents, pdf });
    }).pipe(Effect.scoped, Effect.provide(nodeHandlersLayer), Effect.runPromise);
  const steps = Array.from({ length: 60 }, (_, index) => index);
  const interruptAfter = <A, E>(step: number, request: Effect.Effect<A, E>) =>
    Effect.gen(function* () {
      const fiber = yield* Effect.forkChild(request);
      yield* step < 40
        ? Effect.yieldNow.pipe(Effect.repeat({ times: step }))
        : Effect.sleep(Duration.millis(step - 39));
      yield* Fiber.interrupt(fiber);
      const exit = yield* Fiber.await(fiber);
      yield* Effect.sleep("5 millis");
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
          confirm: (preparationId, owner) =>
            base.confirm(preparationId, owner).pipe(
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
    serve((client, { documents, pdf }) =>
      Effect.gen(function* () {
        const { open, options } = yield* preparing(client, pdf);
        yield* Effect.forEach(steps, (step) =>
          Effect.gen(function* () {
            const revision = yield* open;
            const { preparationId } = yield* local(client.PdfPrepare({ revision, options }));
            const first = yield* Effect.forkChild(local(client.PdfConfirm({ preparationId })));
            yield* interruptAfter(step, local(client.PdfConfirm({ preparationId })));
            const receipt = yield* Fiber.join(first);
            yield* documents.export(receipt.signedRevision.handle);
            const retried = yield* local(client.PdfConfirm({ preparationId }));
            expect(retried.signedRevision.handle).toBe(receipt.signedRevision.handle);
          }),
        );
      }),
    ));

  it("keeps the receipt of a waiting confirm when the first confirm is interrupted", () =>
    serve((client, { documents, pdf }) =>
      Effect.gen(function* () {
        const { open, options } = yield* preparing(client, pdf);
        yield* Effect.forEach(steps, (step) =>
          Effect.gen(function* () {
            const revision = yield* open;
            const { preparationId } = yield* local(client.PdfPrepare({ revision, options }));
            const first = yield* Effect.forkChild(local(client.PdfConfirm({ preparationId })));
            const second = yield* Effect.forkChild(local(client.PdfConfirm({ preparationId })));
            yield* step < 40
              ? Effect.yieldNow.pipe(Effect.repeat({ times: step }))
              : Effect.sleep(Duration.millis(step - 39));
            yield* Fiber.interrupt(first);
            const receipt = yield* Fiber.join(second);
            yield* Effect.sleep("5 millis");
            yield* documents.export(receipt.signedRevision.handle);
            const retried = yield* local(client.PdfConfirm({ preparationId }));
            expect(retried.signedRevision.handle).toBe(receipt.signedRevision.handle);
          }),
        );
      }),
    ));

  it("keeps a shared preparation when an equivalent prepare is interrupted", () =>
    serve((client, { pdf }) =>
      Effect.gen(function* () {
        const { open, options } = yield* preparing(client, pdf);
        yield* Effect.forEach(steps, (step) =>
          Effect.gen(function* () {
            const revision = yield* open;
            const first = yield* local(client.PdfPrepare({ revision, options }));
            yield* interruptAfter(step, local(client.PdfPrepare({ revision, options })));
            const receipt = yield* local(client.PdfConfirm({ preparationId: first.preparationId }));
            expect(receipt.preparationId).toBe(first.preparationId);
          }),
        );
      }),
    ));

  it("cancels and releases a batch whose prepare is interrupted after it was created", async () => {
    const pdf = await fixture("crates/pdf/tests/fixtures/pdf/helvetica-winansi.pdf");
    const released = new Set<string>();
    const hooks = Scope.makeUnsafe();
    const runtime = ManagedRuntime.make(nodeHandlersLayer);
    const interrupted = await runtime.runPromise(
      Effect.gen(function* () {
        const documents = yield* Documents;
        yield* documents
          .onRelease((handle) => Effect.sync(() => released.add(handle)))
          .pipe(Scope.provide(hooks));
        const client = yield* RpcTest.makeClient(LocalServerRpcs);
        const session = yield* signingSession(client);
        return yield* Effect.forEach(steps, (step) =>
          Effect.gen(function* () {
            const revision = yield* local(client.DocumentsOpen({ bytes: pdf.slice() }));
            const exit = yield* interruptAfter(
              step,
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
            if (Exit.isSuccess(exit)) {
              yield* local(client.BatchCancel({ batchId: exit.value.batchId }));
              yield* local(client.BatchRelease({ batchId: exit.value.batchId }));
            }
            yield* local(client.DocumentsRelease({ handle: revision.handle }));
            return Exit.isFailure(exit);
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
