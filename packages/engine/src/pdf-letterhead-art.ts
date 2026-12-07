import { Match, Schema } from "effect";
import { fractalNoise, GridLines } from "./compose.js";
import type { DitherArt, GlyphArt, PathSegment, Style, VectorShape } from "./compose.js";
import {
  brandHeading,
  brandPrimary,
  contrastRatio,
  initials,
  mixColor,
} from "./letterheads.js";
import type { Brand } from "./letterheads.js";
import {
  Address,
  Bar,
  Cnpj,
  ContactLines,
  Contacts,
  Footer,
  Hairline,
  Legal,
  Logo,
  Note,
  PageOf,
  Running,
  Tagline,
  upper,
  WHITE,
} from "./pdf-letterhead-parts.js";
import type { Frame } from "./pdf-letterhead-parts.js";
import type { H } from "./pdf-ui.js";
import type { View } from "@effect/ui";

const WIDE = 595.28;
const TALL = 841.89;
const BLACK = "#000000";
const SIDE = 56;
const INNER = WIDE - SIDE * 2;
const EDGE = 16;
const FULL = WIDE - EDGE * 2;
const PAGE = TALL - EDGE * 2;

export type Artwork = {
  readonly photo?: Uint8Array | undefined;
  readonly highlights?: Uint8Array | undefined;
};

const at = (x: number, y: number, width: number, height: number): Style => ({
  width,
  height,
  margin: [y, 0, 0, x],
});

const put = (x: number, y: number, width: number): Style => ({ width, margin: [y, 0, 0, x] });

const Art = <M>(h: H<M>, box: Style, art: DitherArt) => h.dither.style(box).art(art);

const Mosaic = <M>(h: H<M>, box: Style, art: GlyphArt) => h.glyphs.style(box).art(art);

const Lines = <M>(h: H<M>, box: Style, shapes: ReadonlyArray<VectorShape>) =>
  h.drawing.style(box).shapes(shapes);

const strong = (color: string) =>
  contrastRatio(color, WHITE) >= 4.5
    ? color
    : mixColor(color, BLACK, contrastRatio(color, WHITE) >= 2.4 ? 0.45 : 0.62);

const inks = (brand: Brand) => {
  const primary = strong(brandPrimary(brand));
  return {
    primary,
    deep: mixColor(primary, BLACK, 0.42),
    night: mixColor(primary, BLACK, 0.82),
    soft: mixColor(primary, WHITE, 0.55),
    pale: mixColor(primary, WHITE, 0.86),
    second: brand.colors?.secondary ?? "#f0642d",
  };
};

const brief = (name: string) => {
  const stops = new Set(["e", "de", "da", "do", "das", "dos", "em", "&"]);
  const words: string[] = [];
  for (const word of name.split(/\s+/)) {
    if (words.length > 0 && [...words, word].join(" ").length > 17) break;
    words.push(word);
  }
  while (words.length > 1 && stops.has((words.at(-1) ?? "").toLocaleLowerCase("pt-BR")))
    words.pop();
  return words.join(" ").replace(/[.,;]+$/, "");
};

const Title = <M>(h: H<M>, brand: Brand, size: number, width: number, style: Style = {}) => {
  const { length } = brand.name;
  return h.text
    .style({
      family: brandHeading(brand),
      fontWeight: 700,
      lineHeight: 1.06,
      color: "ink",
      width,
      ...(length <= 48
        ? { fontSize: size, fitSingleLine: true, fitMinScale: 0.3 }
        : { fontSize: Math.min(size * 0.62, Math.max(11.5, (width * 2.1) / (0.54 * length))) }),
      ...style,
    })
    .children(brand.name);
};

const Plate = <M>(h: H<M>, brand: Brand, x: number, y: number, width: number, height: number) =>
  brand.logo === undefined
    ? undefined
    : h.view
        .style({ ...at(x, y, width, height), justify: "center", align: "end" })
        .children(Logo(h, brand.logo, width, height));

const Foot = <M>(h: H<M>, brand: Brand, style: Style = {}, rule: Style = {}) =>
  h.footer
    .style({ margin: [14, 0, 0, 0], ...style })
    .children(Hairline(h, { margin: [0, 0, 8, 0], ...rule }), Footer(h, brand));

const NarrowFoot = <M>(h: H<M>, brand: Brand, style: Style = {}, rule: Style = {}) =>
  h.footer
    .style({ margin: [14, 0, 0, 0], gap: 1, ...style })
    .children(
      Hairline(h, { margin: [0, 0, 7, 0], ...rule }),
      Legal(h, brand),
      Address(h, brand),
      Contacts(h, brand),
      PageOf(h, { textAlign: "right", margin: [-10, 0, 0, 0] }),
    );

const Meta = <M>(h: H<M>, brand: Brand, style: Style = {}, text: Style = {}) =>
  h.row
    .style({ gap: 14, align: "start", ...style })
    .children(
      h.view
        .style({ basis: 1, grow: 1, gap: 1.5 })
        .children(
          Cnpj(h, brand, { color: "ink", fontWeight: 600, ...text }),
          Address(h, brand, text),
        ),
      h.view
        .style({ basis: 1, grow: 1, gap: 1.5 })
        .children(...ContactLines(h, brand, { textAlign: "right", ...text })),
    );

const photoSource = (photo: Uint8Array): DitherArt["source"] => ({
  kind: "image",
  bytes: photo,
  fit: "cover",
});

const chapada = <M>(h: H<M>, brand: Brand, artwork: Artwork): Frame<M> => {
  const ink = inks(brand);
  const sky = mixColor(ink.primary, BLACK, 0.3);
  const scene = (height: number, fade: boolean) => {
    const dissolve = fade ? { fade: { from: 0.72, to: 0.99 } } : {};
    const box = at(EDGE, EDGE, FULL, height);
    return artwork.photo === undefined
      ? [
          Art(h, box, {
            source: { kind: "linear", angle: 90 },
            palette: [sky, ink.primary, WHITE],
            cell: 1.2,
            gamma: 1.5,
            ...dissolve,
          }),
          Art(h, box, {
            source: { kind: "radial", center: [0.74, 0.62], radius: 0.16 },
            palette: [ink.second, WHITE],
            cell: 1.2,
            gamma: 3,
            knockout: true,
          }),
        ]
      : [
          Art(h, box, {
            source: photoSource(artwork.photo),
            palette: [sky, ink.primary, WHITE],
            cell: 1.2,
            ...dissolve,
          }),
          artwork.highlights === undefined
            ? undefined
            : Art(h, box, {
                source: photoSource(artwork.highlights),
                palette: [ink.second, WHITE],
                cell: 1.2,
                contrast: 0.6,
                knockout: true,
                ...dissolve,
              }),
        ];
  };
  return {
    margins: [80, SIDE, 34, SIDE],
    firstMargins: [372, SIDE, 34, SIDE],
    bands: [
      h.firstBackground(
        h.layer(
          ...scene(290, true),
          Title(h, brand, 44, INNER, {
            ...put(SIDE, 262, INNER),
            family: "Geist",
            color: sky,
            letterSpacing: -1.1,
          }),
          Tagline(h, brand, { ...put(SIDE, 314, INNER - 150), fontSize: 9.5, color: "ink" }),
          Plate(h, brand, WIDE - SIDE - 130, 306, 130, 30),
          Bar(h, { ...at(SIDE, 344, INNER, 1.2), background: sky }),
        ),
      ),
      h.background(
        h.layer(...scene(26, false), Running(h, brand, { ...put(SIDE, 52, INNER), color: sky })),
      ),
      h.firstHeader.style({ margin: [0, 0, 22, 0] }).children(Meta(h, brand)),
      Foot(h, brand, {}, { background: sky, height: 0.8 }),
    ],
  };
};

const nocturne = <M>(h: H<M>, brand: Brand): Frame<M> => {
  const ink = inks(brand);
  const glow = mixColor(brandPrimary(brand), WHITE, 0.74);
  const spark = brand.colors?.secondary ?? glow;
  const sky = (height: number, limb: number) => [
    Bar(h, { ...at(EDGE, EDGE, FULL, height), background: ink.night }),
    Art(h, at(EDGE, EDGE, FULL, height), {
      source: { kind: "linear" },
      palette: [glow, ink.night],
      cell: 1.5,
      contrast: -1,
      brightness: 0.488,
      knockout: true,
    }),
    limb === 0
      ? Bar(h, { ...at(EDGE, EDGE + height - 2, FULL, 2), background: spark })
      : Art(h, at(EDGE, EDGE, FULL, height), {
          source: {
            kind: "radial",
            center: [0.64, 2.2],
            radius: (1.2 * height + limb) / 0.7 / FULL,
          },
          palette: [glow, ink.night],
          cell: 1.5,
          contrast: 4,
          brightness: -1,
          knockout: true,
        }),
  ];
  return {
    margins: [92, SIDE, 34, SIDE],
    firstMargins: [312, SIDE, 34, SIDE],
    bands: [
      h.firstBackground(
        h.layer(
          ...sky(258, 44),
          Note(h, {
            ...put(SIDE, 50, INNER),
            family: "Plex Mono",
            color: glow,
            letterSpacing: 1.6,
            fontSize: 7,
          }).children(brand.cnpj === undefined ? "" : `CNPJ ${brand.cnpj}`),
          Title(h, brand, 50, INNER, {
            ...put(SIDE, 128, INNER),
            family: "Geist",
            fontWeight: 600,
            color: WHITE,
            letterSpacing: -1.4,
          }),
          Tagline(h, brand, { ...put(SIDE, 194, INNER), fontSize: 10, color: glow }),
          Bar(h, { ...at(SIDE, 226, 44, 2), background: spark }),
          brand.logo === undefined
            ? undefined
            : h.view
                .style({
                  ...at(WIDE - SIDE - 132, 38, 132, 40),
                  background: WHITE,
                  borderRadius: 3,
                  padding: 6,
                  justify: "center",
                  align: "center",
                })
                .children(Logo(h, brand.logo, 118, 28)),
        ),
      ),
      h.background(
        h.layer(...sky(48, 0), Running(h, brand, { ...put(SIDE, 34, INNER), color: WHITE })),
      ),
      h.firstHeader
        .style({ margin: [0, 0, 24, 0] })
        .children(Meta(h, brand, {}, { color: "muted" })),
      Foot(h, brand, {}, { background: ink.night, height: 1.2 }),
    ],
  };
};

const swiss = <M>(h: H<M>, brand: Brand): Frame<M> => {
  const ink = inks(brand);
  const column = INNER / 12;
  const grid = (): VectorShape[] => [
    {
      kind: "path",
      paint: { stroke: mixColor(ink.primary, WHITE, 0.8), strokeWidth: 0.25 },
      segments: Array.from({ length: 13 }, (_, index): PathSegment[] => [
        { kind: "move", to: [SIDE + column * index, EDGE] },
        { kind: "line", to: [SIDE + column * index, TALL - EDGE] },
      ]).flat(),
    },
  ];
  const block = (columns: number, height: number, cell: number) =>
    Art(h, at(SIDE + column * (12 - columns), EDGE, column * columns + SIDE - EDGE, height), {
      source: { kind: "linear", angle: 90 },
      palette: [ink.second, WHITE],
      method: "bayer4",
      cell,
      gamma: 0.62,
      knockout: true,
    });
  const label = { fontSize: 7, color: "ink", lineHeight: 1.45 } satisfies Style;
  const { length } = brand.name;
  const poster =
    length <= 16 ? 64 : Math.min(58, Math.max(15, (INNER * 2) / (0.52 * length)), 1560 / length);
  const meta = 234 + poster * 0.98 * (length <= 16 ? 1 : 2) + 18;
  return {
    margins: [84, SIDE, 34, SIDE],
    firstMargins: [meta + 62, SIDE, 34, SIDE],
    bands: [
      h.firstBackground(
        h.layer(
          Lines(h, at(0, 0, WIDE, TALL), grid()),
          block(4, 198, 4.2),
          Note(h, {
            ...put(SIDE, 40, column * 2),
            ...label,
            fontWeight: 700,
            letterSpacing: 0.6,
          }).children(upper(initials(brand.name))),
          Tagline(h, brand, { ...put(SIDE + column * 2, 40, column * 5), ...label }),
          Plate(h, brand, SIDE, 96, column * 4, 46),
          Bar(h, { ...at(SIDE, 222, INNER, 5), background: "ink" }),
          h.text
            .style({
              ...put(SIDE, 234, INNER),
              family: "Geist",
              fontWeight: 700,
              fontSize: poster,
              letterSpacing: -poster * 0.04,
              lineHeight: 0.98,
              color: "ink",
            })
            .children(brand.name),
          Cnpj(h, brand, { ...put(SIDE, meta, column * 4), ...label, fontWeight: 700 }),
          Address(h, brand, { ...put(SIDE + column * 4, meta, column * 4 - 8), ...label }),
          h.view
            .style({ ...put(SIDE + column * 8, meta, column * 4), gap: 0 })
            .children(...ContactLines(h, brand, label)),
        ),
      ),
      h.background(
        h.layer(
          Lines(h, at(0, 0, WIDE, TALL), grid()),
          block(2, 34, 4.2),
          Bar(h, { ...at(SIDE, 62, INNER, 2.5), background: "ink" }),
          Running(h, brand, { ...put(SIDE, 44, column * 9), color: "ink", fontWeight: 700 }),
        ),
      ),
      Foot(h, brand, {}, { background: "ink", height: 2.5 }),
    ],
  };
};

const editorial = <M>(h: H<M>, brand: Brand, artwork: Artwork): Frame<M> => {
  const ink = inks(brand);
  const serif = { family: "Plex Serif" } satisfies Style;
  const column = (width: number) =>
    Art(h, at(WIDE - EDGE - width, EDGE, width, PAGE), {
      source:
        artwork.photo === undefined
          ? { kind: "noise", seed: 42, scale: 260, octaves: 5 }
          : photoSource(artwork.photo),
      palette: [ink.deep, ink.soft, WHITE],
      method: "atkinson",
      cell: 1.25,
      contrast: artwork.photo === undefined ? 1.3 : 0.15,
    });
  const first = 170;
  const rest = 46;
  const rule = (height: number, margin: Style["margin"]) =>
    Bar(h, { background: "ink", height, margin });
  return {
    margins: [76, rest + EDGE + 28, 34, SIDE],
    firstMargins: [44, first + EDGE + 28, 34, SIDE],
    bands: [
      h.firstBackground(
        h.layer(
          column(first),
          brand.logo === undefined
            ? undefined
            : h.view
                .style({
                  ...at(WIDE - EDGE - first + 14, 34, first - 28, 54),
                  background: WHITE,
                  padding: 8,
                  justify: "center",
                  align: "center",
                })
                .children(Logo(h, brand.logo, first - 44, 38)),
        ),
      ),
      h.background(
        h.layer(
          column(rest),
          Bar(h, { ...at(SIDE, 44, WIDE - rest - SIDE - EDGE - 28, 0.5), background: "ink" }),
          Running(h, brand, {
            ...put(SIDE, 52, WIDE - rest - SIDE - EDGE - 28),
            ...serif,
            color: "ink",
            letterSpacing: 2,
          }),
        ),
      ),
      h.firstHeader.style({ margin: [0, 0, 26, 0] }).children(
        rule(2.2, 0),
        rule(0.5, [2.4, 0, 9, 0]),
        h.text
          .style({
            ...serif,
            fontSize: 7.2,
            letterSpacing: 2.2,
            color: "ink",
            fontWeight: 600,
            fitSingleLine: true,
            fitMinScale: 0.5,
          })
          .children(upper(brand.tagline ?? "Papel timbrado")),
        h.text
          .style({
            ...serif,
            fontWeight: 500,
            fontSize: Math.min(42, Math.max(15, 1180 / brand.name.length)),
            lineHeight: 1.04,
            letterSpacing: -0.6,
            color: "ink",
            margin: [12, 0, 14, 0],
          })
          .children(brand.name),
        rule(0.5, [0, 0, 6, 0]),
        h.row
          .style({ gap: 10 })
          .children(
            Cnpj(h, brand, { ...serif, color: "ink", fontWeight: 600, shrink: 0 }),
            h.view
              .style({ basis: 1, grow: 1 })
              .children(Contacts(h, brand, { ...serif, textAlign: "right" }, "  ·  ")),
          ),
        rule(0.5, [6, 0, 0, 0]),
      ),
      NarrowFoot(h, brand, serif, { background: "ink" }),
    ],
  };
};

const topography = <M>(h: H<M>, brand: Brand): Frame<M> => {
  const ink = inks(brand);
  const relief = (x: number, width: number) =>
    Art(h, at(x, EDGE, width, PAGE), {
      source: { kind: "noise", seed: 9, scale: 210, octaves: 3, bands: 9 },
      palette: [ink.deep, ink.primary, ink.soft, WHITE],
      cell: 1.3,
      gamma: 0.85,
    });
  const spine = (width: number, size: number) => [
    Bar(h, { ...at(EDGE, EDGE, width, PAGE), background: ink.deep }),
    h.view
      .style({
        ...at(EDGE + width / 2 - 330, TALL / 2 - size * 0.62, 660, size * 1.24),
        rotate: -90,
        justify: "center",
      })
      .children(
        h.text
          .style({
            family: "Geist",
            fontWeight: 700,
            fontSize: size,
            lineHeight: 1,
            letterSpacing: size * 0.04,
            color: WHITE,
            fitSingleLine: true,
            fitMinScale: 0.25,
          })
          .children(upper(brand.name)),
      ),
  ];
  const first = 176;
  const rest = 62;
  return {
    margins: [48, SIDE, 34, rest + 34],
    firstMargins: [56, SIDE, 34, first + 34],
    bands: [
      h.firstBackground(h.layer(relief(EDGE + 54, first - EDGE - 54), ...spine(54, 30))),
      h.background(h.layer(relief(EDGE + 22, rest - EDGE - 22), ...spine(22, 9))),
      h.firstHeader.style({ margin: [0, 0, 30, 0], gap: 8 }).children(
        brand.logo === undefined
          ? undefined
          : Logo(h, brand.logo, 150, 40, { margin: [0, 0, 6, 0] }),
        h.text
          .style({
            family: brandHeading(brand),
            fontWeight: 700,
            fontSize: brand.name.length > 60 ? 13 : 19,
            lineHeight: 1.14,
            color: "ink",
          })
          .children(brand.name),
        Tagline(h, brand),
        Bar(h, { background: ink.deep, height: 2, width: 40, margin: [6, 0, 4, 0] }),
        Meta(h, brand),
      ),
      h.header.style({ margin: [0, 0, 22, 0] }).children(Hairline(h, { margin: [10, 0, 0, 0] })),
      NarrowFoot(h, brand, {}, { background: ink.deep, height: 0.8 }),
    ],
  };
};

const waves = <M>(h: H<M>, brand: Brand): Frame<M> => {
  const ink = inks(brand);
  const field = (height: number, lines: number, swell: number): VectorShape[] =>
    Array.from({ length: lines }, (_, line): VectorShape => {
      const depth = line / Math.max(1, lines - 1);
      const base = (height * (line + 0.5)) / lines;
      const segments: PathSegment[] = [];
      for (let step = 0; step <= 70; step += 1) {
        const x = (FULL * step) / 70;
        const drift = fractalNoise(x / 190 + line * 0.035, line * 0.16, 31, 3) - 0.5;
        const y =
          base +
          drift * swell * (0.35 + depth) +
          Math.sin(x / 74 + line * 0.21) * swell * 0.16 * depth;
        segments.push({ kind: step === 0 ? "move" : "line", to: [x, y] });
      }
      return {
        kind: "path",
        segments,
        paint: {
          stroke: ink.primary,
          strokeWidth: 0.35 + (1 - depth) * 0.75,
          strokeOpacity: 1 - depth * 0.72,
          lineJoin: "round",
        },
      };
    });
  const haze = (height: number) =>
    Art(h, at(EDGE, EDGE, FULL, height), {
      source: { kind: "linear", angle: 90 },
      palette: [ink.soft, WHITE],
      cell: 1.4,
      brightness: 0.42,
      contrast: -0.5,
      fade: { from: 0.3, to: 0.92 },
      knockout: true,
    });
  return {
    margins: [86, SIDE, 34, SIDE],
    firstMargins: [366, SIDE, 34, SIDE],
    bands: [
      h.firstBackground(
        h.layer(
          haze(232),
          Lines(h, at(EDGE, EDGE + 22, FULL, 210), field(210, 40, 60)),
          Title(h, brand, 50, INNER, {
            ...put(SIDE, 252, INNER),
            family: "Geist",
            fontWeight: 500,
            letterSpacing: -1.6,
            color: ink.deep,
          }),
          Tagline(h, brand, { ...put(SIDE, 312, INNER - 150), fontSize: 9.5 }),
          Plate(h, brand, WIDE - SIDE - 130, 304, 130, 30),
          Bar(h, { ...at(SIDE, 340, INNER, 0.8), background: ink.primary }),
        ),
      ),
      h.background(
        h.layer(
          haze(40),
          Lines(h, at(EDGE, EDGE + 6, FULL, 30), field(30, 7, 9)),
          Running(h, brand, { ...put(SIDE, 60, INNER), color: ink.deep }),
        ),
      ),
      h.firstHeader.style({ margin: [0, 0, 22, 0] }).children(Meta(h, brand)),
      Foot(h, brand, {}, { background: ink.primary, height: 0.8 }),
    ],
  };
};

const blueprint = <M>(h: H<M>, brand: Brand): Frame<M> => {
  const ink = inks(brand);
  const mono = { family: "Plex Mono" } satisfies Style;
  const edge = 22;
  const corners: ReadonlyArray<readonly [number, number]> = [
    [0, 0],
    [WIDE - edge * 2, 0],
    [0, TALL - edge * 2],
    [WIDE - edge * 2, TALL - edge * 2],
  ];
  const sheet = (): VectorShape[] => [
    ...GridLines({
      size: [WIDE - edge * 2, TALL - edge * 2],
      spacing: 8.504,
      color: mixColor(ink.primary, WHITE, 0.92),
      width: 0.2,
    }),
    ...GridLines({
      size: [WIDE - edge * 2, TALL - edge * 2],
      spacing: 42.52,
      color: mixColor(ink.primary, WHITE, 0.84),
      width: 0.3,
    }),
    {
      kind: "rect",
      origin: [0, 0],
      size: [WIDE - edge * 2, TALL - edge * 2],
      paint: { stroke: ink.primary, strokeWidth: 0.9 },
    },
    {
      kind: "path",
      paint: { stroke: ink.primary, strokeWidth: 0.5 },
      segments: corners.flatMap(([x, y]): PathSegment[] => [
        { kind: "move", to: [x - 5, y] },
        { kind: "line", to: [x + 5, y] },
        { kind: "move", to: [x, y - 5] },
        { kind: "line", to: [x, y + 5] },
      ]),
    },
  ];
  const hatch = (height: number) =>
    Art(h, at(edge, edge, WIDE - edge * 2, height), {
      source: { kind: "linear", angle: 0 },
      palette: [ink.primary, WHITE],
      method: "halftoneLines",
      cell: 1.15,
      period: 5,
      angle: 45,
      gamma: 0.7,
      knockout: true,
    });
  const dimension = (width: number): VectorShape[] => [
    {
      kind: "path",
      paint: { stroke: ink.primary, strokeWidth: 0.5 },
      segments: [
        { kind: "move", to: [0, 0] },
        { kind: "line", to: [0, 10] },
        { kind: "move", to: [width, 0] },
        { kind: "line", to: [width, 10] },
        { kind: "move", to: [0, 5] },
        { kind: "line", to: [width, 5] },
        { kind: "move", to: [5, 2.5] },
        { kind: "line", to: [0, 5] },
        { kind: "line", to: [5, 7.5] },
        { kind: "move", to: [width - 5, 2.5] },
        { kind: "line", to: [width, 5] },
        { kind: "line", to: [width - 5, 7.5] },
      ],
    },
  ];
  const cell = {
    borderColor: ink.primary,
    borderWidth: 0.8,
    background: WHITE,
    padding: [4, 6, 5, 6],
    margin: [0, -0.8, 0, 0],
    gap: 1.5,
  } satisfies Style;
  const label = { ...mono, fontSize: 5.4, letterSpacing: 0.9, color: ink.primary } satisfies Style;
  return {
    margins: [84, SIDE, 40, SIDE],
    firstMargins: [262, SIDE, 40, SIDE],
    bands: [
      h.firstBackground(
        h.layer(
          Lines(h, at(edge, edge, WIDE - edge * 2, TALL - edge * 2), sheet()),
          hatch(84),
          Bar(h, { ...at(SIDE - 8, 124, INNER + 16, 92), background: WHITE }),
          Title(h, brand, 34, INNER - 140, {
            ...put(SIDE, 130, INNER - 140),
            ...mono,
            color: ink.deep,
            letterSpacing: -0.6,
          }),
          Plate(h, brand, WIDE - SIDE - 124, 128, 124, 38),
          Lines(h, at(SIDE, 176, INNER, 10), dimension(INNER)),
          h.text
            .style({ ...put(SIDE, 190, INNER), ...label, fontSize: 6.4, textAlign: "center" })
            .children(upper(brand.tagline ?? "Folha timbrada")),
        ),
      ),
      h.background(
        h.layer(
          Lines(h, at(edge, edge, WIDE - edge * 2, TALL - edge * 2), sheet()),
          hatch(26),
          Running(h, brand, { ...put(SIDE, 58, INNER), ...mono, color: ink.deep }),
        ),
      ),
      h.firstHeader
        .style({ margin: [-36, 0, 22, 0], background: WHITE })
        .children(Meta(h, brand, {}, mono)),
      h.footer.style({ margin: [14, 0, 0, 0], ...mono }).children(
        h.row.style({ align: "stretch", margin: [0, 0.8, 0, 0] }).children(
          h.view
            .style({ ...cell, basis: 1, grow: 1 })
            .children(
              h.text.style(label).children("EMPRESA"),
              Legal(h, brand),
              Contacts(h, brand),
            ),
          h.view
            .style({ ...cell, width: 118, shrink: 0 })
            .children(
              h.text.style(label).children("FOLHA"),
              PageOf(h, { color: "ink", fontWeight: 600 }),
            ),
        ),
      ),
    ],
  };
};

const MONO = { family: "Plex Mono" } satisfies Style;

const flat = <M>(h: H<M>, box: Style, color: string, cell: number) =>
  Art(h, box, {
    source: { kind: "linear" },
    palette: [color, WHITE],
    method: "bayer2",
    cell,
    contrast: -1,
    knockout: true,
  });

const dotted = (width: number, color: string, weight: number, pitch: number): VectorShape => ({
  kind: "path",
  paint: { stroke: color, strokeWidth: weight, dash: [0.01, pitch], lineCap: "round" },
  segments: [
    { kind: "move", to: [0, weight] },
    { kind: "line", to: [width, weight] },
  ],
});

const dashed = (width: number, color: string): VectorShape => ({
  kind: "path",
  paint: { stroke: color, strokeWidth: 0.6, dash: [4, 3] },
  segments: [
    { kind: "move", to: [0, 0.5] },
    { kind: "line", to: [width, 0.5] },
  ],
});

const riso = <M>(h: H<M>, brand: Brand, artwork: Artwork): Frame<M> => {
  const ink = inks(brand);
  const first = ink.primary;
  const second = ink.second;
  const tall = 196;
  const plates =
    artwork.photo === undefined
      ? [
          Art(h, at(WIDE - EDGE - 330, EDGE, 330, tall), {
            source: { kind: "radial", center: [0.7, 0.1], radius: 0.6 },
            palette: [second, WHITE],
            cell: 1.2,
            gamma: 3,
            knockout: true,
          }),
          Art(h, at(EDGE, EDGE + 44, FULL, tall - 44), {
            source: { kind: "linear", angle: 180 },
            palette: [first, WHITE],
            method: "halftoneDots",
            cell: 1.15,
            period: 6,
            angle: 24,
            gamma: 0.8,
            knockout: true,
            blend: "multiply",
          }),
        ]
      : [
          Art(h, at(EDGE, EDGE, FULL - 5, tall), {
            source: photoSource(artwork.photo),
            palette: [second, WHITE],
            method: "halftoneDots",
            cell: 1.15,
            period: 4.6,
            angle: 75,
            brightness: 0.12,
            knockout: true,
          }),
          Art(h, at(EDGE + 5, EDGE + 4, FULL - 5, tall), {
            source: photoSource(artwork.photo),
            palette: [first, WHITE],
            method: "halftoneDots",
            cell: 1.15,
            period: 4.6,
            angle: 15,
            contrast: 0.35,
            knockout: true,
            blend: "multiply",
          }),
        ];
  const box = (y: number, height: number): VectorShape[] => [
    { kind: "rect", origin: [1.8, y + 1.8], size: [INNER, height], paint: { fill: second } },
    {
      kind: "rect",
      origin: [0, y],
      size: [INNER, height],
      paint: { fill: first, blend: "multiply" },
    },
  ];
  const loose = (x: number, y: number, color: string) =>
    Bar(h, { ...at(x, y, 5.7, 5.7), background: color });
  return {
    margins: [84, SIDE, 34, SIDE],
    firstMargins: [352, SIDE, 34, SIDE],
    bands: [
      h.firstBackground(
        h.layer(
          ...plates,
          Lines(h, at(SIDE, 222, INNER + 2, 70), box(0, 66)),
          h.view
            .style({ ...at(SIDE, 222, INNER, 66), justify: "center", padding: [0, 16, 0, 16] })
            .children(
              Title(h, brand, 40, INNER - 32, {
                family: "Geist",
                letterSpacing: -1.1,
                color: WHITE,
              }),
            ),
          loose(WIDE - SIDE - 5.7, 296, second),
          loose(WIDE - SIDE - 11.4, 301.7, first),
          loose(WIDE - SIDE - 22.8, 296, first),
          loose(SIDE - 11.4, 222, second),
          loose(SIDE - 17.1, 233.4, first),
          Tagline(h, brand, { ...put(SIDE, 302, INNER - 190), fontSize: 9.5, color: "ink" }),
          Plate(h, brand, WIDE - SIDE - 170, 300, 130, 30),
        ),
      ),
      h.background(
        h.layer(
          Lines(h, at(SIDE, 34, 222, 26), [
            { kind: "rect", origin: [1.4, 1.4], size: [220, 22], paint: { fill: second } },
            {
              kind: "rect",
              origin: [0, 0],
              size: [220, 22],
              paint: { fill: first, blend: "multiply" },
            },
          ]),
          Running(h, brand, {
            ...put(SIDE + 8, 41, 204),
            color: WHITE,
            fitSingleLine: true,
            fitMinScale: 0.4,
          }),
          loose(SIDE + 228, 34, second),
          loose(SIDE + 233.7, 39.7, first),
        ),
      ),
      h.firstHeader.style({ margin: [0, 0, 22, 0] }).children(Meta(h, brand)),
      Foot(h, brand, {}, { background: first, height: 1 }),
    ],
  };
};

const datasheet = <M>(h: H<M>, brand: Brand): Frame<M> => {
  const line = 0.5;
  const cell = (label: string, grow: number, value: View.Content<M> | undefined) =>
    h.view
      .style({
        basis: 1,
        grow,
        borderColor: "ink",
        borderWidth: line,
        padding: [4, 6, 5, 6],
        margin: [0, -line, -line, 0],
        gap: 1.5,
      })
      .children(
        h.text
          .style({ ...MONO, fontSize: 5.6, fontWeight: 700, letterSpacing: 1.1, color: "muted" })
          .children(label),
        value,
      );
  const value = (text: string | undefined, style: Style = {}) =>
    h.text
      .style({ ...MONO, fontSize: 7.8, color: "ink", fitSingleLine: true, fitMinScale: 0.5, ...style })
      .children(text ?? "-");
  const rule = Lines(h, { width: INNER, height: 1.2, margin: [12, 0, 0, 0] }, [
    dashed(INNER, BLACK),
  ]);
  const { length } = brand.name;
  return {
    margins: [56, SIDE, 34, SIDE],
    firstMargins: [56, SIDE, 34, SIDE],
    bands: [
      h.firstHeader.style({ margin: [0, 0, 24, 0] }).children(
        h.row.style({ margin: [0, line, 0, 0] }).children(
          cell(
            "EMPRESA",
            4,
            h.text
              .style({
                ...MONO,
                fontWeight: 700,
                color: "ink",
                lineHeight: 1.12,
                ...(length <= 44
                  ? { fontSize: 22, fitSingleLine: true, fitMinScale: 0.4 }
                  : { fontSize: 11 }),
              })
              .children(brand.name),
          ),
          brand.logo === undefined
            ? undefined
            : cell("MARCA", 1.3, Logo(h, brand.logo, 96, 26)),
        ),
        h.row
          .style({ margin: [0, line, 0, 0] })
          .children(
            cell("CNPJ", 1.25, value(brand.cnpj)),
            cell("TELEFONE", 1, value(brand.contact?.phone)),
            cell("E-MAIL", 1.5, value(brand.contact?.email)),
            cell("SITE", 1.3, value(brand.contact?.site)),
          ),
        h.row
          .style({ margin: [0, line, 0, 0] })
          .children(
            cell("ENDEREÇO", 4, value(brand.address)),
            cell("FOLHA", 1, PageOf(h, { ...MONO, color: "ink", fontSize: 7.8 })),
          ),
        rule,
      ),
      h.header.style({ margin: [0, 0, 22, 0] }).children(
        h.row
          .style({ margin: [0, line, 0, 0] })
          .children(
            cell("EMPRESA", 4, value(brand.name, { fontWeight: 700 })),
            cell("FOLHA", 1, PageOf(h, { ...MONO, color: "ink", fontSize: 7.8 })),
          ),
      ),
      h.footer
        .style({ margin: [14, 0, 0, 0], ...MONO })
        .children(
          Lines(h, { width: INNER, height: 1.2, margin: [0, 0, 8, 0] }, [dashed(INNER, BLACK)]),
          Legal(h, brand, MONO),
          Tagline(h, brand, { ...MONO, fontSize: 7 }),
        ),
    ],
  };
};

const glyphband = <M>(h: H<M>, brand: Brand): Frame<M> => {
  const ink = inks(brand);
  const serif = { family: "Plex Serif" } satisfies Style;
  const band = (x: number, rows: number) =>
    Mosaic(h, at(x, EDGE, WIDE - EDGE - x, rows * 7.75), {
      source: { kind: "linear", angle: 180 },
      marks: { kind: "characters", ramp: "§¶§¶////// ", family: "Plex Mono", fontWeight: 500 },
      palette: [ink.deep, ink.primary, ink.soft],
      size: 7.2,
      pitch: [7.1, 7.75],
      gamma: 0.8,
      dither: true,
    });
  return {
    margins: [84, SIDE, 34, SIDE],
    firstMargins: [196, SIDE, 34, SIDE],
    bands: [
      h.firstBackground(
        h.layer(
          band(SIDE + INNER * 0.3, 8),
          Title(h, brand, 34, INNER, {
            ...put(SIDE, 92, INNER),
            ...serif,
            fontWeight: 600,
            letterSpacing: -0.5,
            color: "ink",
          }),
          Tagline(h, brand, {
            ...put(SIDE, 140, INNER - 150),
            ...serif,
            fontSize: 9.5,
          }),
          Plate(h, brand, WIDE - SIDE - 130, 132, 130, 28),
          Bar(h, { ...at(SIDE, 168, INNER, 1.6), background: ink.deep }),
          Bar(h, { ...at(SIDE, 171.4, INNER, 0.4), background: ink.deep }),
        ),
      ),
      h.background(
        h.layer(
          band(SIDE + INNER * 0.45, 3),
          Running(h, brand, { ...put(SIDE, 50, INNER), ...serif, color: ink.deep }),
          Bar(h, { ...at(SIDE, 64, INNER, 0.8), background: ink.deep }),
        ),
      ),
      h.firstHeader.style({ margin: [0, 0, 22, 0] }).children(Meta(h, brand, {}, serif)),
      Foot(h, brand, serif, { background: ink.deep, height: 0.8 }),
    ],
  };
};

const command = <M>(h: H<M>, brand: Brand): Frame<M> => {
  const ink = inks(brand);
  const size = 132;
  const slug = `${brand.name
    .toLocaleLowerCase("pt-BR")
    .replace(/[^\p{L}\p{N}]+/gu, "-")
    .replace(/^-|-$/g, "")}·`;
  const ruler = (): VectorShape[] => [
    {
      kind: "path",
      paint: { stroke: ink.primary, strokeWidth: 0.4 },
      segments: Array.from({ length: Math.floor(PAGE / 8.504) + 1 }, (_, tick): PathSegment[] => [
        { kind: "move", to: [0, tick * 8.504] },
        { kind: "line", to: [tick % 10 === 0 ? 12 : tick % 5 === 0 ? 8 : 4, tick * 8.504] },
      ]).flat(),
    },
    {
      kind: "path",
      paint: { stroke: ink.primary, strokeWidth: 0.4 },
      segments: [
        { kind: "move", to: [0, 0] },
        { kind: "line", to: [0, PAGE] },
      ],
    },
  ];
  const side = Lines(h, at(EDGE + 4, EDGE, 14, PAGE), ruler());
  return {
    margins: [84, SIDE, 34, SIDE],
    firstMargins: [204, SIDE, 34, SIDE],
    bands: [
      h.firstBackground(
        h.layer(
          side,
          Mosaic(h, at(WIDE - SIDE - size, 40, size, size), {
            source: {
              kind: "text",
              text: initials(brand.name),
              family: "Geist",
              fontWeight: 700,
              align: "center",
            },
            marks: { kind: "sequence", text: slug, family: "Plex Mono", fontWeight: 500 },
            palette: [mixColor(BLACK, WHITE, 0.25)],
            size: 4.4,
            pitch: [2.64, 4.7],
            threshold: 0.5,
          }),
          Bar(h, { ...at(SIDE, 44, 26, 4), background: ink.second }),
          Title(h, brand, 34, INNER - size - 22, {
            ...put(SIDE, 64, INNER - size - 22),
            family: "Geist",
            fontWeight: 600,
            letterSpacing: -1,
          }),
          Tagline(h, brand, { ...put(SIDE, 116, INNER - size - 22), fontSize: 9.5 }),
          brand.logo === undefined
            ? undefined
            : h.view
                .style({ ...at(SIDE, 140, 150, 30), justify: "center", align: "start" })
                .children(Logo(h, brand.logo, 150, 30)),
          Bar(h, { ...at(SIDE, 184, INNER, 0.6), background: "ink" }),
        ),
      ),
      h.background(
        h.layer(
          side,
          Bar(h, { ...at(SIDE, 44, 26, 4), background: ink.second }),
          Running(h, brand, { ...put(SIDE, 56, INNER), color: "ink" }),
        ),
      ),
      h.firstHeader.style({ margin: [0, 0, 22, 0] }).children(Meta(h, brand)),
      Foot(h, brand, {}, { background: "ink", height: 0.6 }),
    ],
  };
};

const emblem = <M>(h: H<M>, brand: Brand, artwork: Artwork): Frame<M> => {
  const ink = inks(brand);
  const wide = 133.2;
  const badge = Mosaic(h, at(SIDE, 42, wide, 102), {
    source:
      artwork.photo === undefined
        ? {
            kind: "text",
            text: initials(brand.name),
            family: "Geist",
            fontWeight: 700,
            align: "center",
          }
        : photoSource(artwork.photo),
    marks: { kind: "characters", ramp: "@%#*+=-:. ", family: "Plex Mono", fontWeight: 700 },
    palette: [ink.deep, ink.primary, ink.primary, ink.soft],
    size: 6.2,
    pitch: [3.7, 6],
    contrast: artwork.photo === undefined ? 0 : 0.3,
    dither: artwork.photo !== undefined,
  });
  const rest = INNER - wide - 20;
  return {
    margins: [84, SIDE, 34, SIDE],
    firstMargins: [186, SIDE, 34, SIDE],
    bands: [
      h.firstBackground(
        h.layer(
          badge,
          Title(h, brand, 40, rest, {
            ...put(SIDE + wide + 20, 50, rest),
            family: "Geist",
            letterSpacing: -1.3,
            lineHeight: 1.02,
          }),
          Tagline(h, brand, { ...put(SIDE + wide + 20, 104, rest), fontSize: 9.5 }),
          brand.logo === undefined
            ? undefined
            : h.view
                .style({ ...at(SIDE + wide + 20, 120, 130, 24), justify: "center", align: "start" })
                .children(Logo(h, brand.logo, 130, 24)),
          Bar(h, { ...at(SIDE, 160, INNER, 3), background: "ink" }),
        ),
      ),
      h.background(
        h.layer(
          Bar(h, { ...at(SIDE, 62, INNER, 3), background: "ink" }),
          Running(h, brand, { ...put(SIDE, 46, INNER), ...MONO, color: "ink" }),
        ),
      ),
      h.firstHeader.style({ margin: [0, 0, 22, 0] }).children(Meta(h, brand, {}, MONO)),
      Foot(h, brand, MONO, { background: "ink", height: 1.4 }),
    ],
  };
};

const bitmap = <M>(h: H<M>, brand: Brand, artwork: Artwork): Frame<M> => {
  const ink = inks(brand);
  const picture = (height: number) =>
    Art(h, at(EDGE, EDGE, FULL, height), {
      source:
        artwork.photo === undefined
          ? { kind: "noise", seed: 14, scale: 230, octaves: 4 }
          : photoSource(artwork.photo),
      palette: [ink.primary, WHITE],
      method: "bayer4",
      cell: 1.5,
      contrast: artwork.photo === undefined ? 1.6 : 0.25,
    });
  const strip = 76;
  const tall = 168;
  return {
    margins: [86, SIDE, 34, SIDE],
    firstMargins: [tall + strip + EDGE + 62, SIDE, 34, SIDE],
    bands: [
      h.firstBackground(
        h.layer(
          picture(tall),
          h.view
            .style({
              ...at(EDGE, EDGE + tall, FULL, strip),
              background: ink.primary,
              justify: "center",
              padding: [0, SIDE - EDGE, 0, SIDE - EDGE],
            })
            .children(
              Title(h, brand, 50, INNER, {
                family: "Geist",
                letterSpacing: -1.6,
                lineHeight: 1,
                color: WHITE,
              }),
            ),
          brand.logo === undefined
            ? undefined
            : h.view
                .style({
                  ...at(WIDE - SIDE - 132, EDGE + 18, 132, 40),
                  background: WHITE,
                  padding: 6,
                  justify: "center",
                  align: "center",
                })
                .children(Logo(h, brand.logo, 118, 28)),
          Tagline(h, brand, {
            ...put(SIDE, EDGE + tall + strip + 14, INNER),
            fontSize: 9.5,
            color: "ink",
          }),
        ),
      ),
      h.background(
        h.layer(
          picture(12),
          h.view
            .style({
              ...at(EDGE, EDGE + 12, FULL, 26),
              background: ink.primary,
              justify: "center",
              padding: [0, SIDE - EDGE, 0, SIDE - EDGE],
            })
            .children(Running(h, brand, { color: WHITE })),
        ),
      ),
      h.firstHeader.style({ margin: [0, 0, 22, 0] }).children(Meta(h, brand)),
      Foot(h, brand, {}, { background: ink.primary, height: 1.4 }),
    ],
  };
};

const blocks = <M>(h: H<M>, brand: Brand): Frame<M> => {
  const ink = inks(brand);
  const unit = 17;
  const tones = [ink.second, mixColor(ink.second, WHITE, 0.5), ink.primary];
  const stair = (steps: ReadonlyArray<number>) =>
    steps.flatMap((count, row) =>
      Array.from({ length: count }, (_, column) => {
        const box = at(WIDE - EDGE - unit * (column + 1), EDGE + unit * row, unit, unit);
        const pick = (row * 5 + column * 3) % 7;
        return pick === 3
          ? flat(h, box, ink.primary, unit / 4)
          : pick === 6
            ? flat(h, box, ink.second, unit / 8)
            : Bar(h, { ...box, background: tones[(row + column * 2) % 3] ?? ink.primary });
      }),
    );
  return {
    margins: [84, SIDE, 34, SIDE],
    firstMargins: [262, SIDE, 34, SIDE],
    bands: [
      h.firstBackground(
        h.layer(
          ...stair([9, 8, 6, 5, 3, 2, 1]),
          brand.logo === undefined
            ? undefined
            : h.view
                .style({ ...at(SIDE, 52, 170, 44), justify: "center", align: "start" })
                .children(Logo(h, brand.logo, 170, 44)),
          Title(h, brand, 50, INNER, {
            ...put(SIDE, 150, INNER),
            family: "Geist",
            fontWeight: 600,
            letterSpacing: -1.7,
            lineHeight: 1,
          }),
          Tagline(h, brand, { ...put(SIDE, 212, INNER), fontSize: 10 }),
          Bar(h, { ...at(SIDE, 238, unit * 3, unit / 4), background: ink.second }),
        ),
      ),
      h.background(
        h.layer(
          ...stair([4, 2, 1]),
          Running(h, brand, { ...put(SIDE, 46, INNER - 90), color: "ink" }),
        ),
      ),
      h.firstHeader.style({ margin: [0, 0, 22, 0] }).children(Meta(h, brand)),
      Foot(h, brand, {}, { background: ink.second, height: 2 }),
    ],
  };
};

const horizon = <M>(h: H<M>, brand: Brand): Frame<M> => {
  const ink = inks(brand);
  const pitch = 3.4;
  const rows = 15;
  const columns = Math.floor(FULL / pitch);
  const range = (seed: number, lift: number, reach: number) =>
    Array.from({ length: columns }, (_, column) =>
      Math.round(
        rows *
          Math.min(
            1,
            Math.max(0.1, lift + (fractalNoise(column / reach, seed * 3.7, seed, 4) - 0.5) * 1.7),
          ),
      ),
    );
  const dots = (color: string, lit: (column: number, row: number) => boolean): VectorShape => {
    const segments: PathSegment[] = [];
    for (let row = 0; row < rows; row += 1) {
      let start = -1;
      for (let column = 0; column <= columns; column += 1) {
        const on = column < columns && lit(column, row);
        if (on && start < 0) start = column;
        if (!on && start >= 0) {
          const y = (row + 0.5) * pitch;
          segments.push(
            { kind: "move", to: [(start + 0.5) * pitch, y] },
            { kind: "line", to: [(column - 0.5) * pitch + 0.02, y] },
          );
          start = -1;
        }
      }
    }
    return {
      kind: "path",
      segments,
      paint: { stroke: color, strokeWidth: pitch * 0.78, dash: [0.01, pitch], lineCap: "round" },
    };
  };
  const far = range(7, 0.62, 34);
  const near = range(19, 0.4, 20);
  const top = (heights: ReadonlyArray<number>, column: number) => rows - (heights[column] ?? 0);
  const tall = rows * pitch;
  const ridge = Lines(h, at(EDGE + (FULL - columns * pitch) / 2, TALL - EDGE - tall, FULL, tall), [
    dots(ink.soft, (column, row) => row >= top(far, column) && row < top(near, column)),
    dots(ink.primary, (column, row) => row > top(near, column) + 1),
    dots(ink.second, (column, row) => {
      const peak = top(near, column);
      return row === peak || row === peak + 1;
    }),
  ]);
  const bottom = EDGE + tall + 12;
  return {
    margins: [84, SIDE, bottom, SIDE],
    firstMargins: [190, SIDE, bottom, SIDE],
    bands: [
      h.firstBackground(
        h.layer(
          ridge,
          Lines(h, at(SIDE, 44, INNER, 6), [dotted(INNER, ink.primary, 2.6, pitch)]),
          Title(h, brand, 40, INNER - 150, {
            ...put(SIDE, 64, INNER - 150),
            family: "Geist",
            letterSpacing: -1.3,
          }),
          Tagline(h, brand, { ...put(SIDE, 118, INNER - 150), ...MONO, fontSize: 8 }),
          Plate(h, brand, WIDE - SIDE - 130, 70, 130, 40),
          Lines(h, at(SIDE, 150, INNER, 6), [dotted(INNER, ink.primary, 2.6, pitch)]),
        ),
      ),
      h.background(
        h.layer(
          ridge,
          Running(h, brand, { ...put(SIDE, 46, INNER), ...MONO, color: "ink" }),
          Lines(h, at(SIDE, 60, INNER, 6), [dotted(INNER, ink.primary, 2.6, pitch)]),
        ),
      ),
      h.firstHeader.style({ margin: [0, 0, 22, 0] }).children(Meta(h, brand, {}, MONO)),
      h.footer
        .style({ margin: [10, 0, 0, 0], ...MONO })
        .children(Footer(h, brand)),
    ],
  };
};

const scanline = <M>(h: H<M>, brand: Brand): Frame<M> => {
  const ink = inks(brand);
  const rule = (height: number) =>
    Art(h, at(EDGE, EDGE, FULL, height), {
      source: { kind: "linear", angle: 0 },
      palette: [ink.primary, WHITE],
      method: "bayer4",
      cell: 1.42,
      knockout: true,
    });
  const tag = (label: string, value: string | undefined) =>
    value === undefined
      ? undefined
      : h.row.style({ gap: 6, align: "center" }).children(
          h.view
            .style({ background: ink.primary, padding: [1.5, 4, 1.5, 4], shrink: 0 })
            .children(
              h.text
                .style({ ...MONO, fontSize: 5.8, fontWeight: 700, letterSpacing: 1, color: WHITE })
                .children(label),
            ),
          h.text
            .style({ ...MONO, fontSize: 7.4, color: "ink", basis: 1, grow: 1 })
            .children(value),
        );
  return {
    margins: [84, SIDE, 34, SIDE],
    firstMargins: [178, SIDE, 34, SIDE],
    bands: [
      h.firstBackground(
        h.layer(
          rule(8.52),
          Art(h, at(SIDE, 44, INNER - (brand.logo === undefined ? 0 : 150), 84), {
            source: {
              kind: "text",
              text: upper(brief(brand.name)),
              family: "Geist",
              fontWeight: 700,
            },
            palette: [ink.primary, WHITE],
            method: "halftoneLines",
            cell: 1.2,
            period: 2,
            angle: 90,
            brightness: 0.5,
            knockout: true,
          }),
          Plate(h, brand, WIDE - SIDE - 130, 60, 130, 44),
          h.text
            .style({
              ...put(SIDE, 140, INNER),
              ...MONO,
              fontSize: 9,
              fontWeight: 700,
              color: "ink",
              fitSingleLine: true,
              fitMinScale: 0.5,
            })
            .children(upper(brand.name)),
          Bar(h, { ...at(SIDE, 158, INNER, 1), background: ink.primary }),
        ),
      ),
      h.background(
        h.layer(
          rule(5.68),
          Running(h, brand, { ...put(SIDE, 46, INNER), ...MONO, color: "ink" }),
          Bar(h, { ...at(SIDE, 62, INNER, 1), background: ink.primary }),
        ),
      ),
      h.firstHeader.style({ margin: [0, 0, 22, 0] }).children(
        h.row.style({ gap: 18 }).children(
          h.view
            .style({ basis: 1, grow: 1, gap: 4 })
            .children(tag("CNPJ", brand.cnpj), tag("SEDE", brand.address)),
          h.view
            .style({ basis: 1, grow: 1, gap: 4 })
            .children(
              tag("MAIL", brand.contact?.email),
              tag("FONE", brand.contact?.phone),
              tag("SITE", brand.contact?.site),
            ),
        ),
      ),
      Foot(h, brand, MONO, { background: ink.primary, height: 1 }),
    ],
  };
};

const figure = <M>(h: H<M>, brand: Brand): Frame<M> => {
  const ink = inks(brand);
  const plate = (size: number, gap: number, rows: number, lit: ReadonlyArray<number>) => {
    const step = size + gap;
    const cells: VectorShape[] = [];
    for (let row = 0; row < rows; row += 1)
      for (let column = 0; column < 12; column += 1) {
        const index = row * 12 + column;
        const slot = lit.indexOf(index);
        cells.push({
          kind: "rect",
          origin: [column * step + 0.25, row * step + 0.25],
          size: [size, size],
          paint:
            slot === 0
              ? { fill: ink.primary }
              : slot === 1
                ? { fill: ink.second }
                : { stroke: mixColor(BLACK, WHITE, 0.62), strokeWidth: 0.5 },
        });
      }
    return cells;
  };
  const size = 20;
  const gap = 3.4;
  const wide = 12 * (size + gap) - gap + 0.5;
  const caption = { ...MONO, fontSize: 7, color: "muted", letterSpacing: 0.3 } satisfies Style;
  return {
    margins: [84, SIDE, 34, SIDE],
    firstMargins: [262, SIDE, 34, SIDE],
    bands: [
      h.firstBackground(
        h.layer(
          Lines(h, at(SIDE, 44, wide, 4 * (size + gap)), plate(size, gap, 4, [14, 31])),
          flat(h, at(SIDE + 0.25 + 9 * (size + gap), 44.25, size, size), ink.primary, size / 8),
          h.text
            .style({ ...put(SIDE, 144, wide), ...caption })
            .children(`[ fig. 1 — ${brief(brand.name).toLocaleLowerCase("pt-BR")} ]`),
          h.view
            .style({ ...put(SIDE + wide + 16, 44, INNER - wide - 16), gap: 2 })
            .children(
              brand.logo === undefined
                ? undefined
                : Logo(h, brand.logo, INNER - wide - 16, 34, { margin: [0, 0, 8, 0] }),
              Cnpj(h, brand, { ...MONO, color: "ink", fontWeight: 700 }),
              ...ContactLines(h, brand, MONO),
            ),
          Title(h, brand, 44, INNER, {
            ...put(SIDE, 172, INNER),
            family: "Geist",
            fontWeight: 500,
            letterSpacing: -1.5,
            lineHeight: 1.02,
          }),
          Tagline(h, brand, { ...put(SIDE, 226, INNER), fontSize: 9.5 }),
          Bar(h, { ...at(SIDE, 246, INNER, 0.6), background: "ink" }),
        ),
      ),
      h.background(
        h.layer(
          Lines(h, at(SIDE, 40, 140, 10), plate(8, 2.4, 1, [3, 8])),
          h.text
            .style({ ...put(SIDE + 136, 40.5, INNER - 136), ...caption, textAlign: "right" })
            .children("[ fig. ", h.pageNumber, " — ", brief(brand.name).toLocaleLowerCase("pt-BR"), " ]"),
          Bar(h, { ...at(SIDE, 60, INNER, 0.6), background: "ink" }),
        ),
      ),
      h.firstHeader
        .style({ margin: [0, 0, 22, 0] })
        .children(Address(h, brand, MONO)),
      Foot(h, brand, MONO, { background: "ink", height: 0.6 }),
    ],
  };
};

const window = <M>(h: H<M>, brand: Brand): Frame<M> => {
  const bar = 26;
  const status = 46;
  const scroll = 13;
  const chrome = (): VectorShape[] => [
    { kind: "rect", origin: [0.5, 0.5], size: [FULL - 1, PAGE - 1], paint: { stroke: BLACK, strokeWidth: 1 } },
    {
      kind: "path",
      paint: { stroke: BLACK, strokeWidth: 1 },
      segments: [
        ...Array.from({ length: 6 }, (_, line): PathSegment[] => [
          { kind: "move", to: [30, 5.5 + line * 3] },
          { kind: "line", to: [FULL - 8, 5.5 + line * 3] },
        ]).flat(),
        { kind: "move", to: [0, bar] },
        { kind: "line", to: [FULL, bar] },
        { kind: "move", to: [0, PAGE - status] },
        { kind: "line", to: [FULL, PAGE - status] },
        { kind: "move", to: [FULL - scroll, bar] },
        { kind: "line", to: [FULL - scroll, PAGE - status] },
      ],
    },
    { kind: "rect", origin: [9, 7], size: [12, 12], paint: { fill: WHITE, stroke: BLACK, strokeWidth: 1 } },
    {
      kind: "rect",
      origin: [FULL - scroll + 2.5, bar + 40],
      size: [scroll - 5, 64],
      paint: { fill: WHITE, stroke: BLACK, strokeWidth: 1 },
    },
  ];
  const frame = [
    flat(h, at(WIDE - EDGE - scroll, EDGE + bar, scroll - 0.5, PAGE - bar - status), BLACK, 1.5),
    Lines(h, at(EDGE, EDGE, FULL, PAGE), chrome()),
    h.view
      .style({ ...at(EDGE + 40, EDGE + 3, FULL - 80, bar - 6), justify: "center", align: "center" })
      .children(
        h.view
          .style({ background: WHITE, padding: [3, 10, 3, 10] })
          .children(
            h.text
              .style({ family: "Geist", fontSize: 9.5, fontWeight: 700, color: "ink", lineHeight: 1 })
              .children(brief(brand.name)),
          ),
      ),
  ];
  const right = SIDE + scroll;
  const width = WIDE - SIDE - right;
  return {
    margins: [EDGE + bar + 24, right, EDGE + 8, SIDE],
    firstMargins: [EDGE + bar + 138, right, EDGE + 8, SIDE],
    bands: [
      h.firstBackground(
        h.layer(
          ...frame,
          Title(h, brand, 38, width - (brand.logo === undefined ? 0 : 140), {
            ...put(SIDE, EDGE + bar + 24, width - (brand.logo === undefined ? 0 : 140)),
            family: "Geist",
            letterSpacing: -1.2,
          }),
          Tagline(h, brand, { ...put(SIDE, EDGE + bar + 74, width - 140), ...MONO, fontSize: 8 }),
          Plate(h, brand, WIDE - right - 124, EDGE + bar + 26, 124, 40),
          Bar(h, { ...at(EDGE, EDGE + bar + 100, FULL - scroll, 1), background: BLACK }),
          flat(h, at(EDGE + 1, EDGE + bar + 101, FULL - scroll - 1, 4.5), BLACK, 1.5),
          Bar(h, { ...at(EDGE, EDGE + bar + 105.5, FULL - scroll, 1), background: BLACK }),
        ),
      ),
      h.background(h.layer(...frame)),
      h.firstHeader.style({ margin: [0, 0, 22, 0] }).children(Meta(h, brand, {}, MONO)),
      h.footer
        .style({ margin: [16, right - SIDE - scroll, 0, 0], height: status - 12, ...MONO })
        .children(Footer(h, brand)),
    ],
  };
};

const tractor = <M>(h: H<M>, brand: Brand): Frame<M> => {
  const ink = inks(brand);
  const strip = 23;
  const grey = mixColor(BLACK, WHITE, 0.55);
  const feed = (): VectorShape[] => [
    ...[strip, FULL - strip].map(
      (x): VectorShape => ({
        kind: "path",
        paint: { stroke: grey, strokeWidth: 0.5, dash: [3, 2.2] },
        segments: [
          { kind: "move", to: [x, 0] },
          { kind: "line", to: [x, PAGE] },
        ],
      }),
    ),
    ...Array.from({ length: Math.floor((PAGE - 18) / 36) + 1 }, (_, hole) =>
      [strip / 2, FULL - strip / 2].map(
        (x): VectorShape => ({
          kind: "ellipse",
          center: [x, 18 + hole * 36],
          radius: 5.6,
          paint: { stroke: grey, strokeWidth: 0.6 },
        }),
      ),
    ).flat(),
  ];
  const sides = Lines(h, at(EDGE, EDGE, FULL, PAGE), feed());
  const pitch = 2.5;
  return {
    margins: [84, SIDE, 34, SIDE],
    firstMargins: [176, SIDE, 34, SIDE],
    bands: [
      h.firstBackground(
        h.layer(
          sides,
          Mosaic(h, at(SIDE, 42, INNER - (brand.logo === undefined ? 0 : 150), 70), {
            source: {
              kind: "text",
              text: upper(brief(brand.name)),
              family: "Geist",
              fontWeight: 700,
            },
            marks: { kind: "dots" },
            palette: [ink.deep],
            size: pitch * 0.92,
            pitch: [pitch, pitch],
            contrast: 1.2,
          }),
          Plate(h, brand, WIDE - SIDE - 130, 54, 130, 44),
          h.text
            .style({
              ...put(SIDE, 126, INNER),
              ...MONO,
              fontSize: 9,
              fontWeight: 700,
              letterSpacing: 0.6,
              color: "ink",
              fitSingleLine: true,
              fitMinScale: 0.5,
            })
            .children(upper(brand.name)),
          Lines(h, at(SIDE, 148, INNER, 4), [dotted(INNER, ink.deep, 1.7, pitch)]),
          Lines(h, at(SIDE, 153, INNER, 4), [dotted(INNER, ink.deep, 1.7, pitch)]),
        ),
      ),
      h.background(
        h.layer(
          sides,
          Running(h, brand, { ...put(SIDE, 46, INNER), ...MONO, color: "ink" }),
          Lines(h, at(SIDE, 60, INNER, 4), [dotted(INNER, ink.deep, 1.7, pitch)]),
        ),
      ),
      h.firstHeader.style({ margin: [0, 0, 22, 0] }).children(Meta(h, brand, {}, MONO)),
      h.footer
        .style({ margin: [14, 0, 0, 0], ...MONO })
        .children(
          Lines(h, { width: INNER, height: 4, margin: [0, 0, 7, 0] }, [
            dotted(INNER, ink.deep, 1.7, pitch),
          ]),
          Footer(h, brand),
        ),
    ],
  };
};

export const ArtDesign = Schema.Literals([
  "chapada",
  "nocturne",
  "riso",
  "bitmap",
  "editorial",
  "emblem",
  "glyphband",
  "command",
  "datasheet",
  "scanline",
  "figure",
  "window",
  "tractor",
  "blocks",
  "horizon",
  "swiss",
  "topography",
  "waves",
  "blueprint",
]);
export type ArtDesign = typeof ArtDesign.Type;

export const PhotoDesign = Schema.Literals(["chapada", "riso", "bitmap", "editorial", "emblem"]);
export type PhotoDesign = typeof PhotoDesign.Type;

export const artFrame = <M>(h: H<M>, design: ArtDesign, brand: Brand, artwork: Artwork): Frame<M> =>
  Match.value(design).pipe(
    Match.when("chapada", () => chapada(h, brand, artwork)),
    Match.when("nocturne", () => nocturne(h, brand)),
    Match.when("riso", () => riso(h, brand, artwork)),
    Match.when("bitmap", () => bitmap(h, brand, artwork)),
    Match.when("editorial", () => editorial(h, brand, artwork)),
    Match.when("emblem", () => emblem(h, brand, artwork)),
    Match.when("glyphband", () => glyphband(h, brand)),
    Match.when("command", () => command(h, brand)),
    Match.when("datasheet", () => datasheet(h, brand)),
    Match.when("scanline", () => scanline(h, brand)),
    Match.when("figure", () => figure(h, brand)),
    Match.when("window", () => window(h, brand)),
    Match.when("tractor", () => tractor(h, brand)),
    Match.when("blocks", () => blocks(h, brand)),
    Match.when("horizon", () => horizon(h, brand)),
    Match.when("swiss", () => swiss(h, brand)),
    Match.when("topography", () => topography(h, brand)),
    Match.when("waves", () => waves(h, brand)),
    Match.when("blueprint", () => blueprint(h, brand)),
    Match.exhaustive,
  );
