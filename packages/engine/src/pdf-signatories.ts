import type { Style } from "./compose.js";
import type { H } from "./pdf-ui.js";
import {
  rubricFieldName,
  SIGNATURE_FIELD_COMPACT,
  SIGNATURE_FIELD_SIZE,
  signatureFieldName,
} from "./signatories.js";
import type { Signatory } from "./signatories.js";
import { maskDocument, RUBRIC_SIZE } from "./stamp.js";
import type { StampData, StampSize } from "./stamp.js";
import { RubricMark, stampView } from "./pdf-stamps.js";
import type { StampSource } from "./pdf-stamps.js";

export type SignaturePreview = {
  readonly stamp: StampSource;
  readonly rubric?: StampSource | undefined;
  readonly signedAt: Date;
  readonly issuer?: string | undefined;
};

const previewData = (signatory: Signatory, preview: SignaturePreview): StampData => ({
  name: signatory.name,
  signedAt: preview.signedAt,
  ...(preview.issuer === undefined ? {} : { issuer: preview.issuer }),
  ...(signatory.document === undefined ? {} : { document: signatory.document }),
  ...(signatory.role === undefined ? {} : { role: signatory.role }),
  ...(signatory.organization === undefined ? {} : { organization: signatory.organization }),
});

export type SignaturePanelProps = {
  readonly preview?: SignaturePreview | undefined;
  readonly signatories: ReadonlyArray<Signatory>;
  readonly place?: string | undefined;
  readonly fieldSize?: StampSize | undefined;
  readonly style?: Style | undefined;
};

export const signatureColumns = (count: number) =>
  count <= 1 ? 1 : count === 2 || count === 4 ? 2 : 3;

export const RUBRIC_GAP = 6;
const PANEL_GAP = 22;
const PANEL_TOP = 26;
const CELL_TEXT = 52;

export const signatureFieldSize = (count: number): StampSize =>
  signatureColumns(count) > 2 ? SIGNATURE_FIELD_COMPACT : SIGNATURE_FIELD_SIZE;

export const signaturePanelHeight = (count: number, size = signatureFieldSize(count)) => {
  const rows = Math.ceil(count / signatureColumns(count));
  return PANEL_TOP + PANEL_GAP + rows * (size.height + CELL_TEXT) + (rows - 1) * PANEL_GAP;
};

const caption = {
  fontSize: 8,
  color: "muted",
  lineHeight: 1.35,
  textAlign: "center",
} satisfies Style;

export const SignatureCell = <M>(
  h: H<M>,
  signatory: Signatory,
  size: StampSize,
  preview?: SignaturePreview,
) => {
  const document = signatory.document === undefined ? undefined : maskDocument(signatory.document);
  const digits = signatory.document?.replace(/\D/g, "").length;
  return h.view.style({ width: size.width, shrink: 0, keepTogether: true }).children(
    preview === undefined
      ? h.signature.name(signatureFieldName(signatory.id)).style(size)
      : h.view
          .style(size)
          .children(stampView(preview.stamp)(h, { data: previewData(signatory, preview), size })),
    h.shape.style({ background: "ink", height: 0.6, margin: [3, 0, 5, 0] }),
    h.text
      .style({
        fontSize: 9,
        fontWeight: 600,
        color: "ink",
        lineHeight: 1.25,
        textAlign: "center",
      })
      .children(signatory.name),
    signatory.role === undefined ? undefined : h.text.style(caption).children(signatory.role),
    signatory.organization === undefined
      ? undefined
      : h.text.style(caption).children(signatory.organization),
    document === undefined
      ? undefined
      : h.text
          .style({ ...caption, fontVariantNumeric: ["tabular-nums"] })
          .children(`${digits === 14 ? "CNPJ" : "CPF"} ${document}`),
  );
};

export const SignaturePanel = <M>(h: H<M>, props: SignaturePanelProps) => {
  const size = props.fieldSize ?? signatureFieldSize(props.signatories.length);
  const columns = signatureColumns(props.signatories.length);
  const rows = Array.from({ length: Math.ceil(props.signatories.length / columns) }, (_, index) =>
    props.signatories.slice(index * columns, index * columns + columns),
  );
  return h.view
    .style({ keepTogether: true, gap: PANEL_GAP, margin: [PANEL_TOP, 0, 0, 0], ...props.style })
    .children(
      props.place === undefined
        ? undefined
        : h.text.style({ fontSize: 10, color: "ink", textAlign: "right" }).children(props.place),
      ...rows.map((row) =>
        h.row
          .style({
            justify: row.length === 1 ? "center" : "space-around",
            align: "start",
            keepTogether: true,
          })
          .children(...row.map((signatory) => SignatureCell(h, signatory, size, props.preview))),
      ),
    );
};

export const RubricStrip = <M>(
  h: H<M>,
  signatories: ReadonlyArray<Signatory>,
  style: Style = {},
  preview?: SignaturePreview,
) =>
  h.row.style({ justify: "end", gap: RUBRIC_GAP, ...style }).children(
    ...signatories.map((signatory) =>
      preview === undefined
        ? h.rubric.name(rubricFieldName(signatory.id)).style({ ...RUBRIC_SIZE, shrink: 0 })
        : h.view.style({ ...RUBRIC_SIZE, shrink: 0 }).children(
            stampView(preview.rubric ?? RubricMark())(h, {
              data: previewData(signatory, preview),
              size: RUBRIC_SIZE,
            }),
          ),
    ),
  );
