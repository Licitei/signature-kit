import type { makeDetachedSigner } from "./cms/detached.js";
import { Context, Effect, Match, Schema } from "effect";
import * as Transferable from "effect/workers/Transferable";
import { bytesEqual, recordCopy } from "./bytes.js";
import { A1Hash, A1SigningProfile } from "./a1-certificate.js";
import { IcpBrasilPadesPolicy } from "./cms/icp-brasil.js";
import type { CmsError } from "./cms/config.js";
import type { A1Sessions, Documents, PdfEngine, PdfRevision } from "./engine.js";
import {
  decodeSignatureContents,
  embedPreparedSignature,
  validUpdateRange,
} from "./pdf-contents.js";
import {
  A1SessionBinding,
  LocalError,
  PdfPreparationPolicy,
  PdfPrepareOptionsSchema,
  PdfWidget,
} from "./rpc-signing.js";
import type { PdfPreparation, PdfSignatureBadge } from "./rpc-signing.js";
import {
  PdfCorePrepareSignatureRequestSchema,
  PdfCorePreparedUpdateSchema,
  isSigningChangeKind,
} from "./wasm/config.js";
import type {
  PdfCoreError,
  PdfCoreErrorCode,
  PdfCorePrepareSignatureRequest,
  PdfCoreSignatureFields,
} from "./wasm/config.js";
import type { PdfCoreSigningVerificationSession } from "./wasm/pdf-core.js";

export const localComputeBytes = 1024 * 1024;
export const helperByteBudget = 64 * 1024 * 1024;

export const computePlacement = (byteLength: number) =>
  byteLength >= localComputeBytes ? "local" : "helper";

export const noteHelperHandoff = (byteLength: number) => recordCopy("helperHandoff", byteLength);

export const ResolvedPdfPrepareOptionsSchema = Schema.Struct({
  ...PdfPrepareOptionsSchema.fields,
  policy: PdfPreparationPolicy,
  field: PdfCorePrepareSignatureRequestSchema.fields.field,
});
export type ResolvedPdfPrepareOptions = (typeof ResolvedPdfPrepareOptionsSchema)["Type"];

const ClonedBytes = Transferable.schema(Schema.Uint8Array, () => []);

export const PrepareComputeInputSchema = Schema.Struct({
  options: ResolvedPdfPrepareOptionsSchema,
  defaultLines: Schema.Array(Schema.String),
  date: Schema.String,
  profile: Schema.optional(A1SigningProfile),
  signedAt: Schema.optional(Schema.Date),
  badgePdf: Schema.optional(ClonedBytes),
  rubricCaption: Schema.optional(Schema.String),
  contentsCapacity: PdfCorePrepareSignatureRequestSchema.fields.contentsCapacity,
  hash: Schema.optional(A1Hash),
});
export type PrepareComputeInput = (typeof PrepareComputeInputSchema)["Type"];

export const PreparedComputeSchema = Schema.Struct({
  widget: PdfWidget,
  prepared: Schema.Struct({
    ...PdfCorePreparedUpdateSchema.fields,
    appendix: ClonedBytes,
    digest: Schema.optional(Schema.Uint8Array),
    hasBadge: Schema.optional(Schema.Boolean),
    hasRubric: Schema.optional(Schema.Boolean),
  }),
});
export type PreparedCompute = (typeof PreparedComputeSchema)["Type"];

const SignPreparedSchema = Schema.Struct({
  ...PdfCorePreparedUpdateSchema.fields,
  appendix: ClonedBytes,
  hasBadge: Schema.optional(Schema.Boolean),
  hasRubric: Schema.optional(Schema.Boolean),
});

export const SignComputeInputSchema = Schema.Struct({
  session: A1SessionBinding,
  policy: PdfPrepareOptionsSchema.fields.policy,
  signedAt: Schema.Date,
  digest: ClonedBytes,
  prepared: SignPreparedSchema,
});
export type SignComputeInput = (typeof SignComputeInputSchema)["Type"];

export const HelperSignComputeInputSchema = Schema.Struct({
  ...SignComputeInputSchema.fields,
  prepared: Schema.optional(SignPreparedSchema),
});
export type HelperSignComputeInput = (typeof HelperSignComputeInputSchema)["Type"];

export type ComputeSource = {
  readonly key: string;
  readonly revision: PdfRevision;
};

export type SignatureComputeService = {
  readonly prepare: (
    source: ComputeSource,
    input: PrepareComputeInput,
  ) => Effect.Effect<PreparedCompute, LocalError>;
  readonly sign: (
    source: ComputeSource,
    input: SignComputeInput,
  ) => Effect.Effect<Uint8Array<ArrayBuffer>, LocalError>;
  readonly release: (key: string) => Effect.Effect<void>;
};

export class SignaturePool extends Context.Service<
  SignaturePool,
  SignatureComputeService & {
    readonly size: number;
    readonly available: Effect.Effect<number, LocalError>;
    readonly prewarm: Effect.Effect<void, LocalError>;
  }
>()("@signature-kit/engine/SignaturePool") {}

export type BadgeRenderer = (
  session: A1SessionBinding,
  size: readonly [number, number],
  badge: PdfSignatureBadge,
  profile: A1SigningProfile,
  preparedAt: Date,
) => Effect.Effect<Uint8Array, LocalError>;

export const resolveWidget = Effect.fnUntraced(function* (
  report: PdfCoreSignatureFields,
  { field, appearance }: PrepareComputeInput["options"],
): Effect.fn.Return<PdfWidget, LocalError> {
  if (report.docMdp === 1) return yield* new LocalError({ code: "documentLocked" });

  const matching = report.fields.filter(({ name }) => name === field.name);
  const selected = matching[0];
  if (matching.length > 1) return yield* new LocalError({ code: "fieldAmbiguous" });
  if (selected?.signed === true) return yield* new LocalError({ code: "fieldSigned" });
  if (field.kind === "create") {
    if (selected !== undefined) return yield* new LocalError({ code: "fieldAmbiguous" });
    return appearance.kind === "none"
      ? { kind: "invisible" }
      : { kind: "visible", page: field.page, rect: field.rect };
  }
  if (selected === undefined) return yield* new LocalError({ code: "fieldNotFound" });
  if (appearance.kind === "none") return { kind: "invisible" };
  const [widget] = selected.widgets;
  if (selected.widgets.length !== 1 || widget?.page === undefined || widget.rect === undefined) {
    return yield* new LocalError({ code: "fieldAmbiguous" });
  }
  return { kind: "visible", page: widget.page, rect: widget.rect };
});

export const displayedSize = (
  report: PdfCoreSignatureFields,
  widget: PdfWidget,
): readonly [number, number] | undefined => {
  if (widget.kind === "invisible") return undefined;
  const [left, bottom, right, top] = widget.rect;
  const rotate = report.rotatedPages?.find(({ page }) => page === widget.page)?.rotate;
  return rotate === 90 || rotate === 270
    ? [top - bottom, right - left]
    : [right - left, top - bottom];
};

const appearanceFor = (
  box: readonly [number, number] | undefined,
  lines: readonly string[],
): PdfCorePrepareSignatureRequest["appearance"] => {
  if (box === undefined) return { kind: "none" };
  const [width, height] = box;
  const size = Math.max(
    1,
    Math.min(
      10,
      (height - 4) / Math.max(lines.length, 1) / 1.2,
      (width - 4) / Math.max(...lines.map((line) => line.length), 1),
    ),
  );
  return {
    kind: "visible",
    lines: lines.map((text, index) => ({
      text,
      font: index === 0 ? "Helvetica-Bold" : "Helvetica",
      size,
      position: [2, Math.max(0, height - 2 - size * (1 + index * 1.2))],
      color: [0],
    })),
  };
};

export const prepareErrorCode = (code: PdfCoreErrorCode): LocalError["code"] =>
  Match.value(code).pipe(
    Match.withReturnType<LocalError["code"]>(),
    Match.when("pdfCore.DOCUMENT_LOCKED", () => "documentLocked"),
    Match.when("pdfCore.FIELD_AMBIGUOUS", () => "fieldAmbiguous"),
    Match.when("pdfCore.FIELD_NOT_FOUND", () => "fieldNotFound"),
    Match.when("pdfCore.FIELD_SIGNED", () => "fieldSigned"),
    Match.orElse(() => "pdfPrepareFailed"),
  );

const selfVerify = Effect.fn("local.pdf.selfVerify")(function* (
  prepared: SignComputeInput["prepared"],
  sourceLength: number,
  sourceRevisionEnd: number,
  verifyCms: (cms: Uint8Array) => Effect.Effect<boolean, CmsError>,
  signed: Uint8Array,
  signing: PdfCoreSigningVerificationSession,
) {
  const { contentsStart, contentsEnd, byteRange } = prepared;
  const [, firstLength, secondStart] = byteRange;
  const byteLength = sourceLength + signed.byteLength;
  yield* Effect.annotateCurrentSpan("byteLength", byteLength);
  if (
    !validUpdateRange(prepared, sourceLength) ||
    signed.byteLength !== prepared.appendix.byteLength
  )
    return yield* new LocalError({ code: "selfVerificationFailed", check: "byteRange" });

  const holeStart = contentsStart - sourceLength;
  const holeEnd = contentsEnd - sourceLength;
  if (signed[holeStart - 1] !== 0x3c || signed[holeEnd] !== 0x3e) {
    return yield* new LocalError({ code: "selfVerificationFailed", check: "contentsDelimiters" });
  }
  const reportEffect = signing.signatures("verification").pipe(
    Effect.mapError(
      ({ code }) =>
        new LocalError({
          code: "selfVerificationFailed",
          check: "signatureDictionary",
          pdfCode: code,
        }),
    ),
  );
  const verify = decodeSignatureContents(signed.subarray(holeStart, holeEnd)).pipe(
    Effect.withSpan("local.pdf.decodeContents"),
    Effect.mapError(
      () => new LocalError({ code: "selfVerificationFailed", check: "cmsSignature" }),
    ),
    Effect.flatMap((cms) =>
      verifyCms(cms).pipe(
        Effect.withSpan("local.pdf.checkCms"),
        Effect.mapError(
          ({ code }) =>
            new LocalError({
              code: "selfVerificationFailed",
              check: "cmsSignature",
              cmsCode: code,
            }),
        ),
      ),
    ),
  );
  const revisionChanges = signing.changes(sourceRevisionEnd).pipe(
    Effect.mapError(
      ({ code }) =>
        new LocalError({
          code: "selfVerificationFailed",
          check: "revisionChanges",
          pdfCode: code,
        }),
    ),
  );
  const [report, result, changes] = yield* Effect.all([reportEffect, verify, revisionChanges], {
    concurrency: 3,
  });
  const signature = report.dictionaries.find(
    (dictionary) =>
      dictionary.kind === "signature" &&
      dictionary.contents?.valueStart === firstLength &&
      dictionary.contents.valueEnd === secondStart &&
      dictionary.byteRangeValues?.every((value, index) => value === byteRange[index]),
  );
  if (report.failure !== undefined || signature === undefined) {
    return yield* new LocalError({ code: "selfVerificationFailed", check: "signatureDictionary" });
  }
  if (!result) {
    return yield* new LocalError({ code: "selfVerificationFailed", check: "cmsSignature" });
  }

  if (
    changes.pageContentChanged ||
    changes.changes.some(
      ({ kind, change }) =>
        change === "removed" ||
        (!isSigningChangeKind(kind) &&
          !(kind === "link" && prepared.hasBadge === true) &&
          !(kind === "formValue" && prepared.hasRubric === true)),
    ) ||
    !changes.changes.some(
      ({ kind, change, revisionEnd }) =>
        kind === "signature" && change === "added" && revisionEnd === byteLength,
    )
  )
    return yield* new LocalError({ code: "selfVerificationFailed", check: "unexpectedChanges" });
});

export const padesPolicy = (policy: PdfPreparation["binding"]["policy"]) =>
  policy === "icpBrasilAdRbV11"
    ? IcpBrasilPadesPolicy.adRbV11
    : policy === "cades"
      ? undefined
      : IcpBrasilPadesPolicy[policy];

export const signingFailure = (error: LocalError | CmsError | PdfCoreError) =>
  error._tag === "LocalError"
    ? error
    : new LocalError({
        code: "signFailed",
        ...(error._tag === "CmsError" ? { cmsCode: error.code } : { pdfCode: error.code }),
      });

export const signPrepared = Effect.fnUntraced(function* (
  revision: PdfRevision,
  {
    prepared,
    digest,
    signedAt,
    policy,
  }: Pick<SignComputeInput, "prepared" | "digest" | "signedAt"> & {
    readonly policy: PdfPreparation["binding"]["policy"];
  },
  bindCms: Effect.Success<ReturnType<typeof makeDetachedSigner>>,
  sign: (attributes: Uint8Array) => Effect.Effect<Uint8Array, LocalError | CmsError>,
  timestamp?: (cms: Uint8Array) => Effect.Effect<Uint8Array, CmsError | PdfCoreError>,
) {
  const detached = yield* bindCms({
    messageDigest: digest,
    signingTime: signedAt,
    icpBrasil: padesPolicy(policy),
  });
  const base = yield* detached
    .sign(sign)
    .pipe(Effect.withSpan("local.pdf.cms", { attributes: { policy } }));
  if (timestamp !== undefined && !(yield* detached.verify(base)))
    return yield* new LocalError({ code: "selfVerificationFailed", check: "cmsSignature" });
  const cms = timestamp === undefined ? base : yield* timestamp(base);
  const verify =
    timestamp === undefined
      ? detached.verify
      : (bytes: Uint8Array) =>
          Effect.succeed(
            bytesEqual(bytes.subarray(0, cms.length), cms) &&
              bytes.subarray(cms.length).every((byte) => byte === 0),
          );
  const sourceLength = revision.byteLength;
  const signed = yield* embedPreparedSignature(
    {
      pdf: prepared.appendix,
      contentsStart: prepared.contentsStart - sourceLength,
      contentsEnd: prepared.contentsEnd - sourceLength,
    },
    cms,
  ).pipe(Effect.withSpan("local.pdf.embed"));
  const sourceRevisionEnd = (yield* revision.fields).revisions.at(-1);
  if (sourceRevisionEnd === undefined || sourceRevisionEnd > sourceLength)
    return yield* new LocalError({ code: "selfVerificationFailed", check: "revisionChanges" });
  yield* revision.check(signed, (document) =>
    selfVerify(prepared, sourceLength, sourceRevisionEnd, verify, signed, document),
  );
  return signed;
});

export const makeLocalCompute = (
  a1: Context.Service.Shape<typeof A1Sessions>,
  renderBadge?: BadgeRenderer,
): SignatureComputeService => ({
  prepare: Effect.fnUntraced(function* ({ revision }, input) {
    const { options, defaultLines, date, contentsCapacity } = input;
    const report = yield* revision.fields;
    const widget = yield* resolveWidget(report, options);
    const size = displayedSize(report, widget);
    const lines = options.appearance.kind === "visible" ? options.appearance.lines : undefined;
    let appearance = appearanceFor(size, lines ?? defaultLines);
    if (options.appearance.kind === "badge" && size !== undefined) {
      if (input.badgePdf !== undefined) {
        appearance = { kind: "vector", pdf: input.badgePdf };
      } else {
        if (renderBadge === undefined) {
          return yield* new LocalError({ code: "operationUnavailable" });
        }
        if (input.profile === undefined || input.signedAt === undefined) {
          return yield* new LocalError({ code: "pdfPrepareFailed" });
        }
        const vector = yield* renderBadge(
          options.session,
          size,
          options.appearance,
          input.profile,
          input.signedAt,
        );
        appearance = { kind: "vector", pdf: vector };
      }
    }
    if (options.appearance.kind === "stamp") {
      if (widget.kind !== "visible" || size === undefined || size[0] <= 0 || size[1] <= 0) {
        return yield* new LocalError({ code: "stampNeedsVisibleField" });
      }
      appearance = { kind: "vector", pdf: options.appearance.pdf };
    }
    const requested = options.rubric;
    const rubric =
      requested === undefined
        ? undefined
        : { ...requested, caption: (input.rubricCaption ?? "").slice(0, 64) };
    if (rubric !== undefined) {
      const zone = report.rubrics.find(({ name }) => name === rubric.name);
      if (zone === undefined) return yield* new LocalError({ code: "fieldNotFound" });
      if (zone.stamped) return yield* new LocalError({ code: "rubricForeignValue" });
    }
    const signing = yield* revision.signing;
    const prepared = yield* signing
      .prepare({
        field: options.field,
        appearance,
        date,
        contentsCapacity,
        reason: options.reason,
        location: options.location,
        docMdp: options.docMdp,
        ...(rubric === undefined ? {} : { rubric }),
      })
      .pipe(
        Effect.mapError(
          ({ code }) => new LocalError({ code: prepareErrorCode(code), pdfCode: code }),
        ),
      );
    const sourceLength = revision.byteLength;
    if (!validUpdateRange(prepared, sourceLength))
      return yield* new LocalError({ code: "pdfPrepareFailed" });
    const {
      appendix,
      byteRange: [, firstLength, secondStart],
    } = prepared;
    const hash = input.hash;
    const before = appendix.subarray(0, firstLength - sourceLength);
    const after = appendix.subarray(secondStart - sourceLength);
    const digest = hash === undefined ? undefined : yield* revision.digest(hash, before, after);
    return {
      widget,
      prepared: {
        ...prepared,
        ...(appearance.kind === "vector" ? { hasBadge: true } : {}),
        ...(rubric === undefined ? {} : { hasRubric: true }),
        ...(digest === undefined ? {} : { digest }),
      },
    };
  }),
  sign: Effect.fnUntraced(function* ({ revision }, input) {
    const { session } = input;
    const certificate = yield* a1.certificate(session);
    return yield* signPrepared(revision, input, yield* certificate.cms, (attributes) =>
      a1.sign(session.sessionId, session.generation, attributes),
    ).pipe(Effect.mapError(signingFailure));
  }),
  release: () => Effect.void,
});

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

export const prewarmSigning = (
  documents: Context.Service.Shape<typeof Documents>,
  engine: Context.Service.Shape<typeof PdfEngine>,
  compute: SignatureComputeService,
): Effect.Effect<void, LocalError> =>
  Effect.acquireUseRelease(
    documents.open(prewarmPdf()),
    (revision) =>
      engine.withRevision(revision, (source) =>
        Effect.gen(function* () {
          const { prepared } = yield* compute.prepare(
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
