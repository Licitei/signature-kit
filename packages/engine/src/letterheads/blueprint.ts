import { DimensionLine, GridLines, RegistrationMarks, Ruler } from "../compose.js";
import type { Style } from "../compose.js";
import type { Brand } from "../letterheads.js";
import {
  Address,
  at,
  Bar,
  brief,
  ContactLines,
  inks,
  INNER,
  Legal,
  Lines,
  Logo,
  Meta,
  MONO,
  PageOf,
  Poster,
  put,
  Running,
  SIDE,
  TALL,
  upper,
  WHITE,
  WIDE,
} from "../pdf-letterhead-parts.js";
import type { Frame } from "../pdf-letterhead-parts.js";
import type { H } from "../pdf-ui.js";

export const blueprint = <M>(h: H<M>, brand: Brand): Frame<M> => {
  const ink = inks(brand);
  const edge = 22;
  const wide = WIDE - edge * 2;
  const tall = TALL - edge * 2;
  const grid = (height: number, color: string, fine: number, coarse: number) => [
    ...GridLines({ size: [wide, height], spacing: 8.504, color, width: 0.2, opacity: fine }),
    ...GridLines({ size: [wide, height], spacing: 42.52, color, width: 0.35, opacity: coarse }),
  ];
  const sheet = (panel: number) => [
    Lines(h, at(edge, edge, wide, tall), [
      ...grid(tall, ink.primary, 0.22, 0.4),
      {
        kind: "rect",
        origin: [0, 0],
        size: [wide, tall],
        paint: { stroke: ink.primary, strokeWidth: 0.9 },
      },
      ...RegistrationMarks({ size: [wide, tall], color: ink.primary, arm: 5 }),
    ]),
    Bar(h, { ...at(SIDE - 12, edge, INNER + 24, tall - 12), background: WHITE }),
    Bar(h, { ...at(edge, edge, wide, panel), background: ink.primary }),
    Lines(h, at(edge, edge, wide, panel), grid(panel, WHITE, 0.22, 0.42)),
  ];
  const cell = {
    borderColor: ink.primary,
    borderWidth: 0.9,
    background: WHITE,
    padding: [4, 6, 5, 6],
    margin: [0, -0.9, 0, 0],
    gap: 1.5,
  } satisfies Style;
  const label = {
    ...MONO,
    fontSize: 5.4,
    fontWeight: 700,
    letterSpacing: 0.9,
    color: ink.primary,
  } satisfies Style;
  const shown = upper(brief(brand.name));
  const span = INNER - 24;
  return {
    margins: [84, SIDE, 40, SIDE],
    firstMargins: [262, SIDE, 40, SIDE],
    bands: [
      h.firstBackground(
        h.layer(
          ...sheet(212),
          Lines(
            h,
            at(edge + 12, edge, wide - 12, 12),
            Ruler({ length: wide - 12, color: WHITE, width: 0.5 }),
          ),
          h.text
            .style({ ...put(SIDE + 24, 52, 300), ...label, color: WHITE, fontSize: 6.4 })
            .children(upper(brand.tagline ?? "Folha timbrada")),
          brand.logo === undefined
            ? undefined
            : h.view
                .style({
                  ...at(WIDE - SIDE - 112, 46, 112, 30),
                  background: WHITE,
                  padding: 5,
                  justify: "center",
                  align: "center",
                })
                .children(Logo(h, brand.logo, 102, 20)),
          Lines(
            h,
            at(SIDE, 96, 10, 76),
            DimensionLine({ length: 76, color: WHITE, vertical: true, width: 0.6 }),
          ),
          h.view
            .style({ ...at(SIDE + 24, 96, span, 76), justify: "center" })
            .children(Poster(h, [shown], span, 78, { ...MONO, color: WHITE, letterSpacing: -1.5 })),
          Lines(
            h,
            at(SIDE + 24, 182, span, 10),
            DimensionLine({ length: span, color: WHITE, width: 0.6 }),
          ),
          h.text
            .style({
              ...put(SIDE + 24, 198, span),
              ...label,
              color: WHITE,
              fontSize: 6.6,
              textAlign: "center",
              fitSingleLine: true,
              fitMinScale: 0.4,
            })
            .children(upper(brand.name)),
        ),
      ),
      h.background(
        h.layer(
          ...sheet(40),
          Running(h, brand, {
            ...put(SIDE, 38, INNER),
            ...MONO,
            color: WHITE,
            fitSingleLine: true,
            fitMinScale: 0.45,
          }),
        ),
      ),
      h.firstHeader
        .style({ margin: [0, 0, 22, 0], background: WHITE })
        .children(Meta(h, brand, {}, MONO)),
      h.footer.style({ margin: [14, 0, 0, 0], ...MONO }).children(
        h.view
          .style({ ...cell, margin: [0, 0, -0.9, 0] })
          .children(h.text.style(label).children("EMPRESA"), Legal(h, brand)),
        h.row.style({ align: "stretch", margin: [0, 0.9, 0, 0] }).children(
          brand.address === undefined
            ? undefined
            : h.view
                .style({ ...cell, basis: 1, grow: 1, height: 54 })
                .children(h.text.style(label).children("SEDE"), Address(h, brand)),
          brand.contact === undefined
            ? undefined
            : h.view
                .style({ ...cell, basis: 1, grow: 1, height: 54 })
                .children(h.text.style(label).children("CONTATO"), ...ContactLines(h, brand)),
          h.view
            .style({
              ...cell,
              basis: 104,
              grow: brand.address === undefined ? 1 : 0,
              shrink: 0,
              height: 54,
              background: ink.primary,
            })
            .children(
              h.text.style({ ...label, color: WHITE }).children("FOLHA"),
              PageOf(h, { color: WHITE, fontWeight: 700, fontSize: 8, letterSpacing: 0 }),
            ),
        ),
      ),
    ],
  };
};
