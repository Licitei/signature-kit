import { expect, it } from "@effect/vitest";
import { Deferred, Effect, Fiber, Layer, Stream } from "effect";
import { TestClock } from "effect/testing";
import { trustAt } from "../../../tooling/testing/cosign.js";
import { BatchStorage } from "../dist/batch-storage.js";
import type { BatchPlan, StoredBatchItem } from "../dist/batch-storage.js";
import { Batches, batchesLayer } from "../dist/batches.js";
import { A1Sessions, Documents } from "../dist/engine.js";
import { PdfSignatures } from "../dist/pdf-signatures.js";
import { signatoryAppearance } from "../dist/pdf-stamps.js";
import { composeView } from "../dist/pdf-ui.js";
import { LocalError } from "../dist/rpc-signing.js";
import type {
  A1SessionBinding,
  BatchPrepareInput,
  PdfPrepareOptions,
  RevisionRef,
} from "../dist/rpc-signing.js";
import { makeLocalCompute } from "../dist/signature-compute.js";
import type { SignatureComputeService } from "../dist/signature-compute.js";
import type { Signatory } from "../dist/signatories.js";
import { brands } from "./compose/letterhead-fixtures.js";
import { Signable } from "./compose/signable-fixtures.js";
import { openSession, signableLayer } from "./fixtures/signable.js";

const person = {
  id: "contratante",
  name: "SignatureKit Test Person",
  document: "00000000001",
} satisfies Signatory;
const resumeId = "8a5f3c1e-2b7d-4e9a-9c41-6d2f0b8e7a13";
const config = { concurrency: 1, queueCapacity: 1, byteBudget: 16 * 1024 * 1024, eventCapacity: 8 };

const contract = composeView(Signable, {
  kind: "contract",
  design: "classic",
  brand: brands.logo,
  signatories: [person],
  size: 1,
});

type Gate = { readonly entered: Deferred.Deferred<void>; readonly open: Deferred.Deferred<void> };

const memoryStorage = (gate?: Gate) => {
  const plans = new Map<string, BatchPlan>();
  const items = new Map<string, StoredBatchItem>();
  const outputs = new Map<string, Uint8Array>();
  const locks = new Set<string>();
  const storage = BatchStorage.of({
    lock: (id) =>
      Effect.acquireRelease(
        Effect.suspend(() =>
          locks.has(id)
            ? Effect.fail(new LocalError({ code: "batchLocked" }))
            : Effect.sync(() => {
                locks.add(id);
              }),
        ),
        () =>
          Effect.sync(() => {
            locks.delete(id);
          }),
      ),
    readPlan: (id) => Effect.sync(() => plans.get(id)),
    writePlan: (id, plan) =>
      Effect.sync(() => {
        plans.set(id, plan);
      }),
    readItem: (id, itemId) =>
      (gate === undefined
        ? Effect.void
        : Deferred.succeed(gate.entered, undefined).pipe(Effect.andThen(Deferred.await(gate.open)))
      ).pipe(Effect.andThen(Effect.sync(() => items.get(`${id}/${itemId}`)))),
    writeItem: (id, item) =>
      Effect.sync(() => {
        items.set(`${id}/${item.itemId}`, item);
      }),
    readOutput: (id, itemId) => Effect.sync(() => outputs.get(`${id}/${itemId}`)),
    writeOutput: (id, itemId, bytes) =>
      Effect.sync(() => {
        outputs.set(`${id}/${itemId}`, bytes);
      }),
    delete: (id) =>
      Effect.sync(() => {
        plans.delete(id);
        for (const map of [items, outputs])
          for (const key of map.keys()) if (key.startsWith(`${id}/`)) map.delete(key);
      }),
  });
  return { storage, plans, locks };
};

const batchLayer = (storage: BatchStorage["Service"]) =>
  batchesLayer(config).pipe(
    Layer.provide(Layer.succeed(BatchStorage, storage)),
    Layer.provideMerge(signableLayer),
  );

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

it.effect(
  "resumes a stored batch only with its planning certificate and accepts a refreshed stamp",
  () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(trustAt.getTime());
      const { storage, plans, locks } = memoryStorage();
      yield* Effect.gen(function* () {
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
          resumeId,
        });
        const close = Effect.andThen(batches.cancel(resumeId), batches.release(resumeId));

        const planned = yield* openSession("ecpf");
        const template = yield* stampTemplate(revision, planned);
        const first = yield* batches.prepare(input(planned, template));
        expect(first.items[0]?.state).toBe("ready");
        expect(first.signingWorkers).toBe(0);
        const { profile } = yield* (yield* A1Sessions).certificate(planned);
        expect(plans.get(resumeId)?.signerFingerprint).toBe(profile.fingerprintSha256);
        yield* close;

        const other = yield* openSession("ecnpj");
        const mismatch = yield* Effect.flip(batches.prepare(input(other, template)));
        expect(mismatch.code).toBe("batchResumeMismatch");
        expect(locks.size).toBe(0);

        yield* TestClock.adjust("11 minutes");
        const stale = yield* batches.prepare(input(yield* openSession("ecpf"), template));
        expect(stale.items[0]).toMatchObject({
          state: "needsAttention",
          reason: "stampTimeOutOfRange",
        });
        yield* close;

        const session = yield* openSession("ecpf");
        const refreshed = yield* stampTemplate(revision, session);
        const resumed = yield* batches.prepare(input(session, refreshed));
        expect(resumed.state).toBe("reviewing");
        const preparation = resumed.items[0]?.preparation;
        if (preparation === undefined) return yield* Effect.die("Expected a fresh preparation.");
        expect(plans.get(resumeId)?.template.appearance).toMatchObject({
          kind: "stamp",
          signedAt: refreshed.appearance.signedAt,
        });
        yield* batches.confirm(resumeId, [
          { itemId: "contract", preparationId: preparation.preparationId },
        ]);
        yield* batches.events(resumeId).pipe(Stream.runDrain);
        expect((yield* batches.release(resumeId)).items[0]?.state).toBe("signed");
      }).pipe(Effect.provide(batchLayer(storage)));
    }),
  120_000,
);

it.effect(
  "rolls back an interrupted preparation so the batch can be prepared again",
  () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(trustAt.getTime());
      const gate = { entered: yield* Deferred.make<void>(), open: yield* Deferred.make<void>() };
      const { storage, locks } = memoryStorage(gate);
      yield* Effect.gen(function* () {
        const documents = yield* Documents;
        const batches = yield* Batches;
        const revision = yield* documents.open(yield* contract);
        const input: BatchPrepareInput = {
          documents: [{ itemId: "contract", revision }],
          template: {
            field: { kind: "create", name: "Approval", page: 0, rect: [32, 28, 192, 76] },
            appearance: { kind: "visible" },
            policy: "cades",
          },
          session: yield* openSession("ecpf"),
          resumeId,
        };
        const pending = yield* Effect.forkChild(batches.prepare(input));
        yield* Deferred.await(gate.entered);
        yield* Fiber.interrupt(pending);
        expect(locks.size).toBe(0);
        expect((yield* Effect.flip(batches.snapshot(resumeId))).code).toBe("batchUnknown");

        yield* Deferred.succeed(gate.open, undefined);
        const prepared = yield* batches.prepare(input);
        expect(prepared.state).toBe("reviewing");
        const preview = prepared.items[0]?.preparation?.previewRevision.byteLength ?? 0;
        const appendix = preview - revision.byteLength;
        expect(prepared.progress.retainedBytes).toBe(
          revision.byteLength + appendix + 36 + 32 + preview,
        );
        yield* batches.cancel(resumeId);
        yield* batches.release(resumeId);
        expect(locks.size).toBe(0);
      }).pipe(Effect.provide(batchLayer(storage)));
    }),
  120_000,
);

it.effect(
  "releases the helper copy of every preparation that does not register",
  () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(trustAt.getTime());
      const documents = yield* Documents;
      const signatures = yield* PdfSignatures;
      const local = makeLocalCompute(yield* A1Sessions);
      const held = new Set<string>();
      const compute: SignatureComputeService = {
        prepare: (source, input) =>
          local.prepare(source, input).pipe(
            Effect.tap(() =>
              Effect.sync(() => {
                held.add(source.key);
              }),
            ),
          ),
        sign: local.sign,
        release: (key) =>
          Effect.sync(() => {
            held.delete(key);
          }),
      };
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
        nonce: "helper",
        compute,
        reserve,
      });
      const first = yield* signatures.prepare(
        revision,
        options,
        allocation(() => Effect.void),
      );
      expect(held.size).toBe(1);
      const duplicate = yield* signatures.prepare(
        revision,
        options,
        allocation(() => Effect.void),
      );
      expect(duplicate.preparationId).toBe(first.preparationId);
      yield* documents.release(duplicate.previewRevision.handle);
      expect(held.size).toBe(1);
      const refused = yield* Effect.flip(
        signatures.prepare(
          revision,
          options,
          allocation(() => Effect.fail(new LocalError({ code: "batchBudgetFull" }))),
        ),
      );
      expect(refused.code).toBe("batchBudgetFull");
      expect(held.size).toBe(1);
      yield* signatures.release(first.preparationId, owner);
      expect(held.size).toBe(0);
    }).pipe(Effect.provide(signableLayer)),
  120_000,
);
