import { makeFitPdf } from "./scoped-pdf.js";
import { a1Failed, makeObserver, currentEvents } from "./events.js";
import { makeDetachedSigner } from "./cms/detached.js";
import { isBrowserMainThread } from "./main-thread.js";
import { Codecs } from "./wasm/codecs.js";
import { displayListViewport } from "./wasm/display-list.js";
import { PdfCoreErrorCodeValue } from "./wasm/config.js";
import type { PdfCoreError } from "./wasm/config.js";
import type {
  PdfCoreDisplayList,
  PdfCoreOptimizeOptions,
  PdfCoreOptimizeResult,
  PdfCoreSplitOptions,
  PdfCoreSplitPlan,
  PdfCoreTransformOptions,
  PdfCoreTransformSteps,
} from "./wasm/tool-schemas.js";
import type { PdfCoreService } from "./wasm/pdf-core.js";
import { PdfTools, SigningPdfCore } from "./wasm/pdf-signing-core.js";
import { pdfCoreBlobSource, pdfCoreBytesSource } from "./wasm/pdf-range.js";
import {
  Array as Arr,
  Cache,
  Context,
  Duration,
  Effect,
  Exit,
  HashMap,
  Layer,
  Option,
  Redacted,
  Ref,
  Schema,
  Scope,
  ScopedCache,
  ScopedRef,
  Semaphore,
} from "effect";
import { Digest, SecureRandom, Signature } from "effect/crypto";
import {
  A1Hash,
  a1Details,
  validateA1Validity,
  a1KeyHash,
  a1SessionCertificate,
  openA1Pkcs12,
  ecdsaRawToDer,
  importA1SigningKey,
  signingKey,
} from "./a1-certificate.js";
import type { A1KeyKind, A1SigningKey, A1SigningProfile } from "./a1-certificate.js";
import { Handle, LocalError, isDedicatedBuffer } from "./rpc-signing.js";
import type { A1SessionInfo } from "./rpc-signing.js";
import type {
  A1Details,
  A1OpenInput,
  A1SessionBinding,
  DocumentOpenOptions,
  DocumentsExportZipOptions,
  InstanceId,
  PdfInspection,
  PdfFindTextInput,
  PdfRenderInput,
  PdfReadPageInput,
  PdfReadPageResult,
  PdfMergeInput,
  PdfRedactInput,
  PdfRedactResult,
  PdfSanitizeInput,
  PdfSanitizeResult,
  PdfDecryptInput,
  PdfOptimizeToTargetInput,
  PdfOptimizeToTargetResult,
  PdfSplitResult,
  PdfTransformResult,
  PdfViewport,
  RevisionRef,
  ZipExportEntry,
  ZipExtractedEntry,
  ZipLimits,
} from "./rpc.js";
import { copiedBytes, isArrayBufferBytes, joinBytes, recordCopy } from "./bytes.js";
import { makeRevisionHash } from "./revision-hash.js";
import { A1Keys, DocumentStore, PdfRevisions } from "./engine-internals.js";
import type { PdfRevision, SessionCertificate, StoredRevision } from "./engine-internals.js";
import * as Traced from "./tracing.js";

const signingDigestSpareBytes = 128 * 1024;

export class Documents extends Context.Service<
  Documents,
  {
    readonly open: (
      bytes: Uint8Array,
      options?: DocumentOpenOptions,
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

export class A1Sessions extends Context.Service<
  A1Sessions,
  {
    readonly open: (input: A1OpenInput) => Effect.Effect<A1SessionInfo, LocalError>;
    readonly close: (generation?: number) => Effect.Effect<void, LocalError>;
    readonly validate: (session: A1SessionBinding) => Effect.Effect<void, LocalError>;
    readonly details: (session: A1SessionBinding) => Effect.Effect<A1Details, LocalError>;
  }
>()("@signature-kit/engine/A1Sessions") {}

const RuntimeOptionsSchema = Schema.Struct({
  a1Hash: Schema.optional(A1Hash),
});
export type RuntimeOptions = (typeof RuntimeOptionsSchema)["Type"];

export class LocalRuntime extends Context.Service<
  LocalRuntime,
  { readonly instanceId: InstanceId }
>()("@signature-kit/engine/LocalRuntime") {}

const materialize = (
  parts: ReadonlyArray<Uint8Array>,
): {
  readonly bytes: Uint8Array<ArrayBuffer>;
  readonly kind: "documentCopy" | "documentJoin";
} => {
  const [part] = parts;
  return parts.length === 1 && part !== undefined && isArrayBufferBytes(part)
    ? { bytes: copiedBytes(part), kind: "documentCopy" }
    : { bytes: joinBytes(parts), kind: "documentJoin" };
};

type ReleaseHook = { readonly invalidate: (handle: Handle) => Effect.Effect<void> };

const documentsLayer = (instanceId: InstanceId) =>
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
        const entries = yield* Effect.all(
          Arr.map(revisions, (revision) =>
            random
              .uuidV4()
              .pipe(Effect.map((id) => ({ handle: Handle.make(`${prefix}${id}`), revision }))),
          ),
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
        storeRevision: Effect.fnUntraced(function* (source, appendix) {
          const parts = [...source.parts, new Uint8Array(appendix)];
          const byteLength = source.byteLength + appendix.byteLength;
          const hash = yield* makeRevisionHash(core, digest, parts, byteLength, source.hash);
          return yield* storeOne({ parts, byteLength, hash });
        }),
        storeDocuments: Effect.fnUntraced(function* (bytes) {
          const revisions = yield* Effect.forEach(bytes, (pdf) =>
            Effect.gen(function* () {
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

      const service = Documents.of({
        openBlob: Effect.fn(function* (blob) {
          const byteLength = blob.size;
          const materialize = yield* Effect.cached(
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
          );
          return yield* storeOne({ blob, byteLength, materialize });
        }),
        open: Effect.fn(
          function* (bytes, options: DocumentOpenOptions = {}) {
            const transfer = options.transfer === true;
            const owned = transfer && isDedicatedBuffer(bytes);
            const stored = owned ? bytes : new Uint8Array(bytes);
            if (!owned) yield* recordCopy("documentCopy", stored.byteLength);
            const parts = [stored];
            const byteLength = stored.byteLength;
            const hash = yield* makeRevisionHash(core, digest, parts, byteLength);
            return yield* storeOne({ parts, byteLength, hash });
          },
          (effect, bytes) =>
            effect.pipe(
              Traced.withSpan("local.documents.open", {
                attributes: { byteLength: bytes.byteLength },
              }),
            ),
        ),
        retain: (revision) => readRevision(revision).pipe(Effect.flatMap(storeOne)),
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
          const backend = yield* core.pipe(
            Effect.mapError(
              ({ code, zipCode }) =>
                new LocalError({
                  code: "zipCreateFailed",
                  pdfCode: code,
                  ...(zipCode === undefined ? {} : { zipCode }),
                }),
            ),
          );
          return yield* backend.zipCreate(resolved, options).pipe(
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
        release: Effect.fn(
          function* (handle) {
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
        ),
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

type ActiveSession = SessionCertificate & {
  readonly id: string;
  readonly key: CryptoKey;
  readonly keyKind: A1KeyKind;
  readonly signingKey: A1SigningKey;
};

type SessionState = {
  readonly generation: number;
  readonly active?: ActiveSession;
};

const a1SessionsLayer = (hash: A1Hash) =>
  Layer.effectContext(
    Effect.gen(function* () {
      const random = yield* SecureRandom.SecureRandom;
      const signature = yield* Signature.Signature;
      const digest = yield* Digest.Digest;
      const codecs = yield* Codecs;
      const { observe } = makeObserver(yield* currentEvents);
      const state = yield* ScopedRef.make<SessionState | undefined>(() => ({ generation: 0 }));
      const update = yield* Semaphore.make(1);
      yield* Effect.addFinalizer(() => update.withPermit(ScopedRef.set(state, Effect.undefined)));
      const advance = (expected?: number) =>
        update.withPermit(
          Effect.gen(function* () {
            const current = yield* ScopedRef.get(state);
            if (current === undefined) return yield* new LocalError({ code: "runtimeClosed" });
            if (expected !== undefined && expected !== current.generation)
              return current.generation;
            const generation = current.generation + 1;
            yield* ScopedRef.set(state, Effect.succeed({ generation }));
            return generation;
          }),
        );
      const install = (generation: number, active: ActiveSession) =>
        update.withPermit(
          Effect.gen(function* () {
            const current = yield* ScopedRef.get(state);
            if (current === undefined) return yield* new LocalError({ code: "runtimeClosed" });
            if (current.generation !== generation)
              return yield* new LocalError({ code: "staleGeneration" });
            yield* ScopedRef.set(state, Effect.succeed({ generation, active }));
          }),
        );
      const activeSession = Effect.fn(function* (sessionId: string, generation: number) {
        const current = yield* ScopedRef.get(state);
        if (current === undefined) return yield* new LocalError({ code: "runtimeClosed" });
        if (generation !== current.generation)
          return yield* new LocalError({ code: "staleGeneration" });
        if (current.active?.id !== sessionId)
          return yield* new LocalError({ code: "sessionClosed" });
        return current.active;
      });

      const activate = (session: {
        readonly sessionId: string;
        readonly key: CryptoKey;
        readonly keyKind: A1KeyKind;
        readonly hash: A1Hash;
        readonly profile: A1SigningProfile;
        readonly certificateDer: Uint8Array;
        readonly chainDer: readonly Uint8Array[];
        readonly signatureBytes: number;
      }) =>
        Effect.all({
          signer: makeDetachedSigner(
            {
              certificateDer: session.certificateDer,
              chainDer: session.chainDer,
              hashAlgorithm: session.hash,
            },
            signature,
            codecs,
          ).pipe(Effect.mapError(() => new LocalError({ code: "signFailed" }))),
          signingKey: signingKey(session.key, session.hash, session.keyKind),
        }).pipe(
          Effect.map(({ signer, signingKey }): ActiveSession => ({
            id: session.sessionId,
            cms: Effect.succeed(signer),
            key: session.key,
            keyKind: session.keyKind,
            signingKey,
            hash: session.hash,
            profile: session.profile,
            certificateDer: session.certificateDer,
            chainDer: session.chainDer,
            signatureBytes: session.signatureBytes,
          })),
        );

      const exclusive = yield* Semaphore.make(1);
      const sessions = A1Sessions.of({
        open: Effect.fn(
          function* ({ pfx, password, validateValidity }) {
            if (isBrowserMainThread())
              return yield* new LocalError({ code: "operationUnavailable" });
            const generation = yield* advance();
            const owned = new Uint8Array(Redacted.value(pfx));

            const { certificate, chain, profile, keyKind, sessionHash, key, signatureBytes } =
              yield* openA1Pkcs12(owned, password, codecs, ({ certificate, chain, privateKey }) =>
                Effect.gen(function* () {
                  const { profile, keyKind } = yield* a1SessionCertificate(
                    certificate,
                    digest,
                    codecs,
                  );
                  if (validateValidity === true) yield* validateA1Validity(profile);
                  const sessionHash = a1KeyHash(keyKind, hash);
                  const key = yield* importA1SigningKey(privateKey, sessionHash, keyKind);
                  const imported = yield* signingKey(key, sessionHash, keyKind);
                  const signatureBytes =
                    imported.algorithm._tag === "RsaPkcs1v15"
                      ? Math.ceil(imported.algorithm.modulusLength / 8)
                      : imported.algorithm.namedCurve === "P-256"
                        ? 72
                        : 104;
                  return {
                    certificate,
                    chain,
                    profile,
                    keyKind,
                    sessionHash,
                    key,
                    signatureBytes,
                  };
                }),
              );
            const sessionId = yield* random.uuidV4();
            const active = yield* activate({
              sessionId,
              key,
              keyKind,
              hash: sessionHash,
              profile,
              certificateDer: certificate,
              chainDer: chain,
              signatureBytes,
            });

            yield* install(generation, active);
            yield* Effect.annotateCurrentSpan("holderKind", profile.holderKind);
            const {
              brazilian: _brazilian,
              organization: _organization,
              ...publicProfile
            } = profile;
            return { sessionId, generation, profile: publicProfile };
          },
          (effect, _input) =>
            observe(
              "a1.open",
              effect,
              ({ profile }) => ({ type: "a1.opened", holderKind: profile.holderKind }),
              a1Failed,
            ),
          Traced.withSpan("local.a1.open"),
        ),
        close: (generation) =>
          advance(generation).pipe(Effect.asVoid, Traced.withSpan("local.a1.close")),
        validate: ({ sessionId, generation }) =>
          activeSession(sessionId, generation).pipe(Effect.asVoid),
        details: ({ sessionId, generation }) =>
          Effect.map(activeSession(sessionId, generation), ({ profile }) => a1Details(profile)),
      });
      const keys = A1Keys.of({
        exclusive: (effect) => exclusive.withPermit(effect),
        certificate: Effect.fn(function* ({ sessionId, generation }) {
          const { certificateDer, chainDer, profile, signatureBytes, hash, cms } =
            yield* activeSession(sessionId, generation);
          return {
            certificateDer: new Uint8Array(certificateDer),
            chainDer: chainDer.map((der) => new Uint8Array(der)),
            profile: {
              ...profile,
              notBefore: new Date(profile.notBefore),
              notAfter: new Date(profile.notAfter),
            },
            signatureBytes,
            hash,
            cms,
          };
        }),
        sign: Effect.fn(function* (sessionId, generation, data) {
          yield* Effect.annotateCurrentSpan("byteLength", data.byteLength);
          const active = yield* activeSession(sessionId, generation);
          const signed = yield* signature
            .sign(active.signingKey, data)
            .pipe(Effect.mapError(() => new LocalError({ code: "signFailed" })));
          yield* activeSession(sessionId, generation);
          return active.keyKind.kind === "ecdsa"
            ? yield* ecdsaRawToDer(signed)
            : new Uint8Array(signed);
        }, Traced.withSpan("local.a1.sign")),
      });
      return Context.make(A1Sessions, sessions).pipe(Context.add(A1Keys, keys));
    }),
  );

export const localRuntimeLayer = (options: RuntimeOptions = {}) =>
  Layer.unwrap(
    Effect.gen(function* () {
      const { a1Hash } = yield* Schema.decodeUnknownEffect(RuntimeOptionsSchema)(options).pipe(
        Effect.orDie,
      );
      const instanceId = yield* SecureRandom.SecureRandom.use((random) => random.uuidV4());
      return Layer.mergeAll(
        Layer.succeed(LocalRuntime, { instanceId }),
        documentsLayer(instanceId),
        a1SessionsLayer(a1Hash ?? "sha256"),
      );
    }),
  );

export const webCryptoLayer = Layer.mergeAll(
  Digest.layerWebCrypto,
  SecureRandom.layerWebCrypto,
  Signature.layerWebCrypto.pipe(Layer.provide(SecureRandom.layerWebCrypto)),
);

export type { PdfLayout } from "./engine-internals.js";

export class PdfEngine extends Context.Service<
  PdfEngine,
  {
    readonly findText: (
      input: PdfFindTextInput,
      pageIndex: number,
    ) => Effect.Effect<ReadonlyArray<string>, LocalError>;
    readonly inspect: (handle: Handle) => Effect.Effect<PdfInspection, LocalError>;
    readonly optimize: (
      revision: RevisionRef,
      options?: PdfCoreOptimizeOptions,
    ) => Effect.Effect<
      { readonly revision: RevisionRef; readonly stats: PdfCoreOptimizeResult["stats"] },
      LocalError
    >;
    readonly transform: (
      revision: RevisionRef,
      steps: PdfCoreTransformSteps,
      options?: PdfCoreTransformOptions,
    ) => Effect.Effect<PdfTransformResult, LocalError>;
    readonly split: (
      revision: RevisionRef,
      plan: PdfCoreSplitPlan,
      options?: PdfCoreSplitOptions,
    ) => Effect.Effect<PdfSplitResult, LocalError>;
    readonly readPage: (input: PdfReadPageInput) => Effect.Effect<PdfReadPageResult, LocalError>;
    readonly merge: (input: PdfMergeInput) => Effect.Effect<RevisionRef, LocalError>;
    readonly redact: (input: PdfRedactInput) => Effect.Effect<PdfRedactResult, LocalError>;
    readonly sanitize: (input: PdfSanitizeInput) => Effect.Effect<PdfSanitizeResult, LocalError>;
    readonly decrypt: (input: PdfDecryptInput) => Effect.Effect<RevisionRef, LocalError>;
    readonly fitPdf: ReturnType<typeof makeFitPdf>;
    readonly optimizeToTarget: (
      input: PdfOptimizeToTargetInput,
    ) => Effect.Effect<PdfOptimizeToTargetResult, LocalError>;
    readonly renderPage: (
      input: PdfRenderInput,
    ) => Effect.Effect<
      { readonly list: PdfCoreDisplayList; readonly viewport: PdfViewport },
      LocalError
    >;
    readonly extractZip: (
      bytes: Uint8Array,
      limits?: ZipLimits,
    ) => Effect.Effect<ReadonlyArray<ZipExtractedEntry>, LocalError>;
  }
>()("@signature-kit/engine/PdfEngine") {}

type Lease = { readonly count: number; readonly released: boolean };

export const pdfEngineLayer = Layer.effectContext(
  Effect.gen(function* () {
    const documents = yield* Documents;
    const store = yield* DocumentStore;
    const core = yield* SigningPdfCore;
    const tools = yield* PdfTools;
    const useTools: Effect.Effect<PdfCoreService, LocalError | PdfCoreError> =
      tools._tag === "Available"
        ? tools.load
        : Effect.failSync(() => new LocalError({ code: "operationUnavailable" }));
    const lock = (yield* Semaphore.make(1)).withPermits(1);
    const cache = yield* ScopedCache.makeWith({
      capacity: Infinity,
      lookup: Effect.fn(function* (handle: Handle) {
        const source = yield* store.loadRevision(handle);
        const { parts, byteLength } = source;
        const scope = yield* Effect.scope;
        const bytes = () =>
          parts.length === 1 && parts[0] !== undefined ? parts[0] : joinBytes(parts);
        const inspection = yield* Effect.cached(
          core.pipe(
            Effect.flatMap((backend) => backend.inspect(bytes(), { links: false, text: false })),
            Effect.map(({ pages }) => ({ pageCount: pages.length, pages })),
            Effect.mapError(
              ({ code }) => new LocalError({ code: "pdfInspectFailed", pdfCode: code }),
            ),
          ),
        );
        const signing = yield* Effect.cached(
          core.pipe(
            Effect.flatMap((backend) =>
              backend.openSigningDocument(parts, signingDigestSpareBytes),
            ),
            Scope.provide(scope),
            Effect.mapError(({ code }) => new LocalError({ code: "pdfReadFailed", pdfCode: code })),
          ),
        );
        const fields = yield* Effect.cached(
          signing.pipe(
            Effect.flatMap(({ fields }) =>
              fields.pipe(
                Effect.mapError(
                  ({ code }) => new LocalError({ code: "pdfReadFailed", pdfCode: code }),
                ),
              ),
            ),
          ),
        );
        const layouts = yield* Cache.makeWith(
          (key: string) => {
            const pageIndexes =
              key === "all" ? undefined : key === "" ? [] : key.split(",").map(Number);
            return core.pipe(
              Effect.flatMap((backend) =>
                backend.inspect(bytes(), { links: false, text: true, graphics: true, pageIndexes }),
              ),
              Effect.map(({ pages, text, graphics }) => ({
                pages,
                text,
                graphics,
                textLimited: false,
              })),
              Effect.mapError(
                ({ code }) => new LocalError({ code: "pdfInspectFailed", pdfCode: code }),
              ),
              Effect.catchIf(
                ({ pdfCode }) => pdfCode === PdfCoreErrorCodeValue.limitExceeded,
                () =>
                  Effect.map(inspection, ({ pages }) => ({
                    pages,
                    text: [],
                    graphics: [],
                    textLimited: true,
                  })),
              ),
            );
          },
          {
            capacity: 64,
            timeToLive: (exit) => (Exit.isSuccess(exit) ? Duration.infinity : Duration.zero),
          },
        );
        const layout: PdfRevision["layout"] = (pageIndexes) =>
          Cache.get(
            layouts,
            pageIndexes === undefined
              ? "all"
              : Array.from(new Set(pageIndexes))
                  .sort((left, right) => left - right)
                  .join(","),
          );
        const digest: PdfRevision["digest"] = (hash, before, after) =>
          source.hash.update(
            hash,
            before,
            after,
            signing.pipe(
              Effect.flatMap((session) => session.digestUpdate(hash, before, after)),
              Effect.orElseSucceed(() => Option.none()),
            ),
          );
        const append: PdfRevision["append"] = (appendix) => store.storeRevision(source, appendix);
        const check: PdfRevision["check"] = (appendix, validate) => {
          const fallback = core.pipe(
            Effect.flatMap((backend) => backend.openSigningDocument([...parts, appendix])),
            Effect.mapError(
              ({ code }) =>
                new LocalError({
                  code: "selfVerificationFailed",
                  check: "signatureDictionary",
                  pdfCode: code,
                }),
            ),
            Effect.flatMap(validate),
            Effect.scoped,
          );
          return signing.pipe(
            Effect.flatMap((session) => session.withAppendix(appendix, validate)),
            Effect.catchTag("PdfCoreError", () => Effect.succeedNone),
            Effect.flatMap((result) =>
              Option.isSome(result) ? Effect.succeed(result.value) : fallback,
            ),
          );
        };

        return {
          prefersCheckpoint: (hash: A1Hash) =>
            Effect.map(source.hash.ready(hash), (state) => state !== undefined),
          byteLength,
          read: Effect.sync(() => joinBytes(parts)),
          inspection,
          signing,
          fields,
          layout,
          digest,
          append,
          check,
        };
      }, Traced.withSpan("local.pdf.open")),
    });

    const leases = yield* Ref.make(HashMap.empty<Handle, Lease>());
    const getDocument = (handle: Handle) =>
      Ref.get(leases).pipe(
        Effect.flatMap((current) =>
          Option.exists(HashMap.get(current, handle), ({ released }) => released)
            ? Effect.fail(new LocalError({ code: "unknownHandle" }))
            : ScopedCache.get(cache, handle).pipe(
                Effect.onError(() => ScopedCache.invalidate(cache, handle)),
              ),
        ),
      );

    const views = yield* ScopedCache.makeWith({
      capacity: Infinity,
      lookup: Effect.fn(function* (handle: Handle) {
        const source = yield* store.loadSource(handle);
        const backend = yield* useTools;
        const range =
          "blob" in source
            ? pdfCoreBlobSource(source.blob)
            : pdfCoreBytesSource(
                source.parts.length === 1 && source.parts[0] !== undefined
                  ? source.parts[0]
                  : joinBytes(source.parts),
              );
        const pdf = yield* backend.openLazy(range);
        const inspection = yield* Effect.cached(
          pdf
            .inspect({ links: false, text: false })
            .pipe(Effect.map(({ pages }) => ({ pageCount: pages.length, pages }))),
        );
        const searches = yield* Cache.makeWith(
          (key: Omit<PdfFindTextInput, "handle"> & { readonly pageIndex: number }) =>
            pdf
              .findText({
                query: key.query,
                accentInsensitive: key.accentInsensitive,
                caseInsensitive: key.caseInsensitive,
                occurrence: { kind: "all" },
                pageIndexes: [key.pageIndex],
              })
              .pipe(Effect.map(({ matches }) => matches.map(({ text }) => text))),
          { capacity: 2048 },
        );
        return { pdf, inspection, searches };
      }),
    });
    const getView = (handle: Handle) =>
      ScopedCache.get(views, handle).pipe(
        Effect.onError(() => ScopedCache.invalidate(views, handle)),
        Effect.catchTag("PdfCoreError", ({ code }) =>
          Effect.fail(new LocalError({ code: "pdfInspectFailed", pdfCode: code })),
        ),
      );

    const revisionBytes = Effect.fnUntraced(function* (revision: RevisionRef) {
      const { parts, byteLength } = yield* store.loadRevision(revision.handle);
      if (revision.byteLength !== byteLength)
        return yield* new LocalError({ code: "preparationStale" });
      return parts.length === 1 && parts[0] !== undefined ? parts[0] : joinBytes(parts);
    });
    const tool = <A>(
      code: "pdfTransformFailed" | "pdfOptimizeFailed" | "pdfInspectFailed" | "pdfSplitFailed",
      run: (backend: PdfCoreService) => Effect.Effect<A, LocalError | PdfCoreError>,
    ) =>
      lock(
        useTools.pipe(
          Effect.flatMap(run),
          Effect.catchTag("PdfCoreError", (error) =>
            Effect.fail(
              new LocalError({
                code:
                  code === "pdfInspectFailed" && error.code === PdfCoreErrorCodeValue.pageOutOfRange
                    ? "invalidPageIndex"
                    : code,
                pdfCode: error.code,
              }),
            ),
          ),
        ),
      );
    const split: PdfEngine["Service"]["split"] = (revision, plan, options = {}) =>
      tool("pdfSplitFailed", (backend) =>
        Effect.gen(function* () {
          const documentsOut = yield* backend.split(yield* revisionBytes(revision), plan, options);
          const revisions = yield* store.storeDocuments(
            Arr.map(documentsOut, ({ bytes }) => bytes),
          );
          const overBudget = documentsOut.flatMap(({ overBudget: flagged }, index) =>
            flagged ? [index] : [],
          );
          return { revisions, overBudget };
        }),
      ).pipe(Traced.withSpan("local.pdf.split"));
    const optimizeToTarget: PdfEngine["Service"]["optimizeToTarget"] = ({
      revision,
      targetMaxBytes,
      options,
    }) =>
      tool("pdfOptimizeFailed", (backend) =>
        Effect.gen(function* () {
          const { bytes, ...report } = yield* backend.optimizeToTargetSize(
            yield* revisionBytes(revision),
            targetMaxBytes,
            options,
          );
          return { revision: yield* documents.open(bytes, { transfer: true }), ...report };
        }),
      );
    const invalidate = (handle: Handle) => ScopedCache.invalidate(cache, handle);
    const lease = (handle: Handle) =>
      Effect.acquireRelease(
        Ref.update(leases, (current) => {
          const held = Option.getOrUndefined(HashMap.get(current, handle));
          return HashMap.set(current, handle, {
            count: (held?.count ?? 0) + 1,
            released: held?.released ?? false,
          });
        }),
        () =>
          Ref.modify(leases, (current): readonly [boolean, HashMap.HashMap<Handle, Lease>] => {
            const held = Option.getOrUndefined(HashMap.get(current, handle));
            if (held === undefined) return [false, current];
            return held.count <= 1
              ? [held.released, HashMap.remove(current, handle)]
              : [false, HashMap.set(current, handle, { ...held, count: held.count - 1 })];
          }).pipe(
            Effect.flatMap((released) => (released ? lock(invalidate(handle)) : Effect.void)),
          ),
      );
    yield* documents.onRelease((handle) =>
      lock(
        Ref.modify(leases, (current): readonly [boolean, HashMap.HashMap<Handle, Lease>] => {
          const held = Option.getOrUndefined(HashMap.get(current, handle));
          return held === undefined
            ? [true, current]
            : [false, HashMap.set(current, handle, { ...held, released: true })];
        }).pipe(
          Effect.flatMap((idle) => (idle ? invalidate(handle) : Effect.void)),
          Effect.andThen(ScopedCache.invalidate(views, handle)),
        ),
      ),
    );
    const withRevision: PdfRevisions["Service"]["withRevision"] = (revision, use) =>
      Effect.flatMap(Scope.make(), (scope) =>
        lock(
          documents.validate(revision).pipe(
            Effect.andThen(getDocument(revision.handle)),
            Effect.tap(() => lease(revision.handle).pipe(Scope.provide(scope))),
          ),
        ).pipe(
          Effect.flatMap(use),
          Effect.onExit((exit) => Scope.close(scope, exit)),
        ),
      );

    return Context.make(
      PdfEngine,
      PdfEngine.of({
        fitPdf: makeFitPdf(
          documents,
          (revision, targetMaxBytes, options) =>
            optimizeToTarget({ revision, targetMaxBytes, options }),
          split,
        ),
        inspect: (handle) =>
          (tools._tag === "Unavailable"
            ? lock(getDocument(handle).pipe(Effect.flatMap(({ inspection }) => inspection)))
            : tool("pdfInspectFailed", () =>
                getView(handle).pipe(Effect.flatMap(({ inspection }) => inspection)),
              )
          ).pipe(Traced.withSpan("local.pdf.inspect")),
        findText: ({ handle, ...search }, pageIndex) =>
          tool("pdfInspectFailed", () =>
            getView(handle).pipe(
              Effect.flatMap(({ searches }) => Cache.get(searches, { ...search, pageIndex })),
            ),
          ),
        optimize: (revision, options = {}) =>
          tool("pdfOptimizeFailed", (backend) =>
            Effect.gen(function* () {
              const { bytes, stats } = yield* backend.optimize(
                yield* revisionBytes(revision),
                options,
              );
              const [stored] = yield* store.storeDocuments([bytes]);
              return { revision: stored, stats };
            }),
          ).pipe(Traced.withSpan("local.pdf.optimize")),
        transform: (revision, steps, options = {}) =>
          tool("pdfTransformFailed", (backend) =>
            Effect.gen(function* () {
              const bytes = yield* backend.transform(
                yield* revisionBytes(revision),
                steps,
                options,
              );
              const [stored] = yield* store.storeDocuments([bytes]);
              return { revision: stored };
            }),
          ).pipe(Traced.withSpan("local.pdf.transform")),
        split,
        readPage: ({ handle, pageIndex }) =>
          tool("pdfInspectFailed", () =>
            Effect.gen(function* () {
              const { pdf } = yield* getView(handle);
              const pageIndexes = [pageIndex];
              const { pages, links, text } = yield* pdf.inspect({
                text: true,
                runs: true,
                links: true,
                pageIndexes,
              });
              const page = pages[pageIndex];
              if (page === undefined) return yield* new LocalError({ code: "invalidPageIndex" });
              const [diagnostics] = yield* pdf.pageDiagnostics({ pageIndexes });
              if (diagnostics === undefined) return yield* Effect.die("Missing page diagnostics");
              const runs = text.flatMap(({ rects, text, offsets, styles }) =>
                Array.from(
                  { length: offsets.length - 1 },
                  (_, index): PdfReadPageResult["runs"][number] => {
                    const i = index * 5;
                    return {
                      rect: [
                        rects[i] ?? 0,
                        rects[i + 1] ?? 0,
                        rects[i + 2] ?? 0,
                        rects[i + 3] ?? 0,
                      ],
                      text: text.slice(offsets[index], offsets[index + 1]),
                      fontSize: rects[i + 4] ?? 0,
                      style: styles[index] ?? 0,
                    };
                  },
                ),
              );
              return {
                pageIndex,
                page,
                runs,
                links: links.filter((link) => link.pageIndex === pageIndex),
                diagnostics,
              };
            }),
          ),
        merge: ({ sources, options }) =>
          tool("pdfTransformFailed", (backend) =>
            Effect.gen(function* () {
              const inputs = yield* Effect.forEach(sources, ({ revision, pageIndexes }) =>
                revisionBytes(revision).pipe(Effect.map((pdf) => ({ pdf, pageIndexes }))),
              );
              const bytes = yield* backend.merge(inputs, options);
              return yield* documents.open(bytes, { transfer: true });
            }),
          ),
        decrypt: ({ revision, password }) =>
          tool("pdfTransformFailed", (backend) =>
            Effect.gen(function* () {
              const bytes = yield* backend
                .decryptPdf(yield* revisionBytes(revision), password)
                .pipe(
                  Effect.catchIf(
                    ({ code }) => code === PdfCoreErrorCodeValue.encryptedPdf,
                    ({ code }) =>
                      Effect.fail(new LocalError({ code: "pdfWrongPassword", pdfCode: code })),
                  ),
                );
              return yield* documents.open(bytes, { transfer: true });
            }),
          ),
        redact: ({ revision, request }) =>
          tool("pdfTransformFailed", (backend) =>
            Effect.gen(function* () {
              const { bytes, ...report } = yield* backend.redact(
                yield* revisionBytes(revision),
                request,
              );
              return { revision: yield* documents.open(bytes, { transfer: true }), ...report };
            }),
          ),
        sanitize: ({ revision, options }) =>
          tool("pdfTransformFailed", (backend) =>
            Effect.gen(function* () {
              const { bytes, stats } = yield* backend.sanitizePdf(
                yield* revisionBytes(revision),
                options,
              );
              return { revision: yield* documents.open(bytes, { transfer: true }), stats };
            }),
          ),
        optimizeToTarget,
        renderPage: Effect.fn(
          function* ({ handle, pageIndex, scale, rotation = 0 }) {
            const { pdf } = yield* getView(handle);
            const [rendered] = yield* pdf.renderPages({ pageIndexes: [pageIndex], scale }).pipe(
              Effect.mapError(
                (error) =>
                  new LocalError({
                    code:
                      error.code === PdfCoreErrorCodeValue.pageOutOfRange
                        ? "invalidPageIndex"
                        : "pdfRenderFailed",
                    pdfCode: error.code,
                  }),
              ),
            );
            if (rendered === undefined) return yield* Effect.die("The PDF core omitted a page.");

            const angle = (((rendered.rotate + rotation) % 360) + 360) % 360;
            const rotate = angle === 90 || angle === 180 || angle === 270 ? angle : 0;
            const list = { ...rendered, rotate };
            return {
              list,
              viewport: { ...displayListViewport(list), rotation: rotate } satisfies PdfViewport,
            };
          },
          (effect) => lock(effect).pipe(Traced.withSpan("local.pdf.renderPage")),
        ),
        extractZip: Effect.fn(function* (bytes, limits) {
          yield* Effect.annotateCurrentSpan("byteLength", bytes.byteLength);
          const backend = yield* useTools.pipe(
            Effect.catchTag("PdfCoreError", ({ code, zipCode }) =>
              Effect.fail(
                new LocalError({
                  code: "zipExtractFailed",
                  pdfCode: code,
                  ...(zipCode === undefined ? {} : { zipCode }),
                }),
              ),
            ),
          );
          return yield* backend.zipExtract(bytes, limits).pipe(
            Effect.mapError(
              ({ code, zipCode }) =>
                new LocalError({
                  code: "zipExtractFailed",
                  pdfCode: code,
                  ...(zipCode === undefined ? {} : { zipCode }),
                }),
            ),
          );
        }, Traced.withSpan("local.zip.extract")),
      }),
    ).pipe(Context.add(PdfRevisions, PdfRevisions.of({ withRevision })));
  }),
);
