import type { View } from "effect/ui";
import { Effect, Layer, Match, Schema } from "effect";
import { ComposeRuntime, RegistrationMarks } from "./compose.js";
import { at, Disc, Medallion, WHITE } from "./pdf-letterhead-parts.js";
import { FontLibrary } from "./fonts.js";
import type { ComposeFont, DitherArt, Style } from "./compose.js";
import { ComposeError, detectPhotoFormat } from "./composition/config.js";
import { contrastRatio, initials, mixColor } from "./letterheads.js";
import { component, composeView } from "./pdf-ui.js";
import type { H } from "./pdf-ui.js";
import type { Context } from "effect";
import { PdfSignatures, StampResolver, stampResolverUnavailableLayer } from "./pdf-signatures.js";
import { LocalError } from "./rpc-signing.js";
import type {
  PdfPrepareOptions,
  PdfSignatureFields,
  RevisionRef,
  WorkerPrepareOptions,
} from "./rpc-signing.js";
import { preferredSignatureField } from "./signature-placement.js";
import { rubricFieldName, SIGNATURE_FIELD_SIZE, signatureFieldName } from "./signatories.js";
import type { Signatory, SignatoryId } from "./signatories.js";
import {
  DEFAULT_STAMP_TIME_ZONE,
  maskDocument,
  previewFacts,
  stampText,
  stampType,
} from "./stamp-facts.js";
import type { DeclaredSignatory, StampFacts, StampLevel, StampTimeZone } from "./stamp-facts.js";
import { PdfCore, PdfTools } from "./wasm/pdf-signing-core.js";
import { freeStampFields } from "./contracts/stamp.js";
import {
  handwritingPath,
  RUBRIC_SIZE,
  splitName,
  stampConfig,
  stampSize,
  stampColors,
  stampLines,
  stampPresets,
} from "./stamp.js";
import type {
  StampArt,
  StampArtStyle,
  StampConfig,
  StampData,
  StampFade,
  StampFields,
  StampLine,
  StampPreset,
  StampSize,
} from "./stamp.js";
import * as Traced from "./tracing.js";

export type StampProps = {
  readonly data: StampData;
  readonly size: StampSize;
};

export type StampView = <M>(h: H<M>, props: StampProps) => View.Input<M, never>;

export type StampDesign = {
  readonly art: StampView;
  readonly content: StampView;
  readonly text: (size: StampSize) => readonly [number, number, number, number];
  readonly coverage: number;
  readonly view: StampView;
};

export type StampSource = StampView | StampDesign;

export const stampView = (source: StampSource): StampView =>
  typeof source === "function" ? source : source.view;

export type StampDetail = <M>(h: H<M>, size: StampSize) => View.Input<M, never>;

const LEADING = stampType.leading;
const VERIFY = "https://validar.iti.gov.br";

const DROP: ReadonlyArray<StampLine["field"]> = [
  "icpBrasil",
  "issuer",
  "location",
  "reason",
  "verification",
  "role",
  "organization",
  "document",
];
const LEGIBLE = 1.07;
export const MIN_STAMP_FONT_SIZE = 4;

const textHeight = (lines: ReadonlyArray<StampLine>, gap: number) =>
  lines.reduce((sum, line) => sum + line.size * LEADING, 0) + gap * Math.max(0, lines.length - 1);

const lineAdvance = (line: StampLine) =>
  line.field !== "name" && line.field !== "role"
    ? 0.56
    : line.text === line.text.toUpperCase()
      ? 0.76
      : 0.6;

const lineInset = (pill: boolean, line: StampLine) => (pill && line.field === "time" ? 4 : 0);

const lineFont = (line: StampLine, scale: number, width: number, inset: number) =>
  Math.max(
    MIN_STAMP_FONT_SIZE,
    Math.min(
      line.size * scale,
      (width - 2 * inset) / (Math.max(line.text.length, 1) * lineAdvance(line)),
    ),
  );

const lineRows = (line: StampLine, fontSize: number, width: number, inset: number) =>
  Math.max(
    1,
    Math.ceil(
      (line.text.length * lineAdvance(line) * fontSize) / Math.max(width - 2 * inset, 1) - 1e-6,
    ),
  );

const Lines = <M>(
  h: H<M>,
  config: StampConfig,
  entries: ReadonlyArray<StampLine>,
  width: number,
  height: number,
  textAlign: "left" | "center",
) => {
  const family = config.fontFamily ?? (config.art === undefined ? "Geist" : "Plex Sans");
  const gap = config.layout === "compact" || height < 36 ? 0.6 : 1.3;
  const colors = stampColors(config.colors);
  const tint = mixColor(colors.paper, colors.accent, 0.08);
  const pill =
    config.art === undefined &&
    config.fields.includes("time") &&
    width >= 140 &&
    (config.layout !== "compact" || height >= 50) &&
    contrastRatio(colors.ink, tint) >= 4.5;
  const [first, ...rest] = entries;
  const wraps =
    first !== undefined &&
    config.fields[0] === "name" &&
    first.text.length * first.size * 0.5 > width * 1.25 &&
    first.text.includes(" ");
  const available = height - (pill ? 2 : 0);
  const measure = (lines: ReadonlyArray<StampLine>, scale: number) =>
    lines.reduce((sum, line) => {
      const inset = lineInset(pill, line);
      const fontSize = lineFont(line, scale, width, inset);
      return sum + lineRows(line, fontSize, width, inset) * fontSize * LEADING;
    }, 0) +
    gap * scale * Math.max(0, lines.length - 1);
  const shown = DROP.reduce<ReadonlyArray<StampLine>>(
    (kept, field) =>
      (textHeight(kept, gap) * LEGIBLE <= height && measure(kept, 1) <= available) ||
      (field === "document" && config.layout === "vertical")
        ? kept
        : kept.filter((line) => line.field !== field),
    wraps ? [...splitName(first.text).map((text) => ({ ...first, text })), ...rest] : entries,
  );
  const fitted = Math.max(0.2, Math.min(1.3, available / Math.max(textHeight(shown, gap), 1)));
  const scale = Array.from({ length: 24 }, (_, step) => fitted * 0.92 ** step).find(
    (candidate) => measure(shown, candidate) <= available,
  );
  const used = scale ?? fitted * 0.92 ** 23;
  return h.view
    .style({
      gap: gap * used,
      width,
      height: scale === undefined ? Math.max(height, measure(shown, used)) : height,
      justify: "center",
      ...(config.art === undefined ? {} : { background: colors.paper }),
    })
    .children(
      ...shown.map((line) => {
        const mono = line.field !== "name" && line.field !== "role";
        const inset = lineInset(pill, line);
        const fontSize = lineFont(line, used, width, inset);
        const text = h.text
          .style({
            family: mono ? "Plex Mono" : line.field === "role" ? "Plex Sans" : family,
            color: line.color,
            fontSize,
            fontWeight: line.weight ?? 400,
            lineHeight: (LEADING * fontSize) / Math.max(11, fontSize),
            letterSpacing: mono ? -0.045 * fontSize : 0,
            textAlign,
            width: width - 2 * inset,
            ...(line.href === undefined ? {} : { textDecoration: "underline" }),
          })
          .children(line.text);
        if (inset > 0)
          return h.view
            .style({
              width,
              background: tint,
              borderRadius: fontSize,
              padding: [1, inset, 1, inset],
            })
            .children(text);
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
    Match.when({ kind: "typed" }, ({ font }): View.Input<M, never> => {
      const name = stampText(data.name);
      const fontSize = Math.min(height * 0.62, width / (Math.max(name.length, 1) * 0.45));
      return h.view.style({ width, height, justify: "center" }).children(
        h.text
          .style({
            family: font,
            color: ink,
            fontSize,
            lineHeight: fontSize / Math.max(fontSize, 11),
            textAlign: "center",
            width,
          })
          .children(name),
      );
    }),
    Match.exhaustive,
  );
};

export const Seal = <M>(
  h: H<M>,
  config: Pick<StampConfig, "colors" | "fontFamily">,
  data: StampData,
  size: number,
) => Medallion(h, size, stampColors(config.colors).accent, data.name, config.fontFamily);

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
    if (config.mark === "seal" && config.handwriting === undefined)
      return h.view
        .style({ ...size, align: "center", justify: "center" })
        .children(Seal(h, config, data, Math.min(width, height)));
    const letters = initials(data.name);
    const written = Handwriting(h, config, { ...data, name: letters }, inner);
    const marks = config.art === undefined && config.mark === "bar" && inner.width >= 36;
    return h.view.style({ width, height, padding: pad }).children(
      written ??
        h.view.style({ ...inner, justify: "center" }).children(
          h.text
            .style({
              family: config.fontFamily ?? "Plex Sans",
              color: ink,
              fontSize: Math.min(inner.height * 0.62, inner.width * 0.44),
              fontWeight: 700,
              lineHeight: 1,
              letterSpacing: inner.height * 0.04,
              textAlign: "center",
              width: inner.width,
            })
            .children(letters),
          marks
            ? h.drawing.style({ width: inner.width, height: 4 }).shapes([
                RegistrationMarks({
                  points: [
                    [3, 2],
                    [inner.width - 3, 2],
                  ],
                  size: 4,
                  color: accent,
                }),
              ])
            : h.shape.style({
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
    const qr = config.qr === true && config.fields.includes("verification") && innerHeight >= 30;
    const qrCode = (side: number) =>
      h.code
        .symbology("qr")
        .data(config.verificationUrl ?? VERIFY)
        .style({ width: side, height: side, shrink: 0 });
    if (config.layout === "vertical") {
      const signHeight =
        config.handwriting === undefined ? 0 : Math.min(innerHeight * 0.36, innerWidth * 0.25);
      const written = Handwriting(h, config, data, { width: innerWidth, height: signHeight });
      const qrSide = qr ? Math.min(innerHeight * 0.3, innerWidth * 0.4, 44) : 0;
      const textHeight =
        innerHeight -
        signHeight -
        (written === undefined ? 0 : 1.6 + pad * 0.6) -
        (qrSide > 0 ? qrSide + pad * 0.6 : 0);
      return h.view.style(framed(config, size, pad)).children(
        written,
        written === undefined
          ? undefined
          : h.shape.style({
              width: innerWidth * 0.36,
              height: 0.6,
              background: accent,
              margin: [1, 0, pad * 0.6, innerWidth * 0.32],
            }),
        Lines(h, config, entries, innerWidth, textHeight, "center"),
        qrSide > 0
          ? h.view
              .style({ width: innerWidth, align: "center", margin: [pad * 0.6, 0, 0, 0] })
              .children(qrCode(qrSide))
          : undefined,
      );
    }
    const side = Math.min(innerHeight, 44);
    const code = qr ? qrCode(side) : undefined;
    const codeWidth = code === undefined ? 0 : side + pad;
    const gap = pad * 0.9;
    const signWidth =
      config.handwriting === undefined ? 0 : Math.min(innerWidth * 0.32, innerHeight * 2.4);
    const written = Handwriting(h, config, data, { width: signWidth, height: innerHeight });
    const sealSize = mark === "seal" && written === undefined ? Math.min(innerHeight, 46) : 0;
    const markWidth = innerWidth - codeWidth >= 140 && innerHeight >= 36 ? 7 : 0;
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
        : mark === "bar" && markWidth > 0
          ? h.drawing.style({ width: markWidth, height: innerHeight, shrink: 0 }).shapes([
              RegistrationMarks({
                points: [
                  [markWidth / 2, markWidth / 2],
                  [markWidth / 2, innerHeight - markWidth / 2],
                ],
                size: 6,
                color: accent,
              }),
            ])
          : undefined);
    const leadWidth =
      written !== undefined
        ? signWidth
        : art !== undefined
          ? tile
          : sealSize > 0
            ? sealSize
            : mark === "bar"
              ? markWidth
              : 0;
    const textWidth = innerWidth - codeWidth - (lead === undefined ? 0 : leadWidth + gap);
    return h.row
      .style({ ...framed(config, size, pad), gap, align: "center" })
      .children(lead, Lines(h, config, entries, textWidth, innerHeight, "left"), code);
  };

const ART_COVERAGE = 0.04;

const artFade = (shape: StampFade): NonNullable<DitherArt["fade"]> =>
  Match.value(shape).pipe(
    Match.when("linear", () => ({ angle: 0, from: 0.25, to: 0.94 })),
    Match.when("radial", () => ({
      center: [0.5, 0.5] satisfies [number, number],
      radius: [0.47, 0.6] satisfies [number, number],
      from: 0.25,
      to: 1,
    })),
    Match.when("moon", () => ({
      center: [0.5, 1] satisfies [number, number],
      radius: [0.47, 1.05] satisfies [number, number],
      from: 0.22,
      to: 1,
    })),
    Match.exhaustive,
  );

const artFades = {
  chapada: "moon",
  horizon: "linear",
  scanline: "linear",
  stipple: "radial",
  riso: "radial",
  bitmap: "linear",
  ascii: "linear",
  portrait: "radial",
  guilloche: "radial",
} satisfies Record<StampArtStyle, StampFade>;

const Backdrop = <M>(
  h: H<M>,
  art: StampArt,
  colors: { readonly accent: string; readonly second: string },
  size: StampSize,
  name?: string,
  family?: string,
): ReadonlyArray<View.Input<M, never>> => {
  const { width, height } = size;
  const strength = Math.max(0, Math.min(1, art.intensity ?? 0.6));
  const gamma = (base: number) => Math.max(0.15, Math.min(6, base + (0.6 - strength) * 1.4));
  const fade = artFade(art.fade ?? artFades[art.style]);
  const full = at(0, 0, width, height);
  const wash = (spec: Omit<DitherArt, "palette" | "fade" | "knockout">): View.Input<M, never> =>
    h.dither.style(full).art({ ...spec, palette: [colors.accent, WHITE], fade, knockout: true });
  const bounds = { edge: 0, wide: width, bottom: height };
  const middle = height / 2;
  return Match.value(art.style).pipe(
    Match.when("chapada", () => [
      wash({ source: { kind: "linear", angle: 270 }, cell: 0.7, gamma: gamma(0.95) }),
    ]),
    Match.when("horizon", () => [
      wash({
        source: { kind: "linear", angle: 270 },
        method: "halftoneDots",
        cell: 0.45,
        period: 2.6,
        angle: 45,
        gamma: gamma(0.7),
      }),
      Disc(h, bounds, [width * 0.72, height * 0.3], width * 0.22, {
        knockout: true,
        palette: [colors.second, WHITE],
        method: "halftoneDots",
        cell: 0.4,
        period: 2,
        angle: 15,
        gamma: gamma(0.4),
        blend: "multiply",
      }),
    ]),
    Match.when("scanline", () => [
      wash({
        source: { kind: "linear", angle: 180 },
        method: "halftoneLines",
        cell: 0.5,
        period: 2.2,
        angle: 90,
        gamma: gamma(0.62),
      }),
    ]),
    Match.when("stipple", () => [
      Disc(h, bounds, [width * 0.42, middle], width * 0.52, {
        knockout: true,
        palette: [colors.accent, WHITE],
        method: "blueNoise",
        cell: 0.6,
        gamma: gamma(0.55),
        blend: "multiply",
      }),
      Disc(h, bounds, [width * 0.78, height * 0.24], width * 0.17, {
        knockout: true,
        palette: [colors.second, WHITE],
        method: "blueNoise",
        cell: 0.6,
        gamma: gamma(0.5),
        blend: "multiply",
      }),
    ]),
    Match.when("riso", () => [
      Disc(h, bounds, [width * 0.4, middle * 1.08], width * 0.4, {
        knockout: true,
        palette: [colors.accent, WHITE],
        method: "halftoneDots",
        cell: 0.45,
        period: 3,
        angle: 15,
        gamma: gamma(0.75),
        blend: "multiply",
      }),
      Disc(h, bounds, [width * 0.66, middle * 0.82], width * 0.3, {
        knockout: true,
        palette: [colors.second, WHITE],
        method: "halftoneDots",
        cell: 0.45,
        period: 3,
        angle: 75,
        gamma: gamma(0.7),
        blend: "multiply",
      }),
    ]),
    Match.when("bitmap", () => [
      wash({
        source: { kind: "linear", angle: 180 },
        method: "bayer4",
        cell: 1.25,
        gamma: gamma(0.8),
      }),
    ]),
    Match.when("ascii", () => [
      h.glyphs.style(at(0, 0, width * 0.94, height)).art({
        source: { kind: "linear", angle: 180 },
        marks: { kind: "characters", ramp: " .:+#@", family: "Plex Mono", fontWeight: 500 },
        palette: [colors.accent],
        size: Math.max(2.6, height * 0.075),
        gamma: gamma(1.1),
      }),
    ]),
    Match.when("portrait", () => {
      const tile = Math.min(width, height) * 0.86;
      const [x, y] = [(width - tile) / 2 + height * 0.04, (height - tile) / 2];
      return art.photo === undefined
        ? [
            Disc(h, bounds, [width * 0.5, middle], tile * 0.56, {
              knockout: true,
              palette: [colors.accent, WHITE],
              method: "blueNoise",
              cell: 0.55,
              gamma: gamma(0.5),
            }),
          ]
        : [
            h.dither.style(at(x, y, tile, tile)).art({
              source: { kind: "image", bytes: art.photo, fit: "cover" },
              palette: [mixColor(colors.accent, "#000000", 0.35), WHITE],
              method: "halftoneDots",
              cell: 0.35,
              period: 2,
              angle: 45,
              contrast: 0.25,
              gamma: gamma(0.9),
            }),
          ];
    }),
    Match.when("guilloche", () => {
      const side = Math.min(width, height) * 0.94;
      return [
        h.view
          .style(at((width - side) / 2, middle - side / 2, side, side))
          .children(Medallion(h, side, colors.accent, name, family, colors.second)),
      ];
    }),
    Match.exhaustive,
  );
};

const artColors = (config: StampConfig) => {
  const colors = stampColors(config.colors);
  return { ...colors, second: config.art?.second ?? colors.accent };
};

export const ArtStamp = (config: StampConfig): StampDesign => {
  const art = config.art ?? { style: "stipple" };
  const colors = artColors(config);
  const frame = config.frame ?? "line";
  const shape = (size: StampSize) => {
    const pad = Math.max(2, Math.min(7, size.height * 0.085));
    const lead = Math.min(size.height * 0.68, size.width * 0.22);
    return { pad, lead };
  };
  const text = (size: StampSize): readonly [number, number, number, number] => {
    const { pad, lead } = shape(size);
    return [pad, pad, pad, lead + pad * 0.7];
  };
  const backdrop: StampView = (h, { data, size }) => {
    const { pad, lead } = shape(size);
    const { width, height } = size;
    const written = Handwriting(h, config, data, { width: lead - pad, height: height - pad * 2 });
    return h.layer(
      frame === "card"
        ? h.shape.style({ ...at(0, 0, width, height), background: colors.paper })
        : undefined,
      ...(written === undefined
        ? Backdrop(h, art, colors, { width: lead, height }, data.name, config.fontFamily)
        : Backdrop(h, art, colors, { width: lead * 0.3, height })),
      written === undefined
        ? undefined
        : h.view.style(at(pad, pad, lead - pad, height - pad * 2)).children(written),
      frame === "none"
        ? undefined
        : h.view.style({
            ...at(0, 0, width, height),
            borderColor: colors.line,
            borderWidth: Math.max(0.4, Math.min(0.8, height * 0.012)),
            borderRadius: Math.min(3, height * 0.05),
          }),
    );
  };
  const content: StampView = (h, { data, size }) =>
    Lines(h, config, stampLines(config, data), size.width, size.height, "left");
  return {
    art: backdrop,
    content,
    text,
    coverage: ART_COVERAGE,
    view: (h, props) => {
      const [top, right, bottom, left] = text(props.size);
      const body = {
        width: props.size.width - left - right,
        height: props.size.height - top - bottom,
      };
      return h.layer(
        backdrop(h, props),
        h.view
          .style(at(left, top, body.width, body.height))
          .children(content(h, { data: props.data, size: body })),
      );
    },
  };
};

export const ArtRubric = (config: StampConfig): StampDesign => {
  const art = config.art ?? { style: "stipple" };
  const colors = artColors(config);
  const mark = RubricMark(config);
  const lead = (size: StampSize) => Math.min(size.width * 0.4, size.height);
  const text = (size: StampSize): readonly [number, number, number, number] => [
    0,
    0,
    0,
    lead(size),
  ];
  const backdrop: StampView = (h, { size }) =>
    h.layer(...Backdrop(h, art, colors, { width: lead(size), height: size.height }));
  return {
    art: backdrop,
    content: mark,
    text,
    coverage: ART_COVERAGE,
    view: (h, props) => {
      const left = lead(props.size);
      const body = { width: props.size.width - left, height: props.size.height };
      return h.layer(
        backdrop(h, props),
        h.view
          .style(at(left, 0, body.width, body.height))
          .children(mark(h, { data: props.data, size: body })),
      );
    },
  };
};

export const stampSource = (config: StampConfig, detail?: StampDetail): StampSource =>
  config.art === undefined || config.layout !== "horizontal"
    ? Stamp(config, detail)
    : ArtStamp(config);

export const rubricSource = (config: StampConfig): StampSource =>
  config.art === undefined ? RubricMark(config) : ArtRubric(config);

export const stampViews = {
  classic: Stamp(stampPresets.classic),
  manuscript: Stamp(stampPresets.manuscript),
  seal: Stamp(stampPresets.seal),
  compact: Stamp(stampPresets.compact),
  chapada: ArtStamp(stampPresets.chapada),
  horizon: ArtStamp(stampPresets.horizon),
  scanline: ArtStamp(stampPresets.scanline),
  stipple: ArtStamp(stampPresets.stipple),
  riso: ArtStamp(stampPresets.riso),
  bitmap: ArtStamp(stampPresets.bitmap),
  ascii: ArtStamp(stampPresets.ascii),
  portrait: ArtStamp(stampPresets.portrait),
  guilloche: ArtStamp(stampPresets.guilloche),
} satisfies Record<StampPreset, StampSource>;

export const StampFit = Schema.Literals(["strict", "shrink"]);
export type StampFit = typeof StampFit.Type;

const SHRINK = [1, 1.25, 1.6, 2, 2.6, 3.4];
const contained = (rects: Float64Array, size: StampSize) =>
  Array.from({ length: rects.length / 5 }, (_, item) => item * 5).every((at) => {
    const x = ((rects[at] ?? 0) + (rects[at + 2] ?? 0)) / 2;
    const y = ((rects[at + 1] ?? 0) + (rects[at + 3] ?? 0)) / 2;
    return x >= 0 && y >= 0 && x <= size.width && y <= size.height;
  });

const sheet = (source: StampSource, props: StampProps) =>
  component({
    name: "SignatureStamp",
    props: Schema.Struct({}),
    model: Schema.Struct({}),
    message: Schema.Never,
  }).make({
    init: () => ({}),
    update: ($) => $.model,
    view: (h) => {
      const page = h.page.size([props.size.width, props.size.height]);
      if (typeof source === "function")
        return h.document(page.margins(0).children(source(h, props)));
      const [top, right, bottom, left] = source.text(props.size);
      const body = {
        width: props.size.width - left - right,
        height: props.size.height - top - bottom,
      };
      return h.document(
        page
          .margins([top, right, bottom, left])
          .printSafe({ coverage: source.coverage })
          .children(
            h.background(source.art(h, props)),
            source.content(h, { data: props.data, size: body }),
          ),
      );
    },
  });

export const composeStamp = Effect.fn(function* (
  view: StampSource,
  props: StampProps,
  fit: StampFit = "strict",
  fonts: ReadonlyArray<ComposeFont> = [],
) {
  const core = yield* PdfCore;
  const { width, height } = props.size;
  if (!(width >= 8 && height >= 6 && width <= 1200 && height <= 1200)) {
    return yield* new ComposeError({
      code: "invalidDocument",
      reason: "A stamp needs a size between 8x6 and 1200x1200 points",
    });
  }
  for (const scale of fit === "shrink" ? SHRINK : [1]) {
    const size = { width: width * scale, height: height * scale };
    const bytes = yield* composeView(sheet(view, { ...props, size }), {}, { fonts });
    const { pages, text } = yield* core.inspect(bytes, { text: true, links: false }).pipe(
      Effect.mapError(
        ({ code }) =>
          new ComposeError({
            code: "invalidDocument",
            reason: `The composed stamp could not be read (${code})`,
          }),
      ),
    );
    if (pages.length === 1 && text.every(({ rects }) => contained(rects, size))) return bytes;
  }
  return yield* new ComposeError({
    code: "invalidDocument",
    reason: "The stamp does not fit its rectangle",
  });
}, Traced.withSpan("composeStamp"));

export const renderStamp = ({
  kind = "stamp",
  config: selection,
  data,
  size,
  fonts,
}: {
  readonly kind?: "stamp" | "rubric";
  readonly config: StampConfig | StampPreset;
  readonly data: StampData;
  readonly size?: StampSize;
  readonly fonts?: ReadonlyArray<ComposeFont> | undefined;
}) => {
  const config = stampConfig(selection);
  const rubric = kind === "rubric";
  return composeStamp(
    rubric ? rubricSource(config) : stampSource(config),
    {
      data: { ...data, timeZone: config.timeZone ?? data.timeZone ?? DEFAULT_STAMP_TIME_ZONE },
      size: size ?? (rubric ? RUBRIC_SIZE : stampSize(config)),
    },
    "shrink",
    fonts,
  );
};

export type SignatoryStampProps = {
  readonly report: PdfSignatureFields;
  readonly id: SignatoryId;
  readonly facts: StampFacts;
  readonly fields?: StampFields | undefined;
  readonly signatory?: DeclaredSignatory | undefined;
  readonly timeZone?: StampTimeZone | undefined;
  readonly stamp?: StampSource | undefined;
  readonly rubric?: StampSource | undefined;
  readonly fit?: StampFit | undefined;
};

const extent = (
  report: PdfSignatureFields,
  widget: { readonly page?: number | undefined; readonly rect?: ReadonlyArray<number> | undefined },
): StampSize | undefined => {
  const [left, bottom, right, top] = widget.rect ?? [];
  if (left === undefined || bottom === undefined || right === undefined || top === undefined)
    return undefined;
  const rotate = report.rotatedPages?.find(({ page }) => page === widget.page)?.rotate;
  return rotate === 90 || rotate === 270
    ? { width: top - bottom, height: right - left }
    : { width: right - left, height: top - bottom };
};

const composeRubric = Effect.fnUntraced(function* (
  report: PdfSignatureFields,
  name: string,
  source: StampSource,
  data: StampData,
  fit: StampFit = "strict",
) {
  const zone = report.rubrics.find((candidate) => candidate.name === name);
  if (zone === undefined) return undefined;
  const slots = new Map<string, StampSize>();
  for (const widget of zone.widgets) {
    const slot = extent(report, widget);
    if (slot !== undefined) slots.set(slot.width + "x" + slot.height, slot);
  }
  if (slots.size === 0) return undefined;
  if (slots.size > 8)
    return yield* new ComposeError({
      code: "invalidDocument",
      reason: "A rubric supports up to eight widget sizes",
    });
  const marks = yield* Effect.forEach(slots.values(), (size) =>
    Effect.map(composeStamp(source, { data, size }, fit), (pdf) => ({ ...size, pdf })),
  );
  return { name, marks };
});

const signatorySize = (report: PdfSignatureFields, name: string) =>
  extent(report, report.fields.find((candidate) => candidate.name === name)?.widgets[0] ?? {});

export const signatoryAppearance = Effect.fn(function* (input: SignatoryStampProps) {
  const { report, id, facts, fit, signatory } = input;
  const timeZone = input.timeZone ?? DEFAULT_STAMP_TIME_ZONE;
  const data = { ...facts, ...freeStampFields(input.fields), timeZone };
  const name = signatureFieldName(id);
  const size = signatorySize(report, name);
  if (size === undefined) {
    return yield* new ComposeError({
      code: "invalidDocument",
      reason: `The document declares no visible signature field for ${id}`,
    });
  }
  const stamp = yield* composeStamp(input.stamp ?? stampViews.classic, { data, size }, fit);
  const rubric = yield* composeRubric(
    report,
    rubricFieldName(id),
    input.rubric ?? RubricMark(),
    data,
    fit,
  );
  return {
    field: { kind: "existing", name },
    appearance: { kind: "stamp", pdf: stamp, signedAt: facts.signedAt, timeZone },
    ...(rubric === undefined ? {} : { rubric }),
    ...(signatory === undefined ? {} : { signatory }),
  } satisfies Pick<PdfPrepareOptions, "field" | "appearance" | "rubric" | "signatory">;
}, Traced.withSpan("signatoryAppearance"));

export const resolveStampOptions = Effect.fn(
  function* (
    signatures: Pick<Context.Service.Shape<typeof PdfSignatures>, "stampFacts" | "fields">,
    revision: RevisionRef,
    options: WorkerPrepareOptions,
    facts?: StampFacts,
    fields?: PdfSignatureFields,
  ): Effect.fn.Return<
    PdfPrepareOptions,
    LocalError | ComposeError,
    ComposeRuntime | FontLibrary | PdfCore
  > {
    const { appearance, rubric, ...rest } = options;
    const { field, session } = rest;
    const explicit = typeof rubric === "object" ? rubric : undefined;
    const configured = explicit !== undefined && "kind" in explicit;
    const initialMark: PdfPrepareOptions["rubric"] = configured ? undefined : explicit;
    const automatic = rubric === "auto" || rubric === "required";
    if (appearance.kind !== "stampConfig" && !configured && !automatic)
      return { ...rest, appearance, rubric: initialMark };
    const identity = facts ?? (yield* signatures.stampFacts(session));
    if (appearance.kind === "stampConfig") {
      const main = stampConfig(appearance.config);
      if (main.layout === "rubric" || !main.fields.includes("name"))
        return yield* new LocalError({ code: "stampNameMissing" });
    }
    const report =
      automatic ||
      configured ||
      field.kind === "existing" ||
      field.kind === "auto" ||
      field.kind === "create"
        ? (fields ?? (yield* signatures.fields(revision)))
        : undefined;
    const existing =
      field.kind === "existing"
        ? field.name
        : field.kind === "auto" && report !== undefined
          ? preferredSignatureField(report, field.prefer)?.name
          : undefined;
    const automaticName =
      existing?.startsWith("signature-") === true
        ? rubricFieldName(existing.slice("signature-".length))
        : undefined;
    const automaticMark = (
      source: Parameters<typeof composeRubric>[2],
      data: Parameters<typeof composeRubric>[3],
    ) =>
      automaticName !== undefined && report !== undefined
        ? composeRubric(report, automaticName, source, data, "shrink")
        : Effect.succeed(initialMark);
    const finish = Effect.fnUntraced(function* (
      resolved: PdfPrepareOptions["appearance"],
      mark: PdfPrepareOptions["rubric"],
    ) {
      if (rubric === "required" && mark === undefined)
        return yield* new LocalError({ code: "fieldNotFound" });
      if (!configured || report === undefined) {
        return { ...rest, appearance: resolved, rubric: mark } satisfies PdfPrepareOptions;
      }
      const name = explicit.name ?? automaticName;
      if (name === undefined) return yield* new LocalError({ code: "fieldNotFound" });
      const config = stampConfig(explicit.config);
      const data = {
        ...identity,
        ...freeStampFields(explicit.fields),
        signedAt:
          explicit.signedAt ?? (resolved.kind === "stamp" ? resolved.signedAt : identity.signedAt),
        timeZone: config.timeZone ?? DEFAULT_STAMP_TIME_ZONE,
      };
      const configuredMark = yield* composeRubric(
        report,
        name,
        rubricSource(config),
        data,
        "shrink",
      );
      if (configuredMark === undefined) return yield* new LocalError({ code: "fieldNotFound" });
      return { ...rest, appearance: resolved, rubric: configuredMark } satisfies PdfPrepareOptions;
    });
    if (appearance.kind === "stampConfig") {
      const config = stampConfig(appearance.config);
      const signedAt = appearance.signedAt ?? identity.signedAt;
      const timeZone = config.timeZone ?? DEFAULT_STAMP_TIME_ZONE;
      const data = { ...identity, ...freeStampFields(appearance.fields), signedAt, timeZone };
      const size =
        existing !== undefined && report !== undefined
          ? signatorySize(report, existing)
          : field.kind === "visibleRect"
            ? field
            : field.kind === "text" || field.kind === "lastPage"
              ? field.size
              : field.kind === "auto"
                ? field.fallback.size
                : field.kind === "create" && report !== undefined
                  ? extent(report, field)
                  : stampSize(config);
      if (size === undefined) return yield* new LocalError({ code: "fieldNotFound" });
      const pdf = yield* renderStamp({ config, data, size });
      const mark =
        rubric === undefined || automatic
          ? yield* automaticMark(rubricSource(config), data)
          : initialMark;
      return yield* finish({ kind: "stamp", pdf, signedAt, timeZone }, mark);
    }
    const mark = automatic
      ? yield* automaticMark(RubricMark(), { ...identity, timeZone: DEFAULT_STAMP_TIME_ZONE })
      : initialMark;
    return yield* finish(appearance, mark);
  },
  Effect.catchTag("ComposeError", ({ code, reason }) =>
    Effect.fail(new LocalError({ code: "pdfComposeFailed", composeCode: code, detail: reason })),
  ),
  Traced.withSpan("resolveStampOptions"),
);

export type SignaturePreview = {
  readonly stamp: StampSource;
  readonly rubric?: StampSource | undefined;
  readonly signedAt: Date;
  readonly issuer?: string | undefined;
  readonly level?: StampLevel | undefined;
  readonly pages?: number | undefined;
};

const previewData = (signatory: Signatory, preview: SignaturePreview): StampData => ({
  ...previewFacts(signatory, preview.signedAt, preview.level),
  ...(preview.issuer === undefined ? {} : { issuer: preview.issuer }),
  ...(signatory.role === undefined ? {} : { role: signatory.role }),
});

export type SignaturePanelProps = {
  readonly preview?: SignaturePreview | undefined;
  readonly signatories: ReadonlyArray<Signatory>;
  readonly place?: string | undefined;
  readonly fieldSize?: StampSize | undefined;
  readonly style?: Style | undefined;
};

export const signatureColumns = (count: number) => (count <= 1 ? 1 : 2);

export const RUBRIC_GAP = 6;
const PANEL_GAP = 22;
const PANEL_TOP = 26;
const caption = {
  fontSize: 8,
  color: "muted",
  lineHeight: 1.35,
  textAlign: "center",
} satisfies Style;

const signerName = {
  ...caption,
  fontSize: 9,
  fontWeight: 600,
  color: "ink",
  lineHeight: 1.25,
} satisfies Style;
const rule = { background: "ink", height: 0.6, margin: [3, 0, 5, 0] } satisfies Style;
const CELL_TEXT = Math.ceil(
  rule.margin[0] +
    rule.height +
    rule.margin[2] +
    signerName.fontSize * signerName.lineHeight +
    3 * caption.fontSize * caption.lineHeight,
);

export const signaturePanelHeight = (count: number, size: StampSize = SIGNATURE_FIELD_SIZE) => {
  const rows = Math.ceil(count / signatureColumns(count));
  return PANEL_TOP + PANEL_GAP + rows * (size.height + CELL_TEXT) + (rows - 1) * PANEL_GAP;
};

export const SignatureCell = <M>(
  h: H<M>,
  signatory: Signatory,
  size: StampSize,
  preview?: SignaturePreview,
) => {
  const document = signatory.document === undefined ? undefined : maskDocument(signatory.document);
  return h.view
    .style({ width: size.width, shrink: 0, keepTogether: true })
    .children(
      preview === undefined
        ? h.signature.name(signatureFieldName(signatory.id)).style(size)
        : h.view
            .style(size)
            .children(stampView(preview.stamp)(h, { data: previewData(signatory, preview), size })),
      h.shape.style(rule),
      h.text.style(signerName).children(signatory.name),
      signatory.role === undefined ? undefined : h.text.style(caption).children(signatory.role),
      signatory.organization === undefined
        ? undefined
        : h.text.style(caption).children(signatory.organization),
      document === undefined
        ? undefined
        : h.text
            .style({ ...caption, fontVariantNumeric: ["tabular-nums"] })
            .children(`${document.includes("/") ? "CNPJ" : "CPF"} ${document}`),
    );
};

export const SignaturePanel = <M>(h: H<M>, props: SignaturePanelProps) => {
  const size = props.fieldSize ?? SIGNATURE_FIELD_SIZE;
  const columns = signatureColumns(props.signatories.length);
  const rows = Array.from({ length: Math.ceil(props.signatories.length / columns) }, (_, index) =>
    props.signatories.slice(index * columns, index * columns + columns),
  );
  return h.view.style({ gap: PANEL_GAP, margin: [PANEL_TOP, 0, 0, 0], ...props.style }).children(
    props.place === undefined
      ? undefined
      : h.text
          .style({ fontSize: 10, color: "ink", textAlign: "right", keepWithNext: true })
          .children(props.place),
    ...rows.map((row) =>
      h.row
        .style({
          justify: row.length === 1 ? "center" : "space-around",
          align: "start",
          wrap: true,
          gap: PANEL_GAP,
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
        : preview.pages !== undefined && preview.pages <= 1
          ? h.view.style({ ...RUBRIC_SIZE, shrink: 0 })
          : h.view.style({ ...RUBRIC_SIZE, shrink: 0 }).children(
              stampView(preview.rubric ?? RubricMark())(h, {
                data: previewData(signatory, preview),
                size: RUBRIC_SIZE,
              }),
            ),
    ),
  );

export const stampResolverLayerWith = <R>(
  fonts: Effect.Effect<Effect.Effect<FontLibrary["Service"]>, never, R>,
): Layer.Layer<StampResolver, never, R | PdfSignatures | PdfTools | ComposeRuntime> =>
  Layer.unwrap(
    Effect.gen(function* () {
      const tools = yield* PdfTools;
      if (tools._tag === "Unavailable") return stampResolverUnavailableLayer;
      const signatures = yield* PdfSignatures;
      const runtime = yield* ComposeRuntime;
      const currentFonts = yield* fonts;
      return Layer.succeed(
        StampResolver,
        Effect.fn(function* (revision, options, facts, fields) {
          const core = yield* tools.load.pipe(
            Effect.mapError(LocalError.fromPdfCore("pdfReadFailed")),
          );
          return yield* resolveStampOptions(signatures, revision, options, facts, fields).pipe(
            Effect.provideService(PdfCore, core),
            Effect.provideService(ComposeRuntime, runtime),
            Effect.provideService(FontLibrary, yield* currentFonts),
          );
        }),
      );
    }),
  );

export const stampResolverLayer = stampResolverLayerWith(FontLibrary.useSync(Effect.succeed));
