import { verifyTimestampTokenImprint } from "./cms/timestamp.js";
import { Digest, Signature } from "effect/crypto";
import { digestAlgorithm } from "./crypto/config.js";
import { evaluateRevocation } from "./validation/revocation.js";
import { unpadSignedData } from "./cms/inspect.js";
import { verifyDetachedSignedDataEvidence } from "./cms/verify.js";
import type { DetachedContent, SignatureOutcome } from "./cms/verify.js";
import { CmsError, CmsErrorCodeValue, CmsOperationValue } from "./cms/config.js";
import { dedicatedBytes, joinBytes, recordCopy } from "./bytes.js";
import { loadRevision } from "./revision-hash.js";
import type { RevisionHash } from "./revision-hash.js";
import type { PdfCoreSigningSession } from "./wasm/pdf-core.js";
import { isSigningChangeKind, PdfCoreErrorCodeValue } from "./wasm/config.js";
import type {
  PdfCorePreparedSignature,
  PdfCoreRevisionChanges,
  PdfCoreSignatureFields,
} from "./wasm/config.js";
import { rubricSignatureName } from "./signatories.js";
import { Cache, Clock, Context, Effect, Layer, Option, Result, Schema } from "effect";
import { Documents, PdfEngine } from "./engine.js";
import { A1Hash } from "./a1-certificate.js";
import { Codecs } from "./wasm/codecs.js";
import type { CertificationPathFailure, CodecsService, SignerReport } from "./wasm/codecs.js";
import {
  decodeSignatureContents,
  isPdfWhitespace,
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
  RevisionRef,
} from "./rpc.js";

const countObjects = (changes: PdfCoreRevisionChanges["changes"]) =>
  new Set(changes.map(({ ref }) => ref.number)).size;

export const contiguousParts = (parts: ReadonlyArray<Uint8Array>) => {
  const [part] = parts;
  return parts.length === 1 && part !== undefined ? part : joinBytes(parts);
};

const equalRange = (
  left: Uint8Array,
  leftOffset: number,
  right: Uint8Array,
  rightOffset: number,
  length: number,
) => {
  const leftView = new DataView(left.buffer, left.byteOffset + leftOffset, length);
  const rightView = new DataView(right.buffer, right.byteOffset + rightOffset, length);
  let offset = 0;
  for (; offset + 4 <= length; offset += 4) {
    if (leftView.getUint32(offset, true) !== rightView.getUint32(offset, true)) return false;
  }
  for (; offset < length; offset += 1) {
    if (leftView.getUint8(offset) !== rightView.getUint8(offset)) return false;
  }
  return true;
};

const partsHavePrefix = (
  sentParts: ReadonlyArray<Uint8Array>,
  sentLength: number,
  returnedParts: ReadonlyArray<Uint8Array>,
  returnedLength: number,
) => {
  if (sentLength > returnedLength) return false;
  if (sentParts.every((part, index) => returnedParts[index] === part)) return true;
  let sentIndex = 0;
  let sentOffset = 0;
  let returnedIndex = 0;
  let returnedOffset = 0;
  let remaining = sentLength;
  while (remaining > 0) {
    while (sentIndex < sentParts.length && (sentParts[sentIndex]?.byteLength ?? 0) === sentOffset) {
      sentIndex += 1;
      sentOffset = 0;
    }
    while (
      returnedIndex < returnedParts.length &&
      (returnedParts[returnedIndex]?.byteLength ?? 0) === returnedOffset
    ) {
      returnedIndex += 1;
      returnedOffset = 0;
    }
    const sent = sentParts[sentIndex];
    const returned = returnedParts[returnedIndex];
    if (sent === undefined || returned === undefined) return false;
    const length = Math.min(
      sent.byteLength - sentOffset,
      returned.byteLength - returnedOffset,
      remaining,
    );
    if (
      (sent !== returned || sentOffset !== returnedOffset) &&
      !equalRange(sent, sentOffset, returned, returnedOffset, length)
    ) {
      return false;
    }
    sentOffset += length;
    returnedOffset += length;
    remaining -= length;
  }
  return true;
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

const readTimestamp = Effect.fn(function* (
  tokens: readonly Uint8Array[],
  hash: Parameters<typeof verifyTimestampTokenImprint>[1],
  roots: readonly Uint8Array[],
  at: Date,
  services: VerificationServices,
): Effect.fn.Return<PdfSignatureVerification["timestampEvidence"]> {
  if (tokens.length === 0) return { kind: "absent" };
  if (roots.length === 0) return { kind: "unverified", reason: "tsaTrustMissing" };
  const times = yield* Effect.forEach(tokens, (token) =>
    verifyTimestampTokenImprint(token, hash, roots, at, services).pipe(Effect.option),
  );
  const genTime = times.flatMap(Option.toArray).sort((a, b) => a.getTime() - b.getTime())[0];
  return genTime === undefined
    ? { kind: "unverified", reason: "invalidToken" }
    : { kind: "verified", genTime };
});

const isSingleBytes = (value: Uint8Array | ReadonlyArray<Uint8Array>): value is Uint8Array =>
  !Array.isArray(value);

const partsByteLength = (parts: ReadonlyArray<Uint8Array>) =>
  parts.reduce((sum, part) => sum + part.byteLength, 0);

const hasNonWhitespaceFrom = (parts: ReadonlyArray<Uint8Array>, fromOffset: number): boolean => {
  let offset = 0;
  for (const part of parts) {
    const partEnd = offset + part.byteLength;
    if (partEnd > fromOffset) {
      const start = Math.max(0, fromOffset - offset);
      for (let index = start; index < part.byteLength; index += 1) {
        const byte = part[index];
        if (byte !== undefined && !isPdfWhitespace(byte)) return true;
      }
    }
    offset = partEnd;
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
      Effect.withSpan("local.crypto.digest", undefined, { captureStackTrace: false }),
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

export const readVerification = Effect.fn("local.pdf.verify")(function* (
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
    Effect.mapError(() => new LocalError({ code: "pdfReadFailed" })),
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
  const report = yield* signing
    .signatures("verification")
    .pipe(Effect.mapError(() => new LocalError({ code: "pdfReadFailed" })));
  if (report.failure !== undefined && report.failure !== "invalidByteRange") {
    return yield* new LocalError({ code: "pdfReadFailed" });
  }
  const fields = yield* signing.fields.pipe(
    Effect.mapError(() => new LocalError({ code: "pdfReadFailed" })),
  );
  const dss = yield* signing.validationData.pipe(Effect.option);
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
        const changes = yield* signing.changes(range[2] + range[3]).pipe(Effect.option);
        if (Option.isNone(changes)) return undefined;
        const token = yield* signaturePartsContents(parts, byteLength, dictionary).pipe(
          Effect.flatMap(decodeSignatureContents),
          Effect.flatMap((padded) => unpadSignedData(padded, codecs)),
          Effect.option,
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
          ),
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
        const changes = yield* signing.changes(revisionEnd).pipe(Effect.option);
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
              timestampEvidence: evidence,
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

        const der = yield* decodeSignatureContents(contents.value).pipe(
          Effect.flatMap((padded) => unpadSignedData(padded, codecs)),
          Effect.option,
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
        let firstTrustError: PdfSignatureVerification["trustError"] = undefined;
        let reusedTrusted = roots !== undefined;
        let verifiedValue: Effect.Success<ReturnType<typeof verifyDetachedSignedDataEvidence>>;
        if (Result.isFailure(primaryAttempt)) {
          if (primaryAttempt.failure._tag === "PdfCoreError") {
            return yield* new LocalError({
              code: "pdfReadFailed",
              pdfCode: primaryAttempt.failure.code,
            });
          }
          if (roots === undefined) return covered;
          firstTrustError = primaryAttempt.failure.code;
          reusedTrusted = false;
          const fallback = yield* verifyDetachedSignedDataEvidence(cms, content, services).pipe(
            Effect.asSome,
            Effect.catchTag("PdfCoreError", ({ code }) =>
              Effect.fail(new LocalError({ code: "pdfReadFailed", pdfCode: code })),
            ),
            Effect.catchTag("CmsError", () => Effect.succeedNone),
          );
          if (Option.isNone(fallback)) return covered;
          verifiedValue = fallback.value;
        } else {
          verifiedValue = primaryAttempt.success;
        }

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
              )
            : covered.timestampEvidence;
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
                Effect.catchTag("PdfCoreError", ({ code }) =>
                  Effect.fail(new LocalError({ code: "pdfReadFailed", pdfCode: code })),
                ),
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
          return yield* new LocalError({
            code: "pdfReadFailed",
            pdfCode: trustedResult.failure.code,
          });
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
        ).pipe(
          Effect.mapError(({ code }) => new LocalError({ code: "pdfReadFailed", pdfCode: code })),
        );
        const validationDataEnd = Math.max(
          revisionEnd,
          ...changes.value.changes
            .filter(({ kind }) => kind === "dss")
            .map(({ revisionEnd: end }) => end),
        );
        const archived = documentTimestamps.some(
          (entry) =>
            entry !== undefined &&
            entry.timestampEvidence.kind === "verified" &&
            entry.revisionEnd > validationDataEnd,
        );
        evidence[dictionaryIndex] = {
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
          timestampEvidence,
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
});

const comparePdfRevisionsCore = Effect.fn("local.pdf.compare")(function* (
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
            : Effect.fail(new LocalError({ code: "pdfReadFailed", pdfCode: error.code })),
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
});

export class PdfVerification extends Context.Service<
  PdfVerification,
  {
    readonly verify: (
      revision: RevisionRef,
      options?: PdfVerifyOptions,
    ) => Effect.Effect<PdfVerificationReport, LocalError>;
    readonly compare: (
      sent: RevisionRef,
      returned: RevisionRef,
      options?: PdfVerifyOptions,
    ) => Effect.Effect<ComparisonReport, LocalError>;
  }
>()("@signature-kit/engine/PdfVerification") {}

export const pdfVerificationLayer = Layer.effect(
  PdfVerification,
  Effect.gen(function* () {
    const documents = yield* Documents;
    const engine = yield* PdfEngine;
    const services = {
      codecs: yield* Codecs,
      digest: yield* Digest.Digest,
      signature: yield* Signature.Signature,
    };
    return PdfVerification.of({
      verify: (revision, options) =>
        engine.withRevision(revision, (source) =>
          Effect.gen(function* () {
            const { parts, hash } = yield* documents[loadRevision](revision.handle);
            const signing = yield* source.signing;
            const result = yield* readVerification(
              signing,
              services,
              parts,
              options,
              hash.checkpoint,
            );
            return { signatures: result.signatures };
          }),
        ),
      compare: Effect.fn(function* (sent, returned, options) {
        yield* documents.validate(sent);
        const base = yield* documents[loadRevision](sent.handle);
        return yield* engine.withRevision(returned, (target) =>
          Effect.gen(function* () {
            const result = yield* documents[loadRevision](returned.handle);
            const prefix = partsHavePrefix(
              base.parts,
              base.byteLength,
              result.parts,
              result.byteLength,
            );
            return yield* comparePdfRevisionsCore(
              yield* target.signing,
              services,
              prefix,
              base.byteLength,
              result.parts,
              options,
              base.hash.checkpoint,
              base.hash.state,
            );
          }),
        );
      }),
    });
  }),
);
