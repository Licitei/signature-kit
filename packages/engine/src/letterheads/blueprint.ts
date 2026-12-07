import { GridLines } from "../compose.js";
import type { PathSegment, Style, VectorShape } from "../compose.js";
import { mixColor } from "../letterheads.js";
import type { Brand } from "../letterheads.js";
import { Art, at, Bar, Contacts, inks, INNER, Legal, Lines, Meta, PageOf, Plate, put, Running, SIDE, TALL, Title, upper, WHITE, WIDE } from "../pdf-letterhead-parts.js";
import type { Frame } from "../pdf-letterhead-parts.js";
import type { H } from "../pdf-ui.js";

export const blueprint = <M>(h: H<M>, brand: Brand): Frame<M> => {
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
