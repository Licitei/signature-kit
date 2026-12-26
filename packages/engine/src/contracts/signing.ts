import { StampConfigSchema, StampFieldsSchema, StampPreset } from "./stamp.js";
import {
  type ComposeError,
  ComposeErrorCode,
  DedicatedBytes,
  isDedicatedBuffer,
  ThemeSchema,
} from "../composition/config.js";
import { CmsErrorCodeSchema } from "../cms/config.js";
import { EvidenceFetchCode } from "../validation/config.js";
import {
  PdfCoreBoxSchema,
  PdfCoreNewSignatureFieldsSchema,
  PdfCorePageSchema,
  PdfCorePrepareSignatureRequestSchema,
  PdfCoreTextOccurrenceSchema,
  PdfCoreSignatureFieldsSchema,
  PdfCoreValidationDataSchema,
  PdfCoreErrorCodeSchema,
  type PdfCoreError,
  ZipCompressionMethodSchema,
  ZipCompressionModeSchema,
  ZipCreateOptionsSchema,
  ZipErrorCodeSchema,
  ZipExtractedEntrySchema,
  ZipLimitsSchema,
} from "../wasm/config.js";
export {
  ZipCompressionMethodSchema,
  ZipCompressionModeSchema,
  ZipCreateOptionsSchema,
  ZipErrorCodeSchema,
  ZipExtractedEntrySchema,
  ZipLimitsSchema,
};
export type {
  ZipCompressionMethod,
  ZipCompressionMode,
  ZipCreateOptions,
  ZipErrorCode,
  ZipExtractedEntry,
  ZipLimits,
} from "../wasm/config.js";
import { Asn1ErrorCodeSchema } from "../asn1.js";
import { BrazilianFieldsSchema } from "../certificates/config.js";
import { pageIndexSchema } from "../wasm/integers.js";
import { FontFace } from "./fonts.js";
import { PlacementContext, PlacementCorner } from "./placement.js";
import {
  DeclaredSignatorySchema,
  StampFactsSchema,
  StampRefusal,
  StampTimeZone,
} from "../stamp-facts.js";
export type { PlacementContext } from "./placement.js";
export type { StampFacts } from "../stamp-facts.js";
import { Effect, Predicate, Schema, SchemaAST, SchemaIssue } from "effect";
import { Locale } from "../locale.js";
import * as Rpc from "effect/rpc/Rpc";
import * as RpcGroup from "effect/rpc/RpcGroup";
import * as Transferable from "effect/workers/Transferable";

export const ToolMethod = Schema.Literals([
  "ZipExtract",
  "PdfOptimize",
  "PdfTransform",
  "PdfSplit",
  "PdfComposeDocument",
  "PdfValidationReport",
  "PdfAddRubricFields",
  "ParserParseCsv",
  "ParserWriteCsv",
  "ParserParseXlsx",
  "ParserWriteXlsx",
  "ParserParseDocx",
  "ParserParseRtf",
  "ParserScanXml",
  "ParserZipList",
  "ParserZipReadEntry",
  "ParserZipCreate",
  "ParserExtractText",
  "PdfRenderPage",
  "PdfVerify",
  "PdfValidate",
  "PdfCompare",
  "PdfReadPage",
  "PdfFindText",
  "PdfResolveStamp",
  "PdfMerge",
  "PdfRedact",
  "PdfSanitize",
  "PdfDecrypt",
  "PdfOptimizeToTarget",
]);
export type ToolMethod = typeof ToolMethod.Type;

const PdfSigningPolicy = Schema.Literals(["cades", "icpBrasilAdRbV11"]);
export const PdfPreparationPolicy = Schema.Literals([
  ...PdfSigningPolicy.literals,
  "AD-RB",
  "AD-RT",
  "AD-RV",
  "AD-RA",
]);
export const Count = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0));

export const PROTOCOL_VERSION = 25;
export const InstanceId = Schema.String.check(Schema.isUUID());
export type InstanceId = (typeof InstanceId)["Type"];

export const Handle = Schema.String.check(
  Schema.isPattern(
    /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}\/[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i,
  ),
).pipe(Schema.brand("LocalDocumentHandle"));
export type Handle = (typeof Handle)["Type"];

export const Sha256 = Schema.String.check(Schema.isPattern(/^[0-9a-f]{64}$/));

export const RevisionRef = Schema.Struct({
  handle: Handle,
  byteLength: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
});
export type RevisionRef = (typeof RevisionRef)["Type"];

export const ZipExportEntrySchema = Schema.Struct({
  handle: Handle,
  name: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(1024)),
  compression: Schema.optional(ZipCompressionModeSchema),
});
export type ZipExportEntry = (typeof ZipExportEntrySchema)["Type"];

export const DocumentsExportZipOptionsSchema = ZipCreateOptionsSchema;
export type DocumentsExportZipOptions = (typeof DocumentsExportZipOptionsSchema)["Type"];

export const DocumentsExportZipInputSchema = Schema.Struct({
  entries: Schema.Array(ZipExportEntrySchema),
  ...ZipCreateOptionsSchema.fields,
});
export type DocumentsExportZipInput = (typeof DocumentsExportZipInputSchema)["Type"];

export const DocumentOpenOptionsSchema = Schema.Struct({
  transfer: Schema.optional(Schema.Boolean),
});
export type DocumentOpenOptions = typeof DocumentOpenOptionsSchema.Type;

export { isDedicatedBuffer };

export const workerPayload = <S extends Schema.Top>(schema: S) =>
  Transferable.schema(Schema.declare(Predicate.isUnknown), () => []).pipe(Schema.decodeTo(schema));

export const A1Profile = Schema.Struct({
  holderKind: Schema.Literals(["e-cpf", "e-cnpj", "other"]),
  subjectName: Schema.String,
  notBefore: Schema.Date,
  notAfter: Schema.Date,
  issuerName: Schema.String,
  fingerprintSha256: Sha256,
});
export type A1Profile = (typeof A1Profile)["Type"];

export const A1SessionInfo = Schema.Struct({
  sessionId: Schema.String.check(Schema.isUUID()),
  generation: Schema.Int.check(Schema.isGreaterThan(0)),
  profile: A1Profile,
});
export type A1SessionInfo = (typeof A1SessionInfo)["Type"];

export const A1Details = Schema.Struct({
  ...A1Profile.fields,
  serialNumber: Schema.String,
  ...BrazilianFieldsSchema.fields,
  organization: Schema.NullOr(Schema.String),
});
export type A1Details = typeof A1Details.Type;

export const A1OpenInputSchema = Schema.Struct({
  validateValidity: Schema.optional(Schema.Boolean),
  pfx: Schema.RedactedFromValue(Transferable.Uint8Array),
  password: Schema.RedactedFromValue(Schema.String),
});
export type A1OpenInput = (typeof A1OpenInputSchema)["Type"];

export const PageIndex = pageIndexSchema;
export const PdfInspection = Schema.Struct({
  pageCount: PageIndex,
  pages: Schema.Array(PdfCorePageSchema),
});
export type PdfInspection = (typeof PdfInspection)["Type"];

export const A1SessionBinding = A1SessionInfo.mapFields(({ sessionId, generation }) => ({
  sessionId,
  generation,
}));
export type A1SessionBinding = (typeof A1SessionBinding)["Type"];

export const PreparationId = Sha256.pipe(Schema.brand("LocalPdfPreparationId"));
export type PreparationId = (typeof PreparationId)["Type"];

export const PdfSignatureBadgeContentSchema = Schema.Struct({
  verificationUrl: Schema.optional(Schema.String.check(Schema.isPattern(/^https:\/\/[^\s]+$/))),
});
export type PdfSignatureBadgeContent = (typeof PdfSignatureBadgeContentSchema)["Type"];

export const PdfSignatureBadgeSchema = Schema.Struct({
  kind: Schema.Literal("badge"),
  variant: Schema.optional(Schema.Literals(["auto", "full", "compact"])),
  content: Schema.optional(PdfSignatureBadgeContentSchema),
  theme: Schema.optional(
    ThemeSchema.mapFields(
      ({ fontFamily: _fontFamily, type: _type, space: _space, ...colors }) => colors,
    ),
  ),
  logo: Schema.optional(
    DedicatedBytes.check(Schema.isMinLength(1), Schema.isMaxLength(256 * 1024)),
  ),
});
export type PdfSignatureBadge = (typeof PdfSignatureBadgeSchema)["Type"];

const PdfVisibleAppearanceSchema = Schema.Struct({ kind: Schema.Literal("visible") });

const strictAppearance = {
  badge: Schema.toType(PdfSignatureBadgeSchema),
  visible: PdfVisibleAppearanceSchema,
};

export const checkAppearanceClaims = (appearance: {
  readonly kind: string;
}): Effect.Effect<void, LocalError> =>
  appearance.kind === "badge" || appearance.kind === "visible"
    ? Schema.decodeUnknownEffect(strictAppearance[appearance.kind], {
        onExcessProperty: "error",
      })(appearance).pipe(
        Effect.mapError(
          (issue) => new LocalError({ code: "stampIdentityMismatch", detail: String(issue) }),
        ),
        Effect.asVoid,
      )
    : Effect.void;

const VectorAppearance = DedicatedBytes.check(
  Schema.isMinLength(64),
  Schema.isMaxLength(2 * 1024 * 1024),
);

export const PdfSignatureStampSchema = Schema.Struct({
  kind: Schema.Literal("stamp"),
  pdf: VectorAppearance,
  signedAt: Schema.Date,
  timeZone: Schema.optional(StampTimeZone),
});

const RubricExtent = Schema.Finite.check(Schema.isBetween({ minimum: 6, maximum: 1200 }));
export const PdfRubricSchema = Schema.Struct({
  name: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(160)),
  marks: Schema.Array(
    Schema.Struct({ width: RubricExtent, height: RubricExtent, pdf: VectorAppearance }),
  ).check(Schema.isMinLength(1), Schema.isMaxLength(8)),
});

const PdfAppearance = Schema.Union([
  Schema.Struct({ kind: Schema.Literal("none") }),
  PdfVisibleAppearanceSchema,
  PdfSignatureBadgeSchema,
  PdfSignatureStampSchema,
]);

export type PdfSignatureFields = (typeof PdfCoreSignatureFieldsSchema)["Type"];
export const PdfValidationDataSchema = PdfCoreValidationDataSchema;
export type PdfValidationData = (typeof PdfValidationDataSchema)["Type"];

export type PdfNewSignatureFields = (typeof PdfCoreNewSignatureFieldsSchema)["Type"];

const PdfPlacementLength = Schema.Finite.check(Schema.isGreaterThan(0));
const PdfPlacementOffset = Schema.Finite;
export const PdfSignaturePlacementSizeSchema = Schema.Struct({
  width: PdfPlacementLength,
  height: PdfPlacementLength,
});
export type PdfSignaturePlacementSize = (typeof PdfSignaturePlacementSizeSchema)["Type"];

export const PdfSignaturePlacementFallbackSchema = Schema.Struct({
  kind: Schema.Literal("lastPageCorner"),
  corner: PlacementCorner,
  margin: Schema.Finite.check(Schema.isGreaterThanOrEqualTo(0)),
  size: PdfSignaturePlacementSizeSchema,
});
export type PdfSignaturePlacementFallback = (typeof PdfSignaturePlacementFallbackSchema)["Type"];

export const PdfSignatureTextPlacementSchema = Schema.Struct({
  kind: Schema.Literal("text"),
  name: Schema.String.check(Schema.isMinLength(1)),
  text: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(4096)),
  caseInsensitive: Schema.optional(Schema.Boolean),
  accentInsensitive: Schema.optional(Schema.Boolean),
  occurrence: Schema.optional(PdfCoreTextOccurrenceSchema),
  pageIndexes: Schema.optional(Schema.Array(PageIndex)),
  position: Schema.Literals(["below", "above", "right", "left", "over"]),
  offset: Schema.optional(Schema.Tuple([PdfPlacementOffset, PdfPlacementOffset])),
  size: PdfSignaturePlacementSizeSchema,
  fallback: Schema.optional(PdfSignaturePlacementFallbackSchema),
});
export type PdfSignatureTextPlacement = (typeof PdfSignatureTextPlacementSchema)["Type"];

const LastPagePlacement = Schema.Struct({
  kind: Schema.Literal("lastPage"),
  position: Schema.optional(PlacementCorner),
  avoidContent: Schema.optional(Schema.Boolean),
  margin: Schema.optional(PdfSignaturePlacementFallbackSchema.fields.margin),
  size: PdfSignaturePlacementSizeSchema,
});

export const PdfSignaturePlacementSpecSchema = Schema.Union([
  ...PdfCorePrepareSignatureRequestSchema.fields.field.members,
  PdfSignatureTextPlacementSchema,
  Schema.Struct({
    ...LastPagePlacement.fields,
    name: Schema.optional(PdfCorePrepareSignatureRequestSchema.fields.field.members[0].fields.name),
  }),
  Schema.Struct({
    kind: Schema.Literal("auto"),
    prefer: Schema.optional(Schema.Literals(["existingVisible", "existing", "never"])),
    namePrefix: Schema.optional(Schema.NonEmptyString.check(Schema.isMaxLength(4080))),
    fallback: LastPagePlacement,
  }),
  Schema.Struct({
    kind: Schema.Literal("visibleRect"),
    pageIndex: PageIndex,
    x: PdfPlacementOffset,
    y: PdfPlacementOffset,
    ...PdfSignaturePlacementSizeSchema.fields,
    clamp: Schema.optional(Schema.Boolean),
    name: Schema.optional(PdfCorePrepareSignatureRequestSchema.fields.field.members[0].fields.name),
  }),
]);
export type PdfSignaturePlacementSpec = (typeof PdfSignaturePlacementSpecSchema)["Type"];

export const PdfPrepareOptionsSchema = Schema.Struct({
  session: A1SessionBinding,
  field: PdfSignaturePlacementSpecSchema,
  appearance: PdfAppearance,
  rubric: Schema.optional(PdfRubricSchema),
  signatory: Schema.optional(DeclaredSignatorySchema),
  policy: PdfSigningPolicy,
  reason: Schema.optional(Schema.String),
  location: Schema.optional(Schema.String),
  docMdp: PdfCorePrepareSignatureRequestSchema.fields.docMdp,
});
export type PdfPrepareOptions = (typeof PdfPrepareOptionsSchema)["Type"];

export const StampSelection = Schema.Union([StampPreset, StampConfigSchema]);
const stampOptions = {
  config: StampSelection,
  fields: Schema.optional(StampFieldsSchema),
  signedAt: Schema.optional(Schema.Date),
};
export const WorkerPrepareOptionsSchema = Schema.Struct({
  ...PdfPrepareOptionsSchema.fields,
  rubric: Schema.optional(
    Schema.Union([
      Schema.Literal(false),
      Schema.Literals(["auto", "required"]),
      PdfRubricSchema,
      Schema.Struct({
        kind: Schema.Literal("rubricConfig"),
        name: Schema.optional(PdfRubricSchema.fields.name),
        ...stampOptions,
      }),
    ]),
  ),
  appearance: Schema.Union([
    ...PdfAppearance.members,
    Schema.Struct({
      kind: Schema.Literal("stampConfig"),
      ...stampOptions,
    }),
  ]),
});
export type WorkerPrepareOptions = typeof WorkerPrepareOptionsSchema.Type;

export const A1SignDocumentSchema = Schema.Struct({
  pdf: Schema.Uint8Array,
  field: Schema.optional(WorkerPrepareOptionsSchema.fields.field),
  signatoryId: Schema.optional(Schema.String),
  appearance: Schema.optional(WorkerPrepareOptionsSchema.fields.appearance),
  stamp: Schema.optional(StampSelection),
  policy: Schema.optional(WorkerPrepareOptionsSchema.fields.policy),
  rubric: WorkerPrepareOptionsSchema.fields.rubric,
  rubricConfig: Schema.optional(StampSelection),
  signatory: WorkerPrepareOptionsSchema.fields.signatory,
  reason: WorkerPrepareOptionsSchema.fields.reason,
  location: WorkerPrepareOptionsSchema.fields.location,
  docMdp: WorkerPrepareOptionsSchema.fields.docMdp,
});
export type A1SignDocument = typeof A1SignDocumentSchema.Type;

export type A1Signer<R = never> = {
  readonly profile: A1Profile;
  readonly details: () => Effect.Effect<A1Details, LocalError>;
  readonly signPdf: (input: A1SignDocument) => Effect.Effect<
    {
      readonly pdf: Uint8Array<ArrayBuffer>;
      readonly receipt: PdfReceipt;
    },
    LocalError,
    R
  >;
};

export const PdfWidget = Schema.Union([
  Schema.Struct({ kind: Schema.Literal("invisible") }),
  Schema.Struct({
    kind: Schema.Literal("visible"),
    page: PageIndex,
    rect: PdfCoreBoxSchema,
  }),
]);
export type PdfWidget = (typeof PdfWidget)["Type"];

export const PdfPreparation = Schema.Struct({
  preparationId: PreparationId,
  previewRevision: RevisionRef,
  widget: PdfWidget,
  binding: Schema.Struct({
    certificateFingerprint: Sha256,
    session: A1SessionBinding,
    fieldName: Schema.String,
    policy: PdfPreparationPolicy,
  }),
  stampCheck: Schema.optional(Schema.Literal("textOnly")),
});
export type PdfPreparation = (typeof PdfPreparation)["Type"];

export const PdfReceipt = Schema.Struct({
  receiptId: Sha256,
  preparationId: PreparationId,
  signedRevision: RevisionRef,
  signedAt: Schema.Date,
  certificateFingerprint: Sha256,
  fieldName: Schema.String,
});
export type PdfReceipt = (typeof PdfReceipt)["Type"];

export const LocalErrorCode = Schema.Literals([
  "staleHandle",
  "unknownHandle",
  "pdfInspectFailed",
  "pdfOptimizeFailed",
  "pdfTransformFailed",
  "pdfSplitFailed",
  "pdfComposeFailed",
  "pdfRenderFailed",
  "invalidPageIndex",
  "renderTooLarge",
  "canvasUnavailable",
  "invalidPkcs12",
  "pkcs12LimitExceeded",
  "wrongPassword",
  "sessionClosed",
  "staleGeneration",
  "protocolMismatch",
  "workerUnavailable",
  "workerTimeout",
  "operationUnavailable",
  "runtimeClosed",
  "digestFailed",
  "keyImportFailed",
  "signFailed",
  "pdfReadFailed",
  "pdfPasswordRequired",
  "pdfWrongPassword",
  "pdfPrepareFailed",
  "validationDataFailed",
  "documentTimestampFailed",
  "placementNoMatch",
  "placementAmbiguous",
  "placementRectOutsidePage",
  "placementDuplicateName",
  "fieldNotFound",
  "fieldAmbiguous",
  "fieldSigned",
  "documentLocked",
  "signatoryMismatch",
  "stampIdentityMismatch",
  "stampNameMissing",
  "stampTimeOutOfRange",
  "stampNeedsVisibleField",
  "rubricForeignValue",
  "preparationExpired",
  "preparationUnknown",
  "preparationStale",
  "certificateExpired",
  "certificateNotYetValid",
  "signatureTooLarge",
  "batchUnknown",
  "batchTransition",
  "batchSelection",
  "itemExceedsBudget",
  "batchBudgetFull",
  "batchExecutionFailed",
  "selfVerificationFailed",
  "zipCreateFailed",
  "zipExtractFailed",
]);
export type LocalErrorCode = (typeof LocalErrorCode)["Type"];

export const LocalErrorSchemaName = Schema.Literals([
  "IcpBrasilPdfOptions",
  "PdfVerifyOptions",
  "WorkerBatchPrepareInput",
  "ExternalSigner",
  "DocumentOpenOptions",
]);
export type LocalErrorSchemaName = (typeof LocalErrorSchemaName)["Type"];

export const LocalErrorMessagesSchema = Schema.Record(
  Locale,
  Schema.Record(LocalErrorCode, Schema.String),
);
export type LocalErrorMessages = (typeof LocalErrorMessagesSchema)["Type"];

const localErrorMessagesEnUs = {
  staleHandle: "The document handle belongs to another runtime instance.",
  unknownHandle: "The document handle is no longer available.",
  pdfComposeFailed: "The PDF could not be composed.",
  pdfInspectFailed: "The PDF page geometry could not be read.",
  pdfOptimizeFailed: "The PDF could not be optimized.",
  pdfTransformFailed: "The PDF pages could not be transformed.",
  pdfSplitFailed: "The PDF could not be split.",
  pdfRenderFailed: "The PDF page could not be rendered.",
  invalidPageIndex: "The PDF page index is outside the document.",
  renderTooLarge: "The PDF page exceeds the raster size limit at this scale.",
  canvasUnavailable: "The page pixels could not be painted into the canvas.",
  invalidPkcs12: "The PKCS#12 file could not be read.",
  pkcs12LimitExceeded:
    "Opening the PKCS#12 file needs more key derivation work than the library allows. Export it again with fewer iterations.",
  wrongPassword: "The PKCS#12 password is incorrect.",
  sessionClosed: "The A1 session is closed.",
  staleGeneration: "The A1 session changed.",
  protocolMismatch: "The local runtime protocol versions do not match.",
  workerUnavailable: "The local worker failed to respond.",
  workerTimeout: "The local worker exceeded the operation deadline.",
  operationUnavailable: "This worker entry does not include the requested operation.",
  runtimeClosed: "The local runtime is closed.",
  digestFailed: "The document digest could not be computed.",
  keyImportFailed: "The A1 signing key could not be imported.",
  signFailed: "The signing operation failed.",
  pdfReadFailed: "The PDF signature data could not be read.",
  pdfPasswordRequired: "The PDF is password protected. Provide its password to unlock it.",
  pdfWrongPassword: "The PDF password is incorrect.",
  pdfPrepareFailed: "The PDF could not be prepared for signing.",
  validationDataFailed: "The PDF validation data could not be appended.",
  documentTimestampFailed:
    "The document timestamp could not be prepared or its token does not match.",
  placementNoMatch: "The signature text placement did not match the document.",
  placementAmbiguous: "The signature text placement matched more than once.",
  placementRectOutsidePage: "The signature rectangle falls outside the visible page.",
  placementDuplicateName: "Two signature placements use the same field name.",
  fieldNotFound: "The PDF signature field was not found.",
  fieldAmbiguous: "The PDF signature field or widget is ambiguous.",
  fieldSigned: "The PDF signature field is already signed.",
  documentLocked: "The PDF certification or a field lock forbids signing.",
  signatoryMismatch: "The certificate does not belong to the declared signatory.",
  stampIdentityMismatch:
    "The stamp shows an identity, time or legal level the certificate does not prove.",
  stampNameMissing: "The signature stamp must include the holder name.",
  stampTimeOutOfRange: "The stamp signing time is not recent. Request new stamp facts.",
  stampNeedsVisibleField: "A stamp needs a visible signature field.",
  rubricForeignValue: "The rubric field was filled outside the signatory's own signature.",
  preparationExpired: "The prepared signature expired. Prepare it again.",
  preparationUnknown: "The PDF signature preparation is no longer available.",
  preparationStale: "The PDF revision does not match the supplied revision reference.",
  certificateExpired: "The signing certificate has expired.",
  certificateNotYetValid: "The signing certificate is not yet valid.",
  signatureTooLarge: "The CMS signature exceeds the reserved PDF contents capacity.",
  batchUnknown: "The batch is no longer available.",
  batchTransition: "The requested transition is unavailable in the current batch state.",
  batchSelection: "The selection does not match the eligible batch items.",
  itemExceedsBudget: "The item exceeds the total batch byte budget.",
  batchBudgetFull: "The remaining batch byte budget cannot hold this item for review.",
  batchExecutionFailed: "The batch stopped after an unexpected execution fault.",
  selfVerificationFailed: "The signed PDF failed verification before export.",
  zipCreateFailed: "The ZIP archive could not be created.",
  zipExtractFailed: "The ZIP archive could not be extracted.",
} satisfies Record<LocalErrorCode, string>;

export const localErrorMessages = {
  "en-US": localErrorMessagesEnUs,
  "pt-BR": {
    staleHandle: "O documento pertence a outra instância do assinador. Abra o documento de novo.",
    unknownHandle: "O documento não está mais disponível. Abra o documento de novo.",
    pdfInspectFailed: "Não foi possível ler a estrutura do PDF.",
    pdfComposeFailed: "Não foi possível compor o PDF.",
    pdfOptimizeFailed: "Não foi possível otimizar o PDF.",
    pdfTransformFailed: "Não foi possível transformar as páginas do PDF.",
    pdfSplitFailed: "Não foi possível dividir o PDF.",
    pdfRenderFailed: "Não foi possível renderizar a página do PDF.",
    invalidPageIndex: "A página do PDF está fora do documento.",
    renderTooLarge: "A página do PDF é grande demais para renderizar.",
    canvasUnavailable: "Não foi possível desenhar a página no navegador.",
    invalidPkcs12: "O arquivo não é um certificado PKCS#12 válido (.pfx ou .p12).",
    pkcs12LimitExceeded:
      "Abrir o certificado exige mais processamento do que o limite permitido. Exporte o arquivo de novo com menos iterações.",
    wrongPassword: "Senha do certificado incorreta.",
    sessionClosed: "A sessão do certificado foi encerrada. Carregue o certificado de novo.",
    staleGeneration: "O certificado mudou. Carregue o certificado de novo.",
    protocolMismatch: "A versão do assinador não confere. Recarregue a aplicação.",
    workerTimeout: "O tempo limite da operação local foi excedido.",
    workerUnavailable:
      "Não foi possível iniciar o assinador. Recarregue a aplicação e tente novamente.",
    operationUnavailable: "Esta operação não está disponível neste assinador.",
    runtimeClosed: "O assinador foi encerrado. Recarregue a aplicação.",
    digestFailed: "Não foi possível calcular o resumo do documento.",
    keyImportFailed: "Não foi possível importar a chave do certificado.",
    signFailed: "A assinatura falhou.",
    pdfReadFailed: "Não foi possível ler os dados de assinatura do PDF.",
    pdfPasswordRequired: "O PDF está protegido por senha. Informe a senha para desbloqueá-lo.",
    pdfWrongPassword: "A senha do PDF está incorreta.",
    pdfPrepareFailed: "Não foi possível preparar o PDF para assinatura.",
    validationDataFailed: "Não foi possível anexar os dados de validação ao PDF.",
    documentTimestampFailed: "Não foi possível aplicar o carimbo do tempo ao documento.",
    placementNoMatch: "O texto de referência da assinatura não foi encontrado no PDF.",
    placementAmbiguous:
      "O texto de referência aparece mais de uma vez. Escolha qual ocorrência usar.",
    placementRectOutsidePage: "A posição da assinatura fica fora da página.",
    placementDuplicateName: "Duas posições de assinatura usam o mesmo nome de campo.",
    fieldNotFound: "O PDF não tem assinatura digital ou o campo de assinatura não foi encontrado.",
    fieldAmbiguous: "O campo de assinatura do PDF é ambíguo.",
    fieldSigned: "O campo de assinatura já está assinado.",
    documentLocked: "O PDF está protegido contra novas assinaturas.",
    signatoryMismatch: "O certificado não pertence ao signatário declarado.",
    stampIdentityMismatch:
      "O selo mostra identidade, horário ou nível legal que o certificado não comprova.",
    stampNameMissing: "Inclua o nome do titular no selo da assinatura.",
    stampTimeOutOfRange: "O horário do selo não é recente. Solicite novos dados do selo.",
    stampNeedsVisibleField: "O selo precisa de um campo de assinatura visível.",
    rubricForeignValue: "A rubrica foi preenchida fora da assinatura do próprio signatário.",
    preparationExpired: "A assinatura preparada expirou. Prepare novamente.",
    preparationUnknown: "A preparação da assinatura expirou. Tente novamente.",
    preparationStale: "O documento mudou depois da preparação. Tente novamente.",
    certificateExpired: "O certificado está expirado.",
    certificateNotYetValid: "O certificado ainda não está vigente.",
    signatureTooLarge: "A assinatura não coube no espaço reservado do PDF.",
    batchUnknown: "O lote não está mais disponível.",
    batchTransition: "O lote não aceita essa operação agora.",
    batchSelection: "A seleção não confere com os documentos do lote.",
    itemExceedsBudget: "Um dos documentos é grande demais para o lote.",
    batchBudgetFull: "O lote não tem espaço para todos os documentos.",
    batchExecutionFailed: "O lote parou depois de uma falha inesperada.",
    selfVerificationFailed: "O PDF assinado não passou na conferência interna.",
    zipCreateFailed: "Não foi possível criar o arquivo ZIP.",
    zipExtractFailed: "Não foi possível extrair o arquivo ZIP.",
  },
} satisfies Record<Locale, Record<LocalErrorCode, string>>;

const WorkerUnavailableReason = Schema.Literals([
  "workerCreation",
  "requestDeadline",
  "WorkerSpawnError",
  "WorkerSendError",
  "WorkerReceiveError",
  "WorkerUnknownError",
  "SocketReadError",
  "SocketWriteError",
  "SocketOpenError",
  "SocketUpgradeError",
  "SocketCloseError",
  "HttpError",
  "RpcClientDefect",
]);

export const SelfVerificationCheck = Schema.Literals([
  "byteRange",
  "contentsDelimiters",
  "signatureDictionary",
  "cmsSignature",
  "revisionChanges",
  "unexpectedChanges",
]);
export type SelfVerificationCheck = (typeof SelfVerificationCheck)["Type"];

const redactedKey: unique symbol = Symbol("redactedKey");

const declaredKey = (owner: SchemaAST.AST | undefined, key: PropertyKey): PropertyKey =>
  (typeof key === "number" && owner !== undefined && SchemaAST.isArrays(owner)) ||
  (typeof key === "string" &&
    owner !== undefined &&
    SchemaAST.isObjects(owner) &&
    owner.propertySignatures.some(({ name }) => name === key))
    ? key
    : redactedKey;

const withoutInput = (
  issue: SchemaIssue.Issue,
  owner: SchemaAST.AST | undefined,
): SchemaIssue.Issue => {
  switch (issue._tag) {
    case "Filter":
      return new SchemaIssue.Filter(issue.filter, withoutInput(issue.issue, owner));
    case "Encoding":
      return new SchemaIssue.Encoding(issue.ast, withoutInput(issue.issue, issue.ast));
    case "Pointer":
      return new SchemaIssue.Pointer(
        issue.path.map((key) => declaredKey(owner, key)),
        withoutInput(issue.issue, undefined),
      );
    case "Composite": {
      const [first, ...rest] = issue.issues;
      return new SchemaIssue.Composite(issue.ast, [
        withoutInput(first, issue.ast),
        ...rest.map((child) => withoutInput(child, issue.ast)),
      ]);
    }
    case "AnyOf":
      return new SchemaIssue.AnyOf(
        issue.ast,
        issue.issues.map((child) => withoutInput(child, undefined)),
      );
    case "InvalidType":
      return new SchemaIssue.InvalidType(issue.ast);
    case "InvalidValue":
      return new SchemaIssue.InvalidValue(issue.annotations);
    case "MissingKey":
      return new SchemaIssue.MissingKey(issue.annotations);
    case "UnexpectedKey":
      return new SchemaIssue.UnexpectedKey(issue.ast);
    case "Forbidden":
      return new SchemaIssue.Forbidden(issue.annotations);
    case "OneOf":
      return new SchemaIssue.OneOf(issue.ast, issue.successes);
  }
};

const issueLocation = (path: ReadonlyArray<PropertyKey | { readonly key: PropertyKey }>): string =>
  path
    .map((segment) => (typeof segment === "object" ? segment.key : segment))
    .map((key) =>
      typeof key === "number"
        ? `[${key}]`
        : typeof key === "string"
          ? `[${JSON.stringify(key)}]`
          : "[<key>]",
    )
    .join("");

export class LocalError extends Schema.TaggedError<LocalError, { readonly brand: unique symbol }>()(
  "LocalError",
  {
    code: LocalErrorCode,
    pdfCode: Schema.optional(PdfCoreErrorCodeSchema),
    zipCode: Schema.optional(ZipErrorCodeSchema),
    asn1Code: Schema.optional(Asn1ErrorCodeSchema),
    cmsCode: Schema.optional(CmsErrorCodeSchema),
    evidenceCode: Schema.optional(EvidenceFetchCode),
    status: Schema.optional(Schema.Int),
    composeCode: Schema.optional(ComposeErrorCode),
    detail: Schema.optional(Schema.String),
    stampReason: Schema.optional(StampRefusal),
    check: Schema.optional(SelfVerificationCheck),
    workerReason: Schema.optional(WorkerUnavailableReason),
    schemaName: Schema.optional(LocalErrorSchemaName),
    issueMessage: Schema.optional(Schema.String),
  },
) {
  static fromPdfCore =
    (code: LocalErrorCode) =>
    (error: Pick<PdfCoreError, "code">): LocalError =>
      new LocalError({ code, pdfCode: error.code });

  static fromSchemaIssue =
    (code: LocalErrorCode, schemaName: LocalErrorSchemaName) =>
    (error: Schema.SchemaError): LocalError =>
      new LocalError({
        code,
        schemaName,
        issueMessage: SchemaIssue.makeFormatterStandardSchemaV1()(
          withoutInput(error.issue, undefined),
        )
          .issues.map(({ message, path }) =>
            path === undefined || path.length === 0
              ? message
              : `${message}\n  at ${issueLocation(path)}`,
          )
          .join("\n"),
      });

  static fromCompose = (error: Pick<ComposeError, "code" | "reason">): LocalError =>
    new LocalError({ code: "pdfComposeFailed", composeCode: error.code, detail: error.reason });

  get message(): string {
    const message = localErrorMessagesEnUs[this.code];
    return this.workerReason === undefined ? message : `${message} (${this.workerReason})`;
  }
}

export type ProtocolMismatchError = LocalError & { readonly code: "protocolMismatch" };
export const ProtocolMismatchError = LocalError.pipe(
  Schema.refine((error): error is ProtocolMismatchError => error.code === "protocolMismatch"),
);
const isProtocolMismatchError = Schema.is(ProtocolMismatchError);
export const protocolMismatchError: Effect.Effect<never, ProtocolMismatchError> = Effect.suspend(
  () => {
    const error = new LocalError({ code: "protocolMismatch" });
    return isProtocolMismatchError(error) ? Effect.fail(error) : Effect.die(error);
  },
);

const NonEmptyText = Schema.String.check(Schema.isMinLength(1));
const PositiveCount = Schema.Int.check(Schema.isGreaterThan(0));
export const BatchId = Schema.String.check(Schema.isUUID());
export const BatchConfigSchema = Schema.Struct({
  concurrency: PositiveCount.check(Schema.isLessThanOrEqualTo(64)),
  queueCapacity: PositiveCount,
  byteBudget: PositiveCount,
  eventCapacity: PositiveCount,
});
export type BatchConfig = typeof BatchConfigSchema.Type;

export const BatchTemplate = Schema.Struct({
  ...WorkerPrepareOptionsSchema.fields,
  stampConfig: Schema.optional(StampSelection),
  rubricConfig: Schema.optional(StampSelection),
  appearance: Schema.optional(WorkerPrepareOptionsSchema.fields.appearance),
  field: Schema.Union([
    ...PdfPrepareOptionsSchema.fields.field.members,
    Schema.Struct({ kind: Schema.Literal("anchor"), name: NonEmptyText, anchor: NonEmptyText }),
  ]),
}).mapFields(({ session: _session, ...fields }) => fields);
export const BatchDocument = Schema.Struct({
  itemId: NonEmptyText,
  revision: RevisionRef,
  anchors: Schema.optional(
    Schema.Record(Schema.String, Schema.Struct({ page: PageIndex, rect: PdfCoreBoxSchema })),
  ),
});
export const BatchPrepareInputSchema = Schema.Struct({
  documents: Schema.NonEmptyArray(BatchDocument),
  template: BatchTemplate,
  session: A1SessionBinding,
});
export type BatchPrepareInput = typeof BatchPrepareInputSchema.Type;

export const RenderedStamp = Schema.Struct({
  appearance: PdfAppearance,
  rubric: PdfPrepareOptionsSchema.fields.rubric,
});
export type RenderedStamp = typeof RenderedStamp.Type;
export const RenderedStampOutcome = Schema.toCodecIso(
  Schema.Result(Schema.toEncoded(RenderedStamp), Schema.toEncoded(LocalError)),
).pipe(Schema.decodeTo(Schema.Result(RenderedStamp, LocalError)));

export const WorkerBatchPrepareInputSchema = Schema.Struct({
  ...BatchPrepareInputSchema.fields,
  documents: Schema.NonEmptyArray(
    Schema.Struct({
      ...BatchDocument.fields,
      rendered: Schema.optional(RenderedStampOutcome),
    }),
  ),
});
export type WorkerBatchPrepareInput = typeof WorkerBatchPrepareInputSchema.Type;

export const BatchSelection = Schema.NonEmptyArray(
  Schema.Struct({ itemId: NonEmptyText, preparationId: PreparationId }),
);
export type BatchSelection = typeof BatchSelection.Type;
export const BatchItemIds = Schema.NonEmptyArray(NonEmptyText);
export type BatchItemIds = typeof BatchItemIds.Type;

export const BatchState = Schema.Literals([
  "preparing",
  "reviewing",
  "confirming",
  "draining",
  "completed",
  "cancelled",
  "failed",
]);
export type BatchState = typeof BatchState.Type;
const BatchItemState = Schema.Literals([
  "pending",
  "ready",
  "needsAttention",
  "queued",
  "signing",
  "signed",
  "failed",
  "cancelled",
  "skipped",
]);
export const BatchItem = Schema.Struct({
  itemId: NonEmptyText,
  state: BatchItemState,
  attemptId: Schema.optional(Schema.String.check(Schema.isUUID())),
  preparation: Schema.optional(PdfPreparation),
  receipt: Schema.optional(PdfReceipt),
  reason: Schema.optional(LocalErrorCode),
});
export type BatchItem = typeof BatchItem.Type;
const BatchProgress = Schema.Struct({
  signed: Count,
  failed: Count,
  cancelled: Count,
  total: Count,
  retainedBytes: Count,
  peakBytes: Count,
});
export type BatchProgress = typeof BatchProgress.Type;
export const BatchSnapshot = Schema.Struct({
  batchId: BatchId,
  seq: Count,
  state: BatchState,
  items: Schema.Array(BatchItem),
  progress: BatchProgress,
  reason: Schema.optional(LocalErrorCode),
});
export type BatchSnapshot = typeof BatchSnapshot.Type;
export const BatchEventSchema = Schema.Union([
  Schema.TaggedStruct("snapshot", { seq: Count, snapshot: BatchSnapshot }),
  Schema.TaggedStruct("itemStateChanged", { seq: Count, item: BatchItem }),
  Schema.TaggedStruct("progress", { seq: Count, progress: BatchProgress }),
  Schema.TaggedStruct("batchStateChanged", {
    seq: Count,
    state: BatchState,
    reason: Schema.optional(LocalErrorCode),
  }),
]);
export type BatchEvent = typeof BatchEventSchema.Type;

const Version = Schema.Int.check(Schema.isGreaterThan(0));

export const OperationalCapabilities = Schema.Struct({
  offscreenCanvas: Schema.Boolean,
  onlineValidation: Schema.Boolean,
});
export type OperationalCapabilities = typeof OperationalCapabilities.Type;

export const ObservabilityConfigSchema = Schema.Struct({
  traces: Schema.optional(Schema.String),
  metrics: Schema.optional(Schema.String),
  logs: Schema.optional(Schema.String),
  headers: Schema.optional(Schema.Record(Schema.String, Schema.String)),
  resource: Schema.optional(
    Schema.Struct({
      serviceName: Schema.optional(Schema.String),
      serviceVersion: Schema.optional(Schema.String),
      attributes: Schema.optional(
        Schema.Record(Schema.String, Schema.Union([Schema.String, Schema.Finite, Schema.Boolean])),
      ),
    }),
  ),
  exportIntervalMs: Schema.optional(Schema.Int.check(Schema.isGreaterThan(0))),
  console: Schema.optional(
    Schema.Struct({
      level: Schema.Literals(["Debug", "Info", "Warning", "Error"]),
      format: Schema.optional(Schema.Literals(["pretty", "json"])),
    }),
  ),
});
export type ObservabilityConfig = typeof ObservabilityConfigSchema.Type;

export const RegisteredFontsSchema = Transferable.schema(
  Schema.Array(Schema.Struct({ ...FontFace.fields, bytes: Schema.Uint8Array })).check(
    Schema.isMaxLength(60),
  ),
  (fonts) =>
    new Set(fonts.flatMap(({ bytes }) => (isDedicatedBuffer(bytes) ? [bytes.buffer] : []))),
);

export const WorkerInitSchema = Schema.Struct({
  fonts: Schema.optional(RegisteredFontsSchema),
  observability: Schema.optional(ObservabilityConfigSchema),
});
export type WorkerInit = typeof WorkerInitSchema.Type;

export const SigningRpcs = RpcGroup.make(
  Rpc.make("Hello", {
    payload: { version: Version, init: Schema.optional(WorkerInitSchema) },
    success: Schema.Struct({
      instanceId: InstanceId,
      version: Version,
      capabilities: Schema.Array(ToolMethod),
      ...OperationalCapabilities.fields,
    }),
    error: ProtocolMismatchError,
  }),
  Rpc.make("DocumentsOpenBlob", {
    payload: Schema.Struct({ blob: Transferable.schema(Schema.instanceOf(Blob), () => []) }),
    success: RevisionRef,
    error: LocalError,
  }),
  Rpc.make("DocumentsOpen", {
    payload: { bytes: Transferable.Uint8Array },
    success: RevisionRef,
    error: LocalError,
  }),
  Rpc.make("DocumentsExport", {
    payload: { handle: Handle },
    success: Transferable.Uint8Array,
    error: LocalError,
  }),
  Rpc.make("DocumentsExportZip", {
    payload: DocumentsExportZipInputSchema,
    success: Transferable.Uint8Array,
    error: LocalError,
  }),
  Rpc.make("DocumentsDigest", {
    payload: { revision: RevisionRef },
    success: Sha256,
    error: LocalError,
  }),
  Rpc.make("DocumentsRelease", {
    payload: { handle: Handle },
    error: LocalError,
  }),
  Rpc.make("PdfInspect", {
    payload: { handle: Handle },
    success: PdfInspection,
    error: LocalError,
  }),
  Rpc.make("A1Open", {
    payload: A1OpenInputSchema,
    success: A1SessionInfo,
    error: LocalError,
  }),
  Rpc.make("A1Read", {
    payload: A1OpenInputSchema,
    success: A1Details,
    error: LocalError,
  }),
  Rpc.make("A1Close", {
    payload: { generation: Schema.optional(A1SessionInfo.fields.generation) },
    error: LocalError,
  }),
  Rpc.make("A1Details", {
    payload: { session: A1SessionBinding },
    success: A1Details,
    error: LocalError,
  }),
  Rpc.make("BatchPrepare", {
    payload: workerPayload(WorkerBatchPrepareInputSchema),
    success: BatchSnapshot,
    error: LocalError,
  }),
  Rpc.make("BatchConfirm", {
    payload: { batchId: BatchId, selection: BatchSelection },
    success: BatchSnapshot,
    error: LocalError,
  }),
  Rpc.make("BatchCancel", {
    payload: { batchId: BatchId },
    success: BatchSnapshot,
    error: LocalError,
  }),
  Rpc.make("BatchRetry", {
    payload: { batchId: BatchId, itemIds: BatchItemIds },
    success: BatchSnapshot,
    error: LocalError,
  }),
  Rpc.make("BatchSnapshot", {
    payload: { batchId: BatchId },
    success: BatchSnapshot,
    error: LocalError,
  }),
  Rpc.make("BatchEvents", {
    payload: { batchId: BatchId },
    stream: true,
    success: BatchEventSchema,
    error: LocalError,
  }),
  Rpc.make("BatchRelease", {
    payload: { batchId: BatchId },
    success: BatchSnapshot,
    error: LocalError,
  }),
  Rpc.make("Prewarm", { error: LocalError }),
  Rpc.make("PdfSignatureFields", {
    payload: { revision: RevisionRef },
    success: PdfCoreSignatureFieldsSchema,
    error: LocalError,
  }),
  Rpc.make("PdfStampFacts", {
    payload: { session: A1SessionBinding },
    success: StampFactsSchema,
    error: LocalError,
  }),
  Rpc.make("PdfPrepare", {
    payload: { revision: RevisionRef, options: workerPayload(WorkerPrepareOptionsSchema) },
    success: PdfPreparation,
    error: LocalError,
  }),
  Rpc.make("PdfConfirm", {
    payload: { preparationId: PreparationId },
    success: PdfReceipt,
    error: LocalError,
  }),
  Rpc.make("PdfRelease", {
    payload: { preparationId: PreparationId },
    error: LocalError,
  }),
  Rpc.make("PdfPlacementContext", {
    payload: { revision: RevisionRef, pageIndexes: Schema.optional(Schema.Array(PageIndex)) },
    success: PlacementContext,
    error: LocalError,
  }),
  Rpc.make("PdfAddSignatureFields", {
    payload: { revision: RevisionRef, fields: PdfCoreNewSignatureFieldsSchema },
    success: RevisionRef,
    error: LocalError,
  }),
  Rpc.make("PdfAddValidationData", {
    payload: { revision: RevisionRef, evidence: PdfValidationDataSchema },
    success: RevisionRef,
    error: LocalError,
  }),
  Rpc.make("PdfPrepareDocumentTimestamp", {
    payload: { revision: RevisionRef },
    success: Transferable.Uint8Array,
    error: LocalError,
  }),
  Rpc.make("PdfAddDocumentTimestamp", {
    payload: { revision: RevisionRef, token: Transferable.Uint8Array },
    success: RevisionRef,
    error: LocalError,
  }),
);
