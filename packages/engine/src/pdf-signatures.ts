import { makeWithA1 } from "./scoped-pdf.js";
import { bindExternalSigner, ExternalSignerSchema } from "./cms/signer.js";
import type { ExternalSigner } from "./cms/signer.js";
import {
  SignatureTimestampSchema,
  makeTimestampRequester,
  timestampSignature,
} from "./cms/timestamp.js";
import type { SignatureTimestamp } from "./cms/timestamp.js";
import { validUpdateRange } from "./pdf-contents.js";
import { checkTimestampSha256Imprint } from "./cms/timestamp-imprint.js";
import { Codecs } from "./wasm/codecs.js";
import { PdfTools } from "./wasm/pdf-signing-core.js";
import type { PdfCoreService } from "./wasm/pdf-core.js";
import type { PdfCoreEditOperation } from "./wasm/tool-schemas.js";
import {
  MAX_PDF_CORE_SIGNATURE_CONTENTS,
  PdfCoreErrorCodeValue,
  PdfCoreValidationDataSchema,
} from "./wasm/config.js";
import type {
  PdfCoreError,
  PdfCoreNewSignatureFields,
  PdfCoreSignatureFields,
} from "./wasm/config.js";
import {
  Clock,
  Context,
  Effect,
  Exit,
  HashMap,
  Layer,
  Ref,
  Schema,
  Scope,
  Semaphore,
} from "effect";
import { Digest, SecureRandom, Signature } from "effect/crypto";
import { Hex } from "effect/encoding";
import { digestAlgorithm } from "./crypto/config.js";
import { A1Sessions, Documents } from "./engine.js";
import { A1Keys, PdfRevisions } from "./engine-internals.js";
import type { PdfRevision, SessionCertificate } from "./engine-internals.js";
import {
  A1SessionBinding,
  LocalError,
  PdfPreparationPolicy,
  PreparationId,
} from "./rpc-signing.js";
import type {
  A1OpenInput,
  A1Signer,
  PdfPreparation,
  PdfPrepareOptions,
  PdfValidationData,
  WorkerPrepareOptions,
  PdfReceipt,
  RevisionRef,
} from "./rpc-signing.js";
import { ComposeRuntime } from "./composition/runtime.js";
import { makeSignatureBadge } from "./signature-badge.js";
import { withRollback } from "./rpc-ownership.js";
import * as Traced from "./tracing.js";
export { makeSignatureBadge } from "./signature-badge.js";
import {
  signatoryMatches,
  signerFacts,
  stampRefusal,
  stampTextItems,
  stampVisibleText,
  stampTime,
} from "./stamp-facts.js";
import { makeIcpBrasilTrust } from "./stamp-trust.js";
import type { StampFacts } from "./stamp-facts.js";
import {
  padesPolicy,
  prepareLocal,
  signPrepared,
  cmsCause,
  signingFailure,
  prepareErrorCode,
  prewarmSigning,
} from "./signature-compute.js";
import { placementContextFrom } from "./placement.js";
import type { PlacementContext } from "./placement.js";
import { resolveSignaturePlacement } from "./signature-placement.js";
import type { PreparedSignature } from "./signature-compute.js";

const STAMP_FACTS_WINDOW = 10 * 60 * 1000;
const PREPARATION_WINDOW = 15 * 60 * 1000;

type PreparationAllocation = {
  readonly identity: symbol;
  readonly nonce: string;
  readonly reserve: (sizes: {
    readonly appendixBytes: number;
    readonly digestBytes: number;
    readonly preparedPayloadBytes: number;
    readonly previewBytes: number;
    readonly contentsCapacity: number;
  }) => Effect.Effect<void, LocalError>;
};

const PdfSigningInputSchema = Schema.Union([
  Schema.Struct({ session: A1SessionBinding }),
  Schema.Struct({ signer: ExternalSignerSchema }),
]);
export type PdfSigningInput = Omit<PdfPrepareOptions, "session" | "policy"> &
  typeof PdfSigningInputSchema.Type;
const PdfSigningOptionsSchema = Schema.Union([
  Schema.Struct({ policy: PdfPreparationPolicy.pick(["cades", "icpBrasilAdRbV11", "AD-RB"]) }),
  Schema.Struct({
    policy: PdfPreparationPolicy.pick(["AD-RT", "AD-RV", "AD-RA"]),
    timestamp: SignatureTimestampSchema,
  }),
]);
export type PdfSigningOptions = PdfSigningInput & typeof PdfSigningOptionsSchema.Type;

export class StampResolver extends Context.Service<
  StampResolver,
  (
    revision: RevisionRef,
    options: WorkerPrepareOptions,
    facts?: StampFacts,
    fields?: PdfCoreSignatureFields,
  ) => Effect.Effect<PdfPrepareOptions, LocalError>
>()("@signature-kit/engine/StampResolver") {}

export const stampResolverUnavailableLayer: Layer.Layer<StampResolver> = Layer.succeed(
  StampResolver,
  (_revision, options) => {
    const { appearance, rubric } = options;
    if (
      appearance.kind !== "stampConfig" &&
      (rubric === undefined ||
        rubric === false ||
        (typeof rubric === "object" && !("kind" in rubric)))
    )
      return Effect.succeed({
        ...options,
        appearance,
        rubric: rubric === false ? undefined : rubric,
      });
    return Effect.fail(new LocalError({ code: "operationUnavailable" }));
  },
);

export class PdfSignatures extends Context.Service<
  PdfSignatures,
  {
    readonly fields: (revision: RevisionRef) => Effect.Effect<PdfCoreSignatureFields, LocalError>;
    readonly placementContext: (
      revision: RevisionRef,
      pageIndexes?: ReadonlyArray<number>,
    ) => Effect.Effect<PlacementContext, LocalError>;
    readonly addFields: (
      revision: RevisionRef,
      fields: PdfCoreNewSignatureFields,
    ) => Effect.Effect<RevisionRef, LocalError>;
    readonly addRubricFields: (
      revision: RevisionRef,
      fields: PdfCoreNewSignatureFields,
    ) => Effect.Effect<RevisionRef, LocalError>;
    readonly addValidationData: (
      revision: RevisionRef,
      evidence: PdfValidationData & { readonly vriKey?: string },
    ) => Effect.Effect<RevisionRef, LocalError>;
    readonly prepareDocumentTimestamp: (
      revision: RevisionRef,
    ) => Effect.Effect<Uint8Array, LocalError>;
    readonly addDocumentTimestamp: (
      revision: RevisionRef,
      token: Uint8Array,
    ) => Effect.Effect<RevisionRef, LocalError>;
    readonly stampFacts: (
      session: A1SessionBinding | ExternalSigner,
    ) => Effect.Effect<StampFacts, LocalError>;
    readonly prepare: (
      revision: RevisionRef,
      options: PdfSigningOptions,
      allocation?: PreparationAllocation,
      rollback?: Scope.Scope,
    ) => Effect.Effect<PdfPreparation, LocalError>;
    readonly confirm: (
      preparationId: PreparationId,
      owner?: symbol,
      rollback?: Scope.Scope,
    ) => Effect.Effect<PdfReceipt, LocalError>;
    readonly release: (preparationId: PreparationId, owner?: symbol) => Effect.Effect<void>;
    readonly prewarm: Effect.Effect<void, LocalError>;
  }
>()("@signature-kit/engine/PdfSignatures") {}

type Preparation = {
  readonly binding: PdfPreparation["binding"];
  readonly external:
    | (Effect.Success<ReturnType<typeof bindExternalSigner>> &
        Pick<SessionCertificate, "committed">)
    | undefined;
  readonly timestamp: SignatureTimestamp | undefined;
  readonly source: PdfRevision;
  readonly prepared: PreparedSignature;
  readonly digest: Uint8Array;
  readonly signedAt: Date;
};

type TimestampRequester = Effect.Success<ReturnType<typeof makeTimestampRequester>>;

export class PdfTimestamps extends Context.Service<
  PdfTimestamps,
  { readonly request: TimestampRequester }
>()("@signature-kit/engine/PdfTimestamps") {}

type Entry = {
  readonly owner?: symbol | undefined;
  readonly lock: Semaphore.Semaphore;
  readonly state: Ref.Ref<Preparation | PdfReceipt | undefined>;
  readonly claims: Ref.Ref<number>;
  readonly holders: Ref.Ref<number>;
  readonly signed: Scope.Closeable;
};

const writeVri = Effect.fn(function* (
  core: PdfCoreService,
  source: PdfRevision,
  evidence: PdfValidationData,
  vriKey: string,
) {
  const bytes = yield* source.read;
  const { nextObjectNumber } = yield* core
    .document(bytes)
    .pipe(Effect.mapError(LocalError.fromPdfCore("validationDataFailed")));
  const target = { base: { kind: "catalog" }, path: ["DSS"] } as const;
  const groups = (
    [
      ["Certs", "Cert", evidence.certificates],
      ["OCSPs", "OCSP", evidence.ocsp],
      ["CRLs", "CRL", evidence.crls],
    ] as const
  ).filter(([, , entries]) => entries.length > 0);
  const items = groups.flatMap(([key, name, entries]) =>
    entries.map((data) => ({ key, name, data })),
  );
  const size = items.reduce((total, item) => total + item.data.length, 0);
  if (size > 8 * 1024 * 1024) return yield* new LocalError({ code: "validationDataFailed" });
  const values = items.map((_, index) => `${nextObjectNumber + index} 0 R`);
  const operations: PdfCoreEditOperation[] = [
    { op: "set", target, key: "Type", value: "/DSS" },
    ...items.flatMap((item, index): PdfCoreEditOperation[] => [
      {
        op: "setStream",
        ref: { number: nextObjectNumber + index, generation: 0 },
        dict: "<< >>",
        data: item.data,
        compress: true,
      },
      { op: "append", target, key: item.key, value: values[index] ?? "" },
    ]),
  ];
  const fields = groups.map(
    ([, name]) =>
      "/" + name + " [" + values.filter((_, index) => items[index]?.name === name).join(" ") + "]",
  );
  operations.push({
    op: "set",
    target: { base: target.base, path: ["DSS", "VRI"] },
    key: vriKey,
    value: "<< /Type /VRI " + fields.join(" ") + " >>",
  });
  const edited = yield* core
    .edit(bytes, operations, { mode: "incremental" })
    .pipe(Effect.mapError(LocalError.fromPdfCore("validationDataFailed")));
  return edited.subarray(bytes.length);
}, Traced.withSpan("local.pdf.writeVri"));

const rubricFieldsErrorCode: Partial<Record<PdfCoreError["code"], LocalError["code"]>> = {
  [PdfCoreErrorCodeValue.documentLocked]: "documentLocked",
  [PdfCoreErrorCodeValue.fieldAmbiguous]: "fieldAmbiguous",
  [PdfCoreErrorCodeValue.pageOutOfRange]: "invalidPageIndex",
  [PdfCoreErrorCodeValue.invalidOptions]: "placementRectOutsidePage",
};

const makePdfSignatures = (requestTimestamp: TimestampRequester | undefined) =>
  Effect.gen(function* () {
    const documents = yield* Documents;
    const sessions = yield* A1Sessions;
    const a1 = yield* A1Keys;
    const engine = yield* PdfRevisions;
    const tools = yield* PdfTools;
    const digester = yield* Digest.Digest;
    const codecs = yield* Codecs;
    const random = yield* SecureRandom.SecureRandom;
    const signature = yield* Signature.Signature;
    const bind = (signer: ExternalSigner) =>
      Schema.decodeUnknownEffect(ExternalSignerSchema)(signer).pipe(
        Effect.mapError(LocalError.fromSchemaIssue("keyImportFailed", "ExternalSigner")),
        Effect.andThen(bindExternalSigner(signer, digester, signature, codecs)),
        Effect.bind("committed", () =>
          Ref.make<WeakMap<object, Uint8Array> | undefined>(new WeakMap()),
        ),
        Effect.mapError(signingFailure),
      );
    const idDigest = (value: string) =>
      digester.digestHex(Digest.sha256, new TextEncoder().encode(value));
    const composeRuntime = yield* ComposeRuntime;
    const renderBadge = yield* makeSignatureBadge(composeRuntime);
    const icpBrasilChain = yield* makeIcpBrasilTrust({ codecs, signature });
    const entries = yield* Ref.make<HashMap.HashMap<PreparationId, Entry> | undefined>(
      HashMap.empty(),
    );
    yield* Effect.addFinalizer(() => Ref.set(entries, undefined));
    const discard = (preparationId: PreparationId, entry: Entry) =>
      Ref.update(entries, (active) => {
        if (active === undefined) return active;
        const found = HashMap.get(active, preparationId);
        return found._tag === "Some" && found.value === entry
          ? HashMap.remove(active, preparationId)
          : active;
      }).pipe(Effect.andThen(Ref.set(entry.state, undefined)));
    const releasePreparation = Effect.fn(function* (preparationId: PreparationId, owner?: symbol) {
      const current = yield* Ref.get(entries);
      if (current === undefined) return;
      const entry = HashMap.get(current, preparationId);
      if (entry._tag === "None" || entry.value.owner !== owner) return;
      yield* entry.value.lock.withPermit(
        discard(preparationId, entry.value).pipe(Effect.uninterruptible),
      );
    });
    const stored = (preparationId: PreparationId, entry: Entry) =>
      Effect.map(Ref.get(entries), (active) => {
        const found = active === undefined ? undefined : HashMap.get(active, preparationId);
        return found?._tag === "Some" && found.value === entry;
      });
    const claim = (preparationId: PreparationId, entry: Entry) =>
      entry.lock.withPermit(
        Effect.flatMap(stored(preparationId, entry), (present) =>
          present
            ? Effect.as(
                Ref.update(entry.claims, (count) => count + 1),
                true,
              )
            : Effect.succeed(false),
        ),
      );
    const unclaim = (preparationId: PreparationId, entry: Entry) =>
      entry.lock.withPermit(
        Effect.gen(function* () {
          if ((yield* Ref.updateAndGet(entry.claims, (count) => count - 1)) > 0) return;
          yield* discard(preparationId, entry);
        }),
      );
    const abandonReceipt = (preparationId: PreparationId, entry: Entry) =>
      Effect.gen(function* () {
        if ((yield* Ref.updateAndGet(entry.holders, (count) => count - 1)) > 0) return;
        yield* entry.lock.withPermit(
          Effect.gen(function* () {
            const state = yield* Ref.get(entry.state);
            if ((yield* Ref.get(entry.holders)) > 0) return;
            if (state !== undefined && !("receiptId" in state)) return;
            yield* discard(preparationId, entry);
            yield* Scope.close(entry.signed, Exit.void);
          }),
        );
      });
    const holdReceipt = (preparationId: PreparationId, entry: Entry, rollback: Scope.Scope) =>
      Ref.update(entry.holders, (count) => count + 1).pipe(
        Effect.andThen(Scope.addFinalizer(rollback, abandonReceipt(preparationId, entry))),
        Effect.uninterruptible,
      );
    const revise = (
      revision: RevisionRef,
      use: (
        source: PdfRevision,
        append: (appendix: Uint8Array) => Effect.Effect<RevisionRef, LocalError>,
      ) => Effect.Effect<RevisionRef, LocalError>,
    ) =>
      withRollback(undefined, (rollback) =>
        engine.withRevision(revision, (source) =>
          use(source, (appendix) => source.append(appendix, rollback)),
        ),
      );
    const prepareTimestamp = Effect.fn(function* (source: PdfRevision) {
      const signing = yield* source.signing;
      const prepared = yield* signing.prepareDocumentTimestamp.pipe(
        Effect.mapError(LocalError.fromPdfCore("documentTimestampFailed")),
      );
      if (!validUpdateRange(prepared, source.byteLength)) {
        return yield* new LocalError({ code: "documentTimestampFailed" });
      }
      const {
        appendix,
        byteRange: [, firstLength, secondStart],
      } = prepared;
      return yield* source.digest(
        "sha256",
        appendix.subarray(0, firstLength - source.byteLength),
        appendix.subarray(secondStart - source.byteLength),
      );
    });
    const prepareWith = Effect.fn(function* (
      revision: RevisionRef,
      options: PdfSigningOptions,
      allocation: PreparationAllocation | undefined,
      rollback: Scope.Scope,
    ) {
      const { field: requestedField, policy } = options;
      if (!Schema.is(PdfSigningOptionsSchema)(options))
        return yield* new LocalError({ code: "signFailed", cmsCode: "cms.POLICY_ERROR" });
      const timestamp = "timestamp" in options ? options.timestamp : undefined;
      if (timestamp !== undefined && requestTimestamp === undefined)
        return yield* new LocalError({ code: "operationUnavailable" });
      const external = "signer" in options ? yield* bind(options.signer) : undefined;
      const session =
        "signer" in options
          ? { sessionId: yield* random.uuidV4(), generation: 1 }
          : { sessionId: options.session.sessionId, generation: options.session.generation };
      const certificate = external ?? (yield* a1.certificate(session));
      const { profile } = certificate;
      if (options.signatory !== undefined && !signatoryMatches(options.signatory, profile)) {
        return yield* new LocalError({ code: "signatoryMismatch" });
      }
      const clock = yield* Clock.currentTimeMillis;
      const stamp = options.appearance.kind === "stamp" ? options.appearance : undefined;
      const now = new Date(stamp === undefined ? clock : stamp.signedAt.getTime());
      if (clock - now.getTime() > STAMP_FACTS_WINDOW || now.getTime() > clock) {
        return yield* new LocalError({ code: "stampTimeOutOfRange" });
      }
      const classified =
        stamp !== undefined || options.rubric !== undefined || options.appearance.kind === "badge";
      const facts = signerFacts(
        profile,
        now,
        classified && (yield* icpBrasilChain(certificate, now)),
      );
      if (stamp !== undefined || options.rubric !== undefined) {
        const marks = [
          ...(stamp === undefined ? [] : [{ pdf: stamp.pdf, requireName: true }]),
          ...(options.rubric?.marks ?? []).map(({ pdf }) => ({ pdf, requireName: false })),
        ];
        yield* Effect.forEach(
          marks,
          ({ pdf, requireName }) =>
            Effect.acquireUseRelease(
              documents.open(pdf),
              (opened) =>
                engine.withRevision(opened, ({ layout, visibleText }) =>
                  Effect.gen(function* () {
                    const { pages, text, textLimited } = yield* layout();
                    if (pages.length !== 1 || textLimited)
                      return yield* new LocalError({ code: "stampIdentityMismatch" });
                    const stampReason = stampRefusal(
                      [text.map(stampTextItems).join("\n"), stampVisibleText(yield* visibleText)],
                      facts,
                      stamp?.timeZone,
                      requireName,
                    );
                    if (stampReason !== undefined)
                      return yield* new LocalError({ code: "stampIdentityMismatch", stampReason });
                  }),
                ),
              (opened) => documents.release(opened.handle).pipe(Effect.ignore),
            ),
          { discard: true },
        );
      }
      yield* Effect.annotateCurrentSpan({
        byteLength: revision.byteLength,
        policy,
        holderKind: profile.holderKind,
      });
      return yield* engine.withRevision(revision, (source) =>
        Effect.gen(function* () {
          const holderLabel = {
            "e-cpf": "e-CPF",
            "e-cnpj": "e-CNPJ",
            other: external === undefined ? "A1" : "Digital",
          };
          const icpBrasil = padesPolicy(policy);
          const contentsCapacity =
            certificate.certificateDer.byteLength +
            certificate.chainDer.reduce((sum, der) => sum + der.byteLength, 0) +
            certificate.signatureBytes +
            (timestamp === undefined ? 0 : 32 * 1024) +
            (icpBrasil === undefined
              ? 0
              : icpBrasil.policyHash.byteLength +
                icpBrasil.policyUri.length +
                icpBrasil.policyOid.length) +
            1024;
          if (contentsCapacity > MAX_PDF_CORE_SIGNATURE_CONTENTS) {
            return yield* new LocalError({ code: "signatureTooLarge" });
          }

          const field = yield* resolveSignaturePlacement(source, requestedField);
          const resolvedOptions = {
            session,
            field,
            policy,
            appearance: options.appearance,
            reason: options.reason,
            location: options.location,
            docMdp: options.docMdp,
            rubric: options.rubric,
            signatory: options.signatory,
          };
          const sourceLength = source.byteLength;
          const key = `${revision.handle}/${yield* random.uuidV4()}`;
          const digestBytes = digestAlgorithm(certificate.hash).outputLength;
          const {
            widget,
            prepared,
            digest: preparedDigest,
          } = yield* prepareLocal(
            source,
            {
              options: resolvedOptions,
              defaultLines: [profile.subjectName, holderLabel[profile.holderKind], stampTime(now)],
              date: "D:" + now.toISOString().slice(0, 19).replace(/[-:T]/g, "") + "Z",
              ...(options.appearance.kind === "badge"
                ? { profile, signedAt: now, level: facts.level }
                : {}),
              ...(options.rubric === undefined ? {} : { rubricCaption: facts.name }),
              contentsCapacity,
              hash: (yield* source.prefersCheckpoint(certificate.hash))
                ? undefined
                : certificate.hash,
            },
            renderBadge,
            allocation === undefined
              ? undefined
              : (appendixBytes, payloadBytes) =>
                  allocation.reserve({
                    appendixBytes,
                    digestBytes,
                    previewBytes: sourceLength + appendixBytes,
                    preparedPayloadBytes: payloadBytes,
                    contentsCapacity,
                  }),
          );
          if (!validUpdateRange(prepared, sourceLength))
            return yield* new LocalError({ code: "pdfPrepareFailed" });
          const {
            appendix,
            byteRange: [, firstLength, secondStart],
          } = prepared;
          const digest =
            preparedDigest ??
            (yield* source.digest(
              certificate.hash,
              appendix.subarray(0, firstLength - sourceLength),
              appendix.subarray(secondStart - sourceLength),
            ));
          if (digest.byteLength !== digestBytes) {
            return yield* new LocalError({ code: "pdfPrepareFailed" });
          }
          return yield* Effect.gen(function* () {
            const previewRevision = yield* source.append(appendix, rollback);
            const binding = {
              certificateFingerprint: profile.fingerprintSha256,
              session,
              fieldName: field.name,
              policy,
            };
            const preparationId = PreparationId.make(
              yield* idDigest(
                JSON.stringify([
                  binding.certificateFingerprint,
                  session.generation,
                  ...(external === undefined &&
                  (policy === "cades" || policy === "icpBrasilAdRbV11")
                    ? []
                    : [key]),
                  field.kind === "create"
                    ? [field.kind, field.name, field.page, field.rect]
                    : [field.kind, field.name],
                  options.appearance.kind,
                  options.rubric?.name,
                  policy,
                  certificate.hash,
                  Hex.encode(digest),
                  ...(allocation === undefined ? [] : [allocation.nonce]),
                ]),
              ),
            );
            if (external === undefined) yield* sessions.validate(session);
            const entry: Entry = {
              owner: allocation?.identity,
              lock: yield* Semaphore.make(1),
              state: yield* Ref.make<Preparation | PdfReceipt | undefined>({
                binding,
                external,
                timestamp,
                source,
                prepared,
                digest,
                signedAt: now,
              }),
              claims: yield* Ref.make(1),
              holders: yield* Ref.make(0),
              signed: yield* Scope.make(),
            };
            const held: Effect.Effect<Entry | undefined> = Effect.gen(function* () {
              const owner = yield* Ref.modify(
                entries,
                (
                  current: HashMap.HashMap<PreparationId, Entry> | undefined,
                ): readonly [
                  Entry | undefined,
                  HashMap.HashMap<PreparationId, Entry> | undefined,
                ] => {
                  if (current === undefined) return [undefined, current];
                  const found = HashMap.get(current, preparationId);
                  return found._tag === "Some"
                    ? [found.value, current]
                    : [entry, HashMap.set(current, preparationId, entry)];
                },
              );
              if (owner === undefined || owner === entry) return owner;
              return (yield* claim(preparationId, owner)) ? owner : yield* held;
            });
            const claimed = yield* held;
            if (claimed === undefined) return yield* new LocalError({ code: "runtimeClosed" });
            yield* Scope.addFinalizer(rollback, unclaim(preparationId, claimed));
            return {
              preparationId,
              previewRevision,
              widget,
              binding: { ...binding, session: { ...session } },
              ...(stamp === undefined && options.rubric === undefined
                ? {}
                : { stampCheck: "textOnly" as const }),
            };
          }).pipe(Effect.uninterruptible);
        }),
      );
    }, Traced.withSpan("local.pdf.prepare"));
    const confirmWith = Effect.fn(function* (
      preparationId: PreparationId,
      owner: symbol | undefined,
      rollback: Scope.Scope,
    ) {
      const current = yield* Ref.get(entries);
      if (current === undefined) return yield* new LocalError({ code: "runtimeClosed" });
      const entry = HashMap.get(current, preparationId);
      if (entry._tag === "None" || entry.value.owner !== owner) {
        return yield* new LocalError({ code: "preparationUnknown" });
      }
      yield* holdReceipt(preparationId, entry.value, rollback);

      return yield* entry.value.lock.withPermit(
        Effect.gen(function* () {
          const preparation = yield* Ref.get(entry.value.state);
          if (preparation === undefined)
            return yield* new LocalError({ code: "preparationUnknown" });
          if ("receiptId" in preparation) {
            return {
              ...preparation,
              signedAt: new Date(preparation.signedAt),
              signedRevision: { ...preparation.signedRevision },
            };
          }
          const { binding, digest, prepared } = preparation;
          const { session, policy } = binding;
          const { external, timestamp } = preparation;
          const certificate = external ?? (yield* a1.certificate(session));
          const { signedAt } = preparation;
          const confirmedAt = yield* Clock.currentTimeMillis;
          if (
            signedAt > certificate.profile.notAfter ||
            confirmedAt > certificate.profile.notAfter.getTime()
          ) {
            return yield* new LocalError({ code: "certificateExpired" });
          }
          if (
            signedAt < certificate.profile.notBefore ||
            confirmedAt < certificate.profile.notBefore.getTime()
          ) {
            return yield* new LocalError({ code: "certificateNotYetValid" });
          }
          if (confirmedAt - signedAt.getTime() > PREPARATION_WINDOW) {
            return yield* new LocalError({ code: "preparationExpired" });
          }
          yield* Effect.annotateCurrentSpan({
            byteLength: preparation.source.byteLength + prepared.appendix.byteLength,
            policy,
            holderKind: certificate.profile.holderKind,
          });
          const requester = timestamp === undefined ? undefined : requestTimestamp;
          if (timestamp !== undefined && requester === undefined)
            return yield* new LocalError({ code: "operationUnavailable" });
          const signed = yield* signPrepared(
            preparation.source,
            { prepared, digest, signedAt, policy },
            yield* certificate.cms,
            (attributes) =>
              external === undefined
                ? a1.sign(session.sessionId, session.generation, attributes)
                : Effect.interruptible(external.sign(attributes, digest)).pipe(
                    Effect.flatMap(external.encode),
                  ),
            certificate.committed,
            timestamp === undefined || requester === undefined
              ? undefined
              : (cms) =>
                  Effect.interruptible(
                    timestampSignature(cms, timestamp, requester, codecs, digester),
                  ),
          ).pipe(Effect.mapError(signingFailure));
          if (external !== undefined || timestamp !== undefined) {
            const completedAt = yield* Clock.currentTimeMillis;
            if (completedAt > certificate.profile.notAfter.getTime())
              return yield* new LocalError({ code: "certificateExpired" });
            if (completedAt - signedAt.getTime() > PREPARATION_WINDOW)
              return yield* new LocalError({ code: "preparationExpired" });
          }
          const signedRevision = yield* preparation.source.append(signed, entry.value.signed);
          const receiptId = yield* idDigest(preparationId + signedRevision.handle);
          if (external === undefined)
            yield* sessions
              .validate(session)
              .pipe(
                Effect.onError(() => documents.release(signedRevision.handle).pipe(Effect.ignore)),
              );
          const receipt = {
            receiptId,
            preparationId,
            signedRevision,
            signedAt,
            certificateFingerprint: binding.certificateFingerprint,
            fieldName: binding.fieldName,
          };
          yield* Ref.set(entry.value.state, receipt);
          return {
            ...receipt,
            signedAt: new Date(signedAt),
            signedRevision: { ...signedRevision },
          };
        }).pipe(Effect.uninterruptible),
      );
    }, Traced.withSpan("local.pdf.confirm"));
    return PdfSignatures.of({
      fields: (revision) => engine.withRevision(revision, ({ fields }) => fields),
      placementContext: (revision, pageIndexes) =>
        engine.withRevision(revision, ({ fields, layout }) =>
          Effect.zipWith(layout(pageIndexes), fields, (inspection, found) =>
            placementContextFrom(inspection, found, {
              textPages: inspection.textLimited
                ? []
                : (pageIndexes ?? inspection.pages.map((_, index) => index)),
              textLimited: inspection.textLimited,
            }),
          ),
        ),
      addFields: (revision, fields) =>
        revise(revision, (source, append) =>
          source.signing.pipe(
            Effect.flatMap((signing) =>
              signing
                .addFields(fields)
                .pipe(
                  Effect.mapError(
                    ({ code }) => new LocalError({ code: prepareErrorCode(code), pdfCode: code }),
                  ),
                ),
            ),
            Effect.flatMap(append),
          ),
        ),
      addRubricFields: (revision, fields) =>
        revise(revision, (source, append) =>
          source.signing.pipe(
            Effect.flatMap((signing) =>
              signing.addRubricFields(fields).pipe(
                Effect.mapError(
                  ({ code }) =>
                    new LocalError({
                      code: rubricFieldsErrorCode[code] ?? "pdfPrepareFailed",
                      pdfCode: code,
                    }),
                ),
              ),
            ),
            Effect.flatMap(append),
          ),
        ),
      addValidationData: (revision, evidence) =>
        revise(revision, (source, append) =>
          Effect.gen(function* () {
            if (evidence.vriKey !== undefined) {
              const failed = () => new LocalError({ code: "validationDataFailed" });
              if (
                !/^[0-9A-F]{40}$/.test(evidence.vriKey) ||
                !Schema.is(PdfCoreValidationDataSchema)(evidence)
              )
                return yield* failed();
              if (tools._tag === "Unavailable")
                return yield* new LocalError({ code: "operationUnavailable" });
              const core = yield* tools.load.pipe(
                Effect.mapError(LocalError.fromPdfCore("validationDataFailed")),
              );
              return yield* append(yield* writeVri(core, source, evidence, evidence.vriKey));
            }
            const signing = yield* source.signing;
            const appendix = yield* signing
              .addValidationData(evidence)
              .pipe(Effect.mapError(LocalError.fromPdfCore("validationDataFailed")));
            return appendix.length === 0 ? revision : yield* append(appendix);
          }),
        ),
      prepareDocumentTimestamp: (revision) => engine.withRevision(revision, prepareTimestamp),
      addDocumentTimestamp: (revision, token) =>
        revise(revision, (source, append) =>
          Effect.gen(function* () {
            const der = new Uint8Array(token);
            const imprint = yield* prepareTimestamp(source);
            yield* checkTimestampSha256Imprint(der, imprint, codecs).pipe(
              Effect.mapError((error) =>
                error._tag === "CmsError"
                  ? new LocalError({ code: "documentTimestampFailed", ...cmsCause(error) })
                  : new LocalError({ code: "documentTimestampFailed", pdfCode: error.code }),
              ),
            );
            const signing = yield* source.signing;
            const appendix = yield* signing
              .addDocumentTimestamp(der)
              .pipe(Effect.mapError(LocalError.fromPdfCore("documentTimestampFailed")));
            return yield* append(appendix);
          }),
        ),
      stampFacts: Effect.fn(function* (session) {
        const certificate =
          "certificateDer" in session ? yield* bind(session) : yield* a1.certificate(session);
        const now = new Date(yield* Clock.currentTimeMillis);
        return signerFacts(certificate.profile, now, yield* icpBrasilChain(certificate, now));
      }, Traced.withSpan("local.pdf.stampFacts")),
      prepare: (revision, options, allocation, rollback) =>
        withRollback(rollback, (owned) => prepareWith(revision, options, allocation, owned)),
      confirm: (preparationId, owner, rollback) =>
        withRollback(rollback, (owned) => confirmWith(preparationId, owner, owned)),
      release: releasePreparation,
      prewarm: Effect.gen(function* () {
        yield* (composeRuntime.prewarmBadge ?? composeRuntime.fonts).pipe(
          Effect.mapError(
            ({ code }) => new LocalError({ code: "pdfPrepareFailed", composeCode: code }),
          ),
        );
        yield* prewarmSigning(documents, engine, renderBadge);
      }).pipe(Traced.withSpan("local.pdf.prewarm")),
    });
  });

export const pdfSignaturesLayer = Layer.effect(PdfSignatures, makePdfSignatures(undefined));

export const pdfTimestampSignaturesLayer = () =>
  Layer.effectContext(
    Effect.gen(function* () {
      const request = yield* makeTimestampRequester();
      return Context.make(PdfTimestamps, { request }).pipe(
        Context.add(PdfSignatures, yield* makePdfSignatures(request)),
      );
    }),
  );

export const withA1 = <A, E, R>(
  input: A1OpenInput,
  use: (signer: A1Signer) => Effect.Effect<A, E, R>,
) =>
  Effect.gen(function* () {
    const sessions = yield* A1Sessions;
    const keys = yield* A1Keys;
    const signatures = yield* PdfSignatures;
    const resolveStamp = yield* StampResolver;
    const documents = yield* Documents;
    return yield* makeWithA1(
      { withPermit: keys.exclusive },
      {
        release: documents.release,
        export: documents.export,
        open: (bytes, rollback) => documents.open(bytes, {}, rollback),
      },
      sessions,
      {
        confirm: signatures.confirm,
        release: signatures.release,
        prepare: (revision, options, rollback) =>
          resolveStamp(revision, options).pipe(
            Effect.flatMap((settings) =>
              signatures.prepare(revision, settings, undefined, rollback),
            ),
          ),
      },
    )(input, use);
  });
