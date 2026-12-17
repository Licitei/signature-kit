import {
  Lifecycle,
  LocalClient,
  lifecycleLayer,
  localClientLayer,
} from "@signature-kit/browser/client";
import { paintPage } from "@signature-kit/browser/viewer";
import { LocalError } from "@signature-kit/engine/rpc";
import type { PageView } from "./state.js";
import type {
  A1OpenInput,
  A1SessionBinding,
  A1SessionInfo,
  BatchPrepareInput,
  BatchSnapshot,
  Handle,
  PdfPreparation,
  PreparationId,
  RevisionRef,
  WorkerPrepareOptions,
} from "@signature-kit/engine/rpc";
import { Context, Effect, Exit, Layer, Option, Ref, Semaphore, Stream } from "effect";
import type { Scope } from "effect";

export const signerClientLayer = localClientLayer({
  createSignerWorker: () =>
    new Worker(new URL("../signing-worker.ts", import.meta.url), { type: "module" }),
  createToolsWorker: () =>
    new Worker(new URL("../compose-worker.ts", import.meta.url), { type: "module" }),
  // [allow-provide: the signer publishes its worker events to its own component]
}).pipe(Layer.provideMerge(lifecycleLayer));

export const signerCrashes = Stream.unwrap(
  Effect.map(Lifecycle, ({ changes }) =>
    changes.pipe(
      Stream.filter(({ worker, type }) => worker === "signer" && type === "worker.crashed"),
    ),
  ),
);

const renderScale = 1.5;

type ObjectUrl = { readonly url: string; readonly blob: Blob };

export type OwnedAttempt = {
  readonly session: A1SessionBinding | null;
  readonly batchId: string | null;
};

export type Owned = {
  readonly documents: ReadonlySet<Handle>;
  readonly previews: ReadonlyMap<Handle, PreparationId>;
  readonly preparations: ReadonlyMap<PreparationId, number>;
  readonly session: A1SessionBinding | null;
  readonly attempts: ReadonlyMap<number, OwnedAttempt>;
};

const counted = <K>(counts: ReadonlyMap<K, number>, key: K, delta: number) => {
  const next = new Map(counts);
  const count = (counts.get(key) ?? 0) + delta;
  if (count > 0) next.set(key, count);
  else next.delete(key);
  return next;
};

export class SignerOwnership extends Context.Service<SignerOwnership, Ref.Ref<Owned>>()(
  "docs/SignerOwnership",
) {
  static readonly layer = Layer.effect(
    SignerOwnership,
    Ref.make<Owned>({
      documents: new Set(),
      previews: new Map(),
      preparations: new Map(),
      session: null,
      attempts: new Map(),
    }),
  );
}

const without = (attempt: OwnedAttempt, session: A1SessionBinding): OwnedAttempt =>
  attempt.session?.sessionId === session.sessionId ? { ...attempt, session: null } : attempt;

const transfer = <A, E, R>(
  acquire: Effect.Effect<A, E, R>,
  register: (value: A) => Effect.Effect<void>,
  release: (value: A) => Effect.Effect<void>,
): Effect.Effect<A, E, R | Scope.Scope> =>
  Effect.uninterruptibleMask((restore) =>
    restore(acquire).pipe(
      Effect.tap(register),
      Effect.tap((value) =>
        Effect.addFinalizer((exit) => (Exit.isSuccess(exit) ? Effect.void : release(value))),
      ),
    ),
  );

export class SignerEngine extends Context.Service<
  SignerEngine,
  {
    readonly use: <A, E>(
      effect: Effect.Effect<A, E, LocalClient>,
    ) => Effect.Effect<A, E | LocalError>;
    readonly pageImage: (
      group: string,
      handle: Handle,
      pageIndex: number,
    ) => Effect.Effect<PageView, LocalError>;
    readonly stageCertificate: (file: File) => Effect.Effect<void>;
    readonly certificate: Effect.Effect<Option.Option<File>>;
    readonly stageLogo: (logo: Option.Option<Uint8Array>) => Effect.Effect<void>;
    readonly logo: Effect.Effect<Option.Option<Uint8Array>>;
    readonly objectUrl: (group: string, blob: Blob) => Effect.Effect<string>;
    readonly file: (url: string, name: string) => Effect.Effect<Option.Option<File>>;
    readonly revoke: (group: string) => Effect.Effect<void>;
    readonly release: (urls: ReadonlyArray<string>) => Effect.Effect<void>;
    readonly openDocument: (file: File) => Effect.Effect<RevisionRef, LocalError, Scope.Scope>;
    readonly releaseDocuments: (handles: ReadonlyArray<Handle>) => Effect.Effect<void>;
    readonly preparePdf: (
      revision: RevisionRef,
      options: WorkerPrepareOptions,
    ) => Effect.Effect<PdfPreparation, LocalError, Scope.Scope>;
    readonly releasePreviews: (previews: ReadonlyArray<Handle>) => Effect.Effect<void>;
    readonly openSession: (
      input: A1OpenInput,
    ) => Effect.Effect<A1SessionInfo, LocalError, Scope.Scope>;
    readonly closeSession: (session: A1SessionBinding) => Effect.Effect<void>;
    readonly beginAttempt: (
      attempt: number,
      session: A1SessionBinding,
    ) => Effect.Effect<void, never, Scope.Scope>;
    readonly prepareBatch: (
      attempt: number,
      input: BatchPrepareInput,
    ) => Effect.Effect<BatchSnapshot, LocalError>;
    readonly releaseAttempt: (attempt: number) => Effect.Effect<void>;
  }
>()("docs/SignerEngine") {
  static readonly layer = Layer.effect(
    SignerEngine,
    Effect.gen(function* () {
      const client = yield* LocalClient;
      yield* client.instanceId;
      const certificate = yield* Ref.make(Option.none<File>());
      const logo = yield* Ref.make(Option.none<Uint8Array>());
      const urls = yield* Ref.make<ReadonlyMap<string, ReadonlyArray<ObjectUrl>>>(new Map());
      const revokeAll = (entries: ReadonlyArray<ObjectUrl>) =>
        Effect.sync(() => {
          for (const entry of entries) URL.revokeObjectURL(entry.url);
        });
      yield* Effect.addFinalizer(() =>
        Ref.get(urls).pipe(Effect.flatMap((groups) => revokeAll([...groups.values()].flat()))),
      );
      const owned = yield* SignerOwnership;
      const leases = yield* Semaphore.make(1);
      const releaseDocuments = (handles: ReadonlyArray<Handle>) =>
        Ref.modify(owned, (current): readonly [ReadonlyArray<Handle>, Owned] => {
          const documents = new Set(current.documents);
          const released = handles.filter((handle) => documents.delete(handle));
          return [released, { ...current, documents }];
        }).pipe(
          Effect.flatMap((released) =>
            Effect.forEach(
              released,
              (handle) => client.releaseDocument(handle).pipe(Effect.ignore),
              { discard: true },
            ),
          ),
          Effect.uninterruptible,
        );
      const releasePreview = (preview: Handle) =>
        Ref.modify(
          owned,
          (current): readonly [Option.Option<readonly [PreparationId, number]>, Owned] => {
            const preparationId = current.previews.get(preview);
            if (preparationId === undefined) return [Option.none(), current];
            const previews = new Map(current.previews);
            previews.delete(preview);
            const preparations = counted(current.preparations, preparationId, -1);
            return [
              Option.some([preparationId, preparations.get(preparationId) ?? 0]),
              { ...current, previews, preparations },
            ];
          },
        ).pipe(
          Effect.flatMap(
            Option.match({
              onNone: () => Effect.void,
              onSome: ([preparationId, left]) =>
                client
                  .releaseDocument(preview)
                  .pipe(
                    Effect.ignore,
                    Effect.andThen(
                      left > 0 ? Effect.void : client.releasePdf(preparationId).pipe(Effect.ignore),
                    ),
                  ),
            }),
          ),
        );
      const releasePreviews = (previews: ReadonlyArray<Handle>) =>
        leases
          .withPermit(Effect.forEach(previews, releasePreview, { discard: true }))
          .pipe(Effect.uninterruptible);
      const live = yield* Ref.make<A1SessionBinding | null>(null);
      const opening = yield* Semaphore.make(1);
      const closeLive = Ref.getAndSet(live, null).pipe(
        Effect.flatMap((session) =>
          session === null ? Effect.void : client.closeA1(session.generation).pipe(Effect.ignore),
        ),
      );
      const closeKey = (session: A1SessionBinding) =>
        opening.withPermit(
          Ref.get(live).pipe(
            Effect.flatMap((current) =>
              current?.sessionId === session.sessionId ? closeLive : Effect.void,
            ),
          ),
        );
      const closeSession = (session: A1SessionBinding) =>
        Ref.update(owned, (current) => ({
          ...current,
          session: current.session?.sessionId === session.sessionId ? null : current.session,
          attempts: new Map(
            [...current.attempts].map(([id, attempt]) => [id, without(attempt, session)]),
          ),
        })).pipe(Effect.andThen(closeKey(session)), Effect.uninterruptible);
      const openSession = (input: A1OpenInput) =>
        opening.withPermit(
          Effect.uninterruptibleMask((restore) =>
            Ref.update(owned, (current) => ({
              ...current,
              session: null,
              attempts: new Map(
                [...current.attempts].map(([id, attempt]) => [id, { ...attempt, session: null }]),
              ),
            })).pipe(
              Effect.andThen(closeLive),
              Effect.andThen(restore(client.openA1(input))),
              Effect.tap(({ sessionId, generation }) => {
                const session = { sessionId, generation };
                return Ref.set(live, session).pipe(
                  Effect.andThen(Ref.update(owned, (current) => ({ ...current, session }))),
                  Effect.andThen(
                    Effect.addFinalizer((exit) =>
                      Exit.isSuccess(exit) ? Effect.void : closeSession(session),
                    ),
                  ),
                );
              }),
            ),
          ),
        );
      const disposeAttempt = ({ session, batchId }: OwnedAttempt) =>
        (batchId === null
          ? Effect.void
          : client
              .cancelBatch(batchId)
              .pipe(
                Effect.ignore,
                Effect.andThen(client.batchEvents(batchId).pipe(Stream.runDrain, Effect.ignore)),
                Effect.andThen(client.releaseBatch(batchId).pipe(Effect.ignore)),
              )
        ).pipe(Effect.andThen(session === null ? Effect.void : closeKey(session)));
      const releaseAttempts = (released: (attempt: number) => boolean) =>
        Ref.modify(owned, (current): readonly [ReadonlyArray<OwnedAttempt>, Owned] => [
          [...current.attempts].flatMap(([id, attempt]) => (released(id) ? [attempt] : [])),
          {
            ...current,
            attempts: new Map([...current.attempts].filter(([id]) => !released(id))),
          },
        ]).pipe(
          Effect.flatMap((attempts) => Effect.forEach(attempts, disposeAttempt, { discard: true })),
          Effect.uninterruptible,
        );
      const releaseAttempt = (attempt: number) => releaseAttempts((id) => id <= attempt);
      const beginAttempt = (attempt: number, session: A1SessionBinding) =>
        Effect.acquireRelease(
          Ref.update(owned, (current) => ({
            ...current,
            session: current.session?.sessionId === session.sessionId ? null : current.session,
            attempts: new Map(
              [...current.attempts].map(([id, other]) => [id, without(other, session)] as const),
            ).set(attempt, { session, batchId: null }),
          })),
          (_, exit) => (Exit.isSuccess(exit) ? Effect.void : releaseAttempt(attempt)),
        ).pipe(Effect.andThen(releaseAttempts((id) => id < attempt)));
      yield* Effect.addFinalizer(() =>
        releaseAttempts(() => true).pipe(
          Effect.andThen(Ref.get(owned)),
          Effect.flatMap((current) =>
            (current.session === null ? Effect.void : closeSession(current.session)).pipe(
              Effect.andThen(releasePreviews([...current.previews.keys()])),
              Effect.andThen(releaseDocuments([...current.documents])),
            ),
          ),
        ),
      );
      const use = <A, E>(effect: Effect.Effect<A, E, LocalClient>) =>
        // [allow-provide: signer engine hands its client to signer commands]
        Effect.provideService(effect, LocalClient, client);
      const objectUrl = (group: string, blob: Blob) =>
        Effect.sync(() => URL.createObjectURL(blob)).pipe(
          Effect.tap((url) =>
            Ref.update(urls, (groups) =>
              new Map(groups).set(group, [...(groups.get(group) ?? []), { url, blob }]),
            ),
          ),
        );
      return SignerEngine.of({
        use,
        pageImage: (group, handle, pageIndex) =>
          use(
            Effect.gen(function* () {
              const canvas = new OffscreenCanvas(1, 1);
              const viewport = yield* paintPage(canvas, { handle, pageIndex, scale: renderScale });
              const blob = yield* Effect.tryPromise({
                try: () => canvas.convertToBlob({ type: "image/png" }),
                catch: () => new LocalError({ code: "canvasUnavailable" }),
              });
              const { truncated, substitutedImages, unsupportedFeatures } = viewport.diagnostics;
              return {
                image: yield* objectUrl(group, blob),
                viewport,
                incomplete: truncated || substitutedImages > 0 || unsupportedFeatures.length > 0,
              };
            }),
          ),
        stageCertificate: (file) => Ref.set(certificate, Option.some(file)),
        certificate: Ref.get(certificate),
        stageLogo: (bytes) => Ref.set(logo, bytes),
        logo: Ref.get(logo),
        objectUrl,
        file: (url, name) =>
          Ref.get(urls).pipe(
            Effect.map((groups) =>
              Option.fromNullishOr(
                [...groups.values()].flat().find((entry) => entry.url === url),
              ).pipe(
                Option.map((entry) => new File([entry.blob], name, { type: entry.blob.type })),
              ),
            ),
          ),
        revoke: (group) =>
          Ref.modify(urls, (groups) => {
            const next = new Map(groups);
            next.delete(group);
            return [groups.get(group) ?? [], next];
          }).pipe(Effect.flatMap(revokeAll)),
        openDocument: (file) =>
          transfer(
            client.openDocument(file),
            (revision) =>
              Ref.update(owned, (current) => ({
                ...current,
                documents: new Set(current.documents).add(revision.handle),
              })),
            (revision) => releaseDocuments([revision.handle]),
          ),
        releaseDocuments,
        preparePdf: (revision, options) =>
          leases.withPermit(
            transfer(
              client.preparePdf(revision, options),
              ({ preparationId, previewRevision }) =>
                Ref.update(owned, (current) => ({
                  ...current,
                  previews: new Map(current.previews).set(previewRevision.handle, preparationId),
                  preparations: counted(current.preparations, preparationId, 1),
                })),
              ({ previewRevision }) => releasePreviews([previewRevision.handle]),
            ),
          ),
        releasePreviews,
        openSession,
        closeSession,
        beginAttempt,
        prepareBatch: (attempt, input) =>
          Effect.uninterruptibleMask((restore) =>
            restore(client.prepareBatch(input)).pipe(
              Effect.tap(({ batchId }) =>
                Ref.update(owned, (current) => ({
                  ...current,
                  attempts: new Map(current.attempts).set(attempt, {
                    session: current.attempts.get(attempt)?.session ?? null,
                    batchId,
                  }),
                })),
              ),
            ),
          ),
        releaseAttempt,
        release: (released) =>
          Ref.modify(urls, (groups) => {
            const next = new Map<string, ReadonlyArray<ObjectUrl>>();
            for (const [group, entries] of groups)
              next.set(
                group,
                entries.filter((entry) => !released.includes(entry.url)),
              );
            return [
              [...groups.values()].flat().filter((entry) => released.includes(entry.url)),
              next,
            ];
          }).pipe(Effect.flatMap(revokeAll)),
      });
    }),
  );
}
