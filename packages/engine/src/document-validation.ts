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
import { DocumentStore, PdfRevisions, pdfDocumentFaultCodes } from "./engine-internals.js";
import {
  contentEvidence,
  hasNonWhitespaceFrom,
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
import {
  codecsUnavailable,
  makeCertificates,
  makeOnlineEvidence,
} from "./validation/online-evidence.js";
import type { FetchedEvidence, Network } from "./validation/online-evidence.js";
import type { RevocationEvidence } from "./validation/revocation.js";
import {
  loadTrustStore,
  TrustStore,
  trustStoreLayer,
  TrustStoreSource,
} from "./validation/trust-store.js";
import { timestampEvidence } from "./validation/timestamps.js";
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
        Match.when("fieldAppearance", () => "fieldAppearance"),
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
  const { roots, anchorDigests } = yield* trustIndex;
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
  const readWith = (extra: Parameters<typeof readVerification>[5]) =>
    readVerification(signing.success, services, parts, verifyOptions, checkpoint, extra).pipe(
      Effect.result,
    );
  const readOnline = Effect.fnUntraced(function* () {
    if (options.mode !== "online" || network === undefined) {
      return { pass: first.success, fetched: undefined };
    }
    const { timeout, hosts, maxFetches } = options.network;
    const online = makeOnlineEvidence(
      { ...network, timeout: timeout ?? DEFAULT_TIMEOUT, hosts },
      services,
      certificates,
      maxFetches ?? DEFAULT_MAX_FETCHES,
      { at: validatedAt, horizon: options.at },
    );
    const reread = Effect.fnUntraced(function* (
      current: { readonly read: typeof first.success; readonly unusable: boolean },
      issuers: ReadonlyArray<Uint8Array>,
      revocation: RevocationEvidence & { readonly horizon?: Date },
    ) {
      const read = yield* readWith({ certificates: issuers, ...revocation });
      if (Result.isSuccess(read)) return { ...current, read: read.success, issuers };
      return isDocumentFault(read.failure)
        ? { ...current, unusable: true, issuers: [] }
        : yield* read.failure;
    });
    const withIssuers = Effect.fnUntraced(function* (current: {
      readonly read: typeof first.success;
      readonly unusable: boolean;
      readonly issuers: ReadonlyArray<Uint8Array>;
    }) {
      const { certificates: issuers } = yield* online.snapshot;
      return issuers.length === current.issuers.length
        ? current
        : yield* reread(current, issuers, { ocsp: [], crls: [] });
    });
    yield* online.signatures(first.success.evidence);
    const signers = yield* withIssuers({ read: first.success, unusable: false, issuers: [] });
    if (signers.read !== first.success) yield* online.signatures(signers.read.evidence);
    yield* online.timestampIssuers(signers.read.timestamps);
    const authorities = yield* withIssuers(signers);
    yield* online.timestamps(authorities.read.timestamps, authorities.read.revocation);
    const collected = yield* online.snapshot;
    const { read, unusable, issuers } =
      authorities.read.timestamps.length === 0 ||
      collected.ocsp.length + collected.crls.length === 0
        ? authorities
        : yield* reread(authorities, authorities.issuers, {
            ...collected,
            horizon: options.at ?? collected.fetchedAt,
          });
    return {
      pass: read,
      fetched: {
        ...collected,
        certificates: issuers,
        unusable: collected.unusable || unusable,
      } satisfies FetchedEvidence,
    };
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
        timestamp: timestampEvidence(
          { judged: pass.timestamps, rejected: [] },
          verification.kind === "documentTimestamp" ? "document" : "signature",
          index,
          false,
        ).timestamp,
        embeddedPath: first.success.evidence[index]?.certificatePath ?? [],
        changes: pass.changes[index],
        fields: pass.fields,
        fieldNames,
        revisions,
        validatedAt,
        horizon: options.at ?? fetched?.fetchedAt ?? validatedAt,
        anchorDigests,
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
  for (const code of [
    "signedTextCovered",
    "signedTextNotChecked",
    "fieldAppearanceChanged",
  ] as const) {
    if (signatures.some(({ issues }) => issues.some((found) => found.code === code))) {
      documentIssues.push(code);
    }
  }
  for (const { kind, verdict } of signatures) {
    if (kind !== "documentTimestamp" || verdict.indication === "TOTAL-PASSED") continue;
    documentIssues.push(
      verdict.reason === "revocationNotChecked" || verdict.reason === "certificateOnHold"
        ? "timestampRevocationNotChecked"
        : verdict.reason === "chainSearchLimitReached"
          ? "timestampChainSearchLimitReached"
          : verdict.reason === "chainUntrusted"
            ? "timestampUntrusted"
            : "documentTimestampInvalid",
    );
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
        yield* Effect.forEach(
          store.anchors,
          ({ id, certificate, sha256 }) =>
            services.codecs.certificate(certificate).pipe(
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
          { discard: true },
        );
        return { store, roots, anchorDigests } satisfies TrustIndex;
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
