import { expect, it } from "@effect/vitest";
import { Deferred, Effect, Exit, Fiber, Layer, Stream } from "effect";
import { TestClock } from "effect/testing";
import { trustAt } from "../../../tooling/testing/cosign.js";
import { Batches, batchRuntimeLayer } from "@signature-kit/engine/batches";
import { Documents } from "@signature-kit/engine/engine";
import { PdfSignatures } from "@signature-kit/engine/pdf-signatures";
import { signatoryAppearance, stampResolverLayer } from "@signature-kit/engine/pdf-stamps";
import { composeView } from "@signature-kit/engine/pdf-ui";
import { LocalError } from "@signature-kit/engine/rpc-signing";
import type {
  A1SessionBinding,
  BatchPrepareInput,
  PdfPreparation,
  PdfPrepareOptions,
  RevisionRef,
} from "@signature-kit/engine/rpc-signing";
import type { Signatory } from "@signature-kit/engine/signatories";
import { brands } from "./compose/letterhead-fixtures.js";
import { Signable } from "./compose/signable-fixtures.js";
import { exported, openSession, signableLayer, words } from "./fixtures/signable.js";

const person = {
  id: "contratante",
  name: "SignatureKit Test Person",
  document: "00000000001",
} satisfies Signatory;
const config = { concurrency: 1, queueCapacity: 1, byteBudget: 16 * 1024 * 1024, eventCapacity: 8 };

const contract = composeView(Signable, {
  kind: "contract",
  design: "classic",
  brand: brands.logo,
  signatories: [person],
  size: 5,
});

const stampTemplate = (revision: RevisionRef, session: A1SessionBinding) =>
  Effect.gen(function* () {
    const pdf = yield* PdfSignatures;
    const appearance = yield* signatoryAppearance({
      report: yield* pdf.fields(revision),
      id: person.id,
      facts: yield* pdf.stampFacts(session),
    });
    return { ...appearance, policy: "cades" } satisfies BatchPrepareInput["template"];
  });

it.effect("renders batch stamp and rubric configurations with the local signing services", () =>
  Effect.gen(function* () {
    yield* TestClock.setTime(trustAt.getTime());
    const documents = yield* Documents;
    const batches = yield* Batches;
    const revision = yield* documents.open(yield* contract);
    const fields = yield* (yield* PdfSignatures).fields(revision);
    expect(fields.rubrics.map(({ name }) => name)).toEqual(["rubric-" + person.id]);
    const snapshot = yield* batches.prepare({
      session: yield* openSession("ecpf"),
      documents: [{ itemId: "contract", revision }],
      template: {
        field: { kind: "existing", name: "signature-" + person.id },
        policy: "cades",
        stampConfig: "classic",
        rubricConfig: "compact",
      },
    });
    expect(snapshot.items[0]?.state).toBe("ready");
    yield* batches.cancel(snapshot.batchId);
    yield* batches.release(snapshot.batchId);
    yield* documents.release(revision.handle);
  }).pipe(
    Effect.provide(
      batchRuntimeLayer(config).pipe(
        Layer.provideMerge(stampResolverLayer),
        Layer.provideMerge(signableLayer),
      ),
    ),
  ),
);

it.effect(
  "flags a stale stamp for attention and signs a batch prepared with a refreshed stamp",
  () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(trustAt.getTime());
      const documents = yield* Documents;
      const batches = yield* Batches;
      const revision = yield* documents.open(yield* contract);
      const input = (
        session: A1SessionBinding,
        template: BatchPrepareInput["template"],
      ): BatchPrepareInput => ({
        documents: [{ itemId: "contract", revision }],
        template,
        session,
      });

      const planned = yield* openSession("ecpf");
      const template = yield* stampTemplate(revision, planned);
      const first = yield* batches.prepare(input(planned, template));
      expect(first.items[0]?.state).toBe("ready");
      yield* batches.cancel(first.batchId);
      yield* batches.release(first.batchId);

      yield* TestClock.adjust("11 minutes");
      const stale = yield* batches.prepare(input(yield* openSession("ecpf"), template));
      expect(stale.items[0]).toMatchObject({
        state: "needsAttention",
        reason: "stampTimeOutOfRange",
      });
      yield* batches.cancel(stale.batchId);
      yield* batches.release(stale.batchId);

      const session = yield* openSession("ecpf");
      const refreshed = yield* batches.prepare(
        input(session, yield* stampTemplate(revision, session)),
      );
      expect(refreshed.state).toBe("reviewing");
      const preparation = refreshed.items[0]?.preparation;
      if (preparation === undefined) return yield* Effect.die("Expected a fresh preparation.");
      yield* batches.confirm(refreshed.batchId, [
        { itemId: "contract", preparationId: preparation.preparationId },
      ]);
      yield* batches.events(refreshed.batchId).pipe(Stream.runDrain);
      const released = yield* batches.release(refreshed.batchId);
      expect(released.items[0]?.state).toBe("signed");
      expect(released.progress.retainedBytes).toBe(0);
    }).pipe(
      Effect.provide(
        batchRuntimeLayer(config).pipe(
          Layer.provideMerge(stampResolverLayer),
          Layer.provideMerge(signableLayer),
        ),
      ),
    ),
  120_000,
);

it.effect(
  "rolls back the preparations of an interrupted batch and prepares the same documents again",
  () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(trustAt.getTime());
      const entered = yield* Deferred.make<void>();
      const open = yield* Deferred.make<void>();
      const prepared: Array<PdfPreparation> = [];
      const gatedSignatures = Layer.effect(
        PdfSignatures,
        Effect.map(PdfSignatures, (signatures) =>
          PdfSignatures.of({
            ...signatures,
            prepare: (revision, options, allocation) =>
              Deferred.succeed(entered, undefined).pipe(
                Effect.andThen(Deferred.await(open)),
                Effect.andThen(signatures.prepare(revision, options, allocation)),
                Effect.tap((preparation) => Effect.sync(() => prepared.push(preparation))),
              ),
          }),
        ),
      );
      yield* Effect.gen(function* () {
        const documents = yield* Documents;
        const batches = yield* Batches;
        const first = yield* documents.open(yield* contract);
        const second = yield* documents.open(yield* contract);
        const input: BatchPrepareInput = {
          documents: [
            { itemId: "first", revision: first },
            { itemId: "second", revision: second },
          ],
          template: {
            field: { kind: "create", name: "Approval", page: 0, rect: [32, 28, 192, 76] },
            appearance: { kind: "visible" },
            policy: "cades",
          },
          session: yield* openSession("ecpf"),
        };
        const pending = yield* Effect.forkChild(batches.prepare(input));
        yield* Deferred.await(entered);
        const interrupting = yield* Effect.forkChild(Fiber.interrupt(pending));
        yield* Deferred.succeed(open, undefined);
        yield* Fiber.join(interrupting);
        expect(Exit.hasInterrupts(yield* Fiber.await(pending))).toBe(true);
        expect(prepared).toHaveLength(1);
        for (const { previewRevision } of prepared) {
          expect((yield* Effect.flip(documents.read(previewRevision))).code).toBe("unknownHandle");
        }

        const again = yield* batches.prepare(input);
        expect(again.state).toBe("reviewing");
        expect(again.items.map(({ state }) => state)).toEqual(["ready", "ready"]);
        yield* batches.cancel(again.batchId);
        expect((yield* batches.release(again.batchId)).progress.retainedBytes).toBe(0);
      }).pipe(
        Effect.provide(
          batchRuntimeLayer(config).pipe(
            Layer.provideMerge(stampResolverLayer),
            Layer.provide(gatedSignatures),
            Layer.provideMerge(signableLayer),
          ),
        ),
      );
    }),
  120_000,
);

it.effect(
  "deduplicates an owned preparation and refuses one that does not fit the batch budget",
  () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(trustAt.getTime());
      const documents = yield* Documents;
      const signatures = yield* PdfSignatures;
      const owner = Symbol();
      const revision = yield* documents.open(yield* contract);
      const options: PdfPrepareOptions = {
        session: yield* openSession("ecpf"),
        field: { kind: "create", name: "Approval", page: 0, rect: [32, 28, 192, 76] },
        appearance: { kind: "none" },
        policy: "cades",
      };
      const allocation = (reserve: () => Effect.Effect<void, LocalError>) => ({
        identity: owner,
        nonce: "batch",
        reserve,
      });
      const first = yield* signatures.prepare(
        revision,
        options,
        allocation(() => Effect.void),
      );
      const duplicate = yield* signatures.prepare(
        revision,
        options,
        allocation(() => Effect.void),
      );
      expect(duplicate.preparationId).toBe(first.preparationId);
      yield* documents.release(duplicate.previewRevision.handle);
      const refused = yield* Effect.flip(
        signatures.prepare(
          revision,
          options,
          allocation(() => Effect.fail(new LocalError({ code: "batchBudgetFull" }))),
        ),
      );
      expect(refused.code).toBe("batchBudgetFull");
      yield* signatures.release(first.preparationId, owner);
      expect((yield* Effect.flip(signatures.confirm(first.preparationId, owner))).code).toBe(
        "preparationUnknown",
      );
    }).pipe(Effect.provide(signableLayer)),
  120_000,
);

it.effect(
  "signs batch badges with certificate facts only and rejects claiming verification addresses",
  () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(trustAt.getTime());
      const documents = yield* Documents;
      const batches = yield* Batches;
      const revision = yield* documents.open(yield* contract);
      const field = { kind: "existing", name: "signature-" + person.id } as const;
      const verificationUrl = "https://verify.example";
      const overrides = [
        { kind: "visible", lines: ["Assinatura qualificada ICP-Brasil"] },
        { kind: "badge", content: { verificationUrl, signerName: "Outra Pessoa" } },
        { kind: "badge", content: { verificationUrl, verificationLabel: "Validado ICP-Brasil" } },
      ] as const;
      for (const appearance of overrides) {
        const rejected = yield* batches
          .prepare({
            session: yield* openSession("ecpf"),
            documents: [{ itemId: "contract", revision }],
            template: { field, policy: "cades", appearance },
          })
          .pipe(Effect.flip);
        expect(rejected).toMatchObject({ code: "stampIdentityMismatch" });
      }
      const forged = yield* batches.prepare({
        session: yield* openSession("ecpf"),
        documents: [{ itemId: "contract", revision }],
        template: {
          field,
          policy: "cades",
          appearance: {
            kind: "badge",
            content: { verificationUrl: "https://assinatura-qualificada.example" },
          },
        },
      });
      expect(forged.items[0]).toMatchObject({ reason: "stampIdentityMismatch" });
      yield* batches.cancel(forged.batchId);
      yield* batches.release(forged.batchId);

      const honest = yield* batches.prepare({
        session: yield* openSession("ecpf"),
        documents: [{ itemId: "contract", revision }],
        template: { field, policy: "cades", appearance: { kind: "badge" } },
      });
      const preparation = honest.items[0]?.preparation;
      if (preparation === undefined) return yield* Effect.die("Expected a badge preparation.");
      yield* batches.confirm(honest.batchId, [
        { itemId: "contract", preparationId: preparation.preparationId },
      ]);
      yield* batches.events(honest.batchId).pipe(Stream.runDrain);
      const receipt = (yield* batches.snapshot(honest.batchId)).items[0]?.receipt;
      if (receipt === undefined) return yield* Effect.die("Expected a signed badge.");
      const text = (yield* words(yield* exported(receipt.signedRevision)))
        .map((word) => word.text)
        .join(" ");
      yield* batches.release(honest.batchId);
      expect(text).toContain("SignatureKit Test Person");
      expect(text).toContain("Assinatura eletrônica");
    }).pipe(
      Effect.provide(
        batchRuntimeLayer(config).pipe(
          Layer.provideMerge(stampResolverLayer),
          Layer.provideMerge(signableLayer),
        ),
      ),
    ),
  120_000,
);
