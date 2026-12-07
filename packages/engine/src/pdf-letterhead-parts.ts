import type { View } from "@effect/ui";
import type { Style, TextStyle } from "./compose.js";
import { brandHeading, contactLinks, fitLogo, initials, legalLine } from "./letterheads.js";
import type { Brand, BrandLogo } from "./letterheads.js";
import type { H } from "./pdf-ui.js";

export const WHITE = "#ffffff";
export const display = (name: string, size: number) =>
  name.length > 90 ? size * 0.68 : name.length > 56 ? size * 0.8 : size;
export const upper = (value: string) => value.toLocaleUpperCase("pt-BR");
export const centered = { justify: "center", align: "center" } satisfies Style;
export const noteStyle = { fontSize: 7.5, lineHeight: 1.45, color: "muted" } satisfies Style;

export const Note = <M>(h: H<M>, style: Style = {}) => h.text.style({ ...noteStyle, ...style });

export const Hairline = <M>(h: H<M>, style: Style = {}) =>
  h.shape.style({ background: "line", height: 0.5, ...style });

export const Bar = <M>(h: H<M>, style: Style) => h.shape.style(style);

export const PageOf = <M>(h: H<M>, style: Style = {}) =>
  Note(h, { letterSpacing: 0.2, ...style }).children("Página ", h.pageNumber, " de ", h.totalPages);

export const Contacts = <M>(h: H<M>, brand: Brand, style: Style = {}, separator = "   ·   ") => {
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

export const ContactLines = <M>(h: H<M>, brand: Brand, style: Style = {}) =>
  contactLinks(brand).map(({ label, href }) =>
    Note(h, style).children(h.link.href(href).children(label)),
  );

export const Logo = <M>(
  h: H<M>,
  logo: BrandLogo,
  maxWidth: number,
  maxHeight: number,
  style: Style = {},
) => h.image.src(logo.bytes).style({ ...fitLogo(logo, maxWidth, maxHeight), shrink: 0, ...style });

export const Monogram = <M>(
  h: H<M>,
  brand: Brand,
  size: number,
  box: Style,
  letters: TextStyle = {},
) =>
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

export const Name = <M>(h: H<M>, brand: Brand, size: number, style: Style = {}) =>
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

export const Tagline = <M>(h: H<M>, brand: Brand, style: Style = {}) =>
  brand.tagline === undefined
    ? undefined
    : h.text
        .style({ fontSize: 8.5, color: "muted", lineHeight: 1.35, ...style })
        .children(brand.tagline);

export const Legal = <M>(h: H<M>, brand: Brand, style: Style = {}) =>
  Note(h, { color: "ink", fontWeight: 500, ...style }).children(legalLine(brand));

export const Address = <M>(h: H<M>, brand: Brand, style: Style = {}) =>
  brand.address === undefined ? undefined : Note(h, style).children(brand.address);

export const Cnpj = <M>(h: H<M>, brand: Brand, style: Style = {}) =>
  brand.cnpj === undefined ? undefined : Note(h, style).children(`CNPJ ${brand.cnpj}`);

export const Running = <M>(h: H<M>, brand: Brand, style: Style = {}) =>
  h.text
    .style({
      fontSize: 7.5,
      fontWeight: 600,
      letterSpacing: 1.4,
      color: "muted",
      ...style,
    })
    .children(upper(brand.name));

export const Footer = <M>(h: H<M>, brand: Brand, page: Style = {}) =>
  h.row
    .style({ gap: 16, align: "end" })
    .children(
      h.view
        .style({ basis: 1, grow: 1 })
        .children(Legal(h, brand), Address(h, brand), Contacts(h, brand)),
      h.view.style({ width: 90, shrink: 0 }).children(PageOf(h, { textAlign: "right", ...page })),
    );

export type Frame<M> = {
  readonly margins: readonly [number, number, number, number];
  readonly firstMargins?: readonly [number, number, number, number];
  readonly bands: ReadonlyArray<View.Content<M>>;
};
