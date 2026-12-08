import type { View } from "@effect/ui";
import { Effect, Match, Schema } from "effect";
import type { Style } from "./compose.js";
import { ComposeError, detectPhotoFormat } from "./composition/config.js";
import { initials } from "./letterheads.js";
import { component, composeView } from "./pdf-ui.js";
import type { H } from "./pdf-ui.js";
import type { PdfPrepareOptions, PdfSignatureFields } from "./rpc-signing.js";
import { rubricFieldName, signatureFieldName } from "./signatories.js";
import type { SignatoryId } from "./signatories.js";
import {
  handwritingPath,
  splitName,
  stampColors,
  stampLines,
  stampPresets,
  stampText,
} from "./stamp.js";
import type { StampConfig, StampData, StampLine, StampPreset, StampSize } from "./stamp.js";

export type StampProps = {
  readonly data: StampData;
  readonly size: StampSize;
};

export type StampView = <M>(h: H<M>, props: StampProps) => View.Input<M, never>;

export type StampDetail = <M>(h: H<M>, size: StampSize) => View.Input<M, never>;

const LEADING = 1.24;
const VERIFY = "https://validar.iti.gov.br";

const DROP: ReadonlyArray<StampLine["field"]> = [
  "icpBrasil",
  "issuer",
  "location",
  "reason",
  "verification",
  "role",
  "document",
];
const LEGIBLE = 0.86;

const legible = (
  entries: ReadonlyArray<StampLine>,
  height: number,
  gap: number,
): ReadonlyArray<StampLine> => {
  const needed = (lines: ReadonlyArray<StampLine>) =>
    lines.reduce((sum, line) => sum + line.size * LEADING, 0) + gap * Math.max(0, lines.length - 1);
  return DROP.reduce(
    (kept, field) =>
      needed(kept) * LEGIBLE <= height ? kept : kept.filter((line) => line.field !== field),
    entries,
  );
};

const Lines = <M>(
  h: H<M>,
  config: StampConfig,
  entries: ReadonlyArray<StampLine>,
  width: number,
  height: number,
  textAlign: "left" | "center",
) => {
  const family = config.fontFamily ?? "Plex Sans";
  const gap = config.layout === "compact" ? 0.4 : 1.3;
  const [first, ...rest] = legible(entries, height, gap);
  const wraps =
    first !== undefined &&
    config.fields[0] === "name" &&
    first.text.length * first.size * 0.5 > width * 1.25 &&
    first.text.includes(" ");
  const shown: ReadonlyArray<StampLine> =
    first === undefined
      ? []
      : wraps
        ? [...splitName(first.text).map((text) => ({ ...first, text })), ...rest]
        : [first, ...rest];
  const needed =
    shown.reduce((sum, line) => sum + line.size * LEADING, 0) + gap * Math.max(0, shown.length - 1);
  const scale = Math.max(0.2, Math.min(1.3, height / Math.max(needed, 1)));
  return h.view.style({ gap: gap * scale, width, height, justify: "center" }).children(
    ...shown.map((line) => {
      const text = h.text
        .style({
          family,
          color: line.color,
          fontSize: line.size * scale,
          fontWeight: line.weight ?? 400,
          lineHeight: LEADING,
          fitSingleLine: true,
          fitMinScale: 0.3,
          textAlign,
          width,
          ...(line.href === undefined ? {} : { textDecoration: "underline" }),
        })
        .children(line.text);
      return line.href === undefined
        ? text
        : h.link.href(line.href).style({ width }).children(text);
    }),
  );
};

export const Handwriting = <M>(
  h: H<M>,
  config: Pick<StampConfig, "handwriting" | "colors">,
  data: StampData,
  size: StampSize,
): View.Input<M, never> | undefined => {
  const { ink } = stampColors(config.colors);
  const { width, height } = size;
  const source = config.handwriting;
  if (source === undefined) return undefined;
  return Match.value(source).pipe(
    Match.when({ kind: "drawn" }, ({ strokes }): View.Input<M, never> =>
      h.shape
        .path(handwritingPath(strokes, width, height))
        .style({ width, height, background: ink }),
    ),
    Match.when({ kind: "image" }, ({ bytes }): View.Input<M, never> => {
      const format = detectPhotoFormat(bytes);
      return format === undefined || format === "png"
        ? h.image.src(bytes).fit("contain").style({ width, height })
        : h.photo.source({ bytes, format }).fit("contain").style({ width, height });
    }),
    Match.when({ kind: "typed" }, ({ font, text }): View.Input<M, never> =>
      h.view.style({ width, height, justify: "center" }).children(
        h.text
          .style({
            family: font,
            color: ink,
            fontSize: height * 0.62,
            lineHeight: 1.1,
            fitSingleLine: true,
            fitMinScale: 0.1,
            textAlign: "center",
            width,
          })
          .children(stampText(text ?? data.name)),
      ),
    ),
    Match.exhaustive,
  );
};

export const Seal = <M>(
  h: H<M>,
  config: Pick<StampConfig, "colors" | "fontFamily">,
  data: StampData,
  size: number,
) => {
  const { accent } = stampColors(config.colors);
  return h.view
    .style({
      width: size,
      height: size,
      borderRadius: size / 2,
      borderColor: accent,
      borderWidth: Math.max(0.7, size * 0.03),
      justify: "center",
      align: "center",
      shrink: 0,
    })
    .children(
      h.view
        .style({
          width: size * 0.84,
          height: size * 0.84,
          borderRadius: size * 0.42,
          borderColor: accent,
          borderWidth: Math.max(0.4, size * 0.012),
          justify: "center",
          align: "center",
        })
        .children(
          h.text
            .style({
              family: config.fontFamily ?? "Plex Sans",
              color: accent,
              fontSize: size * 0.34,
              fontWeight: 700,
              lineHeight: 1,
              letterSpacing: size * 0.02,
              textAlign: "center",
              fitSingleLine: true,
              fitMinScale: 0.3,
              width: size * 0.7,
            })
            .children(initials(data.name)),
        ),
    );
};

const framed = (config: StampConfig, size: StampSize, pad: number): Style => {
  const colors = stampColors(config.colors);
  const frame = config.frame ?? "line";
  return {
    ...size,
    padding: pad,
    ...(frame === "none"
      ? {}
      : {
          borderColor: colors.line,
          borderWidth: Math.max(0.4, Math.min(0.8, size.height * 0.012)),
          borderRadius: Math.min(5, size.height * 0.08),
        }),
    ...(frame === "card" ? { background: colors.paper } : {}),
  };
};

export const RubricMark =
  (config: StampConfig = stampPresets.classic): StampView =>
  (h, { data, size }) => {
    const { ink, accent } = stampColors(config.colors);
    const { width, height } = size;
    const pad = Math.min(2, height * 0.08);
    const inner = { width: width - pad * 2, height: height - pad * 2 };
    const written = Handwriting(h, config, data, inner);
    return h.view.style({ width, height, padding: pad }).children(
      written ??
        h.view.style({ ...inner, justify: "center" }).children(
          h.text
            .style({
              family: config.fontFamily ?? "Plex Sans",
              color: ink,
              fontSize: inner.height * 0.62,
              fontWeight: 700,
              lineHeight: 1,
              letterSpacing: inner.height * 0.04,
              textAlign: "center",
              fitSingleLine: true,
              fitMinScale: 0.2,
              width: inner.width,
            })
            .children(initials(data.name)),
          h.shape.style({
            width: inner.width * 0.5,
            height: Math.max(0.5, inner.height * 0.04),
            background: accent,
            margin: [inner.height * 0.08, 0, 0, inner.width * 0.25],
          }),
        ),
    );
  };

export const Stamp =
  (config: StampConfig, detail?: StampDetail): StampView =>
  (h, props) => {
    if (config.layout === "rubric") return RubricMark(config)(h, props);
    const { data, size } = props;
    const { accent } = stampColors(config.colors);
    const { width, height } = size;
    const pad = Math.max(2, Math.min(8, height * 0.085));
    const [innerWidth, innerHeight] = [width - pad * 2, height - pad * 2];
    const entries = stampLines(config, data);
    const mark = config.mark ?? "bar";
    const side = Math.min(innerHeight, 44);
    const code =
      config.qr === true && config.fields.includes("verification") && innerHeight >= 30
        ? h.code
            .symbology("qr")
            .data(config.verificationUrl ?? VERIFY)
            .style({ width: side, height: side, shrink: 0 })
        : undefined;
    const codeWidth = code === undefined ? 0 : side + pad;
    if (config.layout === "vertical") {
      const signHeight =
        config.handwriting === undefined ? 0 : Math.min(innerHeight * 0.44, innerWidth * 0.34);
      const written = Handwriting(h, config, data, { width: innerWidth, height: signHeight });
      const textHeight = innerHeight - signHeight - (written === undefined ? 0 : 1.6 + pad * 0.6);
      return h.view.style(framed(config, size, pad)).children(
        written,
        written === undefined
          ? undefined
          : h.shape.style({
              width: innerWidth * 0.72,
              height: 0.6,
              background: accent,
              margin: [1, 0, pad * 0.6, innerWidth * 0.14],
            }),
        Lines(h, config, entries, innerWidth, textHeight, "center"),
      );
    }
    const gap = pad * 0.9;
    const signWidth =
      config.handwriting === undefined ? 0 : Math.min(innerWidth * 0.36, innerHeight * 2.4);
    const written = Handwriting(h, config, data, { width: signWidth, height: innerHeight });
    const sealSize = mark === "seal" && written === undefined ? Math.min(innerHeight, 46) : 0;
    const barWidth = Math.max(1.4, height * 0.03);
    const tile = Math.min(innerHeight * 0.5, innerWidth * 0.16);
    const art =
      detail === undefined || written !== undefined
        ? undefined
        : h.view
            .style({ width: tile, height: innerHeight, shrink: 0 })
            .children(detail(h, { width: tile, height: innerHeight }));
    const lead =
      written ??
      art ??
      (sealSize > 0
        ? Seal(h, config, data, sealSize)
        : mark === "bar"
          ? h.shape.style({
              width: barWidth,
              height: innerHeight,
              background: accent,
              borderRadius: 1,
              shrink: 0,
            })
          : undefined);
    const leadWidth =
      written !== undefined
        ? signWidth
        : art !== undefined
          ? tile
          : sealSize > 0
            ? sealSize
            : mark === "bar"
              ? barWidth
              : 0;
    const textWidth = innerWidth - codeWidth - (lead === undefined ? 0 : leadWidth + gap);
    return h.row
      .style({ ...framed(config, size, pad), gap, align: "center" })
      .children(lead, Lines(h, config, entries, textWidth, innerHeight, "left"), code);
  };

export const stampViews = {
  classic: Stamp(stampPresets.classic),
  manuscript: Stamp(stampPresets.manuscript),
  seal: Stamp(stampPresets.seal),
  compact: Stamp(stampPresets.compact),
} satisfies Record<StampPreset, StampView>;

export const StampFit = Schema.Literals(["strict", "shrink"]);
export type StampFit = typeof StampFit.Type;

const SHRINK = [1, 1.25, 1.6, 2, 2.6, 3.4];

const pages = (bytes: Uint8Array) => {
  const text = new TextDecoder("latin1").decode(bytes);
  return text.match(/\/Type \/Page\b(?!s)/g)?.length ?? 0;
};

const sheet = (view: StampView, props: StampProps) =>
  component({
    name: "SignatureStamp",
    props: Schema.Struct({}),
    model: Schema.Struct({}),
    message: Schema.Never,
  }).make({
    init: () => ({}),
    update: ($) => $.model,
    view: (h) =>
      h.document(
        h.page.size([props.size.width, props.size.height]).margins(0).children(view(h, props)),
      ),
  });

export const composeStamp = Effect.fn("composeStamp")(function* (
  view: StampView,
  props: StampProps,
  fit: StampFit = "strict",
) {
  const { width, height } = props.size;
  if (!(width >= 8 && height >= 6 && width <= 1200 && height <= 1200)) {
    return yield* new ComposeError({
      code: "invalidDocument",
      reason: "A stamp needs a size between 8x6 and 1200x1200 points",
    });
  }
  for (const scale of fit === "shrink" ? SHRINK : [1]) {
    const size = { width: width * scale, height: height * scale };
    const bytes = yield* composeView(sheet(view, { ...props, size }), {});
    if (pages(bytes) === 1) return bytes;
  }
  return yield* new ComposeError({
    code: "invalidDocument",
    reason: "The stamp does not fit its rectangle",
  });
});

export type SignatoryStampProps = {
  readonly report: PdfSignatureFields;
  readonly id: SignatoryId;
  readonly data: StampData;
  readonly stamp?: StampView | undefined;
  readonly rubric?: StampView | undefined;
  readonly fit?: StampFit | undefined;
};

const extent = (rect: ReadonlyArray<number> | undefined): StampSize | undefined => {
  const [left, bottom, right, top] = rect ?? [];
  return left === undefined || bottom === undefined || right === undefined || top === undefined
    ? undefined
    : { width: right - left, height: top - bottom };
};

export const signatoryAppearance = Effect.fn("signatoryAppearance")(function* (
  input: SignatoryStampProps,
) {
  const { report, id, data, fit } = input;
  const name = signatureFieldName(id);
  const field = report.fields.find((candidate) => candidate.name === name);
  const size = extent(field?.widgets[0]?.rect);
  if (size === undefined) {
    return yield* new ComposeError({
      code: "invalidDocument",
      reason: `The document declares no visible signature field for ${id}`,
    });
  }
  const zone = report.rubrics.find(
    (candidate) => candidate.name === rubricFieldName(id) && !candidate.stamped,
  );
  const slot = extent(zone?.widgets[0]?.rect);
  const stamp = yield* composeStamp(input.stamp ?? stampViews.classic, { data, size }, fit);
  const rubric =
    zone === undefined || slot === undefined
      ? undefined
      : {
          name: zone.name,
          caption: initials(data.name),
          pdf: yield* composeStamp(input.rubric ?? RubricMark(), { data, size: slot }, fit),
        };
  return {
    field: { kind: "existing", name },
    appearance: { kind: "stamp", pdf: stamp },
    ...(rubric === undefined ? {} : { rubric }),
  } satisfies Pick<PdfPrepareOptions, "field" | "appearance" | "rubric">;
});
