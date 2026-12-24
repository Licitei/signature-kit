import { Array as Arr, Match, Schema } from "effect";
import { LineGrid, RadialGradient, RectShape, RegistrationMarks } from "./compose.js";
import type { ComposeNode, ComposePage, PrintSafe, Style, Theme } from "./compose.js";
import {
  LetterheadDesign,
  brandHeading,
  brandPrimary,
  brandSecondary,
  brandTint,
  brandTheme,
  contactLinks,
  initials,
  legalLine,
  mixColor,
  textOn,
} from "./letterheads.js";
import type { Brand, BrandPhoto, ClassicDesign, CustomImageLetterhead } from "./letterheads.js";
import {
  WHITE,
  WIDE,
  TALL,
  SIDE,
  sheet,
  at,
  brief,
  Medallion,
  upper,
  centered,
  Note,
  Hairline,
  PageOf,
  ContactLines,
  Logo,
  Monogram,
  Name,
  Tagline,
  Legal,
  Address,
  Cnpj,
  Running,
  Footer,
  inks,
  noteStyle,
} from "./pdf-letterhead-parts.js";
import {
  ArtDesign,
  artFrame,
  artZone,
  customImageFrame,
  PhotoDesign,
} from "./letterheads/catalog.js";
import type { Frame } from "./pdf-letterhead-parts.js";
import { renderView } from "./pdf-ui.js";
import type { H } from "./pdf-ui.js";

import { RUBRIC_SIZE, stampColors, stampPresets } from "./stamp.js";
import type { StampConfig } from "./stamp.js";
import {
  RUBRIC_GAP,
  RubricStrip,
  rubricSource,
  signaturePanelHeight,
  stampSource,
} from "./pdf-stamps.js";
import type { SignaturePreview, StampSource } from "./pdf-stamps.js";
import type { PlacementZone, PlacementZoneKind } from "./placement.js";
import type { Signatory } from "./signatories.js";
import type { View } from "effect/ui";

export { ArtDesign, PhotoDesign, LetterheadDesign };
export type LetterheadLayout = (
  | CustomImageLetterhead
  | {
      readonly design: LetterheadDesign;
      readonly brand: Brand;
      readonly artwork?: Uint8Array | undefined;
      readonly highlights?: Uint8Array | undefined;
    }
) & {
  readonly preview?: SignaturePreview | undefined;
  readonly printSafe?: PrintSafe | undefined;
  readonly theme?: Theme | undefined;
  readonly style?: NonNullable<ComposePage["style"]> | undefined;
};

export const letterheadTheme = (layout: LetterheadLayout): Theme => ({
  ...(layout.brand === undefined ? {} : brandTheme(layout.brand)),
  ...layout.theme,
});

export type LetterheadProps = LetterheadLayout & {
  readonly signatories?: ReadonlyArray<Signatory> | undefined;
  readonly footer?: ComposeNode | ReadonlyArray<ComposeNode> | false | undefined;
};

export type LetterheadContentProps = LetterheadProps & {
  readonly body: ReadonlyArray<ComposeNode>;
  readonly beforeFooter?: ReadonlyArray<ComposeNode> | undefined;
};

type Edges4 = readonly [number, number, number, number];

const classicMargins: {
  readonly [Design in typeof ClassicDesign.Type]: {
    readonly margins: Edges4;
    readonly firstMargins?: Edges4;
  };
} = {
  classic: { margins: [40, 64, 34, 64], firstMargins: [46, 64, 34, 64] },
  topBand: { margins: [0, 56, 54, 56] },
  sideStripe: { margins: [40, 54, 32, 84], firstMargins: [52, 54, 32, 84] },
  minimal: { margins: [38, 60, 32, 60], firstMargins: [44, 60, 32, 60] },
  formal: { margins: [40, 64, 34, 64], firstMargins: [44, 64, 34, 64] },
  editorial: { margins: [42, 62, 36, 62], firstMargins: [50, 62, 36, 62] },
  ledger: { margins: [40, 56, 34, 56], firstMargins: [44, 56, 34, 56] },
  corner: { margins: [40, 58, 36, 58], firstMargins: [56, 58, 36, 58] },
  institutional: { margins: [40, 60, 36, 60], firstMargins: [48, 60, 36, 60] },
  photo: { margins: [0, 56, 54, 56] },
};

const footer = <M>(
  h: H<M>,
  strip: View.Input<M, never>,
  replacement: View.Input<M, never> | false | undefined,
) =>
  replacement === undefined
    ? {
        style: (style: Style) => ({
          children: (...content: ReadonlyArray<View.Input<M, never>>) =>
            h.footer.children(h.view.style(style).children(...content), strip),
        }),
        children: (...content: ReadonlyArray<View.Input<M, never>>) =>
          h.footer.children(...content, strip),
      }
    : {
        style: (_style: Style) => ({
          children: (..._content: ReadonlyArray<View.Input<M, never>>) =>
            h.footer.children(replacement === false ? undefined : replacement, strip),
        }),
        children: (..._content: ReadonlyArray<View.Input<M, never>>) =>
          h.footer.children(replacement === false ? undefined : replacement, strip),
      };
type Foot<M> = ReturnType<typeof footer<M>>;

const mono = { family: "Plex Mono", fontSize: 7.5 } satisfies Style;
const title = { family: "Geist", fontWeight: 600, letterSpacing: -0.65 } satisfies Style;

const wash = (width: number, height: number, x: number, color: string) =>
  RectShape([0, 0], [width, height], {
    blend: "multiply",
    fill: RadialGradient([x, 0], 1, [
      { offset: 0, color: mixColor(color, WHITE, 0.78) },
      { offset: 0.56, color: mixColor(color, WHITE, 0.94) },
      { offset: 1, color: WHITE },
    ]),
  });

const classic = <M>(h: H<M>, brand: Brand, foot: Foot<M>): Frame<M> => {
  const rule = h.row.children(
    Hairline(h, { width: 40, background: "accent" }),
    Hairline(h, { grow: 1, basis: 1 }),
  );
  return {
    ...classicMargins.classic,
    bands: [
      h.header
        .style({ gap: 10, margin: [0, 0, 28, 0] })
        .children(Running(h, brand, { color: "ink" }), Hairline(h)),
      h.firstHeader
        .style({ gap: 22, margin: [0, 0, 32, 0] })
        .children(
          h.row
            .style({ gap: 20, align: "center" })
            .children(
              brand.logo === undefined
                ? Monogram(
                    h,
                    brand,
                    40,
                    { background: "accent" },
                    { family: "Geist", color: WHITE, fontWeight: 600 },
                  )
                : Logo(h, brand.logo, 144, 40),
              h.view
                .style({ basis: 1, grow: 1, gap: 4 })
                .children(
                  Name(h, brand, 19, { fontWeight: 600, letterSpacing: -0.3 }),
                  Tagline(h, brand, { fontSize: 9 }),
                ),
            ),
          rule,
        ),
      foot.children(
        Hairline(h, { margin: [0, 0, 9, 0] }),
        Footer(h, brand, { ...mono, color: "ink" }),
      ),
    ],
  };
};

const topBand = <M>(h: H<M>, brand: Brand, foot: Foot<M>): Frame<M> => {
  const primary = brandPrimary(brand);
  const bar = h.shape.style({ background: primary, height: 4, width: WIDE });
  const heading = { ...brand, displayName: brief(brand) };
  return {
    ...classicMargins.topBand,
    bands: [
      h.background.children(bar),
      h.firstBackground.children(
        bar,
        h.drawing
          .style({ width: WIDE, height: 124 })
          .shapes([
            wash(WIDE, 124, 0.18, primary),
            wash(WIDE, 124, 0.92, brandSecondary(brand, 0.28)),
          ]),
      ),
      h.header
        .style({ margin: [22, 0, 26, 0] })
        .children(
          h.row
            .style({ align: "center" })
            .children(
              Running(h, heading, { color: "ink", basis: 1, grow: 1 }),
              Cnpj(h, brand, mono),
            ),
        ),
      h.firstHeader.style({ margin: [42, 0, 36, 0], gap: 24 }).children(
        h.row.style({ align: "center", gap: 16 }).children(
          brand.logo === undefined ? undefined : Logo(h, brand.logo, 108, 38),
          h.view
            .style({ basis: 1, grow: 1, gap: 5 })
            .children(
              Name(h, heading, 26, title),
              Tagline(h, brand, { fontSize: 9.5, color: "ink" }),
            ),
          brand.cnpj === undefined
            ? undefined
            : h.view
                .style({
                  background: brandTint(brand, 0.88),
                  width: 124,
                  borderRadius: 12,
                  padding: [5, 9, 5, 9],
                  shrink: 0,
                })
                .children(Cnpj(h, brand, { ...mono, color: "ink", textAlign: "center" })),
        ),
        Hairline(h),
      ),
      foot.children(
        Hairline(h, { margin: [0, 0, 8, 0] }),
        Footer(h, { ...brand, cnpj: undefined }, mono),
      ),
    ],
  };
};

const sideStripe = <M>(h: H<M>, brand: Brand, foot: Foot<M>): Frame<M> => {
  const fill = brandPrimary(brand);
  const on = textOn(fill, "#1b2226");
  const second = brand.colors?.secondary ?? mixColor(fill, WHITE, 0.55);
  const stripe = (width: number) =>
    h.row.style({ height: "100%" }).children(
      h.shape.style({ background: fill, width, height: "100%", shrink: 0 }),
      h.shape.style({
        background: second,
        width: 2.5,
        height: "100%",
        shrink: 0,
        margin: [0, 0, 0, 3],
      }),
    );
  return {
    ...classicMargins.sideStripe,
    bands: [
      h.background.children(stripe(14)),
      h.firstBackground.children(stripe(26)),
      h.header
        .style({ gap: 8, margin: [0, 0, 28, 0] })
        .children(
          h.row
            .style({ gap: 16, align: "center" })
            .children(
              Running(h, brand, { color: "accent", fontWeight: 700, basis: 1, grow: 1 }),
              Cnpj(h, brand, { textAlign: "right", width: 150, shrink: 0 }),
            ),
          Hairline(h),
        ),
      h.firstHeader
        .style({ margin: [0, 0, 30, 0] })
        .children(
          h.row
            .style({ gap: 18, align: "end" })
            .children(
              h.view
                .style({ gap: 4, basis: 1, grow: 1 })
                .children(
                  brand.logo === undefined
                    ? Monogram(h, brand, 42, { background: fill }, { color: on.strong })
                    : Logo(h, brand.logo, 170, 50),
                  Name(h, brand, 17, { lineHeight: 1.15, margin: [6, 0, 0, 0] }),
                  Tagline(h, brand, { color: "accent", fontSize: 9 }),
                ),
              h.view
                .style({ width: 150, shrink: 0 })
                .children(
                  Cnpj(h, brand, { color: "ink", textAlign: "right" }),
                  ...ContactLines(h, brand, { textAlign: "right" }),
                ),
            ),
          Hairline(h, { margin: [18, 0, 0, 0] }),
        ),
      foot.children(Footer(h, brand, { color: "accent", fontWeight: 500 })),
    ],
  };
};

const minimal = <M>(h: H<M>, brand: Brand, foot: Foot<M>): Frame<M> => ({
  ...classicMargins.minimal,
  bands: [
    h.header
      .style({ gap: 8, margin: [0, 0, 26, 0] })
      .children(
        h.row
          .style({ gap: 16, align: "center" })
          .children(
            h.text
              .style({ fontSize: 7.5, fontWeight: 500, color: "ink", basis: 1, grow: 1 })
              .children(brand.displayName ?? brand.name),
            h.view.style({ width: 90, shrink: 0 }).children(PageOf(h, { textAlign: "right" })),
          ),
        Hairline(h),
      ),
    h.firstHeader.style({ gap: 14, margin: [0, 0, 32, 0] }).children(
      h.row.style({ gap: 14, align: "start" }).children(
        brand.logo === undefined
          ? h.text
              .style({
                fontSize: 13,
                fontWeight: 700,
                letterSpacing: 1,
                color: "accent",
                lineHeight: 1,
                width: 34,
                shrink: 0,
              })
              .children(initials(brand.displayName ?? brand.name))
          : Logo(h, brand.logo, 96, 26),
        h.view
          .style({ gap: 1, basis: 1, grow: 1 })
          .children(
            Name(h, brand, 12, { fontWeight: 500, lineHeight: 1.25 }),
            Tagline(h, brand, { fontSize: 8 }),
          ),
        h.view
          .style({ width: 150, shrink: 0 })
          .children(...ContactLines(h, brand, { textAlign: "right" })),
      ),
      Hairline(h),
    ),
    foot.children(
      Hairline(h, { margin: [0, 0, 7, 0] }),
      h.row
        .style({ gap: 16, align: "end" })
        .children(
          h.view
            .style({ basis: 1, grow: 1 })
            .children(Legal(h, brand, { fontWeight: 400 }), Address(h, brand)),
          h.view.style({ width: 90, shrink: 0 }).children(PageOf(h, { textAlign: "right" })),
        ),
    ),
  ],
});

const formal = <M>(h: H<M>, brand: Brand, foot: Foot<M>): Frame<M> => {
  const color = inks(brand).primary;
  const doubleRule = h.view
    .style({ gap: 2, width: "100%" })
    .children(
      Hairline(h, { background: color, height: 0.65 }),
      Hairline(h, { background: color, height: 0.4 }),
    );
  return {
    ...classicMargins.formal,
    bands: [
      h.background
        .style({ height: "100%", ...centered })
        .children(
          brand.logo === undefined
            ? h.view.style({ width: 236, opacity: 0.055 }).children(Medallion(h, 236, color))
            : Logo(h, brand.logo, 260, 200, { opacity: 0.045, rotate: -30 }),
        ),
      h.header
        .style({ gap: 9, margin: [0, 0, 26, 0] })
        .children(
          Running(h, brand, { family: "Plex Serif", color, textAlign: "center" }),
          doubleRule,
        ),
      h.firstHeader.style({ gap: 6, align: "center", margin: [0, 0, 30, 0] }).children(
        brand.logo === undefined
          ? Medallion(h, 52, color, brand.displayName ?? brand.name)
          : Logo(h, brand.logo, 158, 52),
        Name(h, brand, 17, {
          family: "Plex Serif",
          fontWeight: 600,
          textAlign: "center",
          maxWidth: 440,
        }),
        Tagline(h, brand, {
          fontSize: 8,
          letterSpacing: 0.5,
          textAlign: "center",
          margin: [0, 0, 6, 0],
        }),
        doubleRule,
      ),
      foot.children(
        Hairline(h, { background: color, height: 0.4, margin: [0, 0, 7, 0] }),
        Footer(h, brand, { ...mono, color }),
      ),
    ],
  };
};

const editorial = <M>(h: H<M>, brand: Brand, foot: Foot<M>): Frame<M> => ({
  ...classicMargins.editorial,
  bands: [
    h.header.style({ gap: 7, margin: [0, 0, 26, 0] }).children(
      h.row.style({ gap: 16, align: "end" }).children(
        h.text
          .style({
            family: brandHeading(brand),
            fontSize: 9,
            fontWeight: 600,
            color: "ink",
            basis: 1,
            grow: 1,
          })
          .children(brand.displayName ?? brand.name),
        h.view.style({ width: 90, shrink: 0 }).children(PageOf(h, { textAlign: "right" })),
      ),
      Hairline(h),
    ),
    h.firstHeader
      .style({ margin: [0, 0, 34, 0] })
      .children(
        h.row
          .style({ gap: 24, align: "end" })
          .children(
            h.view
              .style({ gap: 6, basis: 1, grow: 1 })
              .children(
                brand.logo === undefined
                  ? undefined
                  : Logo(h, brand.logo, 120, 36, { margin: [0, 0, 8, 0] }),
                Name(h, brand, 24, { fontWeight: 600, lineHeight: 1.08, letterSpacing: -0.3 }),
                Tagline(h, brand, { fontSize: 9.5 }),
              ),
            h.view
              .style({ width: 168, shrink: 0, gap: 0 })
              .children(
                Address(h, brand, { textAlign: "right" }),
                ...ContactLines(h, brand, { textAlign: "right", color: "ink" }),
              ),
          ),
        h.shape.style({ background: "accent", height: 1.2, margin: [16, 0, 0, 0] }),
      ),
    foot.children(Hairline(h, { margin: [0, 0, 8, 0] }), Footer(h, brand)),
  ],
});

const label = <M>(h: H<M>, text: string) =>
  h.text
    .style({
      fontSize: 6.5,
      fontWeight: 600,
      letterSpacing: 0.7,
      color: "accent",
      margin: [0, 0, 3, 0],
    })
    .children(upper(text));

const cell = (style: Style): Style => ({ borderLeftWidth: 0.5, borderColor: "line", ...style });

const ledger = <M>(h: H<M>, brand: Brand, foot: Foot<M>): Frame<M> => {
  const links = contactLinks(brand);
  return {
    ...classicMargins.ledger,
    bands: [
      h.header
        .style({ margin: [0, 0, 24, 0] })
        .children(
          h.row
            .style({ borderBottomWidth: 0.5, borderColor: "line", align: "stretch" })
            .children(
              h.view
                .style({ padding: [0, 10, 6, 0], basis: 1, grow: 1 })
                .children(Running(h, brand, { color: "ink" })),
              h.view
                .style(cell({ padding: [0, 0, 6, 10], width: 110, shrink: 0 }))
                .children(PageOf(h, { textAlign: "right" })),
            ),
        ),
      h.firstHeader.style({ margin: [0, 0, 30, 0] }).children(
        h.row
          .style({
            borderTopWidth: 1.6,
            borderBottomWidth: 0.5,
            borderColor: "accent",
            align: "stretch",
          })
          .children(
            h.view
              .style({ padding: [10, 12, 10, 0], basis: 1, grow: 1.6, gap: 6 })
              .children(
                brand.logo === undefined
                  ? Monogram(
                      h,
                      brand,
                      30,
                      { background: "accent", borderRadius: 2 },
                      { color: WHITE },
                    )
                  : Logo(h, brand.logo, 140, 34),
                Name(h, brand, 13, { lineHeight: 1.2 }),
                Tagline(h, brand, { fontSize: 8 }),
              ),
            h.view
              .style(cell({ padding: [10, 10, 10, 10], basis: 1, grow: 1 }))
              .children(
                label(h, "Registro"),
                Note(h, { color: "ink" }).children(
                  brand.cnpj === undefined ? "—" : `CNPJ ${brand.cnpj}`,
                ),
                Address(h, brand, { margin: [4, 0, 0, 0] }),
              ),
            h.view
              .style(cell({ padding: [10, 0, 10, 10], basis: 1, grow: 1 }))
              .children(
                label(h, "Contato"),
                links.length === 0 ? Note(h).children("—") : undefined,
                ...ContactLines(h, brand, { color: "ink" }),
              ),
          ),
      ),
      foot.children(
        h.row
          .style({ borderTopWidth: 0.5, borderColor: "line", align: "stretch" })
          .children(
            h.view
              .style({ padding: [7, 10, 0, 0], basis: 1, grow: 1 })
              .children(Legal(h, brand), Address(h, brand)),
            h.view
              .style(cell({ padding: [7, 0, 0, 10], width: 100, shrink: 0 }))
              .children(PageOf(h, { textAlign: "right", color: "ink" })),
          ),
      ),
    ],
  };
};

const corner = <M>(h: H<M>, brand: Brand, foot: Foot<M>): Frame<M> => {
  const color = inks(brand).primary;
  const heading = { ...brand, displayName: brief(brand) };
  const pitch = 12;
  const columns = 12;
  const rows = 5;
  const width = pitch * columns;
  const height = pitch * rows;
  return {
    ...classicMargins.corner,
    bands: [
      h.firstBackground.children(
        h.drawing
          .style(at(WIDE - classicMargins.corner.margins[1] - width, 56, width, height))
          .shapes([
            wash(width, height, 1, brandPrimary(brand)),
            LineGrid({ columns, rows, pitch, color: brandTint(brand, 0.76) }),
            RegistrationMarks({
              points: [
                [0, 0],
                [width, 0],
                [width, height],
                [0, height],
              ],
              size: 8,
              color,
            }),
          ]),
      ),
      h.header
        .style({ margin: [0, 0, 26, 0] })
        .children(
          h.row
            .style({ align: "center" })
            .children(
              Running(h, heading, { color: "ink", grow: 1, basis: 1 }),
              Cnpj(h, brand, mono),
            ),
        ),
      h.firstHeader
        .style({ margin: [0, 0, 36, 0] })
        .children(
          h.row
            .style({ gap: 14, align: "center", width: 328 })
            .children(
              brand.logo === undefined ? undefined : Logo(h, brand.logo, 84, 40),
              h.view
                .style({ basis: 1, grow: 1, gap: 4 })
                .children(
                  Cnpj(h, brand, { ...mono, color }),
                  Name(h, heading, 26, title),
                  Tagline(h, brand, { fontSize: 9 }),
                ),
            ),
        ),
      foot.children(
        Hairline(h, { margin: [0, 0, 7, 0] }),
        Footer(h, { ...brand, cnpj: undefined }, { ...mono, color }),
      ),
    ],
  };
};

const institutional = <M>(h: H<M>, brand: Brand, foot: Foot<M>): Frame<M> => ({
  ...classicMargins.institutional,
  bands: [
    h.header.style({ margin: [0, 0, 26, 0] }).children(
      h.row
        .style({
          gap: 16,
          align: "center",
          borderLeftWidth: 2,
          borderColor: "accent",
          padding: [1, 0, 1, 8],
        })
        .children(
          h.text
            .style({ fontSize: 8, fontWeight: 600, color: "ink", basis: 1, grow: 1 })
            .children(brand.displayName ?? brand.name),
        ),
    ),
    h.firstHeader.style({ gap: 14, margin: [0, 0, 32, 0] }).children(
      h.row.style({ gap: 20, align: "center" }).children(
        h.view
          .style({
            basis: 1,
            grow: 1,
            gap: 3,
            borderLeftWidth: 3,
            borderColor: "accent",
            padding: [2, 0, 2, 12],
          })
          .children(
            Name(h, brand, 16),
            Tagline(h, brand, { fontSize: 8.5 }),
            Cnpj(h, brand, { color: "ink", margin: [2, 0, 0, 0] }),
          ),
        brand.logo === undefined ? undefined : Logo(h, brand.logo, 130, 48),
      ),
      Hairline(h),
    ),
    foot.children(
      h.row
        .style({
          gap: 20,
          align: "start",
          borderTopWidth: 0.5,
          borderColor: "line",
          padding: [8, 0, 0, 0],
        })
        .children(
          h.view
            .style({ basis: 1, grow: 1.3 })
            .children(
              Note(h, { color: "ink", fontWeight: 500 }).children(brand.name),
              Cnpj(h, brand),
              Address(h, brand),
            ),
          h.view.style({ basis: 1, grow: 1 }).children(...ContactLines(h, brand)),
          h.view
            .style({ width: 90, shrink: 0 })
            .children(PageOf(h, { textAlign: "right", color: "ink" })),
        ),
    ),
  ],
});

export const BrandPhotoBand = <M>(
  h: H<M>,
  photo: BrandPhoto,
  style: Style,
  overrides: { readonly dpi?: number; readonly quality?: number } = {},
) =>
  h.photo
    .source(photo.source)
    .fit("cover")
    .focus(photo.focus ?? { x: 0.5, y: 0.5 })
    .dpi(overrides.dpi ?? 200)
    .quality(overrides.quality ?? 80)
    .adjustments(photo.adjustments ?? {})
    .style(style);

const photographic = <M>(h: H<M>, brand: Brand, foot: Foot<M>): Frame<M> => {
  const fill = brandPrimary(brand);
  const on = textOn(fill, "#1b2226");
  const side = 56;
  const bleed = (height: number, bottom: number): Style => ({
    height,
    margin: [0, -side, bottom, -side],
  });
  const band = (height: number, bottom: number) =>
    brand.photo === undefined
      ? h.shape.style({ background: fill, ...bleed(height, bottom) })
      : BrandPhotoBand(h, brand.photo, bleed(height, bottom));
  return {
    ...classicMargins.photo,
    bands: [
      h.header.children(
        band(22, 0),
        h.row
          .style({ gap: 16, align: "center", padding: [9, 0, 9, 0], margin: [0, 0, 22, 0] })
          .children(
            Running(h, brand, { color: "accent", fontWeight: 700, basis: 1, grow: 1 }),
            Cnpj(h, brand, { textAlign: "right", width: 150, shrink: 0 }),
          ),
      ),
      h.firstHeader.children(
        band(150, 0),
        h.shape.style({ background: fill, ...bleed(3, 0) }),
        h.row
          .style({ gap: 18, align: "center", padding: [18, 0, 14, 0] })
          .children(
            brand.logo === undefined
              ? Monogram(h, brand, 42, { background: fill, borderRadius: 21 }, { color: on.strong })
              : Logo(h, brand.logo, 132, 42),
            h.view
              .style({ gap: 3, basis: 1, grow: 1 })
              .children(
                Name(h, brand, 18, { color: "ink", lineHeight: 1.15 }),
                Tagline(h, brand, { fontSize: 9 }),
              ),
            h.view
              .style({ width: 170, shrink: 0 })
              .children(...ContactLines(h, brand, { textAlign: "right" })),
          ),
        Hairline(h, { margin: [0, 0, 26, 0] }),
      ),
      foot.children(
        Hairline(h, { margin: [0, 0, 8, 0] }),
        Footer(h, brand),
        ...(brand.photo?.credit === undefined
          ? []
          : [Note(h, { fontSize: 6, margin: [4, 0, 0, 0] }).children(brand.photo.credit)]),
      ),
    ],
  };
};

const classicFrame = <M>(
  h: H<M>,
  design: typeof ClassicDesign.Type,
  brand: Brand,
  foot: Foot<M>,
): Frame<M> =>
  Match.value(design).pipe(
    Match.when("classic", () => classic(h, brand, foot)),
    Match.when("topBand", () => topBand(h, brand, foot)),
    Match.when("sideStripe", () => sideStripe(h, brand, foot)),
    Match.when("minimal", () => minimal(h, brand, foot)),
    Match.when("formal", () => formal(h, brand, foot)),
    Match.when("editorial", () => editorial(h, brand, foot)),
    Match.when("ledger", () => ledger(h, brand, foot)),
    Match.when("corner", () => corner(h, brand, foot)),
    Match.when("institutional", () => institutional(h, brand, foot)),
    Match.when("photo", () => photographic(h, brand, foot)),
    Match.exhaustive,
  );

const isArt = Schema.is(ArtDesign);
const ART_RUBRIC_GAP = 10;
const CLASSIC_RUBRIC_GAP = 6;
const ART_PRINT_SAFE = { coverage: 0.08 } satisfies PrintSafe;

export const Letterhead = <M>(h: H<M>, props: LetterheadProps) => {
  const { design, printSafe, preview, signatories = [], footer: custom } = props;
  const nodes = custom === undefined || custom === false ? [] : Arr.ensure(custom);
  const lead = nodes.length === 0 ? undefined : h.fragment.nodes(nodes);
  const replacement = custom === false ? false : lead;
  const strip =
    signatories.length === 0
      ? undefined
      : RubricStrip(
          h,
          signatories,
          { margin: [isArt(design) ? ART_RUBRIC_GAP : CLASSIC_RUBRIC_GAP, 0, 0, 0] },
          preview,
        );
  const frame =
    design === "customImage"
      ? customImageFrame(h, props, strip, replacement)
      : isArt(design)
        ? artFrame(h, design, props.brand, {
            photo: props.artwork,
            highlights: props.highlights,
            inset: printSafe?.edge === undefined ? 0 : printSafe.edge + 0.5,
          })
        : classicFrame(h, design, props.brand, footer(h, strip, replacement));
  const { margins, firstMargins } = frame;
  const bands =
    isArt(design) && (strip !== undefined || lead !== undefined)
      ? [...frame.bands, h.footer.children(lead, strip)]
      : frame.bands;
  const margined = h.page.margins(margins);
  const sized = props.style === undefined ? margined : margined.style(props.style);
  const guard = isArt(design) ? { ...ART_PRINT_SAFE, ...printSafe } : printSafe;
  const page = guard === undefined ? sized : sized.printSafe(guard);
  return h.view.forward((body) =>
    (firstMargins === undefined ? page : page.firstMargins(firstMargins)).children(...bands, body),
  );
};

export const renderLetterhead = ({ body, beforeFooter = [], ...props }: LetterheadContentProps) =>
  renderView((h) =>
    h.document(
      Letterhead(h, props).children(h.fragment.nodes(body), h.fragment.nodes(beforeFooter)),
    ),
  );

const classicBands: {
  readonly [Design in typeof ClassicDesign.Type]: {
    readonly first: number;
    readonly rest: number;
    readonly foot: number;
  };
} = {
  classic: { first: 208, rest: 105, foot: 160 },
  topBand: { first: 222, rest: 89, foot: 131 },
  sideStripe: { first: 218, rest: 116, foot: 123 },
  minimal: { first: 137, rest: 99, foot: 111 },
  formal: { first: 220, rest: 105, foot: 134 },
  editorial: { first: 259, rest: 102, foot: 134 },
  ledger: { first: 207, rest: 110, foot: 112 },
  corner: { first: 176, rest: 104, foot: 105 },
  institutional: { first: 162, rest: 94, foot: 154 },
  photo: { first: 320, rest: 80, foot: 104 },
};

const FOOT_LINE = noteStyle.fontSize * noteStyle.lineHeight;
const FOOT_ADVANCE = noteStyle.fontSize * 0.52;

export const footerGrowth = (design: typeof ClassicDesign.Type, brand: Brand) => {
  const [, right, , left] = classicMargins[design].margins;
  const column = (WIDE - left - right - 106) * (design === "institutional" ? 0.55 : 1);
  const contacts = contactLinks(brand)
    .map(({ label }) => label)
    .join("   ·   ");
  const parts = [
    ...(brand.cnpj !== undefined && brand.name.length > 60
      ? [brand.name, `CNPJ ${brand.cnpj}`]
      : [legalLine(brand)]),
    ...(brand.address === undefined ? [] : [brand.address]),
    ...(contacts === "" ? [] : [contacts]),
  ];
  const rows = parts.reduce(
    (sum, text) => sum + Math.max(1, Math.ceil((text.length * FOOT_ADVANCE) / column)),
    0,
  );
  return Math.max(0, rows - parts.length) * FOOT_LINE;
};

const Box = Schema.Tuple([Schema.Finite, Schema.Finite, Schema.Finite, Schema.Finite]);

export const LetterheadZones = Schema.Struct({
  page: Schema.Struct({ width: Schema.Finite, height: Schema.Finite }),
  safe: Box,
  art: Schema.Array(Box),
  rubrics: Schema.Array(Box),
  signature: Box,
});
export type LetterheadZones = typeof LetterheadZones.Type;

export type LetterheadZonesProps = {
  readonly design: LetterheadDesign;
  readonly brand: Brand;
  readonly page?: "first" | "rest" | undefined;
  readonly signatories?: number | undefined;
  readonly printSafe?: PrintSafe | undefined;
};

export const letterheadZones = ({
  design,
  brand,
  page = "rest",
  signatories = 0,
  printSafe,
}: LetterheadZonesProps): LetterheadZones => {
  const art = isArt(design);
  const inset = printSafe?.edge === undefined ? 0 : printSafe.edge + 0.5;
  const zone = art ? artZone(design, brand) : undefined;
  const classic = art ? undefined : classicMargins[design];
  const bands = art ? undefined : classicBands[design];
  const [top, right, bottom, left] =
    zone === undefined
      ? ((page === "first" ? classic?.firstMargins : undefined) ?? classic?.margins ?? [0, 0, 0, 0])
      : [page === "first" ? zone.hero : 86, SIDE, sheet(inset).footMargin(zone.foot), SIDE];
  const rubricBottom = bottom;
  const rubricBand =
    signatories > 0 ? RUBRIC_SIZE.height + (art ? ART_RUBRIC_GAP : CLASSIC_RUBRIC_GAP) : 0;
  const growth = art ? 0 : footerGrowth(design, brand);
  const safeBottom = (bands?.foot ?? bottom) + rubricBand + growth;
  const safeTop = TALL - (bands === undefined ? top : page === "first" ? bands.first : bands.rest);
  const edge = WIDE - right;
  return {
    page: { width: WIDE, height: TALL },
    safe: [left, safeBottom, edge, safeTop],
    art: [
      [0, safeTop, WIDE, TALL],
      [0, 0, WIDE, art ? safeBottom - rubricBand : bottom],
      ...(art ? [] : [[0, bottom + rubricBand, WIDE, safeBottom] satisfies Edges4]),
    ],
    rubrics: Array.from({ length: signatories }, (_, index) => {
      const after = signatories - index - 1;
      const slotRight = edge - after * (RUBRIC_SIZE.width + RUBRIC_GAP);
      return [
        slotRight - RUBRIC_SIZE.width,
        rubricBottom,
        slotRight,
        rubricBottom + RUBRIC_SIZE.height,
      ];
    }),
    signature: [
      left,
      safeBottom,
      edge,
      Math.min(safeTop, safeBottom + signaturePanelHeight(Math.max(signatories, 1))),
    ],
  };
};

export type LetterheadPlacementProps = Omit<LetterheadZonesProps, "page"> & {
  readonly pages: number;
};

export const letterheadPlacementZones = ({
  pages,
  ...props
}: LetterheadPlacementProps): ReadonlyArray<PlacementZone> =>
  Array.from({ length: Math.max(0, pages) }, (_, page) => {
    const zones = letterheadZones({ ...props, page: page === 0 ? "first" : "rest" });
    const of = (kind: PlacementZoneKind, rects: ReadonlyArray<PlacementZone["rect"]>) =>
      rects.map((rect): PlacementZone => ({ kind, page, rect }));
    return [
      ...of("art", zones.art),
      ...of("rubric", page === pages - 1 ? [] : zones.rubrics),
      ...of("signature", page === pages - 1 ? [zones.signature] : []),
    ];
  }).flat();

export type LetterheadStamp = {
  readonly config: StampConfig;
  readonly stamp: StampSource;
  readonly rubric: StampSource;
};

export const letterheadStamp = (
  design: LetterheadDesign,
  brand: Brand,
  overrides: Partial<StampConfig> = {},
): LetterheadStamp => {
  const theme = brandTheme(brand);
  const family = brand.typography?.body;
  const base = stampColors({
    paper: WHITE,
    ...(theme.ink === undefined ? {} : { ink: theme.ink }),
    ...(theme.accent === undefined ? {} : { accent: theme.accent }),
    ...(theme.muted === undefined ? {} : { muted: theme.muted }),
  });
  const preset: StampConfig = isArt(design)
    ? { ...stampPresets[design], art: { style: design, second: inks(brand).second } }
    : {
        layout: "horizontal",
        fields: ["name", "document", "role", "time", "issuer", "icpBrasil", "verification"],
        frame: "line",
        mark: "bar",
      };
  const config: StampConfig = {
    ...preset,
    ...(family === undefined ? {} : { fontFamily: family }),
    ...overrides,
    colors: { ...base, line: mixColor(base.accent, WHITE, 0.45), ...overrides.colors },
  };
  return { config, stamp: stampSource(config), rubric: rubricSource(config) };
};
