import { prefersCheckpoint } from "./revision-hash.js";
import { checkTimestampSha256Imprint } from "./cms/timestamp-imprint.js";
import { Codecs } from "./wasm/codecs.js";
import { IcpBrasilPadesPolicy } from "./cms/icp-brasil.js";
import { MAX_PDF_CORE_SIGNATURE_CONTENTS } from "./wasm/config.js";
import type { PdfCoreNewSignatureFields, PdfCoreSignatureFields } from "./wasm/config.js";
import { Clock, Context, Effect, HashMap, Layer, Option, Ref, Semaphore } from "effect";
import { Digest, SecureRandom } from "effect/crypto";
import { Hex } from "effect/encoding";
import { digestAlgorithm } from "./crypto/config.js";
import { A1Sessions, Documents, PdfEngine } from "./engine.js";
import type { PdfRevision } from "./engine.js";
import { LocalError, PreparationId } from "./rpc-signing.js";
import type {
  A1SessionBinding,
  PdfPreparation,
  PdfPrepareOptions,
  PdfValidationData,
  PdfReceipt,
  RevisionRef,
} from "./rpc-signing.js";
import { ComposeRuntime } from "./composition/runtime.js";
import { signatoryMatches, signerFacts, stampTextIssue } from "./stamp-facts.js";
import type { StampFacts } from "./stamp-facts.js";
import { makeLocalCompute, prepareErrorCode } from "./signature-compute.js";
import { placementContextFrom } from "./placement.js";
import type { PlacementContext } from "./placement.js";
import { resolveSignaturePlacement } from "./signature-placement.js";
import type { SignComputeInput, SignatureComputeService } from "./signature-compute.js";

const PREPARED_HEADER_BYTES = 36;
const STAMP_FACTS_WINDOW = 10 * 60 * 1000;
const PREPARATION_WINDOW = 15 * 60 * 1000;
const PREWARM_SESSION = "00000000-0000-4000-8000-000000000000";
const prewarmPdf = (): Uint8Array => {
  const content = "q";
  const objects = [
    "<< /Type /Catalog /Pages 2 0 R >>",
    "<< /Type /Pages /Count 1 /Kids [4 0 R] >>",
    `<< /Length ${content.length} >>\nstream\n${content}\nendstream`,
    "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 240 120] /Contents 3 0 R /Resources << >> >>",
  ];
  let source = "%PDF-1.7\n";
  const offsets = objects.map((object, index) => {
    const offset = source.length;
    source += `${index + 1} 0 obj\n${object}\nendobj\n`;
    return String(offset).padStart(10, "0");
  });
  const xref = source.length;
  source += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  source += offsets.map((offset) => `${offset} 00000 n \n`).join("");
  source += `trailer\n<< /Root 1 0 R /Size ${objects.length + 1} >>\nstartxref\n${xref}\n%%EOF\n`;
  return new TextEncoder().encode(source);
};

type PreparationAllocation = {
  readonly identity: symbol;
  readonly nonce: string;
  readonly compute?: SignatureComputeService | undefined;
  readonly reserve: (sizes: {
    readonly appendixBytes: number;
    readonly digestBytes: number;
    readonly preparedPayloadBytes: number;
    readonly previewBytes: number;
    readonly contentsCapacity: number;
  }) => Effect.Effect<void, LocalError>;
};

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
    readonly addValidationData: (
      revision: RevisionRef,
      evidence: PdfValidationData,
    ) => Effect.Effect<RevisionRef, LocalError>;
    readonly prepareDocumentTimestamp: (
      revision: RevisionRef,
    ) => Effect.Effect<Uint8Array, LocalError>;
    readonly addDocumentTimestamp: (
      revision: RevisionRef,
      token: Uint8Array,
    ) => Effect.Effect<RevisionRef, LocalError>;
    readonly stampFacts: (session: A1SessionBinding) => Effect.Effect<StampFacts, LocalError>;
    readonly prepare: (
      revision: RevisionRef,
      options: PdfPrepareOptions,
      allocation?: PreparationAllocation,
    ) => Effect.Effect<PdfPreparation, LocalError>;
    readonly confirm: (
      preparationId: PreparationId,
      owner?: symbol,
    ) => Effect.Effect<PdfReceipt, LocalError>;
    readonly release: (preparationId: PreparationId, owner?: symbol) => Effect.Effect<void>;
    readonly prewarm: Effect.Effect<void, LocalError>;
  }
>()("@signature-kit/engine/PdfSignatures") {}

type Preparation = {
  readonly binding: PdfPreparation["binding"];
  readonly key: string;
  readonly source: PdfRevision;
  readonly compute: SignatureComputeService;
  readonly prepared: SignComputeInput["prepared"];
  readonly digest: Uint8Array;
  readonly signedAt: Date;
};

type Entry = {
  readonly owner?: symbol | undefined;
  readonly lock: Semaphore.Semaphore;
  readonly state: Ref.Ref<Preparation | PdfReceipt | undefined>;
};

export const pdfSignaturesLayer = Layer.effect(
  PdfSignatures,
  Effect.gen(function* () {
    const documents = yield* Documents;
    const a1 = yield* A1Sessions;
    const engine = yield* PdfEngine;
    const digester = yield* Digest.Digest;
    const codecs = yield* Codecs;
    const random = yield* SecureRandom.SecureRandom;
    const idDigest = (value: string) =>
      digester.digestHex(Digest.sha256, new TextEncoder().encode(value));
    const composeRuntime = Option.getOrUndefined(yield* Effect.serviceOption(ComposeRuntime));
    const local = yield* makeLocalCompute(a1, composeRuntime);
    const entries = yield* Ref.make<HashMap.HashMap<PreparationId, Entry> | undefined>(
      HashMap.empty(),
    );
    yield* Effect.addFinalizer(() => Ref.set(entries, undefined));
    const prepareTimestamp = Effect.fn(function* (source: PdfRevision) {
      const signing = yield* source.signing;
      const {
        appendix,
        byteRange: [start, firstLength, secondStart, secondLength],
        contentsStart,
        contentsEnd,
      } = yield* signing.prepareDocumentTimestamp.pipe(
        Effect.mapError(
          ({ code }) => new LocalError({ code: "documentTimestampFailed", pdfCode: code }),
        ),
      );
      if (
        start !== 0 ||
        contentsStart <= source.byteLength ||
        contentsEnd <= contentsStart ||
        firstLength !== contentsStart - 1 ||
        secondStart !== contentsEnd + 1 ||
        secondStart + secondLength !== source.byteLength + appendix.byteLength
      ) {
        return yield* new LocalError({ code: "documentTimestampFailed" });
      }
      return yield* source.digest(
        "sha256",
        appendix.subarray(0, firstLength - source.byteLength),
        appendix.subarray(secondStart - source.byteLength),
      );
    });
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
        engine.withRevision(revision, (source) =>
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
            Effect.flatMap((appendix) => source.append(appendix)),
          ),
        ),
      addValidationData: (revision, evidence) =>
        engine.withRevision(revision, (source) =>
          Effect.gen(function* () {
            const signing = yield* source.signing;
            const appendix = yield* signing
              .addValidationData(evidence)
              .pipe(
                Effect.mapError(
                  ({ code }) => new LocalError({ code: "validationDataFailed", pdfCode: code }),
                ),
              );
            return appendix.length === 0 ? revision : yield* source.append(appendix);
          }),
        ),
      prepareDocumentTimestamp: (revision) => engine.withRevision(revision, prepareTimestamp),
      addDocumentTimestamp: (revision, token) =>
        engine.withRevision(revision, (source) =>
          Effect.gen(function* () {
            const der = new Uint8Array(token);
            const imprint = yield* prepareTimestamp(source);
            yield* checkTimestampSha256Imprint(der, imprint, codecs).pipe(
              Effect.mapError(() => new LocalError({ code: "documentTimestampFailed" })),
            );
            const signing = yield* source.signing;
            const appendix = yield* signing
              .addDocumentTimestamp(der)
              .pipe(
                Effect.mapError(
                  ({ code }) => new LocalError({ code: "documentTimestampFailed", pdfCode: code }),
                ),
              );
            return yield* source.append(appendix);
          }),
        ),
      stampFacts: Effect.fn("local.pdf.stampFacts")(function* (session) {
        const { profile } = yield* a1.certificate(session);
        return signerFacts(profile, new Date(yield* Clock.currentTimeMillis));
      }),
      prepare: Effect.fn("local.pdf.prepare")(function* (revision, options, allocation) {
        const { session, field: requestedField, policy } = options;
        const certificate = yield* a1.certificate(session);
        const { profile } = certificate;
        if (options.signatory !== undefined && !signatoryMatches(options.signatory, profile)) {
          return yield* new LocalError({ code: "signatoryMismatch" });
        }
        const clock = yield* Clock.currentTimeMillis;
        const stamp = options.appearance.kind === "stamp" ? options.appearance : undefined;
        const now = stamp === undefined ? new Date(clock) : stamp.signedAt;
        if (clock - now.getTime() > STAMP_FACTS_WINDOW || now.getTime() > clock) {
          return yield* new LocalError({ code: "stampTimeOutOfRange" });
        }
        const facts = signerFacts(profile, now);
        if (stamp !== undefined || options.rubric !== undefined) {
          const marks = [
            ...(stamp === undefined ? [] : [{ pdf: stamp.pdf, requireName: true }]),
            ...(options.rubric?.marks ?? []).map(({ pdf }) => ({ pdf, requireName: false })),
          ];
          yield* Effect.forEach(
            marks,
            ({ pdf, requireName }) =>
              Effect.acquireUseRelease(
                documents.open(pdf, false),
                (opened) =>
                  engine.withRevision(opened, ({ layout }) =>
                    Effect.flatMap(layout(), ({ pages, text, textLimited }) =>
                      pages.length === 1 &&
                      !textLimited &&
                      stampTextIssue(
                        text.map((page) => page.text).join(" "),
                        facts,
                        stamp?.timeZone,
                        requireName,
                      ) === undefined
                        ? Effect.void
                        : Effect.fail(new LocalError({ code: "stampIdentityMismatch" })),
                    ),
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
            const holderLabel = { "e-cpf": "e-CPF", "e-cnpj": "e-CNPJ", other: "A1" };
            const icpBrasil =
              policy === "icpBrasilAdRbV11" ? IcpBrasilPadesPolicy.adRbV11 : undefined;
            const contentsCapacity =
              certificate.certificateDer.byteLength +
              certificate.chainDer.reduce((sum, der) => sum + der.byteLength, 0) +
              certificate.signatureBytes +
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
            const resolvedOptions = { ...options, field };
            const sourceLength = source.byteLength;
            const compute = allocation?.compute ?? local;
            const key = `${revision.handle}/${yield* random.uuidV4()}`;
            const { widget, prepared } = yield* compute
              .prepare(
                { key, revision: source },
                {
                  options: resolvedOptions,
                  defaultLines: [
                    profile.subjectName,
                    holderLabel[profile.holderKind],
                    now.toISOString().slice(0, 10),
                  ],
                  date: "D:" + now.toISOString().slice(0, 19).replace(/[-:T]/g, "") + "Z",
                  ...(options.appearance.kind === "badge" ? { profile, signedAt: now } : {}),
                  ...(options.rubric === undefined ? {} : { rubricCaption: facts.name }),
                  contentsCapacity,
                  hash: source[prefersCheckpoint] ? undefined : certificate.hash,
                },
              )
              .pipe(
                Effect.tap(({ prepared: { appendix } }) =>
                  allocation === undefined
                    ? Effect.void
                    : allocation.reserve({
                        appendixBytes: appendix.byteLength,
                        digestBytes: digestAlgorithm(certificate.hash).outputLength,
                        previewBytes: sourceLength + appendix.byteLength,
                        preparedPayloadBytes: appendix.byteLength + PREPARED_HEADER_BYTES,
                        contentsCapacity,
                      }),
                ),
                Effect.onError(() => compute.release(key)),
              );
            const { appendix, byteRange, contentsStart, contentsEnd } = prepared;
            const [start, firstLength, secondStart, secondLength] = byteRange;
            if (
              start !== 0 ||
              contentsStart <= sourceLength ||
              contentsEnd <= contentsStart ||
              firstLength !== contentsStart - 1 ||
              secondStart !== contentsEnd + 1 ||
              secondStart + secondLength !== sourceLength + appendix.byteLength
            )
              return yield* new LocalError({ code: "pdfPrepareFailed" });
            const digest =
              prepared.digest ??
              (yield* source.digest(
                certificate.hash,
                appendix.subarray(0, firstLength - sourceLength),
                appendix.subarray(secondStart - sourceLength),
              ));
            if (digest.byteLength !== digestAlgorithm(certificate.hash).outputLength) {
              return yield* new LocalError({ code: "pdfPrepareFailed" });
            }
            return yield* Effect.gen(function* () {
              const previewRevision = yield* source.append(appendix);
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
              yield* a1
                .validate(session)
                .pipe(
                  Effect.onError(() =>
                    documents.release(previewRevision.handle).pipe(Effect.ignore),
                  ),
                );
              const entry = {
                owner: allocation?.identity,
                lock: yield* Semaphore.make(1),
                state: yield* Ref.make<Preparation | PdfReceipt | undefined>({
                  binding,
                  key,
                  source,
                  compute,
                  prepared,
                  digest,
                  signedAt: now,
                }),
              };
              const stored = yield* Ref.modify(entries, (current) =>
                current === undefined
                  ? [false, current]
                  : [
                      true,
                      HashMap.has(current, preparationId)
                        ? current
                        : HashMap.set(current, preparationId, entry),
                    ],
              );
              if (!stored) {
                yield* documents.release(previewRevision.handle).pipe(Effect.ignore);
                return yield* new LocalError({ code: "runtimeClosed" });
              }
              return {
                preparationId,
                previewRevision,
                widget,
                binding: { ...binding, session: { ...session } },
              };
            }).pipe(Effect.uninterruptible);
          }),
        );
      }),
      confirm: Effect.fn("local.pdf.confirm")(function* (preparationId, owner) {
        const current = yield* Ref.get(entries);
        if (current === undefined) return yield* new LocalError({ code: "runtimeClosed" });
        const entry = HashMap.get(current, preparationId);
        if (entry._tag === "None" || entry.value.owner !== owner) {
          return yield* new LocalError({ code: "preparationUnknown" });
        }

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
            const certificate = yield* a1.certificate(session);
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
            const signed = yield* preparation.compute.sign(
              { key: preparation.key, revision: preparation.source },
              { session, policy, signedAt, digest, prepared },
            );
            const signedRevision = yield* preparation.source.append(signed);
            const receiptId = yield* idDigest(preparationId + signedRevision.handle);
            yield* a1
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
            yield* preparation.compute.release(preparation.key);
            return {
              ...receipt,
              signedAt: new Date(signedAt),
              signedRevision: { ...signedRevision },
            };
          }).pipe(Effect.uninterruptible),
        );
      }),
      release: Effect.fn(function* (preparationId, owner) {
        const current = yield* Ref.get(entries);
        if (current === undefined) return;
        const entry = HashMap.get(current, preparationId);
        if (entry._tag === "None" || entry.value.owner !== owner) return;
        yield* entry.value.lock.withPermit(
          Effect.gen(function* () {
            yield* Ref.update(entries, (active) => {
              if (active === undefined) return active;
              const stored = HashMap.get(active, preparationId);
              return stored._tag === "Some" && stored.value === entry.value
                ? HashMap.remove(active, preparationId)
                : active;
            });
            const state = yield* Ref.getAndSet(entry.value.state, undefined);
            if (state !== undefined && "compute" in state) yield* state.compute.release(state.key);
          }).pipe(Effect.uninterruptible),
        );
      }),
      prewarm: Effect.gen(function* () {
        if (composeRuntime !== undefined) {
          yield* (composeRuntime.prewarmBadge ?? composeRuntime.fonts).pipe(
            Effect.mapError(() => new LocalError({ code: "pdfPrepareFailed" })),
          );
        }
        const pdf = prewarmPdf();
        yield* Effect.acquireUseRelease(
          documents.open(pdf),
          (revision) =>
            engine.withRevision(revision, (source) =>
              Effect.gen(function* () {
                const { prepared } = yield* local.prepare(
                  { key: revision.handle, revision: source },
                  {
                    options: {
                      session: { sessionId: PREWARM_SESSION, generation: 1 },
                      field: { kind: "create", name: "Prewarm", page: 0, rect: [12, 12, 132, 60] },
                      appearance: { kind: "visible" },
                      policy: "cades",
                    },
                    defaultLines: ["Prewarm", "e-CPF", "2026-01-01"],
                    date: "D:20260101000000Z",
                    contentsCapacity: 4096,
                    hash: "sha256",
                  },
                );
                const { appendix, digest } = prepared;
                if (digest?.byteLength !== 32) {
                  return yield* new LocalError({ code: "pdfPrepareFailed" });
                }
                yield* source.check(appendix, (document) =>
                  document.signatures("verification").pipe(
                    Effect.andThen(document.changes(source.byteLength)),
                    Effect.mapError(() => new LocalError({ code: "pdfPrepareFailed" })),
                    Effect.asVoid,
                  ),
                );
              }),
            ),
          (revision) => documents.release(revision.handle).pipe(Effect.ignore),
        );
      }).pipe(Effect.withSpan("local.pdf.prewarm")),
    });
  }),
);
