import type { View } from "@effect/ui";
import { Match, Schema } from "effect";
import type { Style, TextStyle } from "./compose.js";
import {
  brandHeading,
  brandPrimary,
  brandSecondary,
  brandTint,
  contactLinks,
  fitLogo,
  initials,
  legalLine,
  mixColor,
  textOn,
} from "./letterheads.js";
import type { Brand, BrandLogo, BrandPhoto } from "./letterheads.js";
import type { H } from "./pdf-ui.js";

export const LetterheadDesign = Schema.Literals([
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
export type LetterheadDesign = typeof LetterheadDesign.Type;

export type LetterheadProps = {
  readonly design: LetterheadDesign;
  readonly brand: Brand;
};

const WHITE = "#ffffff";
const display = (name: string, size: number) =>
  name.length > 90 ? size * 0.68 : name.length > 56 ? size * 0.8 : size;
const upper = (value: string) => value.toLocaleUpperCase("pt-BR");
const centered = { justify: "center", align: "center" } satisfies Style;
const noteStyle = { fontSize: 7.5, lineHeight: 1.45, color: "muted" } satisfies Style;

const Note = <M>(h: H<M>, style: Style = {}) => h.text.style({ ...noteStyle, ...style });

const Hairline = <M>(h: H<M>, style: Style = {}) =>
  h.shape.style({ background: "line", height: 0.5, ...style });

const Bar = <M>(h: H<M>, style: Style) => h.shape.style(style);

const PageOf = <M>(h: H<M>, style: Style = {}) =>
  Note(h, { letterSpacing: 0.2, ...style }).children("Página ", h.pageNumber, " de ", h.totalPages);

const Contacts = <M>(h: H<M>, brand: Brand, style: Style = {}, separator = "   ·   ") => {
  const links = contactLinks(brand);
  return links.length === 0
    ? undefined
    : Note(h, style).children(
        ...links.flatMap(({ label, href }, index) => [
          index === 0 ? "" : separator,
          h.link.href(href).children(label),
        ]),
      );
};

const ContactLines = <M>(h: H<M>, brand: Brand, style: Style = {}) =>
  contactLinks(brand).map(({ label, href }) =>
    Note(h, style).children(h.link.href(href).children(label)),
  );

const Logo = <M>(
  h: H<M>,
  logo: BrandLogo,
  maxWidth: number,
  maxHeight: number,
  style: Style = {},
) => h.image.src(logo.bytes).style({ ...fitLogo(logo, maxWidth, maxHeight), shrink: 0, ...style });

const Monogram = <M>(h: H<M>, brand: Brand, size: number, box: Style, letters: TextStyle = {}) =>
  h.view.style({ width: size, height: size, shrink: 0, ...centered, ...box }).children(
    h.text
      .style({
        fontSize: size * 0.4,
        fontWeight: 700,
        letterSpacing: size * 0.02,
        lineHeight: 1,
        textAlign: "center",
        ...letters,
      })
      .children(initials(brand.name)),
  );

const Name = <M>(h: H<M>, brand: Brand, size: number, style: Style = {}) =>
  h.text
    .style({
      family: brandHeading(brand),
      fontSize: display(brand.name, size),
      fontWeight: 700,
      lineHeight: 1.18,
      color: "ink",
      ...style,
    })
    .children(brand.name);

const Tagline = <M>(h: H<M>, brand: Brand, style: Style = {}) =>
  brand.tagline === undefined
    ? undefined
    : h.text
        .style({ fontSize: 8.5, color: "muted", lineHeight: 1.35, ...style })
        .children(brand.tagline);

const Legal = <M>(h: H<M>, brand: Brand, style: Style = {}) =>
  Note(h, { color: "ink", fontWeight: 500, ...style }).children(legalLine(brand));

const Address = <M>(h: H<M>, brand: Brand, style: Style = {}) =>
  brand.address === undefined ? undefined : Note(h, style).children(brand.address);

const Cnpj = <M>(h: H<M>, brand: Brand, style: Style = {}) =>
  brand.cnpj === undefined ? undefined : Note(h, style).children(`CNPJ ${brand.cnpj}`);

const Running = <M>(h: H<M>, brand: Brand, style: Style = {}) =>
  h.text
    .style({
      fontSize: 7.5,
      fontWeight: 600,
      letterSpacing: 1.4,
      color: "muted",
      ...style,
    })
    .children(upper(brand.name));

const Footer = <M>(h: H<M>, brand: Brand, page: Style = {}) =>
  h.row
    .style({ gap: 16, align: "end" })
    .children(
      h.view
        .style({ basis: 1, grow: 1 })
        .children(Legal(h, brand), Address(h, brand), Contacts(h, brand)),
      h.view.style({ width: 90, shrink: 0 }).children(PageOf(h, { textAlign: "right", ...page })),
    );

type Frame<M> = {
  readonly margins: readonly [number, number, number, number];
  readonly firstMargins?: readonly [number, number, number, number];
  readonly bands: ReadonlyArray<View.Content<M>>;
};

const classic = <M>(h: H<M>, brand: Brand): Frame<M> => ({
  margins: [40, 64, 34, 64],
  firstMargins: [46, 64, 34, 64],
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
    h.footer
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

const topBand = <M>(h: H<M>, brand: Brand): Frame<M> => {
  const fill = brandPrimary(brand);
  const on = textOn(fill, "#1b2226");
  const side = 56;
  const edge = brandSecondary(brand, 0.28);
  const bleed = (bottom: number): Style => ({ margin: [0, -side, bottom, -side] });
  return {
    margins: [0, side, 30, side],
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
      h.footer.children(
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

const sideStripe = <M>(h: H<M>, brand: Brand): Frame<M> => {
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
    margins: [40, 54, 32, 84],
    firstMargins: [52, 54, 32, 84],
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
      h.footer.children(Footer(h, brand, { color: "accent", fontWeight: 500 })),
    ],
  };
};

const minimal = <M>(h: H<M>, brand: Brand): Frame<M> => ({
  margins: [38, 60, 32, 60],
  firstMargins: [44, 60, 32, 60],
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
    h.footer.children(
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

const formal = <M>(h: H<M>, brand: Brand): Frame<M> => {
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
    margins: [40, 64, 34, 64],
    firstMargins: [44, 64, 34, 64],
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
      h.footer.children(
        Bar(h, { background: "accent", height: 0.4, margin: [0, 0, 7, 0] }),
        Footer(h, brand, { color: "ink" }),
      ),
    ],
  };
};

const editorial = <M>(h: H<M>, brand: Brand): Frame<M> => ({
  margins: [42, 62, 36, 62],
  firstMargins: [50, 62, 36, 62],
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
    h.footer.children(Hairline(h, { margin: [0, 0, 8, 0] }), Footer(h, brand)),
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

const ledger = <M>(h: H<M>, brand: Brand): Frame<M> => {
  const links = contactLinks(brand);
  return {
    margins: [40, 56, 34, 56],
    firstMargins: [44, 56, 34, 56],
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
      h.footer.children(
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

const corner = <M>(h: H<M>, brand: Brand): Frame<M> => {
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
    margins: [40, 58, 36, 58],
    firstMargins: [56, 58, 36, 58],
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
      h.footer.children(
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

const institutional = <M>(h: H<M>, brand: Brand): Frame<M> => ({
  margins: [40, 60, 36, 60],
  firstMargins: [48, 60, 36, 60],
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
    h.footer.children(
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

const photographic = <M>(h: H<M>, brand: Brand): Frame<M> => {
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
    margins: [0, side, 30, side],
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
        h.row.style({ gap: 18, align: "center", padding: [18, 0, 14, 0] }).children(
          brand.logo === undefined
            ? Monogram(
                h,
                brand,
                42,
                { background: fill, borderRadius: 21 },
                { color: on.strong },
              )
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
      h.footer.children(
        Hairline(h, { margin: [0, 0, 8, 0] }),
        Footer(h, brand),
        ...(brand.photo?.credit === undefined
          ? []
          : [Note(h, { fontSize: 6, margin: [4, 0, 0, 0] }).children(brand.photo.credit)]),
      ),
    ],
  };
};

const frame = <M>(h: H<M>, { design, brand }: LetterheadProps): Frame<M> =>
  Match.value(design).pipe(
    Match.when("classic", () => classic(h, brand)),
    Match.when("topBand", () => topBand(h, brand)),
    Match.when("sideStripe", () => sideStripe(h, brand)),
    Match.when("minimal", () => minimal(h, brand)),
    Match.when("formal", () => formal(h, brand)),
    Match.when("editorial", () => editorial(h, brand)),
    Match.when("ledger", () => ledger(h, brand)),
    Match.when("corner", () => corner(h, brand)),
    Match.when("institutional", () => institutional(h, brand)),
    Match.when("photo", () => photographic(h, brand)),
    Match.exhaustive,
  );

export const Letterhead = <M>(h: H<M>, props: LetterheadProps) => {
  const { margins, firstMargins, bands } = frame(h, props);
  const page = h.page.margins(margins);
  return h.view.forward((body) =>
    (firstMargins === undefined ? page : page.firstMargins(firstMargins)).children(...bands, body),
  );
};
