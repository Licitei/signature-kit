import type { View } from "effect/ui";
import { EllipseShape, PageCount, RadialTicks, Rosette } from "./compose.js";
import type { DitherArt, Style, TextStyle, VectorShape } from "./compose.js";
import {
  brandHeading,
  brandPrimary,
  contactLinks,
  contrastRatio,
  fitLogo,
  initials,
  legalLine,
  mixColor,
} from "./letterheads.js";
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
  h.fragment.nodes([PageCount({ style: { ...noteStyle, letterSpacing: 0.2, ...style } })]);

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
  width: number,
  height: number,
  style: Style = {},
) => {
  const bounds = {
    ...logo,
    maxWidth: Math.min(logo.maxWidth ?? Infinity, width * 1.5),
    maxHeight: Math.min(logo.maxHeight ?? Infinity, height * 1.5),
  };
  return h.image.src(logo.bytes).style({ ...fitLogo(bounds, width, height), shrink: 0, ...style });
};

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
      .children(initials(brand.displayName ?? brand.name)),
  );

export const Name = <M>(h: H<M>, brand: Brand, size: number, style: Style = {}) =>
  h.text
    .style({
      family: brandHeading(brand),
      fontSize: display(brand.displayName ?? brand.name, size),
      fontWeight: 700,
      lineHeight: 1.18,
      color: "ink",
      ...style,
    })
    .children(brand.displayName ?? brand.name);

export const Tagline = <M>(h: H<M>, brand: Brand, style: Style = {}) =>
  brand.tagline === undefined
    ? undefined
    : h.text
        .style({ fontSize: 8.5, color: "muted", lineHeight: 1.35, ...style })
        .children(brand.tagline);

export const Legal = <M>(h: H<M>, brand: Brand, style: Style = {}) =>
  brand.cnpj === undefined || brand.name.length <= 60
    ? Note(h, { color: "ink", fontWeight: 500, ...style }).children(legalLine(brand))
    : h.view.children(
        Note(h, { color: "ink", fontWeight: 500, ...style }).children(brand.name),
        Note(h, { color: "ink", fontWeight: 500, ...style }).children(`CNPJ ${brand.cnpj}`),
      );

export const Address = <M>(h: H<M>, brand: Brand, style: Style = {}) =>
  brand.address === undefined
    ? undefined
    : Note(h, { family: "Plex Sans", ...style }).children(
        brand.address
          .replace(/\bCEP\s+(\d{5})-(\d{3})\b/g, "CEP\u00A0$1‑$2")
          .replace(/(\d{5})-(\d{3})\b/g, "$1‑$2"),
      );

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
    .children(upper(brand.displayName ?? brand.name));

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

export type ArtZone = { readonly hero: number; readonly foot: number };

export const WIDE = 595.28;
export const TALL = 841.89;
export const BLACK = "#000000";
export const SIDE = 56;
export const INNER = WIDE - SIDE * 2;

export type Artwork = {
  readonly inset?: number | undefined;
  readonly photo?: Uint8Array | undefined;
  readonly highlights?: Uint8Array | undefined;
};

export const at = (x: number, y: number, width: number, height?: number): Style => ({
  width,
  ...(height === undefined ? {} : { height }),
  margin: [y, 0, 0, x],
});

export const Medallion = <M>(
  h: H<M>,
  size: number,
  color: string,
  name?: string,
  family = "Plex Serif",
  second = color,
) => {
  const center: [number, number] = [size / 2, size / 2];
  const small = size < 30;
  const strokeWidth = Math.max(0.35, size * 0.009);
  const ring = { center, color, strokeWidth };
  const box = { width: size, height: size, shrink: 0 } satisfies Style;
  return h.layer.style(box).children(
    h.drawing
      .style(box)
      .shapes([
        RadialTicks({ ...ring, radius: size * 0.49, length: size * 0.044, count: small ? 24 : 64 }),
        Rosette({ ...ring, radius: size * 0.42, innerRadius: size * 0.33, lobes: small ? 8 : 20 }),
        EllipseShape(center, size * 0.288, { stroke: second, strokeWidth }),
      ]),
    name === undefined
      ? undefined
      : h.view.style({ ...box, ...centered }).children(
          h.text
            .style({
              family,
              color,
              fontSize: size * 0.25,
              fontWeight: 600,
              lineHeight: 1,
              textAlign: "center",
            })
            .children(initials(name)),
        ),
  );
};

export const Art = <M>(h: H<M>, box: Style, art: DitherArt) => h.dither.style(box).art(art);

export const Lines = <M>(h: H<M>, box: Style, shapes: ReadonlyArray<VectorShape>) =>
  h.drawing.style(box).shapes(shapes);

export const strong = (color: string) =>
  contrastRatio(color, WHITE) >= 4.5
    ? color
    : mixColor(color, BLACK, contrastRatio(color, WHITE) >= 2.4 ? 0.45 : 0.62);

export const inks = (brand: Brand) => {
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

export const brief = ({ name, displayName }: Brand) => {
  if (displayName !== undefined) return displayName;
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

export const photoSource = (photo: Uint8Array): DitherArt["source"] => ({
  kind: "image",
  bytes: photo,
  fit: "cover",
});

export const halves = (text: string): readonly string[] => {
  const words = text.split(/\s+/);
  const cuts = words.slice(1).map((_, index) => {
    const head = words.slice(0, index + 1).join(" ");
    const tail = words.slice(index + 1).join(" ");
    return { head, tail, longest: Math.max(head.length, tail.length) };
  });
  const best = cuts.reduce(
    (least, cut) => (least === undefined || cut.longest < least.longest ? cut : least),
    cuts[0],
  );
  return best === undefined ? [text] : [best.head, best.tail];
};

export const Poster = <M>(
  h: H<M>,
  lines: ReadonlyArray<string>,
  width: number,
  cap: number,
  text: Style = {},
  box: Style = {},
) =>
  h.view.style({ width, ...box }).children(
    ...lines.map((line) =>
      h.text
        .style({
          fontWeight: 700,
          lineHeight: 0.98,
          color: "ink",
          width,
          fontSize: cap,
          fitSingleLine: true,
          fitMinScale: 0.05,
          ...text,
        })
        .children(line),
    ),
  );

export const sheet = (inset = 0) => {
  const edge = inset > 0 ? inset : -3;
  const safe = Math.max(edge, 0);
  return {
    edge,
    wide: WIDE - edge * 2,
    bottom: TALL - edge,
    footTop: (height: number) => TALL - edge - height,
    textTop: (height: number) => TALL - safe - height,
    footMargin: (height: number, gap = 24) => safe + height + gap,
  };
};
type Sheet = ReturnType<typeof sheet>;

export const moon = (
  rise: "up" | "down",
  spread = 0.62,
  from = 0.4,
  reach = 1,
): Pick<DitherArt, "fade"> => ({
  fade: { center: [0.5, rise === "up" ? 1 : 0], radius: [spread, reach], from, to: 1 },
});

export const Disc = <M>(
  h: H<M>,
  page: Pick<Sheet, "edge" | "wide" | "bottom">,
  [x, y]: readonly [number, number],
  radius: number,
  art: Omit<DitherArt, "source">,
) => {
  const left = Math.max(x - radius, page.edge);
  const top = Math.max(y - radius, page.edge);
  const width = Math.min(x + radius, page.edge + page.wide) - left;
  const height = Math.min(y + radius, page.bottom) - top;
  return Art(h, at(left, top, width, height), {
    ...art,
    source: {
      kind: "radial",
      center: [(x - left) / width, (y - top) / height],
      radius: radius / Math.max(width, height),
    },
  });
};

export const Imprint = <M>(
  h: H<M>,
  brand: Brand,
  box: Style,
  text: Style = {},
  quiet: Style = text,
) => {
  const small = { fontSize: 7.8, lineHeight: 1.2 } satisfies Style;
  return h.row
    .style({ gap: 14, align: "start", ...box })
    .children(
      brand.logo === undefined ? undefined : Logo(h, brand.logo, 64, 26),
      h.view
        .style({ basis: 1, grow: 1 })
        .children(
          Note(h, { ...small, color: "ink", fontWeight: 600, ...text }).children(brand.name),
          Cnpj(h, brand, { ...small, ...quiet }),
          Address(h, brand, { ...small, ...quiet }),
        ),
      h.view
        .style({ width: 130, shrink: 0 })
        .children(
          ...ContactLines(h, brand, { ...small, textAlign: "right", ...quiet }),
          PageOf(h, { ...small, textAlign: "right", ...text }),
        ),
    );
};
