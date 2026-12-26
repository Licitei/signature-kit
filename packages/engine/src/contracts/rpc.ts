import { Schema, Struct } from "effect";
import * as Rpc from "effect/rpc/Rpc";
import * as RpcGroup from "effect/rpc/RpcGroup";
import * as Transferable from "effect/workers/Transferable";
import { BrazilianFieldsSchema, CertificateErrorCodeSchema } from "../certificates/config.js";
import { Asn1ErrorCodeSchema } from "../asn1.js";
import { CmsErrorCodeSchema } from "../cms/config.js";
import { DedicatedBytes } from "../composition/config.js";
import { ComposeOptionsSchema, DocumentSchema } from "../composition/schemas.js";
import type { ComposeFont } from "../composition/schemas.js";
import * as P from "../parser-schemas.js";
import { Signatories } from "../signatories.js";
import { StampFactsSchema } from "../stamp-facts.js";
import { PdfLtvLevel, RevocationDataSchema, RevocationReport } from "../validation/config.js";
import { ValidationReportPdfOptionsSchema } from "../validation/report-options.js";
import {
  ValidationError,
  ValidationOptionsSchema,
  ValidationReport,
} from "../validation/report.js";
import {
  ParsersError,
  PdfCoreBoxSchema,
  PdfCoreLinkSchema,
  PdfCorePageSchema,
  PdfCorePrepareSignatureRequestSchema,
  PdfCoreRevisionChangesSchema,
  PdfCoreSignatureDictionaryKindSchema,
  PdfCoreSignatureFieldsSchema,
} from "../wasm/config.js";
import {
  PdfCoreMergeOptionsSchema,
  PdfCoreMergeSourceSchema,
  PdfCorePageDiagnosticsSchema,
  PdfCoreRedactionReportSchema,
  PdfCoreRedactionRequestSchema,
  PdfCoreSanitizeOptionsSchema,
  PdfCoreSanitizeStatsSchema,
  PdfCoreTargetSizeResultSchema,
  RenderDiagnosticsSchema,
  PdfCoreOptimizeOptionsSchema,
  PdfCoreOptimizeStatsSchema,
  PdfCoreSplitOptionsSchema,
  PdfCoreSplitPlanSchema,
  PdfCoreTransformOptionsSchema,
  PdfCoreTransformStepsSchema,
  renderScaleSchema,
} from "../wasm/tool-schemas.js";
import { Brand, CustomImageLetterhead, LetterheadDesign } from "./letterheads.js";
import {
  A1Profile,
  Count,
  Handle,
  isDedicatedBuffer,
  LocalError,
  PageIndex,
  PdfPrepareOptionsSchema,
  RegisteredFontsSchema,
  WorkerPrepareOptionsSchema,
  workerPayload,
  RevisionRef,
  StampSelection,
  SigningRpcs,
  ZipCreateOptionsSchema,
  ZipExtractedEntrySchema,
  ZipLimitsSchema,
} from "./signing.js";
import { ZipCreateEntry } from "./zip.js";

const PdfRotation = Schema.Literals([0, 90, 180, 270]);
const PixelSize = Schema.Int.check(Schema.isGreaterThan(0));

export { ComposeFont as ComposeFontSchema } from "../composition/schemas.js";
export const PdfFindTextInputSchema = Schema.Struct({
  handle: Handle,
  query: Schema.NonEmptyString.check(Schema.isMaxLength(4096)),
  caseInsensitive: Schema.optional(Schema.Boolean),
  accentInsensitive: Schema.optional(Schema.Boolean),
});
export type PdfFindTextInput = typeof PdfFindTextInputSchema.Type;
export const PdfSearchPage = Schema.Struct({
  pageIndex: PageIndex,
  pageCount: Count,
  matches: Schema.Array(Schema.String),
});
export type PdfSearchPage = typeof PdfSearchPage.Type;

export const PdfReadPageInputSchema = Schema.Struct({ handle: Handle, pageIndex: PageIndex });
export type PdfReadPageInput = typeof PdfReadPageInputSchema.Type;
export const PdfReadPageResultSchema = Schema.Struct({
  pageIndex: PageIndex,
  page: PdfCorePageSchema,
  runs: Schema.Array(
    Schema.Struct({
      text: Schema.String,
      rect: PdfCoreBoxSchema,
      fontSize: Schema.Finite,
      style: Count,
    }),
  ),
  links: Schema.Array(PdfCoreLinkSchema),
  diagnostics: PdfCorePageDiagnosticsSchema.value,
});
export type PdfReadPageResult = typeof PdfReadPageResultSchema.Type;

export const PdfMergeInputSchema = Schema.Struct({
  sources: Schema.NonEmptyArray(
    Schema.Struct({
      revision: RevisionRef,
      pageIndexes: PdfCoreMergeSourceSchema.fields.pageIndexes,
    }),
  ),
  options: Schema.optional(PdfCoreMergeOptionsSchema),
});
export type PdfMergeInput = typeof PdfMergeInputSchema.Type;

export const PdfDecryptInputSchema = Schema.Struct({
  revision: RevisionRef,
  password: Schema.RedactedFromValue(Schema.String),
});
export type PdfDecryptInput = typeof PdfDecryptInputSchema.Type;

export const PdfRedactInputSchema = Schema.Struct({
  revision: RevisionRef,
  request: PdfCoreRedactionRequestSchema,
});
export type PdfRedactInput = typeof PdfRedactInputSchema.Type;
export const PdfRedactResultSchema = Schema.Struct({
  revision: RevisionRef,
  ...Struct.omit(PdfCoreRedactionReportSchema.fields, ["bytes"]),
});
export type PdfRedactResult = typeof PdfRedactResultSchema.Type;

export const PdfSanitizeInputSchema = Schema.Struct({
  revision: RevisionRef,
  options: Schema.optional(PdfCoreSanitizeOptionsSchema),
});
export type PdfSanitizeInput = typeof PdfSanitizeInputSchema.Type;
export const PdfSanitizeResultSchema = Schema.Struct({
  revision: RevisionRef,
  stats: PdfCoreSanitizeStatsSchema,
});
export type PdfSanitizeResult = typeof PdfSanitizeResultSchema.Type;

export const PdfOptimizeInputSchema = Schema.Struct({
  revision: RevisionRef,
  options: Schema.optional(PdfCoreOptimizeOptionsSchema),
});
export type PdfOptimizeInput = (typeof PdfOptimizeInputSchema)["Type"];

export const PdfOptimizeToTargetInputSchema = Schema.Struct({
  ...PdfOptimizeInputSchema.fields,
  targetMaxBytes: PixelSize,
});
export type PdfOptimizeToTargetInput = typeof PdfOptimizeToTargetInputSchema.Type;
export const PdfOptimizeToTargetResultSchema = Schema.Struct({
  revision: RevisionRef,
  ...Struct.omit(PdfCoreTargetSizeResultSchema.fields, ["bytes"]),
});
export type PdfOptimizeToTargetResult = typeof PdfOptimizeToTargetResultSchema.Type;

export const PdfOptimizeResultSchema = Schema.Struct({
  revision: RevisionRef,
  stats: PdfCoreOptimizeStatsSchema,
});
export type PdfOptimizeResult = (typeof PdfOptimizeResultSchema)["Type"];

export const PdfTransformInputSchema = Schema.Struct({
  revision: RevisionRef,
  steps: PdfCoreTransformStepsSchema,
  options: Schema.optional(PdfCoreTransformOptionsSchema),
});
export type PdfTransformInput = (typeof PdfTransformInputSchema)["Type"];

export const PdfTransformResultSchema = Schema.Struct({
  revision: RevisionRef,
});
export type PdfTransformResult = (typeof PdfTransformResultSchema)["Type"];

export const PdfSplitInputSchema = Schema.Struct({
  revision: RevisionRef,
  plan: PdfCoreSplitPlanSchema,
  options: Schema.optional(PdfCoreSplitOptionsSchema),
});
export type PdfSplitInput = (typeof PdfSplitInputSchema)["Type"];

export const PdfSplitResultSchema = Schema.Struct({
  revisions: Schema.NonEmptyArray(RevisionRef),
  overBudget: Schema.Array(Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))),
});
export type PdfSplitResult = (typeof PdfSplitResultSchema)["Type"];

export const PdfRenderInputSchema = Schema.Struct({
  handle: Handle,
  pageIndex: PageIndex,
  scale: renderScaleSchema,
  priority: Schema.optional(Schema.Literals(["visible", "thumbnail"])),
  rotation: Schema.optional(PdfRotation),
});
export type PdfRenderInput = (typeof PdfRenderInputSchema)["Type"];

export const PdfViewport = Schema.Struct({
  rotation: Schema.optional(PdfRotation),
  width: PixelSize,
  height: PixelSize,
  transform: Schema.Tuple([
    Schema.Finite,
    Schema.Finite,
    Schema.Finite,
    Schema.Finite,
    Schema.Finite,
    Schema.Finite,
  ]),
});
export type PdfViewport = (typeof PdfViewport)["Type"];

const ImageBitmapSchema = Schema.declare(
  (value): value is ImageBitmap =>
    typeof value === "object" &&
    value !== null &&
    Object.prototype.toString.call(value) === "[object ImageBitmap]",
);
const TransferableImageBitmap = Transferable.schema(ImageBitmapSchema, (bitmap) => [bitmap]);

export const PdfPageBitmap = Schema.Struct({
  ...PdfViewport.fields,
  diagnostics: RenderDiagnosticsSchema,
  bitmap: TransferableImageBitmap,
});
export type PdfPageBitmap = (typeof PdfPageBitmap)["Type"];

export const PdfVerifyOptionsSchema = Schema.Struct({
  trust: Schema.optional(Schema.Array(Schema.Uint8Array)),
  tsaTrust: Schema.optional(Schema.Array(Schema.Uint8Array)),
  tsaRevocation: Schema.optional(RevocationDataSchema),
  at: Schema.optional(Schema.Date),
});
export type PdfVerifyOptions = (typeof PdfVerifyOptionsSchema)["Type"];

const PdfReportedChanges = Schema.Struct({
  recognised: PdfCoreRevisionChangesSchema.fields.changes,
  unknown: PdfCoreRevisionChangesSchema.fields.changes,
  recognisedObjectCount: Count,
  unknownObjectCount: Count,
  pageContentChanged: Schema.Boolean,
  signedTextNotChecked: Schema.optional(Schema.Boolean),
});

const TimestampEvidence = Schema.Union([
  Schema.Struct({ kind: Schema.Literal("absent") }),
  Schema.Struct({
    kind: Schema.Literal("unverified"),
    reason: Schema.Literals([
      "tsaTrustMissing",
      "chainSearchLimitReached",
      "invalidToken",
      "tsaRevoked",
      "tsaRevocationUnknown",
      "tsaRevocationNotChecked",
      "timestampOrder",
    ]),
    genTime: Schema.optional(Schema.Date),
    revocation: Schema.optional(RevocationReport),
  }),
  Schema.Struct({ kind: Schema.Literal("verified"), genTime: Schema.Date }),
]);

const PdfSignatureVerification = Schema.Struct({
  fieldName: Schema.optional(Schema.String),
  kind: PdfCoreSignatureDictionaryKindSchema.pick(["signature", "documentTimestamp"]),
  integrity: Schema.Literals(["valid", "invalid", "unsupported"]),
  coverage: Schema.Struct({
    kind: Schema.Literals(["wholeFile", "partial", "invalid"]),
    revisionEnd: Schema.optional(Count),
    bytesAfter: Schema.optional(Count),
  }),
  signer: Schema.optional(
    Schema.Struct({
      commonName: Schema.NullOr(Schema.String),
      brazilian: BrazilianFieldsSchema,
      holderKind: A1Profile.fields.holderKind,
    }),
  ),
  signerError: Schema.optional(Schema.Union([CertificateErrorCodeSchema, Asn1ErrorCodeSchema])),
  claimedSigningTime: Schema.optional(Schema.Date),
  timestampEvidence: TimestampEvidence,
  contentTimestampEvidence: Schema.optional(TimestampEvidence),
  createdAfter: Schema.optional(Schema.Date),
  evaluationTime: Schema.Struct({
    at: Schema.Date,
    source: Schema.Literals(["clock", "caller", "signatureTimestamp", "documentTimestamp"]),
  }),
  changes: Schema.optional(PdfReportedChanges),
  mdp: Schema.optional(
    Schema.Struct({
      docMdp: PdfCorePrepareSignatureRequestSchema.fields.docMdp,
      fieldLocks: PdfCoreRevisionChangesSchema.fields.policies.value.fields.fieldLocks,
      permittedChanges: PdfCoreRevisionChangesSchema.fields.changes,
      violations: PdfCoreRevisionChangesSchema.fields.changes,
      pageContentViolation: Schema.Boolean,
    }),
  ),
  trust: Schema.Literals(["notEvaluated", "trusted", "untrusted"]),
  trustError: Schema.optional(CmsErrorCodeSchema),
  revocation: RevocationReport,
  ltvLevel: Schema.optional(PdfLtvLevel),
});
export type PdfSignatureVerification = (typeof PdfSignatureVerification)["Type"];
const pdfSignatureVerificationCodec: Schema.Codec<PdfSignatureVerification> =
  PdfSignatureVerification;
export const PdfVerificationReport = Schema.Struct({
  signatures: Schema.Array(pdfSignatureVerificationCodec),
  usageRightsSignatures: Schema.optional(Count),
});
export type PdfVerificationReport = (typeof PdfVerificationReport)["Type"];

export const ComparisonReport = Schema.Struct({
  sentPreserved: Schema.Boolean,
  sentRevisionIndex: Schema.optional(Count),
  signatures: Schema.Array(pdfSignatureVerificationCodec),
  changes: Schema.optional(PdfReportedChanges),
  verdict: Schema.Literals([
    "signedAsExpected",
    "differentDocument",
    "integrityFailure",
    "modifiedAfterSigning",
    "unknownChanges",
    "untrustedSignatures",
    "noSignatures",
    "signedTextCovered",
    "signedTextNotChecked",
  ]),
  reasons: Schema.Array(
    Schema.Literals([
      "sentRevisionMissing",
      "invalidSignature",
      "pageContentChanged",
      "unexpectedChange",
      "mdpViolation",
      "trailingUnparsedBytes",
      "unknownObjects",
      "untrustedSignature",
      "revokedSignature",
      "noNewSignatures",
      "signedTextCovered",
      "signedTextNotChecked",
    ]),
  ),
});
export type ComparisonReport = (typeof ComparisonReport)["Type"];

const PdfComposeInputSchema = Schema.Struct({
  document: DocumentSchema,
  options: Schema.optional(ComposeOptionsSchema),
});

export const ZipExtractInputSchema = Schema.Struct({
  bytes: Transferable.Uint8Array,
  limits: Schema.optional(ZipLimitsSchema),
});
export type ZipExtractInput = (typeof ZipExtractInputSchema)["Type"];

const PdfComposeDocumentPayload = Schema.Union([
  DocumentSchema,
  PdfComposeInputSchema,
  Schema.Struct({
    markdown: Schema.String,
    letterhead: Schema.optional(
      Schema.Union([
        CustomImageLetterhead,
        Schema.Struct({
          design: LetterheadDesign,
          brand: Brand,
          artwork: Schema.optional(DedicatedBytes),
          highlights: Schema.optional(DedicatedBytes),
        }),
      ]),
    ),
    signatories: Schema.optional(Signatories),
    stampPreview: Schema.optional(
      Schema.Struct({
        stamp: StampSelection,
        signedAt: Schema.Date,
        issuer: Schema.optional(Schema.String),
      }),
    ),
    options: Schema.optional(ComposeOptionsSchema),
  }),
]);
export const PdfComposeDocumentInputSchema = workerPayload(PdfComposeDocumentPayload);
export type PdfComposeDocumentInput = typeof PdfComposeDocumentInputSchema.Type;

export const PdfRubricFields = Schema.NonEmptyArray(
  Schema.Struct({
    name: Schema.String.check(Schema.isPattern(/^rubric-[A-Za-z0-9_-]{1,48}$/)),
    page: PageIndex,
    rect: PdfCoreBoxSchema,
  }),
).check(Schema.isMaxLength(10000));
export type PdfRubricFields = typeof PdfRubricFields.Type;

export const ViewerRpcs = RpcGroup.make(
  Rpc.make("PdfRenderPage", {
    payload: PdfRenderInputSchema,
    success: PdfPageBitmap,
    error: LocalError,
  }),
  Rpc.make("PdfReadPage", {
    payload: PdfReadPageInputSchema,
    success: PdfReadPageResultSchema,
    error: LocalError,
  }).annotate(Rpc.ParseOptions, { onExcessProperty: "error" }),
  Rpc.make("PdfFindText", {
    payload: PdfFindTextInputSchema,
    stream: true,
    success: PdfSearchPage,
    error: LocalError,
  }),
);

export const ComposeRpcs = RpcGroup.make(
  Rpc.make("PdfComposeDocument", {
    payload: PdfComposeDocumentInputSchema,
    success: RevisionRef,
    error: LocalError,
  }).annotate(Rpc.ParseOptions, { onExcessProperty: "error" }),
  Rpc.make("PdfValidationReport", {
    payload: { report: ValidationReport, options: ValidationReportPdfOptionsSchema },
    success: Transferable.Uint8Array,
    error: Schema.Union([LocalError, ValidationError]),
  }),
  Rpc.make("PdfResolveStamp", {
    payload: {
      revision: RevisionRef,
      options: workerPayload(WorkerPrepareOptionsSchema),
      facts: StampFactsSchema,
      fields: Schema.optional(PdfCoreSignatureFieldsSchema),
    },
    success: workerPayload(PdfPrepareOptionsSchema),
    error: LocalError,
  }),
);

export const ParsersRpcs = RpcGroup.make(
  Rpc.make("ParserParseCsv", {
    payload: { bytes: Transferable.Uint8Array, options: Schema.optional(P.CsvOptions) },
    success: P.CsvDocument,
    error: ParsersError,
  }),
  Rpc.make("ParserWriteCsv", {
    payload: {
      rows: Schema.Array(Schema.Array(Schema.String)),
      options: Schema.optional(P.CsvWriteOptions),
    },
    success: Transferable.Uint8Array,
    error: ParsersError,
  }),
  Rpc.make("ParserParseXlsx", {
    payload: { bytes: Transferable.Uint8Array, options: Schema.optional(P.OfficeLimits) },
    success: P.XlsxWorkbook,
    error: ParsersError,
  }),
  Rpc.make("ParserWriteXlsx", {
    payload: { workbook: P.XlsxWriteWorkbook },
    success: Transferable.Uint8Array,
    error: ParsersError,
  }),
  Rpc.make("ParserParseDocx", {
    payload: { bytes: Transferable.Uint8Array, options: Schema.optional(P.OfficeLimits) },
    success: P.DocxDocument,
    error: ParsersError,
  }),
  Rpc.make("ParserParseRtf", {
    payload: { bytes: Transferable.Uint8Array, options: Schema.optional(P.RtfLimits) },
    success: P.RtfDocument,
    error: ParsersError,
  }),
  Rpc.make("ParserScanXml", {
    payload: { bytes: Transferable.Uint8Array, options: Schema.optional(P.XmlLimits) },
    success: P.ScannedXml,
    error: ParsersError,
  }),
  Rpc.make("ParserZipList", {
    payload: { bytes: Transferable.Uint8Array, options: Schema.optional(ZipLimitsSchema) },
    success: Schema.Array(P.ZipEntryMetadata),
    error: ParsersError,
  }),
  Rpc.make("ParserZipReadEntry", {
    payload: {
      bytes: Transferable.Uint8Array,
      name: Schema.String,
      options: Schema.optional(ZipLimitsSchema),
    },
    success: Transferable.Uint8Array,
    error: ParsersError,
  }),
  Rpc.make("ParserZipCreate", {
    payload: Schema.Struct({
      entries: Transferable.schema(Schema.Array(ZipCreateEntry), (entries) => {
        const buffers = new Set<ArrayBuffer>();
        for (const entry of entries) {
          const parts =
            "parts" in entry ? entry.parts : typeof entry.data === "string" ? [] : [entry.data];
          for (const part of parts) if (isDedicatedBuffer(part)) buffers.add(part.buffer);
        }
        return buffers;
      }),
      options: Schema.optional(ZipCreateOptionsSchema),
    }),
    success: Transferable.Uint8Array,
    error: ParsersError,
  }),
  Rpc.make("ParserExtractText", {
    payload: {
      bytes: Transferable.Uint8Array,
      options: Schema.optional(P.ExtractTextOptionsSchema),
    },
    success: P.ExtractedTextSchema,
    error: Schema.Union([LocalError, ParsersError]),
  }),
);

export const PdfToolsRpcs = RpcGroup.make(
  Rpc.make("PdfAddRubricFields", {
    payload: { revision: RevisionRef, fields: PdfRubricFields },
    success: RevisionRef,
    error: LocalError,
  }),
  Rpc.make("PdfMerge", {
    payload: PdfMergeInputSchema,
    success: RevisionRef,
    error: LocalError,
  }).annotate(Rpc.ParseOptions, { onExcessProperty: "error" }),
  Rpc.make("PdfRedact", {
    payload: PdfRedactInputSchema,
    success: PdfRedactResultSchema,
    error: LocalError,
  }).annotate(Rpc.ParseOptions, { onExcessProperty: "error" }),
  Rpc.make("PdfSanitize", {
    payload: PdfSanitizeInputSchema,
    success: PdfSanitizeResultSchema,
    error: LocalError,
  }).annotate(Rpc.ParseOptions, { onExcessProperty: "error" }),
  Rpc.make("PdfDecrypt", {
    payload: PdfDecryptInputSchema,
    success: RevisionRef,
    error: LocalError,
  }).annotate(Rpc.ParseOptions, { onExcessProperty: "error" }),
  Rpc.make("PdfOptimizeToTarget", {
    payload: PdfOptimizeToTargetInputSchema,
    success: PdfOptimizeToTargetResultSchema,
    error: LocalError,
  }).annotate(Rpc.ParseOptions, { onExcessProperty: "error" }),
  Rpc.make("PdfOptimize", {
    payload: PdfOptimizeInputSchema,
    success: PdfOptimizeResultSchema,
    error: LocalError,
  }).annotate(Rpc.ParseOptions, { onExcessProperty: "error" }),
  Rpc.make("PdfTransform", {
    payload: PdfTransformInputSchema,
    success: PdfTransformResultSchema,
    error: LocalError,
  }).annotate(Rpc.ParseOptions, { onExcessProperty: "error" }),
  Rpc.make("PdfSplit", {
    payload: PdfSplitInputSchema,
    success: PdfSplitResultSchema,
    error: LocalError,
  }).annotate(Rpc.ParseOptions, { onExcessProperty: "error" }),
  Rpc.make("PdfVerify", {
    payload: { revision: RevisionRef, options: PdfVerifyOptionsSchema },
    success: PdfVerificationReport,
    error: LocalError,
  }),
  Rpc.make("PdfCompare", {
    payload: { sent: RevisionRef, returned: RevisionRef, options: PdfVerifyOptionsSchema },
    success: ComparisonReport,
    error: LocalError,
  }),
  Rpc.make("PdfValidate", {
    payload: { revision: RevisionRef, options: ValidationOptionsSchema },
    success: ValidationReport,
    error: Schema.Union([LocalError, ValidationError]),
  }),
  Rpc.make("ZipExtract", {
    payload: ZipExtractInputSchema,
    success: Schema.Array(ZipExtractedEntrySchema),
    error: LocalError,
  }),
);

export const ToolsRpcs: RpcGroup.RpcGroup<
  | RpcGroup.Rpcs<typeof ViewerRpcs>
  | RpcGroup.Rpcs<typeof ComposeRpcs>
  | RpcGroup.Rpcs<typeof ParsersRpcs>
  | RpcGroup.Rpcs<typeof PdfToolsRpcs>
> = ViewerRpcs.merge(ComposeRpcs, ParsersRpcs, PdfToolsRpcs);

export const LocalRpcs: RpcGroup.RpcGroup<
  RpcGroup.Rpcs<typeof SigningRpcs> | RpcGroup.Rpcs<typeof ToolsRpcs>
> = SigningRpcs.merge(ToolsRpcs);

export { fontKey } from "./fonts.js";

export type RegisteredFont = ComposeFont;

export const RegisterFonts = Rpc.make("RegisterFonts", {
  payload: Schema.Struct({ fonts: RegisteredFontsSchema }),
  error: LocalError,
});

export const ToolsServerRpcs = ToolsRpcs.add(RegisterFonts);
export const LocalServerRpcs = LocalRpcs.add(RegisterFonts);
