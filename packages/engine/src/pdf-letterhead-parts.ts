import type { View } from "@effect/ui";
import type { DitherArt, GlyphArt, Style, TextStyle, VectorShape } from "./compose.js";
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
  brand.cnpj === undefined || brand.name.length <= 60
    ? Note(h, { color: "ink", fontWeight: 500, ...style }).children(legalLine(brand))
    : h.view.children(
        Note(h, { color: "ink", fontWeight: 500, ...style }).children(brand.name),
        Note(h, { color: "ink", fontWeight: 500, ...style }).children(`CNPJ ${brand.cnpj}`),
      );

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

export const WIDE = 595.28;
export const TALL = 841.89;
export const BLACK = "#000000";
export const SIDE = 56;
export const INNER = WIDE - SIDE * 2;
export const EDGE = 16;
export const FULL = WIDE - EDGE * 2;
export const PAGE = TALL - EDGE * 2;

export type Artwork = {
  readonly photo?: Uint8Array | undefined;
  readonly highlights?: Uint8Array | undefined;
};

export const at = (x: number, y: number, width: number, height: number): Style => ({
  width,
  height,
  margin: [y, 0, 0, x],
});

export const put = (x: number, y: number, width: number): Style => ({
  width,
  margin: [y, 0, 0, x],
});

export const Art = <M>(h: H<M>, box: Style, art: DitherArt) => h.dither.style(box).art(art);

export const Mosaic = <M>(h: H<M>, box: Style, art: GlyphArt) => h.glyphs.style(box).art(art);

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

export const brief = (name: string) => {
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

export const Title = <M>(h: H<M>, brand: Brand, size: number, width: number, style: Style = {}) => {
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

export const Plate = <M>(
  h: H<M>,
  brand: Brand,
  x: number,
  y: number,
  width: number,
  height: number,
) =>
  brand.logo === undefined
    ? undefined
    : h.view
        .style({ ...at(x, y, width, height), justify: "center", align: "end" })
        .children(Logo(h, brand.logo, width, height));

export const Foot = <M>(h: H<M>, brand: Brand, style: Style = {}, rule: Style = {}) =>
  h.footer
    .style({ margin: [14, 0, 0, 0], ...style })
    .children(Hairline(h, { margin: [0, 0, 8, 0], ...rule }), Footer(h, brand));

export const NarrowFoot = <M>(h: H<M>, brand: Brand, style: Style = {}, rule: Style = {}) =>
  h.footer
    .style({ margin: [14, 0, 0, 0], gap: 1, ...style })
    .children(
      Hairline(h, { margin: [0, 0, 7, 0], ...rule }),
      Legal(h, brand),
      Address(h, brand),
      Contacts(h, brand),
      PageOf(h, { textAlign: "right", margin: [-10, 0, 0, 0] }),
    );

export const Meta = <M>(h: H<M>, brand: Brand, style: Style = {}, text: Style = {}) =>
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

export const photoSource = (photo: Uint8Array): DitherArt["source"] => ({
  kind: "image",
  bytes: photo,
  fit: "cover",
});

export const MONO = { family: "Plex Mono" } satisfies Style;

export const flat = <M>(h: H<M>, box: Style, color: string, cell: number) =>
  Art(h, box, {
    source: { kind: "linear" },
    palette: [color, WHITE],
    method: "bayer2",
    cell,
    contrast: -1,
    knockout: true,
  });

export const MetaCell = <M>(
  h: H<M>,
  label: string,
  value: View.Content<M> | undefined,
  style: Style = {},
) =>
  h.view
    .style({
      basis: 1,
      grow: 1,
      borderColor: "ink",
      borderWidth: 0.5,
      padding: [4, 6, 5, 6],
      margin: [0, -0.5, -0.5, 0],
      gap: 1.5,
      ...style,
    })
    .children(
      h.text
        .style({ ...MONO, fontSize: 5.6, fontWeight: 700, letterSpacing: 1.1, color: "muted" })
        .children(label),
      value,
    );

export const MetaValue = <M>(h: H<M>, text: string | undefined, style: Style = {}) =>
  h.text
    .style({
      ...MONO,
      fontSize: 7.8,
      color: "ink",
      fitSingleLine: true,
      fitMinScale: 0.5,
      ...style,
    })
    .children(text ?? "-");

export const LabelTag = <M>(
  h: H<M>,
  label: string,
  value: string | undefined,
  color: string,
  text: Style = {},
) =>
  value === undefined
    ? undefined
    : h.row
        .style({ gap: 6, align: "center" })
        .children(
          h.view
            .style({ background: color, padding: [1.5, 4, 1.5, 4], shrink: 0 })
            .children(
              h.text
                .style({ ...MONO, fontSize: 5.8, fontWeight: 700, letterSpacing: 1, color: WHITE })
                .children(label),
            ),
          h.text
            .style({ ...MONO, fontSize: 7.4, color: "ink", basis: 1, grow: 1, ...text })
            .children(value),
        );

export const Caption = <M>(h: H<M>, style: Style = {}) =>
  h.text.style({ ...MONO, fontSize: 7, color: "muted", letterSpacing: 0.3, ...style });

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

export const PixelText = <M>(
  h: H<M>,
  box: Style,
  source: GlyphArt["source"],
  pitch: number,
  color: string,
  marks: GlyphArt["marks"] = { kind: "squares" },
  size = pitch,
) =>
  Mosaic(h, box, {
    source,
    marks,
    palette: [color],
    size,
    pitch: [pitch, pitch],
    contrast: 4,
    gamma: 10,
  });

export const OutlinedPixels = <M>(
  h: H<M>,
  origin: readonly [number, number],
  size: readonly [number, number],
  source: GlyphArt["source"],
  pitch: number,
  color: string,
  paper: string = WHITE,
) => [
  ...[
    [-1, 0],
    [1, 0],
    [0, -1],
    [0, 1],
  ].map(([dx = 0, dy = 0]) =>
    PixelText(
      h,
      at(origin[0] + dx * pitch, origin[1] + dy * pitch, size[0], size[1]),
      source,
      pitch,
      color,
    ),
  ),
  PixelText(
    h,
    at(origin[0], origin[1], size[0], size[1]),
    source,
    pitch,
    paper,
    { kind: "squares" },
    pitch + 0.2,
  ),
];

export const headline = (name: string, limit = 48) => (name.length <= limit ? name : brief(name));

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

export const LegalName = <M>(h: H<M>, brand: Brand, shown: string, style: Style = {}) =>
  shown.toLocaleUpperCase("pt-BR") === brand.name.toLocaleUpperCase("pt-BR")
    ? undefined
    : h.text.style({ fontSize: 8.5, lineHeight: 1.3, color: "ink", ...style }).children(brand.name);
