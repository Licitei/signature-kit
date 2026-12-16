import {
  Cache,
  Clock,
  Context,
  Duration,
  Effect,
  Exit,
  Layer,
  Match,
  Option,
  Result,
  Schema,
} from "effect";
import { Digest, Signature } from "effect/crypto";
import { LOOKUP_CEILING_MILLIS, makeRevocationCaches } from "./validation/resolve-revocation.js";
import { decide } from "./validation/decisions.js";
import { Documents } from "./engine.js";
import { DocumentStore, PdfRevisions } from "./engine-internals.js";
import {
  contentEvidence,
  hasNonWhitespaceFrom,
  pdfDocumentFaultCodes,
  readVerification,
} from "./verification-evidence.js";
import type { VerificationServices } from "./verification-evidence.js";
import type { RevisionBytes } from "./revision-hash.js";
import type { LocalError, LocalErrorCode, RevisionRef } from "./rpc.js";
import { EvidenceFetcher } from "./validation/evidence-fetcher.js";
import { icpBrasilTrustStoreSource } from "./validation/icp-brasil-roots.js";
import {
  ValidationError,
  ValidationOptionsSchema,
  VALIDATION_REPORT_VERSION,
} from "./validation/report.js";
import type {
  RevisionEvent,
  SignatureValidation,
  ValidationCode,
  ValidationMode,
  ValidationOptions,
  ValidationReport,
  ValidationRevision,
} from "./validation/report.js";
import { codecsUnavailable, fetchOnline, makeCertificates } from "./validation/online-evidence.js";
import type { FetchedEvidence, Network } from "./validation/online-evidence.js";
import {
  loadTrustStore,
  TrustStore,
  trustStoreLayer,
  TrustStoreSource,
} from "./validation/trust-store.js";
import { NetworkPolicyOptionsSchema } from "./network-policy.js";
import { matchVerificationLink, parseVerificationLink } from "./verification-link.js";
import { Codecs } from "./wasm/codecs.js";
import { PdfCoreErrorCodeValue } from "./wasm/config.js";
import type { PdfCoreRevisionChanges } from "./wasm/config.js";
import {
  DEFAULT_TIMEOUT,
  DEFAULT_MAX_FETCHES,
  issue,
  changeCategory,
  signatureReport,
} from "./validation/signature-report.js";
import type { TrustIndex } from "./validation/signature-report.js";
import * as Traced from "./tracing.js";

export * from "./validation/report.js";
export { TrustStore, trustStoreLayer, loadTrustStore };
export type { TrustAnchor, TrustStoreData } from "./validation/trust-store.js";
export { decodedTrustStoreLayer } from "./validation/trust-store.js";
export { TrustStoreSource };
export { icpBrasilTrustStoreSource };

export const icpBrasilTrustStoreLayer = trustStoreLayer(icpBrasilTrustStoreSource);

export const ValidationRuntimeOptionsSchema = Schema.Struct({
  trustStore: Schema.optional(TrustStoreSource),
  network: Schema.optional(NetworkPolicyOptionsSchema),
});
export type ValidationRuntimeOptions = typeof ValidationRuntimeOptionsSchema.Type;

const revisionTimeline = (
  revisions: ReadonlyArray<number>,
  changes: PdfCoreRevisionChanges | undefined,
  signatures: ReadonlyArray<SignatureValidation>,
): ValidationRevision[] => {
  const forbidden = new Set(
    signatures.flatMap(({ modifications }) =>
      modifications.changes
        .filter(({ permitted }) => !permitted)
        .map(({ revisionIndex }) => revisionIndex),
    ),
  );
  return revisions.map((end, index) => {
    const events: RevisionEvent[] = [];
    if (index === 0) events.push({ kind: "original", count: 1 });
    for (const signature of signatures) {
      if (signature.coverage.revisionEnd === end) {
        events.push({
          kind: signature.kind === "documentTimestamp" ? "documentTimestamp" : "signature",
          signatureIndex: signature.index,
          count: 1,
        });
      }
    }
    const counts = new Map<RevisionEvent["kind"], number>();
    for (const change of changes?.changes ?? []) {
      if (change.revisionEnd !== end) continue;
      const category = changeCategory(change.kind);
      const kind = Match.value(category).pipe(
        Match.withReturnType<RevisionEvent["kind"] | undefined>(),
        Match.whenOr("signature", "documentTimestamp", () => undefined),
        Match.when("signatureField", () => "fields"),
        Match.when("rubric", () => "rubric"),
        Match.when("formFill", () => "formFill"),
        Match.when("annotation", () => "annotation"),
        Match.when("validationData", () => "validationData"),
        Match.when("pageContent", () => "pageContent"),
        Match.whenOr("metadata", "unknown", () => "unknown"),
        Match.exhaustive,
      );
      if (kind !== undefined) counts.set(kind, (counts.get(kind) ?? 0) + 1);
    }
    for (const [kind, count] of counts) events.push({ kind, count });
    return { index, end, events, permitted: !forbidden.has(index) };
  });
};

const unreadableCodes: ReadonlySet<LocalErrorCode> = new Set([
  "pdfReadFailed",
  "pdfInspectFailed",
  "pdfRenderFailed",
]);

const isDocumentFault = (error: LocalError) =>
  unreadableCodes.has(error.code) &&
  (error.pdfCode === undefined || pdfDocumentFaultCodes.has(error.pdfCode));

const unreadableReport = (
  sha256: string,
  byteLength: number,
  validatedAt: Date,
  mode: ValidationMode,
  store: TrustStore["Service"],
  cause: LocalError,
): ValidationReport => {
  const issues = [
    issue(
      cause.pdfCode === PdfCoreErrorCodeValue.encryptedPdf
        ? "encryptedDocument"
        : "unreadableDocument",
    ),
  ];
  return {
    format: "signature-kit/validation-report",
    version: VALIDATION_REPORT_VERSION,
    document: { sha256, byteLength, revisionCount: 0 },
    validatedAt,
    mode,
    trustStore: { id: store.id, version: store.version },
    verdict: decide(issues, "signatureIntact"),
    signatures: [],
    revisions: [],
    issues,
  };
};

const validatePdf = Effect.fn(function* (
  document: Uint8Array | RevisionBytes,
  source: Effect.Effect<Parameters<typeof readVerification>[0], LocalError>,
  input: unknown,
  services: VerificationServices,
  trustIndex: Effect.Effect<TrustIndex, LocalError | ValidationError>,
  store: TrustStore["Service"],
  network: Omit<Network, "timeout" | "hosts"> | undefined,
) {
  const options = yield* Schema.decodeUnknownEffect(ValidationOptionsSchema)(input).pipe(
    Effect.mapError(
      (cause) => new ValidationError({ code: "invalidOptions", issueMessage: String(cause) }),
    ),
  );
  if (options.mode === "online" && network === undefined) {
    return yield* new ValidationError({ code: "networkUnavailable" });
  }
  const validatedAt = new Date(options.at?.getTime() ?? (yield* Clock.currentTimeMillis));
  const { byteLength } = document;
  const revision = ArrayBuffer.isView(document)
    ? {
        parts: [document],
        hash: { digest: services.digest.digestHex(Digest.sha256, document), checkpoint: undefined },
      }
    : document;
  const {
    parts,
    hash: { digest, checkpoint },
  } = revision;
  const sha256 = yield* digest;
  const signing = yield* Effect.result(source);
  if (Result.isFailure(signing)) {
    if (!isDocumentFault(signing.failure)) return yield* signing.failure;
    return unreadableReport(sha256, byteLength, validatedAt, options.mode, store, signing.failure);
  }
  const { roots, anchorDigests, anchorSubjects } = yield* trustIndex;
  const certificates = yield* makeCertificates(services.codecs, services.digest);
  const verifyOptions = { trust: roots, tsaTrust: roots, at: validatedAt };
  const first = yield* readVerification(
    signing.success,
    services,
    parts,
    verifyOptions,
    checkpoint,
  ).pipe(Effect.result);
  if (Result.isFailure(first)) {
    if (!isDocumentFault(first.failure)) return yield* first.failure;
    return unreadableReport(sha256, byteLength, validatedAt, options.mode, store, first.failure);
  }
  const readOnline = Effect.fnUntraced(function* () {
    if (options.mode !== "online" || network === undefined) {
      return { pass: first.success, fetched: undefined };
    }
    const { timeout, hosts, maxFetches } = options.network;
    const policy = { ...network, timeout: timeout ?? DEFAULT_TIMEOUT, hosts };
    const initial = yield* fetchOnline(
      policy,
      services,
      certificates,
      first.success.evidence,
      maxFetches ?? DEFAULT_MAX_FETCHES,
      validatedAt,
    );
    if (initial.certificates.length === 0) {
      return { pass: first.success, fetched: initial };
    }
    const second = yield* readVerification(
      signing.success,
      services,
      parts,
      verifyOptions,
      checkpoint,
      {
        certificates: initial.certificates,
        ocsp: [],
        crls: [],
      },
    ).pipe(Effect.result);
    if (Result.isFailure(second)) {
      if (!isDocumentFault(second.failure)) return yield* second.failure;
      return {
        pass: first.success,
        fetched: { ...initial, certificates: [], unusable: true },
      };
    }
    const more = yield* fetchOnline(
      policy,
      services,
      certificates,
      second.success.evidence,
      initial.remaining,
      validatedAt,
    );
    const merged: FetchedEvidence = {
      certificates: initial.certificates,
      ocsp: [...initial.ocsp, ...more.ocsp],
      crls: [...initial.crls, ...more.crls],
      failures: new Set([...initial.failures, ...more.failures]),
      unusable: initial.unusable || more.unusable,
      fetchedAt: more.fetchedAt,
      remaining: more.remaining,
    };
    return { pass: second.success, fetched: merged };
  });
  const { pass, fetched } = yield* readOnline();
  const revisions = pass.revisions;
  const firstEnd = revisions[0];
  const allChanges =
    firstEnd === undefined
      ? undefined
      : Option.getOrUndefined(yield* contentEvidence(signing.success.changes(firstEnd)));
  const fieldNames = pass.fields.fields.map(({ name }) => name);
  const signatures = yield* Effect.forEach(pass.signatures, (verification, index) =>
    signatureReport(
      {
        index,
        parts,
        byteLength,
        sha256,
        verification,
        evidence: pass.evidence[index],
        embeddedPath: first.success.evidence[index]?.certificatePath ?? [],
        changes: pass.changes[index],
        fields: pass.fields,
        fieldNames,
        revisions,
        validatedAt,
        anchorDigests,
        anchorSubjects,
        verifiedTimestamps: pass.verifiedTimestamps,
        fetched,
        certificates,
      },
      services,
    ),
  );
  const documentIssues: ValidationCode[] = [];
  const signed = signatures.filter(({ kind }) => kind === "signature");
  if (signed.length === 0) documentIssues.push("noSignatures");
  if (fetched?.unusable === true) documentIssues.push("fetchedEvidenceUnusable");
  const lastEnd = revisions.at(-1) ?? 0;
  if (signatures.length > 0 && hasNonWhitespaceFrom(parts, lastEnd)) {
    documentIssues.push("trailingBytes");
  }
  if (signatures.some(({ modifications }) => modifications.status === "forbidden")) {
    documentIssues.push("modifiedAfterSigning");
  }
  if (
    signatures.some(
      ({ kind, verdict }) => kind === "documentTimestamp" && verdict.indication !== "TOTAL-PASSED",
    )
  ) {
    documentIssues.push("documentTimestampInvalid");
  }
  const issues = [...new Set(documentIssues)].map(issue);
  const signatureIssues = signed.flatMap(({ verdict }) =>
    verdict.status === "valid" ? [] : [issue(verdict.reason)],
  );
  const verdict = decide([...issues, ...signatureIssues], "signatureIntact");
  return {
    format: "signature-kit/validation-report",
    version: VALIDATION_REPORT_VERSION,
    document: { sha256, byteLength, revisionCount: revisions.length },
    validatedAt,
    mode: options.mode,
    trustStore: { id: store.id, version: store.version },
    verdict,
    signatures:
      verdict.indication === "TOTAL-PASSED" && !documentIssues.includes("documentTimestampInvalid")
        ? signatures
        : signatures.map(({ legalLevel: _level, ...signature }) => signature),
    revisions: revisionTimeline(revisions, allChanges, signatures),
    issues,
  } satisfies ValidationReport;
}, Traced.withSpan("validation.validate"));

export class DocumentValidation extends Context.Service<
  DocumentValidation,
  {
    readonly validate: (
      revision: RevisionRef,
      options: ValidationOptions,
    ) => Effect.Effect<ValidationReport, ValidationError | LocalError>;
    readonly validateBytes: (
      pdf: Uint8Array,
      options: ValidationOptions,
    ) => Effect.Effect<ValidationReport, ValidationError | LocalError>;
  }
>()("@signature-kit/engine/DocumentValidation") {}

const embeddedAnchorDigests: ReadonlySet<string> = new Set(
  icpBrasilTrustStoreSource.anchors.map(({ sha256 }) => sha256),
);

const makeDocumentValidation = (fetcher: EvidenceFetcher["Service"] | undefined) =>
  Effect.gen(function* () {
    const documents = yield* Documents;
    const engine = yield* PdfRevisions;
    const documentStore = yield* DocumentStore;
    const store = yield* TrustStore;
    const services = {
      codecs: yield* Codecs,
      digest: yield* Digest.Digest,
      signature: yield* Signature.Signature,
    };
    const trustIndex = yield* Effect.cachedWithTTL(
      Effect.gen(function* () {
        const roots = store.anchors.map(({ certificate }) => certificate);
        const anchorDigests = new Map(store.anchors.map((anchor) => [anchor.sha256, anchor]));
        const subjects = yield* Effect.forEach(store.anchors, ({ id, certificate, sha256 }) =>
          services.codecs.certificate(certificate).pipe(
            Effect.map(({ subject }) => subject.raw),
            Effect.catchTags({
              CertificateError: (cause) =>
                embeddedAnchorDigests.has(sha256)
                  ? Effect.die(`Trust anchor ${id} is not a decodable X.509 certificate.`)
                  : Effect.fail(
                      new ValidationError({
                        code: "invalidTrustAnchor",
                        issueMessage: `Trust anchor ${id}: ${cause.code}`,
                      }),
                    ),
              PdfCoreError: (error) => Effect.fail(codecsUnavailable(error)),
            }),
          ),
        );
        return {
          store,
          roots,
          anchorDigests,
          anchorSubjects: new Set(subjects),
        } satisfies TrustIndex;
      }),
      (exit) => (Exit.isSuccess(exit) ? Duration.infinity : Duration.zero),
    );
    const network =
      fetcher === undefined
        ? undefined
        : {
            ...(yield* makeRevocationCaches(fetcher)),
            issuers: yield* Cache.makeWith(
              ({ url }: { readonly url: string }) =>
                fetcher.certificate(url, LOOKUP_CEILING_MILLIS),
              {
                capacity: 64,
                timeToLive: (exit) => (exit._tag === "Success" ? Duration.hours(1) : Duration.zero),
              },
            ),
          };
    const validate = Effect.fn(function* (revision: RevisionRef, options: ValidationOptions) {
      const inspect = (bytes: RevisionBytes, source: Parameters<typeof validatePdf>[1]) =>
        validatePdf(bytes, source, options, services, trustIndex, store, network);
      return yield* engine
        .withRevision(revision, (source) => inspect(source, source.signing))
        .pipe(
          Effect.catchIf(
            (error): error is LocalError => error._tag === "LocalError" && isDocumentFault(error),
            (error) =>
              documentStore
                .loadRevision(revision.handle)
                .pipe(Effect.flatMap((bytes) => inspect(bytes, Effect.fail(error)))),
          ),
        );
    }, Traced.withSpan("validation.document"));
    return DocumentValidation.of({
      validate,
      validateBytes: (pdf, options) =>
        Effect.acquireUseRelease(
          documents.open(pdf).pipe(Effect.result),
          (revision) =>
            Result.isSuccess(revision)
              ? validate(revision.success, options)
              : validatePdf(
                  pdf,
                  Effect.fail(revision.failure),
                  options,
                  services,
                  trustIndex,
                  store,
                  network,
                ),
          (revision) =>
            Result.isSuccess(revision)
              ? documents.release(revision.success.handle).pipe(Effect.ignore)
              : Effect.void,
        ),
    });
  });

export const documentValidationLayer = Layer.effect(
  DocumentValidation,
  Effect.gen(function* () {
    return yield* makeDocumentValidation(yield* EvidenceFetcher);
  }),
);

export const offlineDocumentValidationLayer = Layer.effect(
  DocumentValidation,
  makeDocumentValidation(undefined),
);

export const validateDocument = Effect.fn(function* (pdf: Uint8Array, options: ValidationOptions) {
  return yield* (yield* DocumentValidation).validateBytes(pdf, options);
}, Traced.withSpan("validation.validateDocument"));

export const signedRevision = Effect.fn(function* (
  pdf: Uint8Array,
  report: ValidationReport,
  signatureIndex: number,
) {
  const sha256 = yield* (yield* Digest.Digest).digestHex(Digest.sha256, pdf);
  if (sha256 !== report.document.sha256) {
    return yield* new ValidationError({ code: "documentMismatch" });
  }
  const signature = report.signatures.find(({ index }) => index === signatureIndex);
  const end = signature?.coverage.revisionEnd;
  if (signature === undefined || end === undefined || signature.integrity.status !== "intact") {
    return yield* new ValidationError({ code: "signatureNotFound" });
  }
  return pdf.slice(0, end);
}, Traced.withSpan("validation.signedRevision"));

export const resolveVerificationLink = Effect.fn(function* (
  content: string,
  pdf: Uint8Array,
  options: ValidationOptions,
) {
  const link = yield* parseVerificationLink(content);
  const report = yield* validateDocument(pdf, options);
  return { link, report, match: matchVerificationLink(link, report) };
}, Traced.withSpan("validation.resolveVerificationLink"));
