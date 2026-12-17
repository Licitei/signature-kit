import { Query, Renderer } from "effect/ui";
import { BrowserHost, Html } from "effect/ui/html";
import { Story } from "effect/ui/testing";
import {
  Lifecycle,
  LocalClient,
  lifecycleLayer,
  localClientLayer,
} from "@signature-kit/browser/client";
import { component as pdfComponent, renderDocument } from "@signature-kit/engine/pdf-ui";
import { BatchId, localErrorMessages } from "@signature-kit/engine/rpc";
import type { A1SessionBinding, BatchSnapshot, Handle } from "@signature-kit/engine/rpc";
import {
  Clock,
  Deferred,
  Duration,
  Effect,
  Exit,
  Fiber,
  Layer,
  Redacted,
  Ref,
  Schedule,
  Schema,
  Scope,
  Stream,
} from "effect";
import { expect, it } from "vitest";
import ecnpjUrl from "../../../../tooling/testing/fixtures/local/ecnpj.p12?inline";
import ecpfUrl from "../../../../tooling/testing/fixtures/local/ecpf.p12?inline";
import {
  CancelBatch,
  OpenCertificate,
  OpenDocuments,
  PrepareBatch,
  PreparePreview,
  ReleaseAttempt,
  RetryBatch,
  RevokeUrls,
  ReleaseDocuments,
  ReleaseSession,
  SignDocuments,
  StageCertificate,
  TrackSigner,
  WatchBatch,
  signerCommandsLayer,
} from "./commands";
import { Signer, withSignerClient } from "./component";
import { SignerEngine, SignerOwnership } from "./engine";
import type { Owned } from "./engine";
import { SignerMessage, retrySelection, uniqueFieldName } from "./state";
import type { SignerDocument, SignerPreset } from "./state";

const clientLayer = localClientLayer({
  createSignerWorker: () =>
    new Worker(new URL("../signing-worker.ts", import.meta.url), { type: "module" }),
  createToolsWorker: () =>
    new Worker(new URL("../compose-worker.ts", import.meta.url), { type: "module" }),
});

const body =
  "Cláusula primeira. As partes acordam a prestação dos serviços descritos neste contrato, pelo prazo e pelas condições aqui definidos.";

const Contract = pdfComponent({
  name: "LifecycleContract",
  props: Schema.Struct({}),
  model: Schema.Struct({}),
  message: Schema.Never,
}).make({
  init: () => ({}),
  update: ($) => $.model,
  view: (h) =>
    h.document(
      h.page.children(
        h.text.children(body),
        h.view.style({ height: 180 }),
        h.text.children("______________________________"),
        h.text.children("Assinatura do contratante"),
      ),
    ),
});

const load = async (url: string) => new Uint8Array(await (await fetch(url)).arrayBuffer());

const required = <A>(value: A | null | undefined, name: string): A =>
  value === null || value === undefined ? expect.fail(`Missing ${name}`) : value;

type Fixtures = {
  readonly client: LocalClient["Service"];
  readonly pfx: Uint8Array;
  readonly clean: Uint8Array;
  readonly certified: Uint8Array;
};

const fixtures = Effect.gen(function* () {
  const context = yield* Layer.build(clientLayer);
  const client = yield* Effect.service(LocalClient).pipe(Effect.provide(context));
  const pfx = yield* Effect.promise(() => load(ecpfUrl));
  const composed = yield* client.composeDocument({ document: yield* renderDocument(Contract, {}) });
  const clean = yield* client.exportDocument(composed.handle);
  const session = yield* openSession(client, pfx);
  const preparation = yield* client.preparePdf(composed, {
    session,
    field: { kind: "create", name: "Certificacao", page: 0, rect: [40, 40, 200, 90] },
    appearance: { kind: "none" },
    policy: "cades",
    docMdp: 1,
  });
  const receipt = yield* client.confirmPdf(preparation.preparationId);
  const certified = yield* client.exportDocument(receipt.signedRevision.handle);
  yield* client.releasePdf(preparation.preparationId);
  yield* client.releaseDocument(receipt.signedRevision.handle);
  yield* client.releaseDocument(preparation.previewRevision.handle);
  yield* client.releaseDocument(composed.handle);
  yield* client.closeA1(session.generation);
  return { client, pfx, clean, certified } satisfies Fixtures;
});

const openSession = (client: LocalClient["Service"], pfx: Uint8Array) =>
  client
    .openA1({ pfx: Redacted.make(new Uint8Array(pfx)), password: Redacted.make("changeit") })
    .pipe(Effect.map(({ sessionId, generation }): A1SessionBinding => ({ sessionId, generation })));

const pdf = (bytes: Uint8Array, name: string) =>
  new File([new Uint8Array(bytes)], name, { type: "application/pdf" });

const emptyOwnership: Owned = {
  documents: new Set(),
  previews: new Map(),
  preparations: new Map(),
  session: null,
  attempts: new Map(),
};

const signerStack = (client: LocalClient["Service"], owned: Ref.Ref<Owned>) =>
  Layer.mergeAll(
    signerCommandsLayer,
    Query.layer(),
    Layer.succeed(Renderer.Refs, { lookup: () => Effect.succeedNone }),
    Layer.succeed(Html.Host, BrowserHost.htmlHost),
  ).pipe(
    Layer.provideMerge(SignerEngine.layer),
    Layer.provide(
      Layer.merge(Layer.succeed(LocalClient, client), Layer.succeed(SignerOwnership, owned)),
    ),
  );

const released = (client: LocalClient["Service"], handle: Handle) =>
  client
    .exportDocument(handle)
    .pipe(Effect.match({ onSuccess: () => false, onFailure: () => true }));

const batchGone = (client: LocalClient["Service"], batchId: string) =>
  client
    .batchSnapshot(batchId)
    .pipe(
      Effect.match({ onSuccess: () => false, onFailure: ({ code }) => code === "batchUnknown" }),
    );

const sessionClosed = (client: LocalClient["Service"], session: A1SessionBinding) =>
  client
    .pdfStampFacts(session)
    .pipe(Effect.match({ onSuccess: () => false, onFailure: () => true }));

const hasTag = <T extends SignerMessage["_tag"]>(
  message: SignerMessage,
  tag: T,
): message is Extract<SignerMessage, { readonly _tag: T }> => message._tag === tag;

const tagOf = <T extends SignerMessage["_tag"]>(message: SignerMessage, tag: T) =>
  hasTag(message, tag) ? message : expect.fail(`Expected ${tag}, got ${message._tag}`);

const eventually = (check: Effect.Effect<boolean>) =>
  check.pipe(
    Effect.repeat({ until: (done) => done, schedule: Schedule.spaced("100 millis") }),
    Effect.timeout("90 seconds"),
  );

const openAll = (files: ReadonlyArray<File>, group: string) =>
  OpenDocuments.pipe(Effect.flatMap((open) => open({ files, render: false, group, holder: {} })));

const items = (documents: ReadonlyArray<SignerDocument>) => {
  const fieldName = uniqueFieldName(documents.flatMap((document) => document.fieldNames));
  return documents.map((document) => ({
    id: document.id,
    revision: document.revision,
    placement: required(document.placement, "placement"),
    fieldName,
  }));
};

const batchesOf = (held: Owned) =>
  [...held.attempts.values()].flatMap(({ batchId }) => (batchId === null ? [] : [batchId]));

const prepareAll = (
  attempt: number,
  session: A1SessionBinding,
  documents: ReadonlyArray<SignerDocument>,
) =>
  PrepareBatch.pipe(
    Effect.flatMap((prepare) =>
      Stream.runCollect(
        prepare({ attempt, session, accent: "#18181B", documents: items(documents) }),
      ),
    ),
  );

const adoptedOf = (messages: ReadonlyArray<SignerMessage>) =>
  tagOf(required(messages[0], "first message"), "AdoptedBatch");

const finish = (attempt: number, batchId: string, exported: ReadonlyArray<string> = []) =>
  WatchBatch.pipe(
    Effect.flatMap((watch) => Stream.runCollect(watch({ attempt, batchId, exported }))),
    Effect.map((messages) => tagOf(required(messages.at(-1), "final message"), "FinishedBatch")),
  );

const scenario = <A, E>(body: (fixtures: Fixtures) => Effect.Effect<A, E, Scope.Scope>) =>
  Effect.runPromise(
    Effect.scoped(Effect.flatMap(fixtures, body)).pipe(Effect.timeout("200 seconds")),
  );

const openSigner = (pfx: Uint8Array) =>
  Effect.gen(function* () {
    const engine = yield* SignerEngine;
    const { sessionId, generation } = yield* engine.openSession({
      pfx: Redacted.make(new Uint8Array(pfx)),
      password: Redacted.make("changeit"),
    });
    return { sessionId, generation } satisfies A1SessionBinding;
  });

const inSigner = <A, E>(
  client: LocalClient["Service"],
  pfx: Uint8Array,
  effect: (
    owned: Ref.Ref<Owned>,
    session: A1SessionBinding,
  ) => Effect.Effect<A, E, Layer.Success<ReturnType<typeof signerStack>> | Scope.Scope>,
) =>
  Effect.gen(function* () {
    const owned = yield* Ref.make(emptyOwnership);
    const scope = yield* Scope.fork(yield* Effect.scope);
    const context = yield* Layer.buildWithScope(signerStack(client, owned), scope);
    const session = yield* Effect.provide(Scope.provide(openSigner(pfx), scope), context);
    const value = yield* Effect.provide(Scope.provide(effect(owned, session), scope), context);
    return { value, session, owned, unmount: Scope.close(scope, Exit.void) };
  });

it(
  "cancels the review and releases the batch when no document can be prepared",
  () =>
    scenario(({ client, pfx, certified }) =>
      Effect.gen(function* () {
        const {
          value: message,
          session,
          owned,
          unmount,
        } = yield* inSigner(client, pfx, (_, session) =>
          Effect.gen(function* () {
            const opened = tagOf(
              yield* openAll([pdf(certified, "certificado.pdf")], "pages-1"),
              "LoadedDocuments",
            );
            return yield* prepareAll(1, session, opened.documents);
          }),
        );
        expect(message).toHaveLength(1);
        const finished = tagOf(required(message[0], "message"), "FinishedBatch");
        expect(finished.outcomes).toHaveLength(1);
        expect(finished.outcomes[0]).toMatchObject({ state: "needsAttention", url: null });
        expect(finished.outcomes[0]?.error).not.toBeNull();
        const held = yield* Ref.get(owned);
        expect(held.attempts.size).toBe(0);
        expect(yield* sessionClosed(client, session)).toBe(true);
        yield* unmount;
      }),
    ),
  210000,
);

it(
  "keeps a mixed batch alive on screen and releases it when the component goes away",
  () =>
    scenario(({ client, pfx, clean, certified }) =>
      Effect.gen(function* () {
        const { value, session, unmount } = yield* inSigner(client, pfx, (_, session) =>
          Effect.gen(function* () {
            const opened = tagOf(
              yield* openAll([pdf(clean, "limpo.pdf"), pdf(certified, "certificado.pdf")], "p"),
              "LoadedDocuments",
            );
            const prepared = adoptedOf(yield* prepareAll(1, session, opened.documents));
            return { opened, prepared, finished: yield* finish(1, prepared.batchId) };
          }),
        );
        const [cleanDoc, certifiedDoc] = value.opened.documents;
        const states = new Map(value.finished.outcomes.map((item) => [item.id, item]));
        expect(states.get(required(cleanDoc, "clean").id)?.state).toBe("signed");
        expect(states.get(required(cleanDoc, "clean").id)?.url).toMatch(/^blob:/u);
        expect(states.get(required(certifiedDoc, "certified").id)?.state).toBe("needsAttention");
        const alive = yield* client.batchSnapshot(value.prepared.batchId);
        expect(alive.state).toBe("completed");
        expect(yield* released(client, required(cleanDoc, "clean").revision.handle)).toBe(false);
        yield* unmount;
        expect(yield* batchGone(client, value.prepared.batchId)).toBe(true);
        expect(yield* sessionClosed(client, session)).toBe(true);
        for (const document of value.opened.documents)
          expect(yield* released(client, document.revision.handle)).toBe(true);
      }),
    ),
  210000,
);

it(
  "keeps exported results when one export fails and re-exports without signing again",
  () =>
    scenario(({ client, pfx, clean }) =>
      Effect.gen(function* () {
        const { value, unmount } = yield* inSigner(client, pfx, (_, session) =>
          Effect.gen(function* () {
            const opened = tagOf(
              yield* openAll([pdf(clean, "a.pdf"), pdf(clean, "b.pdf")], "p"),
              "LoadedDocuments",
            );
            const prepared = adoptedOf(yield* prepareAll(1, session, opened.documents));
            yield* client.batchEvents(prepared.batchId).pipe(Stream.runDrain);
            const before = yield* client.batchSnapshot(prepared.batchId);
            const [first, second] = before.items;
            yield* client.releaseDocument(
              required(second?.receipt, "second receipt").signedRevision.handle,
            );
            const finished = yield* finish(1, prepared.batchId);
            const again = yield* finish(1, prepared.batchId, [required(first, "first").itemId]);
            const after = yield* client.batchSnapshot(prepared.batchId);
            return { before, finished, again, after };
          }),
        );
        const [first, second] = value.before.items;
        const outcome = (list: typeof value.finished.outcomes, id: string | undefined) =>
          list.find((item) => item.id === id);
        expect(outcome(value.finished.outcomes, first?.itemId)).toMatchObject({ state: "signed" });
        expect(outcome(value.finished.outcomes, first?.itemId)?.url).toMatch(/^blob:/u);
        expect(outcome(value.finished.outcomes, second?.itemId)).toMatchObject({
          state: "exportFailed",
          url: null,
        });
        expect(outcome(value.again.outcomes, first?.itemId)).toMatchObject({
          state: "signed",
          url: null,
        });
        expect(value.after.items.map((item) => item.attemptId)).toEqual(
          value.before.items.map((item) => item.attemptId),
        );
        yield* unmount;
      }),
    ),
  210000,
);

it(
  "releases the previous batch when another one starts and when the user cancels",
  () =>
    scenario(({ client, pfx, clean }) =>
      Effect.gen(function* () {
        const { value, session, unmount } = yield* inSigner(client, pfx, (_, session) =>
          Effect.gen(function* () {
            const opened = tagOf(yield* openAll([pdf(clean, "a.pdf")], "p"), "LoadedDocuments");
            const start = (attempt: number) =>
              prepareAll(attempt, session, opened.documents).pipe(Effect.map(adoptedOf));
            const first = yield* start(1);
            yield* finish(1, first.batchId);
            const second = yield* start(2);
            const firstGone = yield* batchGone(client, first.batchId);
            const third = yield* start(3);
            const release = yield* ReleaseAttempt;
            yield* release({ attempt: 2, session: null });
            expect(yield* batchGone(client, third.batchId)).toBe(false);
            expect(yield* sessionClosed(client, session)).toBe(false);
            yield* release({ attempt: 3, session: null });
            return { first, second, third, firstGone };
          }),
        );
        expect(value.firstGone).toBe(true);
        expect(yield* batchGone(client, value.second.batchId)).toBe(true);
        expect(yield* batchGone(client, value.third.batchId)).toBe(true);
        expect(yield* sessionClosed(client, session)).toBe(true);
        yield* unmount;
      }),
    ),
  210000,
);

it(
  "closes the A1 generation of a batch cancelled before it exists and releases one cancelled after",
  () =>
    scenario(({ client, pfx, clean }) =>
      Effect.gen(function* () {
        const { value, unmount } = yield* inSigner(client, pfx, (owned, session) =>
          Effect.gen(function* () {
            const opened = tagOf(
              yield* openAll(
                Array.from({ length: 6 }, (_, index) => pdf(clean, `${index}.pdf`)),
                "p",
              ),
              "LoadedDocuments",
            );
            const prepare = yield* PrepareBatch;
            const pending = yield* Effect.forkChild(
              Stream.runDrain(
                prepare({
                  attempt: 1,
                  session,
                  accent: "#18181B",
                  documents: items(opened.documents),
                }),
              ),
            );
            yield* Ref.get(owned).pipe(
              Effect.repeat({
                until: (held) => held.attempts.has(1),
                schedule: Schedule.spaced("1 millis"),
              }),
            );
            yield* Fiber.interrupt(pending);
            const afterEarly = yield* Ref.get(owned);
            const earlyClosed = yield* sessionClosed(client, session);
            const lateSession = yield* openSigner(pfx);
            const adopted = yield* Ref.make<ReadonlyArray<string>>([]);
            const lateExit = yield* prepare({
              attempt: 2,
              session: lateSession,
              accent: "#18181B",
              documents: items(opened.documents),
            }).pipe(
              Stream.runForEach((message) =>
                hasTag(message, "AdoptedBatch")
                  ? Ref.set(adopted, [message.batchId]).pipe(Effect.andThen(Effect.interrupt))
                  : Effect.void,
              ),
              Effect.exit,
            );
            return {
              afterEarly,
              earlyClosed,
              lateSession,
              adopted: yield* Ref.get(adopted),
              afterLate: yield* Ref.get(owned),
              lateExit,
            };
          }),
        );
        expect(value.afterEarly.attempts.size).toBe(0);
        expect(value.afterEarly.session).toBeNull();
        expect(value.earlyClosed).toBe(true);
        expect(Exit.hasInterrupts(value.lateExit)).toBe(true);
        expect(value.adopted).toHaveLength(1);
        expect(value.afterLate.attempts.size).toBe(0);
        expect(value.afterLate.session).toBeNull();
        for (const batchId of value.adopted) expect(yield* batchGone(client, batchId)).toBe(true);
        expect(yield* sessionClosed(client, value.lateSession)).toBe(true);
        yield* unmount;
      }),
    ),
  210000,
);

const sharedPreviews = (session: A1SessionBinding, documents: ReadonlyArray<SignerDocument>) =>
  Effect.gen(function* () {
    const preview = yield* PreparePreview;
    const now = yield* Clock.currentTimeMillis;
    yield* Effect.sleep(Duration.millis(1000 - (now % 1000)));
    return tagOf(
      yield* preview({
        generation: 1,
        group: "preview-1",
        session,
        accent: "#18181B",
        documents: items(documents),
      }),
      "PreparedPreview",
    ).previews;
  });

it(
  "releases documents and previews of interrupted loads",
  () =>
    scenario(({ client, pfx, clean }) =>
      Effect.gen(function* () {
        const { value, unmount } = yield* inSigner(client, pfx, (owned, session) =>
          Effect.gen(function* () {
            const files = Array.from({ length: 8 }, (_, index) => pdf(clean, `${index}.pdf`));
            const slow = yield* Effect.forkChild(openAll(files, "p-1"));
            const partial = yield* Ref.get(owned).pipe(
              Effect.repeat({
                until: (held) => held.documents.size > 0,
                schedule: Schedule.spaced("1 millis"),
              }),
            );
            yield* Fiber.interrupt(slow);
            const opened = tagOf(yield* openAll([pdf(clean, "c.pdf")], "p-2"), "LoadedDocuments");
            const preview = yield* PreparePreview;
            const pending = yield* Effect.forkChild(
              preview({
                generation: 1,
                group: "preview-1",
                session,
                accent: "#18181B",
                documents: items(opened.documents),
              }),
            );
            const previewing = yield* Ref.get(owned).pipe(
              Effect.repeat({
                until: (held) => held.previews.size > 0,
                schedule: Schedule.spaced("1 millis"),
              }),
            );
            yield* Fiber.interrupt(pending);
            return {
              switched: [...partial.documents],
              previews: [...previewing.previews.keys()],
              opened,
              held: yield* Ref.get(owned),
            };
          }),
        );
        expect(value.switched.length).toBeGreaterThan(0);
        for (const handle of value.switched) expect(yield* released(client, handle)).toBe(true);
        expect(value.held.documents.size).toBe(1);
        expect(value.held.previews.size).toBe(0);
        expect(value.held.preparations.size).toBe(0);
        for (const handle of value.previews) expect(yield* released(client, handle)).toBe(true);
        const kept = required(value.opened.documents[0], "kept document").revision.handle;
        expect(yield* released(client, kept)).toBe(false);
        yield* unmount;
        expect(yield* released(client, kept)).toBe(true);
      }),
    ),
  210000,
);

it(
  "keeps a shared preparation alive for its other preview and signs it once for every document",
  () =>
    scenario(({ client, pfx, clean }) =>
      Effect.gen(function* () {
        const { value, session, unmount } = yield* inSigner(client, pfx, (owned, session) =>
          Effect.gen(function* () {
            const opened = tagOf(
              yield* openAll([pdf(clean, "a.pdf"), pdf(clean, "b.pdf")], "p"),
              "LoadedDocuments",
            );
            const previews = yield* sharedPreviews(session, opened.documents);
            const [first, second] = previews;
            const sharedBefore = yield* Ref.get(owned);
            const releaseDocuments = yield* ReleaseDocuments;
            yield* releaseDocuments({
              documents: [],
              previews: [required(first, "first preview").previewHandle],
            });
            const afterOne = yield* Ref.get(owned);
            const sign = yield* SignDocuments;
            const signed = yield* Stream.runCollect(
              sign({
                attempt: 1,
                session,
                documents: previews.map((item) => ({
                  id: item.id,
                  preparationId: item.preparationId,
                  previewHandle: item.previewHandle,
                })),
              }),
            );
            return {
              previews,
              first,
              second,
              sharedBefore,
              afterOne,
              signed,
              held: yield* Ref.get(owned),
            };
          }),
        );
        const preparationId = required(value.first, "first").preparationId;
        expect(required(value.second, "second").preparationId).toBe(preparationId);
        expect(value.sharedBefore.preparations.get(preparationId)).toBe(2);
        expect(value.afterOne.preparations.get(preparationId)).toBe(1);
        const finals = value.signed.flatMap((message) =>
          message._tag === "ChangedResult" && message.update.state !== "signing" ? [message] : [],
        );
        expect(finals.map((message) => message.update.state)).toEqual(["signed", "signed"]);
        for (const message of finals) expect(message.url).toMatch(/^blob:/u);
        expect(value.held.previews.size).toBe(0);
        expect(value.held.preparations.size).toBe(0);
        for (const item of value.previews)
          expect(yield* released(client, item.previewHandle)).toBe(true);
        expect(yield* sessionClosed(client, session)).toBe(true);
        yield* unmount;
      }),
    ),
  210000,
);

it(
  "closes the A1 generation when the next batch is interrupted while it releases the previous one",
  () =>
    scenario(({ client, pfx, clean }) =>
      Effect.gen(function* () {
        const { value, unmount } = yield* inSigner(client, pfx, (owned, session) =>
          Effect.gen(function* () {
            const opened = tagOf(yield* openAll([pdf(clean, "a.pdf")], "p"), "LoadedDocuments");
            const previous = adoptedOf(yield* prepareAll(1, session, opened.documents));
            yield* finish(1, previous.batchId);
            const next = yield* openSigner(pfx);
            const prepare = yield* PrepareBatch;
            const pending = yield* Effect.forkChild(
              Stream.runDrain(
                prepare({
                  attempt: 2,
                  session: next,
                  accent: "#18181B",
                  documents: items(opened.documents),
                }),
              ),
            );
            yield* Ref.get(owned).pipe(
              Effect.repeat({
                until: (held) => held.attempts.has(2),
                schedule: Schedule.spaced("1 millis"),
              }),
            );
            yield* Fiber.interrupt(pending);
            return { previous, next, held: yield* Ref.get(owned) };
          }),
        );
        expect(value.held.session).toBeNull();
        expect(value.held.attempts.size).toBe(0);
        expect(yield* batchGone(client, value.previous.batchId)).toBe(true);
        expect(yield* sessionClosed(client, value.next)).toBe(true);
        yield* unmount;
      }),
    ),
  210000,
);

it(
  "closes the A1 generation when preparing the batch fails",
  () =>
    scenario(({ client, pfx, clean }) =>
      Effect.gen(function* () {
        const { value, session, unmount } = yield* inSigner(client, pfx, (owned, session) =>
          Effect.gen(function* () {
            const opened = tagOf(yield* openAll([pdf(clean, "a.pdf")], "p"), "LoadedDocuments");
            const [document] = opened.documents;
            yield* client.releaseDocument(required(document, "document").revision.handle);
            const messages = yield* prepareAll(1, session, opened.documents);
            return { messages, held: yield* Ref.get(owned) };
          }),
        );
        expect(value.messages).toHaveLength(1);
        tagOf(required(value.messages[0], "message"), "FailedBatch");
        expect(value.held.session).toBeNull();
        expect(value.held.attempts.size).toBe(0);
        expect(yield* sessionClosed(client, session)).toBe(true);
        yield* unmount;
      }),
    ),
  210000,
);

it(
  "cancels a draining batch after its first signature and keeps every signed download",
  () =>
    scenario(({ client, pfx, clean }) =>
      Effect.gen(function* () {
        const { value, unmount } = yield* inSigner(client, pfx, (_, session) =>
          Effect.gen(function* () {
            const opened = tagOf(
              yield* openAll(
                Array.from({ length: 40 }, (_, index) => pdf(clean, `${index}.pdf`)),
                "p",
              ),
              "LoadedDocuments",
            );
            const watch = yield* WatchBatch;
            const prepare = yield* PrepareBatch;
            const cancelled = yield* Ref.make(false);
            const watched = yield* Deferred.make<ReadonlyArray<SignerMessage>>();
            const batch = yield* Deferred.make<BatchSnapshot>();
            const cancelOnFirstSignature = (batchId: string) => (message: SignerMessage) =>
              hasTag(message, "ChangedResult") && message.update.state === "signed"
                ? Ref.getAndSet(cancelled, true).pipe(
                    Effect.flatMap((done) =>
                      done ? Effect.void : client.cancelBatch(batchId).pipe(Effect.orDie),
                    ),
                  )
                : Effect.void;
            yield* prepare({
              attempt: 1,
              session,
              accent: "#18181B",
              documents: items(opened.documents),
            }).pipe(
              Stream.runForEach((message) =>
                hasTag(message, "AdoptedBatch")
                  ? client.batchSnapshot(message.batchId).pipe(
                      Effect.flatMap((adopted) => Deferred.succeed(batch, adopted)),
                      Effect.andThen(
                        watch({
                          attempt: 1,
                          batchId: message.batchId,
                          exported: [],
                        }).pipe(
                          Stream.tap(cancelOnFirstSignature(message.batchId)),
                          Stream.runCollect,
                          Effect.flatMap((messages) => Deferred.succeed(watched, messages)),
                          Effect.forkChild,
                        ),
                      ),
                    )
                  : Effect.void,
              ),
            );
            const messages = yield* Deferred.await(watched);
            const finished = tagOf(required(messages.at(-1), "final message"), "FinishedBatch");
            const adopted = yield* Deferred.await(batch);
            return {
              finished,
              adopted,
              snapshot: yield* client.batchSnapshot(adopted.batchId),
            };
          }),
        );
        expect(value.adopted.state).toBe("reviewing");
        expect(value.snapshot.state).toBe("cancelled");
        const outcomes = value.finished.outcomes;
        const signed = outcomes.filter((outcome) => outcome.state === "signed");
        expect(signed.length).toBeGreaterThan(0);
        expect(outcomes.some((outcome) => outcome.state === "cancelled")).toBe(true);
        for (const outcome of signed) expect(outcome.url).toMatch(/^blob:/u);
        yield* unmount;
      }),
    ),
  210000,
);

const signingStory = (session: A1SessionBinding, documents: ReadonlyArray<SignerDocument>) => {
  const story = Story.start(Signer, { preset: "lote", files: [] })
    .given((model) => ({ ...model, session, documents }))
    .send(SignerMessage.RequestedSign());
  expect(story.model.session).toBeNull();
  expect(story.model.attempt).toEqual({ id: 1, fingerprint: null, session, batchId: null });
  return story.keepPending(PrepareBatch).keepPending(TrackSigner);
};

it(
  "keeps the watcher when confirmation fails during a cancellation and finishes the cancellation",
  () =>
    scenario(({ client, pfx, clean }) =>
      Effect.gen(function* () {
        const { session, unmount } = yield* inSigner(client, pfx, (_, session) =>
          Effect.gen(function* () {
            const opened = tagOf(
              yield* openAll([pdf(clean, "a.pdf"), pdf(clean, "b.pdf")], "p"),
              "LoadedDocuments",
            );
            const story = signingStory(session, opened.documents);
            const prepare = yield* PrepareBatch;
            const cancel = yield* CancelBatch;
            const messages = yield* prepare({
              attempt: 1,
              session,
              accent: "#18181B",
              documents: items(opened.documents),
            }).pipe(
              Stream.tap((message) =>
                Effect.gen(function* () {
                  story.next(PrepareBatch, message);
                  if (!hasTag(message, "AdoptedBatch")) return;
                  story.keepPending(WatchBatch);
                  story.send(SignerMessage.RequestedCancel());
                  story.keepPending(CancelBatch.make({ batchId: message.batchId }));
                  yield* cancel({ batchId: message.batchId });
                }),
              ),
              Stream.runCollect,
            );
            expect(messages.map((message) => message._tag)).toEqual([
              "AdoptedBatch",
              "FailedConfirmation",
            ]);
            const { batchId } = adoptedOf(messages);
            expect(story.model.phase).toBe("cancelling");
            expect(story.model.attempt?.batchId).toBe(batchId);
            story.expectHas(WatchBatch);
            story.end(PrepareBatch);
            story.next(WatchBatch, yield* finish(1, batchId)).end(WatchBatch);
            expect(story.model.phase).toBe("finished");
            expect(story.model.status?.text).toContain("Lote cancelado");
            expect(story.model.results.map((result) => result.state)).toEqual([
              "cancelled",
              "cancelled",
            ]);
          }),
        );
        yield* unmount;
        expect(yield* sessionClosed(client, session)).toBe(true);
      }),
    ),
  210000,
);

it(
  "unlocks the signer and releases ownership when the watcher fails during a cancellation",
  () =>
    scenario(({ client, pfx, clean }) =>
      Effect.gen(function* () {
        const { unmount } = yield* inSigner(client, pfx, (owned, session) =>
          Effect.gen(function* () {
            const opened = tagOf(yield* openAll([pdf(clean, "a.pdf")], "p"), "LoadedDocuments");
            const story = signingStory(session, opened.documents);
            const adopted = adoptedOf(yield* prepareAll(1, session, opened.documents));
            story.next(PrepareBatch, adopted).end(PrepareBatch).keepPending(WatchBatch);
            story
              .send(SignerMessage.RequestedCancel())
              .keepPending(CancelBatch.make({ batchId: adopted.batchId }));
            expect(story.model.phase).toBe("cancelling");
            const cancel = yield* CancelBatch;
            yield* cancel({ batchId: adopted.batchId });
            yield* client.batchEvents(adopted.batchId).pipe(Stream.runDrain);
            yield* client.releaseBatch(adopted.batchId);
            expect(batchesOf(yield* Ref.get(owned))).toEqual([adopted.batchId]);
            expect(yield* sessionClosed(client, session)).toBe(false);
            const watch = yield* WatchBatch;
            const watched = yield* Stream.runCollect(
              watch({ attempt: 1, batchId: adopted.batchId, exported: [] }),
            );
            expect(watched).toHaveLength(1);
            const failed = tagOf(required(watched[0], "watcher failure"), "FailedBatch");
            story.next(WatchBatch, failed).end(WatchBatch);
            expect(story.model.phase).toBe("editing");
            expect(story.model.attempt).toEqual({
              id: 1,
              fingerprint: null,
              session: null,
              batchId: null,
            });
            expect(story.model.status).toEqual({ tone: "error", text: failed.reason });
            expect(story.model.results.map((result) => result.state)).toEqual(["cancelled"]);
            story.expectHas(ReleaseAttempt.make({ attempt: 1, session }));
            const release = yield* ReleaseAttempt;
            yield* release({ attempt: 1, session });
            const held = yield* Ref.get(owned);
            expect(held.attempts.size).toBe(0);
            expect(held.session).toBeNull();
            expect(yield* sessionClosed(client, session)).toBe(true);
          }),
        );
        yield* unmount;
      }),
    ),
  210000,
);

it(
  "retries the failed items of a completed batch whose A1 generation closed before confirm",
  () =>
    scenario(({ client, pfx, clean }) =>
      Effect.gen(function* () {
        const { value, unmount } = yield* inSigner(client, pfx, (_, session) =>
          Effect.gen(function* () {
            const opened = tagOf(
              yield* openAll([pdf(clean, "a.pdf"), pdf(clean, "b.pdf")], "p"),
              "LoadedDocuments",
            );
            const engine = yield* SignerEngine;
            const [first, ...rest] = items(opened.documents).map((item) => ({
              itemId: item.id,
              revision: item.revision,
              anchors: { signature: { page: item.placement.page, rect: item.placement.rect } },
            }));
            yield* engine.beginAttempt(1, session);
            const prepared = yield* engine.prepareBatch(1, {
              documents: [required(first, "first item"), ...rest],
              session,
              template: {
                field: { kind: "anchor", name: "Retry", anchor: "signature" },
                appearance: { kind: "none" },
                policy: "cades",
              },
            });
            const [ready, ...others] = prepared.items.map((item) => ({
              itemId: item.itemId,
              preparationId: required(item.preparation, "preparation").preparationId,
            }));
            yield* client.closeA1(session.generation);
            yield* client.confirmBatch(prepared.batchId, [required(ready, "ready"), ...others]);
            const finished = yield* finish(1, prepared.batchId);
            const selection = retrySelection(finished.outcomes);
            const retry = yield* RetryBatch;
            const retried = yield* retry({
              attempt: 1,
              batchId: prepared.batchId,
              itemIds: selection,
            });
            return { prepared, finished, selection, retried };
          }),
        );
        expect((yield* client.batchSnapshot(value.prepared.batchId)).state).not.toBe("reviewing");
        expect(value.finished.outcomes.map((outcome) => outcome.state)).toEqual([
          "failed",
          "failed",
        ]);
        expect(value.finished.outcomes.every((outcome) => outcome.retryable)).toBe(true);
        expect(value.selection).toEqual(value.prepared.items.map((item) => item.itemId));
        expect(tagOf(value.retried, "AdoptedBatch").batchId).toBe(value.prepared.batchId);
        yield* unmount;
        expect(yield* batchGone(client, value.prepared.batchId)).toBe(true);
      }),
    ),
  210000,
);

const mountSigner = (
  client: LocalClient["Service"],
  preset: SignerPreset,
  lifecycle: Layer.Layer<Lifecycle>,
) =>
  Effect.gen(function* () {
    const owned = yield* Ref.make(emptyOwnership);
    const host = yield* Effect.acquireRelease(
      Effect.sync(() => document.body.appendChild(document.createElement("div"))),
      (element) => Effect.sync(() => element.remove()),
    );
    const scope = yield* Scope.fork(yield* Effect.scope);
    yield* Layer.buildWithScope(
      BrowserHost.mount(
        withSignerClient(
          Layer.merge(Layer.succeed(LocalClient, client), lifecycle),
          Layer.succeed(SignerOwnership, owned),
        ),
        { preset, files: [] },
        host,
        { head: false },
      ),
      scope,
    );
    const images = new Map<string, Set<string>>();
    yield* Effect.acquireRelease(
      Effect.sync(() => {
        const observer = new MutationObserver(() => {
          for (const image of host.querySelectorAll("img"))
            images.set(image.alt, (images.get(image.alt) ?? new Set()).add(image.src));
        });
        observer.observe(host, { subtree: true, childList: true, attributes: true });
        return observer;
      }),
      (observer) => Effect.sync(() => observer.disconnect()),
    );
    return { host, owned, images, unmount: Scope.close(scope, Exit.void) };
  });

const choose = (input: HTMLInputElement | null, files: ReadonlyArray<File>) => {
  if (input === null) return expect.fail("Missing file input");
  const transfer = new DataTransfer();
  for (const file of files) transfer.items.add(file);
  input.files = transfer.files;
  input.dispatchEvent(new Event("change", { bubbles: true }));
};

const poll = <A>(read: () => A) =>
  Effect.promise(() => expect.poll(read, { timeout: 90000 }).toBeTruthy());

const submitPassword = (panel: HTMLElement) =>
  Effect.gen(function* () {
    const field = () => panel.querySelector<HTMLInputElement>("#signer-password");
    const submitted = required(field(), "password");
    submitted.value = "changeit";
    required(
      panel.querySelector<HTMLFormElement>('form[aria-label="Certificado"]'),
      "form",
    ).requestSubmit();
    yield* poll(() => field() !== null && field() !== submitted);
  });

const loadSigner = (
  client: LocalClient["Service"],
  pfx: Uint8Array,
  files: ReadonlyArray<File>,
  preset: SignerPreset = "lote",
  lifecycle: Layer.Layer<Lifecycle> = lifecycleLayer,
) =>
  Effect.gen(function* () {
    const mounted = yield* mountSigner(client, preset, lifecycle);
    yield* poll(() => mounted.host.querySelector("[data-signer]"));
    const panel = required(mounted.host.querySelector<HTMLElement>("[data-signer]"), "signer");
    choose(panel.querySelector<HTMLInputElement>("#signer-certificate"), [
      new File([new Uint8Array(pfx)], "certificate.p12"),
    ]);
    yield* submitPassword(panel);
    choose(panel.querySelector<HTMLInputElement>("#signer-documents"), files);
    yield* poll(() => Ref.getUnsafe(mounted.owned).documents.size === files.length);
    const button = (label: string) =>
      Array.from(
        panel.querySelectorAll<HTMLButtonElement>('section[aria-label="Assinar"] button'),
      ).find((candidate) => candidate.textContent?.includes(label));
    yield* poll(() => button("Assinar")?.disabled === false);
    return { ...mounted, panel, button };
  });

it(
  "shows mixed batch results and releases the batch and documents when the user clears",
  () =>
    scenario(({ client, pfx, clean, certified }) =>
      Effect.gen(function* () {
        const { panel, owned, button, unmount } = yield* loadSigner(client, pfx, [
          pdf(clean, "limpo.pdf"),
          pdf(certified, "certificado.pdf"),
        ]);
        required(button("Assinar lote"), "sign button").click();
        yield* poll(() => panel.querySelector('[data-signer-result="signed"] a[download]'));
        yield* poll(() => panel.querySelector('[data-signer-result="needsAttention"]'));
        const held = yield* Ref.get(owned);
        const [batchId] = batchesOf(held);
        expect((yield* client.batchSnapshot(required(batchId, "batch id"))).state).toBe(
          "completed",
        );
        expect(button("Tentar de novo")).toBeUndefined();
        const handles = [...held.documents];
        expect(handles).toHaveLength(2);
        for (const handle of handles) expect(yield* released(client, handle)).toBe(false);
        choose(panel.querySelector<HTMLInputElement>("#signer-documents"), [
          pdf(clean, "novo.pdf"),
        ]);
        expect(yield* eventually(batchGone(client, required(batchId, "batch id")))).toBe(true);
        for (const handle of handles)
          expect(yield* eventually(released(client, handle))).toBe(true);
        yield* unmount;
      }),
    ),
  210000,
);

it(
  "keeps watching a batch cancelled while it is being confirmed and keeps every signed download",
  () =>
    scenario(({ client, pfx, clean }) =>
      Effect.gen(function* () {
        const { panel, owned, button, unmount } = yield* loadSigner(
          client,
          pfx,
          Array.from({ length: 24 }, (_, index) => pdf(clean, `${index}.pdf`)),
        );
        required(button("Assinar lote"), "sign button").click();
        yield* Effect.sync(
          () =>
            panel.querySelector("[data-signer-result]") !== null &&
            panel.querySelector('[data-signer-result="pending"]') === null,
        ).pipe(
          Effect.repeat({ until: (adopted) => adopted, schedule: Schedule.spaced("1 millis") }),
        );
        required(button("Cancelar"), "cancel button").click();
        yield* poll(() =>
          panel.querySelector("#signer-status")?.textContent?.includes("Lote cancelado"),
        );
        expect(button("Assinar lote")?.disabled).toBe(false);
        const signed = Array.from(panel.querySelectorAll('[data-signer-result="signed"]'));
        for (const result of signed) expect(result.querySelector("a[download]")).not.toBeNull();
        expect(panel.querySelector('[data-signer-result="cancelled"]')).not.toBeNull();
        const [batchId] = batchesOf(yield* Ref.get(owned));
        const snapshot = yield* client.batchSnapshot(required(batchId, "batch id"));
        expect(snapshot.state).toBe("cancelled");
        expect(snapshot.items.filter((item) => item.state === "signed")).toHaveLength(
          signed.length,
        );
        yield* unmount;
        expect(yield* batchGone(client, required(batchId, "batch id"))).toBe(true);
      }),
    ),
  210000,
);

const showPlacement = (panel: HTMLElement) =>
  required(
    Array.from(panel.querySelectorAll<HTMLElement>('[role="tab"]')).find((tab) =>
      tab.textContent?.includes("Completa"),
    ),
    "full mode tab",
  ).click();

const press = (panel: HTMLElement, label: string) =>
  required(
    Array.from(panel.querySelectorAll("button")).find((candidate) =>
      candidate.textContent?.includes(label),
    ),
    label,
  ).click();

const ready = (panel: HTMLElement) => panel.getAttribute("data-signer-ready") === "true";

const urlAlive = (url: string) =>
  Effect.promise(() =>
    fetch(url).then(
      () => true,
      () => false,
    ),
  );

it(
  "revokes the page and preview images of a removed document",
  () =>
    scenario(({ client, pfx, clean }) =>
      Effect.gen(function* () {
        const { panel, images, unmount } = yield* loadSigner(
          client,
          pfx,
          [pdf(clean, "a.pdf"), pdf(clean, "b.pdf")],
          "rapida",
        );
        showPlacement(panel);
        yield* poll(() => panel.querySelector("[data-signer-page] img"));
        yield* poll(() =>
          panel.querySelector("#signer-status")?.textContent?.includes("Prévias prontas"),
        );
        const shown = required(
          panel.querySelector<HTMLImageElement>("[data-signer-page] img"),
          "page image",
        ).alt;
        const removed = [...(images.get(shown) ?? [])];
        expect(removed.length).toBeGreaterThan(1);
        for (const url of removed) expect(yield* urlAlive(url)).toBe(true);
        press(panel, "Remover documento");
        yield* poll(
          () => panel.querySelector<HTMLImageElement>("[data-signer-page] img")?.alt !== shown,
        );
        for (const url of removed)
          expect(yield* eventually(urlAlive(url).pipe(Effect.map((alive) => !alive)))).toBe(true);
        const kept = required(
          panel.querySelector<HTMLImageElement>("[data-signer-page] img"),
          "kept image",
        );
        expect(kept.alt).not.toBe(shown);
        expect(yield* urlAlive(kept.src)).toBe(true);
        yield* unmount;
      }),
    ),
  210000,
);

const heldSession = (owned: Ref.Ref<Owned>) =>
  Ref.get(owned).pipe(Effect.map((held) => required(held.session, "session held by the signer")));

const attemptSession = (owned: Ref.Ref<Owned>) =>
  Ref.get(owned).pipe(
    Effect.map((held) =>
      required([...held.attempts.values()][0]?.session, "session held by the attempt"),
    ),
  );

it(
  "keeps a reopened certificate when documents are replaced, signs with it and closes it on unmount",
  () =>
    scenario(({ client, pfx, clean }) =>
      Effect.gen(function* () {
        const { panel, owned, button, unmount } = yield* loadSigner(client, pfx, [
          pdf(clean, "a.pdf"),
        ]);
        const first = yield* heldSession(owned);
        required(button("Assinar lote"), "sign button").click();
        yield* poll(() => panel.querySelector('[data-signer-result="signed"] a[download]'));
        yield* poll(() => button("Assinar lote")?.disabled === false);
        expect(yield* attemptSession(owned)).toEqual(first);
        const [batchId] = batchesOf(yield* Ref.get(owned));
        yield* submitPassword(panel);
        const second = yield* heldSession(owned);
        expect(second.generation).toBeGreaterThan(first.generation);
        expect(yield* sessionClosed(client, first)).toBe(true);
        expect(yield* batchGone(client, required(batchId, "batch id"))).toBe(false);
        choose(panel.querySelector<HTMLInputElement>("#signer-documents"), [
          pdf(clean, "novo.pdf"),
        ]);
        expect(yield* eventually(batchGone(client, required(batchId, "batch id")))).toBe(true);
        yield* poll(() => Ref.getUnsafe(owned).attempts.size === 0);
        yield* poll(() => Ref.getUnsafe(owned).documents.size === 1);
        yield* poll(() => button("Assinar lote")?.disabled === false);
        expect(yield* heldSession(owned)).toEqual(second);
        expect(yield* sessionClosed(client, second)).toBe(false);
        required(button("Assinar lote"), "sign button").click();
        yield* poll(() => panel.querySelector('[data-signer-result="signed"] a[download]'));
        expect(yield* attemptSession(owned)).toEqual(second);
        expect((yield* Ref.get(owned)).session).toBeNull();
        yield* unmount;
        expect(yield* sessionClosed(client, second)).toBe(true);
      }),
    ),
  210000,
);

it(
  "closes a session no attempt took when it is replaced and when the component goes away",
  () =>
    scenario(({ client, pfx, clean }) =>
      Effect.gen(function* () {
        const { panel, owned, unmount } = yield* loadSigner(client, pfx, [pdf(clean, "a.pdf")]);
        const first = yield* heldSession(owned);
        choose(panel.querySelector<HTMLInputElement>("#signer-certificate"), [
          new File([new Uint8Array(pfx)], "outro.p12"),
        ]);
        expect(yield* eventually(sessionClosed(client, first))).toBe(true);
        yield* submitPassword(panel);
        const second = yield* heldSession(owned);
        expect(yield* sessionClosed(client, second)).toBe(false);
        yield* unmount;
        expect(yield* sessionClosed(client, second)).toBe(true);
      }),
    ),
  210000,
);

const crashingClient = Effect.gen(function* () {
  const workers: Array<Worker> = [];
  const context = yield* Layer.build(
    localClientLayer({
      createSignerWorker: () => {
        const worker = new Worker(new URL("./lifecycle-crash-worker.ts", import.meta.url), {
          type: "module",
        });
        worker.addEventListener("error", (event) => event.preventDefault());
        workers.push(worker);
        return worker;
      },
      createToolsWorker: () =>
        new Worker(new URL("../compose-worker.ts", import.meta.url), { type: "module" }),
    }).pipe(Layer.provideMerge(lifecycleLayer)),
  );
  const client = yield* Effect.service(LocalClient).pipe(Effect.provide(context));
  const lifecycle = Layer.succeed(
    Lifecycle,
    yield* Effect.service(Lifecycle).pipe(Effect.provide(context)),
  );
  return { client, lifecycle, workers, crash: () => workers.at(-1)?.postMessage("crash") };
});

const readDownload = (row: Element) =>
  Effect.promise(async () => {
    const link = required(row.querySelector<HTMLAnchorElement>("a[download]"), "download");
    return new TextDecoder().decode(await (await fetch(link.href)).arrayBuffer()).slice(0, 5);
  });

it.each([
  { cancelling: false, name: "while signing" },
  { cancelling: true, name: "while cancelling" },
])(
  "keeps a working download for every signed row when the worker crashes $name",
  ({ cancelling }) =>
    scenario(({ pfx, clean }) =>
      Effect.gen(function* () {
        const { client, lifecycle, workers, crash } = yield* crashingClient;
        const { panel, owned, button, unmount } = yield* loadSigner(
          client,
          pfx,
          Array.from({ length: 40 }, (_, index) => pdf(clean, `${index}.pdf`)),
          "lote",
          lifecycle,
        );
        const rows = (state: string) =>
          Array.from(panel.querySelectorAll(`[data-signer-result="${state}"]`));
        const crashed = yield* Effect.callback<number>((resume) => {
          const observer = new MutationObserver(() => {
            if (rows("signed").length === 0) return;
            observer.disconnect();
            if (cancelling) required(button("Cancelar"), "cancel button").click();
            crash();
            resume(Effect.succeed(workers.length));
          });
          observer.observe(panel, { subtree: true, childList: true, attributes: true });
          required(button("Assinar lote"), "sign button").click();
          return Effect.sync(() => observer.disconnect());
        });
        yield* poll(() => button("Assinar lote")?.disabled === false);
        yield* poll(() => Ref.getUnsafe(owned).attempts.size === 0);
        expect(rows("signed").length).toBeGreaterThan(0);
        expect(rows("signed").length).toBeLessThan(40);
        for (const row of rows("signed")) expect(yield* readDownload(row)).toBe("%PDF-");
        expect(rows("signed").length + rows("failed").length + rows("cancelled").length).toBe(40);
        if (!cancelling) expect(rows("cancelled")).toHaveLength(0);
        for (const row of [...rows("failed"), ...rows("cancelled")]) {
          expect(row.textContent).not.toContain("Assinado");
          expect(row.querySelector("a[download]")).toBeNull();
        }
        yield* submitPassword(panel);
        expect(workers.length).toBeGreaterThan(crashed);
        required(button("Assinar lote"), "sign button").click();
        yield* poll(() => rows("signed").length === 40);
        for (const row of rows("signed")) expect(yield* readDownload(row)).toBe("%PDF-");
        yield* unmount;
      }),
    ),
  210000,
);

it(
  "keeps a session opened after a crash when the attempt that had the same generation is released",
  () =>
    scenario(({ pfx, clean }) =>
      Effect.gen(function* () {
        const { client, lifecycle, crash } = yield* crashingClient;
        const { panel, owned, button, unmount } = yield* loadSigner(
          client,
          pfx,
          [pdf(clean, "a.pdf")],
          "lote",
          lifecycle,
        );
        const first = yield* heldSession(owned);
        required(button("Assinar lote"), "sign button").click();
        yield* poll(() => panel.querySelector('[data-signer-result="signed"] a[download]'));
        yield* poll(() => button("Assinar lote")?.disabled === false);
        crash();
        expect(yield* eventually(sessionClosed(client, first))).toBe(true);
        yield* submitPassword(panel);
        const second = yield* heldSession(owned);
        expect(second.generation).toBe(first.generation);
        choose(panel.querySelector<HTMLInputElement>("#signer-documents"), [
          pdf(clean, "novo.pdf"),
        ]);
        yield* poll(() => Ref.getUnsafe(owned).attempts.size === 0);
        yield* poll(() => Ref.getUnsafe(owned).documents.size === 1);
        yield* poll(() => button("Assinar lote")?.disabled === false);
        expect(yield* sessionClosed(client, second)).toBe(false);
        yield* unmount;
        expect(yield* sessionClosed(client, second)).toBe(true);
      }),
    ),
  210000,
);

it(
  "ignores messages of an old attempt while a newer batch runs",
  () =>
    scenario(({ client, pfx, clean }) =>
      Effect.gen(function* () {
        const { unmount } = yield* inSigner(client, pfx, (_, session) =>
          Effect.gen(function* () {
            const opened = tagOf(yield* openAll([pdf(clean, "a.pdf")], "p"), "LoadedDocuments");
            const old = adoptedOf(yield* prepareAll(1, session, opened.documents));
            const oldFinished = yield* finish(1, old.batchId);
            const next = yield* openSigner(pfx);
            const story = Story.start(Signer, { preset: "lote", files: [] })
              .given((model) => ({
                ...model,
                generation: 1,
                session: next,
                documents: opened.documents,
              }))
              .send(SignerMessage.RequestedSign())
              .keepPending(PrepareBatch)
              .keepPending(TrackSigner);
            const stale = [
              old,
              oldFinished,
              SignerMessage.FailedBatch({ attempt: 1, reason: "antigo" }),
              SignerMessage.FailedConfirmation({ attempt: 1, reason: "antigo" }),
              SignerMessage.FinishedSigning({ attempt: 1 }),
              SignerMessage.ChangedResult({
                attempt: 1,
                update: {
                  id: required(opened.documents[0], "document").id,
                  state: "signed",
                  error: null,
                },
                url: null,
              }),
            ];
            const untouched = () => {
              const before = story.model;
              for (const message of stale) story.send(message);
              expect(story.model).toEqual(before);
              expect(story.model.phase).toBe("signing");
            };
            untouched();
            const adopted = adoptedOf(yield* prepareAll(2, next, opened.documents));
            story.next(PrepareBatch, adopted).end(PrepareBatch).keepPending(WatchBatch);
            untouched();
            expect(story.model.attempt).toEqual({
              id: 2,
              fingerprint: null,
              session: next,
              batchId: adopted.batchId,
            });
            story.next(WatchBatch, yield* finish(2, adopted.batchId)).end(WatchBatch);
            expect(story.model.phase).toBe("finished");
            expect(story.model.results.map((result) => result.state)).toEqual(["signed"]);
          }),
        );
        yield* unmount;
      }),
    ),
  210000,
);

it("drops a retry whose key was replaced and a session that loaded for a replaced file", () => {
  const session = { sessionId: "00000000-0000-4000-8000-000000000001", generation: 1 };
  const late = { sessionId: "00000000-0000-4000-8000-000000000002", generation: 2 };
  const batchId = BatchId.make("00000000-0000-4000-8000-000000000003");
  const story = Story.start(Signer, { preset: "lote", files: [] }).given((model) => ({
    ...model,
    certificateName: "a.p12",
    phase: "finished",
    attempt: { id: 1, fingerprint: null, session, batchId },
    results: [
      {
        id: "a",
        name: "a.pdf",
        state: "failed",
        file: null,
        error: "falhou",
        retryable: true,
      },
    ],
  }));
  story
    .send(SignerMessage.SubmittedCertificate({ password: Redacted.make("changeit") }))
    .keepPending(OpenCertificate);
  expect(story.model.attempt).toEqual({ id: 1, fingerprint: null, session: null, batchId });
  expect(retrySelection(story.model.results)).toEqual([]);
  story
    .send(SignerMessage.ChoseCertificate({ files: [new File([], "b.p12")] }))
    .keepPending(StageCertificate)
    .keepPending(ReleaseAttempt);
  story.send(SignerMessage.LoadedCertificate({ session: late, fingerprint: "a", signerName: "A" }));
  expect(story.model.session).toBeNull();
  story.expectHas(ReleaseSession.make({ session: late }));
});

it("never shows a signed item whose file was lost as signed", () => {
  const session = { sessionId: "00000000-0000-4000-8000-000000000001", generation: 1 };
  const batchId = BatchId.make("00000000-0000-4000-8000-000000000003");
  const story = Story.start(Signer, { preset: "lote", files: [] }).given((model) => ({
    ...model,
    phase: "finished",
    attempt: { id: 1, fingerprint: null, session, batchId },
    results: [
      {
        id: "a",
        name: "a.pdf",
        state: "signed",
        file: { url: "blob:a", attempt: 1 },
        error: null,
        retryable: false,
      },
      {
        id: "b",
        name: "b.pdf",
        state: "exportFailed",
        file: null,
        error: "x",
        retryable: false,
      },
      {
        id: "c",
        name: "c.pdf",
        state: "failed",
        file: null,
        error: "y",
        retryable: true,
      },
    ],
  }));
  story
    .send(SignerMessage.RequestedRetry())
    .resolve(
      RetryBatch,
      SignerMessage.AdoptedBatch({
        attempt: 1,
        batchId,
        items: [
          { id: "a", state: "signed", error: null },
          { id: "b", state: "signed", error: null },
          { id: "c", state: "queued", error: null },
        ],
      }),
    )
    .keepPending(WatchBatch);
  expect(story.model.results.map(({ state }) => state)).toEqual(["signed", "signing", "queued"]);
  story
    .send(
      SignerMessage.ChangedResult({
        attempt: 1,
        update: { id: "c", state: "exportFailed", error: "perdido" },
        url: null,
      }),
    )
    .send(SignerMessage.FailedBatch({ attempt: 1, reason: "O motor parou." }));
  expect(story.model.results.map(({ state, error }) => [state, error])).toEqual([
    ["signed", null],
    ["failed", "O motor parou."],
    ["failed", "perdido"],
  ]);
  story.keepPending(TrackSigner).keepPending(ReleaseAttempt);
});

it(
  "prepares the remaining previews again when a document is removed during preparation",
  () =>
    scenario(({ client, pfx, clean }) =>
      Effect.gen(function* () {
        const count = 24;
        const { panel, owned, button, unmount } = yield* loadSigner(
          client,
          pfx,
          Array.from({ length: count }, (_, index) => pdf(clean, `${index}.pdf`)),
          "rapida",
        );
        showPlacement(panel);
        yield* poll(() => panel.querySelector("#signer-document"));
        required(panel.querySelector<HTMLElement>("#signer-document"), "document select").click();
        const last = () =>
          Array.from(document.querySelectorAll<HTMLElement>('[role="option"]')).find((option) =>
            option.textContent?.includes(`${count - 1}.pdf`),
          );
        yield* poll(last);
        required(last(), "last document").click();
        yield* poll(() =>
          panel
            .querySelector<HTMLImageElement>("[data-signer-page] img")
            ?.alt.startsWith(`${count - 1}.pdf`),
        );
        expect(Ref.getUnsafe(owned).previews.size).toBeLessThan(count - 1);
        press(panel, "Remover documento");
        yield* poll(() => ready(panel));
        const held = yield* Ref.get(owned);
        expect(held.documents.size).toBe(count - 1);
        expect(held.previews.size).toBe(count - 1);
        required(button("Assinar"), "sign button").click();
        yield* poll(
          () => panel.querySelectorAll('[data-signer-result="signed"]').length === count - 1,
        );
        yield* unmount;
      }),
    ),
  210000,
);

it(
  "asks for the certificate after an idle crash and keeps the earlier download until it is replaced",
  () =>
    scenario(({ pfx, clean }) =>
      Effect.gen(function* () {
        const { client, lifecycle, crash } = yield* crashingClient;
        const { panel, owned, button, unmount } = yield* loadSigner(
          client,
          pfx,
          [pdf(clean, "a.pdf")],
          "lote",
          lifecycle,
        );
        const row = (state: string) => panel.querySelector(`[data-signer-result="${state}"]`);
        const status = (text: string) =>
          panel.querySelector("#signer-status")?.textContent?.includes(text);
        const sign = () => required(button("Assinar lote"), "sign button").click();
        sign();
        yield* poll(() => row("signed")?.querySelector("a[download]"));
        yield* poll(() => button("Assinar lote")?.disabled === false);
        const first = required(row("signed")?.querySelector("a"), "first download").href;
        crash();
        yield* poll(() => status("O assinador foi reiniciado"));
        yield* poll(() => Ref.getUnsafe(owned).attempts.size === 0);
        sign();
        yield* poll(() => status("Carregue o certificado antes de assinar"));
        expect(required(row("signed")?.querySelector("a"), "kept download").href).toBe(first);
        expect(yield* urlAlive(first)).toBe(true);
        yield* submitPassword(panel);
        sign();
        crash();
        yield* poll(() => row("failed"));
        const failed = required(row("failed"), "failed row");
        expect(failed.textContent).toContain("assinatura anterior");
        expect(yield* readDownload(failed)).toBe("%PDF-");
        expect(required(failed.querySelector("a"), "earlier download").href).toBe(first);
        yield* poll(() => button("Assinar lote")?.disabled === false);
        yield* poll(() => Ref.getUnsafe(owned).attempts.size === 0);
        yield* submitPassword(panel);
        sign();
        yield* poll(() => row("signed")?.querySelector("a[download]"));
        const replaced = required(row("signed"), "replaced row");
        expect(yield* readDownload(replaced)).toBe("%PDF-");
        expect(required(replaced.querySelector("a"), "new download").href).not.toBe(first);
        expect(yield* eventually(urlAlive(first).pipe(Effect.map((alive) => !alive)))).toBe(true);
        yield* unmount;
      }),
    ),
  210000,
);

it(
  "offers no signing retry after the certificate was reopened and still exports again",
  () =>
    scenario(({ client, pfx, clean }) =>
      Effect.gen(function* () {
        const { unmount } = yield* inSigner(client, pfx, (_, session) =>
          Effect.gen(function* () {
            const opened = tagOf(
              yield* openAll([pdf(clean, "a.pdf"), pdf(clean, "b.pdf")], "p"),
              "LoadedDocuments",
            );
            const engine = yield* SignerEngine;
            const [first, ...rest] = items(opened.documents).map((item) => ({
              itemId: item.id,
              revision: item.revision,
              anchors: { signature: { page: item.placement.page, rect: item.placement.rect } },
            }));
            yield* engine.beginAttempt(1, session);
            const prepared = yield* engine.prepareBatch(1, {
              documents: [required(first, "first item"), ...rest],
              session,
              template: {
                field: { kind: "anchor", name: "Retry", anchor: "signature" },
                appearance: { kind: "none" },
                policy: "cades",
              },
            });
            const [ready, ...others] = prepared.items.map((item) => ({
              itemId: item.itemId,
              preparationId: required(item.preparation, "preparation").preparationId,
            }));
            const next = yield* openSigner(pfx);
            yield* client.confirmBatch(prepared.batchId, [required(ready, "ready"), ...others]);
            const finished = yield* finish(1, prepared.batchId);
            expect(finished.outcomes.every((outcome) => outcome.retryable)).toBe(true);
            const [a, b] = opened.documents.map((document) => document.id);
            const row = { file: null, error: "x" };
            const story = Story.start(Signer, { preset: "lote", files: [] }).given((model) => ({
              ...model,
              session: next,
              documents: opened.documents,
              phase: "finished",
              attempt: { id: 1, fingerprint: null, session: null, batchId: prepared.batchId },
              results: [
                {
                  ...row,
                  id: required(a, "a"),
                  name: "a.pdf",
                  state: "exportFailed",
                  retryable: false,
                },
                { ...row, id: required(b, "b"), name: "b.pdf", state: "failed", retryable: true },
              ],
            }));
            story
              .send(SignerMessage.RequestedRetry())
              .next(WatchBatch, finished)
              .end(WatchBatch)
              .keepPending(TrackSigner);
            expect(story.model.phase).toBe("finished");
            expect(story.model.results.some((result) => result.retryable)).toBe(false);
            story.send(SignerMessage.RequestedRetry());
            expect(story.model.phase).toBe("finished");
          }),
        );
        yield* unmount;
      }),
    ),
  210000,
);

it(
  "drops the previews of the previous certificate when the new password is wrong",
  () =>
    scenario(({ client, pfx, clean }) =>
      Effect.gen(function* () {
        const { panel, owned, images, unmount } = yield* loadSigner(
          client,
          pfx,
          [pdf(clean, "a.pdf")],
          "rapida",
        );
        showPlacement(panel);
        yield* poll(() => ready(panel));
        yield* poll(() => panel.querySelector("[data-signer-page] img"));
        const previews = [...(yield* Ref.get(owned)).previews.keys()];
        expect(previews).toHaveLength(1);
        const shown = required(
          panel.querySelector<HTMLImageElement>("[data-signer-page] img"),
          "preview image",
        );
        const { alt, src } = shown;
        required(panel.querySelector<HTMLInputElement>("#signer-password"), "password").value =
          "errada";
        required(
          panel.querySelector<HTMLFormElement>('form[aria-label="Certificado"]'),
          "form",
        ).requestSubmit();
        yield* poll(() =>
          panel
            .querySelector("#signer-status")
            ?.textContent?.includes(localErrorMessages["pt-BR"].wrongPassword),
        );
        expect(ready(panel)).toBe(false);
        yield* poll(() => Ref.getUnsafe(owned).previews.size === 0);
        for (const preview of previews)
          expect(yield* eventually(released(client, preview))).toBe(true);
        expect(images.get(alt)).toContain(src);
        expect(yield* eventually(urlAlive(src).pipe(Effect.map((alive) => !alive)))).toBe(true);
        yield* submitPassword(panel);
        yield* poll(() => ready(panel));
        yield* unmount;
      }),
    ),
  210000,
);

it.each([
  { name: "its document was removed", message: SignerMessage.RemovedDocument() },
  {
    name: "the certificate was replaced",
    message: SignerMessage.ChoseCertificate({ files: [new File([], "b.p12")] }),
  },
  {
    name: "the certificate is opened again",
    message: SignerMessage.SubmittedCertificate({ password: Redacted.make("changeit") }),
  },
])(
  "releases a preview that arrives after $name",
  ({ message }) =>
    scenario(({ client, pfx, clean }) =>
      Effect.gen(function* () {
        const { unmount } = yield* inSigner(client, pfx, (owned, session) =>
          Effect.gen(function* () {
            const opened = tagOf(yield* openAll([pdf(clean, "a.pdf")], "p"), "LoadedDocuments");
            const story = Story.start(Signer, { preset: "rapida", files: [] })
              .given((model) => ({
                ...model,
                certificateName: "a.p12",
                certificateLoading: true,
                pagesGroup: "p",
                documents: opened.documents,
              }))
              .send(
                SignerMessage.LoadedCertificate({ session, fingerprint: "a", signerName: "A" }),
              );
            expect(story.model.previewing).toBe(true);
            const { generation } = story.model;
            const group = `preview-${generation}`;
            story.expectHas(PreparePreview);
            const prepare = yield* PreparePreview;
            const prepared = tagOf(
              yield* prepare({
                generation,
                group,
                session,
                accent: story.model.accent,
                documents: items(opened.documents),
              }),
              "PreparedPreview",
            );
            const [preview] = prepared.previews;
            const { previewHandle, image } = required(preview, "preview");
            story.keepPending(PreparePreview).send(message);
            expect(story.current.interrupted.map(({ name }) => name)).toContain(
              "signer/PreparePreview",
            );
            for (const command of story.current.pending) story.keepPending(command.command);
            story.send(prepared);
            expect(story.model.documents.every((document) => document.preview === null)).toBe(true);
            const revokeUrls = { groups: [group], urls: [] };
            const releaseDocuments = { documents: [], previews: [previewHandle] };
            story
              .expectHas(RevokeUrls.make(revokeUrls))
              .expectHas(ReleaseDocuments.make(releaseDocuments));
            const revoke = yield* RevokeUrls;
            const release = yield* ReleaseDocuments;
            expect(yield* urlAlive(image)).toBe(true);
            yield* revoke(revokeUrls);
            yield* release(releaseDocuments);
            expect(yield* urlAlive(image)).toBe(false);
            expect(yield* released(client, previewHandle)).toBe(true);
            expect((yield* Ref.get(owned)).previews.size).toBe(0);
          }),
        );
        yield* unmount;
      }),
    ),
  210000,
);

it.each([
  {
    name: "automatic placement",
    move: (panel: HTMLElement) => press(panel, "Posicionar automaticamente"),
  },
  {
    name: "a placement key",
    move: (panel: HTMLElement) =>
      required(panel.querySelector("[data-signer-page]"), "page").dispatchEvent(
        new KeyboardEvent("keydown", { key: "ArrowLeft", bubbles: true, cancelable: true }),
      ),
  },
  {
    name: "removing the last document",
    move: (panel: HTMLElement) => press(panel, "Remover documento"),
  },
])(
  "revokes the signed downloads that $name clears and withdraws the completed status",
  ({ move }) =>
    scenario(({ client, pfx, clean }) =>
      Effect.gen(function* () {
        const { panel, button, unmount } = yield* loadSigner(
          client,
          pfx,
          [pdf(clean, "a.pdf")],
          "rapida",
        );
        showPlacement(panel);
        yield* poll(() => ready(panel));
        required(button("Assinar"), "sign button").click();
        const link = () =>
          panel.querySelector<HTMLAnchorElement>('[data-signer-result="signed"] a[download]');
        yield* poll(link);
        yield* poll(() => button("Assinar")?.disabled === false);
        const { href } = required(link(), "signed download");
        expect(yield* urlAlive(href)).toBe(true);
        const status = () => panel.querySelector("#signer-status")?.textContent ?? "";
        expect(status()).toContain("Assinatura concluída");
        move(panel);
        yield* poll(() => panel.querySelector("[data-signer-result]") === null);
        yield* poll(() => !status().includes("Baixe os PDFs assinados"));
        expect(yield* eventually(urlAlive(href).pipe(Effect.map((alive) => !alive)))).toBe(true);
        yield* unmount;
      }),
    ),
  210000,
);

it(
  "unlocks the signer and releases the attempt when a retry fails while cancelling",
  () =>
    scenario(({ client, pfx, clean }) =>
      Effect.gen(function* () {
        const { session, unmount } = yield* inSigner(client, pfx, (owned, session) =>
          Effect.gen(function* () {
            const opened = tagOf(yield* openAll([pdf(clean, "a.pdf")], "p"), "LoadedDocuments");
            const { batchId } = adoptedOf(yield* prepareAll(1, session, opened.documents));
            yield* finish(1, batchId);
            const id = required(opened.documents[0], "document").id;
            const story = Story.start(Signer, { preset: "lote", files: [] }).given((model) => ({
              ...model,
              documents: opened.documents,
              phase: "finished",
              attempt: { id: 1, fingerprint: null, session, batchId },
              results: [
                {
                  id,
                  name: "a.pdf",
                  state: "failed",
                  file: null,
                  error: "x",
                  retryable: true,
                },
              ],
            }));
            story
              .send(SignerMessage.RequestedRetry())
              .keepPending(RetryBatch)
              .send(SignerMessage.RequestedCancel())
              .keepPending(CancelBatch);
            expect(story.model.phase).toBe("cancelling");
            yield* client.releaseBatch(batchId);
            const retry = yield* RetryBatch;
            const failed = tagOf(
              yield* retry({ attempt: 1, batchId, itemIds: [id] }),
              "FailedBatch",
            );
            story.resolve(RetryBatch, failed).keepPending(TrackSigner);
            expect(story.model.phase).toBe("editing");
            expect(story.model.attempt).toEqual({
              id: 1,
              fingerprint: null,
              session: null,
              batchId: null,
            });
            expect(story.model.results.map(({ state, error }) => [state, error])).toEqual([
              ["cancelled", failed.reason],
            ]);
            story.expectHas(ReleaseAttempt.make({ attempt: 1, session }));
            const release = yield* ReleaseAttempt;
            yield* release({ attempt: 1, session });
            expect((yield* Ref.get(owned)).attempts.size).toBe(0);
          }),
        );
        expect(yield* sessionClosed(client, session)).toBe(true);
        yield* unmount;
      }),
    ),
  210000,
);

const requestedDownloads = Effect.acquireRelease(
  Effect.sync(() => {
    const names: Array<string> = [];
    const listener = (event: NavigateEvent) => {
      if (event.downloadRequest === null) return;
      event.preventDefault();
      names.push(event.downloadRequest);
    };
    window.navigation.addEventListener("navigate", listener);
    return { names, listener };
  }),
  ({ listener }) => Effect.sync(() => window.navigation.removeEventListener("navigate", listener)),
).pipe(Effect.map(({ names }) => names));

const chooseCertificateFile = (panel: HTMLElement, bytes: Uint8Array, name: string) => {
  choose(panel.querySelector<HTMLInputElement>("#signer-certificate"), [
    new File([new Uint8Array(bytes)], name),
  ]);
  return submitPassword(panel);
};

it(
  "downloads in bulk only the files of the current certificate and attempt",
  () =>
    scenario(({ client, pfx, clean }) =>
      Effect.gen(function* () {
        const count = 32;
        const downloads = yield* requestedDownloads;
        const ecnpj = yield* Effect.promise(() => load(ecnpjUrl));
        const { panel, button, unmount } = yield* loadSigner(
          client,
          pfx,
          Array.from({ length: count }, (_, index) => pdf(clean, `${index}.pdf`)),
        );
        const links = (prefix: string) =>
          Array.from(panel.querySelectorAll<HTMLAnchorElement>("a[download]")).filter((link) =>
            link.download.startsWith(prefix),
          );
        required(button("Assinar lote"), "sign button").click();
        yield* poll(() => links("assinado-").length === count);
        yield* poll(() => button("Assinar lote")?.disabled === false);
        yield* chooseCertificateFile(panel, ecnpj, "ecnpj.p12");
        yield* Effect.callback<void>((resume) => {
          const observer = new MutationObserver(() => {
            if (links("assinado-").length < 2) return;
            observer.disconnect();
            required(button("Cancelar"), "cancel button").click();
            resume(Effect.void);
          });
          observer.observe(panel, { subtree: true, childList: true, attributes: true });
          required(button("Assinar lote"), "sign button").click();
          return Effect.sync(() => observer.disconnect());
        });
        yield* poll(() => button("Assinar lote")?.disabled === false);
        const current = links("assinado-").map((link) => link.download);
        const previous = links("assinatura-anterior-");
        expect(current.length).toBeGreaterThanOrEqual(2);
        expect(previous.length).toBeGreaterThan(0);
        expect(current.length + previous.length).toBe(count);
        for (const link of previous) {
          expect(link.textContent).toContain("(assinatura anterior)");
          expect(yield* urlAlive(link.href)).toBe(true);
        }
        expect(downloads).toEqual([]);
        required(button("Baixar todos"), "bulk download").click();
        yield* poll(() => downloads.length >= current.length);
        expect(downloads.toSorted()).toEqual(current.toSorted());
        yield* unmount;
      }),
    ),
  210000,
);

it(
  "marks results as previous when another certificate is loaded and not when the same is reopened",
  () =>
    scenario(({ client, pfx, clean }) =>
      Effect.gen(function* () {
        const ecnpj = yield* Effect.promise(() => load(ecnpjUrl));
        const { panel, button, unmount } = yield* loadSigner(client, pfx, [
          pdf(clean, "a.pdf"),
          pdf(clean, "b.pdf"),
        ]);
        const rows = () =>
          Array.from(panel.querySelectorAll("[data-signer-result]")).map((row) => {
            const link = row.querySelector<HTMLAnchorElement>("a[download]");
            return {
              text: row.textContent,
              name: link?.download ?? "",
              url: link?.href ?? "",
            };
          });
        required(button("Assinar lote"), "sign button").click();
        yield* poll(() => rows().length === 2 && rows().every(({ url }) => url !== ""));
        yield* poll(() => button("Assinar lote")?.disabled === false);
        const signed = rows();
        expect(signed.map(({ name }) => name)).toEqual(["assinado-a.pdf", "assinado-b.pdf"]);
        expect(signed.some(({ text }) => text?.includes("anterior"))).toBe(false);
        yield* submitPassword(panel);
        expect(rows()).toEqual(signed);
        yield* chooseCertificateFile(panel, pfx, "copia.p12");
        expect(rows()).toEqual(signed);
        expect(button("Baixar todos")).toBeDefined();
        yield* chooseCertificateFile(panel, ecnpj, "ecnpj.p12");
        const previous = rows();
        expect(previous.map(({ name }) => name)).toEqual([
          "assinatura-anterior-a.pdf",
          "assinatura-anterior-b.pdf",
        ]);
        expect(previous.map(({ url }) => url)).toEqual(signed.map(({ url }) => url));
        for (const { text, url } of previous) {
          expect(text).toContain("Assinado (assinatura anterior)");
          expect(yield* urlAlive(url)).toBe(true);
        }
        expect(button("Baixar todos")).toBeUndefined();
        expect(panel.querySelector('[role="progressbar"]')).toBeNull();
        yield* unmount;
      }),
    ),
  210000,
);

it(
  "drops the reopened session when the worker crashes during an export retry",
  () =>
    scenario(({ pfx, clean }) =>
      Effect.gen(function* () {
        const { client, lifecycle, crash } = yield* crashingClient;
        const { unmount } = yield* inSigner(client, pfx, (owned, session) =>
          Effect.gen(function* () {
            const opened = tagOf(yield* openAll([pdf(clean, "a.pdf")], "p"), "LoadedDocuments");
            const { batchId } = adoptedOf(yield* prepareAll(1, session, opened.documents));
            yield* finish(1, batchId);
            const reopened = yield* openSigner(pfx);
            const story = Story.start(Signer, { preset: "lote", files: [] }).given((model) => ({
              ...model,
              session: reopened,
              documents: opened.documents,
              phase: "finished",
              attempt: { id: 1, fingerprint: null, session: null, batchId },
              results: opened.documents.map(({ id, name }) => ({
                id,
                name,
                state: "exportFailed",
                file: null,
                error: "x",
                retryable: false,
              })),
            }));
            story.send(SignerMessage.RequestedRetry()).keepPending(WatchBatch);
            expect(story.model.phase).toBe("signing");
            const crashes = yield* Effect.service(Lifecycle).pipe(
              Effect.flatMap(({ subscribe }) => subscribe),
              // [allow-provide: the test listens to the crashing client's own events]
              Effect.provide(lifecycle),
            );
            crash();
            yield* crashes.pipe(
              Stream.filter(({ worker, type }) => worker === "signer" && type === "worker.crashed"),
              Stream.runHead,
            );
            story.subscription("signer-crashes", SignerMessage.LostSigner());
            expect(story.model.phase).toBe("signing");
            expect(story.model.session).toBeNull();
            story.expectHas(ReleaseSession.make({ session: reopened })).keepPending(ReleaseSession);
            const release = yield* ReleaseSession;
            yield* release({ session: reopened });
            expect((yield* Ref.get(owned)).session).toBeNull();
            const watch = yield* WatchBatch;
            const watched = yield* Stream.runCollect(watch({ attempt: 1, batchId, exported: [] }));
            const failed = tagOf(required(watched.at(-1), "watcher failure"), "FailedBatch");
            story
              .next(WatchBatch, failed)
              .end(WatchBatch)
              .keepPending(TrackSigner)
              .expectHas(ReleaseAttempt.make({ attempt: 1, session: null }))
              .keepPending(ReleaseAttempt);
            expect(story.model.phase).toBe("editing");
            expect(story.model.results.map(({ state }) => state)).toEqual(["failed"]);
            story.send(SignerMessage.RequestedSign()).keepPending(TrackSigner);
            expect(story.model.phase).toBe("editing");
            expect(story.model.status?.text).toContain("Carregue o certificado antes de assinar");
          }),
        );
        yield* unmount;
      }),
    ),
  210000,
);

it(
  "treats results as previous while another certificate is staged and fails to open",
  () =>
    scenario(({ client, pfx, clean }) =>
      Effect.gen(function* () {
        const ecnpj = yield* Effect.promise(() => load(ecnpjUrl));
        const { panel, button, unmount } = yield* loadSigner(client, pfx, [
          pdf(clean, "a.pdf"),
          pdf(clean, "b.pdf"),
        ]);
        const names = () =>
          Array.from(panel.querySelectorAll<HTMLAnchorElement>("a[download]")).map(
            (link) => link.download,
          );
        required(button("Assinar lote"), "sign button").click();
        yield* poll(() => names().length === 2);
        yield* poll(() => button("Assinar lote")?.disabled === false);
        const signed = names();
        expect(signed).toEqual(["assinado-a.pdf", "assinado-b.pdf"]);
        choose(panel.querySelector<HTMLInputElement>("#signer-certificate"), [
          new File([new Uint8Array(ecnpj)], "ecnpj.p12"),
        ]);
        yield* poll(() => names().every((name) => name.startsWith("assinatura-anterior-")));
        required(panel.querySelector<HTMLInputElement>("#signer-password"), "password").value =
          "errada";
        required(
          panel.querySelector<HTMLFormElement>('form[aria-label="Certificado"]'),
          "form",
        ).requestSubmit();
        yield* poll(() =>
          panel
            .querySelector("#signer-status")
            ?.textContent?.includes(localErrorMessages["pt-BR"].wrongPassword),
        );
        expect(names()).toEqual(["assinatura-anterior-a.pdf", "assinatura-anterior-b.pdf"]);
        for (const row of panel.querySelectorAll("[data-signer-result]"))
          expect(row.textContent).toContain("Assinado (assinatura anterior)");
        expect(button("Baixar todos")).toBeUndefined();
        expect(panel.querySelector('[role="progressbar"]')).toBeNull();
        yield* chooseCertificateFile(panel, pfx, "copia.p12");
        expect(names()).toEqual(signed);
        expect(button("Baixar todos")).toBeDefined();
        yield* unmount;
      }),
    ),
  210000,
);

it(
  "keeps the batch of a failed export until a different certificate is confirmed",
  () =>
    scenario(({ client, pfx, clean }) =>
      Effect.gen(function* () {
        const { unmount } = yield* inSigner(client, pfx, (owned, session) =>
          Effect.gen(function* () {
            const opened = tagOf(yield* openAll([pdf(clean, "a.pdf")], "p"), "LoadedDocuments");
            const { batchId } = adoptedOf(yield* prepareAll(1, session, opened.documents));
            yield* finish(1, batchId);
            const failedExport = (held: {
              readonly model: A1SessionBinding | null;
              readonly attempt: A1SessionBinding | null;
            }) =>
              Story.start(Signer, { preset: "lote", files: [] }).given((model) => ({
                ...model,
                session: held.model,
                certificateName: "a.p12",
                fingerprint: "a",
                documents: opened.documents,
                phase: "finished",
                attempt: { id: 1, fingerprint: "a", session: held.attempt, batchId },
                results: opened.documents.map(({ id, name }) => ({
                  id,
                  name,
                  state: "exportFailed",
                  file: null,
                  error: "x",
                  retryable: false,
                })),
              }));
            const stage = (story: ReturnType<typeof failedExport>, name: string) =>
              story
                .send(SignerMessage.ChoseCertificate({ files: [new File([], name)] }))
                .keepPending(StageCertificate);
            const submit = (story: ReturnType<typeof failedExport>) =>
              story.send(
                SignerMessage.SubmittedCertificate({ password: Redacted.make("changeit") }),
              );
            const states = (story: ReturnType<typeof failedExport>) =>
              story.model.results.map(({ state }) => state);
            const releaseSession = yield* ReleaseSession;
            const story = failedExport({ model: null, attempt: session });
            stage(story, "copia.p12")
              .expectHas(ReleaseSession.make({ session }))
              .keepPending(ReleaseSession);
            yield* releaseSession({ session });
            expect(yield* sessionClosed(client, session)).toBe(true);
            expect((yield* Ref.get(owned)).attempts.get(1)).toEqual({ session: null, batchId });
            submit(story).resolve(
              OpenCertificate,
              SignerMessage.FailedCertificate({ reason: "Senha do certificado incorreta." }),
            );
            expect(states(story)).toEqual(["exportFailed"]);
            expect(story.model.attempt).toEqual({
              id: 1,
              fingerprint: "a",
              session: null,
              batchId,
            });
            story.send(SignerMessage.RequestedRetry());
            expect(story.model.phase).toBe("finished");
            story.send(SignerMessage.RequestedSign()).keepPending(TrackSigner);
            expect(story.model.phase).toBe("finished");
            expect(story.model.status?.text).toContain("Carregue o certificado antes de assinar");
            expect(yield* batchGone(client, batchId)).toBe(false);
            const copy = yield* openSigner(pfx);
            submit(story).resolve(
              OpenCertificate,
              SignerMessage.LoadedCertificate({
                session: copy,
                fingerprint: "a",
                signerName: "A",
              }),
            );
            expect(states(story)).toEqual(["exportFailed"]);
            story.send(SignerMessage.RequestedRetry());
            expect(story.model.phase).toBe("signing");
            const exported = yield* finish(1, batchId);
            story.next(WatchBatch, exported).end(WatchBatch).keepPending(TrackSigner);
            expect(states(story)).toEqual(["signed"]);
            expect(story.model.results[0]?.file?.url).toMatch(/^blob:/u);
            expect(story.model.session).toEqual(copy);
            const switched = failedExport({ model: copy, attempt: null });
            stage(switched, "b.p12").keepPending(ReleaseSession);
            yield* releaseSession({ session: copy });
            const other = yield* openSigner(pfx);
            submit(switched).resolve(
              OpenCertificate,
              SignerMessage.LoadedCertificate({
                session: other,
                fingerprint: "b",
                signerName: "B",
              }),
            );
            expect(states(switched)).toEqual(["failed"]);
            switched
              .expectHas(ReleaseAttempt.make({ attempt: 1, session: null }))
              .keepPending(ReleaseAttempt);
            const releaseAttempt = yield* ReleaseAttempt;
            yield* releaseAttempt({ attempt: 1, session: null });
            expect(yield* batchGone(client, batchId)).toBe(true);
            expect((yield* Ref.get(owned)).attempts.size).toBe(0);
            expect(yield* sessionClosed(client, other)).toBe(false);
          }),
        );
        yield* unmount;
      }),
    ),
  210000,
);
