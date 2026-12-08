import { WindowFrame } from "../compose.js";
import type { Brand } from "../letterheads.js";
import {
  at,
  Bar,
  BLACK,
  brief,
  Contacts,
  EDGE,
  flat,
  FULL,
  halves,
  inks,
  Legal,
  Lines,
  Meta,
  MONO,
  PAGE,
  PageOf,
  PixelText,
  Plate,
  put,
  SIDE,
  Tagline,
  TALL,
  upper,
  WHITE,
  WIDE,
} from "../pdf-letterhead-parts.js";
import type { Frame } from "../pdf-letterhead-parts.js";
import type { H } from "../pdf-ui.js";

export const window = <M>(h: H<M>, brand: Brand): Frame<M> => {
  const ink = inks(brand);
  const menu = 18;
  const rim = 11;
  const bar = 22;
  const status = 46;
  const scroll = 13;
  const words = halves(upper(brief(brand.name)));
  const pane = (
    x: number,
    y: number,
    wide: number,
    tall: number,
    title: string,
    options: { readonly status?: number; readonly scroll?: number } = {},
  ) => [
    Bar(h, { ...at(x + 4, y + tall, wide, 4), background: BLACK }),
    Bar(h, { ...at(x + wide, y + 4, 4, tall - 4), background: BLACK }),
    Bar(h, { ...at(x, y, wide, tall), background: WHITE }),
    ...(options.scroll === undefined
      ? []
      : [
          flat(
            h,
            at(
              x + wide - options.scroll,
              y + bar,
              options.scroll - 0.5,
              tall - bar - (options.status ?? 0),
            ),
            BLACK,
            1.5,
          ),
        ]),
    Lines(
      h,
      at(x, y, wide, tall),
      WindowFrame({ size: [wide, tall], bar, color: BLACK, ...options }),
    ),
    h.row
      .style({ ...at(x + 40, y + 3, wide - 80, bar - 6), justify: "center", align: "center" })
      .children(
        h.view
          .style({ background: WHITE, padding: [3, 10, 3, 10], shrink: 0 })
          .children(
            h.text
              .style({ family: "Geist", fontSize: 9, fontWeight: 700, color: "ink", lineHeight: 1 })
              .children(title),
          ),
      ),
  ];
  const desktop = (y: number) => [
    flat(h, at(EDGE, EDGE, FULL, y - EDGE), ink.primary, 1.5),
    flat(h, at(EDGE, y, rim, TALL - EDGE - y), ink.primary, 1.5),
    flat(h, at(WIDE - EDGE - rim, y, rim, TALL - EDGE - y), ink.primary, 1.5),
    flat(h, at(EDGE + rim, TALL - EDGE - rim, FULL - rim * 2, rim), ink.primary, 1.5),
    h.view.style({ ...at(EDGE, EDGE, FULL, PAGE), borderColor: BLACK, borderWidth: 1 }),
    h.row
      .style({
        ...at(EDGE, EDGE, FULL, menu),
        background: WHITE,
        borderColor: BLACK,
        borderWidth: 1,
        align: "center",
        padding: [0, 10, 0, 10],
        gap: 16,
      })
      .children(
        Bar(h, { width: 8, height: 8, background: BLACK, shrink: 0 }),
        ...["Arquivo", "Editar", "Visualizar", "Especial"].map((entry) =>
          h.text
            .style({
              family: "Geist",
              fontSize: 8.4,
              fontWeight: 700,
              color: "ink",
              shrink: 0,
              width: entry.length * 5,
            })
            .children(entry),
        ),
        h.text
          .style({
            ...MONO,
            fontSize: 7.4,
            fontWeight: 700,
            color: "ink",
            basis: 1,
            grow: 1,
            textAlign: "right",
          })
          .children(brand.contact?.site ?? "", "   ", h.pageNumber, "/", h.totalPages),
      ),
  ];
  const left = EDGE + rim;
  const wide = FULL - rim * 2;
  const top = EDGE + menu + rim;
  const logo = brand.logo === undefined ? 0 : 150;
  const about = 172;
  const tall = words.length === 1 ? [92] : [50, 44];
  const first = top + about + rim + 2;
  const right = EDGE + rim + scroll + 26;
  const document = (y: number) =>
    pane(left, y, wide, TALL - EDGE - rim - y, brief(brand.name), { status, scroll });
  return {
    margins: [top + bar + 22, right, EDGE + rim + 12, SIDE],
    firstMargins: [first + bar + 22, right, EDGE + rim + 12, SIDE],
    bands: [
      h.firstBackground(
        h.layer(
          ...desktop(first),
          ...pane(left + 12, top + 2, wide - 34 - logo, about - 10, "Sobre esta empresa"),
          ...words.map((text, index) =>
            PixelText(
              h,
              at(left + 30, top + bar + 16 + index * 58, wide - 70 - logo, tall[index] ?? 44),
              { kind: "text", text, family: "Geist", fontWeight: 700 },
              2.6,
              BLACK,
            ),
          ),
          Tagline(h, brand, {
            ...put(left + 30, top + about - 30, wide - 70 - logo),
            ...MONO,
            fontSize: 7.6,
            color: "ink",
          }),
          ...(brand.logo === undefined
            ? []
            : pane(WIDE - EDGE - rim - 150, top + 26, 138, 104, "Marca")),
          Plate(h, brand, WIDE - EDGE - rim - 140, top + 26 + bar + 16, 118, 46),
          ...document(first),
        ),
      ),
      h.background(h.layer(...desktop(top), ...document(top))),
      h.firstHeader.style({ margin: [0, 0, 22, 0] }).children(
        h.text
          .style({
            family: "Geist",
            fontSize: 13,
            fontWeight: 700,
            color: "ink",
            margin: [0, 0, 6, 0],
          })
          .children(brand.name),
        Meta(h, brand, {}, MONO),
      ),
      h.footer
        .style({ margin: [16, right - SIDE - scroll, 0, 0], height: status - 22, ...MONO })
        .children(
          Legal(h, brand, { ...MONO, fitSingleLine: true, fitMinScale: 0.45 }),
          h.row
            .style({ gap: 12, margin: [3, 0, 0, 0] })
            .children(
              h.view.style({ basis: 1, grow: 1 }).children(Contacts(h, brand, MONO)),
              PageOf(h, { ...MONO, width: 90, shrink: 0, textAlign: "right" }),
            ),
        ),
    ],
  };
};
