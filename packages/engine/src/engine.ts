import { makeFitPdf } from "./scoped-pdf.js";
import { observe, a1Failed } from "./events.js";
import { makeDetachedSigner } from "./cms/detached.js";
import { Codecs } from "./wasm/codecs.js";
import { displayListViewport } from "./wasm/display-list.js";
import { PdfCoreErrorCodeValue } from "./wasm/config.js";
import type { PdfCoreError, PdfCoreInspection, PdfCoreSignatureFields } from "./wasm/config.js";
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
import { PdfCore, PdfCoreLoader, SigningPdfCore } from "./wasm/pdf-signing-core.js";
import { pdfCoreBlobSource, pdfCoreBytesSource } from "./wasm/pdf-range.js";
import type {
  PdfCoreSigningSession,
  PdfCoreSigningVerificationSession,
} from "./wasm/pdf-bindings.js";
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
import * as Transferable from "effect/workers/Transferable";
import {
  A1Hash,
  A1KeyKind,
  A1SigningProfile,
  a1Details,
  validateA1Validity,
  a1KeyHash,
  a1SessionCertificate,
  parseA1Pkcs12,
  ecdsaRawToDer,
  importA1SigningKey,
  signingKey,
} from "./a1-certificate.js";
import type { A1SigningKey } from "./a1-certificate.js";
import { A1SessionInfo, Handle, LocalError, isDedicatedBuffer } from "./rpc-signing.js";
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
import { loadRevision, makeRevisionHash, prefersCheckpoint } from "./revision-hash.js";
import type { RevisionBytes } from "./revision-hash.js";

const signingDigestSpareBytes = 128 * 1024;

type DetachedSigner = Effect.Success<ReturnType<typeof makeDetachedSigner>>;
const storeRevision = Symbol();
const storeDocuments = Symbol();
const loadSource = Symbol();
type StoredDocument =
  | RevisionBytes
  | {
      readonly blob: Blob;
      readonly byteLength: number;
      readonly materialize: Effect.Effect<RevisionBytes, LocalError>;
    };

export class Documents extends Context.Service<
  Documents,
  {
    readonly open: (
      bytes: Uint8Array,
      options?: DocumentOpenOptions,
    ) => Effect.Effect<RevisionRef, LocalError>;
    readonly [storeRevision]: (
      source: RevisionBytes,
      appendix: Uint8Array,
    ) => Effect.Effect<RevisionRef, LocalError>;
    readonly [storeDocuments]: (
      bytes: readonly [Uint8Array<ArrayBuffer>, ...ReadonlyArray<Uint8Array<ArrayBuffer>>],
    ) => Effect.Effect<PdfSplitResult["revisions"], LocalError>;
    readonly openBlob: (blob: Blob) => Effect.Effect<RevisionRef, LocalError>;
    readonly [loadSource]: (handle: Handle) => Effect.Effect<StoredDocument, LocalError>;
    readonly [loadRevision]: (handle: Handle) => Effect.Effect<RevisionBytes, LocalError>;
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
  }
>()("@signature-kit/engine/Documents") {}

export class A1Sessions extends Context.Service<
  A1Sessions,
  {
    readonly sessionLock: Semaphore.Semaphore;
    readonly open: (input: A1OpenInput) => Effect.Effect<A1SessionInfo, LocalError>;
    readonly close: (generation?: number) => Effect.Effect<void, LocalError>;
    readonly validate: (session: A1SessionBinding) => Effect.Effect<void, LocalError>;
    readonly details: (session: A1SessionBinding) => Effect.Effect<A1Details, LocalError>;
    readonly certificate: (
      session: A1SessionBinding,
    ) => Effect.Effect<SessionCertificate, LocalError>;
    readonly sign: (
      sessionId: string,
      generation: number,
      data: Uint8Array,
    ) => Effect.Effect<Uint8Array<ArrayBuffer>, LocalError>;
    readonly share: (session: A1SessionBinding) => Effect.Effect<SharedA1Session, LocalError>;
    readonly adopt: (shared: SharedA1Session) => Effect.Effect<void, LocalError>;
  }
>()("@signature-kit/engine/A1Sessions") {}

const ClonedBytes = Transferable.schema(Schema.Uint8Array, () => []);
export const SharedA1SessionSchema = Schema.Struct({
  ...A1SessionInfo.fields,
  profile: A1SigningProfile,
  key: Transferable.schema(Schema.instanceOf(CryptoKey), () => []),
  keyKind: A1KeyKind,
  certificateDer: ClonedBytes,
  chainDer: Schema.Array(ClonedBytes),
  hash: A1Hash,
  signatureBytes: Schema.Int.check(Schema.isGreaterThan(0)),
});
type SharedA1Session = (typeof SharedA1SessionSchema)["Type"];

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

const documentsLayer = (instanceId: InstanceId) =>
  Layer.effect(
    Documents,
    Effect.gen(function* () {
      const prefix = `${instanceId}/`;
      const random = yield* SecureRandom.SecureRandom;
      const digest = yield* Digest.Digest;
      const directCore = Option.getOrUndefined(yield* Effect.serviceOption(PdfCore));
      const core =
        Option.getOrUndefined(yield* Effect.serviceOption(SigningPdfCore)) ??
        (directCore === undefined ? undefined : Effect.succeed(directCore));
      const documents = yield* Ref.make<HashMap.HashMap<Handle, StoredDocument> | undefined>(
        HashMap.empty(),
      );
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
        revisions: readonly [StoredDocument, ...ReadonlyArray<StoredDocument>],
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

      const store = Effect.fnUntraced(function* (revision: StoredDocument) {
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

      return Documents.of({
        [storeRevision]: Effect.fnUntraced(function* (source, appendix) {
          const parts = [...source.parts, new Uint8Array(appendix)];
          const byteLength = source.byteLength + appendix.byteLength;
          const hash = yield* makeRevisionHash(core, digest, parts, byteLength, source.hash);
          return yield* store({ parts, byteLength, hash });
        }),
        [storeDocuments]: Effect.fnUntraced(function* (bytes) {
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
        [loadRevision]: load,
        [loadSource]: sourceFor,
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
          return yield* store({ blob, byteLength, materialize });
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
            return yield* store({ parts, byteLength, hash });
          },
          (effect, bytes) =>
            effect.pipe(
              Effect.withSpan("local.documents.open", {
                attributes: { byteLength: bytes.byteLength },
              }),
            ),
        ),
        retain: (revision) => readRevision(revision).pipe(Effect.flatMap(store)),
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
        export: Effect.fn("local.documents.export")(function* (handle) {
          const { parts, byteLength } = yield* load(handle);
          yield* Effect.annotateCurrentSpan("byteLength", byteLength);
          const materialized = materialize(parts);
          if (materialized.kind !== undefined) yield* recordCopy(materialized.kind, byteLength);
          return materialized.bytes;
        }),
        exportZip: Effect.fn("local.documents.exportZip")(function* (entries, options) {
          if (core === undefined) return yield* new LocalError({ code: "operationUnavailable" });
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
        }),
        release: Effect.fn("local.documents.release")(function* (handle) {
          if (!handle.startsWith(prefix)) return yield* new LocalError({ code: "staleHandle" });
          yield* Ref.update(documents, (current) =>
            current === undefined ? current : HashMap.remove(current, handle),
          );
        }),
      });
    }),
  );

type SessionCertificate = {
  readonly certificateDer: Uint8Array;
  readonly chainDer: readonly Uint8Array[];
  readonly profile: A1SigningProfile;
  readonly signatureBytes: number;
  readonly cms: Effect.Effect<DetachedSigner, LocalError>;
  readonly hash: A1Hash;
};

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
  Layer.effect(
    A1Sessions,
    Effect.gen(function* () {
      const random = yield* SecureRandom.SecureRandom;
      const signature = yield* Signature.Signature;
      const digest = yield* Digest.Digest;
      const codecs = yield* Codecs;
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
      const install = (generation: number, active: ActiveSession, adopt: boolean) =>
        update.withPermit(
          Effect.gen(function* () {
            const current = yield* ScopedRef.get(state);
            if (current === undefined) return yield* new LocalError({ code: "runtimeClosed" });
            if (!adopt && current.generation !== generation)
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

      const activate = (shared: SharedA1Session) =>
        Effect.all({
          signer: makeDetachedSigner(
            {
              certificateDer: shared.certificateDer,
              chainDer: shared.chainDer,
              hashAlgorithm: shared.hash,
            },
            signature,
            codecs,
          ).pipe(Effect.mapError(() => new LocalError({ code: "signFailed" }))),
          signingKey: signingKey(shared.key, shared.hash, shared.keyKind),
        }).pipe(
          Effect.map(({ signer, signingKey }): ActiveSession => ({
            id: shared.sessionId,
            cms: Effect.succeed(signer),
            key: shared.key,
            keyKind: shared.keyKind,
            signingKey,
            hash: shared.hash,
            profile: {
              ...shared.profile,
              notBefore: new Date(shared.profile.notBefore),
              notAfter: new Date(shared.profile.notAfter),
            },
            certificateDer: shared.certificateDer,
            chainDer: shared.chainDer,
            signatureBytes: shared.signatureBytes,
          })),
        );

      return A1Sessions.of({
        sessionLock: yield* Semaphore.make(1),
        open: Effect.fn("local.a1.open")(
          function* ({ pfx, password, validateValidity }) {
            const generation = yield* advance();
            const owned = new Uint8Array(Redacted.value(pfx));

            const { certificate, chain, privateKey } = yield* parseA1Pkcs12(
              owned,
              password,
              codecs,
            );
            const { profile, keyKind, sessionHash, key, signatureBytes } = yield* Effect.gen(
              function* () {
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
                return { profile, keyKind, sessionHash, key, signatureBytes };
              },
            ).pipe(Effect.ensuring(Effect.sync(() => privateKey.fill(0))));
            const sessionId = yield* random.uuidV4();
            const active = yield* activate({
              sessionId,
              generation,
              key,
              keyKind,
              hash: sessionHash,
              profile,
              certificateDer: certificate,
              chainDer: chain,
              signatureBytes,
            });

            yield* install(generation, active, false);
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
              effect,
              ({ profile }) => ({ type: "a1.opened", holderKind: profile.holderKind }),
              a1Failed,
            ),
        ),
        close: (generation) =>
          advance(generation).pipe(Effect.asVoid, Effect.withSpan("local.a1.close")),
        validate: ({ sessionId, generation }) =>
          activeSession(sessionId, generation).pipe(Effect.asVoid),
        share: Effect.fn(function* ({ sessionId, generation }) {
          const active = yield* activeSession(sessionId, generation);
          return {
            sessionId,
            generation,
            profile: active.profile,
            key: active.key,
            keyKind: active.keyKind,
            certificateDer: active.certificateDer,
            chainDer: active.chainDer,
            hash: active.hash,
            signatureBytes: active.signatureBytes,
          };
        }),
        adopt: Effect.fn(function* (shared) {
          const active = yield* activate(shared);
          yield* install(shared.generation, active, true);
        }),
        details: ({ sessionId, generation }) =>
          Effect.map(activeSession(sessionId, generation), ({ profile }) => a1Details(profile)),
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
        sign: Effect.fn("local.a1.sign")(function* (sessionId, generation, data) {
          yield* Effect.annotateCurrentSpan("byteLength", data.byteLength);
          const active = yield* activeSession(sessionId, generation);
          const signed = yield* signature
            .sign(active.signingKey, data)
            .pipe(Effect.mapError(() => new LocalError({ code: "signFailed" })));
          yield* activeSession(sessionId, generation);
          return active.keyKind.kind === "ecdsa"
            ? yield* ecdsaRawToDer(signed)
            : new Uint8Array(signed);
        }),
      });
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

export type PdfLayout = Pick<PdfCoreInspection, "pages" | "text" | "graphics"> & {
  readonly textLimited: boolean;
};

export type PdfRevision = {
  readonly [prefersCheckpoint]: (hash: A1Hash) => Effect.Effect<boolean>;
  readonly read: Effect.Effect<Uint8Array<ArrayBuffer>>;
  readonly byteLength: number;
  readonly digest: (
    hash: A1Hash,
    before: Uint8Array,
    after: Uint8Array,
  ) => Effect.Effect<Uint8Array, LocalError>;
  readonly fields: Effect.Effect<PdfCoreSignatureFields, LocalError>;
  readonly inspection: Effect.Effect<PdfInspection, LocalError>;
  readonly layout: (pageIndexes?: ReadonlyArray<number>) => Effect.Effect<PdfLayout, LocalError>;
  readonly signing: Effect.Effect<PdfCoreSigningSession, LocalError>;
  readonly append: (appendix: Uint8Array) => Effect.Effect<RevisionRef, LocalError>;
  readonly check: (
    appendix: Uint8Array,
    validate: (document: PdfCoreSigningVerificationSession) => Effect.Effect<void, LocalError>,
  ) => Effect.Effect<void, LocalError>;
};

export class PdfEngine extends Context.Service<
  PdfEngine,
  {
    readonly withRevision: <A, E, R>(
      revision: RevisionRef,
      use: (revision: PdfRevision) => Effect.Effect<A, E, R>,
    ) => Effect.Effect<A, E | LocalError, R>;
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

export const pdfEngineLayer = Layer.effectContext(
  Effect.gen(function* () {
    const documents = yield* Documents;
    const directCore = Option.getOrUndefined(yield* Effect.serviceOption(PdfCore));
    const tools =
      Option.getOrUndefined(yield* Effect.serviceOption(PdfCoreLoader)) ??
      (directCore === undefined ? undefined : Effect.succeed(directCore));
    const core = Option.getOrUndefined(yield* Effect.serviceOption(SigningPdfCore)) ?? tools;
    if (core === undefined) return yield* Effect.die("Missing the PDF signing core");
    const useTools: Effect.Effect<PdfCoreService, LocalError | PdfCoreError> =
      tools ?? Effect.failSync(() => new LocalError({ code: "operationUnavailable" }));
    const lock = (yield* Semaphore.make(1)).withPermits(1);
    const cache = yield* ScopedCache.makeWith({
      capacity: Infinity,
      lookup: Effect.fn("local.pdf.open")(function* (handle: Handle) {
        const source = yield* documents[loadRevision](handle);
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
        const append: PdfRevision["append"] = (appendix) =>
          documents[storeRevision](source, appendix);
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
          [prefersCheckpoint]: (hash: A1Hash) =>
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
      }),
    });

    const getDocument = (handle: Handle) =>
      ScopedCache.get(cache, handle).pipe(
        Effect.onError(() => ScopedCache.invalidate(cache, handle)),
      );

    const views = yield* ScopedCache.makeWith({
      capacity: Infinity,
      lookup: Effect.fn(function* (handle: Handle) {
        const source = yield* documents[loadSource](handle);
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
      const { parts, byteLength } = yield* documents[loadRevision](revision.handle);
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
          const revisions = yield* documents[storeDocuments](
            Arr.map(documentsOut, ({ bytes }) => bytes),
          );
          const overBudget = documentsOut.flatMap(({ overBudget: flagged }, index) =>
            flagged ? [index] : [],
          );
          return { revisions, overBudget };
        }),
      ).pipe(Effect.withSpan("local.pdf.split"));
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
    return Context.make(
      PdfEngine,
      PdfEngine.of({
        fitPdf: makeFitPdf(
          documents,
          (revision, targetMaxBytes, options) =>
            optimizeToTarget({ revision, targetMaxBytes, options }),
          split,
        ),
        withRevision: (revision, use) =>
          lock(
            documents.validate(revision).pipe(Effect.andThen(getDocument(revision.handle))),
          ).pipe(Effect.flatMap(use)),
        inspect: (handle) =>
          (tools === undefined
            ? lock(getDocument(handle).pipe(Effect.flatMap(({ inspection }) => inspection)))
            : tool("pdfInspectFailed", () =>
                getView(handle).pipe(Effect.flatMap(({ inspection }) => inspection)),
              )
          ).pipe(Effect.withSpan("local.pdf.inspect")),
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
              const [stored] = yield* documents[storeDocuments]([bytes]);
              return { revision: stored, stats };
            }),
          ).pipe(Effect.withSpan("local.pdf.optimize")),
        transform: (revision, steps, options = {}) =>
          tool("pdfTransformFailed", (backend) =>
            Effect.gen(function* () {
              const bytes = yield* backend.transform(
                yield* revisionBytes(revision),
                steps,
                options,
              );
              const [stored] = yield* documents[storeDocuments]([bytes]);
              return { revision: stored };
            }),
          ).pipe(Effect.withSpan("local.pdf.transform")),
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
          (effect) => lock(effect).pipe(Effect.withSpan("local.pdf.renderPage")),
        ),
        extractZip: Effect.fn("local.zip.extract")(function* (bytes, limits) {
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
        }),
      }),
    ).pipe(
      Context.add(
        Documents,
        Documents.of({
          ...documents,
          release: (handle) =>
            lock(
              documents
                .release(handle)
                .pipe(
                  Effect.andThen(ScopedCache.invalidate(cache, handle)),
                  Effect.andThen(ScopedCache.invalidate(views, handle)),
                  Effect.uninterruptible,
                ),
            ),
        }),
      ),
    );
  }),
);
