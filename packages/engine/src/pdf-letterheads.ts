import { Match, Schema } from "effect";
import type { DitherArt, PrintSafe, Style } from "./compose.js";
import {
  brandHeading,
  brandPrimary,
  brandSecondary,
  brandTint,
  brandTheme,
  contactLinks,
  initials,
  mixColor,
  textOn,
} from "./letterheads.js";
import type { Brand, BrandPhoto } from "./letterheads.js";
import {
  WHITE,
  WIDE,
  TALL,
  SIDE,
  sheet,
  display,
  upper,
  centered,
  Note,
  Hairline,
  Bar,
  PageOf,
  Contacts,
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
} from "./pdf-letterhead-parts.js";
import { ArtDesign, artFrame, artZone, PhotoDesign } from "./letterheads/catalog.js";
import type { Frame } from "./pdf-letterhead-parts.js";
import type { H } from "./pdf-ui.js";
import type { SignaturePreview } from "./pdf-signatories.js";
import { RUBRIC_GAP, RubricStrip, signaturePanelHeight } from "./pdf-signatories.js";
import { RUBRIC_SIZE, stampColors } from "./stamp.js";
import type { StampConfig } from "./stamp.js";
import { RubricMark, Stamp } from "./pdf-stamps.js";
import type { StampDetail, StampView } from "./pdf-stamps.js";
import type { Signatory } from "./signatories.js";
import type { View } from "@effect/ui";

const ClassicDesign = Schema.Literals([
  "classic",
  "topBand",
  "sideStripe",
  "minimal",
  "formal",
  "editorial",
  "ledger",
  "corner",
  "institutional",
  "photo",
]);
export { ArtDesign, PhotoDesign };
export const LetterheadDesign = Schema.Literals([...ClassicDesign.literals, ...ArtDesign.literals]);
export type LetterheadDesign = typeof LetterheadDesign.Type;

export type LetterheadProps = {
  readonly design: LetterheadDesign;
  readonly brand: Brand;
  readonly signatories?: ReadonlyArray<Signatory> | undefined;
  readonly preview?: SignaturePreview | undefined;
  readonly artwork?: Uint8Array | undefined;
  readonly highlights?: Uint8Array | undefined;
  readonly printSafe?: PrintSafe | undefined;
};

type Edges4 = readonly [number, number, number, number];

const classicMargins: {
  readonly [Design in typeof ClassicDesign.Type]: {
    readonly margins: Edges4;
    readonly firstMargins?: Edges4;
  };
} = {
  classic: { margins: [40, 64, 34, 64], firstMargins: [46, 64, 34, 64] },
  topBand: { margins: [0, 56, 30, 56] },
  sideStripe: { margins: [40, 54, 32, 84], firstMargins: [52, 54, 32, 84] },
  minimal: { margins: [38, 60, 32, 60], firstMargins: [44, 60, 32, 60] },
  formal: { margins: [40, 64, 34, 64], firstMargins: [44, 64, 34, 64] },
  editorial: { margins: [42, 62, 36, 62], firstMargins: [50, 62, 36, 62] },
  ledger: { margins: [40, 56, 34, 56], firstMargins: [44, 56, 34, 56] },
  corner: { margins: [40, 58, 36, 58], firstMargins: [56, 58, 36, 58] },
  institutional: { margins: [40, 60, 36, 60], firstMargins: [48, 60, 36, 60] },
  photo: { margins: [0, 56, 30, 56] },
};

const footer = <M>(h: H<M>, strip: View.Input<M, never>) => ({
  style: (style: Style) => ({
    children: (...content: ReadonlyArray<View.Input<M, never>>) =>
      h.footer.children(h.view.style(style).children(...content), strip),
  }),
  children: (...content: ReadonlyArray<View.Input<M, never>>) =>
    h.footer.children(...content, strip),
});
type Foot<M> = ReturnType<typeof footer<M>>;

const classic = <M>(h: H<M>, brand: Brand, foot: Foot<M>): Frame<M> => ({
  ...classicMargins.classic,
  bands: [
    h.header
      .style({ gap: 8, align: "center", margin: [0, 0, 30, 0] })
      .children(
        Running(h, brand, { textAlign: "center" }),
        Bar(h, { background: "accent", height: 0.5, width: 36 }),
      ),
    h.firstHeader.style({ gap: 10, align: "center", margin: [0, 0, 34, 0] }).children(
      brand.logo === undefined
        ? Monogram(
            h,
            brand,
            46,
            { borderRadius: 23, borderColor: "accent", borderWidth: 0.9 },
            {
              color: "accent",
            },
          )
        : Logo(h, brand.logo, 180, 58),
      h.view.style({ gap: 3, maxWidth: 400 }).children(
        Name(h, brand, brand.logo === undefined ? 17 : 12.5, {
          color: brand.logo === undefined ? "ink" : "accent",
          textAlign: "center",
        }),
        Tagline(h, brand, { fontStyle: "italic", textAlign: "center" }),
      ),
      Bar(h, { background: "accent", height: 0.75, margin: [6, 0, 0, 0] }),
    ),
    foot
      .style({ gap: 1 })
      .children(
        Hairline(h, { margin: [0, 0, 7, 0] }),
        Legal(h, brand, { textAlign: "center" }),
        Address(h, brand, { textAlign: "center" }),
        Contacts(h, brand, { textAlign: "center" }),
        PageOf(h, { textAlign: "center", margin: [5, 0, 0, 0] }),
      ),
  ],
});

const topBand = <M>(h: H<M>, brand: Brand, foot: Foot<M>): Frame<M> => {
  const fill = brandPrimary(brand);
  const on = textOn(fill, "#1b2226");
  const side = 56;
  const edge = brandSecondary(brand, 0.28);
  const bleed = (bottom: number): Style => ({ margin: [0, -side, bottom, -side] });
  return {
    ...classicMargins.topBand,
    bands: [
      h.header.children(
        h.row
          .style({
            gap: 16,
            align: "center",
            background: fill,
            padding: [11, side, 10, side],
            ...bleed(0),
          })
          .children(
            Running(h, brand, { color: on.strong, fontWeight: 700, basis: 1, grow: 1 }),
            Cnpj(h, brand, { color: on.soft, textAlign: "right", width: 150, shrink: 0 }),
          ),
        Bar(h, { background: edge, height: 2, ...bleed(26) }),
      ),
      h.firstHeader.children(
        h.row
          .style({
            gap: 18,
            align: "center",
            background: fill,
            padding: [34, side, 28, side],
            ...bleed(0),
          })
          .children(
            brand.logo === undefined
              ? Monogram(
                  h,
                  brand,
                  44,
                  { borderColor: on.strong, borderWidth: 1 },
                  { color: on.strong },
                )
              : h.view
                  .style({
                    background: WHITE,
                    padding: [8, 10, 8, 10],
                    borderRadius: 2,
                    shrink: 0,
                  })
                  .children(Logo(h, brand.logo, 132, 40)),
            h.view
              .style({ gap: 4, basis: 1, grow: 1 })
              .children(
                Name(h, brand, 19, { color: on.strong, lineHeight: 1.15 }),
                Tagline(h, brand, { color: on.soft, fontSize: 9 }),
              ),
          ),
        Bar(h, { background: edge, height: 3, ...bleed(0) }),
        h.row
          .style({ gap: 16, align: "center", padding: [9, 0, 9, 0] })
          .children(
            Cnpj(h, brand, { color: "ink", fontWeight: 500, width: 130, shrink: 0 }),
            h.view
              .style({ basis: 1, grow: 1 })
              .children(Contacts(h, brand, { textAlign: "right" })),
          ),
        Hairline(h, { margin: [0, 0, 30, 0] }),
      ),
      foot.children(
        Hairline(h, { margin: [0, 0, 8, 0] }),
        h.row
          .style({ gap: 16, align: "end" })
          .children(
            h.view.style({ basis: 1, grow: 1 }).children(Legal(h, brand), Address(h, brand)),
            h.view.style({ width: 90, shrink: 0 }).children(PageOf(h, { textAlign: "right" })),
          ),
      ),
    ],
  };
};

const sideStripe = <M>(h: H<M>, brand: Brand, foot: Foot<M>): Frame<M> => {
  const fill = brandPrimary(brand);
  const on = textOn(fill, "#1b2226");
  const second = brand.colors?.secondary ?? mixColor(fill, WHITE, 0.55);
  const stripe = (width: number) =>
    h.row
      .style({ height: "100%" })
      .children(
        Bar(h, { background: fill, width, height: "100%", shrink: 0 }),
        Bar(h, { background: second, width: 2.5, height: "100%", shrink: 0, margin: [0, 0, 0, 3] }),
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
              .children(brand.name),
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
              .children(initials(brand.name))
          : Logo(h, brand.logo, 96, 26),
        h.view
          .style({ gap: 1, basis: 1, grow: 1 })
          .children(
            Name(h, brand, 10.5, { fontWeight: 500, lineHeight: 1.25 }),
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
  const seal = (size: number, letters: boolean) =>
    h.view
      .style({
        width: size,
        height: size,
        borderRadius: size / 2,
        borderColor: "accent",
        borderWidth: Math.max(1, size * 0.022),
        shrink: 0,
        ...centered,
      })
      .children(
        h.view
          .style({
            width: size * 0.82,
            height: size * 0.82,
            borderRadius: size * 0.41,
            borderColor: "accent",
            borderWidth: Math.max(0.5, size * 0.008),
            ...centered,
          })
          .children(
            letters &&
              h.text
                .style({
                  fontSize: size * 0.3,
                  fontWeight: 700,
                  letterSpacing: size * 0.02,
                  lineHeight: 1,
                  color: "accent",
                  textAlign: "center",
                })
                .children(initials(brand.name)),
          ),
      );
  const doubleRule = (heavy: number) =>
    h.view
      .style({ gap: 1.6 })
      .children(
        Bar(h, { background: "accent", height: heavy }),
        Bar(h, { background: "accent", height: 0.4 }),
      );
  return {
    ...classicMargins.formal,
    bands: [
      h.background
        .style({ height: "100%", ...centered })
        .children(
          brand.logo === undefined
            ? h.view.style({ opacity: 0.05 }).children(seal(300, false))
            : Logo(h, brand.logo, 320, 240, { opacity: 0.06, rotate: -30 }),
        ),
      h.header.style({ gap: 8, margin: [0, 0, 28, 0] }).children(
        Running(h, brand, {
          color: "ink",
          fontWeight: 700,
          letterSpacing: 1.8,
          textAlign: "center",
        }),
        doubleRule(0.8),
      ),
      h.firstHeader.style({ gap: 6, align: "center", margin: [0, 0, 34, 0] }).children(
        brand.logo === undefined ? seal(54, true) : Logo(h, brand.logo, 170, 58),
        h.text
          .style({
            family: brandHeading(brand),
            fontSize: display(brand.name, 12),
            fontWeight: 700,
            letterSpacing: 2,
            lineHeight: 1.3,
            color: "ink",
            textAlign: "center",
            maxWidth: 420,
          })
          .children(upper(brand.name)),
        Tagline(h, brand, { fontSize: 8, letterSpacing: 0.6, textAlign: "center" }),
        h.view.style({ width: "100%", margin: [6, 0, 0, 0] }).children(doubleRule(1.2)),
      ),
      foot.children(
        Bar(h, { background: "accent", height: 0.4, margin: [0, 0, 7, 0] }),
        Footer(h, brand, { color: "ink" }),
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
          .children(brand.name),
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
        Bar(h, { background: "accent", height: 1.2, margin: [16, 0, 0, 0] }),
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
  const fill = brandPrimary(brand);
  const marks = (top: number) =>
    h.view
      .style({ height: "100%", justify: "space-between" })
      .children(
        h.row
          .style({ justify: "end" })
          .children(Bar(h, { background: fill, width: 148, height: top })),
        h.row
          .style({ justify: "start" })
          .children(Bar(h, { background: brandTint(brand, 0.55), width: 64, height: 4 })),
      );
  return {
    ...classicMargins.corner,
    bands: [
      h.background.children(marks(4)),
      h.firstBackground.children(marks(10)),
      h.header
        .style({ margin: [0, 0, 24, 0] })
        .children(
          h.row
            .style({ gap: 16, align: "center" })
            .children(
              Running(h, brand, { color: "ink", letterSpacing: 1.1, basis: 1, grow: 1 }),
              h.view.style({ width: 90, shrink: 0 }).children(PageOf(h, { textAlign: "right" })),
            ),
        ),
      h.firstHeader
        .style({ margin: [0, 0, 36, 0] })
        .children(
          h.row
            .style({ gap: 16, align: "center" })
            .children(
              brand.logo === undefined
                ? Monogram(
                    h,
                    brand,
                    40,
                    { borderColor: "accent", borderWidth: 1.2 },
                    { color: "accent" },
                  )
                : Logo(h, brand.logo, 150, 44),
              h.view
                .style({ basis: 1, grow: 1, gap: 2 })
                .children(Name(h, brand, 15), Tagline(h, brand, { fontSize: 8.5 })),
              h.view
                .style({ width: 160, shrink: 0 })
                .children(...ContactLines(h, brand, { textAlign: "right" })),
            ),
        ),
      foot.children(
        h.row
          .style({ gap: 16, align: "end" })
          .children(
            h.view.style({ basis: 1, grow: 1 }).children(Legal(h, brand), Address(h, brand)),
            h.view
              .style({ width: 90, shrink: 0 })
              .children(PageOf(h, { textAlign: "right", color: "accent" })),
          ),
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
            .children(brand.name),
          h.view.style({ width: 90, shrink: 0 }).children(PageOf(h, { textAlign: "right" })),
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
      ? Bar(h, { background: fill, ...bleed(height, bottom) })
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
        Bar(h, { background: fill, ...bleed(3, 0) }),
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

export const Letterhead = <M>(
  h: H<M>,
  { design, brand, artwork, highlights, printSafe, preview, signatories = [] }: LetterheadProps,
) => {
  const strip =
    signatories.length === 0
      ? undefined
      : RubricStrip(
          h,
          signatories,
          { margin: [isArt(design) ? ART_RUBRIC_GAP : CLASSIC_RUBRIC_GAP, 0, 0, 0] },
          preview,
        );
  const frame = isArt(design)
    ? artFrame(h, design, brand, {
        photo: artwork,
        highlights,
        inset: printSafe?.edge === undefined ? 0 : printSafe.edge + 0.5,
      })
    : classicFrame(h, design, brand, footer(h, strip));
  const { margins, firstMargins } = frame;
  const bands =
    isArt(design) && strip !== undefined ? [...frame.bands, h.footer.children(strip)] : frame.bands;
  const sized = h.page.margins(margins);
  const guard = printSafe ?? (isArt(design) ? ART_PRINT_SAFE : undefined);
  const page = guard === undefined ? sized : sized.printSafe(guard);
  return h.view.forward((body) =>
    (firstMargins === undefined ? page : page.firstMargins(firstMargins)).children(...bands, body),
  );
};

const classicBands: {
  readonly [Design in typeof ClassicDesign.Type]: {
    readonly first: number;
    readonly rest: number;
    readonly foot: number;
  };
} = {
  classic: { first: 208, rest: 105, foot: 160 },
  topBand: { first: 222, rest: 89, foot: 107 },
  sideStripe: { first: 218, rest: 116, foot: 123 },
  minimal: { first: 137, rest: 99, foot: 111 },
  formal: { first: 220, rest: 105, foot: 134 },
  editorial: { first: 259, rest: 102, foot: 134 },
  ledger: { first: 207, rest: 110, foot: 112 },
  corner: { first: 176, rest: 104, foot: 105 },
  institutional: { first: 162, rest: 94, foot: 154 },
  photo: { first: 320, rest: 100, foot: 120 },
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
  const safeBottom = (bands?.foot ?? bottom) + rubricBand;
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

const stampArt: { readonly [Design in ArtDesign]: (color: string) => DitherArt } = {
  chapada: (color) => ({
    source: { kind: "linear", angle: 90 },
    palette: [color, WHITE],
    cell: 0.7,
    gamma: 1.1,
    knockout: true,
  }),
  horizon: (color) => ({
    source: { kind: "linear", angle: 90 },
    palette: [color, WHITE],
    method: "halftoneDots",
    cell: 0.5,
    period: 2.6,
    angle: 45,
    gamma: 0.7,
    knockout: true,
  }),
  scanline: (color) => ({
    source: { kind: "linear", angle: 90 },
    palette: [color, WHITE],
    method: "halftoneLines",
    cell: 0.6,
    period: 2.2,
    angle: 90,
    gamma: 0.62,
    knockout: true,
  }),
  stipple: (color) => ({
    source: { kind: "linear", angle: 90 },
    palette: [color, WHITE],
    method: "blueNoise",
    cell: 0.7,
    gamma: 0.8,
    knockout: true,
  }),
  bitmap: (color) => ({
    source: { kind: "linear", angle: 90 },
    palette: [color, WHITE],
    method: "bayer4",
    cell: 1,
    knockout: true,
  }),
  riso: (color) => ({
    source: { kind: "linear", angle: 90 },
    palette: [color, WHITE],
    method: "halftoneDots",
    cell: 0.5,
    period: 3.4,
    angle: 15,
    gamma: 1.2,
    knockout: true,
  }),
};

export type LetterheadStamp = {
  readonly config: StampConfig;
  readonly stamp: StampView;
  readonly rubric: StampView;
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
  const config: StampConfig = {
    layout: "horizontal",
    fields: ["name", "document", "role", "time", "issuer", "icpBrasil", "verification"],
    frame: "line",
    mark: "bar",
    ...(family === undefined ? {} : { fontFamily: family }),
    ...overrides,
    colors: { ...base, line: mixColor(base.accent, WHITE, 0.45), ...overrides.colors },
  };
  const tone = config.colors?.accent ?? base.accent;
  const detail: StampDetail | undefined = isArt(design)
    ? (h, size) => h.dither.style(size).art(stampArt[design](tone))
    : undefined;
  return { config, stamp: Stamp(config, detail), rubric: RubricMark(config) };
};
