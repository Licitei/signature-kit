import { Cursor } from "./cursor.js";
import type { Digest, Signature } from "effect/crypto";
import { digestAlgorithm, HashAlgorithmSchema } from "./crypto/config.js";
import type { HashAlgorithm } from "./crypto/config.js";
import { evaluateRevocation } from "./validation/revocation.js";
import type { RevocationEvidence } from "./validation/revocation.js";
import {
  collectTimestamps,
  isProof,
  isProtected,
  judgeTimestamps,
  mayLackEvidence,
  mergeEvidence,
  mergeStored,
  signatureTimes,
  timestampEvidence,
} from "./validation/timestamps.js";
import type { JudgedTimestamp, LocatedEvidence, TimestampSource } from "./validation/timestamps.js";
import { verifyDetachedSignedDataEvidence } from "./cms/verify.js";
import type { DetachedContent, SignatureOutcome } from "./cms/verify.js";
import { CmsError, CmsErrorCodeValue, CmsOperationValue } from "./cms/config.js";
import { dedicatedBytes, recordCopy } from "./bytes.js";
import type { RevisionHash } from "./revision-hash.js";
import type { PdfCoreSigningSession } from "./wasm/pdf-core.js";
import { isSigningChangeKind, PdfCoreError, PdfCoreErrorCodeValue } from "./wasm/config.js";
import type {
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
import { pdfDocumentFaultCodes } from "./engine-internals.js";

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

const reportChanges = ({
  changes,
  pageContentChanged,
  signedTextNotChecked,
}: PdfCoreRevisionChanges) => {
  const recognised = changes.filter(({ kind }) => kind !== "unknown");
  const unknown = changes.filter(({ kind }) => kind === "unknown");
  return {
    recognised,
    unknown,
    recognisedObjectCount: countObjects(recognised),
    unknownObjectCount: countObjects(unknown),
    pageContentChanged,
    ...(signedTextNotChecked === undefined ? {} : { signedTextNotChecked }),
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

const END_OF_LINE_BYTES = 2;

const revisionHolding = (revisions: ReadonlyArray<number>, rangeEnd: number | undefined) =>
  rangeEnd === undefined
    ? undefined
    : revisions.findLast((revisionEnd) => revisionEnd <= rangeEnd + END_OF_LINE_BYTES);

const validSignatureFields = (
  signatures: ReadonlyArray<PdfSignatureVerification>,
  revisions: ReadonlyArray<number>,
): ReadonlyMap<number, ReadonlySet<string>> => {
  const byEnd = new Map<number, Set<string>>();
  for (const { kind, integrity, coverage, fieldName } of signatures) {
    if (kind !== "signature" || integrity !== "valid" || fieldName === undefined) continue;
    const end = revisionHolding(revisions, coverage.revisionEnd);
    if (end === undefined) continue;
    const names = byEnd.get(end) ?? new Set<string>();
    names.add(fieldName);
    byEnd.set(end, names);
  }
  return byEnd;
};

const withVerifiedSignatures = (
  report: PdfCoreRevisionChanges,
  signed: ReadonlyMap<number, ReadonlySet<string>>,
): PdfCoreRevisionChanges => ({
  ...report,
  changes: report.changes.map((change) =>
    change.kind !== "signature" ||
    change.change !== "added" ||
    (change.fieldNames.length > 0 &&
      change.fieldNames.every((name) => signed.get(change.revisionEnd)?.has(name) === true))
      ? change
      : { ...change, kind: "unknown" },
  ),
});

const validationDataRevisions = (
  changes: ReadonlyArray<PdfCoreRevisionChanges["changes"][number]>,
): ReadonlySet<number> =>
  new Set(changes.filter(({ kind }) => kind === "dss").map(({ revisionEnd }) => revisionEnd));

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

export const violatesFieldLock = (
  fieldLocks: PdfCoreRevisionChanges["policies"][number]["fieldLocks"],
  { fieldNames }: PdfCoreRevisionChanges["changes"][number],
): boolean =>
  fieldLocks.some(({ action, fields }) =>
    fieldNames.some((name) => {
      const listed = fields.some((field) => name === field || name.startsWith(`${field}.`));
      if (action === "Include") return fields.length === 0 || listed;
      if (action === "Exclude") return !listed;
      return true;
    }),
  );

export const reportPolicy = (
  policy: PdfCoreRevisionChanges["policies"][number],
  { changes, pageContentChanged }: PdfCoreRevisionChanges,
  signatureFields: ReadonlyArray<string> = [],
  verifiedTimestamps: ReadonlyArray<VerifiedDocumentTimestamp> = [],
): PdfSignatureVerification["mdp"] => {
  const { docMdp, fieldLocks } = policy;
  if (docMdp === undefined && fieldLocks.length === 0) return undefined;
  const allows = (level: number) => docMdp === undefined || docMdp >= level;
  const permittedChanges = [];
  const violations = [];
  const signed = fieldsBy(changes, "signature");
  const stamped = verifiedTimestampFields(verifiedTimestamps);
  const preservedRevisions = validationDataRevisions(changes);
  const signatureNames = new Set(signatureFields);
  for (const change of changes) {
    const { kind, fieldNames, revisionEnd } = change;
    const stampedFields = stamped.get(revisionEnd);
    const mixedWithSignature = signed.has(revisionEnd);
    const preservation =
      change.change !== "removed" &&
      (kind === "dss" ||
        (kind === "metadata" &&
          (preservedRevisions.has(revisionEnd) || stampedFields !== undefined)) ||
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
    const unsignedRubric =
      !signed.has(revisionEnd) &&
      fieldNames.some((name) => rubricSignatureName(name) !== undefined);
    const docPermits =
      allows(2) &&
      ((kind === "metadata" && change.change !== "removed") ||
        (kind === "formValue" && change.change !== "removed" && !unsignedRubric) ||
        ((kind === "fieldAppearance" || kind === "widgetAppearance") &&
          !unsignedRubric &&
          fieldNames.length > 0 &&
          change.change !== "removed" &&
          !fieldNames.some((name) => signatureNames.has(name))) ||
        (isSigningChangeKind(kind) &&
          (kind === "signature"
            ? change.change === "added" && signed.has(revisionEnd)
            : ownFields(change, signed.get(revisionEnd)))) ||
        (allows(3) && (kind === "annotation" || kind === "link")));
    if (violatesFieldLock(fieldLocks, change) || !docPermits) violations.push(change);
    else permittedChanges.push(change);
  }
  return {
    docMdp,
    fieldLocks,
    permittedChanges,
    violations,
    pageContentViolation: pageContentChanged,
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
      Traced.withSpan("local.crypto.digest"),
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
  readonly tsaPaths: ReadonlyArray<readonly Uint8Array[]>;
  readonly tsaRevocationEmbedded: boolean;
  readonly timestamped: boolean;
  readonly timestampsConclusive: boolean;
  readonly timestampsContradictory: boolean;
  readonly contentTimestamp: JudgedTimestamp | undefined;
  readonly archived: boolean;
  readonly createdAfter: Date | undefined;
  readonly outcome: SignatureOutcome;
  readonly signerReport: SignerReport;
  readonly cmsCertificates: ReadonlyArray<Uint8Array>;
  readonly certificatePath: ReadonlyArray<Uint8Array>;
  readonly pathFailure: CertificationPathFailure | undefined;
  readonly revocation: RevocationEvidence;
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
  extra?: PdfValidationData & { readonly horizon?: Date },
  warmPrefix?: RevisionHash["state"],
): Effect.fn.Return<
  PdfVerificationReport & {
    readonly revisions: readonly number[];
    readonly evidence: ReadonlyArray<SignatureEvidence | undefined>;
    readonly changes: ReadonlyArray<PdfCoreRevisionChanges | undefined>;
    readonly fields: PdfCoreSignatureFields;
    readonly verifiedTimestamps: ReadonlyArray<VerifiedDocumentTimestamp>;
    readonly timestamps: ReadonlyArray<JudgedTimestamp>;
    readonly revocation: RevocationEvidence;
  },
  LocalError
> {
  const parts: ReadonlyArray<Uint8Array> = isSingleBytes(pdf) ? [pdf] : pdf;
  const byteLength = partsByteLength(parts);
  const options = yield* Schema.decodeUnknownEffect(PdfVerifyOptionsSchema)(input).pipe(
    Effect.mapError(LocalError.fromSchemaIssue("pdfReadFailed", "PdfVerifyOptions")),
  );
  const { codecs, digest } = services;
  const at = options.at ?? new Date(yield* Clock.currentTimeMillis);
  const horizon = extra?.horizon ?? at;
  const evaluationTime = {
    at,
    source: options.at === undefined ? "clock" : "caller",
  } satisfies PdfSignatureVerification["evaluationTime"];
  const tsaTrust = options.tsaTrust ?? [];
  const roots = (options.trust?.length ?? 0) > 0 ? options.trust : undefined;
  yield* Effect.annotateCurrentSpan("byteLength", byteLength);
  const analysis = yield* signing
    .signatures("verification")
    .pipe(Effect.mapError(technicalFailure));
  const fields = yield* signing.fields.pipe(Effect.mapError(technicalFailure));
  const report = {
    dictionaries: analysis.dictionaries.flatMap(({ kind, ...dictionary }) =>
      kind === "usageRights" ? [] : [{ ...dictionary, kind }],
    ),
  };
  const unreported = fields.fields.some(
    ({ signature }) =>
      signature?.byteRange !== undefined &&
      !analysis.dictionaries.some(({ byteRangeValues }) =>
        byteRangeValues?.every((value, index) => value === signature.byteRange?.[index]),
      ),
  );
  if (unreported || (analysis.failure !== undefined && analysis.failure !== "invalidByteRange")) {
    return yield* new LocalError({ code: "pdfReadFailed" });
  }
  const usageRights = analysis.dictionaries.length - report.dictionaries.length;
  const dss = yield* contentEvidence(signing.validationData);
  const embeddedData = Option.getOrUndefined(dss);
  const certificates = [...(embeddedData?.certificates ?? []), ...(extra?.certificates ?? [])];
  const supplied = mergeEvidence([
    { ocsp: extra?.ocsp ?? [], crls: extra?.crls ?? [] },
    { ocsp: options.tsaRevocation?.ocsp ?? [], crls: options.tsaRevocation?.crls ?? [] },
  ]);
  const sharedWarmPrefix = report.dictionaries.length >= 2 ? warmPrefix : undefined;
  const evidence: (SignatureEvidence | undefined)[] = report.dictionaries.map(() => undefined);
  const revisionChanges: (PdfCoreRevisionChanges | undefined)[] = report.dictionaries.map(
    () => undefined,
  );
  const fieldFor = (range: PdfCorePreparedSignature["byteRange"]) =>
    fields.fields.find(({ signature }) =>
      signature?.byteRange?.every((value, index) => value === range[index]),
    );
  const signatureFieldNames = fields.fields.map(({ name }) => name);
  const lastTimestampOffset = Math.max(
    ...report.dictionaries.flatMap(({ kind, byteRangeValues }) =>
      kind === "documentTimestamp" && byteRangeValues !== undefined ? [byteRangeValues[1]] : [],
    ),
  );
  const rangeDigest = (
    range: PdfCorePreparedSignature["byteRange"],
    operation: typeof CmsOperationValue.verify | typeof CmsOperationValue.timestamp,
  ) => {
    const digestRange = pdfRangeDigest(digest, parts, range, prefix, sharedWarmPrefix, operation);
    return Cache.makeWith(
      (algorithm: HashAlgorithm) => {
        const hash = A1Hash.literals.find((candidate) => candidate === algorithm);
        return hash === undefined
          ? digest.digest(digestAlgorithm(algorithm), signedPartsBytes(parts, range))
          : digestRange(hash);
      },
      { capacity: HashAlgorithmSchema.literals.length },
    );
  };
  const opened = yield* Effect.forEach(
    report.dictionaries,
    Effect.fnUntraced(function* (dictionary) {
      const range = dictionary.byteRangeValues;
      if (range === undefined || range[0] !== 0) return undefined;
      const contents = yield* signaturePartsContents(parts, byteLength, dictionary).pipe(
        Effect.option,
      );
      if (Option.isNone(contents)) return undefined;
      const revisionEnd = range[2] + range[3];
      const changes = yield* contentEvidence(signing.changes(revisionEnd));
      if (Option.isNone(changes)) return undefined;
      const supported = (
        dictionary.kind === "documentTimestamp"
          ? ["ETSI.RFC3161"]
          : ["ETSI.CAdES.detached", "adbe.pkcs7.detached"]
      ).includes(dictionary.subFilter ?? "");
      const der = supported
        ? yield* contentEvidence(
            decodeSignatureContents(contents.value).pipe(
              Effect.flatMap((padded) => codecs.unpad(padded, CmsOperationValue.parse)),
            ),
          )
        : Option.none();
      return {
        range,
        revisionEnd,
        changes: changes.value,
        supported,
        der: Option.getOrUndefined(der),
        digests: yield* rangeDigest(
          range,
          dictionary.kind === "documentTimestamp"
            ? CmsOperationValue.timestamp
            : CmsOperationValue.verify,
        ),
      };
    }),
  );
  const signed = yield* Effect.forEach(
    report.dictionaries,
    Effect.fnUntraced(function* ({ kind }, index) {
      const entry = opened[index];
      if (kind === "documentTimestamp" || entry?.der === undefined) return undefined;
      const { range, digests } = entry;
      const content: DetachedContent = {
        byteLength: range[1] + range[3],
        bytes: () => signedPartsBytes(parts, range),
        digest: (hash) => Cache.get(digests, hash),
      };
      const cmsBytes = dedicatedBytes(entry.der);
      if (cmsBytes.copied) yield* recordCopy("cmsContent", entry.der.byteLength);
      const cms = { cms: cmsBytes.bytes, certificates };
      const primary = yield* verifyDetachedSignedDataEvidence(
        roots === undefined ? cms : { ...cms, trustedRoots: roots, at },
        content,
        services,
      ).pipe(Effect.result);
      const rejection = Result.isFailure(primary) ? primary.failure : undefined;
      const attempt =
        rejection === undefined || rejection._tag === "PdfCoreError" || roots === undefined
          ? primary
          : yield* verifyDetachedSignedDataEvidence(cms, content, services).pipe(Effect.result);
      return { cms, content, rejection, attempt };
    }),
  );
  const sources = report.dictionaries.flatMap(({ kind }, dictionary): Array<TimestampSource> => {
    const entry = opened[dictionary];
    if (entry?.der === undefined) return [];
    const { range, revisionEnd: end, digests } = entry;
    const place = { dictionary, start: range[1], end };
    const digestContent: TimestampSource["digest"] = (hash) => Cache.get(digests, hash);
    if (kind === "documentTimestamp")
      return [{ ...place, kind: "document", der: entry.der, digest: digestContent }];
    const attempt = signed[dictionary]?.attempt;
    if (attempt === undefined || Result.isFailure(attempt)) return [];
    const { result, signatureValue, timestampTokens, contentTimestampTokens } = attempt.success;
    if (!result.valid || signatureValue === undefined) return [];
    return [
      ...timestampTokens.map((der) => ({
        ...place,
        kind: "signature" as const,
        der,
        digest: (hash: HashAlgorithm) => digest.digest(digestAlgorithm(hash), signatureValue),
      })),
      ...contentTimestampTokens.map((der) => ({
        ...place,
        kind: "content" as const,
        der,
        digest: digestContent,
      })),
    ];
  });
  const verifiedSignatures = signed.flatMap((entry) =>
    entry === undefined || Result.isFailure(entry.attempt) ? [] : [entry.attempt.success],
  );
  const embeddedCertificates = [
    ...(embeddedData?.certificates ?? []),
    ...verifiedSignatures.flatMap(({ cmsCertificates }) => cmsCertificates),
  ];
  const { timestamps, rejected } = yield* collectTimestamps(
    sources,
    tsaTrust,
    [...embeddedCertificates, ...(extra?.certificates ?? [])],
    at,
    services,
  ).pipe(Effect.mapError(technicalFailure));
  const dssEvidence = {
    ocsp: embeddedData?.ocsp ?? [],
    crls: embeddedData?.crls ?? [],
    certificates: embeddedData?.certificates ?? [],
  };
  const signedEvidence: ReadonlyArray<LocatedEvidence> = [
    ...signed.flatMap((entry, index) => {
      const end = opened[index]?.revisionEnd;
      return entry === undefined || end === undefined || Result.isFailure(entry.attempt)
        ? []
        : [
            {
              ...entry.attempt.success.revocation,
              certificates: entry.attempt.success.cmsCertificates,
              end,
            },
          ];
    }),
    ...timestamps.map(({ revocation, certificates, end }) => ({
      ...revocation,
      certificates,
      end,
    })),
  ];
  const embeddedEvidence = mergeStored([...signedEvidence, dssEvidence]);
  const embeddedRevocation = { ocsp: embeddedEvidence.ocsp, crls: embeddedEvidence.crls };
  const judged = yield* judgeTimestamps(
    timestamps,
    embeddedEvidence,
    supplied,
    horizon,
    services,
  ).pipe(Effect.mapError(technicalFailure));
  const verifiedTimestamps: ReadonlyArray<VerifiedDocumentTimestamp> = judged.flatMap(
    ({ kind, dictionary, end }) => {
      const range = opened[dictionary]?.range;
      return kind === "document" && range !== undefined
        ? [
            {
              revisionEnd: revisionHolding(fields.revisions, end) ?? end,
              fieldName: fieldFor(range)?.name,
            },
          ]
        : [];
    },
  );
  const verifications = yield* Effect.forEach(
    report.dictionaries,
    (dictionary, dictionaryIndex): Effect.Effect<PdfSignatureVerification, LocalError> =>
      Effect.gen(function* () {
        const range = dictionary.byteRangeValues;
        const field = range === undefined ? undefined : fieldFor(range);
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
        const entry = opened[dictionaryIndex];
        if (entry === undefined) return initial;
        const { range: byteRange, revisionEnd, changes } = entry;
        revisionChanges[dictionaryIndex] = changes;
        const policy = changes.policies.find((candidate) =>
          candidate.byteRange.every((value, index) => value === byteRange[index]),
        );
        const covered = {
          ...initial,
          coverage: {
            kind: revisionEnd === byteLength ? "wholeFile" : "partial",
            revisionEnd,
            bytesAfter: byteLength - revisionEnd,
          },
          fieldName:
            policy?.fieldName === "" ? undefined : (policy?.fieldName ?? initial.fieldName),
        } satisfies PdfSignatureVerification;
        if (dictionary.kind === "documentTimestamp") {
          if (entry.der === undefined) return covered;
          const { timestamp, evidence } = timestampEvidence(
            { judged, rejected },
            "document",
            dictionaryIndex,
            false,
          );
          if (timestamp === undefined)
            return {
              ...covered,
              timestampEvidence: evidence,
              trust: tsaTrust.length === 0 ? "notEvaluated" : "untrusted",
              integrity:
                evidence.kind === "unverified" && evidence.reason === "tsaTrustMissing"
                  ? "unsupported"
                  : "invalid",
            };
          return {
            ...covered,
            integrity: "valid",
            trust: timestamp.path.length === 0 ? "untrusted" : "trusted",
            timestampEvidence: evidence,
            ...(evidence.kind === "verified"
              ? { evaluationTime: { at: evidence.genTime, source: "documentTimestamp" } }
              : {}),
            revocation: timestamp.revocation.report,
          };
        }
        if (!entry.supported) return { ...covered, integrity: "unsupported" };
        const verification = signed[dictionaryIndex];
        if (verification === undefined) return covered;
        const { cms, content, rejection, attempt } = verification;
        if (Result.isFailure(attempt)) return yield* unverifiedSignature(covered, attempt.failure);
        const verifiedValue = attempt.success;
        const firstTrustError: PdfSignatureVerification["trustError"] =
          rejection?._tag === "CmsError" ? rejection.code : undefined;
        const reusedTrusted = roots !== undefined && rejection === undefined;

        const { result, timestampTokens, claimedSigningTime } = verifiedValue;
        const times = signatureTimes(
          { judged, rejected },
          { dictionary: dictionaryIndex, start: byteRange[1], end: revisionEnd },
        );
        const { contradictory, provenBy, incorporated, unresolved } = times;
        const { evidence: signatureTimestampEvidence } = timestampEvidence(
          { judged, rejected },
          "signature",
          dictionaryIndex,
          contradictory,
        );
        const { evidence: contentTimestampEvidence, timestamp: contentTimestamp } =
          timestampEvidence({ judged, rejected }, "content", dictionaryIndex, false);
        const effectiveTime: PdfSignatureVerification["evaluationTime"] =
          provenBy === undefined
            ? evaluationTime
            : {
                at: provenBy.genTime,
                source: provenBy.kind === "signature" ? "signatureTimestamp" : "documentTimestamp",
              };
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
          (!reusedTrusted || effectiveTime !== evaluationTime);
        const trustedResult = needsReevaluateTrust
          ? firstTrustError !== undefined && effectiveTime === evaluationTime
            ? undefined
            : yield* verifyDetachedSignedDataEvidence(
                { ...cms, trustedRoots: roots, at: effectiveTime.at },
                content,
                services,
                verifiedValue.outcome,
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
          embeddedRevocation,
          trustedPath,
          { at: effectiveTime.at, horizon },
          services,
        ).pipe(Effect.mapError(technicalFailure));
        const validationDataEnd = changes.changes.reduce(
          (latest, { kind, revisionEnd: end }) => (kind === "dss" ? Math.max(latest, end) : latest),
          revisionEnd,
        );
        const covering = sources.filter(
          ({ kind, start }) => kind === "document" && start >= revisionEnd,
        );
        const isLast = ({ kind, start }: JudgedTimestamp) =>
          kind === "document" && start === lastTimestampOffset && start >= validationDataEnd;
        const stamps = incorporated.filter(({ revocation }) => revocation.status !== "revoked");
        const hasValidationData =
          embeddedData !== undefined && embeddedData.crls.length + embeddedData.ocsp.length > 0;
        const observedLevel: PdfLtvLevel | undefined =
          dictionary.subFilter !== "ETSI.CAdES.detached"
            ? undefined
            : timestampTokens.length === 0 && covering.length === 0
              ? "B-B"
              : !hasValidationData
                ? "B-T"
                : covering.some(({ start }) => start >= validationDataEnd)
                  ? "B-LTA"
                  : "B-LT";
        const archive = contradictory
          ? undefined
          : stamps
              .filter(
                (stamp) =>
                  stamp.kind === "document" && isProof(stamp) && stamp.start >= validationDataEnd,
              )
              .reduce<JudgedTimestamp | undefined>(
                (last, stamp) => (last === undefined || stamp.start > last.start ? stamp : last),
                undefined,
              );
        const archived =
          archive !== undefined &&
          (yield* Effect.gen(function* () {
            const coveredBy = (start: number) =>
              mergeStored([...signedEvidence.filter(({ end }) => end <= start), dssEvidence]);
            const covered = coveredBy(archive.start);
            const signer = yield* evaluateRevocation(
              covered,
              trustedPath,
              { at: effectiveTime.at, horizon },
              services,
            );
            if (signer.kind !== "verified" || signer.result.status !== "good") return false;
            if (
              !isLast(archive) &&
              !(yield* isProtected(
                archive,
                judged,
                coveredBy(lastTimestampOffset),
                horizon,
                services,
              ))
            )
              return false;
            const earlier = yield* Effect.forEach(
              stamps.filter(({ end }) => end <= archive.start),
              (stamp) => isProtected(stamp, judged, covered, horizon, services),
            );
            return earlier.every(Boolean);
          }).pipe(Effect.mapError(technicalFailure)));
        evidence[dictionaryIndex] = {
          observedLevel,
          tsaPaths: stamps.map(({ path }) => path),
          tsaRevocationEmbedded:
            stamps.length > 0 && !unresolved && stamps.every(({ selfContained }) => selfContained),
          timestamped: !contradictory && stamps.some(({ kind }) => kind !== "content"),
          timestampsConclusive:
            !contradictory &&
            !times.ownRejected &&
            incorporated.every(
              (stamp) => isProof(stamp) || (isLast(stamp) && mayLackEvidence(stamp)),
            ),
          timestampsContradictory: contradictory,
          contentTimestamp,
          archived,
          createdAfter: times.createdAfter,
          outcome: verifiedValue.outcome,
          signerReport: verifiedValue.signerReport,
          cmsCertificates: verifiedValue.cmsCertificates,
          certificatePath: trustedPath,
          pathFailure: trusted?.pathFailure,
          revocation: embeddedRevocation,
          certificates,
          byteRange,
          subFilter: dictionary.subFilter,
        };
        const ltvLevel: PdfLtvLevel | undefined = !result.valid
          ? undefined
          : trust !== "trusted" ||
              (effectiveTime.source !== "signatureTimestamp" &&
                effectiveTime.source !== "documentTimestamp")
            ? "B-B"
            : !hasValidationData ||
                revocationReport.kind !== "verified" ||
                revocationReport.result.status !== "good" ||
                unresolved ||
                stamps.some((stamp) => !isLast(stamp) && !stamp.selfContained)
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
          timestampEvidence: signatureTimestampEvidence,
          ...(contentTimestampEvidence.kind === "absent" ? {} : { contentTimestampEvidence }),
          ...(times.createdAfter === undefined ? {} : { createdAfter: times.createdAfter }),
          evaluationTime: effectiveTime,
          trust,
          ...(trustError === undefined ? {} : { trustError }),
          revocation: revocationReport,
          ltvLevel,
        };
      }),
  );
  const signedFields = validSignatureFields(verifications, fields.revisions);
  const provenChanges = revisionChanges.map((changes) =>
    changes === undefined ? undefined : withVerifiedSignatures(changes, signedFields),
  );
  const signatures = verifications.map((verification, index): PdfSignatureVerification => {
    const changes = provenChanges[index];
    const found = revisionChanges[index]?.changes;
    const range = report.dictionaries[index]?.byteRangeValues;
    if (changes === undefined || range === undefined) return verification;
    const policy = changes.policies.find(({ byteRange }) =>
      byteRange.every((value, position) => value === range[position]),
    );
    const mdp =
      policy === undefined
        ? undefined
        : reportPolicy(policy, changes, signatureFieldNames, verifiedTimestamps);
    if (mdp === undefined) return { ...verification, changes: reportChanges(changes), mdp };
    const recorded = new Map(
      changes.changes.map((change, position) => [change, found?.[position] ?? change]),
    );
    return {
      ...verification,
      changes: reportChanges(changes),
      mdp: {
        ...mdp,
        violations: mdp.violations.map((violation) => recorded.get(violation) ?? violation),
      },
    };
  });
  return {
    signatures,
    ...(usageRights === 0 ? {} : { usageRightsSignatures: usageRights }),
    revisions: fields.revisions,
    evidence,
    changes: provenChanges,
    fields,
    verifiedTimestamps,
    timestamps: judged,
    revocation: embeddedRevocation,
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
  const changes = sentPreserved
    ? reportChanges(
        withVerifiedSignatures(baseline.value, validSignatureFields(allSignatures, revisions)),
      )
    : undefined;
  const lastRevisionEnd = revisions.at(-1) ?? 0;
  const trailingBytes = hasNonWhitespaceFrom(returned, lastRevisionEnd);
  const signatures = sentPreserved
    ? allSignatures.filter(
        ({ coverage }) => coverage.revisionEnd === undefined || coverage.revisionEnd > sentLength,
      )
    : allSignatures;
  const signedFields = new Map<number, Set<string>>();
  for (const { coverage, fieldName } of signatures) {
    const revisionEnd = revisionHolding(revisions, coverage.revisionEnd);
    if (revisionEnd === undefined || fieldName === undefined) continue;
    const names = signedFields.get(revisionEnd) ?? new Set<string>();
    names.add(fieldName);
    signedFields.set(revisionEnd, names);
  }
  const timestampEnds = new Set(
    signatures
      .filter(({ kind, integrity }) => kind === "documentTimestamp" && integrity === "valid")
      .map(({ coverage }) => revisionHolding(revisions, coverage.revisionEnd)),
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
        revisionHolding(revisions, coverage.revisionEnd) === revisionEnd &&
        fieldName === rubricSignatureName(name),
    );
  const ownSigningChange = (change: PdfCoreRevisionChanges["changes"][number]) => {
    const { kind, revisionEnd, fieldNames } = change;
    const owned = signedFields.get(revisionEnd);
    if (owned === undefined) return false;
    return (
      ownFields(change, owned) ||
      (kind === "signature" && change.change === "modified" && fieldNames.length === 0) ||
      (fieldNames.length > 0 &&
        fieldNames.every((name) => owned.has(name) || ownRubric(name, revisionEnd)))
    );
  };
  const preservedRevisions = validationDataRevisions(changes?.recognised ?? []);
  const unexpected =
    changes?.recognised.some((entry) => {
      const { kind, change, revisionEnd, fieldNames } = entry;
      return (
        change === "removed" ||
        (kind !== "dss" &&
          !(
            kind === "metadata" &&
            (signedFields.has(revisionEnd) ||
              timestampEnds.has(revisionEnd) ||
              preservedRevisions.has(revisionEnd))
          ) &&
          !(
            kind === "formValue" &&
            change === "modified" &&
            fieldNames.length === 1 &&
            ownRubric(fieldNames[0], revisionEnd)
          ) &&
          !(kind === "docTimeStamp" && timestampEnds.has(revisionEnd)) &&
          !((kind === "link" || isSigningChangeKind(kind)) && ownSigningChange(entry)))
      );
    }) ?? false;
  const mdpViolation = allSignatures.some(
    ({ mdp }) => mdp !== undefined && (mdp.pageContentViolation || mdp.violations.length > 0),
  );
  const unknown = (changes?.unknownObjectCount ?? 0) > 0;
  const untrusted = signatures.some(({ trust }) => trust === "untrusted");
  const revoked = allSignatures.some(
    ({ revocation }) => revocation.kind === "verified" && revocation.result.status === "revoked",
  );
  const covered = [...(changes?.recognised ?? []), ...(changes?.unknown ?? [])].some(
    ({ coversSignedText }) => coversSignedText === true,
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
  if (covered) reasons.push("signedTextCovered");
  const notChecked = changes?.signedTextNotChecked === true;
  if (notChecked) reasons.push("signedTextNotChecked");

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
                : covered
                  ? "signedTextCovered"
                  : notChecked
                    ? "signedTextNotChecked"
                    : "signedAsExpected",
    reasons,
  };
}, Traced.withSpan("local.pdf.compare"));
