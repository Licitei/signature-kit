import { readTimestamp } from "./cms/timestamp.js";
import { Cursor } from "./cursor.js";
import type { Digest, Signature } from "effect/crypto";
import { digestAlgorithm } from "./crypto/config.js";
import { evaluateRevocation } from "./validation/revocation.js";
import { unpadSignedData } from "./cms/inspect.js";
import { verifyDetachedSignedDataEvidence } from "./cms/verify.js";
import type { DetachedContent, SignatureOutcome } from "./cms/verify.js";
import { CmsError, CmsErrorCodeValue, CmsOperationValue } from "./cms/config.js";
import { dedicatedBytes, recordCopy } from "./bytes.js";
import type { RevisionHash } from "./revision-hash.js";
import type { PdfCoreSigningSession } from "./wasm/pdf-core.js";
import { isSigningChangeKind, PdfCoreError, PdfCoreErrorCodeValue } from "./wasm/config.js";
import type {
  PdfCoreErrorCode,
  PdfCorePreparedSignature,
  PdfCoreRevisionChanges,
  PdfCoreSignatureFields,
} from "./wasm/config.js";
import { rubricSignatureName } from "./signatories.js";
import { Cache, Clock, Effect, Option, Result, Schema } from "effect";
import { A1Hash } from "./a1-certificate.js";
import type { CertificationPathFailure, CodecsService, SignerReport } from "./wasm/codecs.js";
import {
  decodeSignatureContents,
  hasPdfContent,
  signaturePartsContents,
  signedPartsBytes,
  sliceParts,
} from "./pdf-contents.js";
import { LocalError, PdfVerifyOptionsSchema } from "./rpc.js";
import type {
  ComparisonReport,
  PdfLtvLevel,
  PdfSignatureVerification,
  PdfValidationData,
  PdfVerificationReport,
  PdfVerifyOptions,
} from "./rpc.js";
import * as Traced from "./tracing.js";

const countObjects = (changes: PdfCoreRevisionChanges["changes"]) =>
  new Set(changes.map(({ ref }) => ref.number)).size;

const equalRange = (
  left: Uint8Array,
  leftOffset: number,
  right: Uint8Array,
  rightOffset: number,
  length: number,
) => {
  if (length < 16) {
    const index = new Cursor();
    while (index.position < length) {
      if (left[leftOffset + index.position] !== right[rightOffset + index.position]) return false;
      index.advance();
    }
    return true;
  }
  const leftView = new DataView(left.buffer, left.byteOffset + leftOffset, length);
  const rightView = new DataView(right.buffer, right.byteOffset + rightOffset, length);
  const offset = new Cursor();
  while (offset.position + 4 <= length) {
    if (leftView.getUint32(offset.position, true) !== rightView.getUint32(offset.position, true))
      return false;
    offset.advance(4);
  }
  while (offset.position < length) {
    if (leftView.getUint8(offset.position) !== rightView.getUint8(offset.position)) return false;
    offset.advance();
  }
  return true;
};

export const pdfDocumentFaultCodes: ReadonlySet<PdfCoreErrorCode> = new Set([
  PdfCoreErrorCodeValue.invalidPdf,
  PdfCoreErrorCodeValue.encryptedPdf,
  PdfCoreErrorCodeValue.limitExceeded,
  PdfCoreErrorCodeValue.unsupportedFeature,
  PdfCoreErrorCodeValue.damagedXref,
  PdfCoreErrorCodeValue.incompleteRevision,
]);

const technicalFailure = (error: CmsError | PdfCoreError) =>
  new LocalError({
    code: "pdfReadFailed",
    ...(error._tag === "CmsError" ? { cmsCode: error.code } : { pdfCode: error.code }),
  });

const unverifiedSignature = <A extends PdfSignatureVerification>(
  covered: A,
  error: CmsError | PdfCoreError,
) =>
  error._tag === "CmsError" && error.code === CmsErrorCodeValue.unsupportedAlgorithm
    ? Effect.succeed({ ...covered, integrity: "unsupported" as const })
    : error._tag === "PdfCoreError" || error.code === CmsErrorCodeValue.verifyError
      ? Effect.fail(technicalFailure(error))
      : Effect.succeed(covered);

export const contentEvidence = <A, E>(effect: Effect.Effect<A, E>) =>
  effect.pipe(
    Effect.asSome,
    Effect.catch((error) =>
      Schema.is(PdfCoreError)(error) && !pdfDocumentFaultCodes.has(error.code)
        ? Effect.fail(technicalFailure(error))
        : Effect.succeedNone,
    ),
  );

class PrefixWalk {
  #sentIndex = 0;
  #sentOffset = 0;
  #returnedIndex = 0;
  #returnedOffset = 0;
  #remaining: number;

  constructor(
    readonly sentParts: ReadonlyArray<Uint8Array>,
    readonly returnedParts: ReadonlyArray<Uint8Array>,
    sentLength: number,
  ) {
    this.#remaining = sentLength;
  }

  matches(): boolean {
    while (this.#remaining > 0) {
      while (
        this.#sentIndex < this.sentParts.length &&
        (this.sentParts[this.#sentIndex]?.byteLength ?? 0) === this.#sentOffset
      ) {
        this.#sentIndex += 1;
        this.#sentOffset = 0;
      }
      while (
        this.#returnedIndex < this.returnedParts.length &&
        (this.returnedParts[this.#returnedIndex]?.byteLength ?? 0) === this.#returnedOffset
      ) {
        this.#returnedIndex += 1;
        this.#returnedOffset = 0;
      }
      const sent = this.sentParts[this.#sentIndex];
      const returned = this.returnedParts[this.#returnedIndex];
      if (sent === undefined || returned === undefined) return false;
      const length = Math.min(
        sent.byteLength - this.#sentOffset,
        returned.byteLength - this.#returnedOffset,
        this.#remaining,
      );
      if (
        (sent !== returned || this.#sentOffset !== this.#returnedOffset) &&
        !equalRange(sent, this.#sentOffset, returned, this.#returnedOffset, length)
      ) {
        return false;
      }
      this.#sentOffset += length;
      this.#returnedOffset += length;
      this.#remaining -= length;
    }
    return true;
  }
}

export const partsHavePrefix = (
  sentParts: ReadonlyArray<Uint8Array>,
  sentLength: number,
  returnedParts: ReadonlyArray<Uint8Array>,
  returnedLength: number,
) => {
  if (sentLength > returnedLength) return false;
  if (sentParts.every((part, index) => returnedParts[index] === part)) return true;
  return new PrefixWalk(sentParts, returnedParts, sentLength).matches();
};

const reportChanges = ({ changes, pageContentChanged }: PdfCoreRevisionChanges) => {
  const recognised = changes.filter(({ kind }) => kind !== "unknown");
  const unknown = changes.filter(({ kind }) => kind === "unknown");
  return {
    recognised,
    unknown,
    recognisedObjectCount: countObjects(recognised),
    unknownObjectCount: countObjects(unknown),
    pageContentChanged,
  };
};

export type VerifiedDocumentTimestamp = {
  readonly revisionEnd: number;
  readonly fieldName: string | undefined;
};

const fieldsBy = (
  changes: PdfCoreRevisionChanges["changes"],
  kind: PdfCoreRevisionChanges["changes"][number]["kind"],
) => {
  const ends = new Map<number, Set<string>>();
  for (const change of changes) {
    if (change.kind !== kind || change.change !== "added") continue;
    const names = ends.get(change.revisionEnd) ?? new Set<string>();
    for (const name of change.fieldNames) names.add(name);
    ends.set(change.revisionEnd, names);
  }
  return ends;
};

const verifiedTimestampFields = (
  timestamps: ReadonlyArray<VerifiedDocumentTimestamp>,
): ReadonlyMap<number, ReadonlySet<string>> => {
  const byEnd = new Map<number, Set<string>>();
  for (const { revisionEnd, fieldName } of timestamps) {
    if (fieldName === undefined) continue;
    const names = byEnd.get(revisionEnd) ?? new Set<string>();
    names.add(fieldName);
    byEnd.set(revisionEnd, names);
  }
  return byEnd;
};

const ownFields = (
  change: PdfCoreRevisionChanges["changes"][number],
  owned: ReadonlySet<string> | undefined,
  allowSharedStructure = true,
) =>
  owned !== undefined &&
  owned.size > 0 &&
  change.change !== "removed" &&
  ((allowSharedStructure &&
    (change.kind === "acroForm" ||
      (change.kind === "signatureField" &&
        change.change === "modified" &&
        change.fieldNames.length === 0))) ||
    (change.fieldNames.length > 0 && change.fieldNames.every((name) => owned.has(name))));

export const reportPolicy = (
  policy: PdfCoreRevisionChanges["policies"][number],
  { changes, pageContentChanged }: PdfCoreRevisionChanges,
  signatureFields: ReadonlyArray<string> = [],
  verifiedTimestamps: ReadonlyArray<VerifiedDocumentTimestamp> = [],
): PdfSignatureVerification["mdp"] => {
  const { docMdp, fieldLocks } = policy;
  if (docMdp === undefined && fieldLocks.length === 0) return undefined;
  const permittedChanges = [];
  const violations = [];
  const signed = fieldsBy(changes, "signature");
  const stamped = verifiedTimestampFields(verifiedTimestamps);
  const signatureNames = new Set(signatureFields);
  for (const change of changes) {
    const { kind, fieldNames, revisionEnd } = change;
    const stampedFields = stamped.get(revisionEnd);
    const mixedWithSignature = signed.has(revisionEnd);
    const preservation =
      change.change !== "removed" &&
      (kind === "dss" ||
        (kind === "docTimeStamp" &&
          change.change === "added" &&
          ownFields(change, stampedFields, false)) ||
        (isSigningChangeKind(kind) &&
          kind !== "signature" &&
          ownFields(change, stampedFields, !mixedWithSignature)));
    if (preservation) {
      permittedChanges.push(change);
      continue;
    }
    const fieldViolation = fieldLocks.some(({ action, fields }) =>
      fieldNames.some((name) => {
        const listed = fields.some((field) => name === field || name.startsWith(`${field}.`));
        if (action === "Include") return fields.length === 0 || listed;
        if (action === "Exclude") return !listed;
        return true;
      }),
    );
    const docPermits =
      docMdp === undefined ||
      (docMdp > 1 &&
        ((kind === "formValue" && change.change === "modified") ||
          (kind === "widgetAppearance" &&
            fieldNames.length > 0 &&
            change.change !== "removed" &&
            !fieldNames.some((name) => signatureNames.has(name))) ||
          (isSigningChangeKind(kind) &&
            (kind === "signature"
              ? change.change === "added" && signed.has(revisionEnd)
              : ownFields(change, signed.get(revisionEnd)))) ||
          (docMdp === 3 && (kind === "annotation" || kind === "link"))));
    if (fieldViolation || !docPermits) violations.push(change);
    else permittedChanges.push(change);
  }
  return {
    docMdp,
    fieldLocks,
    permittedChanges,
    violations,
    pageContentViolation: docMdp !== undefined && pageContentChanged,
  };
};

export type VerificationServices = {
  readonly codecs: CodecsService;
  readonly digest: Digest.Digest["Service"];
  readonly signature: Signature.Signature["Service"];
};

const isSingleBytes = (value: Uint8Array | ReadonlyArray<Uint8Array>): value is Uint8Array =>
  !Array.isArray(value);

const partsByteLength = (parts: ReadonlyArray<Uint8Array>) =>
  parts.reduce((sum, part) => sum + part.byteLength, 0);

const CONTENT_SCAN_BYTES = 64 * 1024;

export const hasNonWhitespaceFrom = (
  parts: ReadonlyArray<Uint8Array>,
  fromOffset: number,
): boolean => {
  const start = new Cursor();
  for (const part of parts) {
    const chunk = new Cursor(Math.max(0, fromOffset - start.position));
    while (chunk.position < part.byteLength) {
      if (hasPdfContent(part.subarray(chunk.position, chunk.position + CONTENT_SCAN_BYTES)))
        return true;
      chunk.advance(CONTENT_SCAN_BYTES);
    }
    start.advance(part.byteLength);
  }
  return false;
};

const pdfRangeDigest =
  (
    digest: Digest.Digest["Service"],
    parts: ReadonlyArray<Uint8Array>,
    range: PdfCorePreparedSignature["byteRange"],
    prefix: RevisionHash["checkpoint"] | undefined,
    warmPrefix: RevisionHash["state"] | undefined,
    operation: typeof CmsOperationValue.verify | typeof CmsOperationValue.timestamp,
  ) =>
  (hash: A1Hash) =>
    Effect.gen(function* () {
      const [start, firstLength, secondStart, secondLength] = range;
      if (warmPrefix !== undefined && start === 0) {
        yield* warmPrefix(hash);
      }
      const checkpoint =
        start === 0 ? yield* prefix?.(hash, firstLength) ?? Effect.undefined : undefined;
      return checkpoint === undefined
        ? yield* digest.digest(digestAlgorithm(hash), signedPartsBytes(parts, range))
        : yield* checkpoint.resume(
            sliceParts(parts, checkpoint.byteLength, firstLength),
            sliceParts(parts, secondStart, secondStart + secondLength),
          );
    }).pipe(
      Traced.withSpan("local.crypto.digest", undefined, { captureStackTrace: false }),
      Effect.mapError(
        () =>
          new CmsError({
            code: CmsErrorCodeValue.verifyError,
            reason: "Failed to digest the PDF ByteRange.",
            operation,
          }),
      ),
    );

export type SignatureEvidence = {
  readonly observedLevel: PdfLtvLevel | undefined;
  readonly tsaPaths: ReadonlyArray<{
    readonly genTime: Date;
    readonly path: readonly Uint8Array[];
  }>;
  readonly outcome: SignatureOutcome;
  readonly signerReport: SignerReport;
  readonly cmsCertificates: ReadonlyArray<Uint8Array>;
  readonly certificatePath: ReadonlyArray<Uint8Array>;
  readonly pathFailure: CertificationPathFailure | undefined;
  readonly revocation: {
    readonly ocsp: ReadonlyArray<Uint8Array>;
    readonly crls: ReadonlyArray<Uint8Array>;
  };
  readonly certificates: ReadonlyArray<Uint8Array>;
  readonly byteRange: readonly [number, number, number, number];
  readonly subFilter: string | undefined;
};

export const readVerification = Effect.fn(function* (
  signing: PdfCoreSigningSession,
  services: VerificationServices,
  pdf: Uint8Array | ReadonlyArray<Uint8Array>,
  input: PdfVerifyOptions = {},
  prefix?: RevisionHash["checkpoint"],
  extra?: PdfValidationData,
  warmPrefix?: RevisionHash["state"],
): Effect.fn.Return<
  PdfVerificationReport & {
    readonly revisions: readonly number[];
    readonly evidence: ReadonlyArray<SignatureEvidence | undefined>;
    readonly changes: ReadonlyArray<PdfCoreRevisionChanges | undefined>;
    readonly fields: PdfCoreSignatureFields;
    readonly verifiedTimestamps: ReadonlyArray<VerifiedDocumentTimestamp>;
  },
  LocalError
> {
  const parts: ReadonlyArray<Uint8Array> = isSingleBytes(pdf) ? [pdf] : pdf;
  const byteLength = partsByteLength(parts);
  const options = yield* Schema.decodeUnknownEffect(PdfVerifyOptionsSchema)(input).pipe(
    Effect.mapError(
      (error) =>
        new LocalError({
          code: "pdfReadFailed",
          schemaName: "PdfVerifyOptions",
          issueMessage: error.message,
        }),
    ),
  );
  const { codecs, digest } = services;
  const at = options.at ?? new Date(yield* Clock.currentTimeMillis);
  const evaluationTime = {
    at,
    source: options.at === undefined ? "clock" : "caller",
  } satisfies PdfSignatureVerification["evaluationTime"];
  const tsaTrust = options.tsaTrust ?? [];
  const roots = (options.trust?.length ?? 0) > 0 ? options.trust : undefined;
  yield* Effect.annotateCurrentSpan("byteLength", byteLength);
  const report = yield* signing.signatures("verification").pipe(Effect.mapError(technicalFailure));
  if (report.failure !== undefined && report.failure !== "invalidByteRange") {
    return yield* new LocalError({ code: "pdfReadFailed" });
  }
  const fields = yield* signing.fields.pipe(Effect.mapError(technicalFailure));
  const dss = yield* contentEvidence(signing.validationData);
  const embeddedData = Option.getOrUndefined(dss);
  const validationData =
    extra === undefined
      ? embeddedData
      : {
          certificates: [...(embeddedData?.certificates ?? []), ...extra.certificates],
          ocsp: [...(embeddedData?.ocsp ?? []), ...extra.ocsp],
          crls: [...(embeddedData?.crls ?? []), ...extra.crls],
        };
  const sharedWarmPrefix = report.dictionaries.length >= 2 ? warmPrefix : undefined;
  const evidence: (SignatureEvidence | undefined)[] = report.dictionaries.map(() => undefined);
  const revisionChanges: (PdfCoreRevisionChanges | undefined)[] = report.dictionaries.map(
    () => undefined,
  );
  const signatureFieldNames = fields.fields.map(({ name }) => name);
  const documentTimestamps = yield* Effect.forEach(
    report.dictionaries.filter(({ kind }) => kind === "documentTimestamp"),
    (dictionary) =>
      Effect.gen(function* () {
        const range = dictionary.byteRangeValues;
        if (range === undefined || range[0] !== 0 || dictionary.subFilter !== "ETSI.RFC3161") {
          return undefined;
        }
        const changes = yield* contentEvidence(signing.changes(range[2] + range[3]));
        if (Option.isNone(changes)) return undefined;
        const token = yield* contentEvidence(
          signaturePartsContents(parts, byteLength, dictionary).pipe(
            Effect.flatMap(decodeSignatureContents),
            Effect.flatMap((padded) => unpadSignedData(padded, codecs)),
          ),
        );
        if (Option.isNone(token)) return undefined;
        const field = fields.fields.find(({ signature }) =>
          signature?.byteRange?.every((value, index) => value === range[index]),
        );
        return {
          offset: range[1],
          revisionEnd: range[2] + range[3],
          fieldName: field?.name,
          timestampEvidence: yield* readTimestamp(
            [token.value],
            (algorithm) => {
              const hash = A1Hash.literals.find((candidate) => candidate === algorithm);
              return hash === undefined
                ? digest.digest(digestAlgorithm(algorithm), signedPartsBytes(parts, range))
                : pdfRangeDigest(
                    digest,
                    parts,
                    range,
                    prefix,
                    sharedWarmPrefix,
                    CmsOperationValue.timestamp,
                  )(hash);
            },
            tsaTrust,
            at,
            services,
          ).pipe(Effect.mapError(technicalFailure)),
        };
      }),
  );
  const verifiedTimestamps: ReadonlyArray<VerifiedDocumentTimestamp> = documentTimestamps.flatMap(
    (entry) =>
      entry !== undefined && entry.timestampEvidence.kind === "verified"
        ? [{ revisionEnd: entry.revisionEnd, fieldName: entry.fieldName }]
        : [],
  );
  const signatures = yield* Effect.forEach(
    report.dictionaries,
    (dictionary, dictionaryIndex): Effect.Effect<PdfSignatureVerification, LocalError> =>
      Effect.gen(function* () {
        const range = dictionary.byteRangeValues;
        const field =
          range === undefined
            ? undefined
            : fields.fields.find(({ signature }) =>
                signature?.byteRange?.every((value, index) => value === range[index]),
              );
        const initial = {
          fieldName: field?.name,
          kind: dictionary.kind,
          integrity: "invalid",
          coverage: { kind: "invalid" },
          trust: roots === undefined ? "notEvaluated" : "untrusted",
          revocation: { kind: "notChecked" },
          timestampEvidence:
            dictionary.kind === "documentTimestamp"
              ? { kind: "unverified", reason: "invalidToken" }
              : { kind: "absent" },
          evaluationTime,
        } satisfies PdfSignatureVerification;
        if (range === undefined) return initial;
        const revisionEnd = range[2] + range[3];
        const contents = yield* signaturePartsContents(parts, byteLength, dictionary).pipe(
          Effect.option,
        );
        if (Option.isNone(contents) || range[0] !== 0) return initial;
        const changes = yield* contentEvidence(signing.changes(revisionEnd));
        if (Option.isNone(changes)) return initial;
        revisionChanges[dictionaryIndex] = changes.value;
        const policy = changes.value.policies.find(({ byteRange }) =>
          byteRange.every((value, index) => value === range[index]),
        );
        const covered = {
          ...initial,
          coverage: {
            kind: revisionEnd === byteLength ? "wholeFile" : "partial",
            revisionEnd,
            bytesAfter: byteLength - revisionEnd,
          },
          changes: reportChanges(changes.value),
          fieldName: policy?.fieldName ?? initial.fieldName,
          mdp:
            policy === undefined
              ? undefined
              : reportPolicy(policy, changes.value, signatureFieldNames, verifiedTimestamps),
        } satisfies PdfSignatureVerification;
        if (dictionary.kind === "documentTimestamp") {
          const timestamp = documentTimestamps.find((entry) => entry?.offset === range[1]);
          const evidence = timestamp?.timestampEvidence;
          if (evidence === undefined) return covered;
          if (evidence.kind === "verified")
            return {
              ...covered,
              integrity: "valid",
              trust: "trusted",
              timestampEvidence: { kind: "verified", genTime: evidence.genTime },
              evaluationTime: { at: evidence.genTime, source: "documentTimestamp" },
            };
          return {
            ...covered,
            timestampEvidence: evidence,
            trust: tsaTrust.length === 0 ? "notEvaluated" : "untrusted",
            integrity:
              evidence.kind === "unverified" && evidence.reason === "tsaTrustMissing"
                ? "unsupported"
                : "invalid",
          };
        }
        if (
          dictionary.subFilter !== "ETSI.CAdES.detached" &&
          dictionary.subFilter !== "adbe.pkcs7.detached"
        ) {
          return { ...covered, integrity: "unsupported" };
        }

        const der = yield* contentEvidence(
          decodeSignatureContents(contents.value).pipe(
            Effect.flatMap((padded) => unpadSignedData(padded, codecs)),
          ),
        );
        if (Option.isNone(der)) return covered;
        const digests = yield* Cache.makeWith(
          pdfRangeDigest(digest, parts, range, prefix, sharedWarmPrefix, CmsOperationValue.verify),
          { capacity: A1Hash.literals.length },
        );
        const content: DetachedContent = {
          byteLength: range[1] + range[3],
          bytes: () => signedPartsBytes(parts, range),
          digest: (hash) => Cache.get(digests, hash),
        };
        const cmsBytes = dedicatedBytes(der.value);
        if (cmsBytes.copied) yield* recordCopy("cmsContent", der.value.byteLength);
        const cms = { cms: cmsBytes.bytes, certificates: validationData?.certificates };
        const documentTime = documentTimestamps
          .flatMap((entry) =>
            entry !== undefined &&
            entry.offset >= revisionEnd &&
            entry.timestampEvidence.kind === "verified"
              ? [entry.timestampEvidence.genTime]
              : [],
          )
          .sort((a, b) => a.getTime() - b.getTime())[0];
        const initialTime: PdfSignatureVerification["evaluationTime"] =
          documentTime !== undefined
            ? { at: documentTime, source: "documentTimestamp" }
            : evaluationTime;
        const primaryAttempt = yield* verifyDetachedSignedDataEvidence(
          roots === undefined ? cms : { ...cms, trustedRoots: roots, at: initialTime.at },
          content,
          services,
        ).pipe(Effect.result);
        const retried = Result.isFailure(primaryAttempt) ? primaryAttempt.failure : undefined;
        if (retried?._tag === "PdfCoreError" || (retried !== undefined && roots === undefined))
          return yield* unverifiedSignature(covered, retried);
        const verified =
          retried === undefined
            ? primaryAttempt
            : yield* verifyDetachedSignedDataEvidence(cms, content, services).pipe(Effect.result);
        if (Result.isFailure(verified))
          return yield* unverifiedSignature(covered, verified.failure);
        const verifiedValue = verified.success;
        const firstTrustError: PdfSignatureVerification["trustError"] = retried?.code;
        const reusedTrusted = roots !== undefined && retried === undefined;

        const { result, revocation, timestampTokens, signatureValue, claimedSigningTime } =
          verifiedValue;
        const timestampEvidence =
          result.valid && signatureValue !== undefined
            ? yield* readTimestamp(
                timestampTokens,
                (hash) => digest.digest(digestAlgorithm(hash), signatureValue),
                tsaTrust,
                at,
                services,
              ).pipe(Effect.mapError(technicalFailure))
            : ({ kind: "absent" } as const);
        const effectiveTime: PdfSignatureVerification["evaluationTime"] =
          timestampEvidence.kind === "verified"
            ? { at: timestampEvidence.genTime, source: "signatureTimestamp" }
            : initialTime;
        const signerCertificate = verifiedValue.signerReport.certificate;
        const signerResult =
          signerCertificate === undefined
            ? undefined
            : yield* codecs.certificate(signerCertificate).pipe(
                Effect.map((certificate) => ({
                  commonName: certificate.subject.commonName,
                  holderKind: certificate.holderKind,
                  brazilian: { cpf: certificate.cpf, cnpj: certificate.cnpj },
                })),
                Effect.catchTag("PdfCoreError", (error) => Effect.fail(technicalFailure(error))),
                Effect.result,
              );
        const signer =
          signerResult !== undefined && Result.isSuccess(signerResult)
            ? signerResult.success
            : undefined;
        if (
          signerResult !== undefined &&
          Result.isFailure(signerResult) &&
          signerResult.failure._tag === "LocalError"
        ) {
          return yield* signerResult.failure;
        }
        const signerError =
          signerResult !== undefined &&
          Result.isFailure(signerResult) &&
          signerResult.failure._tag === "CertificateError"
            ? signerResult.failure.code
            : undefined;
        const needsReevaluateTrust =
          roots !== undefined &&
          result.valid &&
          (!reusedTrusted || effectiveTime.at.getTime() !== initialTime.at.getTime());
        const trustedResult = needsReevaluateTrust
          ? firstTrustError !== undefined && effectiveTime.at.getTime() === initialTime.at.getTime()
            ? undefined
            : yield* verifyDetachedSignedDataEvidence(
                { ...cms, trustedRoots: roots, at: effectiveTime.at },
                content,
                services,
              ).pipe(Effect.result)
          : undefined;
        if (
          trustedResult !== undefined &&
          Result.isFailure(trustedResult) &&
          trustedResult.failure._tag === "PdfCoreError"
        ) {
          return yield* technicalFailure(trustedResult.failure);
        }
        const trusted =
          roots === undefined || !result.valid
            ? undefined
            : needsReevaluateTrust
              ? trustedResult !== undefined && Result.isSuccess(trustedResult)
                ? trustedResult.success
                : undefined
              : verifiedValue;
        const trustError =
          trustedResult !== undefined &&
          Result.isFailure(trustedResult) &&
          trustedResult.failure._tag === "CmsError"
            ? trustedResult.failure.code
            : needsReevaluateTrust && trustedResult === undefined
              ? firstTrustError
              : undefined;
        const trustedPath =
          trusted !== undefined && trusted.result.valid && trusted.result.chainValid
            ? trusted.certificatePath
            : [];
        const trust =
          roots === undefined ? "notEvaluated" : trustedPath.length > 0 ? "trusted" : "untrusted";
        const revocationReport = yield* evaluateRevocation(
          {
            ocsp: [...revocation.ocsp, ...(validationData?.ocsp ?? [])],
            crls: [...revocation.crls, ...(validationData?.crls ?? [])],
          },
          trustedPath,
          effectiveTime.at,
          services,
        ).pipe(Effect.mapError(technicalFailure));
        const validationDataEnd = Math.max(
          revisionEnd,
          ...changes.value.changes
            .filter(({ kind }) => kind === "dss")
            .map(({ revisionEnd: end }) => end),
        );
        const covering = documentTimestamps.filter(
          (entry) => entry !== undefined && entry.offset >= revisionEnd,
        );
        const stamps = covering.flatMap((entry) =>
          entry?.timestampEvidence.kind === "verified" ? [entry.timestampEvidence] : [],
        );
        if (timestampEvidence.kind === "verified") stamps.push(timestampEvidence);
        const observedLevel: PdfLtvLevel | undefined =
          dictionary.subFilter !== "ETSI.CAdES.detached"
            ? undefined
            : timestampTokens.length === 0 && covering.length === 0
              ? "B-B"
              : embeddedData === undefined ||
                  embeddedData.crls.length + embeddedData.ocsp.length === 0
                ? "B-T"
                : covering.some((entry) => entry !== undefined && entry.offset >= validationDataEnd)
                  ? "B-LTA"
                  : "B-LT";
        const archived = covering.some(
          (entry) =>
            entry !== undefined &&
            entry.timestampEvidence.kind === "verified" &&
            entry.offset >= validationDataEnd,
        );
        evidence[dictionaryIndex] = {
          observedLevel,
          tsaPaths: stamps,
          outcome: verifiedValue.outcome,
          signerReport: verifiedValue.signerReport,
          cmsCertificates: verifiedValue.cmsCertificates,
          certificatePath: trustedPath,
          pathFailure: trusted?.pathFailure,
          revocation: {
            ocsp: [...revocation.ocsp, ...(validationData?.ocsp ?? [])],
            crls: [...revocation.crls, ...(validationData?.crls ?? [])],
          },
          certificates: validationData?.certificates ?? [],
          byteRange: range,
          subFilter: dictionary.subFilter,
        };
        const ltvLevel: PdfLtvLevel | undefined = !result.valid
          ? undefined
          : effectiveTime.source !== "signatureTimestamp" &&
              effectiveTime.source !== "documentTimestamp"
            ? "B-B"
            : revocationReport.kind !== "verified" || revocationReport.result.status !== "good"
              ? "B-T"
              : archived
                ? "B-LTA"
                : "B-LT";
        return {
          ...covered,
          integrity: result.valid ? "valid" : "invalid",
          signer,
          ...(signerError === undefined ? {} : { signerError }),
          claimedSigningTime,
          timestampEvidence:
            timestampEvidence.kind === "verified"
              ? { kind: "verified", genTime: timestampEvidence.genTime }
              : timestampEvidence,
          evaluationTime: effectiveTime,
          trust,
          ...(trustError === undefined ? {} : { trustError }),
          revocation: revocationReport,
          ltvLevel,
        };
      }),
  );
  return {
    signatures,
    revisions: fields.revisions,
    evidence,
    changes: revisionChanges,
    fields,
    verifiedTimestamps,
  };
}, Traced.withSpan("local.pdf.verify"));

export const comparePdfRevisionsCore = Effect.fn(function* (
  signing: PdfCoreSigningSession,
  services: VerificationServices,
  prefix: boolean,
  sentLength: number,
  returned: ReadonlyArray<Uint8Array>,
  options?: PdfVerifyOptions,
  sentCheckpoint?: RevisionHash["checkpoint"],
  warmSentPrefix?: RevisionHash["state"],
): Effect.fn.Return<ComparisonReport, LocalError> {
  const baseline = prefix
    ? yield* signing.changes(sentLength).pipe(
        Effect.asSome,
        Effect.catch((error) =>
          error.code === PdfCoreErrorCodeValue.incompleteRevision
            ? Effect.succeedNone
            : Effect.fail(technicalFailure(error)),
        ),
      )
    : Option.none();
  const sentPreserved = Option.isSome(baseline);
  const changes = sentPreserved ? reportChanges(baseline.value) : undefined;
  const {
    signatures: allSignatures,
    revisions,
    fields: { rubrics },
  } = yield* readVerification(
    signing,
    services,
    returned,
    options,
    sentPreserved ? sentCheckpoint : undefined,
    undefined,
    sentPreserved ? warmSentPrefix : undefined,
  );
  const lastRevisionEnd = revisions.at(-1) ?? 0;
  const trailingBytes = hasNonWhitespaceFrom(returned, lastRevisionEnd);
  const signatures = sentPreserved
    ? allSignatures.filter(
        ({ coverage }) => coverage.revisionEnd === undefined || coverage.revisionEnd > sentLength,
      )
    : allSignatures;
  const signedEnds = new Set(signatures.map(({ coverage }) => coverage.revisionEnd));
  const timestampEnds = new Set(
    signatures
      .filter(({ kind, integrity }) => kind === "documentTimestamp" && integrity === "valid")
      .map(({ coverage }) => coverage.revisionEnd),
  );
  const invalid = allSignatures.some(
    ({ kind, integrity }) =>
      integrity === "invalid" || (kind === "signature" && integrity !== "valid"),
  );
  const hasNewSignature = signatures.some(({ kind }) => kind === "signature");
  const pageContentChanged = changes?.pageContentChanged ?? false;
  const ownRubric = (name: string | undefined, revisionEnd: number) =>
    name !== undefined &&
    rubrics.some((rubric) => rubric.name === name && rubric.revisionEnd === revisionEnd) &&
    signatures.some(
      ({ kind, integrity, coverage, fieldName }) =>
        kind === "signature" &&
        integrity === "valid" &&
        coverage.revisionEnd === revisionEnd &&
        fieldName === rubricSignatureName(name),
    );
  const unexpected =
    changes?.recognised.some(
      ({ kind, change, revisionEnd, fieldNames }) =>
        change === "removed" ||
        (kind !== "dss" &&
          !(
            kind === "formValue" &&
            change === "modified" &&
            fieldNames.length === 1 &&
            ownRubric(fieldNames[0], revisionEnd)
          ) &&
          !(kind === "link" && signedEnds.has(revisionEnd)) &&
          !(kind === "docTimeStamp" && timestampEnds.has(revisionEnd)) &&
          !(isSigningChangeKind(kind) && signedEnds.has(revisionEnd))),
    ) ?? false;
  const mdpViolation = allSignatures.some(
    ({ mdp }) => mdp !== undefined && (mdp.pageContentViolation || mdp.violations.length > 0),
  );
  const unknown = (changes?.unknownObjectCount ?? 0) > 0;
  const untrusted = signatures.some(({ trust }) => trust === "untrusted");
  const revoked = allSignatures.some(
    ({ revocation }) => revocation.kind === "verified" && revocation.result.status === "revoked",
  );
  const reasons: ComparisonReport["reasons"][number][] = [];
  if (!sentPreserved) reasons.push("sentRevisionMissing");
  if (invalid) reasons.push("invalidSignature");
  if (pageContentChanged) reasons.push("pageContentChanged");
  if (unexpected) reasons.push("unexpectedChange");
  if (mdpViolation) reasons.push("mdpViolation");
  if (trailingBytes) reasons.push("trailingUnparsedBytes");
  if (unknown) reasons.push("unknownObjects");
  if (untrusted) reasons.push("untrustedSignature");
  if (revoked) reasons.push("revokedSignature");
  if (!hasNewSignature) reasons.push("noNewSignatures");

  return {
    sentPreserved,
    sentRevisionIndex: sentPreserved ? baseline.value.fromRevisionIndex : undefined,
    signatures,
    changes,
    verdict: !sentPreserved
      ? "differentDocument"
      : invalid
        ? "integrityFailure"
        : pageContentChanged || unexpected || mdpViolation || trailingBytes
          ? "modifiedAfterSigning"
          : unknown
            ? "unknownChanges"
            : untrusted || revoked
              ? "untrustedSignatures"
              : !hasNewSignature
                ? "noSignatures"
                : "signedAsExpected",
    reasons,
  };
}, Traced.withSpan("local.pdf.compare"));
