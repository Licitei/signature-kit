import { UiSchema } from "effect/ui";
import {
  A1SessionBinding,
  BatchId,
  Handle,
  PdfViewport,
  PreparationId,
  RevisionRef,
} from "@signature-kit/engine/rpc";
import type { PdfPrepareOptions } from "@signature-kit/engine/rpc";
import {
  AutoPlaceReason,
  AutoPlaceSource,
  PlacementBox,
  PlacementContext,
  autoPlace,
  clampPlacement,
  mergePlacementContext,
  movePlacement,
  pdfToViewer,
  placementWarnings,
  resizePlacement,
  snapPlacement,
  stampSize,
  viewerDelta,
  viewerToPdf,
} from "@signature-kit/engine/placement";
import type {
  AutoPlaceSigner,
  AutoPlaceWarning,
  AutoPlacement,
  AutoPlan,
  PlacementPage,
  PlacementWarning,
  SignaturePlacement,
} from "@signature-kit/engine/placement";
import { Match, Option, Schema } from "effect";

export const SignerPreset = Schema.Literals(["rapida", "lote", "rubrica"]);
export type SignerPreset = typeof SignerPreset.Type;

export const SignerMode = Schema.Literals(["rapida", "completa"]);
export type SignerMode = typeof SignerMode.Type;

export const DropTarget = Schema.Literals(["certificate", "documents", "logo"]);
export type DropTarget = typeof DropTarget.Type;

export const PageView = Schema.Struct({
  image: Schema.String,
  viewport: PdfViewport,
  incomplete: Schema.Boolean,
});
export type PageView = typeof PageView.Type;

export const SnapTarget = Schema.Literals(["zone", "signatureLine", "label", "line"]);
export type SnapTarget = typeof SnapTarget.Type;

export const Placement = Schema.Struct({
  existing: Schema.NullOr(Schema.String),
  snap: Schema.NullOr(SnapTarget),
  page: Schema.Int,
  rect: PlacementBox,
});
export type Placement = typeof Placement.Type;

export const DragHandle = Schema.Literals(["move", "bottomRight"]);
export type DragHandle = typeof DragHandle.Type;

export const PointerGrip = Schema.Literals(["move", "bottomRight", "page"]);
export type PointerGrip = typeof PointerGrip.Type;

export const PagePoint = Schema.Struct({
  x: Schema.Finite,
  y: Schema.Finite,
  width: Schema.Finite,
});
export type PagePoint = typeof PagePoint.Type;

export const PagePointer = Schema.Union([
  Schema.TaggedStruct("pressed", PagePoint.fields),
  Schema.TaggedStruct("moved", { ...PagePoint.fields, buttons: Schema.Int }),
  Schema.TaggedStruct("released", PagePoint.fields),
  Schema.TaggedStruct("cancelled", {}),
]);
export type PagePointer = typeof PagePointer.Type;

export const PointerPress = Schema.Struct({
  grip: PointerGrip,
  x: Schema.Finite,
  y: Schema.Finite,
});
export type PointerPress = typeof PointerPress.Type;

export const Preview = Schema.Struct({
  id: Schema.String,
  preparationId: PreparationId,
  previewHandle: Handle,
  page: Schema.Int,
  image: Schema.String,
  incomplete: Schema.Boolean,
});
export type Preview = typeof Preview.Type;

export const PlacementNotice = Schema.Literals(["textUnavailable"]);
export type PlacementNotice = typeof PlacementNotice.Type;

export const PlacementSummary = Schema.Struct({
  tone: Schema.Literals(["info", "success", "warning"]),
  text: Schema.String,
  position: Schema.String,
  notice: Schema.NullOr(PlacementNotice),
});
export type PlacementSummary = typeof PlacementSummary.Type;

export const AutoMark = Schema.Struct({
  source: AutoPlaceSource,
  reason: AutoPlaceReason,
  confidence: Schema.Finite,
  notes: Schema.Array(Schema.String),
});
export type AutoMark = typeof AutoMark.Type;

export const PlacementHint = Schema.Struct({
  signer: Schema.Int,
  page: Schema.Int,
  rect: PlacementBox,
  confidence: Schema.Finite,
});
export type PlacementHint = typeof PlacementHint.Type;

export const SignerDocument = Schema.Struct({
  id: Schema.String,
  name: Schema.String,
  revision: RevisionRef,
  context: PlacementContext,
  scanned: Schema.Array(Schema.Int),
  fieldNames: Schema.Array(Schema.String),
  pages: Schema.Array(PageView),
  placement: Schema.NullOr(Placement),
  auto: Schema.NullOr(AutoMark),
  suggestions: Schema.Array(PlacementHint),
  summary: Schema.NullOr(PlacementSummary),
  preview: Schema.NullOr(Preview),
});
export type SignerDocument = typeof SignerDocument.Type;

export const ResultState = Schema.Literals([
  "pending",
  "ready",
  "needsAttention",
  "queued",
  "signing",
  "signed",
  "failed",
  "exportFailed",
  "cancelled",
]);
export type ResultState = typeof ResultState.Type;

export const SignerResult = Schema.Struct({
  id: Schema.String,
  name: Schema.String,
  state: ResultState,
  file: Schema.NullOr(Schema.Struct({ url: Schema.String, attempt: Schema.Int })),
  error: Schema.NullOr(Schema.String),
  retryable: Schema.Boolean,
});
export type SignerResult = typeof SignerResult.Type;

export const retrySelection = (
  results: ReadonlyArray<{ readonly id: string; readonly retryable: boolean }>,
) => results.flatMap((result) => (result.retryable ? [result.id] : []));

export const SigningAttempt = Schema.Struct({
  id: Schema.Int,
  fingerprint: Schema.NullOr(Schema.String),
  session: Schema.NullOr(A1SessionBinding),
  batchId: Schema.NullOr(BatchId),
});

export const signedGroup = (attempt: number) => `signed-${attempt}`;

export const Phase = Schema.Literals(["editing", "signing", "cancelling", "finished"]);

export const StatusTone = Schema.Literals(["info", "success", "error"]);
export const Status = Schema.Struct({ tone: StatusTone, text: Schema.String });
export type Status = typeof Status.Type;

export const SignerModel = Schema.Struct({
  mode: SignerMode,
  certificateName: Schema.NullOr(Schema.String),
  certificateLoading: Schema.Boolean,
  session: Schema.NullOr(A1SessionBinding),
  fingerprint: Schema.NullOr(Schema.String),
  signerName: Schema.NullOr(Schema.String),
  passwordVisible: Schema.Boolean,
  passwordField: Schema.Int,
  documents: Schema.Array(SignerDocument),
  documentsLoading: Schema.Boolean,
  pagesGroup: Schema.NullOr(Schema.String),
  selected: Schema.Int,
  page: Schema.Int,
  accent: Schema.String,
  logoName: Schema.NullOr(Schema.String),
  expanded: Schema.Array(Schema.String),
  generation: Schema.Int,
  previewing: Schema.Boolean,
  phase: Phase,
  results: Schema.Array(SignerResult),
  attempt: Schema.NullOr(SigningAttempt),
  dragTarget: Schema.NullOr(DropTarget),
  press: Schema.NullOr(PointerPress),
  status: Schema.NullOr(Status),
  engine: Schema.Literals(["ready", "unavailable"]),
  engineAttempt: Schema.Int,
});
export type SignerModel = typeof SignerModel.Type;

const isCurrentAttempt = (
  { attempt, fingerprint }: Pick<SignerModel, "attempt" | "fingerprint">,
  id: number | undefined,
) => attempt !== null && attempt.id === id && attempt.fingerprint === fingerprint;

export const describeResult = (
  model: Pick<SignerModel, "attempt" | "fingerprint">,
  { name, file }: SignerResult,
) => {
  const current = file !== null && isCurrentAttempt(model, file.attempt);
  return {
    current: isCurrentAttempt(model, model.attempt?.id),
    file:
      file === null
        ? null
        : {
            url: file.url,
            current,
            name: current ? `assinado-${name}` : `assinatura-anterior-${name}`,
          },
  };
};

export const currentFiles = (model: Pick<SignerModel, "attempt" | "fingerprint" | "results">) =>
  model.results.flatMap((result) => {
    const { file } = describeResult(model, result);
    return file?.current === true ? [{ id: result.id, url: file.url, name: file.name }] : [];
  });

const Files = Schema.Array(Schema.instanceOf(File));

export const BatchItemUpdate = Schema.Struct({
  id: Schema.String,
  state: ResultState,
  error: Schema.NullOr(Schema.String),
});
export type BatchItemUpdate = typeof BatchItemUpdate.Type;

export const BatchOutcome = Schema.Struct({
  id: Schema.String,
  state: ResultState,
  url: Schema.NullOr(Schema.String),
  error: Schema.NullOr(Schema.String),
  retryable: Schema.Boolean,
});
export type BatchOutcome = typeof BatchOutcome.Type;

export const SignerMessage = UiSchema.TaggedEnum({
  SelectedMode: { mode: SignerMode },
  ChoseCertificate: { files: Files },
  SubmittedCertificate: { password: Schema.Redacted(Schema.String) },
  ToggledPassword: {},
  LoadedCertificate: {
    session: A1SessionBinding,
    fingerprint: Schema.String,
    signerName: Schema.String,
  },
  FailedCertificate: { reason: Schema.String },
  ChoseDocuments: { files: Files },
  LoadedDocuments: { group: Schema.String, documents: Schema.Array(SignerDocument) },
  FailedDocuments: { group: Schema.String, reason: Schema.String },
  SelectedDocument: { value: Schema.String },
  RemovedDocument: {},
  ShowedPreviousPage: {},
  ShowedNextPage: {},
  LoadedPageText: {
    id: Schema.String,
    pages: Schema.Array(Schema.Int),
    context: PlacementContext,
  },
  FailedPageText: { id: Schema.String, page: Schema.Int },
  PressedPage: PagePoint.fields,
  MovedPagePointer: { ...PagePoint.fields, buttons: Schema.Int },
  ReleasedPage: PagePoint.fields,
  CancelledPagePointer: {},
  PressedPlacementKey: { key: Schema.String, shift: Schema.Boolean, alt: Schema.Boolean },
  PlacedAutomatically: {},
  ChangedAccent: { value: Schema.String },
  ChoseLogo: { files: Files },
  StagedLogo: { name: Schema.String },
  FailedLogo: { reason: Schema.String },
  RemovedLogo: {},
  ClearedLogo: {},
  ToggledAppearance: { value: Schema.String },
  PreparedPreview: {
    generation: Schema.Int,
    group: Schema.String,
    previews: Schema.Array(Preview),
  },
  FailedPreview: { generation: Schema.Int, reason: Schema.String },
  RequestedSign: {},
  ChangedResult: {
    attempt: Schema.Int,
    update: BatchItemUpdate,
    url: Schema.NullOr(Schema.String),
  },
  FinishedSigning: { attempt: Schema.Int },
  RequestedCancel: {},
  AdoptedBatch: { attempt: Schema.Int, batchId: BatchId, items: Schema.Array(BatchItemUpdate) },
  FailedBatch: { attempt: Schema.Int, reason: Schema.String },
  FailedConfirmation: { attempt: Schema.Int, reason: Schema.String },
  LostSigner: {},
  FailedStartSigner: {},
  RetriedStartSigner: {},
  FinishedBatch: { attempt: Schema.Int, outcomes: Schema.Array(BatchOutcome) },
  RequestedRetry: {},
  RequestedDownloadAll: {},
  ClickedDownload: {},
  ChangedDrag: { target: Schema.NullOr(DropTarget) },
  DroppedFiles: { target: DropTarget, files: Files },
});
export type SignerMessage = typeof SignerMessage.Type;

export const SignerProps = Schema.Struct({
  preset: SignerPreset,
  files: Files,
});
export type SignerProps = typeof SignerProps.Type;

export const maxDocuments = 100;
export const maxLogoBytes = 256 * 1024;
export const defaultAccent = "#18181B";
export const signatureFieldName = "SignatureKit";

const pageOf = (context: PlacementContext, index: number) =>
  context.pages.find((page) => page.pageIndex === index);

const pageContext = (context: PlacementContext, index: number): PlacementContext => ({
  ...context,
  pages: context.pages.filter((page) => page.pageIndex === index),
});

type PlacementSource = Pick<SignerDocument, "context" | "placement">;

export const pageCount = (document: PlacementSource) => document.context.pages.length;

const stampAspect = () => {
  const { width, height } = stampSize();
  return width / height;
};

const unitViewport = { zoom: 1 };

const pageExtent = (page: PlacementPage) => pdfToViewer(page, unitViewport, page.cropBox);

const viewportFor = (page: PlacementPage, width: number) => ({
  zoom: width / pageExtent(page).width,
});

const normalized = (box: PlacementBox): PlacementBox => [
  Math.min(box[0], box[2]),
  Math.min(box[1], box[3]),
  Math.max(box[0], box[2]),
  Math.max(box[1], box[3]),
];

const sameBox = (left: PlacementBox, right: PlacementBox) => {
  const a = normalized(left);
  const b = normalized(right);
  return a.every((value, index) => Math.abs(value - (b[index] ?? Number.NaN)) <= 0.01);
};

const settle = (
  context: PlacementContext,
  placement: SignaturePlacement,
  snap: SnapTarget | null,
): Placement => ({
  existing:
    context.zones.find(
      (zone) =>
        zone.kind === "signature" &&
        zone.name !== undefined &&
        zone.page === placement.page &&
        sameBox(zone.rect, placement.rect),
    )?.name ?? null,
  snap,
  page: placement.page,
  rect: placement.rect,
});

export const snapToContext = (
  context: PlacementContext,
  placement: SignaturePlacement,
): Placement => {
  const result = snapPlacement(pageContext(context, placement.page), placement);
  const zone: SnapTarget = "zone";
  const snap: SnapTarget | null = Option.isSome(result.zone)
    ? zone
    : Option.match(result.anchor, { onNone: () => null, onSome: (anchor) => anchor.kind });
  return settle(context, result.placement, snap);
};

const sizeOn = (page: PlacementPage, current: Placement | null) => {
  if (current === null || current.page !== page.pageIndex) return stampSize();
  const { width, height } = pdfToViewer(page, unitViewport, current.rect);
  return { width, height };
};

export const placeAt = (
  document: PlacementSource,
  pageIndex: number,
  point: { readonly x: number; readonly y: number; readonly width: number },
): Placement | null => {
  const page = pageOf(document.context, pageIndex);
  if (page === undefined || point.width <= 0) return null;
  const viewport = viewportFor(page, point.width);
  const size = sizeOn(page, document.placement);
  const width = size.width * viewport.zoom;
  const height = size.height * viewport.zoom;
  const rect = viewerToPdf(page, viewport, {
    x: point.x - width / 2,
    y: point.y - height / 2,
    width,
    height,
  });
  return snapToContext(document.context, clampPlacement(page, { page: pageIndex, rect }));
};

export const placeAtCenter = (document: PlacementSource, pageIndex: number): Placement | null => {
  const page = pageOf(document.context, pageIndex);
  if (page === undefined) return null;
  const extent = pageExtent(page);
  return placeAt(document, pageIndex, {
    x: extent.width / 2,
    y: extent.height / 2,
    width: extent.width,
  });
};

export const handleReach = 12;

export const gripAt = (
  document: PlacementSource,
  pageIndex: number,
  point: PagePoint,
): PointerGrip => {
  const placement = document.placement;
  const page = pageOf(document.context, pageIndex);
  if (placement === null || placement.page !== pageIndex || page === undefined || point.width <= 0)
    return "page";
  const rect = pdfToViewer(page, viewportFor(page, point.width), placement.rect);
  const right = rect.x + rect.width;
  const bottom = rect.y + rect.height;
  if (Math.abs(point.x - right) <= handleReach && Math.abs(point.y - bottom) <= handleReach)
    return "bottomRight";
  return point.x >= rect.x && point.x <= right && point.y >= rect.y && point.y <= bottom
    ? "move"
    : "page";
};

export const dragPlacement = (
  document: PlacementSource,
  placement: Placement,
  drag: {
    readonly handle: DragHandle;
    readonly dx: number;
    readonly dy: number;
    readonly width: number;
  },
): Placement => {
  const page = pageOf(document.context, placement.page);
  if (page === undefined || drag.width <= 0) return placement;
  const delta = viewerDelta(page, viewportFor(page, drag.width), drag);
  const next =
    drag.handle === "move"
      ? movePlacement(page, placement, delta)
      : resizePlacement(
          page,
          placement,
          { handle: "bottomRight", ...delta },
          { aspectRatio: stampAspect() },
        );
  return settle(document.context, next, null);
};

const arrows: Readonly<Record<string, readonly [number, number]>> = {
  ArrowLeft: [-1, 0],
  ArrowRight: [1, 0],
  ArrowUp: [0, -1],
  ArrowDown: [0, 1],
};

export const keyStep = 2;
export const largeKeyStep = 10;

export const nudgePlacement = (
  document: PlacementSource,
  placement: Placement,
  press: { readonly key: string; readonly shift: boolean; readonly alt: boolean },
): Placement | null => {
  const direction = arrows[press.key];
  const page = pageOf(document.context, placement.page);
  if (direction === undefined || page === undefined) return null;
  const step = press.alt ? largeKeyStep : keyStep;
  const dx = direction[0] * step;
  const dy = direction[1] * step;
  const next = press.shift
    ? resizePlacement(
        page,
        placement,
        { handle: "bottomRight", dx, dy },
        { aspectRatio: stampAspect() },
      )
    : movePlacement(page, placement, { dx, dy });
  return settle(document.context, next, null);
};

const footerGap = 36;

export const footerPlacement = (context: PlacementContext): Placement | null => {
  const page = context.pages.at(-1);
  if (page === undefined) return null;
  const extent = pageExtent(page);
  const { width, height } = stampSize();
  const rect = viewerToPdf(page, unitViewport, {
    x: (extent.width - width) / 2,
    y: extent.height - height - footerGap,
    width,
    height,
  });
  return settle(context, clampPlacement(page, { page: page.pageIndex, rect }), null);
};

const holderDocument = /^(.*\S)\s*:\s*(\d{11}|\d{14})$/u;

export const signerFromSubject = (subject: string | null): AutoPlaceSigner => {
  const trimmed = subject?.trim() ?? "";
  if (trimmed.length === 0) return {};
  const match = holderDocument.exec(trimmed);
  const name = match?.[1];
  const document = match?.[2];
  return name === undefined || document === undefined ? { name: trimmed } : { name, document };
};

export const extraSigners = 3;

export const autoSigners = (holder: AutoPlaceSigner): ReadonlyArray<AutoPlaceSigner> => [
  holder,
  ...Array.from({ length: extraSigners }, () => ({})),
];

const holderIndex = 0;

const snapOf = (source: AutoPlacement["source"]): SnapTarget | null =>
  Match.value(source).pipe(
    Match.when("field", (): SnapTarget | null => "zone"),
    Match.when("zone", (): SnapTarget | null => "zone"),
    Match.when("line", (): SnapTarget | null => "signatureLine"),
    Match.when("cell", (): SnapTarget | null => "line"),
    Match.when("label", (): SnapTarget | null => "label"),
    Match.when("freeSpace", (): SnapTarget | null => null),
    Match.exhaustive,
  );

export const autoWarningText = (warning: AutoPlaceWarning, page: number): string | null =>
  Match.valueTags(warning, {
    textUnknown: () => null,
    scannedPage: (scanned) =>
      scanned.page === page ? "Página digitalizada: confira a posição" : null,
    noSignaturePlace: () => "Nenhuma linha ou campo de assinatura encontrado",
    signerUnmatched: ({ signer }) =>
      signer === holderIndex ? "Seu nome não aparece junto às linhas de assinatura" : null,
    ambiguousSigner: ({ signer }) =>
      signer === holderIndex ? "Seu nome aparece em mais de um lugar: confira a posição" : null,
    noSpace: () => null,
    lowConfidence: ({ signer }) =>
      signer === holderIndex ? "Confiança baixa: confirme a posição antes de assinar" : null,
    rubric: () => null,
  });

export const autoNotes = (plan: AutoPlan, page: number): ReadonlyArray<string> => [
  ...new Set(
    plan.warnings.flatMap((warning) => {
      const text = autoWarningText(warning, page);
      return text === null ? [] : [text];
    }),
  ),
];

export const autoReasonText = (auto: Pick<AutoMark, "source" | "reason">) =>
  (auto.source === "field" || auto.source === "zone") && auto.reason === "documentOrder"
    ? "campo de assinatura existente"
    : Match.value(auto.reason).pipe(
        Match.when("documentMatch", () => "pelo CPF"),
        Match.when("nameMatch", () => "pelo nome"),
        Match.when("roleMatch", () => "pelo papel"),
        Match.when("documentOrder", () => "pela ordem do documento"),
        Match.when("freeSpace", () => "espaço livre"),
        Match.exhaustive,
      );

export const percent = (confidence: number) => `${Math.round(confidence * 100)}%`;

export const autoBadgeText = (auto: AutoMark) =>
  `${percent(auto.confidence)} · ${autoReasonText(auto)}`;

export const hintLabel = (hint: PlacementHint) =>
  `Signatário ${hint.signer + 1} · ${percent(hint.confidence)}`;

type AutoTarget = Pick<
  SignerDocument,
  "context" | "placement" | "summary" | "auto" | "suggestions"
>;

export const applyAutoPlan = <D extends AutoTarget>(document: D, plan: AutoPlan): D => {
  const suggestions = plan.placements.flatMap((entry): ReadonlyArray<PlacementHint> =>
    entry.signer === holderIndex || entry.source === "freeSpace"
      ? []
      : [
          {
            signer: entry.signer,
            page: entry.placement.page,
            rect: entry.placement.rect,
            confidence: entry.confidence,
          },
        ],
  );
  const holder = plan.placements.find((entry) => entry.signer === holderIndex);
  if (holder === undefined)
    return { ...placeDocument(document, document.placement, null), suggestions };
  const settled = settle(document.context, holder.placement, snapOf(holder.source));
  const placement: Placement = { ...settled, existing: holder.field ?? settled.existing };
  return {
    ...placeDocument(document, placement, {
      source: holder.source,
      reason: holder.reason,
      confidence: holder.confidence,
      notes: autoNotes(plan, placement.page),
    }),
    suggestions,
  };
};

export const planDocument = <D extends AutoTarget>(document: D, holder: AutoPlaceSigner): D =>
  applyAutoPlan(
    document,
    autoPlace(document.context, autoSigners(holder), { size: stampSize(), rubrics: false }),
  );

export const initialDocument = <D extends AutoTarget>(document: D, holder: AutoPlaceSigner): D => {
  const planned = planDocument(document, holder);
  return planned.placement === null
    ? placeDocument(planned, footerPlacement(planned.context))
    : planned;
};

export const markerStyle = (document: PlacementSource, placement: Placement) => {
  const page = pageOf(document.context, placement.page);
  if (page === undefined) return null;
  const extent = pageExtent(page);
  const rect = pdfToViewer(page, unitViewport, placement.rect);
  return {
    left: `${(rect.x / extent.width) * 100}%`,
    top: `${(rect.y / extent.height) * 100}%`,
    width: `${(rect.width / extent.width) * 100}%`,
    height: `${(rect.height / extent.height) * 100}%`,
  };
};

const snapText = (snap: SnapTarget, existing: string | null) =>
  Match.value(snap).pipe(
    Match.when("zone", () =>
      existing === null
        ? "Encaixado no campo de assinatura"
        : `Encaixado no campo de assinatura ${existing}`,
    ),
    Match.when("signatureLine", () => "Encaixado na linha de assinatura"),
    Match.when("label", () => "Encaixado junto ao rótulo de assinatura"),
    Match.when("line", () => "Encaixado na linha"),
    Match.exhaustive,
  );

const warningText = (warning: PlacementWarning) =>
  Match.valueTags(warning, {
    outsidePage: () => "Fora da página",
    outsideSafeArea: () => "Fora da margem segura",
    textOverlap: () => "Sobrepõe texto do documento",
    fieldOverlap: ({ name, signed }) =>
      signed ? `Sobrepõe a assinatura de ${name}` : `Sobrepõe o campo ${name}`,
    placementOverlap: ({ name }) => `Sobrepõe a assinatura de ${name}`,
    zoneOverlap: ({ zone }) =>
      Match.value(zone.kind).pipe(
        Match.when("art", () => "Sobre a arte do timbrado"),
        Match.when("rubric", () => "Sobre a área de rubrica"),
        Match.when("signature", () => "Sobre um campo de assinatura"),
        Match.exhaustive,
      ),
  });

const noticeText = (notice: PlacementNotice) =>
  Match.value(notice).pipe(
    Match.when(
      "textUnavailable",
      () => "Texto da página não analisado; alertas de sobreposição indisponíveis",
    ),
    Match.exhaustive,
  );

export const summarizePlacement = (
  context: PlacementContext,
  placement: Placement,
  auto: AutoMark | null = null,
): PlacementSummary => {
  const page = pageOf(context, placement.page);
  const warnings = [...new Set(placementWarnings(context, placement).map(warningText))];
  const notes = auto?.notes ?? [];
  const notice: PlacementNotice | null = context.textPages.includes(placement.page)
    ? null
    : "textUnavailable";
  const snap = placement.snap === null ? null : snapText(placement.snap, placement.existing);
  const parts = [
    ...(auto === null
      ? []
      : [
          `Posicionado automaticamente (${percent(auto.confidence)}, ${autoReasonText(auto)})`,
          ...notes,
        ]),
    ...(snap === null ? [] : [snap]),
    ...warnings,
    ...(notice === null ? [] : [noticeText(notice)]),
    ...(snap === null && warnings.length === 0 && notice === null ? ["Sem sobreposições"] : []),
  ];
  const rect = page === undefined ? null : pdfToViewer(page, unitViewport, placement.rect);
  return {
    tone:
      warnings.length > 0 || notice !== null || notes.length > 0
        ? "warning"
        : snap === null
          ? "info"
          : "success",
    text: `${parts.join(". ")}.`,
    position:
      rect === null
        ? `Página ${placement.page + 1}`
        : `Página ${placement.page + 1}, ${Math.round(rect.x)} pt da esquerda e ${Math.round(rect.y)} pt do topo, ${Math.round(rect.width)} por ${Math.round(rect.height)} pt`,
    notice,
  };
};

export const placeDocument = <
  D extends Pick<SignerDocument, "context" | "placement" | "summary" | "auto">,
>(
  document: D,
  placement: Placement | null,
  auto: AutoMark | null = null,
): D => ({
  ...document,
  placement,
  auto: placement === null ? null : auto,
  summary: placement === null ? null : summarizePlacement(document.context, placement, auto),
});

export const withPageText = <
  D extends Pick<SignerDocument, "context" | "placement" | "summary" | "scanned" | "auto">,
>(
  document: D,
  context: PlacementContext,
  requested: ReadonlyArray<number>,
): D =>
  placeDocument(
    {
      ...document,
      context: mergePlacementContext(document.context, context),
      scanned: [...new Set([...document.scanned, ...requested])],
    },
    document.placement,
    document.auto,
  );

export const needsPageText = (document: Pick<SignerDocument, "scanned">, page: number) =>
  !document.scanned.includes(page);

export const uniqueFieldName = (names: ReadonlyArray<string>) => {
  const taken = new Set(names);
  if (!taken.has(signatureFieldName)) return signatureFieldName;
  const suffix =
    Array.from({ length: taken.size + 1 }, (_, index) => index + 2).find(
      (index) => !taken.has(`${signatureFieldName}-${index}`),
    ) ?? taken.size + 2;
  return `${signatureFieldName}-${suffix}`;
};

export const fieldSpec = (placement: Placement, name: string): PdfPrepareOptions["field"] =>
  placement.existing === null
    ? { kind: "create", name, page: placement.page, rect: placement.rect }
    : { kind: "existing", name: placement.existing };

export const isPdf = (file: File) =>
  file.type === "application/pdf" || file.name.toLowerCase().endsWith(".pdf");
