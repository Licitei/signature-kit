import { Schema } from "effect";
import { byteOffsetSchema, maxUint32, pageIndexSchema, safeOffsetSchema } from "./integers.js";

export const PdfCoreInspectOptionsSchema = Schema.Struct({
  text: Schema.Boolean,
  links: Schema.Boolean,
  runs: Schema.optional(Schema.Boolean),
  graphics: Schema.optional(Schema.Boolean),
  visibleOnly: Schema.optional(Schema.Boolean),
  pageIndexes: Schema.optional(Schema.Array(pageIndexSchema)),
});
export type PdfCoreInspectOptions = (typeof PdfCoreInspectOptionsSchema)["Type"];

export const PdfCoreTextOccurrenceSchema = Schema.Union([
  Schema.Struct({ kind: Schema.Literal("first") }),
  Schema.Struct({ kind: Schema.Literal("last") }),
  Schema.Struct({ kind: Schema.Literal("all") }),
  Schema.Struct({
    kind: Schema.Literal("index"),
    index: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: maxUint32 })),
  }),
]);
export type PdfCoreTextOccurrence = (typeof PdfCoreTextOccurrenceSchema)["Type"];

export const PdfCoreFindTextOptionsSchema = Schema.Struct({
  query: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(4096)),
  caseInsensitive: Schema.optional(Schema.Boolean),
  accentInsensitive: Schema.optional(Schema.Boolean),
  occurrence: Schema.optional(PdfCoreTextOccurrenceSchema),
  pageIndexes: Schema.optional(Schema.Array(pageIndexSchema)),
});
export type PdfCoreFindTextOptions = (typeof PdfCoreFindTextOptionsSchema)["Type"];

export const PdfCoreBoxSchema = Schema.Tuple([
  Schema.Finite,
  Schema.Finite,
  Schema.Finite,
  Schema.Finite,
]);
export type PdfCoreBox = (typeof PdfCoreBoxSchema)["Type"];

export const PdfCorePageSchema = Schema.Struct({
  mediaBox: PdfCoreBoxSchema,
  cropBox: PdfCoreBoxSchema,
  rotate: Schema.Int,
  userUnit: Schema.optional(Schema.Finite.check(Schema.isGreaterThan(0))),
});
export type PdfCorePage = (typeof PdfCorePageSchema)["Type"];

export const PdfCoreLinkSchema = Schema.Struct({
  pageIndex: pageIndexSchema,
  uri: Schema.String,
  rect: PdfCoreBoxSchema,
});
export type PdfCoreLink = (typeof PdfCoreLinkSchema)["Type"];

export const PdfCoreTextPageSchema = Schema.Struct({
  pageIndex: pageIndexSchema,
  rects: Schema.instanceOf(Float64Array),
  text: Schema.String,
  offsets: Schema.instanceOf(Uint32Array),
  styles: Schema.instanceOf(Uint8Array),
});
export type PdfCoreTextPage = (typeof PdfCoreTextPageSchema)["Type"];

export const PdfCoreGraphicsPageSchema = Schema.Struct({
  pageIndex: pageIndexSchema,
  rulings: Schema.instanceOf(Float64Array),
  images: Schema.instanceOf(Float64Array),
});
export type PdfCoreGraphicsPage = (typeof PdfCoreGraphicsPageSchema)["Type"];

export const PdfCoreTextMatchSchema = Schema.Struct({
  text: Schema.String,
  pageIndex: pageIndexSchema,
  quads: Schema.Array(PdfCoreBoxSchema).check(Schema.isMinLength(1)),
});
export type PdfCoreTextMatch = (typeof PdfCoreTextMatchSchema)["Type"];

export const PdfCoreFindTextPageSchema = Schema.Struct({
  ...PdfCorePageSchema.fields,
  pageIndex: pageIndexSchema,
});
export type PdfCoreFindTextPage = (typeof PdfCoreFindTextPageSchema)["Type"];

export const PdfCoreFindTextSchema = Schema.Struct({
  pageCount: pageIndexSchema,
  pages: Schema.Array(PdfCoreFindTextPageSchema),
  matches: Schema.Array(PdfCoreTextMatchSchema),
});
export type PdfCoreFindText = (typeof PdfCoreFindTextSchema)["Type"];

export const PdfCoreInspectionSchema = Schema.Struct({
  pages: Schema.Array(PdfCorePageSchema),
  links: Schema.Array(PdfCoreLinkSchema),
  text: Schema.Array(PdfCoreTextPageSchema),
  graphics: Schema.Array(PdfCoreGraphicsPageSchema),
});
export type PdfCoreInspection = (typeof PdfCoreInspectionSchema)["Type"];

export const PdfCoreSignatureAnalysisSchema = Schema.Literals([
  "scan",
  "dictionaries",
  "verification",
]);
export type PdfCoreSignatureAnalysis = (typeof PdfCoreSignatureAnalysisSchema)["Type"];

export const PdfCoreSignatureFailureSchema = Schema.Literals([
  "streamEnd",
  "revisionLengths",
  "indirectLengths",
  "lengthBudget",
  "dictionaryParse",
  "revisionStructure",
  "crossReferenceStream",
  "objectStream",
  "traversalBudget",
  "invalidByteRange",
]);
export type PdfCoreSignatureFailure = (typeof PdfCoreSignatureFailureSchema)["Type"];

export const PdfCoreFieldSpanSchema = Schema.Struct({
  keyStart: byteOffsetSchema,
  valueStart: byteOffsetSchema,
  valueEnd: byteOffsetSchema,
});
export type PdfCoreFieldSpan = (typeof PdfCoreFieldSpanSchema)["Type"];

export const PdfCoreDiffChangeKindSchema = Schema.Literals(["added", "modified", "removed"]);
export type PdfCoreDiffChangeKind = (typeof PdfCoreDiffChangeKindSchema)["Type"];

export const PdfCoreSignatureDictionaryKindSchema = Schema.Literals([
  "signature",
  "documentTimestamp",
  "usageRights",
]);
export type PdfCoreSignatureDictionaryKind = (typeof PdfCoreSignatureDictionaryKindSchema)["Type"];

export const PdfCoreSignatureDictionarySchema = Schema.Struct({
  kind: PdfCoreSignatureDictionaryKindSchema,
  objectNumber: byteOffsetSchema,
  generation: byteOffsetSchema,
  objectStart: byteOffsetSchema,
  byteRange: Schema.optional(PdfCoreFieldSpanSchema),
  byteRangeValues: Schema.optional(
    Schema.Tuple([safeOffsetSchema, safeOffsetSchema, safeOffsetSchema, safeOffsetSchema]),
  ),
  contents: Schema.optional(PdfCoreFieldSpanSchema),
  unsignedPlaceholder: Schema.Boolean,
  subFilter: Schema.optional(Schema.String),
});
export type PdfCoreSignatureDictionary = (typeof PdfCoreSignatureDictionarySchema)["Type"];

export const PdfCoreSignatureReportSchema = Schema.Struct({
  failure: Schema.optional(PdfCoreSignatureFailureSchema),
  parseFailed: Schema.Boolean,
  streamFailed: Schema.Boolean,
  streamUncertain: Schema.Boolean,
  limitExceeded: Schema.Boolean,
  dictionaries: Schema.Array(PdfCoreSignatureDictionarySchema),
});
export type PdfCoreSignatureReport = (typeof PdfCoreSignatureReportSchema)["Type"];

export const PdfCoreObjectRefSchema = Schema.Struct({
  number: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: maxUint32 })),
  generation: Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 65_535 })),
});
export type PdfCoreObjectRef = (typeof PdfCoreObjectRefSchema)["Type"];

export const MAX_PDF_CORE_SIGNATURE_CONTENTS = 16 * 1024 * 1024;
export const PDF_CORE_MAX_PDF_BYTES = 512 * 1024 * 1024;
export const PDF_CORE_MAX_PAGES = 1_000_000;

export const pdfSignatureNameSchema = Schema.String.check(
  Schema.isMinLength(1),
  Schema.isMaxLength(4096),
);
export const pdfSignaturePermissionSchema = Schema.Literals([1, 2, 3]);
export const PdfCoreColorChannelSchema = Schema.Finite.check(
  Schema.isBetween({ minimum: 0, maximum: 1 }),
);
export const pdfSignatureColorSchema = Schema.Union([
  Schema.Tuple([PdfCoreColorChannelSchema]),
  Schema.Tuple([PdfCoreColorChannelSchema, PdfCoreColorChannelSchema, PdfCoreColorChannelSchema]),
]);
export const pdfSignaturePositiveSizeSchema = Schema.Finite.check(
  Schema.isGreaterThan(0),
  Schema.isLessThanOrEqualTo(1_000_000),
);
export const pdfSignaturePositionSchema = Schema.Finite.check(
  Schema.isBetween({ minimum: 0, maximum: 1_000_000 }),
);
export const pdfSignatureLockSchema = Schema.Union([
  Schema.Struct({ action: Schema.Literal("All") }),
  Schema.Struct({
    action: Schema.Literals(["Include", "Exclude"]),
    fields: Schema.Array(pdfSignatureNameSchema).check(
      Schema.isMinLength(1),
      Schema.isMaxLength(10_000),
    ),
  }),
]);
export const pdfSignatureAppearanceSchema = Schema.Union([
  Schema.Struct({ kind: Schema.Literal("none") }),
  Schema.Struct({
    kind: Schema.Literal("visible"),
    lines: Schema.Array(
      Schema.Struct({
        text: Schema.String,
        font: Schema.Literals(["Helvetica", "Helvetica-Bold"]),
        size: pdfSignaturePositiveSizeSchema,
        position: Schema.Tuple([pdfSignaturePositionSchema, pdfSignaturePositionSchema]),
        color: pdfSignatureColorSchema,
      }),
    ).check(Schema.isMaxLength(1024)),
    border: Schema.optional(
      Schema.Struct({
        width: pdfSignaturePositiveSizeSchema,
        color: pdfSignatureColorSchema,
      }),
    ),
    image: Schema.optional(
      Schema.Struct({
        png: Schema.Uint8Array,
        rect: PdfCoreBoxSchema,
      }),
    ),
  }),
  Schema.Struct({ kind: Schema.Literal("vector"), pdf: Schema.Uint8Array }),
]);

export const pdfSignaturePlacement = {
  name: pdfSignatureNameSchema,
  page: pageIndexSchema,
  rect: PdfCoreBoxSchema,
};
export const PdfCoreNewSignatureFieldsSchema = Schema.NonEmptyArray(
  Schema.Struct({
    ...pdfSignaturePlacement,
    lock: Schema.optional(pdfSignatureLockSchema),
  }),
).check(Schema.isMaxLength(10_000));
export type PdfCoreNewSignatureFields = (typeof PdfCoreNewSignatureFieldsSchema)["Type"];

export const PdfCorePrepareSignatureRequestSchema = Schema.Struct({
  field: Schema.Union([
    Schema.Struct({
      kind: Schema.Literal("existing"),
      name: pdfSignatureNameSchema,
    }),
    Schema.Struct({
      kind: Schema.Literal("create"),
      ...pdfSignaturePlacement,
    }),
  ]),
  appearance: pdfSignatureAppearanceSchema,
  date: Schema.String,
  contentsCapacity: Schema.Int.check(
    Schema.isBetween({ minimum: 1, maximum: MAX_PDF_CORE_SIGNATURE_CONTENTS }),
  ),
  subFilter: Schema.optional(Schema.Literals(["ETSI.CAdES.detached", "adbe.pkcs7.detached"])),
  reason: Schema.optional(Schema.String),
  location: Schema.optional(Schema.String),
  contactInfo: Schema.optional(Schema.String),
  docMdp: Schema.optional(pdfSignaturePermissionSchema),
  lock: Schema.optional(pdfSignatureLockSchema),
  sha512: Schema.optional(Schema.Boolean),
  rubric: Schema.optional(
    Schema.Struct({
      name: pdfSignatureNameSchema,
      caption: Schema.String.check(Schema.isMaxLength(64)),
      marks: Schema.Array(
        Schema.Struct({ width: Schema.Finite, height: Schema.Finite, pdf: Schema.Uint8Array }),
      ),
    }),
  ),
});
export type PdfCorePrepareSignatureRequest = (typeof PdfCorePrepareSignatureRequestSchema)["Type"];

export const pdfSignatureByteRangeSchema = Schema.Tuple([
  safeOffsetSchema,
  safeOffsetSchema,
  safeOffsetSchema,
  safeOffsetSchema,
]);

export const PdfCorePreparedSignatureSchema = Schema.Struct({
  pdf: Schema.Uint8Array,
  byteRange: pdfSignatureByteRangeSchema,
  contentsStart: byteOffsetSchema,
  contentsEnd: byteOffsetSchema,
  sha256: Schema.Uint8Array,
  sha512: Schema.optional(Schema.Uint8Array),
});
export type PdfCorePreparedSignature = (typeof PdfCorePreparedSignatureSchema)["Type"];

export const PdfCorePreparedUpdateSchema = Schema.Struct({
  appendix: Schema.Uint8Array,
  byteRange: pdfSignatureByteRangeSchema,
  contentsStart: byteOffsetSchema,
  contentsEnd: byteOffsetSchema,
});
export type PdfCorePreparedUpdate = (typeof PdfCorePreparedUpdateSchema)["Type"];

export const PdfCoreSignatureFieldsSchema = Schema.Struct({
  fields: Schema.Array(
    Schema.Struct({
      name: Schema.String,
      ref: Schema.optional(PdfCoreObjectRefSchema),
      signed: Schema.Boolean,
      widgets: Schema.Array(
        Schema.Struct({
          ref: Schema.optional(PdfCoreObjectRefSchema),
          page: Schema.optional(pageIndexSchema),
          rect: Schema.optional(PdfCoreBoxSchema),
        }),
      ),
      lock: Schema.optional(
        Schema.Struct({
          action: Schema.optional(Schema.String),
          fields: Schema.Array(Schema.String),
        }),
      ),
      signature: Schema.optional(
        Schema.Struct({
          byteRange: Schema.optional(pdfSignatureByteRangeSchema),
          subFilter: Schema.optional(Schema.String),
          revisionEnd: Schema.optional(byteOffsetSchema),
        }),
      ),
    }),
  ),
  docMdp: Schema.optional(pdfSignaturePermissionSchema),
  revisions: Schema.Array(byteOffsetSchema),
  rubrics: Schema.Array(
    Schema.Struct({
      name: Schema.String,
      stamped: Schema.Boolean,
      revisionEnd: Schema.optional(byteOffsetSchema),
      widgets: Schema.Array(
        Schema.Struct({
          ref: Schema.optional(PdfCoreObjectRefSchema),
          page: Schema.optional(pageIndexSchema),
          rect: Schema.optional(PdfCoreBoxSchema),
        }),
      ),
    }),
  ),
  rotatedPages: Schema.optional(
    Schema.Array(Schema.Struct({ page: pageIndexSchema, rotate: Schema.Literals([90, 180, 270]) })),
  ),
  otherNames: Schema.optional(Schema.Array(Schema.String)),
});
export type PdfCoreSignatureFields = (typeof PdfCoreSignatureFieldsSchema)["Type"];

export const PdfCoreRevisionChangeKindSchema = Schema.Literals([
  "signature",
  "signatureField",
  "widgetAppearance",
  "acroForm",
  "dss",
  "docTimeStamp",
  "annotation",
  "pageContent",
  "catalogOther",
  "unknown",
  "formValue",
  "link",
  "metadata",
  "fieldAppearance",
]);
export const PdfCoreSigningChangeKindSchema = PdfCoreRevisionChangeKindSchema.pick([
  "signature",
  "signatureField",
  "widgetAppearance",
  "acroForm",
]);
export const isSigningChangeKind = Schema.is(PdfCoreSigningChangeKindSchema);
export const ValidationEntries = Schema.Array(
  Schema.Uint8Array.check(Schema.isMinLength(1), Schema.isMaxLength(16 * 1024 * 1024)),
).check(Schema.isMaxLength(1024));
export const PdfCoreValidationDataSchema = Schema.Struct({
  certificates: ValidationEntries,
  ocsp: ValidationEntries,
  crls: ValidationEntries,
});
export type PdfCoreValidationData = (typeof PdfCoreValidationDataSchema)["Type"];

export const PdfCoreRevisionEndSchema = byteOffsetSchema;
export const PdfCoreRevisionChangesSchema = Schema.Struct({
  fromRevisionIndex: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  changes: Schema.Array(
    Schema.Struct({
      ref: PdfCoreObjectRefSchema,
      kind: PdfCoreRevisionChangeKindSchema,
      change: PdfCoreDiffChangeKindSchema,
      revisionEnd: byteOffsetSchema,
      fieldNames: Schema.Array(Schema.String),
      coversSignedText: Schema.optional(Schema.Boolean),
    }),
  ),
  policies: Schema.Array(
    Schema.Struct({
      byteRange: pdfSignatureByteRangeSchema,
      docMdp: Schema.optional(pdfSignaturePermissionSchema),
      fieldName: Schema.String,
      fieldLocks: Schema.Array(
        Schema.Struct({
          action: Schema.optional(Schema.String),
          fields: Schema.Array(Schema.String),
        }),
      ),
    }),
  ),
  pageContentChanged: Schema.Boolean,
  signedTextNotChecked: Schema.optional(Schema.Boolean),
});
export type PdfCoreRevisionChanges = (typeof PdfCoreRevisionChangesSchema)["Type"];
