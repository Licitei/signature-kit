import type { View } from "effect/ui";
import { Effect, Match, Schema } from "effect";
import type { DitherArt, Style, VectorShape } from "./compose.js";
import { ComposeError, detectPhotoFormat } from "./composition/config.js";
import { initials, mixColor } from "./letterheads.js";
import { component, composeView } from "./pdf-ui.js";
import type { H } from "./pdf-ui.js";
import type { PdfPrepareOptions, PdfSignatureFields } from "./rpc-signing.js";
import { rubricFieldName, SIGNATURE_FIELD_SIZE, signatureFieldName } from "./signatories.js";
import type { Signatory, SignatoryId } from "./signatories.js";
import { maskDocument, previewFacts, stampText, stampType } from "./stamp-facts.js";
import type { DeclaredSignatory, StampFacts, StampTimeZone } from "./stamp-facts.js";
import { PdfCore } from "./wasm/pdf-signing-core.js";
import {
  handwritingPath,
  RUBRIC_SIZE,
  splitName,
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
  "document",
];
const LEGIBLE = 1.07;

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
  const [first, ...rest] = entries;
  const wraps =
    first !== undefined &&
    config.fields[0] === "name" &&
    first.text.length * first.size * 0.5 > width * 1.25 &&
    first.text.includes(" ");
  const shown = legible(
    first === undefined
      ? []
      : wraps
        ? [...splitName(first.text).map((text) => ({ ...first, text })), ...rest]
        : [first, ...rest],
    height,
    gap,
  );
  const needed =
    shown.reduce((sum, line) => sum + line.size * LEADING, 0) + gap * Math.max(0, shown.length - 1);
  const scale = Math.max(0.2, Math.min(1.3, height / Math.max(needed, 1)));
  return h.view
    .style({
      gap: gap * scale,
      width,
      height,
      justify: "center",
      ...(config.art === undefined ? {} : { background: stampColors(config.colors).paper }),
    })
    .children(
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
    Match.when({ kind: "typed" }, ({ font }): View.Input<M, never> =>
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
          .children(stampText(data.name)),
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
    if (config.layout === "vertical" && (config.handwriting === undefined || width < 2 * height)) {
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
      config.handwriting === undefined ? 0 : Math.min(innerWidth * 0.32, innerHeight * 2.4);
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

const PAPER = "#ffffff";
const ART_COVERAGE = 0.04;
const ART_WEIGHT = 600;

const place = (x: number, y: number, width: number, height: number): Style => ({
  width,
  height,
  margin: [y, 0, 0, x],
});

const artFade = (shape: StampFade, lead: number): NonNullable<DitherArt["fade"]> =>
  Match.value(shape).pipe(
    Match.when("linear", () => ({ angle: 0, from: lead * 0.25, to: lead * 0.94 })),
    Match.when("radial", () => ({
      center: [lead * 0.5, 0.5] satisfies [number, number],
      radius: [lead * 0.47, 0.6] satisfies [number, number],
      from: 0.25,
      to: 1,
    })),
    Match.when("moon", () => ({
      center: [lead * 0.5, 1] satisfies [number, number],
      radius: [lead * 0.47, 1.05] satisfies [number, number],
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

const rosette = (radius: number, color: string, second: string): ReadonlyArray<VectorShape> =>
  Array.from({ length: 12 }, (_, index): VectorShape => {
    const turn = (index * Math.PI) / 12;
    const [cos, sin] = [Math.cos(turn), Math.sin(turn)];
    return {
      kind: "group",
      transform: [cos, sin, -sin, cos, radius, radius],
      children: [
        {
          kind: "ellipse",
          center: [0, 0],
          radius: [radius * 0.98, radius * (0.2 + (index % 4) * 0.12)],
          paint: {
            stroke: index % 3 === 0 ? second : color,
            strokeWidth: Math.max(0.35, radius * 0.012),
            strokeOpacity: 0.85,
          },
        },
      ],
    };
  });

const Backdrop = <M>(
  h: H<M>,
  art: StampArt,
  colors: { readonly accent: string; readonly second: string },
  size: StampSize,
  lead: number,
): ReadonlyArray<View.Input<M, never>> => {
  const { width, height } = size;
  const strength = Math.max(0, Math.min(1, art.intensity ?? 0.6));
  const gamma = (base: number) => Math.max(0.15, Math.min(6, base + (0.6 - strength) * 1.4));
  const fade = artFade(art.fade ?? artFades[art.style], lead / width);
  const full = place(0, 0, width, height);
  const wash = (spec: Omit<DitherArt, "palette" | "fade" | "knockout">): View.Input<M, never> =>
    h.dither.style(full).art({ ...spec, palette: [colors.accent, PAPER], fade, knockout: true });
  const disc = (
    x: number,
    y: number,
    radius: number,
    spec: Omit<DitherArt, "source" | "knockout">,
  ): View.Input<M, never> => {
    const left = Math.max(0, x - radius);
    const top = Math.max(0, y - radius);
    const wide = Math.min(width, x + radius) - left;
    const tall = Math.min(height, y + radius) - top;
    return h.dither.style(place(left, top, wide, tall)).art({
      ...spec,
      knockout: true,
      source: {
        kind: "radial",
        center: [(x - left) / wide, (y - top) / tall],
        radius: radius / Math.max(wide, tall),
      },
    });
  };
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
      disc(lead * 0.72, height * 0.3, lead * 0.22, {
        palette: [colors.second, PAPER],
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
      disc(lead * 0.42, middle, lead * 0.52, {
        palette: [colors.accent, PAPER],
        method: "blueNoise",
        cell: 0.6,
        gamma: gamma(0.55),
        blend: "multiply",
      }),
      disc(lead * 0.78, height * 0.24, lead * 0.17, {
        palette: [colors.second, PAPER],
        method: "blueNoise",
        cell: 0.6,
        gamma: gamma(0.5),
        blend: "multiply",
      }),
    ]),
    Match.when("riso", () => [
      disc(lead * 0.4, middle * 1.08, lead * 0.4, {
        palette: [colors.accent, PAPER],
        method: "halftoneDots",
        cell: 0.45,
        period: 3,
        angle: 15,
        gamma: gamma(0.75),
        blend: "multiply",
      }),
      disc(lead * 0.66, middle * 0.82, lead * 0.3, {
        palette: [colors.second, PAPER],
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
      h.glyphs.style(place(0, 0, lead * 0.94, height)).art({
        source: { kind: "linear", angle: 180 },
        marks: { kind: "characters", ramp: " .:-=+*#%@", family: "Plex Mono", fontWeight: 500 },
        palette: [colors.accent],
        size: Math.max(2.6, height * 0.075),
        gamma: gamma(1.1),
      }),
    ]),
    Match.when("portrait", () => {
      const tile = Math.min(lead, height) * 0.86;
      const [x, y] = [(lead - tile) / 2 + height * 0.04, (height - tile) / 2];
      return art.photo === undefined
        ? [
            disc(lead * 0.5, middle, tile * 0.56, {
              palette: [colors.accent, PAPER],
              method: "blueNoise",
              cell: 0.55,
              gamma: gamma(0.5),
            }),
          ]
        : [
            h.dither.style(place(x, y, tile, tile)).art({
              source: { kind: "image", bytes: art.photo, fit: "cover" },
              palette: [mixColor(colors.accent, "#000000", 0.35), PAPER],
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
      const radius = Math.min(lead, height) * 0.46;
      return [
        h.drawing
          .style(place(lead / 2 - radius + height * 0.02, middle - radius, radius * 2, radius * 2))
          .viewBox([0, 0, radius * 2, radius * 2])
          .shapes(rosette(radius, colors.accent, colors.second)),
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
    const lead = Math.min(size.height * 0.74, size.width * 0.255);
    return { pad, lead };
  };
  const text = (size: StampSize): readonly [number, number, number, number] => {
    const { pad, lead } = shape(size);
    return [pad, pad, pad, lead + pad * 0.7];
  };
  const backdrop: StampView = (h, { data, size }) => {
    const { pad, lead } = shape(size);
    const { width, height } = size;
    const side = Math.min(lead, height) - pad * 2;
    const written = Handwriting(h, config, data, { width: lead - pad, height: height - pad * 2 });
    const pictured = art.style === "portrait" && art.photo !== undefined;
    const mark =
      written !== undefined
        ? h.view.style(place(pad, pad, lead - pad, height - pad * 2)).children(written)
        : pictured
          ? undefined
          : h.view
              .style({
                ...place((lead - side) / 2 + pad * 0.3, (height - side) / 2, side, side),
                justify: "center",
              })
              .children(
                h.text
                  .style({
                    family: config.fontFamily ?? "Plex Sans",
                    color: colors.ink,
                    fontSize: side * 0.46,
                    background: colors.paper,
                    borderRadius: side * 0.1,
                    fontWeight: ART_WEIGHT,
                    lineHeight: 1,
                    letterSpacing: side * 0.02,
                    textAlign: "center",
                    fitSingleLine: true,
                    fitMinScale: 0.3,
                    width: side,
                  })
                  .children(initials(data.name)),
              );
    return h.layer(
      frame === "card"
        ? h.shape.style({ ...place(0, 0, width, height), background: colors.paper })
        : undefined,
      ...(written === undefined
        ? Backdrop(h, art, colors, size, lead)
        : Backdrop(h, art, colors, { width: lead * 0.36, height }, lead * 0.3)),
      mark,
      frame === "none"
        ? undefined
        : h.view.style({
            ...place(0, 0, width, height),
            borderColor: colors.line,
            borderWidth: Math.max(0.4, Math.min(0.8, height * 0.012)),
            borderRadius: Math.min(3, height * 0.05),
          }),
    );
  };
  const content: StampView = (h, { data, size }) =>
    Lines(
      h,
      config,
      stampLines(config, data).map((line) => ({ ...line, weight: ART_WEIGHT })),
      size.width,
      size.height,
      "left",
    );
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
          .style(place(left, top, body.width, body.height))
          .children(content(h, { data: props.data, size: body })),
      );
    },
  };
};

export const ArtRubric = (config: StampConfig): StampDesign => {
  const art = config.art ?? { style: "stipple" };
  const colors = artColors(config);
  const mark = RubricMark({ ...config, frame: "none" });
  const lead = (size: StampSize) => size.width * 0.3;
  const text = (size: StampSize): readonly [number, number, number, number] => [
    0,
    0,
    0,
    lead(size),
  ];
  const backdrop: StampView = (h, { size }) =>
    h.layer(...Backdrop(h, art, colors, size, lead(size)).slice(0, 1));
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
          .style(place(left, 0, body.width, body.height))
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

export const composeStamp = Effect.fn("composeStamp")(function* (
  view: StampSource,
  props: StampProps,
  fit: StampFit = "strict",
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
    const bytes = yield* composeView(sheet(view, { ...props, size }), {});
    const { pages } = yield* core.inspect(bytes, { text: false, links: false }).pipe(
      Effect.mapError(
        ({ code }) =>
          new ComposeError({
            code: "invalidDocument",
            reason: `The composed stamp could not be read (${code})`,
          }),
      ),
    );
    if (pages.length === 1) return bytes;
  }
  return yield* new ComposeError({
    code: "invalidDocument",
    reason: "The stamp does not fit its rectangle",
  });
});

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

export const signatoryAppearance = Effect.fn("signatoryAppearance")(function* (
  input: SignatoryStampProps,
) {
  const { report, id, facts, fit, signatory, timeZone } = input;
  const data = { ...facts, ...input.fields };
  const name = signatureFieldName(id);
  const field = report.fields.find((candidate) => candidate.name === name);
  const size = extent(report, field?.widgets[0] ?? {});
  if (size === undefined) {
    return yield* new ComposeError({
      code: "invalidDocument",
      reason: `The document declares no visible signature field for ${id}`,
    });
  }
  const zone = report.rubrics.find((candidate) => candidate.name === rubricFieldName(id));
  const slots = new Map(
    (zone?.widgets ?? []).flatMap((widget) => {
      const slot = extent(report, widget);
      return slot === undefined
        ? []
        : [
            [`${Math.round(slot.width)}x${Math.round(slot.height)}`, slot] satisfies [
              string,
              StampSize,
            ],
          ];
    }),
  );
  const stamp = yield* composeStamp(input.stamp ?? stampViews.classic, { data, size }, fit);
  const marks = yield* Effect.forEach([...slots.values()], (slot) =>
    Effect.map(composeStamp(input.rubric ?? RubricMark(), { data, size: slot }, fit), (pdf) => ({
      width: slot.width,
      height: slot.height,
      pdf,
    })),
  );
  return {
    field: { kind: "existing", name },
    appearance: {
      kind: "stamp",
      pdf: stamp,
      signedAt: facts.signedAt,
      ...(timeZone === undefined ? {} : { timeZone }),
    },
    ...(zone === undefined || marks.length === 0 ? {} : { rubric: { name: zone.name, marks } }),
    ...(signatory === undefined ? {} : { signatory }),
  } satisfies Pick<PdfPrepareOptions, "field" | "appearance" | "rubric" | "signatory">;
});

export type SignaturePreview = {
  readonly stamp: StampSource;
  readonly rubric?: StampSource | undefined;
  readonly signedAt: Date;
  readonly issuer?: string | undefined;
};

const previewData = (signatory: Signatory, preview: SignaturePreview): StampData => ({
  ...previewFacts(signatory, preview.signedAt),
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
