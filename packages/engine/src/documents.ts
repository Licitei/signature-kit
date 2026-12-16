import { Array as Arr, Bytes, Context, Effect, HashMap, Layer, Ref, Scope } from "effect";
import { Digest, SecureRandom } from "effect/crypto";
import { copiedBytes, recordCopy } from "./bytes.js";
import { isArrayBufferBytes } from "./composition/config.js";
import { DocumentStore, successTimeToLive } from "./engine-internals.js";
import type { StoredRevision } from "./engine-internals.js";
import { makeRevisionHash } from "./revision-hash.js";
import { Handle, LocalError, isDedicatedBuffer } from "./rpc-signing.js";
import type {
  DocumentOpenOptions,
  DocumentsExportZipOptions,
  InstanceId,
  RevisionRef,
  ZipExportEntry,
} from "./rpc.js";
import { withRollback } from "./rpc-ownership.js";
import * as Traced from "./tracing.js";
import { SigningPdfCore } from "./wasm/pdf-signing-core.js";

export class Documents extends Context.Service<
  Documents,
  {
    readonly open: (
      bytes: Uint8Array,
      options?: DocumentOpenOptions,
      rollback?: Scope.Scope,
    ) => Effect.Effect<RevisionRef, LocalError>;
    readonly openBlob: (blob: Blob) => Effect.Effect<RevisionRef, LocalError>;
    readonly retain: (revision: RevisionRef) => Effect.Effect<RevisionRef, LocalError>;
    readonly read: (revision: RevisionRef) => Effect.Effect<Uint8Array<ArrayBuffer>, LocalError>;
    readonly validate: (revision: RevisionRef) => Effect.Effect<void, LocalError>;
    readonly digest: (revision: RevisionRef) => Effect.Effect<string, LocalError>;
    readonly export: (handle: Handle) => Effect.Effect<Uint8Array<ArrayBuffer>, LocalError>;
    readonly exportZip: (
      entries: ReadonlyArray<ZipExportEntry>,
      options?: DocumentsExportZipOptions,
    ) => Effect.Effect<Uint8Array<ArrayBuffer>, LocalError>;
    readonly release: (handle: Handle) => Effect.Effect<void, LocalError>;
    readonly onRelease: (
      invalidate: (handle: Handle) => Effect.Effect<void>,
    ) => Effect.Effect<void, never, Scope.Scope>;
  }
>()("@signature-kit/engine/Documents") {}

const materialize = (
  parts: ReadonlyArray<Uint8Array>,
): {
  readonly bytes: Uint8Array<ArrayBuffer>;
  readonly kind: "documentCopy" | "documentJoin";
} => {
  const [part] = parts;
  return parts.length === 1 && part !== undefined && isArrayBufferBytes(part)
    ? { bytes: copiedBytes(part), kind: "documentCopy" }
    : { bytes: Bytes.concat(parts), kind: "documentJoin" };
};

type ReleaseHook = { readonly invalidate: (handle: Handle) => Effect.Effect<void> };

export const documentsLayer = (instanceId: InstanceId) =>
  Layer.effectContext(
    Effect.gen(function* () {
      const prefix = `${instanceId}/`;
      const random = yield* SecureRandom.SecureRandom;
      const digest = yield* Digest.Digest;
      const core = yield* SigningPdfCore;
      const documents = yield* Ref.make<HashMap.HashMap<Handle, StoredRevision> | undefined>(
        HashMap.empty(),
      );
      const hooks = yield* Ref.make<ReadonlyArray<ReleaseHook>>([]);
      yield* Effect.addFinalizer(() => Ref.set(documents, undefined));

      const sourceFor = Effect.fnUntraced(function* (handle: Handle) {
        if (!handle.startsWith(prefix)) return yield* new LocalError({ code: "staleHandle" });
        const current = yield* Ref.get(documents);
        if (current === undefined) return yield* new LocalError({ code: "runtimeClosed" });
        const stored = HashMap.get(current, handle);
        if (stored._tag === "None") return yield* new LocalError({ code: "unknownHandle" });
        return stored.value;
      });

      const load = Effect.fnUntraced(function* (handle: Handle) {
        const source = yield* sourceFor(handle);
        return "blob" in source ? yield* source.materialize : source;
      });
      const storeBatch = Effect.fnUntraced(function* (
        revisions: readonly [StoredRevision, ...ReadonlyArray<StoredRevision>],
      ) {
        const entries = yield* Effect.forEach(revisions, (revision) =>
          random
            .uuidV4()
            .pipe(Effect.map((id) => ({ handle: Handle.make(`${prefix}${id}`), revision }))),
        );
        const stored = yield* Ref.modify(documents, (current) => {
          if (current === undefined) return [false, current];
          const next = HashMap.mutate(current, (map) => {
            for (const { handle, revision } of entries) {
              HashMap.set(map, handle, revision);
            }
          });
          return [true, next];
        });
        if (!stored) return yield* new LocalError({ code: "runtimeClosed" });
        return Arr.map(entries, ({ handle, revision }) => ({
          handle,
          byteLength: revision.byteLength,
        }));
      });

      const storeOne = Effect.fnUntraced(function* (revision: StoredRevision) {
        const [ref] = yield* storeBatch([revision]);
        return ref;
      });

      const readRevision = Effect.fnUntraced(function* (revision: RevisionRef) {
        const stored = yield* load(revision.handle);
        if (revision.byteLength !== stored.byteLength) {
          return yield* new LocalError({ code: "preparationStale" });
        }
        return stored;
      });

      const store = DocumentStore.of({
        storeRevision: Effect.fn(function* (source, appendix) {
          const parts = [...source.parts, new Uint8Array(appendix)];
          const byteLength = source.byteLength + appendix.byteLength;
          const hash = yield* makeRevisionHash(core, digest, parts, byteLength, source.hash);
          return yield* storeOne({ parts, byteLength, hash });
        }),
        storeDocuments: Effect.fn(function* (bytes) {
          const revisions = yield* Effect.forEach(
            bytes,
            Effect.fnUntraced(function* (pdf) {
              const parts = [pdf];
              const byteLength = pdf.byteLength;
              const hash = yield* makeRevisionHash(core, digest, parts, byteLength);
              return { parts, byteLength, hash };
            }),
          );
          return yield* storeBatch(revisions);
        }),
        loadRevision: load,
        loadSource: sourceFor,
      });

      const release = Effect.fn(
        function* (handle: Handle) {
          if (!handle.startsWith(prefix)) return yield* new LocalError({ code: "staleHandle" });
          const removed = yield* Ref.modify(documents, (current) =>
            current === undefined || !HashMap.has(current, handle)
              ? [false, current]
              : [true, HashMap.remove(current, handle)],
          );
          if (!removed) return;
          yield* Effect.forEach(yield* Ref.get(hooks), (hook) => hook.invalidate(handle), {
            discard: true,
          });
        },
        Effect.uninterruptible,
        Traced.withSpan("local.documents.release"),
      );
      const storeOwned = (stored: StoredRevision, rollback: Scope.Scope) =>
        storeOne(stored).pipe(
          Effect.tap(({ handle }) =>
            Scope.addFinalizer(rollback, release(handle).pipe(Effect.ignore)),
          ),
          Effect.uninterruptible,
        );
      const openWith = Effect.fn(
        function* (bytes: Uint8Array, options: DocumentOpenOptions, rollback: Scope.Scope) {
          const transfer = options.transfer === true;
          const owned = transfer && isDedicatedBuffer(bytes);
          const stored = owned ? bytes : new Uint8Array(bytes);
          if (!owned) yield* recordCopy("documentCopy", stored.byteLength);
          const parts = [stored];
          const byteLength = stored.byteLength;
          const hash = yield* makeRevisionHash(core, digest, parts, byteLength);
          return yield* storeOwned({ parts, byteLength, hash }, rollback);
        },
        (effect, bytes: Uint8Array) =>
          effect.pipe(
            Traced.withSpan("local.documents.open", {
              attributes: { byteLength: bytes.byteLength },
            }),
          ),
      );
      const openBlobWith = Effect.fn(function* (blob: Blob, rollback: Scope.Scope) {
        const byteLength = blob.size;
        const materialize = yield* Effect.cachedWithTTL(
          Effect.gen(function* () {
            const bytes = yield* Effect.tryPromise({
              try: async () => new Uint8Array(await blob.arrayBuffer()),
              catch: () => new LocalError({ code: "pdfReadFailed" }),
            });
            const parts = [bytes];
            return {
              parts,
              byteLength,
              hash: yield* makeRevisionHash(core, digest, parts, byteLength),
            };
          }),
          successTimeToLive,
        );
        return yield* storeOwned({ blob, byteLength, materialize }, rollback);
      });
      const service = Documents.of({
        openBlob: (blob) => withRollback(undefined, (rollback) => openBlobWith(blob, rollback)),
        open: (bytes, options, rollback) =>
          withRollback(rollback, (owned) => openWith(bytes, options ?? {}, owned)),
        retain: (revision) =>
          withRollback(undefined, (rollback) =>
            readRevision(revision).pipe(Effect.flatMap((stored) => storeOwned(stored, rollback))),
          ),
        read: (revision) =>
          readRevision(revision).pipe(
            Effect.flatMap(({ parts }) => {
              const materialized = materialize(parts);
              return recordCopy(materialized.kind, materialized.bytes.byteLength).pipe(
                Effect.as(materialized.bytes),
              );
            }),
          ),
        validate: (revision) => readRevision(revision).pipe(Effect.asVoid),
        digest: (revision) =>
          readRevision(revision).pipe(Effect.flatMap(({ hash }) => hash.digest)),
        export: Effect.fn(function* (handle) {
          const { parts, byteLength } = yield* load(handle);
          yield* Effect.annotateCurrentSpan("byteLength", byteLength);
          const materialized = materialize(parts);
          if (materialized.kind !== undefined) yield* recordCopy(materialized.kind, byteLength);
          return materialized.bytes;
        }, Traced.withSpan("local.documents.export")),
        exportZip: Effect.fn(function* (entries, options) {
          const resolved = yield* Effect.forEach(entries, (entry) =>
            load(entry.handle).pipe(
              Effect.map(({ parts, byteLength }) => ({
                name: entry.name,
                parts,
                byteLength,
                compression: entry.compression,
              })),
            ),
          );
          const totalBytes = resolved.reduce((sum, item) => sum + item.byteLength, 0);
          yield* Effect.annotateCurrentSpan("byteLength", totalBytes);
          return yield* core.pipe(
            Effect.flatMap((backend) => backend.zipCreate(resolved, options)),
            Effect.mapError(
              ({ code, zipCode }) =>
                new LocalError({
                  code: "zipCreateFailed",
                  pdfCode: code,
                  ...(zipCode === undefined ? {} : { zipCode }),
                }),
            ),
          );
        }, Traced.withSpan("local.documents.exportZip")),
        release,
        onRelease: (invalidate) =>
          Effect.acquireRelease(
            Effect.sync((): ReleaseHook => ({ invalidate })).pipe(
              Effect.tap((hook) => Ref.update(hooks, (current) => [...current, hook])),
            ),
            (hook) => Ref.update(hooks, (current) => current.filter((entry) => entry !== hook)),
          ).pipe(Effect.asVoid),
      });
      return Context.make(Documents, service).pipe(Context.add(DocumentStore, store));
    }),
  );
