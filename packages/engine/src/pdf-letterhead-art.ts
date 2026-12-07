import { Match, Schema } from "effect";
import { ContourLines, DotGrid, fractalNoise, HalftoneDots } from "./compose.js";
import type { DitherArt, DitherSource, Style, VectorShape } from "./compose.js";
import { brandHeading, brandPrimary, contrastRatio, mixColor, textOn } from "./letterheads.js";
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
  Monogram,
  Name,
  Note,
  PageOf,
  Running,
  Tagline,
  upper,
  WHITE,
} from "./pdf-letterhead-parts.js";
import type { Frame } from "./pdf-letterhead-parts.js";
import type { H } from "./pdf-ui.js";

const WIDE = 595.28;
const TALL = 841.89;
const BLACK = "#000000";
const SIDE = 56;

const at = (x: number, y: number, width: number, height: number): Style => ({
  width,
  height,
  margin: [y, 0, 0, x],
});

const Art = <M>(h: H<M>, box: Style, art: DitherArt) => h.dither.style(box).art(art);

const Lines = <M>(h: H<M>, box: Style, shapes: ReadonlyArray<VectorShape>) =>
  h.drawing.style(box).shapes(shapes);

const Mark = <M>(h: H<M>, brand: Brand, fill: string, size = 44) =>
  brand.logo === undefined
    ? Monogram(
        h,
        brand,
        size,
        { background: fill, borderRadius: 3 },
        { color: textOn(fill, "#1b2226").strong },
      )
    : Logo(h, brand.logo, size * 3.3, size * 1.15);

const Identity = <M>(h: H<M>, brand: Brand, fill: string, size: number, style: Style = {}) =>
  h.row
    .style({ gap: 16, align: "center", ...style })
    .children(
      Mark(h, brand, fill),
      h.view.style({ gap: 3, basis: 1, grow: 1 }).children(Name(h, brand, size), Tagline(h, brand)),
    );

const Continuation = <M>(h: H<M>, brand: Brand, bottom = 26) =>
  h.header
    .style({ gap: 8, margin: [0, 0, bottom, 0] })
    .children(
      h.row
        .style({ gap: 10, align: "center" })
        .children(
          Bar(h, { background: "accent", width: 14, height: 2, shrink: 0 }),
          Running(h, brand, { basis: 1, grow: 1 }),
        ),
      Hairline(h),
    );

const PlainFooter = <M>(h: H<M>, brand: Brand) =>
  h.footer
    .style({ margin: [14, 0, 0, 0] })
    .children(Hairline(h, { margin: [0, 0, 8, 0] }), Footer(h, brand));

const meridian = <M>(h: H<M>, brand: Brand): Frame<M> => {
  const primary = brandPrimary(brand);
  const corner = (width: number, height: number) =>
    Art(h, at(WIDE - width, 0, width, height), {
      source: { kind: "linear", angle: 135 },
      palette: [primary, WHITE],
      cell: 1.5,
      gamma: 0.5,
      knockout: true,
    });
  return {
    margins: [40, SIDE, 34, SIDE],
    firstMargins: [46, SIDE, 34, SIDE],
    bands: [
      h.firstBackground(h.layer(corner(168, 100))),
      h.background(h.layer(corner(96, 46))),
      h.firstHeader
        .style({ gap: 14, margin: [0, 0, 30, 0] })
        .children(
          h.view.style({ maxWidth: 330 }).children(Identity(h, brand, primary, 18)),
          h.row
            .style({ gap: 12, align: "center", margin: [8, 0, 0, 0] })
            .children(
              Bar(h, { background: "accent", width: 26, height: 2, shrink: 0 }),
              Cnpj(h, brand, { color: "ink", fontWeight: 500, shrink: 0 }),
              h.view
                .style({ basis: 1, grow: 1 })
                .children(Contacts(h, brand, { textAlign: "right" })),
            ),
          Hairline(h),
        ),
      Continuation(h, brand),
      PlainFooter(h, brand),
    ],
  };
};

const chapada = <M>(h: H<M>, brand: Brand, artwork?: Uint8Array): Frame<M> => {
  const primary = brandPrimary(brand);
  const dark = mixColor(primary, BLACK, 0.62);
  const sun = brand.colors?.secondary ?? "#f66013";
  const source: DitherSource =
    artwork === undefined
      ? {
          kind: "ridges",
          seed: 7,
          layers: 4,
          sky: 0.26,
          light: 1,
          horizon: 0.5,
          relief: 0.62,
          mesa: 1,
        }
      : { kind: "image", bytes: artwork, fit: "cover" };
  return {
    margins: [44, SIDE, 34, SIDE],
    firstMargins: [156, SIDE, 34, SIDE],
    bands: [
      h.firstBackground(
        h.layer(
          Art(h, at(0, 0, WIDE, 142), {
            source,
            palette: [dark, primary, sun, WHITE],
            method: artwork === undefined ? "blueNoise" : "floydSteinberg",
            cell: 1.3,
            fade: { from: 0.6, to: 0.98 },
          }),
        ),
      ),
      h.background(
        h.layer(
          Art(h, at(0, 0, WIDE, 26), {
            source: { kind: "linear" },
            palette: [primary, WHITE],
            cell: 1.3,
            gamma: 0.7,
            knockout: true,
          }),
        ),
      ),
      h.firstHeader
        .style({ gap: 12, margin: [0, 0, 28, 0] })
        .children(
          Identity(h, brand, primary, 18),
          h.row
            .style({ gap: 12, align: "center", margin: [6, 0, 0, 0] })
            .children(
              Bar(h, { background: sun, width: 26, height: 2, shrink: 0 }),
              Cnpj(h, brand, { color: "ink", fontWeight: 500, shrink: 0 }),
              h.view
                .style({ basis: 1, grow: 1 })
                .children(Contacts(h, brand, { textAlign: "right" })),
            ),
          Hairline(h),
        ),
      Continuation(h, brand),
      PlainFooter(h, brand),
    ],
  };
};

const horizon = <M>(h: H<M>, brand: Brand): Frame<M> => {
  const primary = brandPrimary(brand);
  return {
    margins: [42, SIDE, 84, SIDE],
    bands: [
      h.background(
        h.layer(
          Art(h, at(0, TALL - 66, WIDE, 66), {
            source: { kind: "linear", angle: 270 },
            method: "bayer4",
            palette: [primary, WHITE],
            cell: 2.2,
            gamma: 0.8,
            knockout: true,
          }),
        ),
      ),
      h.firstHeader
        .style({ gap: 14, margin: [0, 0, 30, 0] })
        .children(
          h.row
            .style({ gap: 20, align: "center" })
            .children(
              h.view.style({ basis: 1, grow: 1 }).children(Identity(h, brand, primary, 18)),
              h.view
                .style({ width: 160, shrink: 0 })
                .children(...ContactLines(h, brand, { textAlign: "right" })),
            ),
          Bar(h, { background: "accent", height: 1.5 }),
        ),
      Continuation(h, brand),
      h.footer
        .style({ margin: [14, 0, 0, 0] })
        .children(
          h.row
            .style({ gap: 16, align: "end" })
            .children(
              h.view.style({ basis: 1, grow: 1 }).children(Legal(h, brand), Address(h, brand)),
              h.view
                .style({ width: 90, shrink: 0 })
                .children(PageOf(h, { textAlign: "right", color: "ink" })),
            ),
        ),
    ],
  };
};

const halftone = <M>(h: H<M>, brand: Brand): Frame<M> => {
  const primary = brandPrimary(brand);
  const dots = (width: number, height: number, spacing: number) =>
    Lines(
      h,
      at(WIDE - width, 0, width, height),
      HalftoneDots({
        size: [width, height],
        spacing,
        angle: 30,
        color: primary,
        maxRadius: spacing * 0.56,
        tone: (x, y) => Math.max(0, 1.04 - Math.hypot(1 - x, y * 0.9) * 1.22) ** 1.5,
      }),
    );
  return {
    margins: [42, SIDE, 34, SIDE],
    firstMargins: [52, SIDE, 34, SIDE],
    bands: [
      h.firstBackground(h.layer(dots(270, 216, 8.5))),
      h.background(h.layer(dots(120, 90, 7))),
      h.firstHeader
        .style({ gap: 10, margin: [0, 0, 34, 0], maxWidth: 330 })
        .children(
          brand.logo === undefined ? undefined : Logo(h, brand.logo, 150, 46),
          Name(h, brand, 23, { lineHeight: 1.08 }),
          Bar(h, { background: primary, width: 44, height: 4 }),
          Tagline(h, brand, { fontSize: 9 }),
          h.view
            .style({ margin: [6, 0, 0, 0] })
            .children(Cnpj(h, brand, { color: "ink", fontWeight: 500 }), Contacts(h, brand)),
        ),
      Continuation(h, brand),
      PlainFooter(h, brand),
    ],
  };
};

const swiss = <M>(h: H<M>, brand: Brand): Frame<M> => {
  const primary = brandPrimary(brand);
  const family = brand.typography?.heading ?? "Geist";
  const column = (
    grow: number,
    ...children: ReadonlyArray<ReturnType<typeof Note<M>> | undefined>
  ) =>
    h.view
      .style({
        basis: 1,
        grow,
        gap: 1,
        borderTopWidth: 1,
        borderColor: "ink",
        padding: [6, 0, 0, 0],
      })
      .children(...children);
  return {
    margins: [44, SIDE, 36, SIDE],
    firstMargins: [56, SIDE, 36, SIDE],
    bands: [
      h.firstHeader.style({ gap: 26, margin: [0, 0, 36, 0] }).children(
        h.row.style({ gap: 14, align: "start" }).children(
          Bar(h, {
            background: primary,
            width: 17,
            height: 17,
            shrink: 0,
            margin: [5, 0, 0, 0],
          }),
          Name(h, brand, 27, { family, lineHeight: 1.04, basis: 1, grow: 1 }),
          brand.logo === undefined ? undefined : Logo(h, brand.logo, 110, 40),
        ),
        h.row
          .style({ gap: 18, align: "start" })
          .children(
            column(
              1.2,
              Cnpj(h, brand, { color: "ink", fontWeight: 600 }),
              brand.tagline === undefined ? undefined : Note(h).children(brand.tagline),
            ),
            column(1.2, Address(h, brand)),
            column(1, ...ContactLines(h, brand)),
          ),
      ),
      h.header.style({ margin: [0, 0, 28, 0] }).children(
        h.row
          .style({
            gap: 10,
            align: "center",
            borderBottomWidth: 1,
            borderColor: "ink",
            padding: [0, 0, 7, 0],
          })
          .children(
            Bar(h, { background: primary, width: 8, height: 8, shrink: 0 }),
            h.text
              .style({ family, fontSize: 8.5, fontWeight: 700, color: "ink", basis: 1, grow: 1 })
              .children(brand.name),
          ),
      ),
      h.footer.style({ margin: [14, 0, 0, 0] }).children(
        h.row
          .style({
            gap: 16,
            align: "start",
            borderTopWidth: 1,
            borderColor: "ink",
            padding: [7, 0, 0, 0],
          })
          .children(
            h.view
              .style({ width: 90, shrink: 0 })
              .children(PageOf(h, { color: "ink", fontWeight: 600 })),
            h.view
              .style({ basis: 1, grow: 1 })
              .children(
                Legal(h, brand, { textAlign: "right" }),
                Address(h, brand, { textAlign: "right" }),
              ),
          ),
      ),
    ],
  };
};

const masthead = <M>(h: H<M>, brand: Brand): Frame<M> => ({
  margins: [40, SIDE, 34, SIDE],
  firstMargins: [44, SIDE, 34, SIDE],
  bands: [
    h.firstHeader.style({ gap: 0, margin: [0, 0, 34, 0] }).children(
      Bar(h, { background: "ink", height: 5 }),
      h.text
        .style({
          family: brandHeading(brand),
          fontSize: Math.max(15, Math.min(42, 700 / brand.name.length)),
          fontWeight: 700,
          lineHeight: 1.08,
          color: "ink",
          margin: [11, 0, 9, 0],
        })
        .children(upper(brand.name)),
      Bar(h, { background: "ink", height: 1 }),
      h.row.style({ gap: 16, align: "center", padding: [7, 0, 7, 0] }).children(
        h.view
          .style({ basis: 1, grow: 1 })
          .children(Tagline(h, brand, { color: "ink", fontWeight: 500, fontSize: 8.5 })),
        Cnpj(h, brand, {
          color: "ink",
          fontWeight: 600,
          textAlign: "right",
          width: 150,
          shrink: 0,
        }),
      ),
      Hairline(h),
      h.view.style({ padding: [6, 0, 0, 0] }).children(Contacts(h, brand)),
    ),
    h.header
      .style({ gap: 6, margin: [0, 0, 26, 0] })
      .children(
        Bar(h, { background: "ink", height: 3 }),
        Running(h, brand, { color: "ink", fontWeight: 700 }),
        Bar(h, { background: "ink", height: 0.75 }),
      ),
    h.footer
      .style({ margin: [14, 0, 0, 0] })
      .children(
        Bar(h, { background: "ink", height: 1, margin: [0, 0, 7, 0] }),
        Footer(h, brand, { color: "ink", fontWeight: 600 }),
      ),
  ],
});

const chancery = <M>(h: H<M>, brand: Brand): Frame<M> => {
  const line = mixColor(brandPrimary(brand), WHITE, 0.55);
  const frame = (inset: number, width: number): VectorShape => ({
    kind: "rect",
    origin: [inset, inset],
    size: [WIDE - inset * 2, TALL - inset * 2],
    paint: { stroke: line, strokeWidth: width },
  });
  const Double = (margin: Style["margin"]) =>
    h.view
      .style({ gap: 1.6, width: 132, margin })
      .children(
        Bar(h, { background: "accent", height: 0.9 }),
        Bar(h, { background: "accent", height: 0.3 }),
      );
  return {
    margins: [58, 78, 52, 78],
    firstMargins: [62, 78, 52, 78],
    bands: [
      h.background(h.layer(Lines(h, at(0, 0, WIDE, TALL), [frame(24, 0.9), frame(28.5, 0.3)]))),
      h.firstHeader.style({ gap: 9, align: "center", margin: [0, 0, 34, 0] }).children(
        brand.logo === undefined
          ? Monogram(
              h,
              brand,
              48,
              { borderRadius: 24, borderColor: "accent", borderWidth: 0.9 },
              { color: "accent", fontWeight: 600 },
            )
          : Logo(h, brand.logo, 170, 54),
        h.text
          .style({
            family: brandHeading(brand),
            fontSize: brand.name.length > 70 ? 9.5 : 12.5,
            fontWeight: 600,
            letterSpacing: 2.2,
            lineHeight: 1.3,
            color: "ink",
            textAlign: "center",
            maxWidth: 400,
            margin: [4, 0, 0, 0],
          })
          .children(upper(brand.name)),
        Double([2, 0, 2, 0]),
        Tagline(h, brand, { textAlign: "center", fontSize: 8 }),
      ),
      h.header
        .style({ gap: 7, align: "center", margin: [0, 0, 28, 0] })
        .children(Running(h, brand, { textAlign: "center" }), Double(0)),
      h.footer
        .style({ gap: 1, align: "center", margin: [14, 0, 0, 0] })
        .children(
          Double([0, 0, 7, 0]),
          Legal(h, brand, { textAlign: "center" }),
          Address(h, brand, { textAlign: "center" }),
          Contacts(h, brand, { textAlign: "center" }),
          PageOf(h, { textAlign: "center", margin: [4, 0, 0, 0] }),
        ),
    ],
  };
};

const monochrome = <M>(h: H<M>, brand: Brand): Frame<M> => {
  const night = "#111315";
  const soft = "#b9bec4";
  const primary = brandPrimary(brand);
  const accent =
    contrastRatio(primary, night) >= 2.2 ? primary : (brand.colors?.secondary ?? WHITE);
  const family = brand.typography?.heading ?? "Geist";
  const block = (height: number, cell: number) => [
    Bar(h, { ...at(0, 0, WIDE, height), background: night }),
    Art(h, at(0, height, WIDE, cell * 8), {
      source: { kind: "linear" },
      method: "bayer4",
      palette: [night, WHITE],
      cell,
      knockout: true,
    }),
  ];
  const data = { family: "Plex Mono", fontSize: 7.5, lineHeight: 1.5 } satisfies Style;
  return {
    margins: [7, SIDE, 34, SIDE],
    firstMargins: [34, SIDE, 34, SIDE],
    bands: [
      h.firstBackground(h.layer(...block(116, 2.5))),
      h.background(h.layer(...block(22, 1.5))),
      h.firstHeader
        .style({ gap: 8, margin: [0, 0, 62, 0], height: 82 })
        .children(
          h.row
            .style({ gap: 12, align: "center" })
            .children(
              Bar(h, { background: accent, width: 10, height: 10, shrink: 0 }),
              Name(h, brand, 20, { family, color: WHITE, lineHeight: 1.1, basis: 1, grow: 1 }),
            ),
          h.text
            .style({ ...data, color: soft })
            .children(
              [brand.cnpj === undefined ? undefined : `CNPJ ${brand.cnpj}`, brand.tagline]
                .filter((value) => value !== undefined)
                .join("  /  "),
            ),
        ),
      h.header
        .style({ margin: [0, 0, 38, 0] })
        .children(
          h.text
            .style({ family, fontSize: 7.5, fontWeight: 600, letterSpacing: 1.2, color: WHITE })
            .children(upper(brand.name)),
        ),
      h.footer.style({ margin: [14, 0, 0, 0] }).children(
        h.row
          .style({
            gap: 16,
            align: "start",
            borderTopWidth: 0.75,
            borderColor: "ink",
            padding: [7, 0, 0, 0],
          })
          .children(
            h.view
              .style({ basis: 1, grow: 1 })
              .children(
                Legal(h, brand, data),
                Address(h, brand, data),
                Contacts(h, brand, data, "  /  "),
              ),
            h.view
              .style({ width: 110, shrink: 0 })
              .children(PageOf(h, { ...data, color: "ink", fontWeight: 600, textAlign: "right" })),
          ),
      ),
    ],
  };
};

const topography = <M>(h: H<M>, brand: Brand): Frame<M> => {
  const primary = brandPrimary(brand);
  const hill = (width: number, height: number, levels: number) =>
    Lines(
      h,
      at(WIDE - width, 0, width, height),
      ContourLines({
        size: [width, height],
        color: mixColor(primary, WHITE, 0.4),
        levels,
        step: 6,
        width: 0.5,
        field: (x, y) =>
          Math.min(
            1,
            Math.hypot((width - x) / width, y / height) * 0.92 +
              fractalNoise(x / 70, y / 70, 5, 3) * 0.42,
          ),
      }),
    );
  return {
    margins: [42, SIDE, 34, SIDE],
    firstMargins: [50, SIDE, 34, SIDE],
    bands: [
      h.firstBackground(h.layer(hill(290, 230, 12))),
      h.background(h.layer(hill(150, 100, 7))),
      h.firstHeader
        .style({ gap: 14, margin: [0, 0, 32, 0] })
        .children(
          h.view.style({ maxWidth: 320 }).children(Identity(h, brand, primary, 18)),
          h.view
            .style({ maxWidth: 300, gap: 1, margin: [4, 0, 0, 0] })
            .children(
              Cnpj(h, brand, { color: "ink", fontWeight: 500 }),
              Address(h, brand),
              Contacts(h, brand),
            ),
          Hairline(h, { margin: [4, 0, 0, 0] }),
        ),
      Continuation(h, brand),
      PlainFooter(h, brand),
    ],
  };
};

const grain = <M>(h: H<M>, brand: Brand): Frame<M> => {
  const primary = brandPrimary(brand);
  const rail = 38;
  const left = rail + 40;
  return {
    margins: [42, SIDE, 34, left],
    firstMargins: [50, SIDE, 34, left],
    bands: [
      h.background(
        h.layer(
          Art(h, at(0, 0, rail, TALL), {
            source: { kind: "noise", seed: 11, scale: 46, octaves: 4 },
            palette: [mixColor(primary, BLACK, 0.55), primary, mixColor(primary, WHITE, 0.35)],
            cell: 1.3,
            contrast: 1.4,
          }),
        ),
      ),
      h.firstHeader
        .style({ gap: 12, margin: [0, 0, 32, 0] })
        .children(
          h.row
            .style({ gap: 20, align: "center" })
            .children(
              h.view.style({ basis: 1, grow: 1 }).children(Identity(h, brand, primary, 18)),
              h.view
                .style({ width: 150, shrink: 0 })
                .children(...ContactLines(h, brand, { textAlign: "right" })),
            ),
          Hairline(h),
        ),
      Continuation(h, brand),
      PlainFooter(h, brand),
    ],
  };
};

const blueprint = <M>(h: H<M>, brand: Brand): Frame<M> => {
  const primary = brandPrimary(brand);
  const cell = (
    width: number | undefined,
    ...children: ReadonlyArray<ReturnType<typeof Note<M>> | undefined>
  ) =>
    h.view
      .style({
        ...(width === undefined ? { basis: 1, grow: 1 } : { width, shrink: 0 }),
        gap: 1,
        justify: "center",
        borderLeftWidth: 0.75,
        borderColor: "accent",
        padding: [6, 10, 6, 10],
      })
      .children(...children);
  return {
    margins: [42, SIDE, 34, SIDE],
    firstMargins: [46, SIDE, 34, SIDE],
    bands: [
      h.firstBackground(
        h.layer(
          Lines(
            h,
            at(0, 0, WIDE, 170),
            DotGrid({
              size: [WIDE, 170],
              spacing: 10,
              radius: 0.8,
              color: mixColor(primary, WHITE, 0.3),
            }),
          ),
        ),
      ),
      h.firstHeader.style({ margin: [0, 0, 34, 0] }).children(
        h.row
          .style({
            background: WHITE,
            borderWidth: 0.75,
            borderColor: "accent",
            align: "stretch",
          })
          .children(
            h.view
              .style({ width: 216, shrink: 0, gap: 8, padding: [12, 12, 12, 12] })
              .children(
                Mark(h, brand, primary, 36),
                h.view.style({ gap: 2 }).children(Name(h, brand, 13), Tagline(h, brand)),
              ),
            cell(132, Cnpj(h, brand, { color: "ink", fontWeight: 600 }), Address(h, brand)),
            cell(132, ...ContactLines(h, brand)),
          ),
      ),
      Continuation(h, brand),
      h.footer.style({ margin: [14, 0, 0, 0] }).children(
        h.row
          .style({
            borderTopWidth: 0.75,
            borderColor: "accent",
            align: "stretch",
            gap: 0,
          })
          .children(
            h.view
              .style({ basis: 1, grow: 1, padding: [6, 10, 0, 0] })
              .children(Legal(h, brand), Address(h, brand)),
            cell(118, PageOf(h, { color: "ink", textAlign: "right" })),
          ),
      ),
    ],
  };
};

export const ArtDesign = Schema.Literals([
  "meridian",
  "chapada",
  "horizon",
  "halftone",
  "swiss",
  "masthead",
  "chancery",
  "monochrome",
  "topography",
  "grain",
  "blueprint",
]);
export type ArtDesign = typeof ArtDesign.Type;

export const artFrame = <M>(
  h: H<M>,
  design: ArtDesign,
  brand: Brand,
  artwork: Uint8Array | undefined,
): Frame<M> =>
  Match.value(design).pipe(
    Match.when("meridian", () => meridian(h, brand)),
    Match.when("chapada", () => chapada(h, brand, artwork)),
    Match.when("horizon", () => horizon(h, brand)),
    Match.when("halftone", () => halftone(h, brand)),
    Match.when("swiss", () => swiss(h, brand)),
    Match.when("masthead", () => masthead(h, brand)),
    Match.when("chancery", () => chancery(h, brand)),
    Match.when("monochrome", () => monochrome(h, brand)),
    Match.when("topography", () => topography(h, brand)),
    Match.when("grain", () => grain(h, brand)),
    Match.when("blueprint", () => blueprint(h, brand)),
    Match.exhaustive,
  );
