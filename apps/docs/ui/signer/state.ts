import { UiSchema } from "@effect/ui";
import {
  A1SessionBinding,
  PdfViewport,
  PreparationId,
  RevisionRef,
} from "@signature-kit/engine/rpc";
import type { PdfPrepareOptions } from "@signature-kit/engine/rpc";
import { Schema } from "effect";

export const SignerPreset = Schema.Literals(["rapida", "lote", "rubrica"]);
export type SignerPreset = typeof SignerPreset.Type;

export const SignerMode = Schema.Literals(["rapida", "completa"]);
export type SignerMode = typeof SignerMode.Type;

export const DropTarget = Schema.Literals(["certificate", "documents", "logo"]);
export type DropTarget = typeof DropTarget.Type;

const Box = Schema.Tuple([Schema.Finite, Schema.Finite, Schema.Finite, Schema.Finite]);
export type Box = typeof Box.Type;

export const PageView = Schema.Struct({ image: Schema.String, viewport: PdfViewport });
export type PageView = typeof PageView.Type;

export const Placement = Schema.Struct({
  existing: Schema.NullOr(Schema.String),
  page: Schema.Int,
  rect: Box,
});
export type Placement = typeof Placement.Type;

export const Preview = Schema.Struct({
  id: Schema.String,
  preparationId: PreparationId,
  page: Schema.Int,
  image: Schema.String,
});
export type Preview = typeof Preview.Type;

export const SignerDocument = Schema.Struct({
  id: Schema.String,
  name: Schema.String,
  revision: RevisionRef,
  boxes: Schema.Array(Box),
  pages: Schema.Array(PageView),
  placement: Schema.NullOr(Placement),
  preview: Schema.NullOr(Preview),
});
export type SignerDocument = typeof SignerDocument.Type;

export const ResultState = Schema.Literals([
  "pending",
  "ready",
  "queued",
  "signing",
  "signed",
  "failed",
  "cancelled",
]);
export type ResultState = typeof ResultState.Type;

export const SignerResult = Schema.Struct({
  id: Schema.String,
  name: Schema.String,
  state: ResultState,
  url: Schema.NullOr(Schema.String),
  error: Schema.NullOr(Schema.String),
});
export type SignerResult = typeof SignerResult.Type;

export const Phase = Schema.Literals(["editing", "signing", "cancelling", "finished"]);

export const StatusTone = Schema.Literals(["info", "success", "error"]);
export const Status = Schema.Struct({ tone: StatusTone, text: Schema.String });
export type Status = typeof Status.Type;

export const SignerModel = Schema.Struct({
  mode: SignerMode,
  certificateName: Schema.NullOr(Schema.String),
  certificateLoading: Schema.Boolean,
  session: Schema.NullOr(A1SessionBinding),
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
  signedGroup: Schema.NullOr(Schema.String),
  batchId: Schema.NullOr(Schema.String),
  batchRound: Schema.Int,
  dragTarget: Schema.NullOr(DropTarget),
  status: Schema.NullOr(Status),
});
export type SignerModel = typeof SignerModel.Type;

const Files = Schema.Array(Schema.instanceOf(File));

export const BatchItemUpdate = Schema.Struct({
  id: Schema.String,
  state: ResultState,
  error: Schema.NullOr(Schema.String),
});
export type BatchItemUpdate = typeof BatchItemUpdate.Type;

export const BatchOutcome = Schema.Struct({
  id: Schema.String,
  url: Schema.NullOr(Schema.String),
  error: Schema.NullOr(Schema.String),
});

export const SignerMessage = UiSchema.TaggedEnum({
  SelectedMode: { mode: SignerMode },
  ChoseCertificate: { files: Files },
  SubmittedCertificate: { password: Schema.Redacted(Schema.String) },
  ToggledPassword: {},
  LoadedCertificate: { session: A1SessionBinding, signerName: Schema.String },
  FailedCertificate: { reason: Schema.String },
  ChoseDocuments: { files: Files },
  LoadedDocuments: { group: Schema.String, documents: Schema.Array(SignerDocument) },
  FailedDocuments: { group: Schema.String, reason: Schema.String },
  SelectedDocument: { value: Schema.String },
  RemovedDocument: {},
  ShowedPreviousPage: {},
  ShowedNextPage: {},
  PlacedSignature: { x: Schema.Finite, y: Schema.Finite },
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
  ChangedResult: { update: BatchItemUpdate, url: Schema.NullOr(Schema.String) },
  FinishedSigning: {},
  RequestedCancel: {},
  PreparedBatch: { batchId: Schema.String, items: Schema.Array(BatchItemUpdate) },
  FailedBatch: { reason: Schema.String },
  FinishedBatch: { outcomes: Schema.Array(BatchOutcome), failed: Schema.Boolean },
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

const signatureSize = { width: 240, height: 80 };

const boxSize = (box: Box) => ({ width: box[2] - box[0], height: box[3] - box[1] });

const clampRect = (box: Box, centerX: number, centerY: number): Box => {
  const { width: pageWidth, height: pageHeight } = boxSize(box);
  const width = Math.min(signatureSize.width, pageWidth);
  const height = Math.min(signatureSize.height, pageHeight);
  const x0 = Math.max(box[0], Math.min(box[2] - width, centerX - width / 2));
  const y0 = Math.max(box[1], Math.min(box[3] - height, centerY - height / 2));
  return [x0, y0, x0 + width, y0 + height];
};

export const defaultPlacement = (boxes: ReadonlyArray<Box>): Placement | null => {
  const page = boxes.length - 1;
  const box = boxes[page];
  if (box === undefined) return null;
  const { width: pageWidth, height: pageHeight } = boxSize(box);
  const height = Math.min(signatureSize.height, pageHeight);
  const centerY = box[1] + Math.min(72, Math.max(0, pageHeight - height)) + height / 2;
  return { existing: null, page, rect: clampRect(box, box[0] + pageWidth / 2, centerY) };
};

const toPdfPoint = (viewport: PdfViewport, x: number, y: number) => {
  const [a, b, c, d, e, f] = viewport.transform;
  const determinant = a * d - b * c;
  const u = x * viewport.width - e;
  const v = y * viewport.height - f;
  return { x: (d * u - c * v) / determinant, y: (a * v - b * u) / determinant };
};

const toViewFraction = (viewport: PdfViewport, x: number, y: number) => {
  const [a, b, c, d, e, f] = viewport.transform;
  return {
    x: (a * x + c * y + e) / viewport.width,
    y: (b * x + d * y + f) / viewport.height,
  };
};

export const placeAt = (
  document: SignerDocument,
  page: number,
  x: number,
  y: number,
): Placement | null => {
  const box = document.boxes[page];
  const view = document.pages[page];
  if (box === undefined || view === undefined) return null;
  const point = toPdfPoint(view.viewport, x, y);
  return { existing: null, page, rect: clampRect(box, point.x, point.y) };
};

export const placementFraction = (document: SignerDocument, page: number) => {
  const view = document.pages[page];
  const placement = document.placement;
  if (view === undefined || placement === null || placement.page !== page)
    return { x: 0.5, y: 0.5 };
  const [x0, y0, x1, y1] = placement.rect;
  return toViewFraction(view.viewport, (x0 + x1) / 2, (y0 + y1) / 2);
};

export const markerStyle = (box: Box, rect: Box) => {
  const { width, height } = boxSize(box);
  return {
    left: `${((rect[0] - box[0]) / width) * 100}%`,
    top: `${((box[3] - rect[3]) / height) * 100}%`,
    width: `${((rect[2] - rect[0]) / width) * 100}%`,
    height: `${((rect[3] - rect[1]) / height) * 100}%`,
  };
};

export const fieldSpec = (placement: Placement): PdfPrepareOptions["field"] =>
  placement.existing === null
    ? { kind: "create", name: signatureFieldName, page: placement.page, rect: placement.rect }
    : { kind: "existing", name: placement.existing };

export const isPdf = (file: File) =>
  file.type === "application/pdf" || file.name.toLowerCase().endsWith(".pdf");
